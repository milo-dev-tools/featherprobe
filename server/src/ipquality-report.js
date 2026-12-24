// Domain checks for the fixed, local-egress profile. No raw provider text
// participates in a decision, even if the Agent has accepted the field type.
export const ipSignals = ["proxy","vpn","tor","abuse","blocklist"];
const sources = ["ip","scoreip","ip99","ffraud","ipto"];
const riskKinds = ["4","6"].flatMap(f=>sources.map(s=>s+"_v"+f));
const kinds = [...riskKinds,"ipinfo_v4","ipinfo_v6"];
const failures = ["timeout","dns","tls","connect","http","rate_limited","invalid_response","address_mismatch","deadline"];
const categories = ["residential","mobile","hosting","business","education","government","backbone","proxy","gateway","unknown"];
const noEvidence = ["stale","no_evidence"];
const statuses = ["ok","notice","risk","info","unavailable"];

export const ipMatrix = m => m.id === "featherprobe-ipquality" && m.version === "0.2.0";
export const ipScoreLabels = Object.fromEntries(["4","6"].flatMap(f =>
  ["ScoreIP","IP99","FFraud"].map(s=>[s.toLowerCase()+"_v"+f,s+" · IPv"+f])));

// Validate the immutable parts used by the renderer and by alert rules. The
// standard descriptor validator checks the other fields, views and labels.
export function reviewedIPQuality(m,same) {
  const spec = m.report;
  const fields = spec?.fields;
  const enumeration = choices => ({type:"enum",choices});
  const shape = fields && Object.fromEntries(Object.entries(fields).map(([k,{label,...f}])=>[k,f]));
  return m.category === "network" && m.metadata.author === "FeatherProbe" &&
    m.metadata.min_agent_version === "0.5.0" && same(m.permissions,["network.https"]) &&
    same(m.parameters,{}) && m.cache_ttl_sec === 300 && same(m.limits,{
      memory_mib:32,min_interval_sec:300,stderr_bytes:1024,stdout_bytes:16384,timeout_sec:60,
    }) && spec?.min_rows === kinds.length && spec.max_rows === kinds.length && same(spec.row_key,["kind","rank"]) &&
    same(shape,{
      kind:enumeration(kinds),rank:{type:"integer",minimum:0,maximum:0},
      label:{type:"string",nullable:true,max_length:45},detail:{type:"string",nullable:true,max_length:128},
      value:{type:"number",nullable:true,minimum:0,maximum:100},status:enumeration(statuses),
      reason:enumeration(["none","no_egress",...failures,...noEvidence]),network_type:enumeration(categories),
      ...Object.fromEntries(ipSignals.map(k=>[k,enumeration(["hit","clear","unknown"])])),
    });
}

// Rows can also be offline examples with documentation addresses. Only the
// plugin contacts providers. The Hub checks literal syntax and family here.
function address(value,v6) {
  if (typeof value !== "string") return false;
  if (!v6) {
    const octets = value.split(".").map(Number);
    return octets.length === 4 && octets.every(n=>Number.isInteger(n) && n>=0 && n<=255) &&
      octets.join(".") === value && octets[0]>0 && octets[0]!==127 && octets[0]<224;
  }
  if (!/^[23][0-9a-f]{3}:[0-9a-f:]+$/.test(value)) return false;
  try { return new URL("https://["+value+"]/").hostname === "["+value+"]"; }
  catch { return false; }
}

function validProvider(r,source,v6) {
  if (r.label !== null || (r.detail !== null && !r.detail.trim())) return false;
  const evidence = ipSignals.map(k=>r[k]);
  const hit = evidence.includes("hit"), clear = evidence.includes("clear");
  if (noEvidence.includes(r.reason)) return source === "ip99" && r.status === "info" &&
    r.value === null && !hit && !clear;
  if (r.reason !== "none") return false;
  // A scoring service cannot silently acquire a new evidence category.
  if (source === "scoreip" && (hit || clear)) return false;
  if (source === "ip99" && (clear || evidence.slice(2).some(v=>v!=="unknown"))) return false;
  if (source === "ffraud" && r.blocklist !== "unknown") return false;
  if (source === "ipto" && (r.value !== null || (v6 && clear))) return false;
  const status = hit || r.value >= 70 ? "risk" : r.value >= 40 ? "notice" :
    clear || r.value !== null ? "ok" : r.network_type !== "unknown" || r.detail ? "info" : null;
  return r.status === status;
}

export function validIPQuality(rows) {
  return rows.length === kinds.length && rows.every((r,i)=>{
    if (r.kind !== kinds[i] || r.rank !== 0) return false;
    const neutral = r.network_type === "unknown" && r.value === null && ipSignals.every(k=>r[k] === "unknown");
    // IPinfo is an independent self lookup. Keep the cause of a failed
    // request even if none of the services established an egress address.
    if (i >= riskKinds.length) {
      if (!neutral || r.label !== null) return false;
      if (r.status === "unavailable") return r.detail === null && failures.includes(r.reason);
      const egress = rows[(i - riskKinds.length) * sources.length];
      return egress.status === "ok" && r.status === "info" && r.reason === "none" &&
        typeof r.detail === "string" && !!r.detail.trim() && !/[<>:/@]|[0-9]\.[0-9]/.test(r.detail);
    }
    const column = i % sources.length, v6 = i >= sources.length;
    const empty = neutral && r.detail === null;
    const missing = rows[i-column].status === "unavailable";
    if (r.status === "unavailable") return empty && r.label === null &&
      (missing && column > 1 ? r.reason === "no_egress" : failures.includes(r.reason));
    if (!column) return empty && r.status === "ok" && r.reason === "none" && address(r.label,v6);
    return !missing && validProvider(r,sources[column],v6);
  });
}
