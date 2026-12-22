// Ephemeral issuer and loopback only. No production key or real node is used.
import assert from "node:assert/strict";
import {test} from "node:test";
import {generateKeyPairSync,sign,createHash,randomUUID} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {createServer} from "node:http";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import WebSocket from "ws";
import {startLocalWorker} from "./auth-fixture.mjs";
import prior from "../public/plugins/benchmark/0.1.0/plugin.json" with {type:"json"};
import draft from "../../plugins/benchmark/plugin.draft.json" with {type:"json"};
import report from "../../plugins/benchmark/report.example.json" with {type:"json"};
import {KEYS,verifiedRelease,displayFields,officialPlugin} from "../src/plugin-release.js";
import {snapshot} from "./feed-fixture.mjs";
import {benchmark,benchmarkNetworkUpgrade} from "../src/plugin-contract.js";
import {BenchmarkConfirmations,benchmarkPlan} from "../src/benchmark-confirmations.js";
import {catalog,inventory,validReport} from "../src/plugins.js";

const {publicKey,privateKey} = generateKeyPairSync("ed25519");
KEYS.generic = Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("hex");
const {id:plugin,version,capability} = benchmark;
const signature = s => sign(null,Buffer.from(s),privateKey).toString("hex");
function signed(edit = () => {}) {
  const doc = structuredClone(draft);
  edit(doc);
  const m = doc.manifest;
  m.artifacts = {};
  for (const platform of ["linux-x86_64","linux-aarch64"]) {
    const sha256 = createHash("sha256").update(platform).digest("hex");
    const message = ["nodepulse-release-v1",m.id,m.version,"1",platform,10,sha256,""].join("\n");
    m.artifacts[platform] = {bytes:10,sha256,signature:signature(message)};
  }
  const descriptor_json = JSON.stringify(doc)+"\n";
  return {descriptor_json,descriptor_signature:signature("nodepulse-plugin-v1.1\n"+descriptor_json)};
}

test("only the reviewed, signed hardware profile is eligible, never a display override",async () => {
  const release = await verifiedRelease(signed());
  assert(officialPlugin(plugin));
  assert.equal(release.category,"benchmark");
  assert.equal(release.min_agent_version,"0.12.0");
  assert(!(await catalog().json()).plugins.some(p=>p.descriptor_sha256===release.descriptor_sha256));
  assert.throws(()=>displayFields({...release,category:"tools"},release));
  assert.throws(()=>displayFields(release,{...release,id:"nodepulse-other"}));
  await assert.rejects(verifiedRelease({...signed(),community_json:"{}"}));
  for (const edit of [
    d => d.manifest.id = "nodepulse-other", d => d.manifest.version = "0.3.0",
    d => d.manifest.name = "other", d => d.metadata.author = "@someone",
    d => d.metadata.min_agent_version = "0.9.0", d => d.manifest.category = "system",
    d => d.manifest.permissions.push("network.https"), d => d.manifest.permissions.pop(),
    d => d.manifest.parameters.items.default.push("network"),
    d => d.manifest.parameters.network_mib.maximum++, d => d.manifest.parameters.ip.choices.push("any"),
    d => d.manifest.parameters.seconds.maximum++, d => d.manifest.parameters.disk_mib.default++,
    d => d.manifest.limits.min_interval_sec--, d => d.manifest.limits.memory_mib++,
    d => d.manifest.limits.timeout_sec++, d => d.manifest.cache_ttl_sec++,
    d => delete d.cost, d => d.cost.cpu_threads++, d => d.cost.network_bytes = 1,
    d => d.cost.temporary_bytes++, d => d.cost.cpu_threads = true,
    d => { delete d.cost; d.manifest.category="system"; d.manifest.permissions=["system.read"]; },
  ]) await assert.rejects(verifiedRelease(signed(edit)),String(edit));
  assert.deepEqual(inventory({capabilities:["plugins_v1",capability],plugins:[]}).capabilities,["plugins_v1"]);
});

test("only authorized payload, family and ordered speed samples enter the report",async () => {
  const manifest = (await catalog().json()).plugins.find(p=>p.id===plugin);
  const params = {items:["cpu","memory","disk","network"],network_mib:10,ip:"4"};
  assert(validReport(report,params,manifest));
  assert(!validReport(report,{...params,ip:"6"},manifest));
  assert(!validReport(report,{...params,items:["disk"]},manifest));
  for (const edit of [
    rows=>rows[15].value++, rows=>rows[16].value++, rows=>rows[18].rank=3,
    rows=>rows[11].value++, rows=>rows[0].rank=1, rows=>rows[17].value=5,
  ]) {
    const copy = structuredClone(report);
    edit(copy.results);
    assert(!validReport(copy,params,manifest));
  }
});

test("one-use approvals survive hibernation and fail on expiry, connection, inventory, name, digest or budget changes", t => {
  const db = new DatabaseSync(":memory:");
  t.after(()=>db.close());
  const log = [];
  const hub = {sql:{exec(query,...args) {
    if (query.startsWith("CREATE")) return db.exec(query);
    const rows = db.prepare(query).all(...args);
    return {toArray:()=>rows,one:()=>rows[0]};
  }},ctx:{waitUntil(){}},wakeBy(){},audit:{follow:(_,status)=>log.push(status)}};
  const att = {connection:"current",benchmark_generation:"one"};
  const node = {id:"A",name:"test"};
  const plan = benchmarkPlan(node,{...draft.manifest,cost:draft.cost,descriptor_sha256:"a".repeat(64)},
    {items:["cpu"],seconds:1,disk_mib:64});
  assert.equal(plan.budget.temporary_bytes,0);
  assert.equal(plan.budget.network_bytes,0);
  const offline = benchmarkPlan(node,{...prior.manifest,cost:prior.cost},{items:["cpu"],seconds:1,disk_mib:64});
  assert(!Object.hasOwn(offline.budget,"network_bytes"));
  assert(benchmarkNetworkUpgrade(prior.manifest,draft.manifest));
  for (const patch of [{id:"nodepulse-other"},{version:"0.2.1"},{permissions:[...draft.manifest.permissions,"network.https"]}])
    assert(!benchmarkNetworkUpgrade(prior.manifest,{...draft.manifest,...patch}));
  const now = Date.now();
  const issue = () => new BenchmarkConfirmations(hub).prepare("alice",att,plan,()=>1,now);
  const fresh = new BenchmarkConfirmations(hub);
  const use = (c,options={})=>fresh.take("A","alice",c.confirmation_id,options.at??now,options.att??att,options.plan??plan);
  const first = issue();
  assert.equal(fresh.nextWake(),first.expires_at*1000);
  assert.equal(use(first,{at:first.expires_at*1000}).error,"confirmation_expired");
  assert.equal(log.at(-1),"expired");
  for (const change of [
    {att:{...att,connection:"new"}}, {att:{...att,benchmark_generation:"two"}},
    {plan:{...plan,server_name:"renamed"}},{plan:{...plan,descriptor_sha256:"b".repeat(64)}},
    {plan:{...plan,budget:{...plan.budget,network_bytes:1}}},
    {plan:{...plan,version:"0.3.0"}}, {plan:{...plan,budget:{...plan.budget,temporary_bytes:1}}},
  ]) {
    const c = issue();
    assert.equal(use(c,change).error,"confirmation_invalid");
    assert.equal(log.at(-1),"denied");
    assert.equal(use(c).error,"confirmation_invalid");
  }
  const old = issue(), next = issue();
  assert.equal(use(old).error,"confirmation_invalid");
  assert.equal(use(next).proof.confirmed,true);
  assert.equal(use(next).error,"confirmation_invalid");
  assert.equal(fresh.nextWake(),null);
  fresh.prepare("alice",att,plan,()=>1,now-61000);
  fresh.clear("expires<=?",now);
  assert.equal(log.at(-1),"expired");
  assert.equal(fresh.nextWake(),null);
});

async function until(check) {
  for (let i=0; i<120; i++) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail("Agent handoff timed out");
}

test("local Worker installs, asks for each run, dispatches once and audits without retaining the token",async t => {
  const password = randomUUID(), entry = await verifiedRelease(signed());
  const feed = await snapshot([entry]);
  const source = createServer((req,res)=>{
    assert.equal(req.url,"/api/plugins");
    res.writeHead(200,{"content-type":"application/json",etag:'"'+feed.revision+'"'});
    res.end(JSON.stringify(feed));
  });
  const sockets = [], frames = [], secrets = [];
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
    testPluginPublicKey:KEYS.generic,omitBundledPlugin:plugin});
  let cookie = "";
  async function api(path,body,status=200,session=cookie) {
    const result = await fetch(worker.base+"/api/"+path,{method:body?"POST":"GET",body:JSON.stringify(body),
      headers:{cookie:session,origin:worker.base,"content-type":"application/json"}});
    const data = await result.json();
    assert([status].flat().includes(result.status),path+" "+result.status+" "+(data.error||""));
    if (path==="login") return result.headers.get("set-cookie").split(";")[0];
    if (data.confirmation_id) {
      assert.equal(result.headers.get("cache-control"),"no-store");
      secrets.push(data.confirmation_id);
    }
    return data;
  }
  cookie = await api("login",{password});
  const other = await api("login",{password});
  const list = await api("plugins?refresh=1");
  assert(list.supported.includes(plugin));
  assert.equal(list.permission_profiles[plugin].high_cost,true);
  assert.deepEqual(list.plugins.find(p=>p.id===plugin).cost,draft.cost);
  const caps = ["plugins_v1","plugin_generic_v1","plugin_install_v1","plugin_manage_v1",capability];
  const {descriptor_sha256} = entry;
  const installed = {id:plugin,version,descriptor_sha256,enabled:true,schema_version:1};
  const connect = async (node,agent_version,capabilities,plugins) => {
    const ws = new WebSocket(worker.base.replace("http:","ws:")+"/ws/agent",{
      headers:{"x-server-id":node.id,authorization:"Bearer "+node.token}});
    sockets.push(ws);
    ws.on("message",raw=>{
      const frame = JSON.parse(raw);
      if (frame.type.startsWith("plugin_")) frames.push(frame);
    });
    await once(ws,"open");
    const send = data => ws.send(JSON.stringify({protocol_version:1,capabilities,plugins,...data}));
    send({type:"hello",hostname:node.name,agent_version,arch:"aarch64"});
    const hello = async()=> (await api("servers")).servers.find(n=>n.id===node.id).hello;
    await until(async()=> {
      const h = await hello();
      return h?.plugins_reported_at && h.agent_version === agent_version &&
        h.capabilities.includes(capability) === capabilities.includes(capability);
    });
    return {send,hello};
  };
  const a = await api("servers",{name:"测评 A"},201), b = await api("servers",{name:"测评 B"},201);
  const path = "servers/"+a.id+"/plugin-runs", second = "servers/"+b.id+"/plugin-runs";
  const manage = "servers/"+a.id+"/plugins/"+plugin+"/manage";
  const prepare = {plugin,confirmation:"prepare"};
  const run = ({params,confirmation_id}) => ({plugin,params,confirmation_id,confirm:true});
  await connect(a,"0.11.0",caps,[]);
  assert.equal((await api(manage,{action:"install"},409)).error,"unsupported_version");
  const legacy = await connect(a,"0.12.0",caps.slice(0,-1),[installed]);
  legacy.send({type:"plugins_updated",capabilities:caps});
  assert.equal((await api(path,prepare,409)).error,"benchmark_unsupported");
  assert.equal((await api(manage,{action:"install"},409)).error,"benchmark_unsupported");
  assert.equal(frames.length,0);
  let live = await connect(a,"0.12.0",caps,[]);
  await api(manage,{action:"install"},202);
  await until(()=>frames.length);
  const job = frames.shift();
  assert.equal(job.type,"plugin_manage");
  assert.equal(job.descriptor_sha256,descriptor_sha256);
  live.send({...job,type:"plugin_managed",ok:true,plugins:[{...installed,enabled:false}]});
  await until(async()=> (await live.hello()).plugins.length===1);
  assert.equal((await api(path,prepare,409)).error,"disabled");
  await api(manage,{action:"enable"},202);
  await until(()=>frames.length);
  live.send({...frames.shift(),type:"plugin_managed",ok:true,plugins:[installed]});
  await until(async()=> (await live.hello()).plugins[0].enabled);
  const peer = await connect(b,"0.12.0",caps,[installed]);
  for (const body of [{plugin},{plugin,refresh:true},{plugin,confirm:true},{plugin,benchmark:{confirmed:true}}])
    assert.equal((await api(path,body,403)).error,"confirmation_required");
  await api(path,{...prepare,params:{disk_mib:257}},400);
  await api(path,{...prepare,budget:{temporary_bytes:0}},400);
  const declined = await api(path,{...prepare,params:{items:["cpu"],seconds:1}});
  assert.equal(declined.budget.temporary_bytes,0);
  await api(path,{plugin,confirmation_id:declined.confirmation_id,confirm:false});
  await api(path,run(declined),409);
  const changed = await api(path,prepare);
  await api(path,{...run(changed),params:{disk_mib:256}},409);
  await api(path,run(changed),409);
  const invalidated = await api(path,prepare);
  live.send({type:"plugins_updated",plugins:[{...installed,enabled:false}]});
  await until(async()=>!(await live.hello()).plugins[0].enabled);
  live.send({type:"plugins_updated",plugins:[installed]});
  await until(async()=>(await live.hello()).plugins[0].enabled);
  await api(path,run(invalidated),409);
  const stale = await api(path,prepare);
  live = await connect(a,"0.12.1",caps,[installed]);
  assert.equal((await api(path,run(stale),409)).error,"confirmation_invalid");
  const revoked = await api(path,prepare,200,other);
  await api("logout",{},200,other);
  await api(path,run(revoked),401,other);
  const basePlan = await api(path,prepare);
  assert.deepEqual(basePlan.budget,{cpu_threads:1,temporary_bytes:64*1048576,network_bytes:0});
  assert(!basePlan.params.items.includes("network"));
  await api(path,{...prepare,params:{items:["network"],network_mib:501}},400);
  await api(path,{...prepare,params:{items:["network"],ip:"bad"}},400);
  const speed = await api(path,{...prepare,params:{items:["network"],network_mib:500,ip:"4"}});
  assert.deepEqual(speed.budget,{cpu_threads:1,temporary_bytes:0,network_bytes:524288000});
  await api(path,{...run(speed),params:{...speed.params,ip:"6"}},409);
  await api(path,run(speed),409);
  const challenge = await api(path,{...prepare,params:{items:["cpu","memory","disk","network"]}});
  assert.equal(challenge.server_id,a.id);
  assert.equal(challenge.server_name,"测评 A");
  assert.equal(challenge.version,version);
  assert.equal(challenge.descriptor_sha256,descriptor_sha256);
  assert.deepEqual(challenge.budget,{cpu_threads:1,temporary_bytes:64*1048576,network_bytes:10485760});
  await api(path,run(challenge),409,await api("login",{password}));
  await api(second,run(challenge),409);
  assert.equal(frames.length,0);
  const responses = await Promise.all([api(path,run(challenge),[202,409]),api(path,run(challenge),[202,409])]);
  assert.equal(responses.filter(x=>x.run_id).length,1);
  const {run_id} = responses.find(x=>x.run_id);
  await until(()=>frames.length);
  assert.equal(frames.length,1);
  const dispatched = frames.shift();
  assert.equal(dispatched.run_id,run_id);
  assert.deepEqual(dispatched.benchmark,{...challenge.budget,confirmed:true,expires_at:challenge.expires_at});
  assert.deepEqual(dispatched.params,challenge.params);
  assert.equal(dispatched.timeout_sec,60);
  live.send({type:"plugin_result",run_id,report});
  await until(async()=> (await api(path+"/"+run_id)).status==="succeeded");
  assert.equal((await api(path,prepare,429)).error,"rate_limited");
  const history = await api(path+"?plugin="+plugin);
  assert.equal(history.latest.fresh,false);
  assert.equal(history.latest.expires_at,null);
  const small = await api(second,{...prepare,params:{items:["disk"],disk_mib:16}});
  const runB = await api(second,run(small),202);
  await until(()=>frames.length);
  assert.equal(frames.shift().benchmark.temporary_bytes,16*1048576);
  peer.send({type:"plugin_error",run_id:runB.run_id,code:"insufficient_space"});
  await until(async()=> (await api(second+"/"+runB.run_id)).code==="insufficient_space");
  const c = await api("servers",{name:"测评升级"},201);
  const upgrade = "servers/"+c.id+"/plugins/"+plugin+"/manage";
  const old = {id:plugin,version:"0.1.0",descriptor_sha256:"029b7cde185eaed41f279ab905fe628438c8a6599aba8aad8c3c2043eeb2c5be",enabled:true,schema_version:1};
  await connect(c,"0.12.0",caps,[old]);
  for (const approved_permissions of [undefined,[],["network.bulk","network.https"]])
    assert.equal((await api(upgrade,{action:"update",approved_permissions},403)).error,"confirmation_required");
  await api(upgrade,{action:"update",approved_permissions:["network.bulk"]},202);
  await until(()=>frames.length);
  assert.deepEqual(frames.shift().approved_permissions,["network.bulk"]);
  const {events} = await api("audit?category=operation&limit=100");
  const approvals = events.filter(e=>e.action==="plugin.benchmark_confirm");
  for (const status of ["cancelled","success","denied"]) assert(approvals.some(e=>e.status===status),status);
  assert(approvals.some(e=>e.detail.network_mib===500 && e.detail.ip==="4" && e.detail.seconds===0));
  assert(approvals.some(e=>e.detail.disk_mib===0 && e.detail.items==="cpu"));
  assert(events.some(e=>e.action==="plugin.run" && e.detail.reason==="insufficient_space"));
  assert(events.some(e=>e.action==="plugin.run" && e.status==="denied" && e.detail.reason==="confirmation_invalid"));
  for (const token of secrets) assert(!JSON.stringify({events,history,dispatched}).includes(token));
  assert.equal(frames.length,0);
});
