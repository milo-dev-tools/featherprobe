// STUN is reserved for this specific reviewed release. Never accept a
// caller-supplied host, port, URL, local pathname or free-form error.
export const netdiagID="featherprobe-netdiag";
const localKeys=["congestion","available","qdisc"];
const localErrors=["missing","denied","invalid_data","unsupported","deadline"];
const common=["dns_failed","no_public_address","timeout","connection_failed","invalid_response","deadline"];
const httpErrors=[...common,"tls_error","http_error","rate_limited","response_limit"];
const stunErrors=[...common,"no_reply","local_unavailable"];
const fields={
  kind:{type:"enum",choices:[...localKeys,"bgp","neighbor","nat"]},
  ip:{type:"enum",choices:["system","4","6"]},
  rank:{type:"integer",minimum:0,maximum:3},
  status:{type:"enum",choices:["ok","partial","unavailable"]},
  source:{type:"enum",choices:["procfs","ipify","ripe","stun","cloudflare","google"]},
  reason:{type:"enum",choices:["none","missing","denied","invalid_data","unsupported",
    "dns_failed","no_public_address","timeout","connection_failed","tls_error","http_error",
    "rate_limited","invalid_response","response_limit","no_route","multiple_origins","no_neighbor",
    "no_reply","single_reply","source_changed","local_unavailable","deadline"]},
  value:{type:"string",max_length:128,nullable:true},
  asn:{type:"integer",minimum:1,maximum:4294967294,nullable:true},
  samples:{type:"integer",minimum:0,maximum:100000},
  translation:{type:"enum",choices:["unchanged","translated","unknown"],nullable:true},
  mapping:{type:"enum",choices:["stable","changed","unknown"],nullable:true},
};

export function reviewedNetdiag(item,same) {
  const r=item.report;
  return item.id===netdiagID && item.manifest_version===1 && item.schema_version===1 &&
    item.version==="0.1.0" && item.name==="网络环境诊断" && item.category==="network" &&
    item.metadata.author==="FeatherProbe" && item.metadata.min_agent_version==="0.13.0" &&
    same(item.permissions,["system.read","network.https","network.stun"]) &&
    same(item.parameters,{
      checks:{type:"enum_list",choices:["local","bgp","nat"],default:["local"]},
      ip:{type:"enum",choices:["both","4","6"],default:"both"},
    }) && item.cache_ttl_sec===120 && same(item.limits,{
      timeout_sec:60,memory_mib:32,min_interval_sec:120,stdout_bytes:16384,stderr_bytes:1024,
    }) && same(r?.row_key,["kind","ip","rank"]) && r.min_rows===1 && r.max_rows===13 &&
    !Object.hasOwn(r,"coverage") && Object.keys(r.fields).length===Object.keys(fields).length &&
    Object.entries(fields).every(([key,def])=>same(r.fields[key],{...def,label:r.fields[key]?.label}));
}

function local(r) {
  if (r.source!=="procfs" || r.asn!==null || r.samples || r.translation!==null || r.mapping!==null) return false;
  if (r.status==="unavailable") return r.value===null && localErrors.includes(r.reason);
  if (r.status!=="ok" || r.reason!=="none" || !r.value) return false;
  const tokens=r.value.split(" ");
  return (r.kind==="available" || tokens.length===1) && tokens.length===new Set(tokens).size &&
    tokens.every(s=>/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(s));
}

const publicAS = n => n>0 && n!==23456 && (n<64496 || (n>=131072 && n<4200000000));
const routeFields = r => r.value===null && r.translation===null && r.mapping===null;
function bgp(r,neighbors) {
  if (!routeFields(r)) return false;
  if (r.status==="unavailable") return !neighbors.length && r.asn===null && !r.samples &&
    ((["ipify","ripe"].includes(r.source) && httpErrors.includes(r.reason)) ||
     (r.source==="ripe" && ["no_route","multiple_origins"].includes(r.reason)));
  if (r.source!=="ripe" || !publicAS(r.asn) || !r.samples) return false;
  if (!neighbors.length) return r.status==="partial" && r.reason==="no_neighbor";
  if (r.status!=="ok" || r.reason!=="none" || neighbors.length>3) return false;
  const seen=new Set([r.asn]);
  let remaining=r.samples;
  for (const [i,n] of neighbors.entries()) {
    const prev=neighbors[i-1];
    if (!routeFields(n) || n.ip!==r.ip || n.rank!==i+1 || n.source!=="ripe" ||
        n.status!=="ok" || n.reason!=="none" || !publicAS(n.asn) || seen.has(n.asn) ||
        !n.samples || n.samples>remaining || (prev && (prev.samples<n.samples ||
          (prev.samples===n.samples && prev.asn>n.asn)))) return false;
    remaining-=n.samples;
    seen.add(n.asn);
  }
  return true;
}

function nat(r) {
  if (r.value!==null || r.asn!==null || r.mapping===null || r.translation===null) return false;
  if (r.status==="ok") return r.reason==="none" && r.source==="stun" && r.samples===2 &&
    r.mapping!=="unknown" && r.translation!=="unknown" &&
    (r.mapping!=="changed" || r.translation==="translated");
  if (r.mapping!=="unknown") return false;
  if (r.status==="unavailable") return !r.samples && r.source==="stun" &&
    r.translation==="unknown" && stunErrors.includes(r.reason);
  if (r.reason==="single_reply") return ["cloudflare","google"].includes(r.source) &&
    r.samples===1 && r.translation!=="unknown";
  return r.reason==="source_changed" && r.source==="stun" && r.samples===2 && r.translation==="unknown";
}

// Types, enum membership, bounds and unique keys have already been checked.
export function validNetdiag(rows,params,duration) {
  if (duration>60000) return false;
  const families=params.ip==="both" ? ["4","6"] : [params.ip];
  let index=0;
  for (const check of params.checks) {
    for (const kind of check==="local" ? localKeys : [check]) {
      for (const ip of check==="local" ? ["system"] : families) {
        const r=rows[index++];
        if (r?.kind!==kind || r.ip!==ip || r.rank!==0) return false;
        if (kind==="bgp") {
          const start=index;
          while (rows[index]?.kind==="neighbor") index++;
          if (!bgp(r,rows.slice(start,index))) return false;
        } else if (!(kind==="nat" ? nat(r) : local(r))) return false;
      }
    }
  }
  return index===rows.length;
}
