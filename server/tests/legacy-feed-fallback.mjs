// Loopback only. Verify the real release metadata and simulate Agent replies.
// No binary is downloaded or executed.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {readFile} from "node:fs/promises";
import {test} from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import vm from "node:vm";
import WebSocket from "ws";
import {KEYS,releasePage,sha256} from "../src/plugin-release.js";
import {startLocalWorker} from "./auth-fixture.mjs";
import {serveFixture,snapshot,storeCatalog} from "./feed-fixture.mjs";

const read = path => readFile(new URL(path,import.meta.url),"utf8");

async function legacyFeed() {
  // Reconstruct the signed public example from 9d40a92 without requiring Git
  // history or an old checkout. The archived file only changed namespaces.
  const descriptor_json = (await read("../public/plugins/load/0.2.0/plugin.json"))
    .replaceAll("featherprobe","nodepulse").replaceAll("FeatherProbe","NodePulse");
  const descriptor_signature = "471c48223a54ae9265fd94e41dfe2a32dec2148c97f93a6496557f19554a934e" +
    "23109993d4f83f3cc19a1de7628dd392d2eb2c7ffe9ef4dfb8ed1a108563b906";
  const key = await crypto.subtle.importKey("raw",Buffer.from(KEYS.generic,"hex"),"Ed25519",false,["verify"]);
  assert.ok(await crypto.subtle.verify("Ed25519",key,Buffer.from(descriptor_signature,"hex"),
    Buffer.from("nodepulse-plugin-v1.1\n"+descriptor_json)));
  const {manifest,standard_version,metadata} = JSON.parse(descriptor_json);
  const {id,version,name,category} = manifest;
  const {description,icon,min_agent_version} = metadata;
  return snapshot([{id,version,standard_version,name,description,icon,category,min_agent_version,
    featured:false,sort_order:100,release_url:releasePage(manifest),descriptor_json,
    descriptor_sha256:await sha256(descriptor_json),descriptor_signature,manifest:null}]);
}

async function until(check,description) {
  for (let i=0;i<120;i++) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail("Timed out waiting for "+description);
}

test("Agent 0.14.0 installs and enables a bundled release when PROJECT_URL serves NodePulse signatures",async t=>{
  const feed = await legacyFeed();
  const trusted = (await storeCatalog()).plugins.find(p=>p.id==="featherprobe-load");
  const {id,version,descriptor_sha256} = trusted;
  const artifact = JSON.parse(trusted.descriptor_json).manifest.artifacts["linux-x86_64"];
  let requests = 0;
  const source = await serveFixture(path=>{
    if (path !== "/api/plugins") return null;
    requests++;
    return feed;
  });
  const password = randomUUID();
  let worker,ws;
  t.after(async()=>{
    ws?.terminate();
    try { await worker?.close(); } finally { source.close(); }
  });
  worker = await startLocalWorker({password,allowedOrigins:[source.base],vars:{PROJECT_URL:source.base}});
  let cookie = "";
  async function api(path,body,status=200) {
    const res = await fetch(worker.base+"/api/"+path,{
      method:body?"POST":"GET",body:JSON.stringify(body),redirect:"error",
      headers:{cookie,origin:worker.base,"content-type":"application/json"},
    });
    const value = await res.json();
    assert.equal(res.status,status,path+" "+(value.error || ""));
    if (path==="login") cookie = res.headers.get("set-cookie").split(";")[0];
    return value;
  }
  await api("login",{password});
  const el = {addEventListener(){}};
  const ui = vm.createContext({window:el,document:{...el,getElementById:()=>el},state:{loggedIn:true},
    scheduleRender(){},api:async path=>{
      const directory = await api(path.slice("/api/".length));
      assert.deepEqual(directory.project,{status:"failed",entries:null});
      assert.ok(directory.supported.includes(id));
      assert.ok(directory.plugins.every(p=>p.id.startsWith("featherprobe-")));
      return directory;
    }});
  vm.runInContext(await read("../public/plugins.js"),ui);
  const load = (await ui.pluginCatalog(true)).find(p=>p.id===id);
  assert.equal(requests,1);
  assert.equal(load.descriptor_sha256,descriptor_sha256);
  assert.equal(load.version,version);

  const node = await api("servers",{name:"legacy feed fallback"},201);
  const row = async()=> (await api("servers")).servers.find(n=>n.id===node.id);
  ws = new WebSocket(worker.base.replace("http:","ws:")+"/ws/agent",{
    headers:{"x-server-id":node.id,authorization:"Bearer "+node.token}});
  const jobs = [];
  ws.on("message",raw=>{
    const frame = JSON.parse(raw);
    if (frame.type==="plugin_manage") jobs.push(frame);
  });
  await once(ws,"open",{signal:AbortSignal.timeout(5000)});
  const capabilities = ["plugins_v1","plugin_generic_v1","plugin_manage_v1","plugin_install_v1"];
  const send = data=>ws.send(JSON.stringify({protocol_version:1,capabilities,...data}));
  send({type:"hello",hostname:"fixture",agent_version:"0.14.0",arch:"x86_64",plugins:[]});
  await until(async()=> (await row()).hello?.plugins_reported_at,"Agent hello");
  assert.equal(ui.pluginInfo(await row(),load).action,"install");
  const manage = plugin=>"servers/"+node.id+"/plugins/"+plugin+"/manage";
  assert.equal((await api(manage("nodepulse-load"),{action:"install"},404)).error,"plugin_not_found");
  for (const action of ["install","enable"]) {
    const {request_id} = await api(manage(id),{action},202);
    await until(()=>jobs.length,action+" command");
    assert.deepEqual(jobs.shift(),{type:"plugin_manage",protocol_version:1,request_id,plugin:id,version,
      action,descriptor_sha256,...(action==="install" && {release:artifact})});
    const plugins = [{id,version,schema_version:1,descriptor_sha256,enabled:action==="enable"}];
    send({type:"plugin_managed",request_id,plugin:id,version,action,ok:true,plugins});
    const result = ()=>api(manage(id)+"/"+request_id);
    await until(async()=> (await result()).status!=="pending",action+" acknowledgement");
    assert.equal((await result()).status,"succeeded");
    assert.deepEqual((await row()).hello.plugins,plugins);
  }
  const refreshed = (await ui.pluginCatalog(true)).find(p=>p.id===id);
  assert.equal(requests,2);
  const after = await row();
  assert.equal(after.hello.legacy_plugins,undefined);
  assert.equal(ui.nodePlugin(after,id),refreshed);
  assert.equal(ui.pluginInfo(after,refreshed).ready,true);
  assert.equal(jobs.length,0);
});
