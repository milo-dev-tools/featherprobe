import test from "node:test";
import assert from "node:assert/strict";
import {PluginStore,normalize,validReport} from "../src/plugins.js";
import {benchmarkPlan} from "../src/benchmark-confirmations.js";
import {evaluateReport,validRule} from "../src/plugin-alert-rules.js";
import {installDraft,testManifest} from "./signed-plugin-fixture.mjs";
import {manifest,draft,sample,benchmarkRows} from "./benchmark-advanced-fixture.mjs";
import prior from "../../plugins/benchmark/previous/report.example.json" with {type:"json"};

const paramsFor = input => normalize(input,manifest);
const mib = 1048576;
const reportFor = (params,options) => ({...sample,results:benchmarkRows(params,options)});

test("the reviewed upgrade survives hibernation and keeps previous reports usable",async t=>{
  const {hub,old} = installDraft(t,manifest);
  assert.equal(old.version,"0.2.0");
  assert.deepEqual(manifest.permissions,old.permissions);
  assert.deepEqual(manifest.cost,old.cost);
  assert.equal(manifest.metadata.min_agent_version,"0.13.0");
  const restored = new PluginStore(hub,hub.startingEntries);
  await restored.ready();
  const current = restored.registry.get(manifest.id);
  assert.equal(current.version,"0.3.0");
  assert(validReport(sample,normalize({},current),current));
  assert(validReport(prior,normalize({items:["cpu","memory","disk","network"]},old),restored.resolve(old.id,old)));
  assert(!validReport(prior,paramsFor({}),current));
  assert.equal(normalize({disk_mode:"both"},old),null);
  for (const edit of [
    d=>d.metadata.min_agent_version="0.12.0", d=>d.manifest.parameters.disk_mode.default="both",
    d=>d.manifest.parameters.disk_mode.choices.push("raw"), d=>delete d.manifest.parameters.disk_mode,
    d=>d.cost.temporary_bytes++, d=>d.report.min_rows--, d=>d.report.fields.kind.choices.reverse(),
    d=>d.report.fields.rank.maximum++, d=>d.report.fields.value.nullable=false,
  ]) {
    const mutated=structuredClone(draft);
    edit(mutated);
    await assert.rejects(testManifest(mutated),String(edit));
  }
});

test("all 15 hardware selections, disk modes, filesystems and boundary budgets",t=>{
  installDraft(t,manifest);
  const choices = manifest.parameters.items.choices;
  assert.equal(paramsFor({}).disk_mode,"sequential");
  for (const input of [{disk_mode:"direct"},{disk_mode:1},{disk_mib:257},{disk_write_bytes:0}])
    assert.equal(paramsFor(input),null);
  for (let mask=1;mask<16;mask++) for (const disk_mode of ["sequential","random4k","both"])
    for (const disk_mib of [16,256]) for (const tmpfs of [false,true]) {
      const items = choices.filter((_,i)=>mask & (1<<i));
      const params = paramsFor({items,disk_mode,disk_mib,ip:"6"});
      const plan = benchmarkPlan({id:"n",name:"test"},manifest,params);
      const disk = items.includes("disk");
      assert.deepEqual(plan.budget,{
        cpu_threads:1,temporary_bytes:disk ? disk_mib*mib : 0,
        disk_write_bytes:disk ? (disk_mib+(disk_mode==="sequential" ? 0 : 16))*mib : 0,
        network_bytes:items.includes("network") ? 10*mib : 0,
      });
      const report = reportFor(params,{tmpfs});
      assert(validReport(report,params,manifest),JSON.stringify(params));
      assert(!evaluateReport(manifest,report,null,null,params).abnormal);
    }
});

test("reject unrequested metrics, mixed I/O modes, forged percentiles, over-budget and unordered reports",t=>{
  installDraft(t,manifest);
  const params = paramsFor({disk_mode:"both",items:manifest.parameters.items.choices});
  const report = reportFor(params);
  const reject = edit => {
    const copy = structuredClone(report);
    edit(copy.results);
    assert(!validReport(copy,params,manifest),String(edit));
  };
  for (const edit of [
    r=>r[8].value++,r=>r[18].value=0,r=>r[18].note="unknown",r=>r[19].value=1,
    r=>Object.assign(r[19],{value:1,note:"tmpfs"}),r=>r[20].note="buffered",
    r=>r[21].value++,r=>r[21].value--,r=>r[22].value++,r=>r[23].value=0,
    r=>r[24].value=r[25].value+1,r=>r[26].value=0,r=>r[27].status="partial",
    r=>r[28].rank=1,r=>r[29].value=null,r=>r[30].rank=2,r=>r[15].value++,
    r=>r.splice(20,1),r=>r.splice(30,2),r=>r.reverse(),
  ]) reject(edit);
  for (const changed of [{disk_mode:"sequential"},{disk_mode:"random4k"},{disk_mib:32},
      {items:["cpu","memory","network"]},{items:["memory","disk","network"]},{items:["cpu","memory","disk"]}])
    assert(!validReport(report,{...params,...changed},manifest));
  const randomOnly = paramsFor({disk_mode:"random4k",items:["disk"]});
  const isolated = reportFor(randomOnly);
  assert.equal(isolated.results[5].value,null);
  Object.assign(isolated.results[5],{status:"partial",value:1});
  assert(!validReport(isolated,randomOnly,manifest));
});

test("partial runs retain real samples, short writes and failures without synthetic zero latency",t=>{
  installDraft(t,manifest);
  const params = paramsFor({disk_mode:"random4k",items:["disk"],disk_mib:16});
  const report = reportFor(params);
  const r = report.results;
  const rule = {field:"value",match:{key:"kind",value:"random_write_p99_us"},op:"gt",value:200};
  assert(validRule(manifest,rule));
  assert(evaluateReport(manifest,report,rule,null,params).abnormal);
  for (const row of r.slice(26,30)) Object.assign(row,{note:"write_failed",status:"partial"});
  r[26].value=3;
  Object.assign(r[21],{status:"partial",note:"write_failed",value:16*mib+3*4096+256});
  assert(validReport(report,params,manifest));
  assert(evaluateReport(manifest,report,null,null,params).abnormal);
  const timeout=structuredClone(report);
  const stats=timeout.results;
  for (const row of [stats[21],...stats.slice(26,30)]) row.note="timeout";
  stats[21].value=16*mib+3*4096;
  assert(validReport(timeout,params,manifest));
  stats[21].note="bytes";
  assert(!validReport(timeout,params,manifest));
  r[21].value=16*mib;
  assert(!validReport(report,params,manifest));
  r[26].value=0;
  assert(!validReport(report,params,manifest));
  for (const row of r.slice(27,30)) Object.assign(row,{value:null,status:"unavailable"});
  assert(validReport(report,params,manifest));
  assert.equal(evaluateReport(manifest,report,rule,null,params).state,null);
  for (const row of [r[8],r[20],...r.slice(22,30)])
    Object.assign(row,{value:null,status:"unavailable",note:"insufficient_space"});
  Object.assign(r[21],{value:0,note:"insufficient_space"});
  Object.assign(r[19],{value:null,status:"unavailable",note:"unknown"});
  assert(validReport(report,params,manifest));
});
