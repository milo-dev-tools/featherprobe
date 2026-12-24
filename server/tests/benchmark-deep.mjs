import test from "node:test";
import assert from "node:assert/strict";
import {PluginStore,normalize,validReport} from "../src/plugins.js";
import {benchmarkUpgradePermissions,permissionProfile} from "../src/plugin-contract.js";
import {benchmarkPlan} from "../src/benchmark-confirmations.js";
import {evaluateReport,validRule} from "../src/plugin-alert-rules.js";
import {installDraft,testManifest} from "./signed-plugin-fixture.mjs";
import {manifest,draft,sample,benchmarkRows} from "./benchmark-deep-fixture.mjs";
import * as prior from "./benchmark-advanced-fixture.mjs";
import offline from "../public/plugins/benchmark/0.1.0/plugin.json" with {type:"json"};

const paramsFor = input => normalize(input,manifest);
const all = paramsFor({items:["cpu","memory","disk","network"],cpu_threads:4,memory_mode:"deep",disk_mode:"both"});
const reportFor = (params,options) => ({...sample,results:benchmarkRows(params,options)});
const unavailable = (row,note) => Object.assign(row,{status:"unavailable",value:null,note});

test("only the pinned parallel profile may request extra threads",async t=>{
  const {store,old} = installDraft(t,manifest);
  assert.equal(store.registry.get(manifest.id),manifest);
  assert.equal(permissionProfile(manifest).high_cost,true);
  assert.deepEqual(benchmarkUpgradePermissions(offline.manifest,manifest),["network.bulk","cpu.multithread"]);
  for (const from of [old,prior.manifest]) {
    assert.deepEqual(benchmarkUpgradePermissions(from,manifest),["cpu.multithread"]);
    assert.equal(benchmarkUpgradePermissions(manifest,from),null);
    assert.equal(benchmarkUpgradePermissions({...from,permissions:[]},manifest),null);
    assert.equal(normalize({cpu_threads:1},from),null);
  }
  for (const change of [
    d=>d.manifest.id="featherprobe-other", d=>d.manifest.version="0.3.0",
    d=>d.metadata.min_agent_version="0.12.0", d=>d.manifest.permissions.pop(),
    d=>d.manifest.permissions.push("network.https"), d=>d.cost.cpu_threads=5, d=>d.manifest.limits.timeout_sec++,
    d=>d.manifest.parameters.cpu_threads.default=2, d=>d.manifest.parameters.cpu_threads.maximum=5,
    d=>d.manifest.parameters.memory_mode.default="deep", d=>d.manifest.parameters.memory_mode.choices.push("raw"),
    d=>d.report.max_rows++, d=>d.report.fields.kind.choices.splice(30,1),
  ]) {
    const edited = structuredClone(draft);
    change(edited);
    await assert.rejects(testManifest(edited),String(change));
  }
});

test("0.3 and 0.4 pins survive a restart and reports remain tied to the signed version",async t=>{
  const {hub,store} = installDraft(t,prior.manifest);
  store.accept([{manifest}]);
  const restored = new PluginStore(hub,hub.startingEntries);
  await restored.ready();
  const current = restored.registry.get(manifest.id);
  const old = restored.resolve(manifest.id,prior.manifest);
  assert.equal(current.version,"0.4.0");
  assert.equal(old.version,"0.3.0");
  assert(validReport(prior.sample,normalize({},old),old));
  const params = paramsFor({cpu_threads:4,memory_mode:"deep"});
  assert(validReport(sample,params,current));
  assert(!validReport(sample,paramsFor({}),current));
  assert(!validReport({...prior.sample,version:current.version},params,current));
});

test("single-thread defaults, normalized item dependencies and actual per-run costs",()=>{
  const ordinary = paramsFor({});
  assert.equal(ordinary.cpu_threads,1);
  assert.equal(ordinary.memory_mode,"copy");
  for (const input of [{cpu_threads:0},{cpu_threads:5},{cpu_threads:1.5},{cpu_threads:"4"},
    {cpu_threads:2,items:["memory"]},{memory_mode:"deep",items:["cpu"]},
    {memory_mode:"both"},{multithread_confirmed:true},{items:["network"],memory_mode:"deep"}])
    assert.equal(paramsFor(input),null);
  const cost = input=>benchmarkPlan({id:"n",name:"node"},manifest,paramsFor(input)).budget;
  assert.deepEqual(cost({items:["cpu"],cpu_threads:3}),
    {cpu_threads:3,temporary_bytes:0,disk_write_bytes:0,network_bytes:0});
  assert.deepEqual(cost({items:["memory"],memory_mode:"deep"}),
    {cpu_threads:1,temporary_bytes:0,disk_write_bytes:0,network_bytes:0});
  assert.deepEqual(cost(all),{cpu_threads:4,temporary_bytes:64<<20,disk_write_bytes:80<<20,network_bytes:10<<20});
});

test("optional phases compose with all item selections, disk modes and network samples without changing scores",t=>{
  installDraft(t,manifest);
  for (let mask=1;mask<16;mask++) for (const disk_mode of ["sequential","random4k","both"]) {
    const items = manifest.parameters.items.choices.filter((_,i)=>mask & (1<<i));
    const ordinary = reportFor(paramsFor({items,disk_mode}));
    for (const cpu_threads of items.includes("cpu") ? [1,2,3,4] : [1])
      for (const memory_mode of items.includes("memory") ? ["copy","deep"] : ["copy"]) {
        const params = paramsFor({items,disk_mode,cpu_threads,memory_mode});
        const report = reportFor(params);
        assert(validReport(report,params,manifest),JSON.stringify(params));
        assert.deepEqual(report.results[5],ordinary.results[5]);
        assert(!evaluateReport(manifest,report,null,null,params).abnormal);
      }
  }
});

test("reject unsolicited, mixed, missing or out-of-order metrics and thread-count changes",t=>{
  installDraft(t,manifest);
  const report = reportFor(all);
  for (const edit of [
    r=>r[30].value=3, r=>r[31].value=0, r=>r[31].rank=1, r=>r[31].note="MiB/s",
    r=>unavailable(r[30],"thread_unavailable"), r=>r[32].value=null, r=>r[33].value=0,
    r=>unavailable(r[33],"timeout"), r=>unavailable(r[34],"alloc_failed"), r=>r[34].note="ms",
    r=>r.splice(30,1), r=>r.reverse(), r=>r[34].status="partial",
  ]) {
    const copy=structuredClone(report);
    edit(copy.results);
    assert(!validReport(copy,all,manifest),String(edit));
  }
  for (const change of [{cpu_threads:1},{cpu_threads:2},{memory_mode:"copy"}])
    assert(!validReport(report,{...all,...change},manifest));
});

test("failed phases remain unavailable, preserve earlier samples and only selected phases inform rules",t=>{
  installDraft(t,manifest);
  const partial=reportFor(all,{refused:true});
  for (const cause of ["insufficient_cpus","affinity_unknown","thread_unavailable","timeout"]) {
    for (const row of partial.results.slice(30,32)) row.note=cause;
    assert(validReport(partial,all,manifest));
    assert(evaluateReport(manifest,partial,null,null,all).abnormal);
  }
  for (const start of [32,33,34]) {
    const report=reportFor(all);
    for (const row of report.results.slice(start,35)) unavailable(row,"timeout");
    assert(validReport(report,all,manifest));
    assert(evaluateReport(manifest,report,null,null,all).abnormal);
  }
  const report=reportFor(all);
  for (const row of report.results.slice(32,35)) unavailable(row,"alloc_failed");
  assert(validReport(report,all,manifest));
  const rule={field:"value",op:"gt",value:50,match:{key:"kind",value:"memory_latency_ns"}};
  assert(validRule(manifest,rule));
  assert(!validRule(prior.manifest,rule));
  assert(evaluateReport(manifest,reportFor(all),rule,null,all).abnormal);
});
