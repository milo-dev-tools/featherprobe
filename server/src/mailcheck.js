// network.smtp is limited to this reviewed, passive greeting check. There
// are no parameters or free-form fields for addresses, recipients or banners.
export const mailcheckID="featherprobe-mailcheck";
const checks=["smtp","dns","reputation"];
const smtpKinds=["office25","gmail465","office587"];
const common=["dns_failed","no_public_address","timeout","connection_failed","deadline"];
const https=[...common,"tls_error","http_error","rate_limited","invalid_response","response_limit"];
const dnsErrors=[...https,"dns_error"];
const signal={type:"enum",choices:["hit","clear","unknown"],nullable:true};
const fields={
  kind:{type:"enum",choices:[...smtpKinds,"dns","reputation"]},
  ip:{type:"enum",choices:["4","6"]},
  status:{type:"enum",choices:["ok","notice","partial","unavailable"]},
  source:{type:"enum",choices:["office","gmail","ipify","google","ipto"]},
  reason:{type:"enum",choices:["none","dns_failed","no_public_address","timeout","refused","connection_failed",
    "tls_error","no_greeting","invalid_response","smtp_temporary","smtp_rejected","http_error","rate_limited",
    "response_limit","address_mismatch","dns_error","no_ptr","forward_mismatch","multiple_ptr","incomplete",
    "flagged","deadline"]},
  tcp_ms:{type:"integer",minimum:0,maximum:60000,nullable:true},
  tls:{type:"enum",choices:["verified","failed"],nullable:true},
  code:{type:"integer",minimum:100,maximum:599,nullable:true},
  ptr:{type:"enum",choices:["confirmed","mismatch","missing","unverified"],nullable:true},
  blocklist:signal,abuse:signal,
};

export function reviewedMailcheck(item,same) {
  const r=item.report;
  return item.id===mailcheckID && item.manifest_version===1 && item.schema_version===1 &&
    item.version==="0.1.0" && item.name==="邮件可用性" && item.category==="network" &&
    item.metadata.author==="FeatherProbe" && item.metadata.min_agent_version==="0.13.0" &&
    same(item.permissions,["network.https","network.smtp"]) &&
    same(item.parameters,{
      checks:{type:"enum_list",choices:checks,default:["smtp"]},
      ip:{type:"enum",choices:["4","6","both"],default:"4"},
    }) && item.cache_ttl_sec===300 && same(item.limits,{
      timeout_sec:60,memory_mib:32,min_interval_sec:300,stdout_bytes:16384,stderr_bytes:1024,
    }) && same(r?.row_key,["kind","ip"]) && r.min_rows===1 && r.max_rows===10 && r.fields &&
    !Object.hasOwn(r,"coverage") && Object.keys(r.fields).length===Object.keys(fields).length &&
    Object.entries(fields).every(([key,def])=>same(r.fields[key],{...def,label:r.fields[key]?.label}));
}

const outcome=(r,status,reason)=>r.status===status && r.reason===reason;
const noSignals=r=>r.blocklist===null && r.abuse===null;
function smtp(r) {
  const implicit=r.kind==="gmail465";
  if (r.source!==(implicit?"gmail":"office") || r.ptr!==null || !noSignals(r)) return false;
  if (r.tcp_ms===null) return r.status==="unavailable" && r.code===null && r.tls===null &&
    (common.includes(r.reason) || r.reason==="refused");
  if (implicit && r.tls==="failed") return r.status==="partial" && r.code===null &&
    ["tls_error","timeout","deadline"].includes(r.reason);
  if (r.tls!==(implicit?"verified":null)) return false;
  if (r.code===null) return r.status==="partial" &&
    ["no_greeting","timeout","invalid_response","connection_failed","deadline"].includes(r.reason);
  if (r.code===220) return outcome(r,"ok","none");
  return r.code>=400 && outcome(r,"notice",r.code<500?"smtp_temporary":"smtp_rejected");
}

function dns(r) {
  if (r.source!=="google" || !noSignals(r)) return false;
  switch (r.ptr) {
    case "confirmed": return outcome(r,"ok","none");
    case "mismatch": return outcome(r,"notice","forward_mismatch");
    case "missing": return outcome(r,"notice","no_ptr");
    case "unverified": return r.status==="partial" && (dnsErrors.includes(r.reason) || r.reason==="multiple_ptr");
    default: return r.ptr===null && r.status==="unavailable" && dnsErrors.includes(r.reason);
  }
}

function reputation(r) {
  if (r.source!=="ipto" || r.ptr!==null) return false;
  if (r.status==="unavailable") return noSignals(r) && (https.includes(r.reason) || r.reason==="address_mismatch");
  const signals=[r.blocklist,r.abuse];
  if (signals.includes(null) || (r.ip==="6" && signals.includes("clear"))) return false;
  if (signals.includes("hit")) return outcome(r,"notice","flagged");
  return signals.includes("unknown") ? outcome(r,"partial","incomplete") : outcome(r,"ok","none");
}

// The generic adapter has checked field types, ranges and unique keys.
// A single address-family lookup supplies both external evidence sources.
export function validMailcheck(rows,params,duration) {
  if (duration>60000) return false;
  const families=params.ip==="both" ? ["4","6"] : [params.ip];
  const egress=new Map();
  let index=0,total=0;
  for (const check of params.checks) for (const ip of families) {
    if (check==="smtp") {
      for (const kind of smtpKinds) {
        const r=rows[index++];
        if (r?.kind!==kind || r.ip!==ip || !smtp(r)) return false;
        total+=r.tcp_ms??0;
      }
      continue;
    }
    const r=rows[index++];
    if (r?.kind!==check || r.ip!==ip || r.tcp_ms!==null || r.tls!==null || r.code!==null) return false;
    const failure=r.source==="ipify"?r.reason:null;
    if (egress.has(ip) && egress.get(ip)!==failure) return false;
    egress.set(ip,failure);
    if (failure) {
      if (r.status!=="unavailable" || !https.includes(failure) || r.ptr!==null || !noSignals(r)) return false;
    } else if (!(check==="dns" ? dns(r) : reputation(r))) return false;
  }
  return rows.length===index && total<=duration;
}
