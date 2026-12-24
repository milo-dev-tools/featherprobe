import {testManifest} from "./signed-plugin-fixture.mjs";
import draft from "../../plugins/mailcheck/plugin.draft.json" with {type:"json"};
import sample from "../../plugins/mailcheck/report.example.json" with {type:"json"};

export {draft,sample};
export const manifest=await testManifest(draft);
export const allParams={checks:["smtp","dns","reputation"],ip:"both"};

// All responses are synthetic. These examples do not resolve or contact hosts.
export function mailRows(params) {
  const families=params.ip==="both" ? ["4","6"] : [params.ip];
  return params.checks.flatMap(check=>families.flatMap(ip=>{
    if (check==="smtp") {
      const rows=structuredClone(sample.results);
      if (ip==="6") {
        Object.assign(rows[0],{ip,status:"notice",reason:"smtp_temporary",tcp_ms:74,code:421});
        Object.assign(rows[1],{ip,status:"partial",reason:"tls_error",tcp_ms:51,code:null,tls:"failed"});
        Object.assign(rows[2],{ip,tcp_ms:62});
      }
      return rows;
    }
    const base={kind:check,ip,status:"ok",reason:"none",tcp_ms:null,tls:null,code:null,ptr:null,blocklist:null,abuse:null};
    if (check==="dns") return ip==="4"
      ? {...base,source:"google",ptr:"confirmed"}
      : {...base,source:"google",ptr:"missing",status:"notice",reason:"no_ptr"};
    return ip==="4" ? {...base,source:"ipto",blocklist:"clear",abuse:"clear"}
      : {...base,source:"ipto",blocklist:"unknown",abuse:"unknown",status:"partial",reason:"incomplete"};
  }));
}
