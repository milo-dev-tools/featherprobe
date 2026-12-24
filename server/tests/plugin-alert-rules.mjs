import assert from "node:assert/strict";
import {test} from "node:test";
import {evaluateReport,ruleOptions,validRule} from "../src/plugin-alert-rules.js";
import {genericManifest} from "../src/plugin-contract.js";
import approved from "../src/generic-catalog.json" with {type:"json"};
import media from "../../plugins/media/manifest.json" with {type:"json"};
import sampleLoad from "../../plugins/load/previous/report.example.json" with {type:"json"};
import sampleBench from "../../plugins/benchmark/previous/report.example.json" with {type:"json"};
import sampleRoute from "../../plugins/trace/report.example.json" with {type:"json"};
import sampleReturn from "../../plugins/backtrace/report.example.json" with {type:"json"};
import template from "../../docs/plugin-v1.1/template/plugin.draft.json" with {type:"json"};
import sampleTemplate from "../../docs/plugin-v1.1/template/report.example.json" with {type:"json"};

const manifest = id => genericManifest(approved.find(p=>p.manifest.id === "featherprobe-"+id));
const load = manifest("load"), bench = manifest("benchmark");
const trace = manifest("trace"), backtrace = manifest("backtrace");
const metric = (kind,op="gt",value=32.4) => ({field:"value",op,value,match:{key:"kind",value:kind}});

test("offer only signed measurements and selectors, rejecting process rows, unrelated fields and malformed rules",()=>{
  const info = ruleOptions(load);
  assert.equal(info.status,false);
  assert.deepEqual(info.fields.map(f=>f.key),["value"]);
  assert.deepEqual(ruleOptions(backtrace).fields.map(f=>f.key),["rtt_ms"]);
  assert.deepEqual(ruleOptions(trace).selectors,[]);
  assert.equal(validRule(load,null),true);
  assert.equal(validRule(load,metric("cpu_busy")),true);
  for (const rule of [undefined,[],false,{},metric("rss_top"),metric("cpu_top"),metric("visible"),metric("truncated")]) {
    assert.equal(validRule(load,rule),false);
  }
  for (const patch of [{field:"name"},{field:"pid"},{field:"__proto__"},{to:"url"},
    {value:Infinity},{value:NaN},{value:-1},{value:1e13},{value:"12"},{op:"constructor"},
    {op:["gt"]},{match:null},{match:{key:"kind",value:"cores",extra:1}}]) {
    assert.equal(validRule(load,{...metric("cores"),...patch}),false);
  }
  assert.equal(validRule(bench,metric("network")),false);
  assert.equal(validRule(bench,{...metric("cores"),match:null}),false);
});

test("Media compares by service and protocol, never reason, location, row order or network jitter",()=>{
  const sample = (v4,v6) => ({results:[4,6].map(ip_version=>({
    service:"netflix",ip_version,status:ip_version===4 ? v4 : v6,
    reason:"private_reason",region_source:"private_context",elapsed_ms:999,
  }))});
  const first = evaluateReport(media,sample("restricted","reachable"),null);
  assert.ok(first.abnormal && !first.changed && !first.recovered);
  const repeat = sample("restricted","reachable");
  repeat.results[0].elapsed_ms = 100;
  repeat.results.reverse();
  assert.deepEqual(evaluateReport(media,repeat,null,first.state).state,first.state);
  const swap = evaluateReport(media,sample("reachable","restricted"),null,first.state);
  assert.ok(swap.changed && swap.abnormal && !swap.recovered);
  assert.match(swap.summary,/Netflix IPv6 可达 → 受限/);
  assert.doesNotMatch(JSON.stringify(swap),/private_|999/);
  const ok = evaluateReport(media,sample("reachable","reachable"),null,swap.state);
  assert.ok(ok.changed && ok.recovered && !ok.abnormal);
  for (const bad of ["unknown","network_error"]) {
    assert.equal(evaluateReport(media,sample("reachable",bad),null,ok.state).abnormal,true);
  }
});

test("numeric rules replace status, compare selected real values and ignore fluctuations within a state",()=>{
  for (const [op,hit] of [["gt",false],["gte",true],["lt",false],["lte",true]]) {
    assert.equal(evaluateReport(load,sampleLoad,metric("cpu_busy",op)).abnormal,hit);
  }
  const rule = {field:"elapsed_ms",op:"gte",value:500,match:{key:"service",value:"netflix"}};
  assert.equal(validRule(media,rule),true);
  const evaluate = (value,previous) => evaluateReport(media,{results:[
    {service:"netflix",elapsed_ms:value,status:"restricted"},
    {service:"spotify",elapsed_ms:1000,status:"network_error"},
  ]},rule,previous);
  const start = evaluate(245);
  assert.ok(!start.abnormal && !start.changed);
  const crossed = evaluate(500,start.state);
  assert.ok(crossed.abnormal && crossed.changed);
  assert.equal(evaluate(987,crossed.state).changed,false);
  assert.ok(evaluate(499,crossed.state).recovered);
  const missing = evaluateReport(load,sampleLoad,metric("cpu_busy","gt",10));
  assert.match(missing.summary,/CPU 忙碌率.*> 10/);
  assert.doesNotMatch(JSON.stringify(missing),/32\.4|private|pid|nginx/);
  const absent = structuredClone(sampleLoad);
  absent.results.find(r=>r.kind==="cpu_busy").value = null;
  const unknown = evaluateReport(load,absent,metric("cpu_busy","gt",10),missing.state);
  assert.deepEqual(unknown.state,missing.state);
  assert.ok(!unknown.abnormal && !unknown.recovered && !unknown.changed);
  assert.doesNotMatch(JSON.stringify(unknown),/nginx|cpu_top|pid|rss_top/);
});

test("trace and return routes use final outcomes per target, not silent intermediate hops",()=>{
  assert.match(evaluateReport(backtrace,sampleReturn,null).summary,/1\/13/);
  const reached = {...sampleReturn,results:sampleReturn.results.filter(r=>r.target!=="gz_cu")};
  for (const [plugin,sample] of [[trace,sampleRoute],[backtrace,reached]]) {
    const start = evaluateReport(plugin,sample,null);
    assert.equal(start.abnormal,false);
    const failed = structuredClone(sample);
    failed.results.find(r=>r.status==="reached").status = "unreachable";
    const bad = evaluateReport(plugin,failed,null,start.state);
    assert.ok(bad.abnormal && bad.changed);
    assert.match(bad.summary,/不可达/);
    assert.doesNotMatch(JSON.stringify(bad),/\d+\.\d+\.|address|target|bj_ct/);
    assert.ok(evaluateReport(plugin,sample,null,bad.state).recovered);
  }
});

test("only selected benchmark tests count, never free-form notes, partial totals or the network placeholder",()=>{
  const sample = structuredClone(sampleBench);
  for (const row of sample.results) {
    row.note = "private CPU quota";
    if (row.kind === "total_score") row.status = "partial";
    if (row.kind.startsWith("disk_")) {row.status="unavailable"; row.value=null;}
  }
  const items = ["cpu","memory"];
  const good = evaluateReport(bench,sample,null,null,{items});
  assert.equal(good.abnormal,false);
  const bad = evaluateReport(bench,sample,null,null,{items:[...items,"disk"]});
  assert.ok(bad.abnormal && !bad.changed);
  assert.match(bad.summary,/磁盘/);
  assert.doesNotMatch(JSON.stringify(bad),/private|quota/);
  const metricResult = evaluateReport(bench,sampleBench,metric("disk_write_mib_s"),null,{items});
  assert.equal(metricResult.state,null);
});

test("signed status views define plugin-specific states and neutral readings never resolve an alert",()=>{
  const plugin = {...template.manifest,views:template.views,report:template.report};
  const start = evaluateReport(plugin,sampleTemplate,null);
  assert.equal(start.abnormal,false);
  const sample = structuredClone(sampleTemplate);
  sample.results[0].status = "unavailable";
  const failed = evaluateReport(plugin,sample,null,start.state);
  assert.ok(failed.abnormal && failed.changed);
  sample.results.reverse();
  assert.equal(evaluateReport(plugin,sample,null,failed.state).changed,false);
  const neutral = structuredClone(plugin);
  neutral.report.fields.status.choices.push("unknown");
  sample.results.at(-1).status = "unknown";
  const reading = evaluateReport(neutral,sample,null,failed.state);
  assert.deepEqual(reading.state,failed.state);
  assert.ok(!reading.changed && !reading.recovered && !reading.abnormal);
  assert.equal(evaluateReport(plugin,sampleTemplate,null,reading.state).recovered,true);
  assert.equal(evaluateReport(load,sampleLoad,null).state,null);
});

test("arbitrary signed labels and row keys cannot leak to outbound text or the persisted baseline",()=>{
  const plugin = {id:"featherprobe-custom",report:{row_key:["host"],fields:{
    host:{type:"string",label:"private_host"},state:{type:"enum",label:"private_label",choices:["ok","private_value"]},
  }},views:[{type:"status",field:"state",positive:["ok"],negative:["private_value"]}]};
  const results = Array.from({length:512},(_,i)=>({host:"private_target_"+i,state:i%2 ? "ok":"private_value"}));
  const check = evaluateReport(plugin,{results},null);
  assert.ok(check.abnormal);
  assert.doesNotMatch(JSON.stringify(check),/private/);
  assert.ok(JSON.stringify(check).length < 1024);
});
