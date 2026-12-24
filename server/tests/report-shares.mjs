// Local SQLite with the same plugin validation and storage used by the Hub.
// Run with node --test tests/report-shares.mjs on Node 22.13+.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { PluginStore, normalize } from "../src/plugins.js";
import { ReportShares, sharePolicy, shareSnapshot } from "../src/report-shares.js";
import trace from "../../plugins/trace/report.example.json" with { type:"json" };
import load from "../../plugins/load/previous/report.example.json" with { type:"json" };

const origin = "https://panel.invalid";
const hour = 3600000;

function fixture(t,report=trace) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const sql = {exec(query,...args) {
    if (/^\s*CREATE/.test(query)) return db.exec(query);
    const stmt = db.prepare(query);
    if (!/^\s*SELECT|\bRETURNING\b/i.test(query)) return {rowsWritten:stmt.run(...args).changes};
    return {toArray:() => stmt.all(...args), one:() => stmt.get(...args)};
  }};
  const alarms = [], events = [];
  const hub = {
    sql, env:{SESSION_SECRET:crypto.randomUUID()}, serverRow:id => ({id,name:"private"}),
    ctx:{waitUntil() {}}, wakeBy:async t => { alarms.push(t); },
    audit:{context:() => ({}),record:(...args) => events.push(args)},
  };
  hub.plugins = new PluginStore(hub);
  hub.plugins.registry = new Map(hub.plugins.registry);
  // Bind legacy samples to the exact installed release, including its pinned digest.
  const plugin = [...hub.plugins.registry.values(),...hub.plugins.previous.values()]
    .find(p=>p.id===report.plugin && p.version===report.version);
  assert.ok(plugin,report.plugin+"@"+report.version);
  const hello_json = JSON.stringify({plugins:[{id:plugin.id,version:plugin.version,
    schema_version:plugin.schema_version,descriptor_sha256:plugin.descriptor_sha256,enabled:true}]});
  hub.serverRow = id => ({id,name:"private",hello_json});
  const run_id = crypto.randomUUID();
  sql.exec(`INSERT INTO plugin_runs
    (run_id,server_id,connection,plugin,version,schema_version,params,status,actor,trigger,
     created_at,deadline,finished_at,report,descriptor_sha256)
    VALUES(?,'A','conn',?,?,1,?,'succeeded','admin','manual',?,?,?,?,?)`,
    run_id,plugin.id,plugin.version,JSON.stringify(normalize({},plugin)),Date.now()-1000,
    Date.now()+5000,Date.now(),JSON.stringify(report),plugin.descriptor_sha256);
  const restart = () => hub.shares = new ReportShares(hub);
  restart();
  const manage = (method,body,id) => hub.shares.manage(new Request(origin + "/?plugin=" + plugin.id,{
    method,headers:{origin,"content-type":"application/json"},body:JSON.stringify(body),
  }),"A",id,{});
  const create = (opts={}) => manage("POST",{run_id,hours:1,include_text:false,...opts});
  const add = async opts => {
    const res = await create(opts);
    assert.equal(res.status,201);
    return (await res.json()).share;
  };
  const list = async () => (await (await manage("GET")).json()).shares;
  const read = token => hub.shares.read(new Request(origin + "/",{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({token}),
  }));
  return {db,hub,plugin,add,create,list,read,manage,alarms,events,restart};
}

test("expiration is enforced before alarm delivery, through restart and source run cleanup",async t => {
  const {db,hub,add,read,list,restart,alarms} = fixture(t);
  const a = await add(), b = await add({hours:168});
  assert.deepEqual(alarms,[a.expires_at,b.expires_at]);
  assert.notEqual(a.token,b.token);
  const snapshot = await (await read(a.token)).json();
  db.exec("DELETE FROM plugin_runs");
  restart();
  assert.deepEqual(await list(),[b,a]);
  assert.deepEqual(await (await read(a.token)).json(),snapshot);
  t.mock.timers.tick(hour-1);
  assert.equal((await read(a.token)).status,200);
  t.mock.timers.tick(1);
  assert.deepEqual(await list(),[b]);
  assert.equal((await read(a.token)).status,404);
  assert.equal(hub.shares.sweep(),b.expires_at);
  assert.equal(db.prepare("SELECT count(*) n FROM report_shares").get().n,1);
  t.mock.timers.tick(167*hour);
  assert.equal((await read(b.token)).status,404);
  assert.equal(hub.shares.sweep(),null);
  assert.equal(db.prepare("SELECT count(*) n FROM report_shares").get().n,0);
});

test("only the redacted snapshot is persisted, tokens require current secret and a live row",async t => {
  const {db,hub,add,read,list,manage,events,plugin} = fixture(t);
  const a = await add();
  const stored = JSON.stringify(db.prepare("SELECT * FROM report_shares").all());
  for (const key of [a.token,hub.env.SESSION_SECRET,trace.results[0].address,trace.results[0].destination]) {
    assert(!stored.includes(key));
    assert(!JSON.stringify(events).includes(key));
  }
  assert.equal((await read(a.id)).status,404);
  hub.env.SESSION_SECRET = crypto.randomUUID();
  assert.equal((await read(a.token)).status,404);
  hub.plugins.registry.delete(plugin.id);
  const [rotated] = await list();
  assert.notEqual(rotated.token,a.token);
  assert.equal((await read(rotated.token)).status,200);
  assert.equal((await manage("DELETE",undefined,a.id)).status,200);
  assert.equal((await read(rotated.token)).status,404);
});

test("diagnostics never persist private rankings in a share, even with explicit text approval",async t => {
  const sample = structuredClone(load);
  const metrics = sample.results.slice(0,22);
  const processes = sample.results.slice(22);
  for (const kind of ["cpu_top","rss_top"]) assert(processes.some(row => row.kind === kind));
  for (const row of processes) row.name = "private-worker";
  const {plugin,db,events,add,read,restart} = fixture(t,sample);
  assert.deepEqual(sharePolicy(plugin),{needs_review:false,text_fields:[],system_only:true});
  const reviewed_fields = Object.keys(plugin.report.fields);
  for (const opts of [{}, {include_text:true}, {include_text:true,reviewed_fields}]) {
    const share = await add(opts);
    assert.equal(share.include_text,false);
    restart();
    const snapshot = await (await read(share.token)).json();
    assert.equal(snapshot.include_text,false);
    assert.deepEqual(snapshot.hidden_fields,[]);
    assert.deepEqual(snapshot.results,metrics);
    assert(snapshot.results.every(r => r.name === null && r.pid === null && r.rank === 0));
    assert.deepEqual(JSON.parse(db.prepare("SELECT snapshot FROM report_shares WHERE id=?").get(share.id).snapshot),snapshot);
    assert.doesNotMatch(JSON.stringify([snapshot,events]),/private-worker/);
  }
  assert.deepEqual(JSON.parse(db.prepare("SELECT report FROM plugin_runs").get().report),sample);
  const publish = results => shareSnapshot(plugin,{...sample,results},true,reviewed_fields);
  assert.deepEqual(publish(metrics).results,metrics);
  assert.equal(publish(metrics.slice(1)),null);
  assert.equal(publish([processes[0],...sample.results]),null);
  for (const bad of [{name:"private-worker"},{pid:999},{rank:1},{kind:"cpu_top"},{value:"secret"}]) {
    assert.equal(publish([{...metrics[0],...bad},...metrics.slice(1)]),null);
  }
  const drift = structuredClone(plugin);
  drift.report.fields.extra = {type:"string",label:"额外字段",max_length:32};
  assert.equal(shareSnapshot(drift,sample,true,Object.keys(drift.report.fields)),null);
});

test("no extra links over the per-plugin quota, even under simultaneous creates",async t => {
  const {create,list,add} = fixture(t);
  const responses = await Promise.all(Array.from({length:11},() => create()));
  assert.equal(responses.filter(r => r.status === 201).length,10);
  assert.deepEqual(await responses.find(r => r.status === 409).json(),{error:"share_limit"});
  assert.equal((await list()).length,10);
  t.mock.timers.tick(hour);
  const next = await add();
  assert.deepEqual(await list(),[next]);
});

test("the global quota counts active links on other nodes and frees capacity after deletion",async t => {
  const {db,hub,create,list,add} = fixture(t);
  const insert = db.prepare(`INSERT INTO report_shares
    (id,server_id,plugin,run_id,finished_at,created_at,expires_at,include_text,snapshot)
    VALUES(?,?,'featherprobe-load','run',0,0,?,0,'{}')`);
  for (let i=0; i<200; i++) insert.run(String(i),"B"+Math.floor(i/10),Date.now()+hour);
  assert.deepEqual(await (await create()).json(),{error:"share_limit"});
  assert.deepEqual(await list(),[]);
  hub.shares.removeServer("B0");
  const next = await add();
  assert.deepEqual(await list(),[next]);
});

test("malformed, duplicated and oversized JSON cannot disclose or modify a link",async t => {
  const {add,hub,read} = fixture(t);
  const {token} = await add();
  for (const raw of [
    '{"token":', '{"token":"bad","token":"' + token + '"}',
    '{"token":"' + token + '"}' + " ".repeat(4096),
  ]) {
    const response = await hub.shares.read(new Request(origin + "/",{
      method:"POST",headers:{"content-type":"application/json"},body:raw,
    }));
    assert.equal(response.status,404);
    assert.deepEqual(await response.json(),{error:"share_not_found"});
  }
  assert.equal((await read(token)).status,200);
});

test("revalidate descriptor, schema and report, reject expired history or management jobs",async t => {
  const {db,create,list} = fixture(t);
  for (const [change,code] of [
    ["schema_version=2","unsupported_version"],["version='0.0.1'","unsupported_version"],
    ["descriptor_sha256=NULL","unsupported_version"],["report='{}'","invalid_report"],
    ["trigger='manage'","run_not_found"],["status='failed'","invalid_report"],
    ["created_at=0","run_not_found"],
  ]) {
    db.exec("SAVEPOINT fixture");
    db.exec("UPDATE plugin_runs SET " + change);
    assert.deepEqual(await (await create()).json(),{error:code});
    db.exec("ROLLBACK TO fixture; RELEASE fixture");
  }
  assert.deepEqual(await list(),[]);
});

test("an unreviewed plugin or changed schema always requires exact field approval", async t => {
  const {plugin,create} = fixture(t);
  const sample = structuredClone(plugin);
  sample.id = "featherprobe-future";
  assert.equal(sharePolicy(sample).needs_review,true);
  sample.id = plugin.id;
  sample.schema_version++;
  assert.equal(sharePolicy(sample).needs_review,true);
  sample.schema_version--;
  sample.report.fields.address.type = "integer";
  assert.equal(sharePolicy(sample).needs_review,true);
  sample.report.fields.address.type = "string";
  sample.report.fields.hostname = {label:"主机",type:"string",max_length:64};
  assert.deepEqual(sharePolicy(sample),{needs_review:true,text_fields:["address","destination","hostname"]});
  const synthetic = {duration_ms:60,results:[{...trace.results[0],hostname:"internal.example",unexpected:"private"}]};
  assert.equal(shareSnapshot(sample,synthetic,false),null);
  assert.equal(shareSnapshot(sample,synthetic,true,["hostname"]),null);
  const row = shareSnapshot(sample,synthetic,false,Object.keys(sample.report.fields)).results[0];
  assert.equal(row.hostname,"已隐藏");
  assert.equal(row.address,"已隐藏");
  assert(!Object.hasOwn(row,"unexpected"));
  const columns = Object.keys(plugin.report.fields);
  for (const reviewed_fields of [true,[],[...columns,"secret"],columns.slice(1),[...columns.slice(1),columns[1]]]) {
    const res = await create({reviewed_fields});
    assert.deepEqual(await res.json(),{error:"review_required"});
  }
  assert.equal((await create({reviewed_fields:columns.reverse()})).status,201);
});
