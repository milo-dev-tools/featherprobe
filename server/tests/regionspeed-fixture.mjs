// Only loaded by tests and the explicitly enabled loopback preview.
import {testManifest} from "./signed-plugin-fixture.mjs";
import {regionAllocation} from "../src/regionspeed.js";
// Keep the original seven-target contract separate from the community release.
import released from "../public/plugins/regionspeed/0.1.0/plugin.json" with {type:"json"};
import sample from "../../plugins/regionspeed/report.0.1.0.example.json" with {type:"json"};

const draft=structuredClone(released);
delete draft.manifest.artifacts;
export const manifest=await testManifest(draft);
export {draft,sample};
export const allParams={targets:draft.manifest.parameters.targets.choices,ip:"auto",direction:"both",network_mib:42};

const rates={
  cloudflare:[587.31,353.87],tokyo:[421.15,212.06],frankfurt:[90.27,43.03],los_angeles:[164.35,82.76],
  cn_north:[68.32,29.43],cn_east:[121.39,55.11],cn_south:[72.82,37.2],
};
export function regionRows(params,{mixed=false}={}) {
  const {dirs,samples,cumulative}=regionAllocation(params);
  return params.targets.flatMap(target=>dirs.map(direction=>{
    const upload=direction==="upload";
    const ip=params.ip==="auto" ? (target==="tokyo" || target==="cn_east" ? "6" : "4") : params.ip;
    const mbps=rates[target][Number(upload)];
    const base={target,direction,ip,status:"ok",reason:"none",samples,mbps,bytes:cumulative(samples)};
    if (mixed && target==="cn_south")
      return {...base,status:"failed",reason:"unavailable",ip:"unknown",mbps:null,bytes:0,samples:0,elapsed_ms:0};
    if (mixed && target==="cn_north" && upload) {
      const n=samples-1;
      Object.assign(base,{status:n?"partial":"failed",reason:"timeout",samples:n,mbps:n?mbps:null,bytes:cumulative(n)+184320});
    }
    return {...base,elapsed_ms:Math.min(5800,Math.ceil(cumulative(base.samples)*8/(mbps*1000))+ (base.reason==="timeout" ? 1600 : 45))};
  }));
}
