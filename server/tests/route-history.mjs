// Real dispatch, Agent report validation and SQLite history. No network I/O.
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {test} from "node:test";
import {PluginStore,normalize} from "../src/plugins.js";
import {beforePublication,testManifest} from "./signed-plugin-fixture.mjs";
import {draft,manifest,routeRows,sample} from "./tcproute-fixture.mjs";
import backtrace from "../../plugins/backtrace/report.example.json" with {type:"json"};
import media from "../../plugins/media/next/report.example.json" with {type:"json"};

const origin="https://panel.invalid", tcp=manifest.id, icmp=backtrace.plugin;
const base={carriers:["ct"],rounds:1};
const week=7*86400_000;
function request(body,plugin=tcp) {
  return new Request(origin+"/api/plugin-runs?plugin="+plugin,{method:body?"POST":"GET",
    headers:{origin,"content-type":"application/json"},body:JSON.stringify(body)});
}

function fixture(t) {
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  const sql={exec(query,...args) {
    if (/^\s*CREATE/i.test(query)) return db.exec(query);
    const rows=db.prepare(query).all(...args);
    return {toArray:()=>rows,one:()=>rows[0],[Symbol.iterator]:()=>rows.values()};
  }};
  const frames=[];
  const attachment=server=>({server_id:server,connection:"connection-"+server,
    capabilities:["plugins_v1","plugin_generic_v1","plugin_manage_v1","plugin_install_v1"],
    agent_version:"0.13.0",arch:"aarch64",plugins_reported_at:Date.now(),
    plugins:[...store.registry.values()].map(({id,version,schema_version,descriptor_sha256})=>
      ({id,version,schema_version,descriptor_sha256,enabled:true}))});
  const storage={transactionSync(fn) {
    db.exec("BEGIN");
    try { const value=fn(); db.exec("COMMIT"); return value; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  }};
  const hub={sql,ctx:{storage,waitUntil(){}},wakeBy:async()=>{},
    serverRow:id=>({id}),agentSocket:id=>({deserializeAttachment:()=>attachment(id),
      send:raw=>frames.push(JSON.parse(raw))})};
  const entries=beforePublication(hub,manifest);
  let store=new PluginStore(hub,entries);
  store.accept([{manifest}]);
  async function restart(release) {
    store=new PluginStore(hub,entries);
    // Simulate a deployment with a different approved descriptor, same version.
    if (release) {
      db.exec("DELETE FROM plugin_pins");
      store.accept([{manifest:release}]);
    } else await store.ready();
  }
  async function api({server="A",plugin=tcp,id,body,status=200}={}) {
    const response=await store.route(request(body,plugin),server,id);
    const data=await response.json();
    assert.equal(response.status,status,data.error);
    assert.equal(response.headers.get("cache-control"),"no-store");
    return data;
  }
  async function start(server="A",plugin=tcp,params=base) {
    t.mock.timers.tick(121_000);
    const job=await api({server,plugin,body:{plugin,params,refresh:true},status:202});
    assert.equal(job.route_changes,undefined);
    const frame=frames.at(-1);
    assert.equal(job.run_id,frame.run_id);
    return frame;
  }
  function result(server,frame,report) {
    const msg={type:"plugin_result",protocol_version:1,run_id:frame.run_id,report};
    store.message(attachment(server),msg,JSON.stringify(msg));
  }
  async function probe({server="A",params={},alternate=false,peer}={}) {
    const frame=await start(server,tcp,{...base,...params});
    // Use complete paths and the same destination for both rounds. Replace
    // one transit AS without relying on a change in TTL or response time.
    const rows=routeRows(frame.params).filter(r=>r.hop===2 || r.hop>=4);
    for (const row of rows) {
      if (row.hop===2 && alternate) Object.assign(row,{asn:10099,line:"cug",country:"HK",
        address:row.ip==="4"?"43.251.13.1":"2401:8a00::1"});
      if (row.target.endsWith("_ct") && row.hop===4)
        Object.assign(row,{asn:4134,line:"ct163",address:row.ip==="4"?"202.97.40.101":"2400:9380:8001::1"});
      if (peer && row.status==="reached") row.address=peer;
      row.hop-=row.hop===2?1:2;
    }
    const report={...sample,results:rows};
    result(server,frame,report);
    const run=await api({server,id:frame.run_id});
    assert.equal(run.status,"succeeded",run.code);
    assert.deepEqual(run.report,report);
    return run;
  }
  const stateCount=server=>sql.exec("SELECT COUNT(*) AS n FROM plugin_route_state WHERE server_id=?",server).one().n;
  return {frames,attachment,api,start,result,probe,restart,stateCount,get store(){return store;}};
}

test("confirmations survive a cold start and reach automation once despite duplicate frames and cache hits",async t=>{
  const f=fixture(t);
  const first=await f.probe();
  assert.equal(first.route_changes[0].status,"baseline");
  const pending=await f.probe({alternate:true});
  assert.equal(pending.route_changes[0].status,"pending");
  await f.restart();
  const completions=[];
  f.store.automation.revision=()=>"subscribed";
  f.store.automation.finish=(_row,_report,_now,changes)=>completions.push(changes);
  const changed=await f.probe({alternate:true});
  const [delta]=changed.route_changes;
  assert.equal(delta.status,"changed");
  assert.equal(delta.target,"bj_ct");
  assert.equal(delta.ip,"4");
  assert.equal(delta.before[0],3257);
  assert.equal(delta.after[0],10099);
  assert.equal(delta.previous_at,first.created_at);
  assert.deepEqual(completions,[changed.route_changes]);
  f.result("A",f.frames.at(-1),first.report);
  const cached=await f.api({body:{plugin:tcp,params:base}});
  assert.equal(cached.cached,true);
  assert.equal(cached.run_id,changed.run_id);
  assert.deepEqual(cached.route_changes,changed.route_changes);
  assert.deepEqual(completions,[changed.route_changes]);
  assert.equal(f.frames.length,3);
  await f.restart();
  const next=await f.probe({alternate:true});
  assert.equal(next.route_changes[0].status,"unchanged");
  assert.deepEqual(await f.api({id:changed.run_id}),changed);
  await f.api({id:changed.run_id,server:"B",status:404});
  await f.api({id:changed.run_id,plugin:icmp,status:404});
});

test("history follows each target across option changes and stays scoped to server, peer, family and signed release",async t=>{
  const f=fixture(t);
  await f.probe({params:{carriers:["ct","cm"]}});
  const cases=[{server:"B"},{params:{ip:"6"}},{params:{region:"gd"}},{peer:"1.119.128.9"}];
  for (const options of cases) {
    const run=await f.probe({...options,alternate:true});
    assert.equal(run.route_changes[0].status,"baseline",JSON.stringify(options));
    assert.equal(run.route_changes[0].ip,options.params?.ip ?? "4");
  }
  const many=await f.probe({alternate:true,params:{carriers:["cm","ct","cu"],rounds:2,timeout_ms:700}});
  assert.deepEqual(Object.fromEntries(many.route_changes.map(r=>[r.target,r.status])),
    {bj_cm:"changed",bj_ct:"changed",bj_cu:"baseline"});
  const release=await testManifest({report:draft.report,...draft});
  assert.notEqual(release.descriptor_sha256,manifest.descriptor_sha256);
  await f.restart(release);
  assert.equal((await f.probe()).route_changes[0].status,"baseline");
});

test("ICMP has its own history even with a shared peer, and one missing reply never confirms a change",async t=>{
  const f=fixture(t);
  const rows=backtrace.results.filter(r=>r.target==="bj_ct" && r.hop>2).map((r,i)=>({...r,hop:i+1}));
  await f.probe({peer:rows.at(-1).address});
  async function check(change,scheduled=false) {
    const params={targets:["bj_ct"]};
    if (scheduled) {
      t.mock.timers.tick(300_000);
      const m=f.store.registry.get(icmp);
      assert.equal(f.store.scheduled({id:"A"},m,normalize(params,m),Date.now()),"started");
    } else await f.start("A",icmp,params);
    const frame=f.frames.at(-1);
    const results=structuredClone(rows);
    Object.assign(results[0],change);
    f.result("A",frame,{...backtrace,results});
    const run=await f.api({plugin:icmp,id:frame.run_id});
    assert.equal(run.status,"succeeded",run.code);
    return run.route_changes[0];
  }
  assert.equal((await check()).status,"baseline");
  assert.equal((await check({address:null,status:"timeout",asn:null,country:null,line:"unknown",rtt_ms:null})).status,"insufficient");
  const cn2={asn:4809,address:"1.81.92.1",line:"cn2"};
  assert.equal((await check(cn2)).status,"pending");
  const changed=await check(cn2,true);
  assert.equal(changed.status,"changed");
  assert.deepEqual(changed.before,[4134]);
  assert.deepEqual(changed.after,[4809]);
  assert.equal((await check(cn2)).status,"unchanged");
});

test("invalid reports, management acknowledgements and other plugins leave private comparisons alone",async t=>{
  const f=fixture(t);
  const first=await f.probe();
  const bad=await f.start();
  f.result("A",bad,{...first.report,route_changes:first.route_changes});
  const {latest,previous}=await f.api();
  assert.equal(latest.code,"invalid_report");
  assert.equal(latest.route_changes,undefined);
  assert.deepEqual(previous,first);
  const response=await f.store.manage(request({action:"disable"}),"A",tcp);
  assert.equal(response.status,202);
  const {request_id}=await response.json(), att=f.attachment("A");
  f.store.managed(att,{protocol_version:1,request_id,plugin:tcp,action:"disable",version:manifest.version,
    ok:true,capabilities:att.capabilities,plugins:att.plugins.map(p=>({...p,enabled:p.id!==tcp}))});
  assert.equal(f.store.one("run_id=?",request_id).status,"succeeded");
  await f.api({id:request_id,status:404});
  assert.deepEqual(await f.api(),{latest,previous});
  const other=await f.start("A",media.plugin,{services:["netflix"],ip:"4"});
  f.result("A",other,{...media,results:media.results.slice(0,1)});
  const run=await f.api({plugin:media.plugin,id:other.run_id});
  assert.equal(run.status,"succeeded",run.code);
  assert.equal(run.route_changes,undefined);
});

test("expired baselines are ignored even before sweeping and node deletion removes only that node's history",async t=>{
  const f=fixture(t);
  const old=await f.probe();
  await f.probe({server:"expired"});
  assert.equal(f.stateCount("expired"),1);
  t.mock.timers.tick(week);
  assert.equal((await f.probe({alternate:true})).route_changes[0].status,"baseline");
  f.store.sweep();
  assert.equal(f.stateCount("expired"),0);
  assert.equal(f.stateCount("A"),1);
  await f.api({id:old.run_id,status:404});
  const other=await f.probe({server:"B"});
  f.store.removeServer("A");
  assert.equal(f.stateCount("A"),0);
  assert.equal(f.stateCount("B"),1);
  assert.equal((await f.api()).latest,null);
  await f.restart();
  assert.equal((await f.probe()).route_changes[0].status,"baseline");
  assert.equal((await f.probe({server:"B"})).route_changes[0].status,"unchanged");
  assert.equal((await f.api({server:"B",id:other.run_id})).run_id,other.run_id);
});

test("upgrading existing run storage preserves historical reports without inventing alerts",async t=>{
  const f=fixture(t);
  const first=await f.probe();
  f.store.sql.exec("ALTER TABLE plugin_runs DROP COLUMN route_changes");
  f.store.sql.exec("DROP TABLE plugin_route_state");
  await f.restart();
  const restored=await f.api({id:first.run_id});
  assert.deepEqual(restored.report,first.report);
  assert.equal(restored.route_changes,undefined);
  assert.equal((await f.probe({alternate:true})).route_changes[0].status,"baseline");
});

test("failure to save a comparison rolls back both its baseline and the report",async t=>{
  const f=fixture(t), frame=await f.start();
  const report={...sample,results:routeRows(frame.params)};
  f.store.sql.exec(`CREATE TRIGGER reject_history BEFORE UPDATE OF route_changes ON plugin_runs
    BEGIN SELECT RAISE(ABORT,'simulated write failure'); END;`);
  assert.throws(()=>f.result("A",frame,report),/simulated write failure/);
  assert.equal(f.stateCount("A"),0);
  const pending=await f.api({id:frame.run_id});
  assert.equal(pending.status,"pending");
  assert.equal(pending.report,null);
  f.store.sql.exec("DROP TRIGGER reject_history");
  f.result("A",frame,report);
  assert.equal((await f.api({id:frame.run_id})).route_changes[0].status,"baseline");
});

test("the opted-in pipeline delivers one private notice for two targets, including on a cold Hub",async t=>{
  const f=fixture(t);
  const sent=[], tasks=[];
  const hub=f.store.hub;
  hub.auth={active:()=>true};
  hub.alertConfig=()=>({webhook_enabled:true,webhook_url:"https://hook.invalid"});
  hub.ctx.waitUntil=task=>tasks.push(task);
  hub.sendAlert=async event=>{sent.push(event);return {webhook:"ok"};};
  const params={carriers:["ct","cm"]};
  await f.probe({params});
  const endpoint=origin+"/api/servers/A/plugins/"+tcp+"/automation";
  const auto=f.store.automation;
  const {version,revision,descriptor_sha256,config}=await (await auto.route(new Request(endpoint),"A",tcp)).json();
  const save=await auto.route(new Request(endpoint,{method:"POST",headers:{origin,"content-type":"application/json"},
    body:JSON.stringify({version,revision,descriptor_sha256,config:{...config,
      enabled:true,events:["route_changed"],channels:["webhook"]}})}),"A",tcp,{id:"local"});
  assert.equal(save.status,200);
  await f.probe({params,alternate:true});
  assert.equal(sent.length,0);
  await f.restart();
  const changed=await f.probe({params,alternate:true});
  f.result("A",f.frames.at(-1),changed.report);
  assert.equal((await f.api({body:{plugin:tcp,params:{...base,...params}}})).cached,true);
  await f.probe({params,alternate:true});
  await Promise.all(tasks);
  assert.equal(sent.length,1);
  assert.equal(sent[0].event,"plugin_route_changed");
  assert.match(sent[0].message,/2 条回程线路/);
  assert.doesNotMatch(JSON.stringify(sent),/bj_|AS\d|202\.97|10\.0\.0\.1|results|route_changes/);
  const ref=new URL(sent[0].report_url).hash.split("=")[1];
  const notice=await f.store.automation.notice(ref).json();
  assert.equal(notice.run_id,changed.run_id);
  const run=await f.api({id:notice.run_id});
  assert.deepEqual(run.route_changes.map(r=>r.status),["changed","changed"]);
});
