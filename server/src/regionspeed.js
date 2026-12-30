// An explicit review for two network-only releases. The endpoint list is
// compiled into the signed plugin or supplied by the node administrator.
const targets = ["cloudflare","tokyo","frankfurt","los_angeles","cn_north","cn_east","cn_south"];
const community = ["community_hk","community_tokyo","community_sg","community_la","community_fra","community_uk",
  "community_us","community_fi"];
const controlFailures = ["pilot_denied","lease_invalid","quota_exceeded","node_busy","pool_unavailable"];
const nodeFailures = ["ticket_rejected","node_limited"];
export const poolCapability = "plugin_regionspeed_pool_v1";
const reasons = ["none","dns_failed","no_public_address","timeout","connection_failed","tls_error",
  "http_error","invalid_response","transfer_failed","unavailable"];
export const regionSpeedID = "featherprobe-regionspeed";
const mib = 1048576;
const directions = ["download","upload"];
const profiles = {
  target:{type:"enum",choices:targets},
  direction:{type:"enum",choices:directions},
  ip:{type:"enum",choices:["4","6","unknown"]},
  status:{type:"enum",choices:["ok","partial","failed"]},
  reason:{type:"enum",choices:reasons},
  samples:{type:"integer",minimum:0,maximum:13,unit:"count"},
  bytes:{type:"integer",minimum:0,maximum:100*mib,unit:"bytes"},
  elapsed_ms:{type:"integer",minimum:0,maximum:90000,unit:"ms"},
  mbps:{type:"number",minimum:0,maximum:1e12,nullable:true},
};

export function reviewedRegionSpeed(item,same) {
  const r = item.report;
  const pool = item.version==="0.2.0";
  const choices = pool ? [...targets,...community] : targets;
  const fields = pool ? {...profiles,target:{...profiles.target,choices},
    reason:{...profiles.reason,choices:[...reasons,...controlFailures,...nodeFailures]}} : profiles;
  return item.id===regionSpeedID && item.name==="分地区测速" && (pool || item.version==="0.1.0") &&
    item.schema_version===1 && item.manifest_version===1 && item.category==="network" &&
    item.metadata.author==="FeatherProbe" && item.metadata.min_agent_version===(pool?"0.16.0":"0.13.0") &&
    same(item.permissions,["network.bulk"]) && same(item.cost,{network_bytes:100*mib}) &&
    item.cache_ttl_sec===0 && same(item.limits,{timeout_sec:90,memory_mib:32,min_interval_sec:600,
      ...(pool ? {community_min_interval_sec:0} : {}),
      stdout_bytes:16384,stderr_bytes:1024}) && same(item.parameters,{
      targets:{type:"enum_list",choices,default:["cloudflare"]},
      direction:{type:"enum",choices:["both",...directions],default:"both"},
      ip:{type:"enum",choices:["auto","4","6"],default:"auto"},
      network_mib:{type:"integer",minimum:10,maximum:100,default:10},
    }) && same(r?.row_key,["target","direction"]) && r.min_rows===1 && r.max_rows===14 &&
    !Object.hasOwn(r,"coverage") && Object.keys(r.fields).length===Object.keys(profiles).length &&
    Object.entries(fields).every(([key,profile])=>same(r.fields[key],{...profile,label:r.fields[key]?.label}));
}

// Only a normalized single-community download uses the separate signed interval.
export function isCommunityDownload(params) {
  return params.targets.length===1 && community.includes(params.targets[0]) &&
    params.direction==="download" && ["4","auto"].includes(params.ip);
}

// Allocate whole MiB before dispatch. No failed transfer can donate its
// remaining allowance to another target or direction.
export function regionAllocation(params) {
  if (params.targets.some(t=>community.includes(t)) && !isCommunityDownload(params)) return null;
  const dirs = params.direction==="both" ? directions : [params.direction];
  const per = Math.floor(params.network_mib / (params.targets.length * dirs.length));
  if (!per) return null;
  const samples = Math.max(Math.ceil(per/8),Math.min(3,per));
  const cumulative = n => (Math.floor(per/samples)*n + Math.min(n,per%samples))*mib;
  return {dirs,per,samples,cumulative};
}

// The generic contract enforces types, ranges, enum sets and unique keys.
export function validRegionSpeed(rows,params,duration) {
  const plan = regionAllocation(params);
  if (!plan || duration>90000 || rows.length!==params.targets.length*plan.dirs.length) return false;
  const {dirs,samples,cumulative} = plan;
  let elapsed=0, index=0;
  for (const target of params.targets) {
    let family;
    for (const direction of dirs) {
      const r=rows[index++];
      const n=r.samples, done=n===samples;
      if (r.target!==target || r.direction!==direction || n>samples ||
          r.status!==(done?"ok":n?"partial":"failed") || (r.reason==="none")!==done ||
          r.bytes<cumulative(n) || r.bytes>cumulative(done?n:n+1) ||
          (n ? !(r.mbps>0) : r.mbps!==null)) return false;
      if ((r.bytes && !r.elapsed_ms) || (r.reason==="unavailable" && !target.startsWith("cn_")) ||
          (family && family!==r.ip)) return false;
      family=r.ip;
      const pool=community.includes(target), control=controlFailures.includes(r.reason);
      if ((pool && r.ip==="6") || (control && (!pool || r.ip!=="unknown")) ||
          (nodeFailures.includes(r.reason) && (!pool || r.ip!=="4"))) return false;
      if (r.ip==="unknown") {
        if (r.bytes || (!control && !["dns_failed","no_public_address","timeout","unavailable"].includes(r.reason))) return false;
      } else {
        if ((params.ip!=="auto" && params.ip!==r.ip) ||
            ["dns_failed","no_public_address","unavailable"].includes(r.reason)) return false;
      }
      elapsed+=r.elapsed_ms;
    }
  }
  return elapsed<=duration;
}
