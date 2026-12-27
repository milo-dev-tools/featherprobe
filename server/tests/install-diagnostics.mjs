// Real management dispatch, response validation and SQLite storage. All
// inventory and Agent traffic stays in memory. No releases are downloaded.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {DatabaseSync} from "node:sqlite";
import {test} from "node:test";
import {inventory, PluginStore} from "../src/plugins.js";
import {beforePublication} from "./signed-plugin-fixture.mjs";
import {manifest as next} from "./diagnostics-fixture.mjs";

const origin="https://panel.invalid", load=next.id, media="featherprobe-media";
const capabilities=["plugins_v1","plugin_manage_v1","plugin_install_v1","plugin_generic_v1"];
const entry=({id,version,schema_version,descriptor_sha256},enabled=true)=>
  ({id,version,schema_version,enabled,...(descriptor_sha256 && {descriptor_sha256})});
const raw=await readFile(new URL("../public/plugins/load/0.1.0/plugin.json",import.meta.url));
const snapshot=entry({...JSON.parse(raw).manifest,descriptor_sha256:createHash("sha256").update(raw).digest("hex")});
const post=body=>({method:"POST",headers:{origin,"content-type":"application/json"},body:JSON.stringify(body)});

function fixture(t,{beforeUpdate=false}={}) {
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  const sql={exec(query,...args) {
    if (/^\s*CREATE/i.test(query)) return db.exec(query);
    const rows=db.prepare(query).all(...args);
    return {toArray:()=>rows,one:()=>rows[0]};
  }};
  const frames=[],audit=[];
  const att={server_id:"A",connection:"socket",agent_version:"0.13.0",arch:"aarch64",capabilities};
  let hello,store;
  const report=plugins=>{
    hello=inventory({plugins,capabilities},store.registry);
    att.plugins_reported_at=hello.plugins_reported_at;
  };
  const hub={sql,ctx:{storage:{transactionSync:fn=>fn()},waitUntil(){}},wakeBy:async()=>{},
    auth:{active:()=>true},audit:{context(){},record:(...args)=>audit.push(args),follow:(...args)=>audit.push(args)},
    agentSocket:()=>({deserializeAttachment:()=>att,send:raw=>frames.push(JSON.parse(raw))}),
    serverRow:id=>({id,name:"local",hello_json:JSON.stringify(hello)})};
  const entries=beforeUpdate ? beforePublication(hub,next) : undefined;
  store=new PluginStore(hub,entries);
  report([]);
  async function manage(id,body,status,requestId,server="A") {
    const path=origin+"/api/servers/"+server+"/plugins/"+id+"/manage"+(requestId?"/"+requestId:"");
    const res=await store.manage(new Request(path,body?post(body):{}),server,id,requestId,{id:"admin"});
    const data=await res.json();
    assert.equal(res.status,status,JSON.stringify(data));
    assert.equal(res.headers.get("cache-control"),"no-store");
    return data;
  }
  const start=async (action="install",id=load,expected={})=>{
    const pending=await manage(id,{action,...expected},202);
    const {plugin,version,request_id}=frames.at(-1);
    assert.equal(plugin,id);
    assert.deepEqual(pending,{request_id,action,status:"pending"});
    const reply=(patch={},socket=att)=>store.managed(socket,{type:"plugin_managed",protocol_version:1,
      request_id,plugin,version,action,ok:false,code:"download_failed",capabilities,plugins:hello.plugins,...patch});
    const read=(server="A",target=id,status=200)=>manage(target,null,status,request_id,server);
    return {request_id,action,reply,read};
  };
  return {att,hub,frames,audit,db,report,start,manage,get store(){return store;},
    async restart(){store=new PluginStore(hub,entries);await store.ready();}};
}

test("FeatherProbe installs and updates use the pinned download and retain failure diagnostics",async t=>{
  const f=fixture(t);
  for (const id of [load,media]) {
    const m=f.store.registry.get(id);
    const old=id===load?snapshot:{...entry(m),version:"0.0.9"};
    for (const action of ["install","update"]) {
      f.report(action==="install"?[]:[old]);
      for (const version of ["0.14.0"]) {
        f.att.agent_version=version;
        const job=await f.start(action,id);
        assert.deepEqual(f.frames.at(-1).release,m.artifacts["linux-aarch64"]);
        job.reply();
        const result=await job.read();
        assert.equal(result.code,"download_failed");
        assert.equal(result.diagnostic,undefined);
        assert.equal(result.retained_version,action==="update"?old.version:undefined);
      }
    }
    f.att.agent_version="0.14.0";
    f.report([entry(m)]);
    const disable=await f.start("disable",id);
    disable.reply({ok:true,plugins:[entry(m,false)]});
    assert.equal((await disable.read()).status,"succeeded");
    f.report([entry(m,false)]);
    const enable=await f.start("enable",id);
    enable.reply({ok:true,plugins:[entry(m)]});
    assert.equal((await enable.read()).status,"succeeded");
  }
});

test("downloads bind the confirmed release, including descriptor-free Media, before dispatch",async t=>{
  const f=fixture(t);
  for (const id of [load,media]) {
    const current=f.store.registry.get(id);
    const expected={expected_version:current.version,expected_descriptor_sha256:current.descriptor_sha256 ?? null};
    assert.equal(expected.expected_descriptor_sha256===null,id===media);
    for (const action of ["install","update"]) {
      f.report(action==="install"?[]:[id===load?snapshot:{...entry(current),version:"0.0.9"}]);
      const before=f.frames.length;
      for (const mismatch of [{...expected,expected_version:"0.0.1"},
        {...expected,expected_descriptor_sha256:id===media?"a".repeat(64):null},
        {expected_version:current.version},{expected_descriptor_sha256:expected.expected_descriptor_sha256}])
        assert.equal((await f.manage(id,{action,...mismatch},409)).error,"plugin_version_changed");
      assert.equal(f.frames.length,before);
      const job=await f.start(action,id,expected);
      assert.equal(f.frames.at(-1).version,current.version);
      assert.equal("expected_version" in f.frames.at(-1),false);
      job.reply();
    }
    assert.equal((await f.manage(id,{action:"disable",...expected},400)).error,"invalid_params");
  }
});

test("unsupported platforms, old agents, inconsistent descriptors and injected fields fail before dispatch",async t=>{
  const f=fixture(t,{beforeUpdate:true});
  f.att.arch=null;
  for (const id of [load,media])
    assert.equal((await f.manage(id,{action:"install"},409)).error,"unsupported_arch");
  f.att.arch="x86_64";
  f.att.agent_version="0.4.0";
  assert.equal((await f.manage(load,{action:"install"},409)).error,"unsupported_version");
  f.att.agent_version="0.13.0";
  for (const key of ["diagnostic","retained_version"])
    assert.equal((await f.manage(load,{action:"install",[key]:"github_tls"},400)).error,"invalid_params");
  const current=entry(f.store.registry.get(load));
  f.report([{...current,descriptor_sha256:"f".repeat(64)}]);
  assert.equal((await f.manage(load,{action:"update"},409)).error,"verification_failed");
  f.report([{...current,version:"99.0.0"}]);
  assert.equal((await f.manage(load,{action:"update"},409)).error,"unsupported_version");
  f.store.accept([{manifest:next}]);
  f.hub.projectCatalog={read:()=>({status:"ok",items:[{manifest:next,display:next.metadata}]})};
  f.report([{...current,descriptor_sha256:"a".repeat(64)}]);
  assert.equal((await f.manage(load,{action:"update"},409)).error,"verification_failed");
  assert.equal(f.frames.length,0);
});

test("only vetted, matching install errors reach the job result, even after a cold start",async t=>{
  const f=fixture(t);
  const stages=["dns","tls","timeout","connect","forbidden","missing","limited","http"];
  const allowed={
    download_failed:[...["github","cdn"].flatMap(host=>stages.map(stage=>host+"_"+stage)),
      "redirect_blocked","transfer_interrupted"],
    verification_failed:["signature_invalid","descriptor_mismatch","size_mismatch","digest_mismatch"],
  };
  for (const [code,reasons] of Object.entries(allowed)) for (const diagnostic of reasons) {
    const job=await f.start();
    job.reply({code,diagnostic,retained_version:"0.0.9"});
    assert.deepEqual(await job.read(),{request_id:job.request_id,action:"install",status:"failed",code,diagnostic});
  }
  const secret="https://release-assets.githubusercontent.com/file?token=do-not-keep";
  for (const diagnostic of [secret,"__proto__","github_tls\n","github_other","signature_invalid",
    ["cdn_connect"],{message:secret},42,null]) {
    const job=await f.start();
    const info=job.reply({diagnostic,raw:secret});
    assert(!JSON.stringify(info).includes(secret));
    assert.deepEqual(await job.read(),{request_id:job.request_id,action:"install",status:"failed",code:"download_failed"});
  }
  for (const code of ["verification_failed","install_failed","timeout",secret]) {
    const job=await f.start();
    job.reply({code,diagnostic:"github_tls"});
    const result=await job.read();
    assert.equal(result.diagnostic,undefined);
    assert.equal(result.code,code===secret?"plugin_failed":code);
  }
  const denied=await f.start("install",media);
  denied.reply({diagnostic:"cdn_forbidden"});
  await f.restart();
  assert.equal((await denied.read()).diagnostic,"cdn_forbidden");
  assert(!JSON.stringify(f.db.prepare("SELECT * FROM plugin_runs").all()).includes(secret));
  assert(!JSON.stringify(f.audit).includes(secret));
});

test("a failed update needs an exact post-operation inventory to claim the old version survived",async t=>{
  const f=fixture(t,{beforeUpdate:true});
  const prior=f.store.registry.get(load);
  f.store.accept([{manifest:next}]);
  f.hub.projectCatalog={read:()=>({status:"ok",items:[{manifest:next,display:next.metadata}]})};
  for (const enabled of [true,false]) {
    const original=entry(prior,enabled);
    f.report([original]);
    const job=await f.start("update");
    const info=job.reply({code:"verification_failed",diagnostic:"digest_mismatch",retained_version:"99.0.0"});
    assert.deepEqual(await job.read(),{request_id:job.request_id,action:"update",status:"failed",
      code:"verification_failed",diagnostic:"digest_mismatch",retained_version:original.version});
    f.report(info.plugins);
    assert.equal(f.store.readyToRun(f.hub.serverRow("A"),prior,f.att),enabled?null:"disabled");
    for (const plugins of [[],[entry(next,enabled)],[{...original,version:"0.1.0"}],
      [{...original,enabled:!enabled}],[{...original,schema_version:2}],
      [{...original,descriptor_sha256:"f".repeat(64)}],[original,original]]) {
      const mismatch=await f.start("update");
      mismatch.reply({plugins,diagnostic:"cdn_timeout",retained_version:original.version});
      const result=await mismatch.read();
      assert.equal(result.status,"failed");
      assert.equal(result.retained_version,undefined,JSON.stringify(plugins));
    }
  }
});

test("replays, cross-node reads, regular management, successes and unconfirmed disconnects cannot invent a diagnosis",async t=>{
  const f=fixture(t);
  const job=await f.start();
  const failure={diagnostic:"github_missing"};
  job.reply(failure,{...f.att,connection:"previous"});
  job.reply({...failure,action:"update"});
  job.reply({...failure,plugin:media});
  assert.equal((await job.read()).status,"pending");
  job.reply(failure);
  assert.equal((await job.read("B",load,404)).error,"request_not_found");
  assert.equal((await job.read("A",media,404)).error,"request_not_found");
  const live=entry(f.store.registry.get(load),false);
  const second=await f.start();
  job.reply({diagnostic:"cdn_tls"});
  assert.equal((await second.read()).status,"pending");
  second.reply({ok:true,plugins:[live],diagnostic:"cdn_http",retained_version:live.version});
  assert.deepEqual(await second.read(),{request_id:second.request_id,action:"install",status:"succeeded"});
  assert.equal((await job.read()).diagnostic,"github_missing");
  f.report([live]);
  const enable=await f.start("enable");
  enable.reply(failure);
  assert.equal((await enable.read()).diagnostic,undefined);
  f.report([snapshot]);
  const last=await f.start("update");
  f.store.disconnect(f.att);
  last.reply(failure);
  assert.deepEqual(await last.read(),{request_id:last.request_id,action:"update",status:"failed",code:"offline"});
});

test("schema migration keeps old job codes and never guesses the prior inventory",async t=>{
  const f=fixture(t);
  const original=snapshot;
  f.report([original]);
  const prior=await f.start("update");
  prior.reply();
  const inflight=await f.start("update");
  // Simulate a pre-U1 database. Old update jobs did not bind the receipt
  // digest or schema, even if a reply arrives after the upgrade.
  f.db.exec(`ALTER TABLE plugin_runs DROP COLUMN install_result;
    UPDATE plugin_runs SET params=json_remove(params,'$.from_schema_version','$.from_descriptor_sha256')`);
  await f.restart();
  assert.deepEqual(await prior.read(),{request_id:prior.request_id,action:"update",status:"failed",code:"download_failed"});
  inflight.reply({diagnostic:"cdn_connect"});
  assert.deepEqual(await inflight.read(),{request_id:inflight.request_id,action:"update",status:"failed",
    code:"download_failed",diagnostic:"cdn_connect"});
  f.report([{...original,schema_version:0}]);
  const unknown=await f.start("update");
  unknown.reply({plugins:[original]});
  assert.equal((await unknown.read()).retained_version,undefined);
  f.report([original]);
  const known=await f.start("update");
  await f.restart();
  known.reply({diagnostic:"cdn_timeout"});
  assert.equal((await known.read()).retained_version,original.version);
});
