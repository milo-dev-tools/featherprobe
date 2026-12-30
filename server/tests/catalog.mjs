// node --test tests/catalog.mjs (Node 22.13+). No Worker or real Agent required.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import media from "../../plugins/media/manifest.json" with { type:"json" };
import { catalog, createRegistry, inventory, normalize, PluginStore, validReport } from "../src/plugins.js";
import { genericManifest, strictTokens, validGenericRows } from "../src/plugin-contract.js";
import { verifiedRelease } from "../src/plugin-release.js";
import reviewed from "../src/generic-catalog.json" with { type:"json" };
import returnReport from "../../plugins/backtrace/report.example.json" with { type:"json" };
import loadReport from "../../plugins/load/report.example.json" with { type:"json" };
import snapshotReport from "../../docs/plugin-v1.1/template/report.example.json" with { type:"json" };

// Keep the original enum-list/coverage contract tested after the upgrade.
const snapshotRaw = await readFile(new URL("../public/plugins/load/0.1.0/plugin.json", import.meta.url));
const snapshot = {...JSON.parse(snapshotRaw), descriptor_sha256:createHash("sha256").update(snapshotRaw).digest("hex")};

// A second catalog entry has no runtime adapter or installable release.
const sample = {
  ...media, id:"featherprobe-sample", name:"Sample", version:"1.10.0", artifacts:{},
  parameters:{ mode:{ type:"enum", choices:["short","full"], default:"short" } },
};
const registry = createRegistry([sample, media]);
const capabilities = ["plugins_v1","plugin_manage_v1","plugin_install_v1"];
const first = { id:media.id, version:media.version, schema_version:1, enabled:true };
const second = { id:sample.id, version:"1.9.0", schema_version:1, enabled:false };
const inventoryOf = plugins => inventory({capabilities, plugins}, registry);
const load = reviewed.find(doc => doc.manifest.id === "featherprobe-load");

test("the shipping catalog is separate from test manifests and checks IDs and defaults", async () => {
  const shipped = (await catalog().json()).plugins;
  assert.deepEqual(shipped.find(p => p.id === media.id), media);
  assert.equal(shipped.some(p => p.id === sample.id), false);
  assert.deepEqual(await catalog(registry).json(), {plugins:[sample, media], supported:[media.id],
    permission_profiles:{[media.id]:{version:media.version,descriptor_sha256:null,tier:"normal",optional:[],high_cost:false}}});
  assert.throws(() => createRegistry([media, media]));
  assert.throws(() => createRegistry([{ ...media, id:"featherprobe-../other" }]));
  assert.throws(() => createRegistry([{ ...sample, parameters:{ n:{type:"integer", minimum:1, maximum:2, default:3} } }]));
  assert.deepEqual(normalize({}, sample), {mode:"short"});
  assert.equal(normalize({services:["netflix"]}, sample), null);
});

test("RegionSpeed keeps the signed seven-site release only for matching installations", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const store = new PluginStore({sql:db});
  const id = "featherprobe-regionspeed";
  const read = path => readFile(new URL(path,import.meta.url),"utf8");
  const signed = async (folder,version) => {
    const descriptor_json = await read(folder+"/plugin.json");
    const descriptor_signature = (await read(folder+"/plugin.json.sig")).trim();
    const {descriptor_sha256} = await verifiedRelease({descriptor_json,descriptor_signature},id+"-v"+version);
    return genericManifest({...JSON.parse(descriptor_json),descriptor_sha256});
  };
  const folder = "../../plugins/regionspeed";
  const previous = await signed("../public/plugins/regionspeed/0.1.0","0.1.0");
  const current = await signed(folder,"0.2.0");
  assert.deepEqual(await signed("../public/plugins/regionspeed/0.2.0","0.2.0"),current);
  const old = store.resolve(id,previous), next = store.resolve(id);
  assert.deepEqual(old,previous);
  assert.deepEqual(next,current);
  assert.equal(store.resolve(id,{...previous,descriptor_sha256:"0".repeat(64)}),next);
  const legacy = JSON.parse(await read(folder+"/report.0.1.0.example.json"));
  const params = JSON.parse(await read(folder+"/params.community.example.json"));
  const report = JSON.parse(await read(folder+"/report.community.example.json"));
  assert(validReport(legacy,normalize({},old),old));
  assert.equal(normalize(params,old),null);
  assert(!validReport(legacy,normalize({},next),next));
  assert(validReport(report,normalize(params,next),next));
});

test("inventory preserves both known plugins in catalog order, projects fields and rejects ambiguity", () => {
  const info = inventoryOf([first, {id:"other"}, {...second, extra:"private"}]);
  assert.deepEqual(info.plugins, [{...second, update_available:true}, first]);
  assert.deepEqual(inventoryOf([second, first]).plugins, info.plugins);
  assert.deepEqual(inventory({capabilities, plugins:[first, second]}).plugins, [first]);
  assert.equal(inventoryOf([first, first]).plugins_reported_at, null);
  assert.equal(inventoryOf([{...first, enabled:"yes"}]).plugins_reported_at, null);
  assert.equal(inventoryOf([]).plugins_reported_at > 0, true);
});

const origin = "https://example.invalid";
function request(body, plugin) {
  const query = plugin ? "?plugin=" + plugin : "";
  return new Request(origin + "/api/servers/A/plugin-runs" + query, {
    method:body ? "POST" : "GET", headers:{ origin, "content-type":"application/json" }, body:JSON.stringify(body),
  });
}

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sql = { exec(query, ...args) {
    if (query.startsWith("CREATE")) return db.exec(query);
    const rows = db.prepare(query).all(...args);
    return {toArray:() => rows};
  }};
  const state = { server_id:"A", connection:"c", ...inventoryOf([second, first]) };
  const socket = { deserializeAttachment:() => state, send:() => assert.fail("unexpected Agent dispatch") };
  const store = new PluginStore({ sql, serverRow:id => id, agentSocket:() => socket }, registry);
  const add = (runId, plugin, status, server="A", action) => {
    const time = Date.now() + Number(runId);
    const done = status !== "pending";
    sql.exec(`INSERT INTO plugin_runs (run_id,server_id,connection,plugin,version,schema_version,
      params,status,actor,trigger,created_at,deadline,finished_at,expires_at) VALUES(?,?,'c',?,?,1,?,?,'admin',?,?,?,?,?)`,
      runId, server, plugin.id, plugin.version, JSON.stringify({action}), status, action ? "manage" : "manual",
      time, time+60000, done ? time : null, done ? time+60000 : null);
  };
  return { state, store, add };
}

test("latest, previous, cancellation and invalidation are scoped to server and plugin", async t => {
  const {store, add} = fixture(t);
  add("1", sample, "succeeded");
  add("2", media, "succeeded");
  add("3", sample, "failed");
  add("4", sample, "succeeded", "B");
  const history = async plugin => (await store.route(request(undefined, plugin), "A")).json();
  assert.equal((await history()).latest.run_id, "2");
  assert.deepEqual(await history(media.id), await history());
  const {latest, previous} = await history(sample.id);
  assert.equal(latest.run_id, "3");
  assert.equal(previous.run_id, "1");
  assert.equal(previous.fresh, true);
  store.invalidate("A", [first, second], [first]);
  assert.equal((await history(sample.id)).previous.fresh, false);
  assert.equal((await history()).latest.fresh, true);
  assert.equal((await store.route(request(undefined, "featherprobe-unknown"), "A")).status, 404);
  add("5", sample, "pending");
  assert.equal((await store.route(request({}, media.id), "A", "5", true)).status, 404);
  assert.equal((await (await store.route(request({plugin:media.id}), "A")).json()).error, "busy");
});

test("adding a manifest does not grant dispatch permissions or confuse management acknowledgments", async t => {
  const {state, store, add} = fixture(t);
  const r = await store.route(request({plugin:sample.id}), "A");
  assert.equal((await r.json()).error, "unsupported_version");
  assert.equal((await store.manage(request({action:"install"}), "A", sample.id)).status, 409);
  assert.equal((await store.manage(request({action:"install"}), "A", "featherprobe-unknown")).status, 404);
  add("1", media, "pending", "A", "disable");
  const ack = {protocol_version:1, request_id:"1", action:"disable", ok:true,
    capabilities, plugins:[second, {...first, enabled:false}]};
  assert.equal(store.managed(state, {...ack, plugin:sample.id}), undefined);
  assert.equal(store.pending("A").run_id, "1");
  const result = store.managed(state, {...ack, plugin:media.id});
  assert.deepEqual(result.plugins, inventoryOf(ack.plugins).plugins);
  assert.equal(store.one("run_id=?", "1").status, "succeeded");
});

test("only the reviewed generic release can dispatch, and costly plugins fail closed", async () => {
  const published = await catalog().json();
  const entry = genericManifest(load);
  assert.deepEqual(published.plugins.find(p => p.id === entry.id), entry);
  assert(published.supported.includes(entry.id));
  assert(validReport(loadReport, normalize({}, entry), entry));
  assert(!validReport({...loadReport, extra:1}, normalize({}, entry), entry));
  assert(!validReport(loadReport, normalize({}, entry), {...entry, descriptor_sha256:null}));
  assert.deepEqual((await catalog(createRegistry([{...entry}])).json()).supported, []);
  for (const change of [
    d => d.manifest.permissions.push("network.bulk"),
    d => { d.manifest.command = "anything"; },
    d => { d.metadata.icon = "remote"; },
    d => { d.cost = {cpu_threads:1}; },
    d => { d.manifest.limits.memory_mib = 41; },
    d => { d.manifest.category = "benchmark"; },
    d => { d.report.row_key = ["value"]; },
    d => { d.views[0].columns.push("bogus"); },
    d => { d.descriptor_sha256 = "a".repeat(65); },
  ]) {
    const copy = structuredClone(load);
    change(copy);
    assert.throws(() => genericManifest(copy));
  }
  const network = structuredClone(load);
  network.manifest.permissions = ["network.https"];
  assert.deepEqual(genericManifest(network).permissions, ["network.https"]);
});

test("generic validation rejects repeated JSON keys, wrong order, types, bounds and row identities", () => {
  const {report} = genericManifest(snapshot);
  const bad = structuredClone(snapshot);
  bad.report.coverage.parameter = "bogus";
  assert.throws(() => genericManifest(bad));
  assert(!strictTokens(String.raw`{"params":{"x":1,"\u0078":2}}`));
  assert(strictTokens(`{"report":{"results":[{"load":1.0},{"load":2e-5}]}}`, report.fields));
  assert(!strictTokens(`{"report":{"results":[{"window_min":1.0}]}}`, report.fields));
  const params = normalize({}, snapshot.manifest);
  assert(!normalize({windows:["1","1"]}, snapshot.manifest));
  assert(!normalize({windows:["1",15]}, snapshot.manifest));
  const valid = rows => validGenericRows(report, rows, params);
  const [a,b,c] = snapshotReport.results;
  assert(valid([a,b,c]));
  assert(valid([a,b,{...c, load:null, status:"unavailable"}]));
  assert(!valid([a,c,b]));
  assert(!valid([a,b,b]));
  assert(!valid([a,b]));
  for (const patch of [{extra:1}, {status:"bogus"}, {load:false}, {load:-1}, {load:Infinity}, {window_min:"15"}]) {
    assert(!valid([a,b,{...c,...patch}]));
  }
  const fields = {name:{type:"string", max_length:4}, idx:report.fields.window_min, active:{type:"boolean"}};
  const pair = row => validGenericRows({ fields, min_rows:0, max_rows:2, row_key:["idx","name"] },
    [{idx:1, name:"a", active:true}, {idx:1, name:"b", active:false, ...row}], {});
  assert(pair({}));
  for (const patch of [{name:"a"}, {name:"abcde"}, {name:"\u202e"}, {active:1}]) assert(!pair(patch));
});

test("generic inventory requires the descriptor digest and never accepts duplicate entries", () => {
  const entry = {id:load.manifest.id, version:load.manifest.version, enabled:false, schema_version:1};
  const item = {...entry, descriptor_sha256:load.descriptor_sha256};
  const info = plugins => inventory({capabilities:[...capabilities,"plugin_generic_v1"],plugins});
  assert(!info([entry]).plugins_reported_at);
  assert(!info([item,item]).plugins_reported_at);
  assert.deepEqual(info([item,first]).plugins, [first,item]);
  const old = {...entry,version:snapshot.manifest.version,descriptor_sha256:snapshot.descriptor_sha256};
  assert.deepEqual(info([old]).plugins,[{...old,update_available:true}]);
});

test("diagnostics enforce metric order, privacy mode and independently ranked process lists", () => {
  const plugin = genericManifest(load);
  const params = normalize({},plugin);
  assert.equal(plugin.version,"0.2.1");
  assert.deepEqual(params,{seconds:1,processes:"top"});
  const summary = {seconds:2,processes:"summary"};
  assert.deepEqual(normalize(summary,plugin),summary);
  for (const bad of [{windows:["1"]},{seconds:0},{seconds:3},{seconds:"1"},{processes:"all"}]) {
    assert.equal(normalize(bad,plugin),null);
  }
  const valid = (results,opts=params) => validReport({...loadReport,duration_ms:opts.seconds*1000+18,results},opts,plugin);
  const rows = loadReport.results;
  const metrics = rows.slice(0,25);
  assert.equal(metrics[0].kind,"cores");
  assert(metrics.every(r => r.rank === 0 && r.pid === null && r.name === null));
  assert(valid(rows));
  const minimal = metrics.map(r => r.kind === "disk_sample_ms" ? {...r,value:2001} : ["visible","truncated"].includes(r.kind) ? {...r,value:null} : r);
  assert(valid(minimal,summary));
  assert(!valid(metrics,summary));
  assert(!valid([...minimal,...rows.slice(25)],summary));
  assert(!valid(rows,summary));
  assert(!valid(snapshotReport.results));
  assert(!valid(rows.slice(1)));
  assert(!valid([rows[1],rows[0],...rows.slice(2)]));
  for (const change of [{rank:1},{pid:123},{name:"leak"},{value:"4"},{value:-1}]) {
    assert(!valid([{...rows[0],...change},...rows.slice(1)]));
  }
  for (const kind of ["cpu_top","rss_top"]) {
    const i = rows.findIndex(r => r.kind === kind);
    assert(i >= metrics.length && rows[i+1]?.kind === kind);
    for (const patch of [{rank:1},{rank:0},{pid:rows[i].pid},{pid:null},{name:null},
                         {value:rows[i].value + 1},{value:null}]) {
      assert(!valid(rows.with(i+1,{...rows[i+1],...patch})),JSON.stringify({kind,patch}));
    }
  }
});

test("ICMP is an isolated network permission and each requested route is complete and ordered", () => {
  const doc = reviewed.find(d => d.manifest.id === returnReport.plugin);
  for (const mutate of [
    d => { d.manifest.category = "system"; },
    d => { d.metadata.min_agent_version = "0.5.0"; },
    d => d.manifest.permissions.push("network.https"),
  ]) {
    const copy = structuredClone(doc);
    mutate(copy);
    assert.throws(() => genericManifest(copy));
  }
  const plugin = genericManifest(doc);
  const params = normalize({},plugin);
  const valid = (results,options = params) => validReport({...returnReport,results},options,plugin);
  const full = returnReport.results;
  assert(valid(full));
  assert(!valid(full.slice(1)));
  assert(!valid(full,{...params,max_hops:1}));
  const first = full.filter(r => r.target === "bj_ct");
  const one = {...params,targets:["bj_ct"]};
  assert(valid(first,one));
  assert(!valid(first));
  assert(!valid([...first,{...first[0],hop:first.length+1}],one));
  for (const bad of [{country:"!"},{address:"0.0.0.999"},{rtt_ms:null},{status:"timeout"}]) {
    assert(!valid([{...first[0],...bad},...first.slice(1)],one));
  }
});
