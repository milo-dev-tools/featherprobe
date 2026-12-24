import {test} from "node:test";
import assert from "node:assert/strict";
import {manifest,draft,sample,allParams,netdiagRows} from "./netdiag-fixture.mjs";
import {installDraft,signedDraft} from "./signed-plugin-fixture.mjs";
import {checkManualWorker} from "./route-worker-fixture.mjs";
import {verifiedRelease,officialPlugin} from "../src/plugin-release.js";
import {normalize,validReport} from "../src/plugins.js";
import {permissionProfile} from "../src/plugin-contract.js";
import {shareSnapshot} from "../src/report-shares.js";

const {id:plugin}=manifest;
const reportFor=p=>({...sample,results:netdiagRows(p)});
const invalidParams=[{checks:[]},{checks:["local","local"]},{checks:["udp"]},{ip:"auto"},
  {url:"https://example.org"},{stun:"localhost"},{port:3478},{ip:"127.0.0.1"}];

test("only the reviewed manual diagnostics release can request STUN",async()=>{
  assert(officialPlugin(plugin));
  assert.equal((await verifiedRelease(signedDraft(draft))).id,plugin);
  assert.equal(permissionProfile(manifest).tier,"normal");
  assert(!permissionProfile(manifest).high_cost);
  for (const edit of [
    d=>d.manifest.id="featherprobe-other",d=>d.manifest.version="0.2.0",d=>d.manifest.category="system",
    d=>d.metadata.min_agent_version="0.12.0",d=>d.metadata.author="@other",
    d=>d.manifest.permissions.pop(),d=>d.manifest.permissions.push("network.tcp_route"),
    d=>d.manifest.parameters.checks.default=["local","nat"],d=>d.manifest.parameters.ip.choices.push("auto"),
    d=>d.manifest.parameters.stun=d.manifest.parameters.ip,d=>d.manifest.cache_ttl_sec=0,
    d=>d.manifest.limits.timeout_sec++,d=>d.manifest.limits.min_interval_sec=1,d=>d.cost={},
    d=>d.report.max_rows++,d=>d.report.row_key.reverse(),d=>d.report.fields.reason.choices.push("other"),
    d=>d.report.fields.host={type:"string",max_length:128,label:"域名"},d=>d.report.fields.value.max_length++,
  ]) {
    const changed=structuredClone(draft);
    edit(changed);
    await assert.rejects(verifiedRelease(signedDraft(changed)),undefined,String(edit));
  }
});

test("all 45 ordered selections, local only by default and private manual runs only",t=>{
  const {store}=installDraft(t,manifest);
  assert.deepEqual(normalize({},manifest),{checks:["local"],ip:"both"});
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

test("rejects address leaks, conflicting origin evidence, incorrect rankings and invented mappings",t=>{
  installDraft(t,manifest);
  const valid=reportFor(allParams);
  assert(!validReport({...valid,duration_ms:60001},allParams,manifest));
  for (const edit of [
    r=>r.pop(),r=>r.reverse(),r=>r[0].value="203.0.113.4",r=>r[0].value="foo bar",
    r=>r[1].value="bbr bbr",r=>r[1].value="cubic  reno",r=>r[2].value="fq\n",
    r=>r[0].source="ripe",r=>r[0].samples=1,r=>r[0].reason="missing",r=>r[1].mapping="stable",
    r=>r[3].source="ipify",r=>r[3].samples=63,r=>r[3].status="partial",r=>r[4].rank=0,
    r=>r[4].asn=r[3].asn,r=>r[5].asn=r[4].asn,r=>r[5].samples=34,r=>r[6].samples=20,
    r=>r[6].samples=0,r=>r[7].status="ok",r=>r[7].reason="multiple_origins",r=>r[7].asn=null,
    r=>r[8].samples=1,r=>r[8].mapping="unknown",r=>r[8].ip="6",r=>r[8].translation="unknown",
    r=>r[8].value="host",r=>r[9].mapping="changed",r=>r[9].source="stun",r=>r[9].port=3478,
    r=>Object.assign(r[8],{mapping:"changed",translation:"unchanged"}),
    ...[23456,64496,64512,65535,65536,65552,131071,4200000000,4294967294].map(n=>r=>r[3].asn=n),
  ]) {
    const report=structuredClone(valid);
    edit(report.results);
    assert(!validReport(report,allParams,manifest),String(edit));
  }
});

test("separate failures by source and keep uncomparable replies inconclusive",t=>{
  installDraft(t,manifest);
  const report=reportFor(allParams);
  const rows=report.results;
  const failed={status:"unavailable",value:null,asn:null,samples:0};
  for (const row of rows.slice(0,3)) Object.assign(row,failed,{reason:"denied"});
  rows.splice(4,3);
  Object.assign(rows[3],failed,{reason:"multiple_origins"});
  Object.assign(rows[4],failed,{source:"ipify",reason:"rate_limited"});
  Object.assign(rows[5],{status:"partial",reason:"source_changed",translation:"unknown",mapping:"unknown"});
  Object.assign(rows[6],failed,{source:"stun",reason:"no_reply",translation:"unknown"});
  assert(validReport(report,allParams,manifest));
  for (const [i,reason] of [[0,"no_reply"],[3,"missing"],[4,"no_route"],[5,"none"],[6,"tls_error"]]) {
    const changed=structuredClone(report);
    changed.results[i].reason=reason;
    assert(!validReport(changed,allParams,manifest));
  }
  Object.assign(rows[5],{status:"ok",reason:"none",translation:"translated",mapping:"changed"});
  assert(validReport(report,allParams,manifest));
});

test("local Worker rejects old agents, scheduling, sharing and unsolicited external results",t=>
  checkManualWorker(t,draft,allParams,reportFor(allParams),invalidParams));
