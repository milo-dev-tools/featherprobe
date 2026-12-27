// Exercise the real Hub routes, audit trail, alarms and result handlers.
// Only the clock, DO storage facade, sockets and outbound HTTP are simulated.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {test} from "node:test";
import {restoreDescriptor} from "../src/project-catalog.js";
import {Hub} from "../src/index.js";
import mediaReport from "../../plugins/media/next/report.example.json" with {type:"json"};
import loadReport from "../../plugins/load/next/report.example.json" with {type:"json"};
import benchmarkReport from "../../plugins/benchmark/deep/report.example.json" with {type:"json"};
import networkReport from "../../plugins/benchmark/previous/report.example.json" with {type:"json"};

const media = mediaReport.plugin, load = loadReport.plugin, benchmark = benchmarkReport.plugin;
const interval = 5 * 60_000;
const origin = "https://panel.invalid";
const defaults = {enabled:false,channels:[],events:[],cooldown_min:30,rule:null,
  schedule:false,interval_min:60,params:null};
const notify = {enabled:true,channels:["webhook"],events:["completed"]};
const mediaParams = {services:["netflix"],ip:"4",jobs:1,timeout:3};
const scheduled = {schedule:true,interval_min:5,params:mediaParams};
function report(status="reachable") {
  const row = {...mediaReport.results[0]};
  if (status==="restricted") Object.assign(row,{
    status,reason:"region_title",access:"region_blocked",region_hint:null,region_source:null,
  });
  return {...mediaReport,results:[row]};
}
function edit({revision,version,descriptor_sha256,config}, changes) {
  return {revision,version,descriptor_sha256,config:{...config,...changes}};
}

async function fixture(t) {
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const db = new DatabaseSync(":memory:");
  t.after(()=>db.close());
  const sql = {exec(query,...args) {
    if (/^\s*CREATE/i.test(query)) return db.exec(query);
    const statement = db.prepare(query);
    if (/^\s*SELECT|\bRETURNING\b/i.test(query)) {
      const rows = statement.all(...args);
      return {toArray:()=>rows,one:()=>rows[0],[Symbol.iterator]:()=>rows.values()};
    }
    return {rowsWritten:statement.run(...args).changes};
  }};
  const env = {ADMIN_PASSWORD:randomUUID(),SESSION_SECRET:randomUUID(),ALERT_TG_API_BASE:"https://telegram.invalid"};
  const creds = {tg_enabled:true,tg_bot_token:"12345:private_test_token",tg_chat_id:"12345",
    webhook_enabled:true,webhook_url:"https://hook.invalid/private_test_path"};
  const sockets = new Map(), pending = [], telegram = [], webhook = [], unexpected = [];
  let wake = null, hub, cookie = "", deliveryStatus = 200;
  t.mock.method(globalThis,"fetch",async (url,init)=>{
    if ((init.method ?? "GET") === "GET" && (url === "https://console.featherprobe.com/api/plugins" ||
        url === "https://api.github.com/repos/milo-dev-tools/featherprobe/releases?per_page=20"))
      return new Response(null,{status:503});
    if (init.method!=="POST" || init.redirect!=="manual" || !init.signal) unexpected.push("unbounded notification");
    if (url===creds.webhook_url) webhook.push(JSON.parse(init.body));
    else if (url===env.ALERT_TG_API_BASE+"/bot"+creds.tg_bot_token+"/sendMessage") telegram.push(JSON.parse(init.body));
    else unexpected.push(String(url));
    return Response.json({ok:deliveryStatus===200},{status:deliveryStatus});
  });
  t.after(()=>assert.deepEqual(unexpected,[]));
  const ctx = {
    storage:{sql,getAlarm:async()=>wake,setAlarm:async time=>{wake=time;},transactionSync:fn=>{
      db.exec("BEGIN");
      try { const result=fn(); db.exec("COMMIT"); return result; }
      catch(e) { db.exec("ROLLBACK"); throw e; }
    }},
    waitUntil(task){pending.push(task);},
    getWebSockets(tag) {
      if (tag==="agent") return [...sockets.values()];
      const socket = sockets.get(tag?.slice(6));
      return tag?.startsWith("agent:") && socket ? [socket] : [];
    },
  };
  const flush = async()=>{while (pending.length) await Promise.all(pending.splice(0));};
  const boot = ()=>{hub=new Hub(ctx,env);};
  boot();
  const tick = ms=>t.mock.timers.tick(ms);
  async function alarm(ms=0) {
    tick(ms);
    wake = null;
    await hub.alarm();
    await flush();
  }
  async function request(path,body,status=200,options={}) {
    const method = options.method || (body ? "POST" : "GET");
    const response = await hub.fetch(new Request(origin+"/api/"+path,{
      method,headers:{cookie,origin,"content-type":"application/json",...options.headers},
      body:typeof body==="string" ? body : JSON.stringify(body),
    }));
    await flush();
    const data = await response.json();
    assert([status].flat().includes(response.status),method+" "+path+" "+response.status+" "+(data.error||""));
    if (path==="login") cookie=response.headers.get("set-cookie").split(";")[0];
    if (path.endsWith("/automation") && response.ok) {
      assert.match(response.headers.get("cache-control"),/no-store/);
      assert.doesNotMatch(JSON.stringify(data),/private_test_|tg_chat_id|webhook_url|bot_token/);
    }
    return data;
  }
  const channels = (change={})=>request("settings/alerts",{...creds,...change},200,{method:"PUT"});
  const login = ()=>request("login",{password:env.ADMIN_PASSWORD});
  await login();
  const {plugins} = await request("plugins");
  async function node(name="Node A") {
    const {id} = await request("servers",{name},201);
    const root="servers/"+id, runs=root+"/plugin-runs";
    const path=plugin=>root+"/plugins/"+plugin+"/automation";
    const get=plugin=>request(path(plugin));
    const save=async(plugin,changes,status)=>request(path(plugin),edit(await get(plugin),changes),status);
    const installed=plugins.map(({id,version,schema_version,descriptor_sha256})=>
      ({id,version,schema_version,descriptor_sha256,enabled:true}));
    const frames=[];
    let att={role:"agent",connection:randomUUID(),server_id:id,connected_at:Date.now()};
    const socket={readyState:1,deserializeAttachment:()=>structuredClone(att),serializeAttachment:data=>{att=data;},
      send:raw=>frames.push(JSON.parse(raw)),close:()=>sockets.delete(id)};
    sockets.set(id,socket);
    async function send(msg) {
      await hub.webSocketMessage(socket,JSON.stringify({protocol_version:1,...msg}));
      await flush();
    }
    const inventory=(items=installed,type="plugins_updated")=>send({type,plugins:items,
      capabilities:["plugins_v1","plugin_generic_v1","plugin_benchmark_v1","plugin_ssh_summary_v1"],
      hostname:"test-host.invalid",agent_version:"0.13.0",arch:"aarch64"});
    await inventory(installed,"hello");
    const run=(plugin=media,params=mediaParams)=>request(runs,{plugin,params,refresh:true},202);
    const result=(value=report(),frame=frames.at(-1))=>send({type:"plugin_result",run_id:frame.run_id,report:value});
    return {id,root,runs,path,get,save,installed,frames,socket,inventory,send,run,result};
  }
  return {boot,alarm,tick,node,request,login,channels,telegram,webhook,db,flush,get hub(){return hub;},get wake(){return wake;},
    failDeliveries:()=>{deliveryStatus=503;}};
}

test("settings default to off and require a session, same origin, available channels and the current revision",async t=>{
  const f = await fixture(t), a = await f.node(), b = await f.node("Node B");
  const path = a.path(media);
  await f.request(path,undefined,401,{headers:{cookie:""}});
  const initial = await a.get(media);
  assert.deepEqual(initial.config,defaults);
  assert.equal(initial.revision,null);
  assert.equal(initial.next_at,null);
  assert.deepEqual(initial.channels,{telegram:false,webhook:false});
  const post = edit(initial,notify);
  await f.request(path,post,401,{headers:{cookie:""}});
  await f.request(path,post,403,{headers:{origin:"https://elsewhere.invalid"}});
  assert.equal((await f.request(path,post,400)).error,"alert_channel_unavailable");
  await f.channels();
  assert.deepEqual((await a.get(media)).channels,{telegram:true,webhook:true});
  await a.run();
  await a.result();
  assert.deepEqual(f.webhook,[]);
  for (const change of [
    {events:[]},{events:["changed","changed"]},{events:["install"]},
    {channels:[]},{channels:["email"]},{channels:["telegram","telegram"]},
    {cooldown_min:0},{cooldown_min:1441},{webhook_url:"https://elsewhere.invalid"},
    {...scheduled,interval_min:4},{...scheduled,interval_min:10081},{...scheduled,params:{ip:"invalid"}},
  ]) await f.request(path,edit(initial,{...notify,...change}),400);
  for (const raw of ['"cooldown_min":30.0','"cooldown_min":30,"cooldown_min":30'])
    await f.request(path,JSON.stringify(post).replace('"cooldown_min":30',raw),400);
  await f.request(path,{...post,version:"0.1.1"},409);
  await f.request(path,{...post,descriptor_sha256:"0".repeat(64)},409);
  assert.equal((await a.get(media)).revision,null);
  const saved = await f.request(path,post);
  assert.ok(saved.revision);
  assert.deepEqual(saved.config,post.config);
  assert.equal((await f.request(path,post,409)).error,"conflict");
  f.boot();
  assert.deepEqual((await a.get(media)).config,post.config);
  assert.deepEqual((await a.get(load)).config,defaults);
  assert.deepEqual((await b.get(media)).config,defaults);
  assert.equal(a.frames.length,1);
});

test("manual delivery uses selected channels only, deduplicates late frames and never replays a cached result",async t=>{
  const f = await fixture(t), a = await f.node();
  await f.channels();
  await a.save(media,{...notify,channels:["telegram","webhook"]});
  const run = await a.run();
  f.boot();
  await a.result();
  await a.result();
  await a.send({type:"plugin_error",run_id:run.run_id,code:"plugin_failed"});
  const hit = await f.request(a.runs,{plugin:media,params:mediaParams});
  assert.equal(hit.cached,true);
  assert.equal(hit.run_id,run.run_id);
  assert.ok(!("notice_ref" in hit || "automation_rev" in hit));
  assert.equal(a.frames.length,1);
  assert.equal(f.webhook.length,1);
  assert.equal(f.telegram.length,1);
  const event = f.webhook[0];
  assert.equal(event.event,"plugin_completed");
  assert.equal(event.plugin,media);
  assert.equal(event.server_id,a.id);
  const url=new URL(event.report_url);
  assert.equal(url.origin,origin);
  assert.equal(url.pathname,"/");
  assert.equal(url.search,"");
  assert.match(url.hash,/^#plugin-report=[a-f0-9-]{36}$/);
  const notice="plugin-notices/"+url.hash.split("=")[1];
  assert.notEqual(notice,"plugin-notices/"+run.run_id);
  await f.request(notice,undefined,401,{headers:{cookie:""}});
  await f.request("plugin-notices/"+run.run_id,undefined,404);
  assert.deepEqual(await f.request(notice),{server_id:a.id,plugin:media,run_id:run.run_id});
  assert.equal(f.telegram[0].text,event.message);
  assert.equal(f.telegram[0].link_preview_options.is_disabled,true);
  assert.ok(event.message.includes(event.report_url));
  assert.doesNotMatch(JSON.stringify([event,f.telegram,a.frames]),/title_metadata|region_title|catalog_visible|region_blocked|dns_evidence|private_test_|test-host|region_source|results|http_status/);
  const receipt=(await a.get(media)).last_delivery;
  assert.equal(receipt.telegram,"ok");
  assert.equal(receipt.webhook,"ok");
  await f.channels({tg_enabled:false});
  f.tick(31*60_000);
  await a.run();
  await a.result();
  assert.equal(f.telegram.length,1);
  assert.equal(f.webhook.length,2);
  assert.equal((await f.request(notice)).run_id,run.run_id);
  f.tick(7*86400_000);
  await f.login();
  await f.request(notice,undefined,404);
});

test("anomaly, cooldown and recovery state survive hibernation without posting the report",async t=>{
  const f = await fixture(t), a = await f.node();
  await f.channels();
  await a.save(media,{...notify,events:["abnormal","recovered"]});
  for (const status of ["reachable","restricted","restricted","reachable"]) {
    f.boot();
    f.tick(61_000);
    await a.run();
    await a.result(report(status));
  }
  assert.deepEqual(f.webhook.map(e=>e.event),["plugin_abnormal","plugin_recovered"]);
  assert.deepEqual(f.telegram,[]);
  assert.doesNotMatch(JSON.stringify(f.webhook),/title_metadata|region_title|catalog_visible|region_blocked|dns_evidence|region_hint/);
});

test("numeric thresholds are bound to the selected metric, never a process row or the whole report",async t=>{
  const f = await fixture(t), a = await f.node();
  await f.channels();
  const rule = {field:"value",op:"gt",value:32.5,match:{key:"kind",value:"cpu_busy"}};
  const config = {...notify,events:["abnormal","recovered"],rule};
  for (const change of [{field:"name"},{op:"eval"},{match:{key:"kind",value:"unlisted"}}])
    await a.save(load,{...config,rule:{...rule,...change}},400);
  await a.save(load,config);
  for (const value of [32.4,33,20]) {
    f.tick(61_000);
    const sample=structuredClone(loadReport);
    sample.results.find(r=>r.kind==="cpu_busy").value=value;
    await a.run(load,{processes:"top"});
    await a.result(sample);
  }
  assert.deepEqual(f.webhook.map(e=>e.event),["plugin_abnormal","plugin_recovered"]);
  assert.doesNotMatch(JSON.stringify(f.webhook),/postgres|nginx|cpu_top|rss_top|pid|results/);
});

test("the shared DO alarm runs the saved parameters once per slot and skips missed intervals",async t=>{
  const f = await fixture(t), a = await f.node();
  const setting = await a.save(media,scheduled);
  assert.equal(setting.next_at,Date.now()+interval);
  assert.equal(f.wake,setting.next_at);
  f.boot();
  await f.alarm(interval-1);
  assert.equal(a.frames.length,0);
  assert.equal(f.wake,setting.next_at);
  await f.alarm(1);
  assert.equal(a.frames.length,1);
  const job=a.frames[0];
  assert.equal(job.type,"plugin_run");
  assert.deepEqual(job.params,mediaParams);
  const history=await f.request(a.runs+"/"+job.run_id);
  assert.equal(history.trigger,"scheduled");
  assert.equal(history.actor,"system");
  assert.equal(history.status,"pending");
  assert.equal(f.wake,history.deadline);
  await a.result();
  f.boot();
  await f.alarm();
  assert.equal(a.frames.length,1);
  assert.equal(f.wake,Date.now()+interval);
  await f.alarm(4*interval);
  assert.equal(a.frames.length,2);
  assert.notEqual(a.frames[1].run_id,job.run_id);
  await a.result();
  assert.ok((await a.get(media)).next_at>Date.now());
  const {events}=await f.request("audit?category=operation&action=plugin.scheduled");
  assert.equal(events.length,4);
  assert.deepEqual(events.map(e=>e.status),["success","pending","success","pending"]);
  assert.ok(events.every(e=>e.actor==="system" && e.detail.plugin===media));
  assert.doesNotMatch(JSON.stringify(events),/services|netflix|title_metadata|region_title|catalog_visible|region_blocked|dns_evidence/);
  await a.save(media,defaults);
  await f.alarm(interval);
  assert.equal(a.frames.length,2);
  assert.equal((await a.get(media)).next_at,null);
  assert.deepEqual(f.webhook,[]);
  assert.deepEqual(f.telegram,[]);
});

test("busy, rate-limited and offline agents are skipped without overlapping or delaying other nodes",async t=>{
  const f = await fixture(t), busy = await f.node(), offline=await f.node("Offline"),
    peer=await f.node("Peer"), recent=await f.node("Recent");
  for (const node of [busy,offline,peer,recent]) await node.save(media,scheduled);
  offline.socket.close();
  f.tick(interval-1000);
  await busy.run(load,{processes:"summary"});
  await recent.run();
  await recent.result();
  await f.alarm(1000);
  assert.equal(busy.frames.length,1);
  assert.equal((await busy.get(media)).last_status,"busy");
  assert.equal(offline.frames.length,0);
  assert.equal((await offline.get(media)).last_status,"offline");
  assert.equal(recent.frames.length,1);
  assert.equal((await recent.get(media)).last_status,"rate_limited");
  assert.equal(peer.frames.length,1);
  assert.equal((await peer.get(media)).last_status,"started");
  await peer.result();
  await busy.send({type:"plugin_error",run_id:busy.frames[0].run_id,code:"cancelled"});
  await f.alarm();
  assert.equal(busy.frames.length,1);
  assert.equal(peer.frames.length,1);
  assert.equal((await busy.get(media)).next_at,Date.now()+interval);
  await f.alarm(interval);
  assert.equal(busy.frames.length,2);
  assert.equal(recent.frames.length,2);
  assert.equal(offline.frames.length,0);
});

test("two schedules on one agent never overlap and are staggered on the next cycle",async t=>{
  const f=await fixture(t), a=await f.node();
  await a.save(media,scheduled);
  await a.save(load,{...scheduled,params:{processes:"summary"}});
  await f.alarm(interval);
  assert.equal(a.frames.length,1);
  const first=a.frames[0], second=first.plugin===media ? load : media;
  const skipped=await a.get(second);
  assert.equal(skipped.last_status,"busy");
  assert.equal(skipped.next_at,Date.now()+interval+60_000);
  const cancel=()=>a.send({type:"plugin_error",run_id:a.frames.at(-1).run_id,code:"cancelled"});
  await cancel();
  await f.alarm(interval);
  assert.equal(a.frames[1].plugin,first.plugin);
  await cancel();
  await f.alarm(60_000);
  assert.equal(a.frames[2].plugin,second);
  assert.equal(a.frames.find(job=>job.plugin===load).params.processes,"summary");
});

test("a changed signed inventory, disable or uninstall invalidates the saved authority even after re-enable",async t=>{
  const f=await fixture(t), a=await f.node();
  const plan={...scheduled,params:{processes:"summary",seconds:2}};
  for (const patch of [{enabled:false},null,{descriptor_sha256:"c".repeat(64)},{version:"0.3.0"}]) {
    const saved=await a.save(load,plan);
    assert.ok(saved.next_at);
    const modified=a.installed.flatMap(entry=>entry.id!==load ? [entry] : patch ? [{...entry,...patch}] : []);
    await a.inventory(modified);
    await a.inventory();
    f.boot();
    await f.alarm(interval);
    assert.equal(a.frames.length,0);
    const invalid=await a.get(load);
    assert.equal(invalid.stale,true);
    assert.equal(invalid.next_at,null);
    assert.notEqual(invalid.revision,saved.revision);
    await f.request(a.path(load),edit(saved,plan),409);
  }
  await a.save(load,plan);
  await f.request(a.root,undefined,200,{method:"DELETE"});
  await f.alarm(interval);
  assert.equal(a.frames.length,0);
  await f.request(a.path(load),undefined,404);
});

test("a security schedule can only collect the masked summary, even if a manual run requested full detail",async t=>{
  const f=await fixture(t), a=await f.node();
  const id="featherprobe-security";
  await a.save(id,{...scheduled,params:{detail:"full",hours:24}},400);
  await a.save(id,{...scheduled,params:{detail:"summary",hours:24}});
  await f.alarm(interval);
  assert.equal(a.frames.length,1);
  assert.equal(a.frames[0].plugin,id);
  assert.deepEqual(a.frames[0].params,{detail:"summary",hours:24});
  assert.equal(a.frames[0].action,undefined);
});

test("high-cost runs remain interactive, SSH actions and process lists cannot be scheduled",async t=>{
  const f=await fixture(t), a=await f.node();
  await f.channels();
  assert.equal((await a.get(benchmark)).can_schedule,false);
  assert.equal((await a.save(benchmark,{...scheduled,params:{}},403)).error,"schedule_denied");
  for (const params of [{},{processes:"top"},{action:"ssh_summary"},{processes:"summary",proof:"invalid"}])
    await a.save(load,{...scheduled,params},400);
  await a.save(benchmark,notify);
  await f.alarm(interval);
  assert.equal(a.frames.length,0);
  await f.request(a.runs,{plugin:benchmark},403);
  const params={items:["cpu","memory","disk","network"],cpu_threads:4,memory_mode:"deep"};
  const challenge=await f.request(a.runs,{plugin:benchmark,params,confirmation:"prepare"});
  const start={plugin:benchmark,params:challenge.params,confirm:true,multithread_confirmed:true,confirmation_id:challenge.confirmation_id};
  await f.request(a.runs,start,202);
  assert.equal(a.frames.length,1);
  assert.equal(a.frames[0].benchmark.confirmed,true);
  assert.equal(a.frames[0].benchmark.multithread_confirmed,true);
  // The deep sample has no throughput rows. Reuse the measured 10 MiB network fixture.
  const sample=structuredClone(benchmarkReport);
  sample.results.splice(9,9,...networkReport.results.slice(9,18));
  sample.results.push(...networkReport.results.filter(row=>row.rank>0));
  await a.result(sample);
  assert.equal(f.webhook.length,1);
  assert.equal(f.webhook[0].event,"plugin_completed");
  assert.doesNotMatch(JSON.stringify(f.webhook),/confirmation_id|disk_file_mib|cpu_score/);
  await f.alarm(3*interval);
  assert.equal(a.frames.length,1);
});

test("scheduled timeouts and failed runs notify exactly once, delivery errors never rerun a plugin",async t=>{
  const f=await fixture(t), a=await f.node();
  await f.channels();
  await a.save(media,{...scheduled,...notify,events:["failed"],cooldown_min:1});
  await f.alarm(interval);
  const first=a.frames[0];
  f.boot();
  await f.alarm((first.timeout_sec+5)*1000);
  assert.equal((await f.request(a.runs+"/"+first.run_id)).status,"timed_out");
  await a.result();
  await f.alarm();
  assert.deepEqual(f.webhook.map(e=>e.event),["plugin_failed"]);
  await f.alarm((await a.get(media)).next_at-Date.now());
  assert.equal(a.frames.length,2);
  f.failDeliveries();
  const error={type:"plugin_error",run_id:a.frames[1].run_id,code:"unexpected_private_detail"};
  await a.send(error);
  await a.send(error);
  await f.alarm();
  assert.deepEqual(f.webhook.map(e=>e.event),["plugin_failed","plugin_failed"]);
  assert.equal((await a.get(media)).last_delivery.webhook,"http_503");
  assert.doesNotMatch(JSON.stringify(f.webhook),/unexpected_private_detail/);
  assert.equal(a.frames.length,2);
});

test("a result matching several conditions is sent once, opting out silences in-flight jobs",async t=>{
  const f=await fixture(t), a=await f.node();
  await f.channels();
  await a.save(media,{...notify,events:["changed","abnormal","recovered"]});
  await a.run();
  await a.result();
  assert.equal(f.webhook.length,0);
  f.tick(61_000);
  await a.run();
  await a.result(report("restricted"));
  assert.equal(f.webhook.length,1);
  assert.equal(f.webhook[0].event,"plugin_changed");
  assert.match(f.webhook[0].message,/Netflix/);
  f.tick(61_000);
  await a.run();
  await a.result(report("restricted"));
  assert.equal(f.webhook.length,1,"the change already notified this anomaly during cooldown");
  f.tick(61_000);
  await a.run();
  await a.save(media,defaults);
  await a.save(media,notify);
  await a.result();
  assert.equal(f.webhook.length,1,"a new subscription must not receive an older in-flight report");
});

test("different manual parameters never displace a scheduled baseline or create a false change",async t=>{
  const f=await fixture(t), a=await f.node();
  await f.channels();
  await a.save(media,{...scheduled,...notify,events:["changed"]});
  await f.alarm(interval);
  await a.result();
  f.tick(61_000);
  const params={...mediaParams,services:["disneyplus"]};
  const other=report("restricted");
  other.results[0].service="disneyplus";
  await a.run(media,params);
  await a.result(other);
  assert.deepEqual(f.webhook,[]);
  f.boot();
  await f.alarm(interval-61_000);
  assert.deepEqual(a.frames.at(-1).params,mediaParams);
  await a.result(report("restricted"));
  assert.equal(f.webhook.length,1);
  assert.equal(f.webhook[0].event,"plugin_changed");
  assert.equal(f.webhook[0].trigger,"scheduled");
  assert.match(f.webhook[0].message,/Netflix IPv4 可达 → 受限/);
});

test("a cold disconnect notifies once even before a pinned release has been restored",async t=>{
  const f=await fixture(t), a=await f.node();
  await f.channels();
  const read=name=>readFileSync(new URL("../public/plugins/load/0.2.1/"+name,import.meta.url),"utf8");
  const proof={descriptor_json:read("plugin.json"),descriptor_signature:read("plugin.json.sig").trim()};
  const {id,version,schema_version,descriptor_sha256}=await restoreDescriptor(proof);
  f.db.prepare("INSERT INTO plugin_pins(plugin,version,proof) VALUES(?,?,?)").run(id,version,JSON.stringify(proof));
  f.boot();
  await a.inventory([{id,version,schema_version,descriptor_sha256,enabled:true}]);
  await a.save(id,{...notify,events:["failed"]});
  const run=await a.run(id,{processes:"summary"});
  assert.equal(run.version,version);
  f.boot();
  // The first event on wake can be an error followed by close, without an
  // authenticated request, hello, result or alarm to reload the adapter.
  await f.hub.webSocketError(a.socket);
  await f.hub.webSocketClose(a.socket,1001,"offline");
  await f.flush();
  assert.equal((await f.request(a.runs+"/"+run.run_id)).code,"offline");
  assert.deepEqual(f.webhook.map(e=>[e.event,e.plugin,e.version]),[["plugin_failed",id,version]]);
  assert.ok(!f.webhook[0].report_url);
});

test("a new parameter set can raise its own alert without resetting other cooldowns",async t=>{
  const f=await fixture(t), a=await f.node();
  await f.channels();
  await a.save(media,{...notify,events:["abnormal"]});
  for (const service of ["netflix","disneyplus","netflix","disneyplus"]) {
    f.tick(61_000);
    f.boot();
    const sample=report("restricted");
    sample.results[0].service=service;
    await a.run(media,{...mediaParams,services:[service]});
    await a.result(sample);
  }
  assert.deepEqual(f.webhook.map(e=>e.event),["plugin_abnormal","plugin_abnormal"]);
  assert.match(f.webhook[0].message,/Netflix/);
  assert.match(f.webhook[1].message,/Disney\+/);
});

test("offline admins can independently stop timers or notices but cannot expand a policy",async t=>{
  const f=await fixture(t), a=await f.node(), b=await f.node("Other");
  await f.channels();
  for (const n of [a,b]) {
    await n.save(media,{...notify,...scheduled});
    n.socket.close();
  }
  const off=await a.save(media,{schedule:false,params:null});
  assert.equal(off.next_at,null);
  assert.equal(off.config.enabled,true);
  const quiet=await b.save(media,{enabled:false,channels:[],events:[]});
  assert.equal(quiet.config.schedule,true);
  assert.equal(quiet.next_at,Date.now()+interval);
  for (const change of [scheduled,{channels:["telegram"]},{events:["abnormal"]}])
    assert.equal((await a.save(media,change,409)).error,"offline");
  assert.equal((await b.save(media,{interval_min:30},409)).error,"offline");
});

test("upgrading the old table preserves active jobs without opting them into alerts",async t=>{
  const f=await fixture(t), a=await f.node();
  await f.channels();
  const job=await a.run();
  f.db.exec("DROP INDEX plugin_notice; ALTER TABLE plugin_runs DROP COLUMN notice_ref; ALTER TABLE plugin_runs DROP COLUMN automation_rev; DROP TABLE plugin_automation;");
  f.boot();
  assert.deepEqual((await a.get(media)).config,defaults);
  await a.save(media,notify);
  await a.result();
  assert.equal((await f.request(a.runs+"/"+job.run_id)).status,"succeeded");
  assert.deepEqual(f.webhook,[]);
  f.tick(61_000);
  await a.run();
  await a.result();
  assert.equal(f.webhook.length,1);
});
