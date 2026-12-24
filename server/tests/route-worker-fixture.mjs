// Local-only Worker with an ephemeral release catalog and simulated Agents.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {createServer} from "node:http";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import WebSocket from "ws";
import {startLocalWorker} from "./auth-fixture.mjs";
import {KEYS,verifiedRelease} from "../src/plugin-release.js";
import {snapshot} from "./feed-fixture.mjs";
import {normalizeParameters} from "../src/plugin-contract.js";
import {signedDraft} from "./signed-plugin-fixture.mjs";

async function until(check) {
  for (let i=0;i<120;i++) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail("Mock Agent handoff timed out");
}

export async function localPluginWorker(t,draft) {
  const {id:plugin,version} = draft.manifest;
  const password = randomUUID();
  const media = plugin==="featherprobe-media";
  const issued = signedDraft(draft);
  let entry;
  if (media) {
    const oldKey = KEYS.media;
    try {
      KEYS.media = KEYS.generic;
      entry = await verifiedRelease({manifest:JSON.parse(issued.descriptor_json).manifest});
    } finally {
      KEYS.media = oldKey;
    }
  } else entry = await verifiedRelease(issued);
  const feed = await snapshot([entry]);
  const source = createServer((req,res)=>{
    assert.equal(req.url,"/api/plugins");
    res.writeHead(200,{"content-type":"application/json",etag:'"'+feed.revision+'"'});
    res.end(JSON.stringify(feed));
  });
  const sockets = [];
  let worker;
  t.after(async()=>{
    for (const ws of sockets) ws.terminate();
    await worker?.close();
    source.closeAllConnections();
    source.close();
  });
  source.listen(0,"127.0.0.1");
  await once(source,"listening");
  const project = "http://127.0.0.1:"+source.address().port;
  worker = await startLocalWorker({password,allowedOrigins:[project],vars:{PROJECT_URL:project},
    ...(media ? {testMedia:{manifest:entry.manifest,key:KEYS.generic}} :
      {testPluginPublicKey:KEYS.generic,omitBundledPlugin:plugin})});
  let cookie = "";
  async function api(path,body,status=200) {
    const result = await fetch(worker.base+"/api/"+path,{method:body?"POST":"GET",body:JSON.stringify(body),
      headers:{cookie,origin:worker.base,"content-type":"application/json"}});
    const data = await result.json();
    assert.equal(result.status,status,path+" "+(data.error||""));
    if (path==="login") cookie = result.headers.get("set-cookie").split(";")[0];
    return data;
  }
  await api("login",{password});
  const list=await api("plugins?refresh=1");
  assert(list.supported.includes(plugin));
  assert.equal(list.permission_profiles[plugin].tier,"normal");
  assert(list.project.entries.some(p=>p.id===plugin && p.compatible));
  const installed = {id:plugin,version,enabled:true,schema_version:1,
    ...(!media && {descriptor_sha256:entry.descriptor_sha256})};
  const connect=async (agent_version,entries=[installed],extraCapabilities=[])=>{
    const node=await api("servers",{name:"local "+agent_version},201);
    const path="servers/"+node.id;
    const ws=new WebSocket(worker.base.replace("http:","ws:")+"/ws/agent",{
      headers:{"x-server-id":node.id,authorization:"Bearer "+node.token}});
    const frames=[];
    sockets.push(ws);
    ws.on("message",raw=>{
      const frame=JSON.parse(raw);
      if (frame.type.startsWith("plugin_")) frames.push(frame);
    });
    await once(ws,"open");
    const send=data=>ws.send(JSON.stringify({protocol_version:1,
      capabilities:["plugins_v1","plugin_generic_v1","plugin_install_v1","plugin_manage_v1",...extraCapabilities],plugins:entries,...data}));
    send({type:"hello",hostname:node.name,agent_version,arch:"aarch64"});
    await until(async()=> (await api("servers")).servers.find(n=>n.id===node.id).hello?.plugins_reported_at);
    return {path,frames,send,runs:path+"/plugin-runs"};
  };
  return {api,connect,installed,until,list};
}

export async function checkRouteWorker(t,draft,report,invalidParams) {
  const {id:plugin,version} = draft.manifest;
  const {api,connect,until}=await localPluginWorker(t,draft);
  const old=await connect("0.12.0");
  assert.equal((await api(old.runs,{plugin},409)).error,"unsupported_version");
  assert.equal(old.frames.length,0);
  const {path,frames,send,runs}=await connect("0.13.0");
  const auto=path+"/plugins/"+plugin+"/automation";
  const settings=await api(auto);
  assert.equal(settings.can_schedule,false);
  const {revision,descriptor_sha256,config}=settings;
  assert.equal((await api(auto,{version,revision,descriptor_sha256,config:{...config,schedule:true,params:{}}},403)).error,"schedule_denied");
  for (const params of invalidParams)
    await api(runs,{plugin,params},400);
  const {run_id}=await api(runs,{plugin},202);
  await until(()=>frames.length);
  assert.equal(frames[0].type,"plugin_run");
  assert.equal(frames[0].timeout_sec,draft.manifest.limits.timeout_sec);
  assert.deepEqual(frames[0].params,normalizeParameters({},draft.manifest));
  send({type:"plugin_result",run_id,report});
  await until(async()=> (await api(runs+"/"+run_id)).status==="succeeded");
  const cached=await api(runs,{plugin});
  assert.equal(cached.cached,true);
  if (plugin==="featherprobe-tcproute") {
    assert.deepEqual(cached.route_changes.map(r=>[r.target,r.status]),[
      ["bj_ct","ambiguous"],["bj_cu","baseline"],["bj_cm","baseline"],
    ]);
    assert.deepEqual(cached.route_changes,(await api(runs+"/"+run_id)).route_changes);
    assert(!Object.hasOwn(cached.report,"route_changes"));
    assert.equal(settings.config.enabled,false);
    assert.equal((await api(auto,{version,revision,descriptor_sha256,config:{...config,
      enabled:true,channels:["telegram"],events:["route_changed"]}},400)).error,"alert_channel_unavailable");
  } else assert(!Object.hasOwn(cached,"route_changes"));
  assert.equal((await api(runs,{plugin,refresh:true},429)).error,"rate_limited");
  assert.equal(frames.length,1);
  assert.equal((await api(path+"/plugin-shares?plugin="+plugin,{run_id,hours:1,include_text:false,
    reviewed_fields:Object.keys(draft.report.fields)},403)).error,"policy_denied");

  const peer=await connect("0.13.1");
  const other=await api(peer.runs,{plugin,params:{ip:"6"}},202);
  await until(()=>peer.frames.length);
  peer.send({type:"plugin_result",run_id:other.run_id,report});
  await until(async()=> (await api(peer.runs+"/"+other.run_id)).code==="invalid_report");
  if (plugin==="featherprobe-tcproute") {
    const disabled=await connect("0.13.2");
    const attempt=await api(disabled.runs,{plugin},202);
    await until(()=>disabled.frames.length);
    disabled.send({type:"plugin_error",run_id:attempt.run_id,code:"tcp_route_disabled"});
    await until(async()=> (await api(disabled.runs+"/"+attempt.run_id)).code==="tcp_route_disabled");
  }
}

// Manual-only diagnostics have no share or schedule capabilities. A reply
// for a broader set of checks must not be accepted on a default request.
export async function checkManualWorker(t,draft,allParams,report,invalidParams) {
  const {id:plugin,version}=draft.manifest;
  const {api,connect,until}=await localPluginWorker(t,draft);
  const old=await connect("0.12.0");
  assert.equal((await api(old.runs,{plugin},409)).error,"unsupported_version");
  assert.equal(old.frames.length,0);
  const {path,runs,frames,send}=await connect("0.13.0");
  const auto=path+"/plugins/"+plugin+"/automation";
  const {can_schedule,revision,descriptor_sha256,config}=await api(auto);
  assert.equal(can_schedule,false);
  assert.equal((await api(auto,{version,revision,descriptor_sha256,
    config:{...config,schedule:true,params:allParams}},403)).error,"schedule_denied");
  assert.equal((await api(auto,{version,revision,descriptor_sha256,
    config:{...config,enabled:true,channels:["telegram"],events:["completed"]}},403)).error,"policy_denied");
  for (const params of invalidParams) await api(runs,{plugin,params},400);
  const {run_id}=await api(runs,{plugin,params:allParams},202);
  await until(()=>frames.length);
  assert.equal(frames[0].type,"plugin_run");
  assert.deepEqual(frames[0].params,allParams);
  assert.equal(frames[0].timeout_sec,draft.manifest.limits.timeout_sec);
  send({type:"plugin_result",run_id,report});
  await until(async()=> (await api(runs+"/"+run_id)).status==="succeeded");
  const cached=await api(runs,{plugin,params:allParams});
  assert.equal(cached.cached,true);
  assert.deepEqual(cached.report.results,report.results);
  assert.equal((await api(runs,{plugin},429)).error,"rate_limited");
  assert.equal(frames.length,1);
  assert.equal((await api(path+"/plugin-shares?plugin="+plugin,{run_id,hours:1,include_text:false,
    reviewed_fields:Object.keys(draft.report.fields)},403)).error,"policy_denied");
  const peer=await connect("0.13.1");
  const other=await api(peer.runs,{plugin},202);
  await until(()=>peer.frames.length);
  assert.deepEqual(peer.frames[0].params,normalizeParameters({},draft.manifest));
  peer.send({type:"plugin_result",run_id:other.run_id,report});
  await until(async()=> (await api(peer.runs+"/"+other.run_id)).code==="invalid_report");
}
