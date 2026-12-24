// Verify the draft through the same dynamic registry and validation as the Hub.
import {test} from "node:test";
import assert from "node:assert/strict";
import {installDraft} from "./signed-plugin-fixture.mjs";
import {PluginStore, normalize, validReport} from "../src/plugins.js";
import {permissionProfile} from "../src/plugin-contract.js";
import {shareSnapshot} from "../src/report-shares.js";
import {ruleOptions} from "../src/plugin-alert-rules.js";
import previous from "../../plugins/load/previous/report.example.json" with {type:"json"};
import {manifest, sample} from "./diagnostics-fixture.mjs";

test("a signed diagnostic upgrade retains old reports, monitoring rules and read-only permissions",async t=>{
  const {store,old,hub} = installDraft(t,manifest);
  assert.equal(old.version,"0.2.0");
  assert.equal(store.resolve(old.id,old),old);
  assert.deepEqual(manifest.permissions,["system.read"]);
  assert.deepEqual(manifest.limits,old.limits);
  assert.deepEqual(permissionProfile(manifest).optional,[]); // no inherited SSH grant
  assert.deepEqual(ruleOptions(manifest),ruleOptions(old));
  const restored = new PluginStore(hub,hub.startingEntries);
  await restored.ready();
  const current = restored.registry.get(manifest.id);
  assert.equal(current.version,"0.2.1");
  const params = normalize({},current);
  assert(validReport(sample,params,current));
  assert(validReport(previous,params,old));
  assert(!validReport({...previous,version:current.version},params,current));
  assert(!validReport({...sample,version:old.version},params,old));
  const snapshot = shareSnapshot(current,sample,true,Object.keys(current.report.fields));
  assert.deepEqual(snapshot.results,sample.results.slice(0,25));
  assert(snapshot.results.every(r=>r.rank===0 && r.name===null && r.pid===null));
  for (const prop of [{name:"private"},{pid:999},{kind:"rss_top"},{rank:1}]) {
    const forged=structuredClone(sample);
    Object.assign(forged.results[23],prop);
    assert.equal(shareSnapshot(current,forged,true,Object.keys(current.report.fields)),null);
  }
});

test("source codes agree with measured fields, the sample duration and the selected process mode",t=>{
  installDraft(t,manifest);
  const params=normalize({},manifest);
  const accept = patch => validReport({...sample,results:sample.results.map(r =>
    Object.hasOwn(patch,r.kind) ? {...r,value:patch[r.kind]} : r)},params,manifest);
  assert(accept({cpu_psi:0,io_psi:0,mem_psi:0,psi_state:0,read_mib_s:0.000244}));
  assert(accept({cpu_psi:0,psi_state:3}));
  for (const disk_state of [1,2,3,4,5,6])
    assert(accept({disk_state,read_mib_s:null,write_mib_s:null}));
  for (const patch of [
    {disk_sample_ms:null},{disk_sample_ms:0},{disk_sample_ms:999},{disk_sample_ms:1000.5},{disk_sample_ms:sample.duration_ms+1},
    {disk_state:7},{disk_state:1.5},{disk_state:null},{disk_state:2},{read_mib_s:null},
    {disk_state:3,read_mib_s:null},{psi_state:5},{psi_state:null},{psi_state:0},{psi_state:3},
    {psi_state:3,cpu_psi:0,mem_psi:0,io_psi:0},{psi_state:2,io_psi:0},{cpu_psi:1},
  ]) assert(!accept(patch),JSON.stringify(patch));
  const rows = sample.results.filter(r=>!r.rank).map(r=>
    ["visible","truncated"].includes(r.kind) ? {...r,value:null} : r);
  const summary = {...params,processes:"summary"};
  assert(!validReport(sample,{...params,seconds:2},manifest));
  assert(validReport({...sample,results:rows},summary,manifest));
  assert(!validReport({...sample,results:rows},params,manifest));
  assert(!validReport({...sample,results:[...rows,sample.results[25]]},summary,manifest));
  assert(!validReport({...sample,results:[...rows.slice(0,22),rows[23],rows[22],rows[24]]},summary,manifest));
});
