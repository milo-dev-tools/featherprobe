import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {test} from "node:test";
import {AdvancedPlugins} from "../src/plugin-advanced.js";
import {PluginStore} from "../src/plugins.js";
import {permissionProfile, sshSummary as policy} from "../src/plugin-contract.js";

const {action,capability} = policy; const {id:plugin,version,descriptor_sha256} = policy.releases[0];
const report = {action,failed_password:1,failed_publickey:2,bytes:512,truncated:false};
const endpoint = "https://panel.invalid/api/servers/node/plugin-advanced";
const session = {id:randomUUID()};

function fixture(t) {
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const db = new DatabaseSync(":memory:");
  t.after(()=>db.close());
  const sql = {exec(q,...args) {
    if (q.startsWith("CREATE")) return db.exec(q);
    const stmt=db.prepare(q);
    if (/^SELECT| RETURNING /i.test(q)) {
      const result = stmt.all(...args);
      return {toArray:()=>result,one:()=>result[0]};
    }
    return {rowsWritten:stmt.run(...args).changes};
  }};
  const state = {connection:randomUUID(),summary_generation:randomUUID(),server_id:"node",ssh_summary:true,
    agent_version:"0.9.0",arch:"x86_64",plugins_reported_at:Date.now(),capabilities:["plugins_v1","plugin_generic_v1",capability],
    plugins:[{id:plugin,version,descriptor_sha256,schema_version:1,enabled:true}]};
  const commands=[], receipts=[], follow=[], server={id:"node",name:"Node"};
  const socket = {deserializeAttachment:()=>state,send:raw=>commands.push(JSON.parse(raw))};
  const hub = {sql,serverRow:()=>server,agentSocket:()=>socket,wakeBy:async()=>{},ctx:{waitUntil(){}},
    auth:{active:id=>id===session.id,verifyPlugin:async()=>true,
      feedback:{defer:()=>({message_id:1}),send:(_,s,d)=>receipts.push([s,d]),describe(){}}},
    audit:{context:()=>({}),record:()=>42,follow:(...args)=>follow.push(args)}};
  hub.plugins = new PluginStore(hub);
  const restore = ()=>{hub.advanced = new AdvancedPlugins(hub);};
  restore();
  const start = (pluginId)=>hub.advanced.route(new Request(endpoint,{method:"POST",
    headers:{origin:"https://panel.invalid","content-type":"application/json"},
    body:JSON.stringify({action,...(pluginId && {plugin:pluginId}),proof:"fixture"})}),"node",null,false,session);
  const send = (type, fields, transform=String) => {
    const msg = {type,protocol_version:1,run_id:commands.at(-1).run_id,...fields};
    hub.plugins.message(state,msg,transform(JSON.stringify(msg)));
  };
  const read = async()=> (await hub.advanced.route(new Request(endpoint+"/"+commands.at(-1).run_id),
    "node",commands.at(-1).run_id,false,session)).json();
  return {state,hub,receipts,commands,follow,start,read,send,restore};
}

test("a profile cannot be selected by a plugin author, and resource cost is independent",()=>{
  const m={...policy.releases[0],permissions:["system.read"]};
  assert.deepEqual(permissionProfile(m).optional,[action]);
  for (const change of [{id:"nodepulse-community"},{version:"0.2.1"},{descriptor_sha256:"0".repeat(64)}]) {
    const p=permissionProfile({...m,...change,tier:"advanced",optional:[action]});
    assert.equal(p.tier,"normal");
    assert.deepEqual(p.optional,[]);
  }
  for (const kind of ["network.bulk","cpu.benchmark","disk.temporary"]) {
    const p=permissionProfile({permissions:[kind]});
    assert.equal(p.tier,"normal");
    assert.equal(p.high_cost,true);
  }
  assert.equal(permissionProfile({permissions:["unrecognized"]}).tier,"advanced");
});

test("a cold Hub can finish one private job, sweep its result and ignore duplicate frames",async t=>{
  const {hub,restore,start,send,read,receipts,follow}=fixture(t);
  const results=await Promise.all([start(),start()]);
  assert.deepEqual(results.map(r=>r.status).sort(),[202,409]);
  restore();
  send("plugin_started",{plugin,version});
  assert.equal((await read()).status,"running");
  restore();
  send("plugin_result",{report});
  send("plugin_error",{code:"unavailable"});
  assert.deepEqual(receipts,[["success",{}]]);
  assert.equal(follow.length,1);
  assert.deepEqual((await read()).report,report);
  assert.equal(hub.advanced.sweep(),Date.now()+60_000);
  t.mock.timers.tick(60_000);
  assert.equal((await read()).error,"run_not_found");
  assert.equal(hub.advanced.sweep(),null);
  assert.equal(hub.advanced.row("node"),undefined);
});

test("invalid, over-budget or unrequested fields cannot be saved in an SSH result",async t=>{
  const {start,send,read,hub}=fixture(t);
  for (const change of [{raw:"log"}, {bytes:0}, {bytes:1048577}, {failed_publickey:-1},
      {failed_password:400000},{action:"other"},{truncated:true},{bytes:2.3},null]) {
    assert.equal((await start()).status,202);
    send("plugin_started",{plugin,version});
    send("plugin_result",{report:{...report,...change}},raw=>change?raw:raw.replace('"bytes":','"bytes":1,"bytes":'));
    assert.equal((await read()).code,"invalid_report");
    assert.equal(hub.advanced.row("node").report,null);
    t.mock.timers.tick(60_000);
  }
});

test("changed inventory, timeout, socket replacement and node deletion fail closed after approval",async t=>{
  const {start,send,state,hub,read,receipts}=fixture(t);
  const verify = hub.auth.verifyPlugin;
  hub.auth.verifyPlugin = async()=>{state.summary_generation=randomUUID();return true;};
  assert.equal((await start()).status,409);
  hub.auth.verifyPlugin = verify;
  await start();
  send("plugin_started",{plugin,version});
  state.plugins[0].enabled=false;
  send("plugin_result",{report});
  assert.equal((await read()).code,"policy_denied");
  state.plugins[0].enabled=true;
  t.mock.timers.tick(60_000);
  await start();
  t.mock.timers.tick(10_000);
  hub.advanced.sweep();
  assert.equal((await read()).status,"timed_out");
  t.mock.timers.tick(60_000);
  await start();
  hub.plugins.disconnect({...state,connection:"replaced"});
  assert.equal((await read()).status,"pending");
  hub.plugins.disconnect(state);
  assert.equal((await read()).code,"offline");
  t.mock.timers.tick(60_000);
  await start();
  hub.plugins.removeServer("node");
  assert.equal((await read()).error,"run_not_found");
  assert.deepEqual(receipts.map(([,d])=>d.reason),["policy_denied","timeout","offline","server_deleted"]);
});

test("security 0.2.0 is a second reviewed entry; either plugin can start, unknown or cross-paired cannot",async t=>{
  const security = policy.releases[1];
  assert.equal(security.id,"nodepulse-security");
  assert.deepEqual(permissionProfile({...security,permissions:["system.read"]}).optional,[action]);
  assert.deepEqual(permissionProfile({...security,version:"0.1.0",permissions:["system.read"]}).optional,[]);
  const {state,hub,commands,start,send,read} = fixture(t);
  // Unknown plugin id is rejected before any verification is spent.
  assert.equal((await start("nodepulse-docker")).status,400);
  // Security not installed yet: its entry is closed, load entry unaffected.
  assert.equal((await (await start(security.id)).json()).error,"not_installed");
  // Install security 0.2.0 with the pinned descriptor and a matching catalog
  // release (the signed catalog entry lands with signing; inject it here).
  state.plugins.push({id:security.id,version:security.version,
    descriptor_sha256:security.descriptor_sha256,schema_version:1,enabled:true});
  hub.plugins.registry.set(security.id,{id:security.id,version:security.version,
    descriptor_sha256:security.descriptor_sha256,schema_version:1,
    metadata:{min_agent_version:"0.5.0"}});
  assert.equal((await start(security.id)).status,202);
  assert.equal(commands.at(-1).plugin,security.id);
  assert.equal(commands.at(-1).descriptor_sha256,security.descriptor_sha256);
  send("plugin_started",{plugin:security.id,version:security.version});
  send("plugin_result",{report});
  assert.deepEqual((await read()).report,report);
  t.mock.timers.tick(60_000);
  // Disabling security closes only its entry; load still starts.
  state.plugins.find(p=>p.id===security.id).enabled=false;
  assert.equal((await (await start(security.id)).json()).error,"disabled");
  assert.equal((await start()).status,202);
  assert.equal(commands.at(-1).plugin,plugin);
});
