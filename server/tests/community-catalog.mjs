// node --test tests/community-catalog.mjs. Ephemeral in-process issuer only.
// The test never reads signing credentials, talks to a real VPS or uses GitHub.
import {test} from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync,sign,createHash} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {createServer} from "node:http";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import WebSocket from "ws";
import {startLocalWorker} from "./auth-fixture.mjs";
import template from "../../docs/plugin-v1.1/template/plugin.draft.json" with {type:"json"};
import sample from "../../docs/plugin-v1.1/template/report.example.json" with {type:"json"};
import {KEYS,COMMUNITY,verifiedRelease} from "../src/plugin-release.js";
import {snapshot} from "./feed-fixture.mjs";
import {ProjectCatalog} from "../src/project-catalog.js";
import {catalog,inventory,PluginStore} from "../src/plugins.js";
import {ReportShares} from "../src/report-shares.js";

const {publicKey,privateKey} = generateKeyPairSync("ed25519");
KEYS.generic = Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("hex");
const digest = s => createHash("sha256").update(s).digest("hex");
const signature = s => sign(null,Buffer.from(s),privateKey).toString("hex");
const slug = "window-sample", id = "featherprobe-"+slug;
const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="30" fill="#abc"/></svg>';
function withIcon(entry) {
  return {...entry,icon_sha256:digest(icon),
    icon_signature:signature(`featherprobe-plugin-icon-v1\n${digest(entry.community_json)}\n${digest(icon)}\n`)};
}
async function release(version,edit = () => {},author_id = 123) {
  const doc = structuredClone(template);
  doc.metadata.author = "@alice";
  Object.assign(doc.manifest,{id,version,artifacts:{}});
  for (const platform of ["linux-x86_64","linux-aarch64"]) {
    const sha256 = digest(platform);
    const sig = signature(["featherprobe-release-v1",id,version,"1",platform,10,sha256,""].join("\n"));
    doc.manifest.artifacts[platform] = {bytes:10,sha256,signature:sig};
  }
  edit(doc);
  const descriptor_json = JSON.stringify(doc)+"\n";
  const community_json = JSON.stringify({repo:COMMUNITY,number:1,sha:"a".repeat(40),base_sha:"b".repeat(40),
    author:"alice",author_id,slug,id,version,reviewed_at:"2026-12-22T01:02:03.000Z",run_id:1,
    descriptor_sha256:digest(descriptor_json)});
  return verifiedRelease({descriptor_json,descriptor_signature:signature("featherprobe-plugin-v1.1\n"+descriptor_json),
    community_json,community_signature:signature("featherprobe-community-v1\n"+community_json)});
}

const origin = "https://panel.invalid";
const request = (body,path="") => new Request(origin+"/"+path,{method:"POST",body:JSON.stringify(body),
  headers:{"content-type":"application/json",origin}});
const session = {id:"test-session"};
function fixture(t) {
  let response;
  t.mock.method(globalThis,"fetch",async url => {
    assert.equal(url,"https://console.invalid/api/plugins");
    return response?.clone() || new Response(null,{status:503});
  });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sql = {exec(query,...args) {
    if (/^\s*CREATE/.test(query)) return db.exec(query);
    const stmt = db.prepare(query);
    const rows = stmt.all(...args);
    return {toArray:() => rows,one:() => rows[0]};
  }};
  const capabilities = ["plugins_v1","plugin_generic_v1","plugin_install_v1","plugin_manage_v1"];
  const att = {connection:"open",server_id:"A",arch:"aarch64",capabilities,agent_version:"0.8.1"};
  const node = {id:"A",name:"test"};
  const frames = [];
  const ws = {deserializeAttachment:()=>att,send:text => frames.push(JSON.parse(text))};
  const hub = {sql,ctx:{waitUntil(){},storage:{transactionSync(fn) {
    db.exec("BEGIN");
    try { fn(); db.exec("COMMIT"); } catch(e) { db.exec("ROLLBACK"); throw e; }
  }}},wakeBy(){},env:{SESSION_SECRET:crypto.randomUUID()},
    agentSocket:() => ws, serverRow:() => node, auth:{active:id => id === session.id}};
  const restart = async () => {
    hub.plugins = new PluginStore(hub);
    hub.shares = new ReportShares(hub);
    hub.projectCatalog = new ProjectCatalog("https://console.invalid",items=>hub.plugins.accept(items));
    await hub.plugins.ready();
  };
  const listing = async () => catalog(hub.plugins.registry,await hub.projectCatalog.read(),hub.plugins.previous).json();
  const refresh = async plugins => {
    const data = plugins && await snapshot(plugins);
    response = data && Response.json(data,{headers:{etag:'"'+data.revision+'"'}});
    await hub.projectCatalog.read(true);
    return listing();
  };
  const manage = action => hub.plugins.manage(request({action,...(action==="uninstall" && {confirm:true})}),
    "A",id,null,session);
  const hello = info => {
    assert(info.plugins_reported_at);
    att.plugins_reported_at = info.plugins_reported_at;
    node.hello_json = JSON.stringify(info);
  };
  hello(inventory({capabilities,plugins:[]}));
  const ack = (frame,enabled) => hello(hub.plugins.managed(att,{...frame,type:"plugin_managed",ok:true,
    capabilities,plugins:enabled === null ? [] : [{id,enabled,schema_version:1,version:frame.version,
      descriptor_sha256:frame.descriptor_sha256}]}));
  return {db,hub,att,frames,restart,listing,refresh,manage,ack};
}

test("enrollment is atomic and only signed descriptors and community provenance can grant an adapter",async t=>{
  const {hub,restart,refresh,db} = fixture(t);
  await restart();
  const first = await release("0.1.0");
  const changed = {...first,community_json:first.community_json+" "};
  for (const entry of [changed,{...first,community_signature:null},{...first,descriptor_signature:"0".repeat(128)}]) {
    assert.equal((await refresh([entry])).project.status,"failed");
    assert(!hub.plugins.registry.has(id));
  }
  const good = {...first,community:{author:"mallory"},download_url:"https://malicious.invalid"};
  const bad = {...first,id:"featherprobe-fake"};
  assert.equal((await refresh([good,bad])).project.status,"failed");
  assert.equal(db.prepare("SELECT count(*) AS n FROM plugin_pins").get().n,0);
  assert(!hub.plugins.registry.has(id));
  const directory = await refresh([good]);
  assert.equal(directory.project.entries[0].community.author,"alice");
  assert.equal(directory.project.entries[0].compatible,true);
  assert.equal(directory.project.entries[0].min_agent_version,"0.8.1");
  assert(directory.supported.includes(id));
  assert.equal(directory.plugins.find(p=>p.id===id).metadata.author,"@alice");
  assert(!JSON.stringify(directory).includes("malicious.invalid"));
  const shadow = new PluginStore({...hub,sql:hub.sql});
  shadow.accept([{manifest:structuredClone(hub.plugins.registry.get(id))}]);
  assert(!shadow.registry.has(id));
  assert(!(await catalog().json()).supported.includes(id));
  await assert.rejects(release("0.1.1",d=>d.manifest.parameters.windows.exec="unsafe"));
  await assert.rejects(release("0.1.1",d=>d.manifest.artifacts["linux-aarch64"].signature="1".repeat(128)));
  await assert.rejects(release("0.1.1",d=>d.manifest.artifacts["linux-aarch64"].url="https://malicious.invalid"));
  await assert.rejects(release("0.1.1",d=>d.manifest.limits.memory_mib=41));
  await assert.rejects(release("0.1.1",d=>d.views[0].html="html"));
});

test("the optional signed icon is tied to one review and survives restoration without modifying the Agent manifest",async t=>{
  const {hub,restart,refresh,listing} = fixture(t);
  await restart();
  const first = withIcon(await release("0.1.0"));
  const second = await release("0.2.0");
  for (const bad of [{...first,icon_sha256:"0".repeat(64)},{...first,icon_signature:undefined},
      {...second,icon_sha256:first.icon_sha256,icon_signature:first.icon_signature}])
    assert.equal((await refresh([bad])).project.status,"failed");
  const data = await refresh([first]);
  assert.equal(data.project.entries[0].icon_sha256,digest(icon));
  assert.equal(data.plugins.find(p=>p.id===id).icon_sha256,digest(icon));
  assert(!JSON.stringify(data).includes(first.icon_signature));
  assert.equal(hub.plugins.registry.get(id).icon_sha256,undefined);
  await restart();
  assert.equal((await listing()).plugins.find(p=>p.id===id).icon_sha256,digest(icon));
});

test("signed community plugins install and run across hibernation, upgrades, outages and withdrawal",async t=>{
  const {hub,att,frames,restart,refresh,listing,manage,ack,db} = fixture(t);
  await restart();
  const first = withIcon(await release("0.1.0"));
  const next = await release("0.2.0");
  await refresh([first]);
  for (const agent of ["0.7.0","0.8.0"]) {
    att.agent_version = agent;
    assert.equal((await (await manage("install")).json()).error,"unsupported_version");
  }
  att.agent_version = "0.8.1";
  await refresh(null);
  assert.equal((await manage("install")).status,404);
  assert.equal(frames.length,0);
  await refresh([first]);
  assert.equal((await manage("install")).status,202);
  const install = frames.pop();
  assert.deepEqual(install.release,JSON.parse(first.descriptor_json).manifest.artifacts["linux-aarch64"]);
  assert.equal(install.descriptor_sha256,first.descriptor_sha256);
  assert.equal(install.url,undefined);
  assert(!JSON.stringify(install).includes(first.icon_sha256));
  await restart();
  ack(install,false);
  assert.equal((await manage("enable")).status,202);
  ack(frames.pop(),true);
  assert.equal((await hub.plugins.route(request({plugin:id}),"A",null,false,session)).status,202);
  const run = frames.pop();
  assert.equal(run.version,first.version);
  const directory = await refresh([next]);
  assert.equal(directory.previous[0].version,first.version);
  assert.equal(directory.plugins.find(p=>p.id===id).version,next.version);
  await restart();
  const msg = {type:"plugin_result",protocol_version:1,run_id:run.run_id,report:{...sample,plugin:id}};
  hub.plugins.message(att,msg,JSON.stringify(msg));
  assert.equal(hub.plugins.run("run_id=?",run.run_id).status,"succeeded");
  const share = body => hub.shares.manage(request(body,"?plugin="+id),"A",null,session);
  const body = {run_id:run.run_id,hours:1,include_text:false};
  assert.equal((await (await share(body)).json()).error,"review_required");
  assert.equal((await share({...body,reviewed_fields:["window_min","load","status"]})).status,201);
  const saved = JSON.parse(db.prepare("SELECT snapshot FROM report_shares").get().snapshot);
  assert.equal(saved.plugin.icon_sha256,first.icon_sha256);
  assert.equal(saved.plugin.metadata,undefined);
  for (const replay of [first,await release("0.2.0",d=>d.manifest.name="replacement"),
      await release("0.3.0",d=>d.manifest.permissions.push("network.https")),
      await release("0.3.0",d=>d.manifest.limits.timeout_sec++),
      await release("0.3.0",d=>d.manifest.limits.min_interval_sec--),
      await release("0.3.0",undefined,321)]) {
    const response = await refresh([replay]);
    assert.equal(response.project.entries[0].compatible,false);
    assert.equal((await manage("update")).status,409);
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM plugin_pins").get().n,2);
  await refresh([]);
  assert.equal((await manage("update")).status,404);
  assert.equal((await manage("disable")).status,202);
  const disable = frames.pop();
  assert.equal(disable.version,first.version);
  ack(disable,false);
  await refresh([next]);
  assert.equal((await manage("update")).status,202);
  const update = frames.pop();
  assert.equal(update.version,next.version);
  ack(update,false);
  await refresh(null);
  await restart();
  const fallback = (await listing()).project;
  assert.equal(fallback.status,"failed");
  assert(!fallback.entries.some(p=>p.id===id));
  assert.equal((await manage("install")).status,404);
  assert.equal((await manage("uninstall")).status,202);
  ack(frames.pop(),null);
  assert.equal(frames.length,0);
});

test("workerd discovers a newly signed plugin for a connected Agent and keeps local management after withdrawal",async t=>{
  const password = crypto.randomUUID();
  const entry = withIcon(await release("0.1.0"));
  let feed = await snapshot([]);
  const image = "/api/plugin-icons/"+entry.icon_sha256+".svg";
  let artwork = icon, hits = 0;
  const consoleServer = createServer((req,res)=>{
    if (req.url===image) {
      hits++;
      assert(!req.headers.cookie && !req.headers.authorization && !req.headers.referer);
      res.writeHead(200,{"content-type":"image/svg+xml"});
      return res.end(artwork);
    }
    assert.equal(req.url,"/api/plugins");
    res.writeHead(200,{"content-type":"application/json",etag:'"'+feed.revision+'"'});
    res.end(JSON.stringify(feed));
  });
  let worker,ws;
  t.after(async()=>{
    ws?.terminate();
    await worker?.close();
    consoleServer.close();
  });
  consoleServer.listen(0,"127.0.0.1");
  await once(consoleServer,"listening");
  const project = "http://127.0.0.1:"+consoleServer.address().port;
  worker = await startLocalWorker({password,allowedOrigins:[project],vars:{PROJECT_URL:project},
    testPluginPublicKey:KEYS.generic});
  let cookie = "";
  const api = async(path,body,status = 200)=>{
    const r = await fetch(worker.base+"/api/"+path,{method:body?"POST":"GET",body:JSON.stringify(body),
      headers:{cookie,origin:worker.base,"content-type":"application/json"}});
    const data = await r.json();
    assert.equal(r.status,status,path+" "+(data.error||r.status));
    if (path==="login") cookie = r.headers.get("set-cookie").split(";")[0];
    return data;
  };
  await api("login",{password});
  const node = await api("servers",{name:"测试节点"},201);
  const path = "servers/"+node.id;
  const manage = path+"/plugins/"+id+"/manage";
  const jobs = [];
  ws = new WebSocket(worker.base.replace("http:","ws:")+"/ws/agent",{
    headers:{"x-server-id":node.id,authorization:"Bearer "+node.token}
  });
  ws.on("message",data=>{
    const frame = JSON.parse(data);
    if (frame.type.startsWith("plugin_")) jobs.push(frame);
  });
  const waitFor = async fn=>{
    for (let i=0;i<100;i++) {
      if (await fn()) return;
      await delay(25);
    }
    assert.fail("Timed out awaiting Worker state");
  };
  await once(ws,"open",{signal:AbortSignal.timeout(4000)});
  const capabilities = ["plugins_v1","plugin_generic_v1","plugin_install_v1","plugin_manage_v1"];
  const installed = {id,version:entry.version,schema_version:1,enabled:true,descriptor_sha256:entry.descriptor_sha256};
  ws.send(JSON.stringify({type:"hello",hostname:"test",arch:"aarch64",agent_version:"0.8.1",capabilities,
    plugins:[{...installed,download_url:"https://malicious.invalid",parameters:{},name:"untrusted"}]}));
  await waitFor(async()=>!!(await api("servers")).servers[0].hello?.plugins_reported_at);
  assert.deepEqual((await api("servers")).servers[0].hello.plugins,[installed]);
  assert(!(await api("plugins")).supported.includes(id));
  assert.equal((await fetch(worker.base+image)).status,404);
  assert.equal(hits,0);
  await api(path+"/plugin-runs",{plugin:id},400);
  assert.equal(jobs.length,0);

  feed = await snapshot([entry]);
  const active = await api("plugins?refresh=1");
  assert.equal(active.project.status,"ok");
  assert(active.supported.includes(id));
  assert.equal(active.project.entries[0].community.author,"alice");
  const asset = await fetch(worker.base+image,{headers:{cookie,authorization:"Bearer placeholder",referer:worker.base+"/share"}});
  assert.equal(await asset.text(),icon);
  assert.match(asset.headers.get("content-security-policy"),/sandbox/);
  assert.equal(hits,1);
  artwork = icon.replace("#abc","#cde");
  assert.equal((await fetch(worker.base+image)).status,404);
  artwork = "x".repeat(16385);
  assert.equal((await fetch(worker.base+image)).status,404);
  const run = await api(path+"/plugin-runs",{plugin:id},202);
  await waitFor(()=>jobs.length);
  const frame = jobs.shift();
  assert.equal(frame.type,"plugin_run");
  assert.equal(frame.descriptor_sha256,entry.descriptor_sha256);
  ws.send(JSON.stringify({type:"plugin_result",run_id:run.run_id,protocol_version:1,report:{...sample,plugin:id}}));
  await waitFor(async()=>(await api(path+"/plugin-runs/"+run.run_id)).status==="succeeded");
  feed = await snapshot([]);
  assert.deepEqual((await api("plugins?refresh=1")).project.entries,[]);
  assert.equal((await api(manage,{action:"install"},404)).error,"plugin_not_found");
  await api(manage,{action:"disable"},202);
  await waitFor(()=>jobs.length);
  assert.equal(jobs.shift().action,"disable");
});
