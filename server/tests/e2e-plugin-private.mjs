// Local workerd, real TOTP, two browser sessions and loopback-only agent sockets.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { authenticator,startLocalWorker } from "./auth-fixture.mjs";
import { benchmark, sshSummary as policy } from "../src/plugin-contract.js";

const {capability,action} = policy; const {id:plugin,version,descriptor_sha256} = policy.releases[0];
async function waitFor(check) {
  for (let i=0;i<125;i++) {
    if (await check()) return;
    await sleep(20);
  }
  assert.fail("Expected local WebSocket event");
}

test("an authorized private read never becomes a normal report, a share or another session's result",async t => {
  const password = randomUUID(), worker = await startLocalWorker({password}), sockets = [];
  t.after(async()=>{for (const ws of sockets) ws.terminate(); await worker.close();});
  const login = async () => {
    const response = await fetch(worker.base+"/api/login",{method:"POST",headers:{origin:worker.base,"content-type":"application/json"},
      body:JSON.stringify({password})});
    assert.equal(response.status,200);
    return response.headers.get("set-cookie").split(";")[0];
  };
  const admin = await login(), other = await login();
  async function api(path, body, expected=200, cookie=admin) {
    const response = await fetch(worker.base+"/api/"+path,{method:body?"POST":"GET",
      headers:{cookie,origin:worker.base,"content-type":"application/json"},
      body:body ? JSON.stringify(body) : undefined});
    const data = await response.json();
    assert.equal(response.status,expected,path+" "+(data.error || response.status));
    if (path.includes("plugin-advanced")) assert.match(response.headers.get("cache-control"),/no-store/);
    return data;
  }
  async function connect(name,optIn=true,agent_version="0.9.0") {
    const {id,token} = await api("servers",{name},201);
    const ws = new WebSocket(worker.base.replace(/^http/,"ws")+"/ws/agent",{
      headers:{"x-server-id":id,authorization:"Bearer "+token}});
    sockets.push(ws);
    const frames = [];
    ws.on("message", bytes=>frames.push(JSON.parse(bytes)));
    await once(ws,"open");
    const send = data=>ws.send(JSON.stringify({protocol_version:1,...data}));
    const sync = async () => {
      const ts = Date.now();
      send({type:"ping",ts});
      await waitFor(()=>frames.some(m=>m.type==="pong"&&m.ts===ts));
    };
    const info = {arch:"aarch64",agent_version,plugins:[{id:plugin,version,descriptor_sha256,schema_version:1,enabled:true}],
      capabilities:["plugins_v1","plugin_generic_v1","plugin_manage_v1","plugin_install_v1"]};
    if (optIn === "store") info.capabilities.push(policy.installCapability);
    else if (optIn) info.capabilities.push(capability);
    send({type:"hello",...info});
    const state = async () => (await api("servers")).servers.find(n=>n.id===id);
    await waitFor(async()=>!!(await state()).hello?.plugins_reported_at);
    const root = "servers/"+id;
    return {id,send,sync,state,info,frames,root,path:root+"/plugin-advanced"};
  }
  const profiles = (await api("plugins")).permission_profiles;
  assert.deepEqual(profiles[plugin],{tier:"normal",optional:[action],version,descriptor_sha256,high_cost:false});
  assert.equal(profiles[benchmark.id].version,benchmark.version);
  assert.deepEqual(profiles[benchmark.id].optional,[]);
  for (const [id, profile] of Object.entries(profiles)) {
    assert.equal(profile.tier,"normal",id);
    assert.equal(profile.high_cost,id===benchmark.id,id);
  }
  const a = await connect("验证节点"), b = await connect("另一节点"), legacy = await connect("旧版节点",false,"0.8.1");
  legacy.send({type:"plugins_updated",...legacy.info,
    capabilities:[...legacy.info.capabilities,capability,policy.installCapability,policy.managedCapability]});
  await legacy.sync();
  assert(!(await legacy.state()).hello.capabilities.includes(capability));
  assert(!(await legacy.state()).hello.capabilities.includes(policy.installCapability));
  assert.equal((await api(legacy.path,{action:policy.installAction,totp:"123456"},409)).error,"install_disabled");
  assert.equal((await api(legacy.path,{action,totp:"123456"},409)).error,"policy_denied");
  assert(!legacy.frames.some(m=>m.type==="plugin_run"));
  assert.equal((await api(a.path,{action},403)).error,"verification_required");
  await api(a.path,{action,totp:"123456",params:{}},400);
  await api(a.path,{action:"unknown",totp:"123456"},400);
  await api(a.path,{action,proof:"none",totp:"123456"},400);
  await api(a.root+"/plugin-runs",{plugin,action},400);
  assert(!a.frames.some(m=>m.type==="plugin_run"));

  const {secret} = await api("settings/totp/setup",{password});
  const next = authenticator(secret);
  const first = await next();
  await api("settings/totp/enable",{code:first});
  await api(a.path,{action,totp:first},403);
  const totp = await next();
  const {run_id} = await api(a.path,{action,totp},202);
  await waitFor(()=>a.frames.some(m=>m.run_id===run_id));
  const [command] = a.frames.filter(m=>m.type==="plugin_run");
  assert.deepEqual(command,{type:"plugin_run",protocol_version:1,plugin,version,descriptor_sha256,params:{},action,run_id,timeout_sec:5});
  const status = a.path+"/"+run_id;
  await api(b.path,{action,totp},403);
  await api(b.path+"/"+run_id,null,404);
  await api(status+"/cancel",{},404,other);
  await api(status,null,404,other);
  assert.equal((await api(a.root+"/plugin-runs",{plugin},409)).error,"busy");
  assert.equal((await api(a.root+"/plugins/"+plugin+"/manage",{action:"disable"},409)).error,"busy");
  const report = {action,failed_password:5,failed_publickey:1,bytes:1217,truncated:false};
  b.send({type:"plugin_result",run_id,report});
  await b.sync();
  assert.equal((await api(status)).status,"pending");
  a.send({type:"plugin_started",run_id,plugin,version});
  a.send({type:"plugin_result",run_id,report});
  await waitFor(async()=>(await api(status)).status==="succeeded");
  assert.deepEqual((await api(status)).report,report);
  await api(status,null,404,other);
  await api(a.path,{action,totp},429);
  assert.deepEqual(await api(a.root+"/plugin-runs?plugin="+plugin),{latest:null,previous:null});
  await api(a.root+"/plugin-runs/"+run_id,null,404);
  await api(a.root+"/plugin-shares?plugin="+plugin,{run_id,hours:1,include_text:true},404);
  const log = (await api("audit?category=operation&server_id="+a.id)).events;
  const events = log.filter(e=>e.action==="plugin.ssh_summary");
  assert.deepEqual(events.map(e=>e.status),["success","pending"]);
  assert(events[0].ref && events[0].ref===events[1].ref);
  assert(log.some(e=>e.action==="plugin.authorize"&&e.ref===events[0].ref&&e.detail.verification==="totp"));
  for(const token of [secret,run_id,"failed_password","failed_publickey",admin]) assert(!JSON.stringify(log).includes(token));

  const second = await api(b.path,{action,totp:await next()},202);
  const secondStatus = b.path+"/"+second.run_id;
  assert.equal((await api(secondStatus+"/cancel",{})).status,"cancelled");
  await waitFor(()=>b.frames.some(m=>m.run_id===second.run_id&&m.type==="plugin_cancel"));
  b.send({type:"plugin_result",run_id:second.run_id,report});
  await b.sync();
  assert.deepEqual(await api(secondStatus),{action,run_id:second.run_id,status:"cancelled",code:"cancelled"});
  a.send({type:"plugins_updated",...a.info,plugins:[]});
  await waitFor(async()=>!(await a.state()).hello.plugins.length);
  await api(status,null,404);

  const store = await connect("一键安装","store","0.11.0");
  const install = policy.installAction, pin = await next();
  const task = await api(store.path,{action:install,totp:pin},202);
  const taskPath = store.path+"/"+task.run_id;
  await waitFor(()=>store.frames.some(m=>m.action===install && m.run_id===task.run_id));
  store.send({type:"plugin_started",run_id:task.run_id,plugin,version});
  store.send({type:"plugin_result",run_id:task.run_id,report:{action:install}});
  await store.sync();
  assert.equal((await api(taskPath)).status,"running");
  await api(taskPath,null,404,other);
  store.send({type:"plugins_updated",...store.info,
    capabilities:[...store.info.capabilities,capability,policy.managedCapability]});
  await waitFor(async()=>(await api(taskPath)).status==="succeeded");
  assert.deepEqual(await api(taskPath),{status:"succeeded",action:install,run_id:task.run_id});
  assert.equal((await api(store.path,{action,totp:pin},403)).error,"invalid_totp");
  assert.deepEqual(await api(store.root+"/plugin-runs?plugin="+plugin),{latest:null,previous:null});
  assert.equal(store.frames.filter(m=>m.type==="plugin_run").length,1);
});
