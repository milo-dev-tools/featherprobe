import {test} from "node:test";
import assert from "node:assert/strict";
import {installDraft,testManifest} from "./signed-plugin-fixture.mjs";
import {localPluginWorker} from "./route-worker-fixture.mjs";
import {PluginStore,normalize,validReport} from "../src/plugins.js";
import {permissionProfile} from "../src/plugin-contract.js";
import {ipSignals} from "../src/ipquality-report.js";
import {sharePolicy,shareSnapshot} from "../src/report-shares.js";
import {evaluateReport,ruleOptions,validRule} from "../src/plugin-alert-rules.js";
import {draft,manifest,sample,ipRows} from "./ipquality-fixture.mjs";
import legacy from "../../plugins/ipquality/previous/report.example.json" with {type:"json"};

const plugin = manifest.id;
const reportFor = name => ({...sample,results:ipRows(name)});
const checked = report => validReport(report,{},manifest);

test("signed upgrade keeps legacy history, the fixed permission and the original Agent limits",async t=>{
  const {hub,old} = installDraft(t,manifest);
  assert.equal(old.version,"0.1.0");
  assert.deepEqual(manifest.permissions,["network.https"]);
  assert.deepEqual(manifest.limits,old.limits);
  assert.equal(manifest.cache_ttl_sec,300);
  assert.equal(permissionProfile(manifest).tier,"normal");
  assert.deepEqual(normalize({},manifest),{});
  for (const params of [{ip:"192.0.2.3"},{port:443},{target:"example.com"},{url:"https://example.com"},{token:"test"}])
    assert.equal(normalize(params,manifest),null);
  const restored = new PluginStore(hub,hub.startingEntries);
  await restored.ready();
  const previous = restored.resolve(old.id,old);
  assert.equal(previous.version,old.version);
  assert(validReport(legacy,{},previous));
  assert(validReport(sample,{},restored.registry.get(plugin)));
  assert(!checked({...legacy,version:manifest.version}));
  for (const change of [
    d=>d.manifest.permissions.push("system.read"), d=>d.manifest.limits.timeout_sec++,
    d=>d.manifest.parameters.port={type:"integer",minimum:1,maximum:443,default:443},
    d=>d.report.fields.proxy.choices.push("likely"), d=>d.report.fields.kind.choices.reverse(),
    d=>d.report.fields.label.type="enum", d=>d.report.min_rows--, d=>d.report.fields.value.maximum++,
  ]) {
    const modified=structuredClone(draft);
    change(modified);
    await assert.rejects(testManifest(modified),String(change));
  }
});

test("dual-stack, missing egress, classification-only responses and outages all remain valid",t=>{
  installDraft(t,manifest);
  for (const name of ["jp","hk","de","offline"]) assert(checked(reportFor(name)),name);
  const zero=reportFor("hk");
  assert.equal(zero.results[1].value,0);
  assert.equal(zero.results[2].value,null);
  assert.equal(zero.results[2].reason,"stale");
  assert(ipRows("offline").every(r=>ipSignals.every(k=>r[k]==="unknown")));
  for (const [score,status] of [[0,"ok"],[39.99,"ok"],[40,"notice"],[69,"notice"],[70,"risk"],[100,"risk"]]) {
    Object.assign(zero.results[1],{value:score,status});
    assert(checked(zero));
  }
});

test("IPinfo is optional attribution, never risk evidence or a substitute for another address family",t=>{
  installDraft(t,manifest);
  const report=reportFor("de");
  const info=report.results.slice(10);
  assert.deepEqual(info.map(r=>r.kind),["ipinfo_v4","ipinfo_v6"]);
  assert.deepEqual(info.map(r=>r.detail),["JP · AS64500 · Example Cloud","DE · AS64502 · Example Mobile"]);
  for (const row of info) {
    assert(ipSignals.every(k=>row[k]==="unknown"));
    assert.equal(row.value,null);
    for (const detail of ["FR","AS64500","AS64500 · Société Réseaux","CN · AS64501 · 示例网络"]) {
      row.detail=detail;
      assert(checked(report),detail);
    }
  }
  for (const patch of [
    {detail:null},{detail:" "},{detail:"JP · 192.0.2.8"},{detail:"https://example.org"},{value:10},
    {label:"203.0.113.7"},{network_type:"hosting"},{status:"ok"},{status:"risk"},{reason:"stale"},
    ...ipSignals.flatMap(k=>[{[k]:"clear"},{[k]:"hit"}]),
    {status:"unavailable",reason:"rate_limited"},{status:"unavailable",reason:"no_egress",detail:null},
  ]) {
    const invalid=reportFor("de");
    Object.assign(invalid.results[10],patch);
    assert(!checked(invalid),JSON.stringify(patch));
  }
  const missing=reportFor("jp");
  missing.results[11]=reportFor("de").results[11];
  assert(!checked(missing));
  const failed=reportFor("de");
  Object.assign(failed.results[11],{status:"unavailable",detail:null,reason:"address_mismatch"});
  assert(checked(failed));
  assert.equal(failed.results[7].vpn,"hit");
});

test("reject synthetic clearance, invented scores, mixed families and inconsistent source evidence",t=>{
  installDraft(t,manifest);
  for (const change of [
    r=>r.reverse(),r=>r.pop(),r=>r[1].rank=1,r=>r[2].kind=r[1].kind,
    r=>r[0].label="2001:db8::1",r=>r[0].label="203.0.113.7:443",r=>r[0].vpn="clear",
    r=>r[1].proxy="clear",r=>r[2].vpn="clear",r=>r[2].tor="hit",r=>r[3].blocklist="clear",
    r=>r[4].value=50,r=>r[4].status="ok",r=>r[4].label="203.0.113.7",
    r=>r[6].value=0,r=>r[7].proxy="clear",r=>r[7].reason="timeout",r=>r[7].detail="test",
    r=>r[8]={...r[3],kind:"ffraud_v6"},r=>r[4].detail="name\u202e",r=>r[2].reason="stale",
    r=>r[3].vpn="likely",r=>r[2].status="notice",r=>r[1].raw="response",
  ]) {
    const report=reportFor("jp");
    change(report.results);
    assert(!checked(report),String(change));
  }
  const dual=reportFor("de");
  Object.assign(dual.results[9],{vpn:"clear",status:"ok"});
  assert(!checked(dual));
  assert(!checked({...sample,duration_ms:60001}));
});

test("privacy review keeps scores and explicit evidence while hiding addresses and provider text",t=>{
  installDraft(t,manifest);
  const policy = sharePolicy(manifest);
  assert(policy.needs_review);
  assert.deepEqual(policy.text_fields.sort(),["detail","label"]);
  const fields=Object.keys(manifest.report.fields);
  const report=reportFor("de");
  assert.equal(shareSnapshot(manifest,report,false),null);
  assert.equal(shareSnapshot(manifest,report,false,fields.slice(1)),null);
  const snapshot=shareSnapshot(manifest,report,false,fields);
  assert.doesNotMatch(JSON.stringify(snapshot),/203\.0\.113|2001:db8|Example Cloud|AS6450/);
  assert.deepEqual(snapshot.results.slice(10).map(r=>r.detail),["已隐藏","已隐藏"]);
  assert.equal(shareSnapshot(manifest,report,true,fields).results[11].detail,"DE · AS64502 · Example Mobile");
  assert.equal(snapshot.results[4].blocklist,"hit");
  assert.equal(snapshot.results[8].vpn,"clear");
  assert.equal(snapshot.results[9].vpn,"unknown");
  assert.equal(shareSnapshot(manifest,report,true,fields).results[5].label,"2001:db8::7");
});

test("alerts keep unresolved findings, ignore extra empty families and bind thresholds to one score",t=>{
  installDraft(t,manifest);
  const report=reportFor("jp");
  const byStatus = (r,state)=>evaluateReport(manifest,r,null,state);
  const offline=reportFor("offline");
  assert.equal(byStatus(offline).state,null);
  const warning=byStatus(report);
  assert(warning.abnormal);
  assert.equal(warning.state.marks.length,8 * (ipSignals.length+1));
  const limited=reportFor("jp");
  limited.results[10]=ipRows("hk")[10];
  assert(checked(limited));
  assert(!byStatus(limited,warning.state).changed);
  assert(!byStatus(limited,warning.state).recovered);
  assert.doesNotMatch(JSON.stringify(warning),/203\.0\.113|Example Cloud|AS6450/);
  assert.equal(byStatus(offline,warning.state).state,warning.state);
  assert(!byStatus(reportFor("hk"),warning.state).recovered);
  const single=reportFor("jp");
  Object.assign(single.results[2],{value:5,proxy:"unknown",status:"ok"});
  const one=byStatus(single);
  assert(one.abnormal);
  Object.assign(single.results[4],{proxy:"clear",status:"ok"});
  assert(checked(single));
  assert(byStatus(single,one.state).recovered);
  const rule={field:"value",op:"gte",value:70,match:{key:"kind",value:"ip99_v4"}};
  assert.equal(ruleOptions(manifest).selectors[0].choices.length,6);
  assert(validRule(manifest,rule));
  assert(!validRule(manifest,{...rule,match:null}));
  assert(!validRule(manifest,{...rule,match:{key:"kind",value:"ipto_v6"}}));
  assert(!validRule(manifest,{...rule,match:{key:"kind",value:"ipinfo_v4"}}));
  const alert=evaluateReport(manifest,report,rule);
  assert(alert.abnormal);
  assert.match(alert.summary,/IP99.*IPv4/);
  assert(!evaluateReport(manifest,reportFor("hk"),rule,alert.state).recovered);
});

test("loopback Worker handles an installed 0.1.0 upgrade, no target input, cache, verified sharing and failed reports",async t=>{
  const {connect,api,until,installed,list}=await localPluginWorker(t,draft);
  const old=list.previous.find(p=>p.id===plugin && p.version==="0.1.0");
  assert(old);
  assert.equal(list.plugins.find(p=>p.id===plugin).version,"0.2.0");
  const node=await connect("0.12.0",[{...installed,version:old.version,descriptor_sha256:old.descriptor_sha256}]);
  const manage=node.path+"/plugins/"+plugin+"/manage";
  const job=await api(manage,{action:"update"},202);
  await until(()=>node.frames.length);
  const command=node.frames.shift();
  assert.equal(command.action,"update");
  assert.equal(command.version,"0.2.0");
  node.send({...command,type:"plugin_managed",ok:true,plugins:[installed]});
  await until(async()=> (await api(manage+"/"+job.request_id)).status==="succeeded");
  for (const params of [{ip:"203.0.113.7"},{port:25},{target:"example.com"}])
    await api(node.runs,{plugin,params},400);
  const {run_id}=await api(node.runs,{plugin},202);
  await until(()=>node.frames.length);
  assert.deepEqual(node.frames[0].params,{});
  node.send({type:"plugin_result",run_id,report:sample});
  await until(async()=> (await api(node.runs+"/"+run_id)).status==="succeeded");
  const cached=await api(node.runs,{plugin});
  assert.equal(cached.cached,true);
  assert.equal(cached.report.results[10].detail,"JP · AS64500 · Example Cloud");
  assert.equal(node.frames.length,1);
  assert.equal((await api(node.runs,{plugin,refresh:true},429)).error,"rate_limited");
  const shares=node.path+"/plugin-shares?plugin="+plugin;
  const request={run_id,hours:1,include_text:false};
  assert.equal((await api(shares,request,409)).error,"review_required");
  const {share}=await api(shares,{...request,reviewed_fields:Object.keys(draft.report.fields)},201);
  const snapshot=await api("public/plugin-report",{token:share.token});
  assert.doesNotMatch(JSON.stringify(snapshot),/203\.0\.113|Example Cloud|AS6450/);
  assert.equal(snapshot.results[2].proxy,"hit");
  assert.equal(snapshot.results[10].detail,"已隐藏");
  const peer=await connect("0.12.1");
  const invalid=await api(peer.runs,{plugin},202);
  await until(()=>peer.frames.length);
  const report=reportFor("jp");
  report.results[7].proxy="clear";
  peer.send({type:"plugin_result",run_id:invalid.run_id,report});
  await until(async()=> (await api(peer.runs+"/"+invalid.run_id)).code==="invalid_report");
});
