import {mailcheckID,validMailcheck} from "./mailcheck.js";
import {netdiagID,validNetdiag} from "./netdiag.js";
import {regionSpeedID,validRegionSpeed,poolCapability,isCommunityDownload} from "./regionspeed.js";
import media from "../../plugins/media/manifest.json" with { type: "json" };
import previousMedia from "../../plugins/media/previous/manifest.json" with { type: "json" };
import previousMedia020 from "../../plugins/media/previous/0.2.0/manifest.json" with { type: "json" };
import previousLoad from "../public/plugins/load/0.2.0/plugin.json" with { type: "json" };
import previousBenchmark from "../public/plugins/benchmark/0.2.0/plugin.json" with { type: "json" };
import previousIPQuality from "../public/plugins/ipquality/0.1.0/plugin.json" with { type: "json" };
import previousRegionSpeed from "../public/plugins/regionspeed/0.1.0/plugin.json" with { type: "json" };
import offlineBenchmark from "../public/plugins/benchmark/0.1.0/plugin.json" with { type: "json" };
import approved from "./generic-catalog.json" with { type: "json" };
import { genericManifest, isDigest, strictTokens, validGenericRows, permissionProfile, sshSummary, benchmark, trinet, tcpRoute, benchmarkHasNetwork, benchmarkHasRandomIO, benchmarkUpgradePermissions, sameStructure,
  readPluginBody, normalizeParameters } from "./plugin-contract.js";
import { descriptorProof, restoreDescriptor } from "./project-catalog.js";
import { PluginAutomation } from "./plugin-automation.js";
import { benchmarkPlan, BenchmarkConfirmations } from "./benchmark-confirmations.js";
import { RouteHistory, supportsRouteHistory } from "./route-history.js";
import { validTcpRoute } from "./tcp-route-report.js";
import {mediaColumns,evidenceColumns,mediaEvidenceVersion,validMediaEvidence} from "./media-report.js";
import { ipMatrix, validIPQuality } from "./ipquality-report.js";
import { validBenchmark } from "./benchmark-report.js";
import { officialPlugin } from "./plugin-release.js";

const day = 86400000;
const active = "status IN ('pending','running')";
const managementTimeout = 12000;
const installTimeout = 60000;
const errors = new Set(["not_installed","disabled","unsupported_version","invalid_params","policy_denied","tcp_route_disabled",
  "install_disabled","already_installed","already_current","unsupported_arch","download_failed","verification_failed","install_failed",
  "busy","rate_limited","timeout","cancelled","output_limit","invalid_report","plugin_failed",
  "confirmation_required","confirmation_expired","confirmation_invalid","benchmark_unsupported",
  "insufficient_space","scratch_unavailable","scratch_cleanup_failed"]);
// Keep the original protocol code for older panels. No URLs, HTTP headers,
// raw exceptions or Agent-provided instructions enter the stored diagnosis.
const downloads = new Set(["redirect_blocked","transfer_interrupted"]);
for (const host of ["github","cdn"])
  for (const cause of ["dns","tls","timeout","connect","forbidden","missing","limited","http"])
    downloads.add(host+"_"+cause);
const verification = new Set(["signature_invalid","descriptor_mismatch","size_mismatch","digest_mismatch"]);

function installFailure(code,detail,params,item) {
  if (params.action !== "install" && params.action !== "update") return null;
  const result = {};
  if ((code === "download_failed" && downloads.has(detail)) ||
      (code === "verification_failed" && verification.has(detail))) result.diagnostic = detail;
  // A failed download, stale socket or timeout alone never proves what is
  // installed. Compare both inventories, including the old receipt and mode.
  if (params.action === "update" && item && item.version === params.from_version &&
      item.enabled === params.enabled && item.schema_version === 1 && params.from_schema_version === 1 &&
      item.descriptor_sha256 === params.from_descriptor_sha256) result.retained_version = item.version;
  return Object.keys(result).length ? JSON.stringify(result) : null;
}

const integer = (n, min = 0, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(n) && n >= min && n <= max;
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const only = (v, keys) => object(v) && Object.keys(v).every(k => keys.includes(k));
const json = (data, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
const fail = (error, status = 400) => json({ error }, status);

function auditStatus(code) {
  if (!code) return "success";
  if (code === "timeout" || code === "confirmation_expired") return "expired";
  if (code === "cancelled" || code === "server_deleted") return "cancelled";
  if (code === "rate_limited") return "limited";
  if (["confirmation_required","confirmation_invalid","benchmark_unsupported","management_disabled","install_disabled","legacy_agent","policy_denied","tcp_route_disabled","schedule_denied"].includes(code)) return "denied";
  return "failed";
}

// Only stable x.y.z versions can be compared. No string sorting of numbers
// or implicit coercion of invalid versions to an earlier release.
function releaseVersion(value) {
  if (typeof value !== "string" || value.length > 29) return null;
  const parts = value.split(".");
  if (parts.length !== 3 || !parts.every(n => /^(0|[1-9]\d{0,8})$/.test(n))) return null;
  return parts;
}

function canUpdate(installed, version) {
  const from = releaseVersion(installed), to = releaseVersion(version);
  if (!from || !to) return false;
  for (let i = 0; i < 3; i++) {
    if (from[i].length !== to[i].length) return from[i].length < to[i].length;
    if (from[i] !== to[i]) return from[i] < to[i];
  }
  return false;
}

function releaseFor(manifest, arch) {
  const artifact = manifest.artifacts["linux-" + arch];
  if (!artifact || !integer(artifact.bytes, 1, 4 * 1024 * 1024) ||
      typeof artifact.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(artifact.sha256) ||
      typeof artifact.signature !== "string" || !/^[0-9a-f]{128}$/.test(artifact.signature)) return null;
  const { sha256, bytes, signature } = artifact;
  return { sha256, bytes, signature };
}

// A well-formed manifest alone never authorizes a download or run. Those
// require an explicit adapter registered for a trusted object below.
export function createRegistry(manifests) {
  const entries = new Map();
  for (const manifest of manifests) {
    const { id, version, parameters } = manifest;
    if (typeof id !== "string" || id.length > 48 || !/^featherprobe-[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(id)
        || entries.has(id) || !releaseVersion(version) || manifest.manifest_version !== 1
        || manifest.schema_version !== 1 || !object(parameters) || Object.keys(parameters).length > 16
        || !normalize({}, manifest)) throw new Error("Invalid or duplicate plugin manifest: " + id);
    entries.set(id, manifest);
  }
  return entries;
}

const generic = approved.map(genericManifest);
const registry = createRegistry([media, ...generic]);
// Minimum protocol level for installing an external signed descriptor.
const directDownload = "0.8.1";
function installMinimum(local, minimum) {
  return descriptorProof(local) && canUpdate(minimum,directDownload) ? directDownload : minimum;
}

function sameRelease(local, listed) {
  return local && adapters.has(local) && local.version === listed.version &&
    descriptorProof(local)?.author_id === descriptorProof(listed)?.author_id &&
    local.descriptor_sha256 === listed.descriptor_sha256 &&
    ["linux-x86_64", "linux-aarch64"].every(platform => {
      const a=local.artifacts?.[platform], b=listed.artifacts?.[platform];
      return a && b && a.sha256 === b.sha256 && a.bytes === b.bytes && a.signature === b.signature;
    });
}

export function catalog(entries = registry, listing, previous) {
  const plugins = [...entries.values()];
  const forPanel = m => {
    const digest = descriptorProof(m)?.icon_sha256;
    return digest ? {...m,icon_sha256:digest} : m;
  };
  const dynamic = plugins.some(m => descriptorProof(m));
  let listings = listing?.items?.map(({manifest,display}) => {
    const local = entries.get(manifest.id);
    return {...display,id:manifest.id,version:manifest.version,
      min_agent_version:installMinimum(local,display.min_agent_version),
      compatible:!!sameRelease(local,manifest) && (!descriptorProof(local) || listing.status === "ok")};
  }) ?? null;
  // A pin keeps an installed plugin manageable. It is never a fallback
  // listing for new installations when the console is disabled or offline.
  if (!listings && dynamic) listings = plugins.filter(m => registry.get(m.id) === m).map(m => ({
    id:m.id,version:m.version,compatible:true,min_agent_version:m.metadata?.min_agent_version || "0.3.0",
  }));
  return json({
    ...((dynamic || listing && listing.status !== "off") &&
        {project:{status:listing?.status || "off",entries:listings,
          ...(listing?.reason ? {reason:listing.reason} : {})}}),
    plugins:plugins.map(forPanel), supported:plugins.filter(m => adapters.has(m)).map(m => m.id),
    permission_profiles:Object.fromEntries(plugins.filter(m => adapters.has(m)).map(m => [m.id,permissionProfile(m)])),
    ...(previous?.size && {previous:[...previous.values()].map(forPanel),
      previous_permission_profiles:Object.fromEntries([...previous].map(([digest,m])=>[digest,permissionProfile(m)]))}),
  });
}

// Agent 0.14 changed both the namespace and the signed release format.
// A backport can identify itself with an explicit FeatherProbe inventory.
// An empty list from an earlier version is not evidence of that support.
const legacyID = id => typeof id === "string" && id.length <= 48 && /^nodepulse-[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(id);
const currentID = id => typeof id === "string" && id.length <= 48 && /^featherprobe-[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(id);
function legacyReport(plugins, version) {
  if (!Array.isArray(plugins) || agentAtLeast(version,"0.14.0")) return false;
  return plugins.some(p => legacyID(p?.id)) ||
    (canUpdate(version,"0.14.0") && !plugins.some(p => currentID(p?.id)));
}

// Attachments created before this deployment may still be live. Check the
// persisted hello without disconnecting the Agent or its open terminals.
export function legacyAgent(att, row) {
  if (typeof att?.legacy_agent === "boolean") return att.legacy_agent;
  if (!att?.connection || !att.plugins_reported_at || agentAtLeast(att.agent_version,"0.14.0")) return false;
  const hello = JSON.parse(row?.hello_json || "null");
  return hello?.plugins_reported_at === att.plugins_reported_at &&
    (Array.isArray(hello.legacy_plugins) || legacyReport(hello.plugins,hello.agent_version));
}

export function inventory(msg, entries = registry, keepUnknown = false, connection) {
  const supported = Array.isArray(msg.capabilities) && msg.capabilities.includes("plugins_v1");
  const capabilities = supported ? ["plugins_v1"] : [];
  if (connection?.legacy_agent ?? legacyReport(msg.plugins,connection ? connection.agent_version : msg.agent_version)) {
    // Display only. Never enroll legacy IDs, carry their digests forward,
    // or negotiate management, automation and collector capabilities.
    const info = {capabilities,plugins_reported_at:null,plugins:[],legacy_plugins:[]};
    if (!supported || !Array.isArray(msg.plugins)) return info;
    const seen = new Set();
    for (const item of msg.plugins) {
      if (!legacyID(item?.id) || !releaseVersion(item.version) ||
          item.schema_version !== 1 || typeof item.enabled !== "boolean" || seen.has(item.id)) continue;
      const {id,version,schema_version,enabled} = item;
      seen.add(id);
      info.legacy_plugins.push({id,version,schema_version,enabled});
    }
    info.plugins_reported_at = Date.now();
    return info;
  }
  if (supported && msg.capabilities.includes("plugin_manage_v1")) {
    capabilities.push("plugin_manage_v1");
    if (msg.capabilities.includes("plugin_install_v1")) capabilities.push("plugin_install_v1");
  }
  if (supported && msg.capabilities.includes("plugin_generic_v1")) capabilities.push("plugin_generic_v1");
  if (capabilities.includes("plugin_generic_v1") && msg.capabilities.includes(sshSummary.capability))
    capabilities.push(sshSummary.capability);
  if (capabilities.includes("plugin_generic_v1") && capabilities.includes("plugin_install_v1") &&
      msg.capabilities.includes(sshSummary.installCapability)) {
    capabilities.push(sshSummary.installCapability);
    if (msg.capabilities.includes(sshSummary.managedCapability)) capabilities.push(sshSummary.managedCapability);
  }
  if (capabilities.includes("plugin_generic_v1") && msg.capabilities.includes(benchmark.capability))
    capabilities.push(benchmark.capability);
  if (capabilities.includes(benchmark.capability) && msg.capabilities.includes(poolCapability))
    capabilities.push(poolCapability);
  const pending = { capabilities, plugins_reported_at:null, plugins:[] };
  if (!supported || !Array.isArray(msg.plugins)) return pending;
  const items = new Map();
  const unresolved = new Map();
  for (const item of msg.plugins) {
    if (!entries.has(item?.id)) {
      // A first hello can precede the first catalog refresh, e.g. when
      // moving a node. Retain only bounded inventory values, never a
      // manifest, URL or executable authorization from an Agent.
      if (keepUnknown && capabilities.includes("plugin_generic_v1") && currentID(item?.id) &&
          releaseVersion(item.version) && item.schema_version === 1 &&
          isDigest(item.descriptor_sha256) && typeof item.enabled === "boolean") {
        const {id,version,descriptor_sha256,enabled} = item;
        if (unresolved.has(id)) return pending;
        unresolved.set(id,{id,version,descriptor_sha256,enabled,schema_version:1});
      }
      continue;
    }
    // A contradictory list is not an authoritative state for management.
    if (items.has(item.id) || typeof item.enabled !== "boolean" ||
        (entries.get(item.id).descriptor_sha256 && !isDigest(item.descriptor_sha256))) return pending;
    items.set(item.id, item);
  }
  const plugins = [];
  for (const { id, version, schema_version, descriptor_sha256 } of entries.values()) {
    const item = items.get(id);
    if (!item) continue;
    plugins.push({ id, version: releaseVersion(item.version) ? item.version : "",
      ...(item.version !== version ? { update_available: canUpdate(item.version, version) } : {}),
      ...(descriptor_sha256 ? { descriptor_sha256:item.descriptor_sha256 } : {}),
      schema_version: item.schema_version === schema_version ? schema_version : 0, enabled:item.enabled });
  }
  plugins.push(...unresolved.values());
  return { capabilities, plugins_reported_at:Date.now(), plugins };
}

// Socket attachments stay constant size as the catalog grows. The full list
// already lives in servers.hello_json. Never reuse a previous connection's
// inventory while the replacement is waiting to send its own hello.
export function currentPlugins(att, row) {
  if (!att?.plugins_reported_at || legacyAgent(att,row)) return null;
  if (Array.isArray(att.plugins)) return att.plugins; // pre-v1.1 attachment
  const hello = JSON.parse(row?.hello_json || "null");
  return hello?.plugins_reported_at === att.plugins_reported_at ? hello.plugins : null;
}

export function agentAtLeast(version, minimum) {
  return !!releaseVersion(version) && !!releaseVersion(minimum) && !canUpdate(version,minimum);
}

export function genericError(att, manifest) {
  if (!manifest.descriptor_sha256) return null;
  if (!att?.capabilities?.includes("plugin_generic_v1") || !att.capabilities.includes("plugins_v1") ||
      !agentAtLeast(att.agent_version,manifest.metadata.min_agent_version))
    return "unsupported_version";
  if (!["x86_64","aarch64"].includes(att.arch)) return "unsupported_arch";
  if ((manifest.id === benchmark.id || manifest.id === regionSpeedID) &&
      (!att.benchmark_generation || !att.capabilities.includes(benchmark.capability) ||
       (manifest.id === regionSpeedID && manifest.version === "0.2.0" && !att.capabilities.includes(poolCapability))))
    return "benchmark_unsupported";
  return null;
}

export {readPluginBody};
export function normalize(params, manifest = media) {
  return normalizeParameters(params,manifest);
}

export function validReport(r, params, manifest = media) {
  const { id, version, schema_version } = manifest;
  if (!only(r, ["schema_version","plugin","version","checked_at_ms","duration_ms","results"]) ||
      r.plugin !== id || r.version !== version || r.schema_version !== schema_version ||
      !integer(r.checked_at_ms) || !integer(r.duration_ms) || !Array.isArray(r.results) || r.results.length > 512) return false;
  const trusted = adapters.has(manifest) ? manifest : registry.get(id);
  return !!trusted && trusted.version === version && trusted.descriptor_sha256 === manifest.descriptor_sha256 &&
    adapters.get(trusted).validateRows(r.results, params, r.duration_ms);
}

// These rows are the only fields allowed in a public diagnostics snapshot.
// Process rankings follow the metrics in private reports only.
const diagnosticMetrics = Object.freeze([
  "cores","load1","load5","load15","cpu_busy","iowait","steal",
  "mem_total_mib","mem_available_mib","swap_total_mib","swap_free_mib",
  "read_mib_s","write_mib_s","swap_in_mib_s","swap_out_mib_s",
  "cpu_psi","io_psi","mem_psi","running","blocked","visible","truncated",
]);
const diagnosticSourceMetrics = Object.freeze([...diagnosticMetrics, "disk_sample_ms","disk_state","psi_state"]);

export function diagnosticKeys(version) {
  return version === "0.2.1" ? diagnosticSourceMetrics : diagnosticMetrics;
}

// Only completed connection attempts enter the timeout denominator. A
// deadline, a DNS error and an address rejected by policy are separate.
export function validTrinet(rows, params) {
  const {regions,carriers,ip,samples} = params || {};
  if (!Array.isArray(regions) || !Array.isArray(carriers) || !integer(samples,3,5) ||
      rows.length !== regions.length*carriers.length) return false;
  return rows.every((r,i) => {
    const {attempts:a,successful:n,timeouts:t,refused:f,unreachable:u,status,
      median_ms:mid,min_ms:min,max_ms:max,jitter_ms:jitter} = r;
    if (r.region !== regions[Math.floor(i/carriers.length)] || r.carrier !== carriers[i%carriers.length] ||
        r.ip !== ip || a > samples || n+t+f+u !== a) return false;
    if (n === 0) {
      if ([min,mid,max,jitter].some(v=>v !== null)) return false;
      if (status === "dns_failed" || status === "no_public_address") return a === 0;
      if (status === "deadline") return a < samples;
      if (status === "unavailable") return a < samples || Math.max(t,f,u) < a;
      return a === samples && ((status === "timeout" && t === a) || (status === "refused" && f === a) ||
        (status === "unreachable" && u === a));
    }
    if (status !== (n === samples ? "ok" : "partial") || [min,mid,max].includes(null) ||
        min > mid || mid > max) return false;
    if (n === 1) return min === max && jitter === null;
    return jitter !== null && jitter <= max-min+0.011 &&
      (n !== 2 || (Math.abs(jitter-(max-min)) <= 0.011 && Math.abs(mid-(min+max)/2) <= 0.011));
  });
}

function validDiagnostics(rows, params, version, duration) {
  const keys = diagnosticKeys(version);
  const values = {};
  for (const [i,kind] of keys.entries()) {
    const r = rows[i];
    if (r?.kind !== kind || r.rank !== 0 || r.pid !== null || r.name !== null) return false;
    values[kind] = r.value;
  }
  for (const k of ["cpu_busy","iowait","steal","cpu_psi","io_psi","mem_psi"]) {
    if (values[k] > 100) return false;
  }
  for (const k of ["cores","running","blocked"]) {
    if (values[k] !== null && !integer(values[k],k === "cores" ? 1 : 0)) return false;
  }
  if (version === "0.2.1") {
    const {disk_sample_ms:ms,disk_state:disk,psi_state:psi} = values;
    if (!integer(params?.seconds,1,2) || !integer(ms,params.seconds*1000,Math.min(duration,5000)) ||
        !integer(disk,0,6) || !integer(psi,0,4)) return false;
    // A device change or failed read invalidates the entire delta, never just one side.
    if ([values.read_mib_s,values.write_mib_s].some(n => (n === null) !== (disk !== 0))) return false;
    const present = [values.cpu_psi,values.io_psi,values.mem_psi].filter(n=>n !== null).length;
    if (psi === 0 ? present !== 3 : psi === 3 ? present === 0 || present === 3 : present !== 0) return false;
  }
  let i = keys.length;
  if (params?.processes === "summary")
    return i === rows.length && values.visible === null && values.truncated === null;
  if (params?.processes !== "top" || !integer(values.visible,0,8192) || !integer(values.truncated,0,1)) return false;
  for (const kind of ["cpu_top","rss_top"]) {
    const seen = new Set();
    let last = Infinity;
    while (rows[i]?.kind === kind) {
      const {rank,pid,name,value} = rows[i++];
      if (rank !== seen.size+1 || rank > values.visible || pid === null || seen.has(pid) ||
          !name || /[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(name) ||
          value === null || value > last) return false;
      seen.add(pid);
      last = value;
    }
  }
  return i === rows.length;
}

// A generic compound key enforces uniqueness, but not that every selected
// route starts at TTL 1, stays within its budget and stops on a terminal row.
function validReturnPaths(rows, {targets, max_hops} = {}) {
  let i = 0;
  if (!Array.isArray(targets) || !integer(max_hops,1,30)) return false;
  for (const target of targets) {
    let hop = 0;
    while (rows[i]?.target === target) {
      const r = rows[i++];
      if (r.hop !== ++hop || hop > max_hops) return false;
      const silent = r.address === null;
      if (silent !== (r.rtt_ms === null) || (r.country !== null && !/^[A-Z]{2}$/.test(r.country)) ||
          (silent && (r.asn !== null || r.country !== null)) ||
          (r.asn === null && r.country !== null) ||
          (r.status !== "hop" && r.line !== "unknown")) return false;
      if (r.status !== "unreachable") {
        const needsAddress = r.status === "hop" || r.status === "reached";
        if (needsAddress !== !silent) return false;
      }
      if (!silent) {
        const parts = r.address.split(".");
        if (parts.length !== 4 || parts.some(s => !integer(Number(s),0,255) || String(Number(s)) !== s)) return false;
      }
      if (["reached","unavailable","unreachable"].includes(r.status)) break;
    }
    if (!hop) return false;
  }
  return i === rows.length;
}

function validMediaRows(rows, params, evidence) {
  const ips = params.ip === "both" ? [4,6] : [Number(params.ip)];
  const required = new Set(params.services.flatMap(s => ips.map(ip => s + "/" + ip)));
  if (required.size !== rows.length) return false;
  const fields = evidence ? evidenceColumns : mediaColumns;
  return rows.every(row =>
    only(row,fields) && Object.keys(row).length===fields.length &&
    typeof row.service === "string" && ips.includes(row.ip_version) && required.delete(row.service + "/" + row.ip_version) &&
    (row.http_status === null || integer(row.http_status, 100, 599)) &&
    integer(row.elapsed_ms) && typeof row.truncated === "boolean" &&
    (evidence ? validMediaEvidence(row) :
      ["reachable","restricted","unknown","network_error"].includes(row.status) &&
      typeof row.reason === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(row.reason) &&
      ((row.region_hint === null && row.region_source === null) ||
       (typeof row.region_hint === "string" && /^[A-Z]{2}$/.test(row.region_hint) &&
        ["request_country","page_locale","app_context","page_gl","url_locale"].includes(row.region_source)))));
}

// Key by object identity. The weak keys do not keep evicted Hubs alive.
const adapters = new WeakMap();
function registerMedia(item) {
  if (item.id !== "featherprobe-media" || item.schema_version !== 1 || item.descriptor_sha256 != null ||
      (item.version !== "0.1.0" && !mediaEvidenceVersion(item.version)) ||
      !releaseFor(item,"x86_64") || !releaseFor(item,"aarch64"))
    throw new Error("Invalid bundled Media release");
  adapters.set(item, {
    validateRows: (rows,params) => validMediaRows(rows,params,mediaEvidenceVersion(item.version)),
    timeout: p => Math.ceil(p.services.length * (p.ip === "both" ? 2 : 1) / p.jobs) * p.timeout + 15,
    ttl: (r, max) => r.results.some(row => ["network_error","unknown"].includes(row.status)) ? Math.min(300, max) : max,
  });
}
registerMedia(media);
registerMedia(previousMedia);
registerMedia(previousMedia020);
function registerGeneric(item) {
  if (!releaseVersion(item.metadata.min_agent_version) ||
      !releaseFor(item, "x86_64") || !releaseFor(item, "aarch64"))
    throw new Error("Invalid generic release: " + item.id);
  adapters.set(item, {
    validateRows: (rows, params, duration) => validGenericRows(item.report, rows, params) &&
      (item.id !== "featherprobe-backtrace" || validReturnPaths(rows, params)) &&
      (item.id !== "featherprobe-load" || validDiagnostics(rows, params, item.version, duration)) &&
      (item.id !== mailcheckID || validMailcheck(rows,params,duration)) &&
      (item.id !== netdiagID || validNetdiag(rows,params,duration)) &&
      (item.id !== trinet.id || validTrinet(rows,params)) &&
      (item.id !== regionSpeedID || validRegionSpeed(rows,params,duration)) &&
      (!ipMatrix(item) || (duration <= item.limits.timeout_sec * 1000 && validIPQuality(rows))) &&
      (item.id !== tcpRoute.id || (duration <= 75000 && validTcpRoute(rows,params))) &&
      (!benchmarkHasNetwork(item) ||
        validBenchmark(rows,params,item.report.fields.kind.choices,benchmarkHasRandomIO(item),item.version === benchmark.deepVersion)),
    timeout: () => item.limits.timeout_sec,
    ttl: (_, max) => max,
  });
}
for (const item of generic) registerGeneric(item);
// These bundled releases predate the current catalog. Keep only the exact
// reviewed descriptors for existing installs, never as download candidates.
const bundledPrevious = [
  [offlineBenchmark, "8677a0092dde3303e11aad7816ed92c301f6e652df72f5e5f55f261c2e189e20"],
  [previousBenchmark,"5c6ac181001cffab9d062e2ee031c1600f7af2e99a2f5722c06f8747f13d3bb3"],
  [previousLoad,     "09a273568566b7fbf3959a41771a069e5758df19f765d5bc37ef8a1c85af93e4"],
  [previousIPQuality,"0c041d2ef189df90e37e42ae563af3192d3b93821122d3726aaede85902aae73"],
  [previousRegionSpeed,"88d3fbf29b779156aeb69baa7851a95fe7bec8e64c6306b8ff3fc13113b746db"],
].map(([doc,descriptor_sha256]) => genericManifest({...doc,descriptor_sha256}));
for (const item of bundledPrevious) registerGeneric(item);

// Media v1 signs the binaries, without a descriptor digest. The internal
// lookup key is never transmitted as a descriptor or used for other plugins.
const mediaKey = version => "featherprobe-media@"+version;

function safeSuccessor(current, next) {
  return canUpdate(current.version,next.version) &&
    descriptorProof(current)?.author_id === descriptorProof(next)?.author_id &&
    (next.permissions.every(p => current.permissions.includes(p)) || benchmarkUpgradePermissions(current,next)) &&
    Object.keys(current.limits).every(k => k === "min_interval_sec"
      ? next.limits[k] >= current.limits[k] : next.limits[k] <= current.limits[k]);
}

function canRegister(current, next) {
  return !!descriptorProof(next) && normalize({},next) &&
    (officialPlugin(next.id) || descriptorProof(next).author_id) &&
    (!current || current.descriptor_sha256 && safeSuccessor(current,next));
}

// SQLite + socket attachments are the only state. Hibernation does not lose
// the owner of a run. Only validated reports ever reach persistent storage.
export class PluginStore {
  constructor(hub, entries = registry) {
    this.hub = hub;
    this.registry = new Map(entries);
    this.previous = new Map();
    for (const item of this.registry.values()) this.#retainBundled(item);
    if (this.registry.get(media.id) === media) {
      for (const prior of [previousMedia,previousMedia020]) {
        if (canUpdate(prior.version,media.version)) this.previous.set(mediaKey(prior.version),prior);
      }
    }
    this.pinCount = 0;
    this.sql = hub.sql;
    this.confirmations = new BenchmarkConfirmations(hub);
    this.automation = new PluginAutomation(this);
    this.routeHistory = new RouteHistory(this.sql);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS plugin_pins (
      plugin TEXT NOT NULL, version TEXT NOT NULL, proof TEXT NOT NULL,
      PRIMARY KEY(plugin,version)
    );
    CREATE TABLE IF NOT EXISTS plugin_runs (
      run_id TEXT PRIMARY KEY, server_id TEXT NOT NULL, connection TEXT NOT NULL,
      plugin TEXT NOT NULL, version TEXT NOT NULL, schema_version INTEGER NOT NULL,
      params TEXT NOT NULL, status TEXT NOT NULL, actor TEXT NOT NULL, trigger TEXT NOT NULL,
      created_at INTEGER NOT NULL, deadline INTEGER NOT NULL, finished_at INTEGER,
      code TEXT, report TEXT, expires_at INTEGER, audit_id INTEGER, descriptor_sha256 TEXT,
      automation_rev TEXT, notice_ref TEXT, route_changes TEXT, install_result TEXT
    );
    CREATE INDEX IF NOT EXISTS plugin_node_time ON plugin_runs(server_id,created_at DESC);
    CREATE INDEX IF NOT EXISTS plugin_deadline ON plugin_runs(deadline) WHERE ${active};
    CREATE INDEX IF NOT EXISTS plugin_history ON plugin_runs(created_at);`);
    // Existing jobs predate audit correlation. Leave their owner unknown.
    try { this.sql.exec("SELECT audit_id FROM plugin_runs LIMIT 0"); }
    catch { this.sql.exec("ALTER TABLE plugin_runs ADD COLUMN audit_id INTEGER"); }
    try { this.sql.exec("SELECT descriptor_sha256 FROM plugin_runs LIMIT 0"); }
    catch { this.sql.exec("ALTER TABLE plugin_runs ADD COLUMN descriptor_sha256 TEXT"); }
    for (const key of ["automation_rev","notice_ref","route_changes","install_result"]) {
      try { this.sql.exec("SELECT "+key+" FROM plugin_runs LIMIT 0"); }
      catch { this.sql.exec("ALTER TABLE plugin_runs ADD COLUMN "+key+" TEXT"); }
    }
    this.sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS plugin_notice ON plugin_runs(notice_ref) WHERE notice_ref IS NOT NULL");
  }

  // Load on first plugin-aware event only. A heartbeat waking this DO need
  // not read the whole catalog. Concurrent events share the same promise.
  ready() {
    return this.loading ??= this.#restore();
  }

  async #restore() {
    const rows = this.sql.exec("SELECT plugin,version,proof FROM plugin_pins ORDER BY rowid").toArray();
    this.pinCount = rows.length;
    for (const row of rows) {
      try {
        const item = await restoreDescriptor(JSON.parse(row.proof));
        if (item.id !== row.plugin || item.version !== row.version) throw Error("identity mismatch");
        const current = this.registry.get(item.id);
        if (sameRelease(current,item)) continue;
        if (canRegister(current,item)) this.#activate(item);
        // A later Worker can bundle a newer release. Retain the older pin
        // for already installed nodes without making it downloadable again.
        else if (current && safeSuccessor(item,current)) {
          // A saved pin must not introduce a second digest for a known version.
          if (bundledPrevious.some(p => p.id === item.id && p.version === item.version)) continue;
          registerGeneric(item);
          this.previous.set(item.descriptor_sha256,item);
        }
      } catch {
        // Corruption or a revoked trust key must not block the whole Hub.
        console.warn("Rejected a stored plugin release");
      }
    }
  }

  #retainBundled(item) {
    if (!item.descriptor_sha256 || !adapters.has(item)) return;
    for (const prior of bundledPrevious) {
      if (prior.id === item.id && canUpdate(prior.version,item.version))
        this.previous.set(prior.descriptor_sha256,prior);
    }
  }

  #activate(item) {
    registerGeneric(item);
    const current = this.registry.get(item.id);
    if (current) this.previous.set(current.descriptor_sha256,current);
    this.#retainBundled(item);
    this.registry.set(item.id,item);
  }

  // Invoked once per fully verified revision. No user-editable display
  // metadata, URLs or keys enter storage. Pins survive withdrawal but do not
  // authorize installs. A replayed release cannot lower the high-water mark.
  accept(items) {
    const next = items.map(p => p.manifest).filter(item => canRegister(this.registry.get(item.id),item));
    if (!next.length) return;
    if (this.pinCount + next.length > 200) throw Error("Plugin release capacity exceeded");
    this.hub.ctx.storage.transactionSync(() => {
      for (const item of next)
        this.sql.exec("INSERT INTO plugin_pins(plugin,version,proof) VALUES(?,?,?)",
          item.id,item.version,JSON.stringify(descriptorProof(item)));
    });
    this.pinCount += next.length;
    for (const item of next) this.#activate(item);
  }

  // Older descriptors are usable only for the exact installed version or
  // a job already bound to that digest. The browser cannot select a version.
  resolve(id, binding) {
    const prior = id === media.id && binding?.descriptor_sha256 == null
      ? this.previous.get(mediaKey(binding?.version)) : isDigest(binding?.descriptor_sha256) && this.previous.get(binding.descriptor_sha256);
    return prior && prior.id === id && prior.version === binding?.version &&
      prior.schema_version === binding.schema_version ? prior : this.registry.get(id);
  }

  installed(id, node) {
    const hello = JSON.parse(node?.hello_json || "null");
    return this.resolve(id,hello?.plugins?.find(p => p.id === id));
  }

  one(where, ...args) {
    return this.sql.exec(`SELECT * FROM plugin_runs WHERE ${where} ORDER BY created_at DESC LIMIT 1`, ...args).toArray()[0];
  }

  // The same job history, alarm and connection ownership cover both kinds of
  // job. Management must never displace a report or accept a run response.
  run(where, ...args) {
    return this.one(`trigger <> 'manage' AND ${where}`, ...args);
  }

  // Do not let a community result either restart or hide the cooldown of
  // an ordinary transfer. Ignore management rows and expired intervals.
  lastOrdinarySpeed(server,since) {
    const rows=this.sql.exec(`SELECT created_at,params,version FROM plugin_runs
      WHERE server_id=? AND plugin=? AND trigger<>'manage' AND created_at>?
      ORDER BY created_at DESC`,server,regionSpeedID,since);
    for (const r of rows)
      if (r.version!=="0.2.0" || !isCommunityDownload(JSON.parse(r.params))) return r.created_at;
    return 0;
  }

  invalidate(server, previous, next) {
    const after = new Map(next.map(p => [p.id,p]));
    for (const item of previous) {
      const updated = after.get(item.id);
      if (updated && updated.enabled === item.enabled && updated.version === item.version &&
          updated.schema_version === item.schema_version && updated.descriptor_sha256 === item.descriptor_sha256) continue;
      this.sql.exec("UPDATE plugin_runs SET expires_at=NULL WHERE server_id=? AND plugin=? AND expires_at>?",
        server, item.id, Date.now());
    }
  }

  // Only trusted catalog fields and bounded result codes enter the audit
  // trail. Never reuse the Agent's request/run ID as a public audit ref.
  operation(request, session, node, action, manifest) {
    const audit = this.hub.audit;
    const record = (status, detail, ref) => audit?.record(audit.context(request, session),
      "operation", "plugin." + action, status, {
        server_id: node.id, server_name: node.name, ref: ref || crypto.randomUUID(),
        detail: { ...(manifest && { plugin:manifest.id, version:manifest.version }), ...detail },
      }) ?? null;
    const reject = (reason, status) => {
      record(auditStatus(reason), { reason });
      return fail(reason, status);
    };
    return { record, reject };
  }

  // Only rows that actually transitioned from pending/running can finish
  // an audit event. This also covers alarm expiry after a cold start.
  auditResults(rows, code, now, report=null, changes=[]) {
    for (const row of rows) {
      const { audit_id, created_at } = row;
      if (row.automation_rev) this.automation.finish(row,report,now,changes);
      if (audit_id) this.hub.audit.follow(audit_id, auditStatus(code), {
        duration_ms: Math.max(0, now - created_at), ...(code && { reason:code }),
      });
    }
  }

  finish(run, status, code = null, report = null, installResult = null) {
    const now = Date.now();
    const manifest = this.resolve(run.plugin,run);
    const ttl = report ? adapters.get(manifest).ttl(report, manifest.cache_ttl_sec) : 0;
    const update = () => this.sql.exec(`UPDATE plugin_runs SET status=?,code=?,finished_at=?,report=?,install_result=?,expires_at=?
      WHERE run_id=? AND ${active} RETURNING audit_id,created_at,run_id,server_id,plugin,params,trigger,version,descriptor_sha256,automation_rev,status,code`,
      status, code, now, report ? JSON.stringify(report) : null, installResult, report && run.plugin !== benchmark.id && run.plugin !== regionSpeedID ? now + ttl*1000 : null, run.run_id).toArray();
    let changes;
    const rows = report && status === "succeeded" && supportsRouteHistory(manifest)
      ? this.hub.ctx.storage.transactionSync(() => {
          const updated = update();
          if (updated.length) changes = this.routeHistory.record(updated[0],report,now - 7*day);
          return updated;
        })
      : update();
    this.auditResults(rows, code, now, report, changes);
  }

  removeServer(server) {
    this.automation.removeServer(server);
    this.hub.advanced?.removeServer(server);
    this.confirmations.clear("server=?",server);
    const rows = this.sql.exec(`SELECT audit_id,created_at FROM plugin_runs WHERE server_id=? AND ${active}`, server);
    this.auditResults(rows.toArray(), "server_deleted", Date.now());
    this.sql.exec("DELETE FROM plugin_route_state WHERE server_id=?", server);
    this.sql.exec("DELETE FROM plugin_runs WHERE server_id=?", server);
  }

  disconnect(att) {
    if (!att?.connection) return;
    this.hub.advanced?.disconnect(att);
    if (att.benchmark_generation) this.confirmations.clear("server=? AND connection=?",att.server_id,att.connection);
    const run = this.one(`server_id=? AND connection=? AND ${active}`, att.server_id, att.connection);
    if (run) this.finish(run, "failed", "offline");
  }

  sweep() {
    const now = Date.now();
    this.confirmations.clear("expires<=?",now);
    const rows = this.sql.exec(`UPDATE plugin_runs SET status=CASE WHEN trigger='manage' THEN 'failed' ELSE 'timed_out' END,
      code='timeout',finished_at=? WHERE ${active} AND deadline<=? RETURNING audit_id,created_at,run_id,server_id,plugin,params,trigger,version,descriptor_sha256,automation_rev,status,code`, now, now);
    this.auditResults(rows.toArray(), "timeout", now);
    this.sql.exec("DELETE FROM plugin_route_state WHERE baseline_at<=?", now - 7*day);
    this.automation.sweep(now);
    this.sql.exec("DELETE FROM plugin_runs WHERE created_at<=?", now - 7*day);
  }

  nextWake() {
    const deadline = this.sql.exec(`SELECT MIN(deadline) AS t FROM plugin_runs WHERE ${active}`).one().t;
    const oldest = this.sql.exec("SELECT MIN(created_at) AS t FROM plugin_runs").one().t;
    const approval = this.confirmations.nextWake();
    const next=Math.min(deadline ?? Infinity, oldest===null?Infinity:oldest+7*day,
      approval ?? Infinity, this.automation.nextWake() ?? Infinity);
    return Number.isFinite(next)?next:null;
  }

  message(att, msg, raw) {
    if (msg.protocol_version !== 1 || typeof msg.run_id !== "string" || !att.connection) return;
    const run = this.run(`server_id=? AND connection=? AND run_id=? AND ${active}`, att.server_id, att.connection, msg.run_id);
    if (!run) return this.hub.advanced?.message(att,msg,raw);
    if (run.deadline <= Date.now()) return this.finish(run, "timed_out", "timeout");
    const manifest = this.resolve(run.plugin,run);
    if (!adapters.has(manifest)) return this.finish(run, "failed", "unsupported_version");
    const { id, version, schema_version, limits } = manifest;
    if (run.version !== version || run.schema_version !== schema_version) return this.finish(run, "failed", "unsupported_version");
    if (run.descriptor_sha256 !== (manifest.descriptor_sha256 ?? null))
      return this.finish(run, "failed", "verification_failed");
    if (raw.length > 73728 || new TextEncoder().encode(raw).length > 73728) return this.finish(run, "failed", "output_limit");
    if (manifest.descriptor_sha256 && !strictTokens(raw, manifest.report.fields))
      return this.finish(run, "failed", "invalid_report");
    if (msg.type === "plugin_started") {
      if (msg.plugin !== id || msg.version !== version || run.status !== "pending") return;
      this.sql.exec("UPDATE plugin_runs SET status='running' WHERE run_id=?", run.run_id);
    } else if (msg.type === "plugin_error") {
      const code = errors.has(msg.code) ? msg.code : "plugin_failed";
      this.finish(run, code === "timeout" ? "timed_out" : code === "cancelled" ? "cancelled" : "failed", code);
    } else if (msg.type === "plugin_result") {
      if (manifest.descriptor_sha256) {
        const item = currentPlugins(att, this.hub.serverRow(att.server_id))?.find(p => p.id === id);
        if (genericError(att, manifest) || !item?.enabled || item.version !== version ||
            item.schema_version !== schema_version || item.descriptor_sha256 !== manifest.descriptor_sha256)
          return this.finish(run, "failed", "verification_failed");
      }
      if (!validReport(msg.report, JSON.parse(run.params), manifest) ||
          new TextEncoder().encode(JSON.stringify(msg.report)).length > limits.stdout_bytes)
        return this.finish(run, "failed", "invalid_report");
      this.finish(run, "succeeded", null, msg.report);
    }
  }

  // Check deadlines on access as well as from the shared Durable Object
  // alarm. Never replay a timed-out command on the next agent connection.
  pending(server) {
    const job = this.one(`server_id=? AND ${active}`, server);
    if (job && job.deadline <= Date.now()) {
      this.finish(job, job.trigger === "manage" ? "failed" : "timed_out", "timeout");
      return null;
    }
    return job;
  }

  async manage(request, server, id, requestId, session) {
    if (requestId) {
      if (!this.registry.has(id)) return fail("plugin_not_found", 404);
      if (request.method !== "GET") return fail("method_not_allowed", 405);
      this.pending(server);
      const job = this.one("server_id=? AND plugin=? AND run_id=? AND trigger='manage'", server, id, requestId);
      if (!job) return fail("request_not_found", 404);
      return json({ request_id: job.run_id, action: JSON.parse(job.params).action,
        status: job.status, ...(job.code ? { code: job.code } : {}),
        ...(job.install_result && JSON.parse(job.install_result)) });
    }
    if (request.method !== "POST") return fail("method_not_allowed", 405);
    if (request.headers.get("origin") !== new URL(request.url).origin) return fail("forbidden", 403);
    const body = await readPluginBody(request);
    if (!["enable","disable","uninstall","install","update"].includes(body?.action)) return fail("invalid_params");
    const { action } = body;
    const installs = action === "install" || action === "update";
    const listing = installs && this.hub.projectCatalog ? await this.hub.projectCatalog.read() : null;
    if (listing && !this.hub.auth.active(session.id)) return fail("unauthorized", 401);
    const node = this.hub.serverRow(server);
    const manifest = installs ? this.registry.get(id) : this.installed(id,node);
    const ws = this.hub.agentSocket(server);
    const att = ws?.deserializeAttachment();
    if (node && legacyAgent(att,node))
      return this.operation(request,session,node,action,manifest).reject("legacy_agent",409);
    if (!manifest) return fail("plugin_not_found", 404);
    if (!adapters.has(manifest)) return fail("unsupported_version", 409);
    const { version, schema_version, descriptor_sha256 } = manifest;
    if (!node) return fail("server_not_found", 404);
    const { record, reject } = this.operation(request, session, node, action, manifest);
    const benchmarkUpdate = action === "update" && benchmarkHasNetwork(manifest);
    const fields = benchmarkUpdate ? ["action","approved_permissions"] : ["action","confirm"];
    if (installs) fields.push("expected_version","expected_descriptor_sha256");
    if (!only(body,fields) || (installs && body.confirm !== undefined)) return reject("invalid_params");
    // A catalog refresh can replace the release while an administrator is
    // reviewing it. Older clients omit both fields. Media has no descriptor.
    const pinned = installs && (Object.hasOwn(body,"expected_version") || Object.hasOwn(body,"expected_descriptor_sha256"));
    if (pinned && (body.expected_version !== version || body.expected_descriptor_sha256 !== (descriptor_sha256 ?? null)))
      return reject("plugin_version_changed",409);
    if (action === "uninstall" && body.confirm !== true) return reject("confirmation_required");
    if (body.confirm !== undefined && body.confirm !== true) return reject("invalid_params");
    const listed = listing?.items?.find(p => p.manifest.id === id);
    if (installs && descriptorProof(manifest) && (!listed || listing.status !== "ok"))
      return reject("plugin_not_found", 404);
    if (listing?.items && !listed) return reject("plugin_not_found", 404);
    if (listed && !sameRelease(manifest,listed.manifest)) return reject(pinned ? "plugin_version_changed" : "unsupported_version", 409);
    if (!ws) return reject("offline", 409);
    // Only this version downloads from the old repository directly. Earlier
    // clients still use the panel's pinned bridge. Keep local controls usable.
    if (listed && (!releaseVersion(att.agent_version) ||
        canUpdate(att.agent_version,installMinimum(manifest,listed.display.min_agent_version))))
      return reject("unsupported_version", 409);
    const incompatible = genericError(att, manifest);
    if (incompatible) return reject(incompatible, 409);
    // A legacy .media-managed marker grants no authority over generic files.
    if ((installs || descriptor_sha256) && !att?.capabilities?.includes("plugin_install_v1"))
      return reject("install_disabled", 409);
    if (!att?.connection || !att.capabilities?.includes("plugin_manage_v1")) return reject("management_disabled", 409);
    const plugins = currentPlugins(att, node);
    if (!plugins) return reject("inventory_pending", 409);
    if (this.hub.uninstalls?.locked(server) || this.pending(server) || this.hub.advanced?.busy(server)) return reject("busy", 409);
    const item = plugins.find(plugin => plugin.id === id);
    if (descriptor_sha256 && item?.version === version && item.descriptor_sha256 !== descriptor_sha256)
      return reject("verification_failed", 409);
    if (action === "install" && item) return reject("already_installed", 409);
    if (action !== "install" && !item) return reject("not_installed", 409);
    const params = { action };
    let release;
    if (installs) {
      if (action === "update") {
        if (item.version === version) return reject("already_current", 409);
        if (!canUpdate(item.version, version)) return reject("unsupported_version", 409);
        if (descriptor_sha256) {
          const known = this.previous.get(item.descriptor_sha256);
          if (known && (known.id !== id || known.version !== item.version))
            return reject("verification_failed", 409);
          if (!known && [...this.previous.values()].some(p => p.id === id && p.version === item.version))
            return reject("verification_failed", 409);
        }
        // The inventory may change while the download is in flight.
        if (benchmarkUpdate) {
          const from = this.previous.get(item.descriptor_sha256);
          const additions = benchmarkUpgradePermissions(from,manifest);
          if (!additions) return reject("verification_failed",409);
          if (additions.length) {
            if (!sameStructure(body.approved_permissions,additions)) return reject("confirmation_required",403);
            params.approved_permissions = additions;
          } else if (body.approved_permissions !== undefined) return reject("invalid_params");
        }
        params.from_version = item.version;
        params.from_schema_version = item.schema_version;
        if (descriptor_sha256) params.from_descriptor_sha256 = item.descriptor_sha256;
        params.enabled = item.enabled;
      }
      if (!["x86_64","aarch64"].includes(att.arch)) return reject("unsupported_arch", 409);
      release = releaseFor(manifest, att.arch);
      if (!release) return reject("verification_failed", 503);
      params.arch = att.arch;
      params.sha256 = release.sha256;
    } else {
      if (item.version !== version || item.schema_version !== schema_version) return reject("unsupported_version", 409);
      if (action === "enable" && item.enabled) return reject("already_enabled", 409);
      if (action === "disable" && !item.enabled) return reject("already_disabled", 409);
    }

    const token = crypto.randomUUID();
    const now = Date.now(), deadline = now + (installs ? installTimeout : managementTimeout);
    const auditId = record("pending", params.from_version ? { from_version:params.from_version } : {});
    this.sql.exec(`INSERT INTO plugin_runs
      (run_id,server_id,connection,plugin,version,schema_version,params,status,actor,trigger,created_at,deadline,audit_id,descriptor_sha256)
      VALUES(?,?,?,?,?,?,?,'pending','admin','manage',?,?,?,?)`,
      token, server, att.connection, id, version, schema_version, JSON.stringify(params), now, deadline, auditId, descriptor_sha256 ?? null);
    this.hub.ctx.waitUntil(this.hub.wakeBy(deadline));
    try {
      ws.send(JSON.stringify({ type:"plugin_manage", protocol_version:1, request_id:token, plugin:id, version, action,
        descriptor_sha256, ...(release ? { release } : {}),
        ...(params.approved_permissions && {approved_permissions:params.approved_permissions}) }));
    } catch {
      this.finish({run_id:token}, "failed", "offline");
      return fail("offline", 409);
    }
    return json({ request_id:token, action, status:"pending" }, 202);
  }

  // Only a matching reply may update the socket inventory. A success must
  // also include evidence of the requested state in the Agent's new list.
  managed(att, msg) {
    if (msg.protocol_version !== 1 || typeof msg.request_id !== "string" || !att.connection) return;
    const job = this.one("server_id=? AND connection=? AND run_id=? AND trigger='manage' AND status='pending'",
      att.server_id, att.connection, msg.request_id);
    if (!job || msg.plugin !== job.plugin) return;
    const manifest = this.resolve(job.plugin,job);
    if (!adapters.has(manifest)) return this.finish(job, "failed", "unsupported_version");
    const { id, version, schema_version, descriptor_sha256 } = manifest;
    const params = JSON.parse(job.params);
    if (msg.action !== params.action) return;
    if (job.deadline <= Date.now()) return this.finish(job, "failed", "timeout");
    if (job.version !== version || job.schema_version !== schema_version)
      return this.finish(job, "failed", "unsupported_version");
    if (job.descriptor_sha256 !== (descriptor_sha256 ?? null))
      return this.finish(job, "failed", "verification_failed");
    // A reply to a matched FeatherProbe job may legitimately contain no
    // entries after an uninstall. It cannot renegotiate the protocol.
    const info = inventory(msg, this.registry, true, {legacy_agent:!!att.legacy_agent});
    if ((descriptor_sha256 && (msg.version !== version || !info.capabilities.includes("plugin_generic_v1"))) ||
        typeof msg.ok !== "boolean" || !info.plugins_reported_at ||
        !msg.plugins.every(p => object(p) && typeof p.id === "string" && typeof p.enabled === "boolean"))
      return this.finish(job, "failed", "invalid_report");
    const item = info.plugins.find(p => p.id === id);
    if (msg.ok && item && item.descriptor_sha256 !== descriptor_sha256)
      return this.finish(job, "failed", "verification_failed");
    const enabled = msg.action === "update" ? params.enabled : msg.action === "enable";
    const expected = msg.action === "uninstall" ? !item :
      item?.version === version && item.schema_version === schema_version && item.enabled === enabled;
    if (msg.ok && !expected) return this.finish(job, "failed", "invalid_report");
    if (msg.ok) this.finish(job, "succeeded");
    else {
      const code = errors.has(msg.code) ? msg.code : "plugin_failed";
      this.finish(job,"failed",code,null,installFailure(code,msg.diagnostic,params,item));
    }
    return info;
  }

  async route(request, server, runId, cancel, session) {
    const filter = new URL(request.url).searchParams.get("plugin");
    if (filter !== null && !this.registry.has(filter)) return fail("plugin_not_found", 404);
    let body;
    if (request.method === "POST") {
      if (request.headers.get("origin") !== new URL(request.url).origin) return fail("forbidden", 403);
      if (!cancel) {
        body = await readPluginBody(request);
        if (!body) return fail("invalid_params");
      }
    } else if (request.method !== "GET" || cancel) return fail("method_not_allowed", 405);
    const node = this.hub.serverRow(server);
    if (!node) return fail("server_not_found", 404);
    const ws = this.hub.agentSocket(server);
    const att = ws?.deserializeAttachment();
    const now = Date.now();
    const expose = row => {
      if (!row) return null;
      const { connection, params, report, audit_id, descriptor_sha256, automation_rev, notice_ref, route_changes, install_result, ...rest } = row;
      const manifest = this.resolve(row.plugin,row);
      return { ...rest, ...(descriptor_sha256 ? {descriptor_sha256} : {}), params: JSON.parse(params), report: JSON.parse(report),
        ...(route_changes && {route_changes: JSON.parse(route_changes)}),
        fresh: connection === att?.connection && row.expires_at > now &&
          descriptor_sha256 === (manifest?.descriptor_sha256 ?? null) &&
          row.version === manifest?.version && row.schema_version === manifest?.schema_version };
    };
    const pending = this.pending(server);
    const get = token => this.run("server_id=? AND run_id=?", server, token);
    if (runId) {
      const run = get(runId);
      if (!run || (filter !== null && run.plugin !== filter)) {
        if (cancel) return this.operation(request, session, node, "cancel").reject("run_not_found", 404);
        return fail("run_not_found", 404);
      }
      if (cancel && !run.finished_at) {
        // The cancelling browser can be a different session from the initiator.
        const ref = run.audit_id ? this.hub.audit.reference(run.audit_id) : null;
        this.operation(request, session, node, "cancel", this.resolve(run.plugin,run)).record("success", {}, ref);
        this.finish(run, "cancelled", "cancelled");
        if (att?.connection === run.connection) {
          try { ws.send(JSON.stringify({ type:"plugin_cancel", protocol_version:1, run_id:runId })); } catch {}
        }
      } else if (!cancel && request.method !== "GET") return fail("method_not_allowed", 405);
      return json(expose(get(runId)));
    }
    const id = request.method === "GET" ? filter ?? media.id : body?.plugin;
    const manifest = this.installed(id,node);
    if (request.method === "POST" && legacyAgent(att,node))
      return this.operation(request,session,node,"run",manifest).reject("legacy_agent",409);
    if (!manifest || (filter !== null && id !== filter)) return fail("invalid_params");
    const current = this.run("server_id=? AND plugin=?", server, id);
    const communityProfile=id===regionSpeedID && manifest.version==="0.2.0" &&
      manifest.limits.community_min_interval_sec===0;
    const ordinaryStart=()=>this.lastOrdinarySpeed(server,now-manifest.limits.min_interval_sec*1000);
    if (request.method === "GET") {
      return json({ ...(communityProfile && {ordinary_last_start:ordinaryStart()}),
        latest: expose(current), previous: current && current.status !== "succeeded"
        ? expose(this.run("server_id=? AND plugin=? AND status='succeeded'", server, id)) : null });
    }
    const { record, reject } = this.operation(request, session, node, "run", manifest);
    const adapter = adapters.get(manifest);
    if (!adapter) return reject("unsupported_version", 409);
    const { version, schema_version, limits, descriptor_sha256 } = manifest;
    const measured = id === benchmark.id || id === regionSpeedID;
    const prepare = measured && body.confirmation === "prepare";
    if (measured) {
      // Recheck after the asynchronous body read. The rest of the path to
      // socket dispatch is synchronous, including the one-time DELETE.
      if (!session?.id || !this.hub.auth.active(session.id)) return fail("unauthorized",401);
      if (prepare) {
        if (!only(body,["plugin","params","confirmation"])) return reject("invalid_params");
      } else {
        if (typeof body.confirm !== "boolean" || typeof body.confirmation_id !== "string" ||
            body.confirmation_id.length !== 36) return reject("confirmation_required",403);
        if (!body.confirm) {
          if (!only(body,["plugin","confirmation_id","confirm"])) return reject("invalid_params");
          const result = this.confirmations.take(server,session.id,body.confirmation_id,now);
          return result.error ? fail(result.error,409) : json(result);
        }
        if (!only(body,["plugin","params","confirmation_id","confirm","multithread_confirmed"])) return reject("invalid_params");
      }
    } else if (!only(body, ["plugin","params","refresh"]) ||
        (body.refresh !== undefined && typeof body.refresh !== "boolean")) return reject("invalid_params");
    const p = normalize(body.params, manifest);
    if (!p) return reject("invalid_params");
    if (!ws) return reject("offline", 409);
    if (this.hub.uninstalls?.locked(server) || this.hub.advanced?.busy(server)) return reject("busy",409);
    if (pending && (measured || pending.trigger === "manage" || pending.plugin !== id)) return reject("busy", 409);
    const problem=this.readyToRun(node,manifest,att);
    if (problem) return reject(problem,409);
    const key = JSON.stringify(p);
    if (pending) return pending.params === key && pending.connection === att.connection &&
      pending.version === version && pending.schema_version === schema_version &&
      pending.descriptor_sha256 === (descriptor_sha256 ?? null)
      ? json(expose(pending), 202) : reject("busy", 409);
    if (!measured && !body.refresh) {
      const hit = this.run("server_id=? AND connection=? AND plugin=? AND version=? AND schema_version=? AND params=? AND descriptor_sha256 IS ? AND expires_at>?",
        server, att.connection, id, version, schema_version, key, descriptor_sha256 ?? null, now);
      if (hit) return json({ ...expose(hit), cached:true });
    }
    if (communityProfile) {
      if (!isCommunityDownload(p) && ordinaryStart()) return reject("rate_limited",429);
    } else if (current && now - current.created_at < limits.min_interval_sec*1000) return reject("rate_limited",429);
    const token = crypto.randomUUID();
    const timeout = adapter.timeout(p);
    if (!integer(timeout, 1, limits.timeout_sec)) return reject("policy_denied", 409);
    let proof;
    if (measured) {
      const plan = benchmarkPlan(node,manifest,p);
      if (prepare) {
        const approval = this.operation(request,session,node,id===regionSpeedID?"regionspeed_confirm":"benchmark_confirm",manifest);
        return json(this.confirmations.prepare(session.id,att,plan,approval.record,now));
      }
      const result = this.confirmations.take(server,session.id,body.confirmation_id,now,att,plan,body.multithread_confirmed);
      if (result.error) return reject(result.error,409);
      proof = result.proof;
    }
    const sent=this.#dispatch({node,manifest,ws,att,p,timeout,token,now,proof,record,
      trigger:body.refresh ? "refresh" : "manual"});
    if (!sent) return fail("offline",409);
    // Only this response identifies the caller that started the job. A
    // deduplicated submission must not cancel a different caller's work.
    return json({...expose(get(token)),started:true}, 202);
  }

  readyToRun(node,manifest,att) {
    if (!att?.connection) return "offline";
    if (legacyAgent(att,node)) return "legacy_agent";
    if (!adapters.has(manifest)) return "unsupported_version";
    const { id, version, schema_version, descriptor_sha256 }=manifest;
    if (!att?.capabilities?.includes("plugins_v1")) return "unsupported_version";
    const incompatible = genericError(att, manifest);
    if (incompatible) return incompatible;
    const plugins = currentPlugins(att, node);
    if (!plugins) return "inventory_pending";
    const item = plugins.find(plugin => plugin.id === id);
    if (!item) return "not_installed";
    if (!item.enabled) return "disabled";
    if (item.version !== version || item.schema_version !== schema_version) return "unsupported_version";
    if (item.descriptor_sha256 !== descriptor_sha256) return "verification_failed";
    return null;
  }

  // Internal timer, never selected by a client-supplied trigger. Share the
  // exact inventory, adapter and wire path with normal manual runs.
  scheduled(node,manifest,p,now) {
    const {id,version,limits}=manifest;
    const profile=permissionProfile(manifest);
    if (id===benchmark.id || id===regionSpeedID || id===mailcheckID || id===netdiagID || id===trinet.id || id===tcpRoute.id || profile.tier!=="normal" || profile.high_cost ||
        (id===sshSummary.id && manifest.parameters.processes && p.processes!=="summary") ||
        (id==="featherprobe-security" && manifest.parameters.detail && p.detail!=="summary")) return "policy_denied";
    const ws=this.hub.agentSocket(node.id);
    const att=ws?.deserializeAttachment();
    const problem=this.readyToRun(node,manifest,att);
    if (problem) return problem;
    if (this.hub.uninstalls?.locked(node.id) || this.hub.advanced?.busy(node.id) || this.pending(node.id)) return "busy";
    const last=this.run("server_id=? AND plugin=?",node.id,id);
    if (last && now-last.created_at<limits.min_interval_sec*1000) return "rate_limited";
    const timeout=adapters.get(manifest).timeout(p);
    if (!integer(timeout,1,limits.timeout_sec)) return "policy_denied";
    const record=status=>this.hub.audit?.record(null,"operation","plugin.scheduled",status,{
      server_id:node.id,server_name:node.name,ref:crypto.randomUUID(),detail:{plugin:id,version},
    }) ?? null;
    return this.#dispatch({node,manifest,ws,att,p,timeout,token:crypto.randomUUID(),now,
      record,trigger:"scheduled"})?"started":"offline";
  }

  #dispatch({node,manifest,ws,att,p,timeout,token,now,proof,record,trigger}) {
    const {id,version,schema_version,descriptor_sha256}=manifest;
    const server=node.id,key=JSON.stringify(p);
    const deadline = now + (timeout + 5)*1000;
    const auditId = record("pending");
    const rev = this.automation.revision(server,manifest);
    this.sql.exec(`INSERT INTO plugin_runs
      (run_id,server_id,connection,plugin,version,schema_version,params,status,actor,trigger,created_at,deadline,audit_id,descriptor_sha256,automation_rev)
      VALUES(?,?,?,?,?,?,?,'pending',?,?,?,?,?,?,?)`,
      token, server, att.connection, id, version, schema_version, key, trigger==="scheduled"?"system":"admin", trigger,
      now, deadline, auditId, descriptor_sha256 ?? null,rev);
    this.hub.ctx.waitUntil(this.hub.wakeBy(deadline));
    try {
      ws.send(JSON.stringify({ type:"plugin_run",protocol_version:1,run_id:token,plugin:id,version,params:p,timeout_sec:timeout,descriptor_sha256,
        ...(proof && {benchmark:proof}) }));
    } catch {
      this.finish({run_id:token}, "failed", "offline");
      return false;
    }
    return true;
  }
}
