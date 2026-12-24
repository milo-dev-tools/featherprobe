import test from "node:test";
import assert from "node:assert/strict";
import {officialPlugin,verifiedRelease} from "../src/plugin-release.js";
import {normalize,validReport} from "../src/plugins.js";
import {shareSnapshot} from "../src/report-shares.js";
import {installDraft,signedDraft} from "./signed-plugin-fixture.mjs";
import {checkRouteWorker} from "./route-worker-fixture.mjs";
import {draft,manifest,sample,routeRows} from "./tcproute-fixture.mjs";

const params = input=>normalize(input,manifest);
const invalid = [{region:"gz"},{carriers:[]},{carriers:["cm","cm"]},{ip:"auto"},{rounds:0},
  {rounds:4},{max_hops:26},{timeout_ms:801},{timeout_ms:99},{port:80},{host:"example.org"},{protocol:"icmp"}];

test("the TCP broker profile cannot be reassigned, broadened or combined with ICMP",async()=>{
  assert(officialPlugin(manifest.id));
  assert.deepEqual(manifest.permissions,["network.tcp_route"]);
  for (const edit of [
    d=>d.manifest.id="featherprobe-backtrace",d=>d.manifest.id="featherprobe-other",
    d=>d.manifest.version="0.2.0", d=>d.metadata.author="example",d=>d.metadata.min_agent_version="0.12.0",
    d=>d.manifest.permissions=["network.tcp_connect"],d=>d.manifest.permissions.push("network.icmp"),
    d=>d.manifest.parameters.region.choices.push("test"), d=>d.manifest.parameters.rounds.maximum++,
    d=>d.manifest.parameters.host={type:"enum",choices:["host"],default:"host"},
    d=>d.manifest.limits.timeout_sec++, d=>d.manifest.limits.min_interval_sec--,
    d=>d.report.fields.address.max_length++,d=>d.report.fields.status.choices.reverse(),
    d=>d.report.row_key.pop(),d=>d.report.max_rows++, d=>d.cost={network_bytes:1024},
  ]) {
    const doc=structuredClone(draft);
    edit(doc);
    await assert.rejects(verifiedRelease(signedDraft(doc)),String(edit));
  }
  for (const options of invalid) assert.equal(params(options),null);
});

test("preserves target order, rounds, both IP families, short routes and each missed TTL",t=>{
  installDraft(t,manifest);
  assert.deepEqual(routeRows(params({})),sample.results);
  assert.equal(shareSnapshot(manifest,sample,true,Object.keys(manifest.report.fields)),null);
  for (const region of manifest.parameters.region.choices) for (const ip of ["4","6"])
    for (const rounds of [1,2,3]) for (const max_hops of [1,5,25]) {
      const p=params({region,carriers:["cm","ct","cu"],rounds,ip,max_hops});
      const results=routeRows(p);
      assert(validReport({...sample,results},p,manifest),JSON.stringify(p));
    }
  const p=params({ip:"6",rounds:3,max_hops:25});
  const results=[];
  for (const c of p.carriers) for(let round=1;round<=3;round++) for(let hop=1;hop<=25;hop++)
    results.push({...sample.results[2],target:"bj_"+c,ip:"6",round,hop});
  assert.equal(results.length,225);
  assert(validReport({...sample,results},p,manifest));
  assert(!validReport({...sample,results:results.slice(0,-1)},p,manifest));
  const one=params({carriers:["ct"],rounds:1});
  for (const status of ["dns_failed","no_listener","unavailable","unreachable","deadline","no_public_address"])
    assert(validReport({...sample,results:[{...sample.results[2],hop:1,status}]},one,manifest));
});

test("rejects malformed hops, conflicting peers and unjustified backbone labels",t=>{
  installDraft(t,manifest);
  const p=params({});
  assert(!validReport({...sample,duration_ms:75001},p,manifest));
  for (const edit of [
    r=>r.pop(),r=>r.reverse(),r=>r[2].round++,r=>r[1].hop++,r=>r[0].target="sh_ct",
    r=>r[2].status="reached",r=>r[2].status="dns_failed",r=>r[2].asn=4134,
    r=>r[1].country="us",r=>r[1].rtt_ms=1.234,r=>r[1].address="10.0.0.1",r=>r[0].address="::1",
    r=>r[6].address="127.0.0.1",r=>r[6].address="10.1.0.1",r=>r[6].address="198.51.100.10",
    r=>r[13].address="1.119.128.9",r=>r[6].line="cn2",r=>r[3].line="cu9929",r=>r[4].line="unknown",
    r=>r[6].status="hop",r=>r[1].payload="hidden",r=>r.splice(2,1),
  ]) {
    const report=structuredClone(sample);
    edit(report.results);
    assert(!validReport(report,p,manifest),String(edit));
  }
  const v6=params({ip:"6",rounds:1,carriers:["ct"]});
  for (const address of ["::1","::","ff02::1","fe80::1%eth0","::ffff:808:808","fc01::1","2001:db8::1",
    "64:ff9b::808:808","2002:808:808::","2a00:0000::1","1.2.3.4","[2408::1]"]) {
    const results=routeRows(v6);
    results.at(-1).address=address;
    assert(!validReport({...sample,results},v6,manifest),address);
  }
});

test("local Worker checks old agents, opt-in errors, parameters, cache, private reports and schedule policy",t=>
  checkRouteWorker(t,draft,sample,invalid));
