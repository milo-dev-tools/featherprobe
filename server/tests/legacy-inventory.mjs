// Only the disposable loopback Worker and simulated Agents are used here.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { Hub } from "../src/index.js";
import manifest from "../../plugins/media/manifest.json" with {type:"json"};
import { inventory, currentPlugins, legacyAgent, PluginStore } from "../src/plugins.js";
import { startLocalWorker } from "./auth-fixture.mjs";

const capabilities = ["plugins_v1","plugin_manage_v1","plugin_install_v1","plugin_generic_v1","plugin_benchmark_v1"];
const media = {id:"featherprobe-media",version:"0.2.1",schema_version:1,enabled:true};
const previous = {...media,id:"nodepulse-media"};
const load = {...previous,id:"nodepulse-load",enabled:false};

test("old plugin identities stay separate and only bounded display fields survive", () => {
  const plugins = [previous, {...load,descriptor_sha256:"0".repeat(64),url:"https://invalid.example"},
    {...load,enabled:true}, media, {...previous,id:"nodepulse-<script>"}, null,
    {...load,id:"nodepulse-invalid",version:"1.x.0"}, {...load,id:"nodepulse-a",enabled:"true"},
    {...load,id:"nodepulse-b",schema_version:2}, {...load,id:"nodepulse-"+"x".repeat(40)}];
  const legacy = inventory({agent_version:"0.13.0",plugins,capabilities},undefined,true);
  assert.deepEqual(legacy.legacy_plugins,[previous,load]);
  assert.deepEqual(legacy.plugins,[]);
  assert.deepEqual(legacy.capabilities,["plugins_v1"]);
  assert.deepEqual(inventory({agent_version:"0.13.0",plugins:[],capabilities}).legacy_plugins,[]);
  for (const agent_version of ["0.14.0","0.15.0","1.0.0"]) {
    const current = inventory({agent_version,plugins:[previous,media],legacy_plugins:[load],capabilities});
    assert.deepEqual(current.plugins,[media]);
    assert(!("legacy_plugins" in current));
  }
  assert.deepEqual(inventory({agent_version:"0.13.0",plugins:[media],capabilities}).plugins,[media]);
});

test("pre-deployment sockets and persisted snapshots stay read-only without a reconnect", () => {
  const att = {server_id:"a",connection:"old",plugins_reported_at:123,agent_version:"0.13.0",capabilities};
  const online = new Map([["a",att]]);
  const stub = {plugins:{},latest:new Map(),metrics:{latest:()=>null,traffic:()=>null},agentSocket:()=>({deserializeAttachment:()=>att})};
  const store = Object.assign(Object.create(PluginStore.prototype),{hub:stub});
  for (const plugins of [[],[previous,load]]) {
    const row = {id:"a",hello_json:JSON.stringify({...att,plugins})};
    assert.equal(legacyAgent(att,row),true);
    assert.equal(currentPlugins(att,row),null);
    const {hello} = Hub.prototype.publicServer.call(stub,row,online,5);
    assert.deepEqual(hello.plugins,[]);
    assert.deepEqual(hello.legacy_plugins,plugins);
    assert.equal(hello.plugins_reported_at,123);
    assert.equal(store.scheduled(row,manifest,{},Date.now()),"legacy_agent");
  }
});

test("legacy hello, updates, empty lists and replacement by 0.14 round-trip via HTTP and WebSockets", async t => {
  const password = randomUUID();
  const worker = await startLocalWorker({password});
  const sockets = [];
  t.after(async () => { for (const ws of sockets) ws.terminate(); await worker.close(); });
  let cookie = "";
  async function api(path,body,status=200) {
    const res = await fetch(worker.base+"/api/"+path,{method:body?"POST":"GET",body:JSON.stringify(body),
      headers:{origin:worker.base,cookie,"content-type":"application/json"}});
    const data = await res.json();
    assert.equal(res.status,status,path+" "+JSON.stringify(data.error));
    if (path === "login") cookie = res.headers.get("set-cookie").split(";")[0];
    return data;
  }
  await api("login",{password});
  const node = await api("servers",{name:"migration"},201);
  const base = "servers/"+node.id, manage = base+"/plugins/"+media.id+"/manage";
  const connect = async role => {
    const headers = role === "browser" ? {cookie,origin:worker.base} :
      {"x-server-id":node.id,authorization:"Bearer "+node.token};
    const ws = new WebSocket(worker.base.replace("http:","ws:")+"/ws/"+role,{headers});
    sockets.push(ws);
    ws.frames = [];
    ws.on("message",raw => ws.frames.push(JSON.parse(raw)));
    await once(ws,"open",{signal:AbortSignal.timeout(5000)});
    return ws;
  };
  async function receive(ws,type) {
    for (let i=0; i<150; i++) {
      const index = ws.frames.findIndex(f => f.type === type && (type !== "server_online" || f.hello));
      if (index >= 0) return ws.frames.splice(index,1)[0];
      await delay(20);
    }
    assert.fail("Missing frame "+type);
  }
  const agent = await connect("agent");
  const browser = await connect("browser");
  await receive(browser,"snapshot");
  const send = (ws,data) => ws.send(JSON.stringify({capabilities,arch:"aarch64",...data}));
  send(agent,{type:"hello",agent_version:"0.13.0",plugins:[previous,load]});
  const check = async (event,expected) => {
    const {hello} = await receive(browser,event);
    assert.deepEqual(hello.legacy_plugins,expected);
    assert.deepEqual(hello.plugins,[]);
    assert.deepEqual((await api("servers")).servers[0].hello,hello);
  };
  await check("server_online",[previous,load]);
  const secondBrowser = await connect("browser");
  assert.deepEqual((await receive(secondBrowser,"snapshot")).servers[0].hello.legacy_plugins,[previous,load]);
  const denied = async (path,body) => assert.deepEqual(await api(path,body,409),{error:"legacy_agent"});
  for (const action of ["install","update","enable","disable","uninstall"])
    await denied(manage,{action,...(action==="uninstall" && {confirm:true})});
  await denied(base+"/plugin-runs",{plugin:media.id});
  await denied(base+"/plugin-advanced",{action:"ssh_summary_remove"});
  await denied(base+"/plugins/"+previous.id+"/manage",{action:"enable"});
  send(agent,{type:"plugins_updated",plugins:[load]});
  await check("plugins_updated",[load]);
  send(agent,{type:"plugins_updated",agent_version:"9.9.9",plugins:[media]});
  await check("plugins_updated",[]);
  send(agent,{type:"plugins_updated",plugins:[]});
  await check("plugins_updated",[]);
  await denied(manage,{action:"install"});
  assert(!agent.frames.some(f => f.type.startsWith("plugin_")));
  const replacement = await connect("agent");
  send(replacement,{type:"hello",agent_version:"0.14.0",plugins:[]});
  const {hello} = await receive(browser,"server_online");
  assert(!("legacy_plugins" in hello));
  assert.deepEqual((await api("servers")).servers[0].hello,hello);
  await api(manage,{action:"install"},202);
  assert.equal((await receive(replacement,"plugin_manage")).plugin,media.id);
});
