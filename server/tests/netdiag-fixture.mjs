import {testManifest} from "./signed-plugin-fixture.mjs";
import draft from "../../plugins/netdiag/plugin.draft.json" with {type:"json"};
import sample from "../../plugins/netdiag/report.example.json" with {type:"json"};

export {draft,sample};
export const manifest = await testManifest(draft);
export const allParams = {checks:["local","bgp","nat"],ip:"both"};

// Synthetic private results. No HTTP or UDP is needed for any selection.
export function netdiagRows(params) {
  const families=params.ip==="both" ? ["4","6"] : [params.ip];
  return params.checks.flatMap(check=>{
    if (check==="local") return structuredClone(sample.results);
    return families.flatMap(ip=>{
      const row={kind:check,ip,rank:0,status:"ok",source:"ripe",reason:"none",value:null,asn:null,
        samples:0,translation:null,mapping:null};
      if (check==="nat") return ip==="4"
        ? {...row,source:"stun",samples:2,translation:"translated",mapping:"stable"}
        : {...row,status:"partial",source:"google",reason:"single_reply",samples:1,translation:"unchanged",mapping:"unknown"};
      if (ip==="6") return {...row,status:"partial",reason:"no_neighbor",asn:13335,samples:1};
      return [{...row,asn:24940,samples:72},...[[1299,32],[3356,20],[2914,12]].map(([asn,samples],i)=>
        ({...row,kind:"neighbor",rank:i+1,asn,samples}))];
    });
  });
}
