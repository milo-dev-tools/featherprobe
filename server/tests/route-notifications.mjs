// Use real SQLite subscriptions, an in-process Agent inventory and captured
// deliveries. The Hub's guarded transition is exercised in route-history.mjs.
import assert from "node:assert/strict";
import {test} from "node:test";
import {installDraft} from "./signed-plugin-fixture.mjs";
import {manifest,sample} from "./tcproute-fixture.mjs";
import backtrace from "../../plugins/backtrace/report.example.json" with {type:"json"};

const origin="https://panel.invalid", server="node-a", tcp=manifest.id, icmp=backtrace.plugin;
const subscribe={enabled:true,channels:["webhook"],events:["route_changed"]};
const transition={status:"changed",target:"bj_ct",ip:"4",previous_at:1,before:[4134],after:[4809]};
const rule={field:"rtt_ms",op:"gt",value:100,match:null};

function fixture(t) {
  const {store,hub}=installDraft(t,manifest);
  const {automation}=store;
  const delivered=[],pending=[];
  const inventory=[...store.registry.values()].map(({id,version,schema_version,descriptor_sha256})=>
    ({id,version,schema_version,descriptor_sha256,enabled:true}));
  hub.ctx.waitUntil=task=>pending.push(task);
  hub.alertConfig=()=>({tg_enabled:true,tg_bot_token:"secret",tg_chat_id:"private",
    webhook_enabled:true,webhook_url:"https://hook.invalid/private"});
  hub.auth={active:id=>id==="session"};
  hub.serverRow=id=>({id,name:"Node A"});
  hub.agentSocket=()=>({deserializeAttachment:()=>({connection:"conn",agent_version:"0.13.0",arch:"aarch64",
    capabilities:["plugins_v1","plugin_generic_v1"],plugins:inventory,plugins_reported_at:1})});
  hub.sendAlert=async(data,channel)=>{
    delivered.push({channel,data});
    return {[channel]:"ok"};
  };
  hub.wakeBy=async()=>{};
  async function settings(plugin,changes,status=200) {
    const url=origin+"/api/servers/"+server+"/plugins/"+plugin+"/automation";
    const current=await automation.route(new Request(url),server,plugin);
    assert.equal(current.status,200);
    const initial=await current.json();
    if (!changes) return initial;
    const {config,version,descriptor_sha256,revision}=initial;
    const request=new Request(url,{method:"POST",headers:{origin,"content-type":"application/json"},
      body:JSON.stringify({config:{...config,...changes},version,descriptor_sha256,revision})});
    const response=await automation.route(request,server,plugin,{id:"session"});
    const result=await response.json();
    assert.equal(response.status,status,result.error);
    return result;
  }
  async function finish(plugin,changes,options={}) {
    const m=store.registry.get(plugin), id=crypto.randomUUID(), now=Date.now();
    const {trigger="manual",status="succeeded",revision=automation.revision(server,m),
      report=plugin===tcp?sample:backtrace}=options;
    const row={server_id:server,plugin,trigger,run_id:id,automation_rev:revision,params:"{}",
      version:m.version,descriptor_sha256:m.descriptor_sha256,status};
    hub.sql.exec(`INSERT INTO plugin_runs (server_id,plugin,version,schema_version,descriptor_sha256,
      run_id,trigger,status,created_at,deadline,connection,params,actor)
      VALUES(?,?,?,1,?,?,?,?,?,?,'conn','{}','admin')`,
      server,plugin,m.version,m.descriptor_sha256,id,trigger,status,now,now);
    automation.finish(row,status==="succeeded"?report:null,now,changes);
    await Promise.all(pending.splice(0));
    return id;
  }
  return {settings,finish,hub,delivered,automation};
}

test("route changes require an explicit supported subscription and never authorize TCP automation",async t=>{
  const {settings,finish,hub,delivered}=fixture(t);
  const initial=await settings(tcp);
  assert.equal(initial.config.enabled,false);
  assert.equal(initial.can_schedule,false);
  assert.deepEqual(initial.rule_options,{fields:[],selectors:[],status:false});
  await finish(tcp,[transition]);
  await settings("featherprobe-media",subscribe,400);
  await settings("featherprobe-trace",subscribe,400);
  await settings(tcp,{...subscribe,rule},400);
  for (const key of ["failed","completed","abnormal","recovered","changed","route_changed"])
    await settings(tcp,{...subscribe,events:["route_changed",key]},400);
  const refused=await settings(tcp,{...subscribe,schedule:true,params:{}},403);
  assert.equal(refused.error,"schedule_denied");
  hub.agentSocket=()=>null;
  assert.equal((await settings(tcp,subscribe,409)).error,"offline");
  assert.equal((await settings(tcp)).revision,null);
  assert.deepEqual(delivered,[]);
});

test("TCP sends one count per selected channel with a login reference, retaining no path in notification state",async t=>{
  const {settings,finish,delivered,automation}=fixture(t);
  await settings(tcp,{...subscribe,channels:["telegram","webhook"]});
  for (const status of ["baseline","insufficient","ambiguous","pending","unchanged"])
    await finish(tcp,[{...transition,status}]);
  for (const status of ["failed","cancelled","timed_out"]) await finish(tcp,[transition],{status});
  for (const trigger of ["manage","scheduled"]) await finish(tcp,[transition],{trigger});
  assert.deepEqual(delivered,[]);
  const id=await finish(tcp,[transition,{...transition,target:"bj_cm"},{target:"bj_cu",status:"pending"}],
    {trigger:"refresh"});
  assert.deepEqual(delivered.map(d=>d.channel),["telegram","webhook"]);
  const event=delivered[0].data;
  assert.deepEqual(event,delivered[1].data);
  assert.equal(event.event,"plugin_route_changed");
  assert.match(event.message,/2 条回程线路/);
  const {hash}=new URL(event.report_url);
  assert.match(hash,/^#plugin-report=[a-f0-9-]{36}$/);
  assert.deepEqual(await automation.notice(hash.split("=")[1]).json(),{server_id:server,plugin:tcp,run_id:id});
  const payload=JSON.stringify(event);
  assert(!payload.includes(id));
  assert.doesNotMatch(payload,/bj_|AS\d|secret|private|params|results|descriptor|\d+\.\d+\.\d+\./);
  assert.equal(automation.get(server,tcp).baselines,"[]");
  assert.equal((await settings(tcp)).last_delivery.webhook,"ok");
});

test("edited or revoked subscriptions reject old completions and unavailable channels receive nothing",async t=>{
  const {settings,finish,hub,delivered,automation}=fixture(t);
  const {revision}=await settings(tcp,subscribe);
  await settings(tcp,{channels:["telegram"]});
  await finish(tcp,[transition],{revision});
  hub.alertConfig=()=>({});
  await finish(tcp,[transition]);
  assert.equal((await settings(tcp)).last_delivery.telegram,"disabled");
  const current=await settings(tcp);
  automation.reconcile(server,[]);
  await finish(tcp,[transition],{revision:current.revision});
  assert((await settings(tcp)).stale);
  assert.deepEqual(delivered,[]);
});

test("ICMP keeps legacy status subscriptions independent and prioritizes a confirmed path over other events",async t=>{
  const {settings,finish,delivered}=fixture(t);
  const scheduled={schedule:true,params:{targets:["bj_ct"]}};
  const saved=await settings(icmp,{...subscribe,...scheduled,events:["changed"]});
  assert(saved.next_at);
  await finish(icmp,[transition],{trigger:"scheduled"});
  assert.deepEqual(delivered,[]);
  const config=await settings(icmp,{events:["route_changed","completed","abnormal","recovered"],rule});
  assert.equal(config.next_at,saved.next_at);
  await finish(icmp,[transition],{trigger:"scheduled"});
  const quiet={...backtrace,results:backtrace.results.map(r=>({...r,rtt_ms:r.rtt_ms===null?null:5}))};
  await finish(icmp,[],{report:quiet});
  await finish(icmp,[],{report:quiet});
  assert.deepEqual(delivered.map(d=>d.data.event),["plugin_route_changed","plugin_recovered","plugin_completed"]);
  assert.doesNotMatch(delivered[0].data.message,/阈值|延迟|bj_ct/);
});
