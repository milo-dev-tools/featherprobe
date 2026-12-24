// Deterministic examples only. No resolver, socket or real node is involved.
import {testManifest} from "./signed-plugin-fixture.mjs";
import draft from "../../plugins/tcproute/plugin.draft.json" with {type:"json"};
import sample from "../../plugins/tcproute/report.example.json" with {type:"json"};

export const manifest = await testManifest(draft);
export {draft,sample};

export function routeRows({region,carriers,ip,rounds,max_hops}) {
  const rows = [];
  const networks = {
    ct:[[4134,"ct163"],[4809,"cn2"],[4847,"unknown"]],
    cu:[[10099,"cug"],[9929,"cu9929"],[4837,"cu4837"]],
    cm:[[58453,"cmi"],[9808,"cmnet"],[56048,"unknown"]],
  };
  // Locally mapped examples from both bundled tables. These addresses are
  // never used as probe targets. An address always has the same annotation.
  const examples = {
    3257:["2.26.220.1","2001:590::1","US"],4134:["202.97.40.101","2400:9380:8001::1"],
    4809:["1.81.92.1","2400:9380:9001::1"],4847:["1.119.128.1","2400:be00::1"],
    10099:["43.251.13.1","2401:8a00::1","HK"],9929:["1.28.41.1","2408:8120:1::1"],
    4837:["219.158.36.161","2400:79c0:1605::1"],58453:["223.118.0.1","2402:4f00::1","HK"],
    9808:["36.131.3.1","2401:1320::1"],56048:["39.134.133.1","2409:8000::1"],
  };
  for (const carrier of carriers) for (let round=1;round<=rounds;round++) {
    const [a,b,c] = networks[carrier];
    const path = [[null,"unknown",0.74],[3257,"unknown",3.5],null,[...a,82.31],[...b,112.18],[...c,126.31],[...c,129.78]];
    if (round===2 && carrier==="ct") path.splice(3,1,[4809,"cn2",98.67]);
    for (let hop=1;hop<=Math.min(path.length,max_hops);hop++) {
      const entry=path[hop-1], end=hop===path.length;
      const [asn,line,base]=entry ?? [null,"unknown",null];
      const example=examples[asn]?.[ip==="6" ? 1 : 0];
      const address=!entry ? null : hop===1 ? (ip==="6" ? "fd00::1" : "10.0.0.1")
        : end ? example.slice(0,-1)+"2" : example;
      const status=!entry ? "timeout" : !end ? "hop" : carrier==="cu" && round===2 ? "refused" : "reached";
      rows.push({target:region+"_"+carrier,ip,round,hop,address,
        rtt_ms:entry ? +(base+(round-1)*0.23+["ct","cu","cm"].indexOf(carrier)*1.31).toFixed(2) : null,
        asn,country:asn===null ? null : examples[asn][2] ?? "CN",status,line:end ? "unknown" : line});
    }
  }
  return rows;
}
