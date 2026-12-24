// Offline only. No real service, production artifact or signing key is used.
import {test} from "node:test";
import assert from "node:assert/strict";
import media from "../../plugins/media/manifest.json" with {type:"json"};
import previous from "../../plugins/media/previous/manifest.json" with {type:"json"};
import prior from "../../plugins/media/previous/0.2.0/manifest.json" with {type:"json"};
import oldReport from "../../docs/plugin-v1/media.report.example.json" with {type:"json"};
import example from "../../plugins/media/next/report.example.json" with {type:"json"};
import {localPluginWorker} from "./route-worker-fixture.mjs";
import {normalize,validReport} from "../src/plugins.js";
import {evaluateReport} from "../src/plugin-alert-rules.js";
import {validMediaEvidence} from "../src/media-report.js";
import {shareSnapshot} from "../src/report-shares.js";

const manifest = media;
const plugin=media.id;
const row=(service,ip=4)=>example.results.find(r=>r.service===service && r.ip_version===ip);

test("all three signed Media releases accept only their own version and report schema",()=>{
  assert.deepEqual([previous.version,prior.version,manifest.version],["0.1.0","0.2.0","0.2.1"]);
  const oldEvidence = {...example,version:prior.version};
  assert(validReport(oldEvidence,normalize({}),prior));
  assert(!validReport(oldEvidence,normalize({}),manifest));
  assert(!validReport(example,normalize({}),prior));
  assert.deepEqual(shareSnapshot(prior,oldEvidence,false).results,example.results);
  assert.deepEqual(evaluateReport(prior,oldEvidence,null),evaluateReport(manifest,example,null));
  const future = {...manifest,version:"0.2.2"};
  assert(!validReport({...example,version:future.version},normalize({}),future));
  assert.equal(shareSnapshot(future,{...example,version:future.version},false),null);
  const params=normalize({services:["netflix"]});
  assert(validReport(oldReport,params,previous));
  assert(!validReport(oldReport,params,manifest));
  assert(validReport(example,normalize({}),manifest));
  assert(!validReport(example,normalize({}),previous));
  const mixed=structuredClone(oldReport);
  mixed.results[0].access="catalog_visible";
  assert(!validReport(mixed,params,previous));
  assert.deepEqual(shareSnapshot(previous,mixed,false).results,oldReport.results);
  for (const k of ["url","cookie","token","dns_server","proxy","username","password","title_id"])
    assert.equal(normalize({[k]:"test"},manifest),null);
});

test("anonymous evidence is scoped to each service and family",()=>{
  const params=normalize({},manifest);
  assert.deepEqual(example.results.map(r=>[r.service,r.ip_version]),
    params.services.flatMap(s=>[[s,4],[s,6]]));
  for (const r of example.results) assert(validMediaEvidence(r),JSON.stringify(r));
  const page=row("netflix");
  for (const [service,reason,access,region_source] of [
    ["netflix","originals_only","originals_only","request_country"],
    ["disneyplus","region_supported","region_supported","supported_location"],
    ["prime_video","region_supported","region_supported","current_territory"],
    ["prime_video","market_detected","market_visible","current_territory"],
    ["hbo_max","public_page","unknown","page_locale"],
    ["youtube_premium","premium_page","unknown","page_gl"],
  ]) assert(validMediaEvidence({...page,service,reason,access,region_source}),service);
  const limited=row("disneyplus",6);
  for(const service of ["disneyplus","youtube_premium","prime_video"])
    assert(validMediaEvidence({...limited,service,reason:"region_flag",http_status:200}));
  assert(validMediaEvidence({...row("netflix",6),dns_evidence:"non_public"}));
  assert(validMediaEvidence({...row("gemini",6),reason:"unrecognized_page",http_status:204}));
});

test("reject contradictory permissions, fabricated locations, suspect DNS and truncated claims",()=>{
  for (const [index,change] of [
    [0,{access:"fully_unlocked"}],[0,{region_hint:"ZZ"}],[0,{region_hint:"EN"}],[0,{region_hint:"EU"}],[0,{region_source:"app_market"}],
    [0,{region_source:null}],[0,{truncated:true}],[0,{service:"claude"}],[0,{http_status:403}],
    [0,{dns_evidence:"native"}],[0,{dns_evidence:"non_public"}],[1,{dns_evidence:"non_public",http_status:200}],
    [1,{reason:"challenge"}],[1,{access:"entry_verified"}],[1,{region_hint:"US",region_source:"request_country"}],
    [2,{reason:"region_supported",access:"region_supported"}],[3,{service:"netflix"}],
    [4,{reason:"premium_page"}],[5,{access:"subscribed"}],[6,{access:"region_blocked"}],
    [8,{region_hint:"HK",region_source:"page_locale"}],[9,{region_hint:null,region_source:null}],
    [10,{region_source:"url_locale"}],[11,{access:"market_visible"}],[12,{region_source:"page_gl"}],
    [13,{http_status:200}],[14,{access:"entry_verified"}],[15,{reason:"access_denied"}],
    [16,{reason:"public_page"}],[17,{service:"spotify"}],[18,{access:"can_chat"}],
    [19,{reason:"access_denied"}],
  ]) assert(!validMediaEvidence({...example.results[index],...change}),JSON.stringify([index,change]));
});

test("public snapshots include reviewed facts only, alerts report page state without claiming playback",()=>{
  const report=structuredClone(example);
  report.results[0].raw="raw private page";
  report.results[1].reason="untrusted_text";
  const snapshot=shareSnapshot(manifest,report,false);
  assert.equal(snapshot.results[0].access,"catalog_visible");
  assert.equal(snapshot.results[10].dns_evidence,"different");
  assert.equal(snapshot.results[1].reason,null);
  assert.doesNotMatch(JSON.stringify(snapshot),/raw private|untrusted_text/);
  const first=evaluateReport(manifest,example,null);
  assert(first.abnormal);
  const onlyPage={results:[row("chatgpt")]};
  const ok=evaluateReport(manifest,onlyPage,null);
  assert.match(ok.summary,/公开页面/);
  assert.doesNotMatch(ok.summary,/解锁|可播放|可对话|JP/);
  const changed=evaluateReport(manifest,{results:[{...row("chatgpt"),dns_evidence:"different"}]},null,ok.state);
  assert(!changed.changed);
});

test("local Worker upgrades v1, dispatches only selected services, caches, shares and rejects forged reports", async t=>{
  const {connect,api,until,installed,list}=await localPluginWorker(t,{manifest});
  assert.equal(list.plugins.find(p=>p.id===plugin).version,example.version);
  const node=await connect("0.13.0",[{...installed,version:oldReport.version}]);
  const manage=node.path+"/plugins/"+plugin+"/manage";
  const job=await api(manage,{action:"update"},202);
  await until(()=>node.frames.length);
  const command=node.frames.shift();
  assert.equal(command.action,"update");
  assert.equal(command.version,example.version);
  node.send({...command,type:"plugin_managed",ok:true,plugins:[installed]});
  await until(async()=> (await api(manage+"/"+job.request_id)).status==="succeeded");
  for (const params of [{url:"https://example.org"},{services:["other"]},{cookie:"private"}])
    await api(node.runs,{plugin,params},400);
  const {run_id}=await api(node.runs,{plugin},202);
  await until(()=>node.frames.length);
  assert.deepEqual(node.frames[0].params,normalize({},manifest));
  node.send({type:"plugin_result",run_id,report:example});
  await until(async()=> (await api(node.runs+"/"+run_id)).status==="succeeded");
  const cached=await api(node.runs,{plugin});
  assert.equal(cached.cached,true);
  assert.equal(cached.report.results.length,20);
  assert.equal(node.frames.length,1);
  const {share}=await api(node.path+"/plugin-shares?plugin="+plugin,{run_id,hours:1,include_text:false},201);
  const snapshot=await api("public/plugin-report",{token:share.token});
  assert.deepEqual(snapshot.results,example.results);
  for (const patch of [r=>r[0].access="can_chat",r=>r[0].ip_version=6,
    r=>r[0].raw="private",r=>delete r[0].dns_evidence,r=>r.pop()]) {
    const peer=await connect("0.13.0");
    const invalid=await api(peer.runs,{plugin,params:{services:["netflix"]}},202);
    await until(()=>peer.frames.length);
    const report=structuredClone(example);
    report.results=report.results.slice(0,2);
    patch(report.results);
    peer.send({type:"plugin_result",run_id:invalid.run_id,report});
    await until(async()=> (await api(peer.runs+"/"+invalid.run_id)).code==="invalid_report");
  }
});
