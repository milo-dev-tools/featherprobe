import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {test} from "node:test";
import {AdvancedPlugins} from "../src/plugin-advanced.js";
import {PluginStore,inventory} from "../src/plugins.js";
import {permissionProfile, sshSummary as policy} from "../src/plugin-contract.js";

const {action,id:plugin,version,descriptor_sha256,capability} = policy;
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
  const start = (op=action,extra={})=>hub.advanced.route(new Request(endpoint,{method:"POST",
    headers:{origin:"https://panel.invalid","content-type":"application/json"},
    body:JSON.stringify({action:op,proof:"fixture",...extra})}),"node",null,false,session);
  const send = (type, fields, transform=String) => {
    const msg = {type,protocol_version:1,run_id:commands.at(-1).run_id,...fields};
    hub.plugins.message(state,msg,transform(JSON.stringify(msg)));
  };
  const read = async()=> (await hub.advanced.route(new Request(endpoint+"/"+commands.at(-1).run_id),
    "node",commands.at(-1).run_id,false,session)).json();
  return {state,hub,receipts,commands,follow,start,read,send,restore};
}

test("a profile cannot be selected by a plugin author, and resource cost is independent",()=>{
  const m={...policy,permissions:["system.read"]};
  assert.deepEqual(permissionProfile(m).optional,[action]);
  for (const change of [{id:"featherprobe-community"},{version:"0.2.1"},{descriptor_sha256:"0".repeat(64)}]) {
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

const {installAction:install,removeAction:remove,installCapability:store,managedCapability:managed} = policy;
const base = ["plugins_v1","plugin_generic_v1","plugin_manage_v1","plugin_install_v1",store];
function storeFixture(t) {
  const f=fixture(t);
  Object.assign(f.state,{agent_version:"0.11.0",ssh_summary:false,ssh_install:true,capabilities:[...base]});
  f.update = (...caps) => {
    const info = inventory({capabilities:[...base,...caps],plugins:f.state.plugins});
    Object.assign(f.state,info,{summary_generation:randomUUID()});
    f.hub.advanced.inventory(f.state,info);
  };
  f.ack = op => {
    f.send("plugin_started",{plugin,version});
    f.send("plugin_result",{report:{action:op}});
  };
  return f;
}

test("collector installation requires a live installer and the exact diagnostic, removal remains independent",async t=>{
  const {state,start,commands,hub} = storeFixture(t);
  for (const cap of base) {
    const capabilities = base.filter(c=>c!==cap).concat(managed);
    assert(!inventory({capabilities,plugins:[]}).capabilities.includes(managed));
    state.capabilities=capabilities;
    assert.equal(hub.advanced.target("node",install),null);
    assert.equal(hub.advanced.target("node",remove),null);
  }
  state.capabilities=base;
  for (const extra of [{path:"/tmp"},{sha256:descriptor_sha256},{url:"https://example.org"},{params:{}}])
    assert.equal((await start(install,extra)).status,400);
  assert.equal((await start("ssh_summary_upgrade")).status,400);
  assert.equal((await start()).status,409);
  assert.equal((await start(remove)).status,409);
  state.ssh_install=false;
  assert.equal((await start(install)).status,409);
  state.ssh_install=true;
  const original=state.plugins[0];
  for (const change of [{version:"0.2.1"},{descriptor_sha256:"0".repeat(64)},null]) {
    state.plugins=change?[{...original,...change}]:[];
    assert.equal((await start(install)).status,409);
  }
  assert.deepEqual(commands,[]);
  state.capabilities=base.concat(managed);
  assert.equal((await start(remove)).status,202);
  assert.equal(commands.at(-1).action,remove);
});

test("collector receipt needs matching live inventory and cannot be cancelled or exposed as a read",async t=>{
  const {state,start,commands,hub,ack,update,restore,receipts,read,send}=storeFixture(t);
  state.plugins[0].enabled=false;
  assert.equal((await start(install)).status,202);
  const {run_id}=commands[0];
  assert.deepEqual(commands[0],{type:"plugin_run",protocol_version:1,run_id,plugin,version,descriptor_sha256,
    action:install,timeout_sec:45,params:{}});
  const cancel = new Request(endpoint+"/"+run_id+"/cancel",{method:"POST",headers:{origin:"https://panel.invalid"}});
  assert.equal((await hub.advanced.route(cancel,"node",run_id,true,session)).status,405);
  ack(install);
  restore();
  hub.advanced.inventory({...state,connection:randomUUID()},state);
  assert.deepEqual(await read(),{run_id,action:install,status:"running"});
  assert.deepEqual(receipts,[]);
  assert.equal(hub.advanced.blocked("node",install),"busy");
  update(managed,capability);
  assert.deepEqual(await read(),{run_id,action:install,status:"succeeded"});
  assert.deepEqual(receipts,[["success",{}]]);
  assert.equal((await start(install)).status,409);
  assert.equal((await (await start()).json()).error,"disabled");
  state.plugins[0].enabled=true;
  update(managed,capability);
  assert.equal((await start()).status,202);
  send("plugin_started",{plugin,version});
  send("plugin_result",{report});
  assert.deepEqual((await read()).report,report);
  state.plugins=[];
  assert.equal((await start(remove)).status,202);
  ack(remove);
  update();
  assert.equal((await read()).status,"succeeded");
  assert.equal(hub.advanced.blocked("node",action),"rate_limited");
  assert.equal(hub.advanced.blocked("node",install),null);
  assert.equal(hub.advanced.row("node").report,null);
});

test("collector failure, wrong acknowledgements, stale socket and missing inventory fail closed",async t=>{
  const {state,start,hub,ack,update,restore,read,send}=storeFixture(t);
  for (const report of [{action:remove},{action:install,bytes:42},{action:install,raw:"sensitive"}]) {
    await start(install);
    send("plugin_started",{plugin,version});
    send("plugin_result",{report});
    assert.equal((await read()).code,"invalid_report");
    assert.equal(hub.advanced.row("node").report,null);
  }
  for (const code of ["download_failed","verification_failed","install_failed"]) {
    await start(install);
    send("plugin_error",{code});
    assert.equal((await read()).code,code);
  }
  await start(install);
  ack(install);
  update();
  assert.equal((await read()).code,"verification_failed");
  await start(install);
  ack(install);
  hub.advanced.disconnect(state);
  assert.equal((await read()).code,"offline");
  await start(install);
  ack(install);
  restore();
  t.mock.timers.tick(50_000);
  hub.advanced.sweep();
  assert.equal((await read()).status,"timed_out");
  update(managed,capability);
  assert.equal((await read()).status,"timed_out");
});

test("upgrading an existing private job preserves its read cooldown and old receipt",async t=>{
  const {start,hub,send,restore,read,state,ack,update}=storeFixture(t);
  update(managed,capability);
  await start();
  send("plugin_started",{plugin,version});
  hub.sql.exec("ALTER TABLE plugin_private DROP COLUMN read_until");
  restore();
  send("plugin_result",{report});
  assert.deepEqual((await read()).report,report);
  assert.equal(hub.advanced.blocked("node",action),"rate_limited");
  assert.equal((await start(remove)).status,202);
  ack(remove);
  // An administrator can have both a pre-existing, verified local
  // collector and a store copy. Only the latter may be removed.
  state.ssh_summary=true;
  const info=inventory({capabilities:base.filter(c=>c!==store).concat(capability),plugins:state.plugins});
  Object.assign(state,info,{summary_generation:randomUUID()});
  hub.advanced.inventory(state,info);
  assert.equal((await read()).status,"succeeded");
  assert.equal(hub.advanced.blocked("node",action),"rate_limited");
  assert.equal(hub.advanced.target("node",remove),null);
  t.mock.timers.tick(60_000);
  assert.equal((await start()).status,202);
});

test("security 0.2.0 is a second reviewed entry; either plugin can start, unknown or cross-paired cannot",async t=>{
  const security = policy.releases[1];
  assert.equal(security.id,"featherprobe-security");
  assert.deepEqual(permissionProfile({...security,permissions:["system.read"]}).optional,[action]);
  assert.deepEqual(permissionProfile({...security,version:"0.1.0",permissions:["system.read"]}).optional,[]);
  const {state,hub,commands,start,send,read} = fixture(t);
  // Unknown plugin id is rejected before any verification is spent.
  assert.equal((await start(action,{plugin:"featherprobe-docker"})).status,400);
  assert.equal((await (await start(action,{plugin:security.id})).json()).error,"unsupported_version");
  state.agent_version="0.11.0";
  // Security not installed yet: its entry is closed, load entry unaffected.
  assert.equal((await (await start(action,{plugin:security.id})).json()).error,"not_installed");
  state.plugins.push({...security,schema_version:1,enabled:true});
  assert.equal((await start(action,{plugin:security.id})).status,202);
  assert.equal(commands.at(-1).plugin,security.id);
  assert.equal(commands.at(-1).descriptor_sha256,security.descriptor_sha256);
  send("plugin_started",{plugin:security.id,version:security.version});
  send("plugin_result",{report});
  assert.deepEqual((await read()).report,report);
  t.mock.timers.tick(60_000);
  // Disabling security closes only its entry; load still starts.
  state.plugins.find(p=>p.id===security.id).enabled=false;
  assert.equal((await (await start(action,{plugin:security.id})).json()).error,"disabled");
  assert.equal((await start()).status,202);
  assert.equal(commands.at(-1).plugin,plugin);
});

test("installation is bound to its exact entry, but the collector can be revoked through either plugin",async t=>{
  const {state,commands,start,send,read,update,ack}=storeFixture(t);
  const security = policy.releases[1];
  const intro = {...security,schema_version:1,enabled:false};
  state.plugins.push(intro);
  async function installSecurity() {
    assert.equal((await start(install,{plugin:security.id})).status,202);
    assert.equal(commands.at(-1).descriptor_sha256,security.descriptor_sha256);
    send("plugin_started",{plugin:security.id,version:security.version});
    send("plugin_result",{report:{action:install}});
  }
  await installSecurity();
  state.plugins.pop();
  update(managed,capability);
  assert.equal((await read()).code,"verification_failed");
  state.plugins=[intro];
  update();
  await installSecurity();
  update(managed,capability);
  assert.equal((await read()).status,"succeeded");
  assert.equal((await (await start(action,{plugin:security.id})).json()).error,"disabled");
  assert.equal((await start(remove)).status,202);
  ack(remove);
  update();
  assert.equal((await read()).status,"succeeded");
});

test("new load SSH actions bind the signed 0.2.1 release and require the compatible Agent",async t=>{
  const {state,commands,start,send,read}=fixture(t);
  const load=policy.releases.find(r=>r.id===plugin && r.version==="0.2.1");
  assert.ok(load);
  Object.assign(state.plugins[0],load);
  state.agent_version="0.12.0";
  assert.equal((await (await start()).json()).error,"unsupported_version");
  assert.equal(commands.length,0);
  state.agent_version="0.13.0";
  state.plugins[0].descriptor_sha256=descriptor_sha256;
  assert.equal((await (await start()).json()).error,"unsupported_version");
  state.plugins[0].descriptor_sha256=load.descriptor_sha256;
  assert.equal((await start()).status,202);
  assert.equal(commands[0].descriptor_sha256,load.descriptor_sha256);
  assert.equal(commands[0].version,load.version);
  send("plugin_started",{plugin,version:load.version});
  send("plugin_result",{report});
  assert.deepEqual((await read()).report,report);
});
