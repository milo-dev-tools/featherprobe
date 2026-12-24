import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import vm from "node:vm";
import {netdiagRows,allParams} from "./netdiag-fixture.mjs";
import {benchmarkRows} from "./benchmark-deep-fixture.mjs";
import {sharePolicy} from "../src/report-shares.js";

const read=file=>readFile(new URL(file,import.meta.url),"utf8");
const json=async file=>JSON.parse(await read(file));
const ui=vm.createContext({esc:String,pluginIcon:()=>""});
for (const file of ["plugin-report","checkup-report"]) vm.runInContext(await read("../public/"+file+".js"),ui);
const {summarize}=vm.runInContext("checkupReport",ui);
const digest="b".repeat(64);
async function fixture(folder,override={}) {
  const path="../../plugins/"+folder;
  const report=await json(path+"/report.example.json");
  let plugin;
  if (folder==="media/next") {
    plugin={...await json("../../plugins/media/manifest.json"),version:report.version};
  } else {
    const doc=await json(path+"/plugin.draft.json");
    plugin={...doc.manifest,report:doc.report,views:doc.views,standard_version:"1.1",descriptor_sha256:digest};
  }
  const params=Object.fromEntries(Object.entries(plugin.parameters).map(([k,v])=>[k,v.default]));
  const run={status:"succeeded",server_id:"private-node",plugin:plugin.id,version:plugin.version,schema_version:1,
    descriptor_sha256:plugin.descriptor_sha256,params:{...params,...override},report};
  return {plugin,run};
}

function checked(plugin,run) {
  const summary=summarize(plugin,run);
  assert(!JSON.stringify(summary).includes("无法核对"),plugin.id+" "+plugin.version);
  for (const pairs of [summary.items,summary.shared].filter(Boolean)) {
    assert(pairs.length>0);
    for (const pair of pairs) {
      assert.equal(pair.length,2);
      for (const text of pair) assert.equal(typeof text,"string");
    }
    assert.doesNotMatch(JSON.stringify(pairs),/private-node|undefined|NaN|Infinity|<script>|secret/);
  }
  return summary;
}

test("checkup summaries follow the export boundary of every reviewed plugin",async()=>{
  for (const folder of ["load","load/next","media/next","trace","backtrace","benchmark","benchmark/next",
    "benchmark/deep","ipquality","ipquality/next","netdiag","mailcheck","trinet","tcproute","regionspeed","security","docker"]) {
    const {plugin,run}=await fixture(folder);
    const {shared}=checked(plugin,run);
    const privateOnly=["netdiag","mailcheck","trinet","tcproute","regionspeed","security","docker"].includes(folder);
    assert.equal(shared===null,privateOnly,folder);
    if (privateOnly) continue;
    assert.equal(sharePolicy(plugin).needs_review,/^(benchmark|ipquality)/.test(folder));
    assert.doesNotMatch(JSON.stringify(shared),/AS[0-9]|\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b|2001:|198\.51|ssh|Japan|Example Cloud/i);
  }
});

test("diagnostics drop all process rankings and preserve missing PSI and genuine zero rates",async()=>{
  const {plugin,run}=await fixture("load/next");
  const before=checked(plugin,run);
  assert.equal(before.partial,true);
  assert.match(JSON.stringify(before.shared),/缺少 PSI 接口/);
  assert.match(JSON.stringify(before.shared),/0 \/ 0 MiB\/s/);
  for (const row of run.report.results) if (row.rank>0) Object.assign(row,{pid:7000+row.rank,name:"secret",value:765432});
  const after=checked(plugin,run);
  assert.deepEqual(after.shared,before.shared);
  assert.doesNotMatch(JSON.stringify(after.shared),/765432|700[1-9]/);
  const metrics=run.report.results.filter(r=>!r.rank);
  run.report.results=metrics;
  run.params.processes="summary";
  for (const r of metrics) if (["visible","truncated"].includes(r.kind)) r.value=null;
  assert.deepEqual(checked(plugin,run).shared,before.shared);
  metrics[0].pid=34567;
  assert.equal(summarize(plugin,run).shared,null);
});

test("hardware reports only requested measurements and retain quota and partial-run context",async()=>{
  const {plugin,run}=await fixture("benchmark/deep",{cpu_threads:2,memory_mode:"deep",disk_mode:"both"});
  run.report.results=benchmarkRows(run.params);
  const summary=checked(plugin,run);
  const text=JSON.stringify(summary.shared);
  assert.match(text,/配额受限/);
  assert.match(text,/内存延迟/);
  assert.match(text,/IOPS/);
  assert.doesNotMatch(text,/Mbps/);
  assert.equal(summary.partial,false);
  run.report.results=benchmarkRows(run.params,{refused:true});
  assert.equal(checked(plugin,run).partial,true);
  Object.assign(run.params,{items:["network"],cpu_threads:1,memory_mode:"copy",disk_mode:"sequential"});
  run.report.results=benchmarkRows(run.params);
  for (const r of run.report.results) r.note="secret";
  const network=checked(plugin,run);
  assert.match(JSON.stringify(network.shared),/Mbps/);
  assert.doesNotMatch(JSON.stringify(network.shared),/内存|CPU|配额|MiB/);
});

test("IP evidence keeps source and family separate without IPs or attribution strings",async()=>{
  const {plugin,run}=await fixture("ipquality/next");
  for (const r of run.report.results) {
    if (r.label) r.label="secret";
    if (r.detail) r.detail="secret";
    if (r.kind==="scoreip_v4") r.value=0;
  }
  const summary=checked(plugin,run), text=JSON.stringify(summary.shared);
  assert.match(text,/ScoreIP 0/);
  assert.match(text,/IP99 72/);
  assert.match(text,/ipto 代理/);
  assert.match(text,/未取得出口/);
  assert.equal(summary.partial,true);
  assert.doesNotMatch(text,/平均/);
});

test("media summaries distinguish public pages from entitlement and suppress site, region and raw text in exports",async()=>{
  const {plugin,run}=await fixture("media/next");
  const summary=checked(plugin,run);
  assert.match(JSON.stringify(summary.items),/Netflix 非自制片可见/);
  assert.doesNotMatch(JSON.stringify(summary.shared),/JP|日本|Netflix|ChatGPT|解锁/);
  assert.match(JSON.stringify(summary.shared),/不验证实际播放/);
  assert.equal(summary.partial,true);
  plugin.version=run.version=run.report.version="0.2.0";
  assert.deepEqual(checked(plugin,run),summary);
  Object.assign(run.report,{version:"0.1.0"});
  plugin.version=run.version="0.1.0";
  for (const r of run.report.results) {delete r.access;delete r.dns_evidence;r.reason="secret";}
  const legacy=checked(plugin,run);
  assert.match(JSON.stringify(legacy.shared),/0 可达/);
  assert.doesNotMatch(JSON.stringify(legacy.shared),/secret/);
});

test("routes retain private line evidence, network diagnostics and unreviewed system probes stay private",async()=>{
  const {plugin,run}=await fixture("backtrace");
  const summary=checked(plugin,run);
  assert.match(JSON.stringify(summary.items),/移动 CMI/);
  assert.doesNotMatch(JSON.stringify(summary.shared),/CN2|4837|9929|北京|上海|AS[0-9]/);
  const net=await fixture("netdiag",allParams);
  net.run.report.results=netdiagRows(allParams);
  const diagnostic=checked(net.plugin,net.run);
  assert.match(JSON.stringify(diagnostic.items),/AS24940/);
  assert.match(JSON.stringify(diagnostic.items),/仅单点应答/);
  assert.equal(diagnostic.shared,null);
  for (const name of ["security","docker"]) {
    const f=await fixture(name);
    for (const r of f.run.report.results) {
      if (r.id) r.id="secret";
      if (r.detail) r.detail="secret";
    }
    assert.equal(checked(f.plugin,f.run).shared,null);
  }
});

test("modified fields, malformed results, failed runs and mismatched versions never get export sections",async()=>{
  const f=await fixture("trace");
  for (const edit of [
    ({plugin})=>plugin.report.fields.address.type="enum",
    ({plugin})=>plugin.report.fields.extra={type:"number"},
    ({run})=>run.report.results[0].address=98,
    ({run})=>run.report.results[0].extra="secret",
    ({run})=>run.report.results[0].rtt_ms="secret",
    ({run})=>run.status="failed",({run})=>run.report.version="0.3.0",({run})=>run.descriptor_sha256="a".repeat(64),
    ({run})=>run.plugin="featherprobe-load",({run})=>run.report.schema_version=2,
    ({plugin,run})=>plugin.version=run.version=run.report.version="0.9.0",
    ({plugin,run})=>plugin.id=run.plugin=run.report.plugin="featherprobe-custom",
    ({run})=>run.report.results.length=0,
  ]) {
    const copy=structuredClone(f);
    edit(copy);
    const summary=summarize(copy.plugin,copy.run);
    assert.equal(summary.shared,null,String(edit));
    assert.equal(summary.partial,true);
    assert.doesNotMatch(JSON.stringify(summary),/secret/);
  }
});

test("legacy load, hardware, security and ICMP releases use their own field contracts",async()=>{
  for (const folder of ["load","benchmark","security","backtrace"]) {
    const doc=await json("../public/plugins/"+folder+"/0.1.0/plugin.json");
    const p={...doc.manifest,standard_version:"1.1",descriptor_sha256:digest,report:doc.report,views:doc.views};
    const {run}=await fixture(folder);
    run.params=Object.fromEntries(Object.entries(p.parameters).map(([k,v])=>[k,v.default]));
    run.version=run.report.version="0.1.0";
    if (folder==="load")
      run.report.results=[1,5,15].map(window_min=>({window_min,status:"ok",load:0}));
    if (folder==="benchmark")
      run.report.results=[...run.report.results.slice(0,9),{kind:"network",note:"secret",status:"unavailable",rank:0,value:null}];
    if (folder==="security") {
      const row=run.report.results.find(r=>r.kind==="updates");
      row.label="unknown";
      row.value=123456;
    }
    const summary=checked(p,run);
    if (folder==="security") {
      assert.equal(summary.shared,null);
      assert.doesNotMatch(JSON.stringify(summary.items),/123456/);
    } else assert(summary.shared);
    if (folder==="benchmark") assert.doesNotMatch(JSON.stringify(summary.items),/网络|Mbps/);
  }
});

test("no manifest captions or addresses can be restored from an export",async()=>{
  const {plugin,run}=await fixture("trace");
  const original=checked(plugin,run).shared;
  plugin.name="secret-node";
  for (const field of Object.values(plugin.report.fields)) field.label="secret-host";
  for (const row of run.report.results) {
    row.address="192.0.2.29";
    row.destination="198.51.100.222";
  }
  const summary=checked(plugin,run);
  assert.deepEqual(summary.shared,original);
  summary.items[0][1]="secret";
  assert.deepEqual(summary.shared,original);
  run.report.results.pop();
  const shortened=checked(plugin,run);
  assert.equal(shortened.partial,true);
  assert.match(JSON.stringify(shortened.items),/未确认到达/);
});
