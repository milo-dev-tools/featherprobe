import {testManifest} from "./signed-plugin-fixture.mjs";
import {benchmarkRows as baseRows} from "./benchmark-advanced-fixture.mjs";
import draft from "../../plugins/benchmark/deep/plugin.draft.json" with {type:"json"};
import sample from "../../plugins/benchmark/deep/report.example.json" with {type:"json"};

export const manifest = await testManifest(draft);
export {sample,draft};

export function benchmarkRows(params,{tmpfs=false,refused=false}={}) {
  const rows = baseRows(params,{tmpfs});
  const extra = structuredClone(sample.results.slice(30));
  const skip = (r,note="not_selected") => Object.assign(r,{value:null,status:"unavailable",note});
  if (params.cpu_threads === 1) {
    skip(extra[0]);
    skip(extra[1]);
  } else if (refused) {
    skip(extra[0],"insufficient_cpus");
    skip(extra[1],"insufficient_cpus");
    rows[6].value = 1;
  } else {
    extra[0].value = params.cpu_threads;
    // A quota-constrained node sees little gain. The sample is synthetic.
    extra[1].value = [0,0,24800000,25100000,25300000][params.cpu_threads];
  }
  if (params.memory_mode !== "deep") for (const r of extra.slice(2)) skip(r);
  rows.splice(30,0,...extra);
  return rows;
}
