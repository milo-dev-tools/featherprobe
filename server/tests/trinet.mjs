// Test the development descriptor with an ephemeral signer and loopback Worker.
// No GitHub artifact, real node, public resolver or production key is used.
import assert from "node:assert/strict";
import {test} from "node:test";
import {checkRouteWorker} from "./route-worker-fixture.mjs";
import {signedDraft} from "./signed-plugin-fixture.mjs";
import draft from "../../plugins/trinet/plugin.draft.json" with {type:"json"};
import report from "../../plugins/trinet/report.example.json" with {type:"json"};
import {verifiedRelease,officialPlugin} from "../src/plugin-release.js";
import {normalizeParameters,validGenericRows} from "../src/plugin-contract.js";
import {validTrinet} from "../src/plugins.js";
import {shareSnapshot} from "../src/report-shares.js";

const {id:plugin} = draft.manifest;
function signed(edit = ()=>{}) {
  const doc = structuredClone(draft);
  edit(doc);
  return signedDraft(doc);
}

test("TCP connect is exclusive to this official, fixed budget and target set",async()=>{
  assert(officialPlugin(plugin));
  assert.equal((await verifiedRelease(signed())).min_agent_version,"0.13.0");
  for (const edit of [
    d=>d.manifest.id="featherprobe-other", d=>d.manifest.version="0.2.0",
    d=>d.metadata.min_agent_version="0.12.0", d=>d.metadata.author="@somebody",
    d=>d.manifest.permissions.push("network.https"), d=>d.manifest.permissions=[],
    d=>d.manifest.parameters.regions.choices.push("test"), d=>d.manifest.parameters.samples.maximum++,
    d=>d.manifest.parameters.host={type:"enum",choices:["example"],default:"example"},
    d=>d.manifest.limits.min_interval_sec--, d=>d.manifest.limits.timeout_sec++,
    d=>d.report.fields.address={type:"string",label:"Address",max_length:45},
    d=>d.report.fields.median_ms.maximum++, d=>d.cost={network_bytes:1},
  ]) await assert.rejects(verifiedRelease(signed(edit)),String(edit));
});

test("a complete region x carrier matrix is bound to the requested family, order and counts",()=>{
  const params = normalizeParameters({},draft.manifest);
  const accept = rows=>validGenericRows(draft.report,rows,params) && validTrinet(rows,params);
  assert(accept(report.results));
  assert(!validTrinet(report.results,{...params,ip:"6"}));
  for (const mutate of [
    rows=>rows.pop(),rows=>rows.reverse(),rows=>rows[0].carrier="cu",
    rows=>rows[0].ip="6", rows=>rows[0].successful++,rows=>rows[0].status="partial",
    rows=>rows[0].median_ms=1,rows=>rows[0].jitter_ms=500,
    rows=>rows[2].median_ms++,rows=>rows[2].jitter_ms=null,
    rows=>rows[5].median_ms=0,rows=>rows[5].status="dns_failed",
    rows=>rows[5].status="deadline",rows=>rows[0].extra="forbidden",
  ]) {
    const rows=structuredClone(report.results);
    mutate(rows);
    assert(!accept(rows),String(mutate));
  }
  for (const ip of ["4","6"]) {
    const regions=draft.manifest.parameters.regions.choices;
    const rows=regions.flatMap(region=>params.carriers.map(carrier=>({
      ...report.results[5],region,carrier,ip,attempts:0,timeouts:0,status:"dns_failed"
    })));
    assert.equal(rows.length,93);
    assert(validTrinet(rows,{...params,ip,regions}));
    assert(validGenericRows(draft.report,rows,{...params,ip,regions}));
  }
  assert.equal(shareSnapshot({...draft.manifest,report:draft.report},report,true,Object.keys(draft.report.fields)),null);
});

test("local Hub gates old Agents, verifies replies, caches, denies sharing and scheduling",t=>
  checkRouteWorker(t,draft,report,[{regions:["unknown"]},{carriers:["ct","ct"]},{ip:"auto"},{samples:6},{port:80}]));
