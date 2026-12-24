import {test} from "node:test";
import assert from "node:assert/strict";
import {manifest,draft,sample,allParams,mailRows} from "./mailcheck-fixture.mjs";
import {installDraft,signedDraft} from "./signed-plugin-fixture.mjs";
import {checkManualWorker} from "./route-worker-fixture.mjs";
import {verifiedRelease,officialPlugin} from "../src/plugin-release.js";
import {normalize,validReport} from "../src/plugins.js";
import {permissionProfile} from "../src/plugin-contract.js";
import {shareSnapshot} from "../src/report-shares.js";

const {id:plugin}=manifest;
const reportFor=p=>({...sample,results:mailRows(p)});
const invalidParams=[{checks:[]},{checks:["smtp","smtp"]},{checks:["mx"]},{ip:"auto"},
  {url:"https://example.org"},{smtp:"localhost"},{port:25},{recipient:"user@example.org"},{password:"test"},{domain:"example.org"},{ip:"127.0.0.1"}];

test("only the reviewed manual diagnostics release can request SMTP",async()=>{
  assert(officialPlugin(plugin));
  assert.equal((await verifiedRelease(signedDraft(draft))).id,plugin);
  assert.equal(permissionProfile(manifest).tier,"normal");
  assert(!permissionProfile(manifest).high_cost);
  for (const edit of [
    d=>d.manifest.id="featherprobe-other",d=>d.manifest.version="0.2.0",d=>d.manifest.category="system",
    d=>d.metadata.min_agent_version="0.12.0",d=>d.metadata.author="@other",
    d=>d.manifest.permissions.pop(),d=>d.manifest.permissions.push("network.tcp_route"),
    d=>d.manifest.parameters.checks.default=["smtp","reputation"],d=>d.manifest.parameters.ip.choices.push("auto"),
    d=>d.manifest.parameters.host=d.manifest.parameters.ip,d=>d.manifest.cache_ttl_sec=0,
    d=>d.manifest.limits.timeout_sec++,d=>d.manifest.limits.min_interval_sec=1,d=>d.cost={},
    d=>d.report.max_rows++,d=>d.report.row_key.reverse(),d=>d.report.fields.reason.choices.push("other"),
    d=>d.report.fields.host={type:"string",max_length:128,label:"域名"},d=>d.report.fields.code.maximum++,
  ]) {
    const changed=structuredClone(draft);
    edit(changed);
    await assert.rejects(verifiedRelease(signedDraft(changed)),undefined,String(edit));
  }
});

test("all 45 ordered selections, only fixed SMTP checks by default and private manual runs only",t=>{
  const {store}=installDraft(t,manifest);
  assert.deepEqual(normalize({},manifest),{checks:["smtp"],ip:"4"});
  for (const p of invalidParams) assert.equal(normalize(p,manifest),null);
  assert.equal(store.scheduled({},manifest,allParams,Date.now()),"policy_denied");
  assert.equal(shareSnapshot(manifest,sample,true),null);
  assert(validReport(sample,normalize({},manifest),manifest));
  let n=0;
  function verify(checks) {
    if (checks.length) for (const ip of ["both","4","6"]) {
      const p={checks,ip};
      assert.deepEqual(normalize(p,manifest),p);
      const report=reportFor(p);
      assert(validReport(report,p,manifest));
      assert(!validReport({...report,results:report.results.slice(1)},p,manifest));
      n++;
    }
    for (const k of allParams.checks) if (!checks.includes(k)) verify([...checks,k]);
  }
  verify([]);
  assert.equal(n,45);
});

test("passive SMTP requires evidence at each stage, fixed sources and a consistent duration",t=>{
  installDraft(t,manifest);
  const p={checks:["smtp"],ip:"both"};
  const report=reportFor(p);
  const valid=rows=>validReport({...report,results:rows},p,manifest);
  assert(valid(report.results));
  for (const edit of [
    r=>r.reverse(),r=>r.pop(),r=>r[1].ip="6",r=>r[1].source="office",r=>r[1].tls=null,
    r=>r[1].tls="failed",r=>r[0].code=220,r=>r[1].tcp_ms=null,r=>r[1].code=250,
    r=>r[1].tcp_ms=1500,r=>r[2].tls="verified",r=>r[3].code=550,r=>r[3].reason="smtp_rejected",
    r=>r[4].reason="no_greeting",r=>r[4].code=220,r=>r[2].banner="mail.example",
    r=>r[2].address="192.0.2.1",r=>r[3].ptr="confirmed",r=>r[2].blocklist="hit",r=>r[1].abuse="clear",
    r=>r[5].status="notice",r=>r[5].reason="refused",r=>r[5].tcp_ms=-1,
  ]) {
    const rows=structuredClone(report.results);
    edit(rows);
    assert(!valid(rows),String(edit));
  }
  const rows=report.results;
  Object.assign(rows[0],{reason:"refused"});
  Object.assign(rows[1],{status:"notice",reason:"smtp_rejected",code:554});
  Object.assign(rows[2],{status:"partial",reason:"no_greeting",code:null,tcp_ms:0});
  assert(valid(rows));
  assert(!validReport({...report,duration_ms:60001},p,manifest));
});

test("DNS and reputation are optional and never reinterpret incomplete or contradictory evidence",t=>{
  installDraft(t,manifest);
  const p={checks:["dns","reputation"],ip:"both"};
  const report=reportFor(p);
  const accepts=(...changes)=>{
    const results=structuredClone(report.results);
    for (const [i,edit] of changes) Object.assign(results[i],edit);
    return validReport({...report,results},p,manifest);
  };
  for (const bad of [
    [0,{ptr:null}],[0,{source:"ipto"}],[0,{blocklist:"hit"}],[0,{code:220}],[0,{tls:"verified"}],
    [1,{status:"ok"}],[1,{reason:"dns_error"}],[1,{ptr:"mismatch"}],[1,{source:"ipify"}],
    [2,{abuse:"hit"}],[2,{ptr:"missing"}],[2,{tcp_ms:1}],[2,{abuse:null}],[2,{blocklist:"unknown"}],
    [3,{abuse:"clear"}],[3,{status:"notice"}],[3,{source:"google"}],[3,{status:"ok",reason:"none",abuse:"clear",blocklist:"clear"}],
  ]) assert(!accepts(bad),JSON.stringify(bad));
  assert(accepts([0,{ptr:"unverified",status:"partial",reason:"multiple_ptr"}],
    [1,{ptr:"mismatch",reason:"forward_mismatch"}],
    [2,{status:"notice",reason:"flagged",blocklist:"hit"}],
    [3,{status:"notice",reason:"flagged",abuse:"hit"}]));
  const failure={source:"ipify",reason:"timeout",status:"unavailable",ptr:null,abuse:null,blocklist:null};
  assert(accepts([0,failure],[2,failure]));
  assert(!accepts([0,failure],[3,failure]));
  assert(!accepts([0,failure],[2,{...failure,reason:"dns_failed"}]));
  assert(accepts([0,{...failure,source:"google",reason:"dns_error"}],
    [2,{...failure,source:"ipto",reason:"address_mismatch"}]));
});

test("local Worker rejects old agents, scheduling, sharing and unsolicited external results",t=>
  checkManualWorker(t,draft,allParams,reportFor(allParams),invalidParams));
