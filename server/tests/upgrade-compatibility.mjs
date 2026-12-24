// Loopback-only Worker. The installed inventory and results are simulated.
// Actual bundled signatures are checked. No download or plugin is executed.
import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {once} from "node:events";
import {readFile} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import vm from "node:vm";
import WebSocket from "ws";
import {startLocalWorker} from "./auth-fixture.mjs";
import {serveFixture,snapshot} from "./feed-fixture.mjs";
import {verifiedRelease} from "../src/plugin-release.js";

const read=(path)=>readFile(new URL(path,import.meta.url),"utf8");
const json=async path=>JSON.parse(await read(path));
const cases=[
  ["load","0.2.0","0.2.1"],
  ["ipquality","0.1.0","0.2.0"],
  ["benchmark","0.2.0","0.4.0"],
  ["media","0.1.0","0.2.1"],
  ["media","0.2.0","0.2.1"],
];
async function release(slug,version) {
  const path="../public/plugins/"+slug+"/"+version+"/plugin.json";
  const source=slug==="media"
    ? {manifest:await json("../../plugins/media/"+(version==="0.1.0"?"previous/":version==="0.2.0"?"previous/0.2.0/":"")+"manifest.json")}
    : {descriptor_json:await read(path),descriptor_signature:(await read(path+".sig")).trim()};
  return verifiedRelease(source,"featherprobe-"+slug+"-v"+version);
}
const inventory=p=>({id:p.id,version:p.version,schema_version:1,enabled:true,
  ...(p.descriptor_sha256 && {descriptor_sha256:p.descriptor_sha256})});
async function until(check) {
  for(let i=0;i<120;i++) {
    if(await check()) return;
    await delay(25);
  }
  assert.fail("Timed out waiting for simulated Agent");
}

test("installed bundled releases keep their reports and only update to the signed current release",async t=>{
  const targets=new Map(cases.map(([slug,,version])=>[slug,version]));
  const latest=await Promise.all([...targets].map(([slug,version])=>release(slug,version)));
  const feed=await snapshot(latest);
  const source=await serveFixture(path=>path==="/api/plugins" ? feed : null);
  const password=randomUUID(),sockets=[];
  let worker;
  t.after(async()=>{
    for (const ws of sockets) ws.terminate();
    await worker?.close();
    source.close();
  });
  worker=await startLocalWorker({password,allowedOrigins:[source.base],vars:{PROJECT_URL:source.base}});
  let cookie="";
  const api=async(path,body,status=200)=>{
    const result=await fetch(worker.base+"/api/"+path,{method:body?"POST":"GET",body:JSON.stringify(body),
      headers:{cookie,origin:worker.base,"content-type":"application/json"}});
    const value=await result.json();
    assert.equal(result.status,status,path+" "+(value.error||""));
    if(path==="login") cookie=result.headers.get("set-cookie").split(";")[0];
    return value;
  };
  await api("login",{password});
  const directory=await api("plugins?refresh=1");
  assert.equal(directory.project.status,"ok");
  assert.equal(directory.project.entries.filter(p=>p.compatible).length,latest.length);
  const el={addEventListener(){}};
  const ui=vm.createContext({window:el,document:{...el,getElementById:()=>el},state:{loggedIn:true},
    scheduleRender(){},api:async()=>directory});
  vm.runInContext(await read("../public/plugins.js"),ui);
  await ui.pluginCatalog();
  async function connect(installed,agent_version="0.13.0") {
    const node=await api("servers",{name:installed.id+" "+agent_version},201);
    const ws=new WebSocket(worker.base.replace("http:","ws:")+"/ws/agent",{
      headers:{"x-server-id":node.id,authorization:"Bearer "+node.token}});
    const frames=[];
    sockets.push(ws);
    ws.on("message",raw=>{
      const msg=JSON.parse(raw);
      if(msg.type.startsWith("plugin_")) frames.push(msg);
    });
    await once(ws,"open");
    const hello={agent_version,arch:"aarch64",plugins:[installed],
      capabilities:["plugins_v1","plugin_generic_v1","plugin_install_v1","plugin_manage_v1","plugin_benchmark_v1"]};
    const send=data=>ws.send(JSON.stringify({protocol_version:1,...hello,...data}));
    send({type:"hello",hostname:"fixture"});
    const row=async()=> (await api("servers")).servers.find(n=>n.id===node.id);
    await until(async()=> (await row()).hello?.plugins_reported_at);
    const path="servers/"+node.id;
    const next=async()=>{await until(()=>frames.length); return frames.shift();};
    return {send,next,row,runs:path+"/plugin-runs",manage:path+"/plugins/"+installed.id+"/manage"};
  }
  for(const [slug,version,to] of cases) await t.test(slug+" "+version+" → "+to,async()=>{
    // Simulate a stored inventory, never import an unsigned historical catalog entry.
    const plugin="featherprobe-"+slug;
    const prior=slug==="media" && version==="0.2.0" ? await release(slug,version) : {
      id:plugin,version,descriptor_sha256:slug==="media" ? null :
        createHash("sha256").update(await read("../public/plugins/"+slug+"/"+version+"/plugin.json")).digest("hex")
    };
    const target=latest.find(p=>p.id===plugin);
    const old=inventory(prior),fresh=inventory(target);
    const previous=directory.previous.find(p=>p.id===plugin&&p.version===version);
    const current=directory.plugins.find(p=>p.id===plugin);
    assert.equal(previous.descriptor_sha256??null,prior.descriptor_sha256);
    assert.equal(current.descriptor_sha256??null,target.descriptor_sha256);
    const hardware=slug==="benchmark";
    const params=hardware?{items:["cpu","memory","disk","network"],network_mib:10,ip:"4"}:
      slug==="media"?{services:["netflix"]}:{};
    const report=await json(slug!=="media"?"../../plugins/"+slug+"/previous/report.example.json":
      version==="0.1.0"?"../../docs/plugin-v1/media.report.example.json":"../../plugins/media/next/report.example.json");
    if (slug==="media" && version==="0.2.0") {
      assert.equal(prior.description,target.description);
      assert.match(target.description,/Google 公共 DNS/);
      report.version=version;
      report.results=report.results.filter(r=>r.service==="netflix");
    }
    const {send,next,row,runs,manage}=await connect(old);
    const before=await row();
    assert.equal(ui.nodePlugin(before,plugin),previous);
    assert.equal(ui.pluginInfo(before,previous).ready,true);
    assert.equal(ui.pluginInfo(before,current).action,"update");
    assert.equal(ui.pluginInfo(before,current).ready,false);
    let body={plugin,params};
    if(hardware) {
      assert.equal((await api(runs,body,403)).error,"confirmation_required");
      const challenge=await api(runs,{...body,confirmation:"prepare"});
      body={plugin,params:challenge.params,confirmation_id:challenge.confirmation_id,confirm:true};
    }
    const {run_id}=await api(runs,body,202);
    const dispatch=await next();
    assert.equal(dispatch.type,"plugin_run");
    assert.equal(dispatch.version,version);
    assert.equal(dispatch.descriptor_sha256??null,prior.descriptor_sha256);
    send({type:"plugin_result",run_id,report});
    const result=()=>api(runs+"/"+run_id);
    await until(async()=> (await result()).finished_at);
    const finished=await result();
    assert.equal(finished.status,"succeeded",finished.code);
    assert.deepEqual(finished.report,report);
    if(slug==="media") {
      const cached=await api(runs,body);
      assert.equal(cached.cached,true);
      assert.equal(cached.version,version);
      assert.deepEqual(cached.report,report);
      const sharePath=runs.replace(/plugin-runs$/,"plugin-shares?plugin="+plugin);
      const {share}=await api(sharePath,{run_id,hours:1,include_text:false},201);
      const snapshot=await api("public/plugin-report",{token:share.token});
      assert.equal(snapshot.plugin.version,version);
      assert.deepEqual(snapshot.results,report.results);
    }
    const update={action:"update"};
    if(hardware) {
      assert.equal((await api(manage,update,403)).error,"confirmation_required");
      update.approved_permissions=["cpu.multithread"];
    }
    const job=await api(manage,update,202);
    const command=await next();
    assert.equal(command.action,"update");
    assert.equal(command.version,to);
    assert.equal(command.descriptor_sha256??null,target.descriptor_sha256);
    assert.deepEqual(command.release,current.artifacts["linux-aarch64"]);
    send({...command,type:"plugin_managed",ok:true,plugins:[fresh]});
    await until(async()=> (await api(manage+"/"+job.request_id)).status==="succeeded");
    assert.equal(ui.nodePlugin(await row(),plugin),current);
    assert.equal(ui.pluginInfo(await row(),current).ready,true);
    assert.deepEqual((await result()).report,report);
    assert.equal((await result()).fresh,false);
    assert.equal((await api(manage,{action:"update"},409)).error,"already_current");
    if(prior.descriptor_sha256) {
      const fake=await connect({...old,descriptor_sha256:"f".repeat(64)});
      assert.equal(ui.nodePlugin(await fake.row(),plugin),current);
      await api(fake.runs,hardware?{plugin,confirmation:"prepare"}:{plugin},409);
      assert.equal((await api(fake.manage,update,409)).error,"verification_failed");
    }
    if(hardware) {
      const older=await connect(old,"0.12.0");
      assert.equal(ui.pluginInfo(await older.row(),previous).ready,true);
      assert.equal(ui.pluginInfo(await older.row(),current).needsUpgrade,true);
      assert.equal((await api(older.manage,update,409)).error,"unsupported_version");
    }
  });
});
