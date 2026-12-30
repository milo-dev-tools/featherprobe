// No network beyond loopback. Each signed fixture has a process-local issuer.
import {test} from "node:test";
import assert from "node:assert/strict";
import {manifest,draft,sample,regionRows,allParams} from "./regionspeed-fixture.mjs";
import {installDraft,signedDraft,testManifest} from "./signed-plugin-fixture.mjs";
import {localPluginWorker} from "./route-worker-fixture.mjs";
import {verifiedRelease,officialPlugin} from "../src/plugin-release.js";
import {normalize,validReport} from "../src/plugins.js";
import {permissionProfile} from "../src/plugin-contract.js";
import {benchmarkPlan} from "../src/benchmark-confirmations.js";
import {regionAllocation} from "../src/regionspeed.js";
import {shareSnapshot} from "../src/report-shares.js";

import poolDraft from "../../plugins/regionspeed/plugin.draft.json" with {type:"json"};
import poolReport from "../../plugins/regionspeed/report.community.example.json" with {type:"json"};
import plainReport from "../../plugins/regionspeed/report.example.json" with {type:"json"};
import poolBusy from "../../plugins/regionspeed/report.community.busy.example.json" with {type:"json"};
import poolParams from "../../plugins/regionspeed/params.community.example.json" with {type:"json"};

const {id:plugin,version}=manifest;
const mib=1048576;
const paramsFor=values=>normalize(values,manifest);
const reportFor=(p,options)=>{
  const rows=regionRows(p,options);
  return {...sample,results:rows,duration_ms:rows.reduce((s,r)=>s+r.elapsed_ms,10)};
};

test("only the reviewed dedicated profile can request regional traffic",async()=>{
  assert(officialPlugin(plugin));
  assert.equal((await verifiedRelease(signedDraft(draft))).id,plugin);
  assert(permissionProfile(manifest).high_cost);
  for (const edit of [
    d=>d.manifest.id="featherprobe-test", d=>d.manifest.category="benchmark",
    d=>d.manifest.version="0.2.0",d=>d.metadata.author="@someone",d=>d.metadata.min_agent_version="0.12.0",
    d=>d.manifest.permissions.push("network.https"),d=>d.manifest.limits.min_interval_sec=5,
    d=>d.manifest.parameters.network_mib.maximum=101,d=>d.manifest.parameters.targets.choices.push("extra"),
    d=>d.manifest.parameters.targets.default=["tokyo"],d=>d.manifest.cache_ttl_sec=60,
    d=>d.cost.network_bytes++,d=>d.cost.temporary_bytes=4096,d=>d.report.fields.ip.choices.push("other"),
    d=>d.report.fields.mbps.nullable=false,d=>d.report.max_rows=24,d=>d.report.row_key.reverse(),
    d=>d.report.fields.hostname={type:"string",max_length:256,label:"域名"},
  ]) {
    const doc=structuredClone(draft);
    edit(doc);
    await assert.rejects(verifiedRelease(signedDraft(doc)),undefined,String(edit));
  }
});

test("presets and budget are controlled by the selection alone",()=>{
  assert.deepEqual(paramsFor({}),{targets:["cloudflare"],ip:"auto",direction:"both",network_mib:10});
  for (const p of [{targets:[]},{targets:["tokyo","tokyo"]},{targets:["www.example.com"]},{ip:"both"},
    {url:"https://example.com"},{direction:"send"},{seconds:5},{network_mib:9},{network_mib:101},
    {network_mib:10.5},{network_mib:"10"},{...allParams,network_mib:13}]) assert.equal(paramsFor(p),null);
  const plan=benchmarkPlan({id:"jp",name:"JP"},manifest,allParams);
  assert.deepEqual(plan.budget,{cpu_threads:1,temporary_bytes:0,network_bytes:42*mib});
  assert.equal(plan.descriptor_sha256,manifest.descriptor_sha256);
  assert(!JSON.stringify(plan).includes("https://"));
});

test("all direction/size combinations stay within the authorized budget and per-request cap",t=>{
  const {store}=installDraft(t,manifest);
  assert(validReport(sample,paramsFor({}),manifest));
  assert.equal(store.scheduled({},manifest,allParams,Date.now()),"policy_denied");
  assert.equal(shareSnapshot(manifest,sample,true),null);
  for (let n=1;n<=7;n++) for (const direction of ["download","upload","both"]) for(let network_mib=10;network_mib<=100;network_mib++) {
    const targets=allParams.targets.slice(0,n).reverse();
    const p=paramsFor({targets,direction,network_mib,ip:["auto","4","6"][network_mib%3]});
    const rows=n*(direction==="both"?2:1);
    if (network_mib<rows) {assert.equal(p,null);continue;}
    const {samples,cumulative}=regionAllocation(p);
    assert(samples>=1 && samples<=13);
    for (let k=1;k<=samples;k++) assert(cumulative(k)-cumulative(k-1)<=8*mib);
    const report=reportFor(p);
    assert(validReport(report,p,manifest));
    const total=report.results.reduce((s,r)=>s+r.bytes,0);
    assert.equal(total,Math.floor(network_mib/rows)*mib*rows);
    assert(total<=network_mib*mib);
  }
});

test("strict row coverage, sample accounting, failure reasons and no address leakage",t=>{
  installDraft(t,manifest);
  const valid=reportFor(allParams,{mixed:true});
  assert(validReport(valid,allParams,manifest));
  for (const edit of [
    r=>r.pop(),r=>r.reverse(),r=>r[0].direction="upload",r=>r[0].status="partial",r=>r[0].samples++,
    r=>r[0].ip="6",r=>r[0].bytes++,r=>r[0].bytes--,r=>r[0].elapsed_ms=0,
    r=>r[0].mbps=null,r=>r[0].mbps=0,r=>r[1].url="https://invalid.example",
    r=>r[9].reason="none",r=>r[9].bytes=mib,r=>r[9].mbps=null,r=>r[9].reason="dns_failed",
    r=>r[12].mbps=0,r=>r[12].bytes=50,r=>r[12].ip="6",r=>r[12].reason="connection_failed",
    r=>r[0]={...r[12],target:"cloudflare"},r=>r[3].elapsed_ms=90000,
  ]) {
    const copy=structuredClone(valid);
    edit(copy.results);
    assert(!validReport(copy,allParams,manifest),String(edit));
  }
  assert(!validReport({...valid,duration_ms:90001},allParams,manifest));
  assert(!validReport({...valid,duration_ms:300},allParams,manifest));
  assert(!validReport(valid,{...allParams,ip:"6"},manifest));
  const failed=reportFor({...allParams,ip:"6"});
  for(const r of failed.results) Object.assign(r,{status:"failed",reason:"transfer_failed",mbps:null,bytes:23344,samples:0});
  assert(validReport(failed,allParams,manifest));
});

test("loopback Worker enforces capability, one-use authorization, cooldown, report and privacy",async t=>{
  const {api,connect,until,list}=await localPluginWorker(t,draft);
  assert(list.permission_profiles[plugin].high_cost);
  const p=allParams, prepare={plugin,confirmation:"prepare",params:p};
  const old=await connect("0.12.0");
  assert.equal((await api(old.runs,prepare,409)).error,"unsupported_version");
  const noProof=await connect("0.13.0");
  assert.equal((await api(noProof.runs,prepare,409)).error,"benchmark_unsupported");
  const node=()=>connect("0.13.0",undefined,["plugin_benchmark_v1"]);
  const {runs,path,frames,send}=await node();
  const auto=path+"/plugins/"+plugin+"/automation";
  const {can_schedule,revision,descriptor_sha256,config}=await api(auto);
  assert.equal(can_schedule,false);
  assert.equal((await api(auto,{version,revision,descriptor_sha256,config:{...config,schedule:true,params:p}},403)).error,"schedule_denied");
  assert.equal((await api(runs,{plugin,params:p},403)).error,"confirmation_required");
  await api(runs,{...prepare,network_bytes:100*mib},400);
  await api(runs,{...prepare,params:{...p,host:"test.invalid"}},400);
  const first=await api(runs,prepare);
  assert((await api(runs,{plugin,confirmation_id:first.confirmation_id,confirm:false})).cancelled);
  const confirm=({confirmation_id},params=p)=>({plugin,confirmation_id,confirm:true,params});
  await api(runs,confirm(first),409);
  for(const patch of [{network_mib:100},{ip:"4"},{direction:"upload"},{targets:["tokyo"]}]) {
    const review=await api(runs,prepare);
    assert.equal((await api(runs,confirm(review,{...p,...patch}),409)).error,"confirmation_invalid");
    await api(runs,confirm(review),409);
  }
  const review=await api(runs,prepare);
  assert.deepEqual(review.budget,{cpu_threads:1,temporary_bytes:0,network_bytes:p.network_mib*mib});
  assert.deepEqual(review.params,p);
  assert.equal(frames.length,0);
  const {run_id}=await api(runs,confirm(review),202);
  await until(()=>frames.length);
  assert.deepEqual(frames[0].benchmark,{confirmed:true,...review.budget,expires_at:review.expires_at});
  assert.equal(frames[0].timeout_sec,90);
  assert.deepEqual(frames[0].params,p);
  const report=reportFor(p,{mixed:true});
  send({type:"plugin_result",run_id,report});
  await until(async()=> (await api(runs+"/"+run_id)).status==="succeeded");
  const result=await api(runs+"/"+run_id);
  assert.equal(result.expires_at,null);
  assert.equal(result.fresh,false);
  assert.deepEqual(result.report,report);
  assert.equal((await api(runs,prepare,429)).error,"rate_limited");
  assert.equal((await api(path+"/plugin-shares?plugin="+plugin,{run_id,hours:1,include_text:false,
    reviewed_fields:Object.keys(draft.report.fields)},403)).error,"policy_denied");
  const peer=await node();
  const next=await api(peer.runs,confirm(await api(peer.runs,prepare)),202);
  await until(()=>peer.frames.length);
  report.results[0].bytes++;
  peer.send({type:"plugin_result",run_id:next.run_id,report});
  await until(async()=> (await api(peer.runs+"/"+next.run_id)).code==="invalid_report");
  assert.equal(frames.length,1);
});

test("pool draft pins the reviewed choices, download-only budget and control-plane failures", async t=>{
  const m=await testManifest(poolDraft);
  installDraft(t,m);
  assert.equal(normalize(poolParams,manifest),null);
  assert.deepEqual(normalize(poolParams,m),poolParams);
  for (const target of ["community_uk","community_us","community_fi"]) {
    const country={...poolParams,targets:[target]};
    const report=structuredClone(poolReport);
    report.results[0].target=target;
    assert.equal(normalize(country,manifest),null);
    assert.deepEqual(normalize(country,m),country);
    assert.equal(normalize({...country,direction:"upload"},m),null);
    assert.equal(normalize({...country,ip:"6"},m),null);
    assert(validReport(report,country,m));
    assert(!validReport(report,poolParams,m));
  }
  for(const patch of [{direction:"both"},{direction:"upload"},{ip:"6"},{targets:["tokyo","community_sg"]},
    {targets:["community_hk","community_fra"]},{targets:["community_other"]},{url:"https://example.org"}])
    assert.equal(normalize({...poolParams,...patch},m),null);
  for(const edit of [d=>d.metadata.min_agent_version="0.15.0",d=>d.manifest.version="0.1.0",
    d=>delete d.manifest.limits.community_min_interval_sec,d=>d.manifest.limits.community_min_interval_sec=1,
    d=>d.manifest.limits.min_interval_sec=0,
    d=>d.manifest.parameters.targets.choices.pop(),d=>d.report.fields.target.choices.pop(),
    d=>d.report.fields.reason.choices.reverse()]){
    const doc=structuredClone(poolDraft);
    edit(doc);
    await assert.rejects(testManifest(doc));
  }
  assert(validReport(poolReport,poolParams,m));
  assert(validReport(poolBusy,poolParams,m));
  assert.equal(shareSnapshot(m,poolReport,true),null);
  for(const [base,wrong] of [[poolReport,{ip:"6"}],[poolBusy,{ip:"4"}],[poolBusy,{reason:"ticket_rejected"}],
    [poolBusy,{bytes:1}],[poolBusy,{reason:"node_limited"}],[poolReport,{ticket:"redacted"}]]){
    const copy=structuredClone(base);
    Object.assign(copy.results[0],wrong);
    assert(!validReport(copy,poolParams,m));
  }
  const ordinary=structuredClone(poolBusy);
  ordinary.results[0].target="tokyo";
  assert(!validReport(ordinary,{...poolParams,targets:["tokyo"]},m));
});

test("community measurement requires new Agent capability and a one-time confirmation",async t=>{
  const {api,connect,until}=await localPluginWorker(t,poolDraft);
  const prep={plugin,confirmation:"prepare",params:poolParams};
  const caps=["plugin_benchmark_v1","plugin_regionspeed_pool_v1"];
  const old=await connect("0.15.0",undefined,caps);
  assert.equal((await api(old.runs,prep,409)).error,"unsupported_version");
  const missing=await connect("0.16.0",undefined,caps.slice(0,1));
  assert.equal((await api(missing.runs,prep,409)).error,"benchmark_unsupported");
  missing.send({type:"plugins_updated", capabilities:["plugins_v1","plugin_generic_v1",...caps]});
  assert.equal((await api(missing.runs,prep,409)).error,"benchmark_unsupported");
  const {runs,frames,send}=await connect("0.16.0",undefined,caps);
  await api(runs,{plugin,params:poolParams},403);
  await api(runs,{...prep,params:{...poolParams,ip:"6"}},400);
  const review=await api(runs,prep);
  assert.equal(review.budget.network_bytes,10*mib);
  const {run_id}=await api(runs,{plugin,params:poolParams,confirmation_id:review.confirmation_id,confirm:true},202);
  await until(()=>frames.length);
  assert.deepEqual(frames[0].params,poolParams);
  assert.equal(frames[0].benchmark.network_bytes,10*mib);
  assert.equal((await api(runs,prep,409)).error,"busy");
  send({type:"plugin_result",run_id,report:poolReport});
  await until(async()=> (await api(runs+"/"+run_id)).status==="succeeded");
  assert.deepEqual((await api(runs+"/"+run_id)).report,poolReport);
  const history=()=>api(runs+"?plugin="+plugin);
  assert.equal((await history()).ordinary_last_start,0);
  const runAgain=async (params,report)=>{
    const {confirmation_id}=await api(runs,{...prep,params});
    const count=frames.length;
    const next=await api(runs,{plugin,params,confirmation_id,confirm:true},202);
    await until(()=>frames.length>count);
    send({type:"plugin_result",run_id:next.run_id,report});
    await until(async()=> (await api(runs+"/"+next.run_id)).status==="succeeded");
    return next;
  };
  // Consumption is still one-shot, even with no time-based wait.
  await api(runs,{plugin,params:poolParams,confirmation_id:review.confirmation_id,confirm:true},409);
  await runAgain(poolParams,poolBusy);
  const ordinary=normalize({},await testManifest(poolDraft));
  const plain=await runAgain(ordinary,plainReport);
  assert.equal((await history()).ordinary_last_start,plain.created_at);
  assert.equal((await api(runs,{...prep,params:ordinary},429)).error,"rate_limited");
  await runAgain(poolParams,poolReport);
  assert.equal((await history()).ordinary_last_start,plain.created_at);
  assert.equal((await api(runs,{...prep,params:ordinary},429)).error,"rate_limited");
  assert.equal(frames.length,4);
});
