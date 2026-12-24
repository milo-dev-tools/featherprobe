// Synthetic documentation addresses only. No calls to IP lookup providers.
import {testManifest} from "./signed-plugin-fixture.mjs";
import draft from "../../plugins/ipquality/next/plugin.draft.json" with {type:"json"};
import sample from "../../plugins/ipquality/next/report.example.json" with {type:"json"};

export const manifest = await testManifest(draft);
export {sample,draft};

export function ipRows(scenario="jp") {
  const rows = structuredClone(sample.results);
  if (scenario === "jp") return rows;
  const reset = (index,changes) => {
    rows[index] = {...sample.results[5],kind:rows[index].kind,reason:"none",...changes};
  };
  if (scenario === "offline" || scenario === "sg") {
    for (const i of [0,5]) {
      for (let j=0;j<5;j++) reset(i+j,{reason:j<2 ? "timeout" : "no_egress"});
    }
    for (const i of [10,11]) reset(i,{reason:"timeout"});
    return rows;
  }
  if (!["de","hk"].includes(scenario)) throw Error("Unknown IP quality fixture");
  reset(5,{label:"2001:db8::7",status:"ok"});
  if (scenario === "hk") {
    reset(10,{reason:"rate_limited"});
    reset(11,{status:"info",detail:"HK"});
    for (const i of [1,6]) {
      reset(i,{network_type:"hosting",status:"ok",value:0});
      reset(i+1,{network_type:"hosting",status:"info",reason:i===1 ? "stale" : "no_evidence"});
      reset(i+2,{reason:"rate_limited"});
      reset(i+3,{status:"info",network_type:"hosting",detail:"AS64501 · Example Net"});
    }
    return rows;
  }
  reset(1,{reason:"timeout"}); // IPinfo supplied the address
  Object.assign(rows[3],{status:"risk",tor:"hit",abuse:"hit"});
  Object.assign(rows[4],{abuse:"clear",blocklist:"hit"});
  reset(6,{network_type:"mobile",status:"notice",value:41,detail:"AS64502 · Example Mobile"});
  reset(7,{status:"risk",value:66,network_type:"mobile",vpn:"hit"});
  reset(8,{status:"ok",network_type:"mobile",value:3,proxy:"clear",vpn:"clear",tor:"clear",abuse:"clear"});
  reset(9,{status:"info",network_type:"mobile"});
  reset(11,{status:"info",detail:"DE · AS64502 · Example Mobile"});
  return rows;
}
