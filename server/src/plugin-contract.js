import {mailcheckID,reviewedMailcheck} from "./mailcheck.js";
import {netdiagID,reviewedNetdiag} from "./netdiag.js";
import {regionSpeedID,regionAllocation,reviewedRegionSpeed} from "./regionspeed.js";
import {ipMatrix,reviewedIPQuality} from "./ipquality-report.js";

// Shared by bundled and individually signed v1.1 descriptors. Never derive
// a descriptor, a view or an adapter from a browser or Agent.
const only = (o, keys) => o && typeof o === "object" && !Array.isArray(o) &&
  Object.keys(o).every(k => keys.includes(k));
const name = /^[a-z][a-z0-9_]{0,31}$/;
const validKey = k => typeof k === "string" && name.test(k) && !["constructor","prototype"].includes(k);
const validToken = value => typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(value);
const unique = (values, max, predicate) => Array.isArray(values) && values.length >= 1 &&
  values.length <= max && new Set(values).size === values.length && values.every(predicate);
const numeric = value => Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
const int = (value, min, max) => Number.isSafeInteger(value) && min <= value && value <= max;
const printable = (value, max) => typeof value === "string" && value.length <= max * 2 &&
  !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(value) && Array.from(value).length <= max;

export const isDigest = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

// This is a separate policy over verified releases. Display metadata, a
// community signature or an Agent announcement cannot opt a release in.
const summaryReleases = Object.freeze([
  Object.freeze({id:"featherprobe-load", version:"0.2.0",
    descriptor_sha256:"09a273568566b7fbf3959a41771a069e5758df19f765d5bc37ef8a1c85af93e4"}),
  Object.freeze({id:"featherprobe-security", version:"0.2.0",
    descriptor_sha256:"257dd3347eee01d56d3adf8e0ff16f8824e45d6f0432bf4a076cc6918c7b8d6a"}),
  Object.freeze({id:"featherprobe-load", version:"0.2.1",
    descriptor_sha256:"c0bc8e8004180b13a88ce50aecb3769de83a75fda6a0235a7f6463a158f351de"}),
]);
export const sshSummary = Object.freeze({
  // Legacy clients omit the plugin id and can only target the diagnostic.
  ...summaryReleases[0], releases:summaryReleases,
  action:"ssh_summary", capability:"plugin_ssh_summary_v1",
  installAction:"ssh_summary_install", installCapability:"plugin_ssh_install_v1",
  removeAction:"ssh_summary_remove", managedCapability:"plugin_ssh_managed_v1",
});
export function isSummaryAction(action) {
  return action === sshSummary.action || action === sshSummary.installAction || action === sshSummary.removeAction;
}
// Only the server creates these operation bindings. Old approvals use the
// same format and are still confined to the original read action.
export function summaryActionFromBinding(binding) {
  try {
    const value = JSON.parse(binding);
    if (Array.isArray(value) && isSummaryAction(value[0])) return value[0];
  } catch {}
  return null;
}
export function summaryRelease(id, version) {
  return sshSummary.releases.find(r => r.id === id && (version === undefined || r.version === version)) ?? null;
}
// Recover the reviewed release from a Hub-generated binding string.
export function bindingRelease(binding) {
  try {
    const parts = JSON.parse(binding);
    const release = Array.isArray(parts) && parts.length === 8 && summaryRelease(parts[5],parts[6]);
    return release && release.descriptor_sha256 === parts[7] ? release : null;
  } catch { return null; }
}
export function allowsSummary(item) {
  const release = summaryRelease(item?.id,item?.version);
  return !!release && item.version === release.version &&
    item.descriptor_sha256 === release.descriptor_sha256;
}

// A review covers exactly this execution profile. A signed community
// descriptor, display override or new version cannot extend the budget.
export const benchmark = Object.freeze({
  id:"featherprobe-benchmark", version:"0.2.0", advancedVersion:"0.3.0", deepVersion:"0.4.0", capability:"plugin_benchmark_v1",
});
export function benchmarkHasNetwork(item) {
  return item?.id === benchmark.id && (item.version === benchmark.version || benchmarkHasRandomIO(item));
}
export function benchmarkHasRandomIO(item) {
  return item?.id === benchmark.id && [benchmark.advancedVersion,benchmark.deepVersion].includes(item.version);
}
export function sameStructure(a, b) {
  if (a === b) return true;
  return !!a && !!b && typeof a === "object" && typeof b === "object" &&
    Array.isArray(a) === Array.isArray(b) && Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(k => Object.hasOwn(b,k) && sameStructure(a[k], b[k]));
}

const offlinePermissions = ["cpu.benchmark","disk.temporary","system.read"];
const speedPermissions = [...offlinePermissions,"network.bulk"];

const deepPermissions = [...speedPermissions,"cpu.multithread"];

// Only verified official descriptors can reach these transitions. Return the
// exact additions, [] for a reviewed upgrade with no additions, null otherwise.
export function benchmarkUpgradePermissions(from, to) {
  if (from?.id !== benchmark.id || !benchmarkHasNetwork(to)) return null;
  const offline = from.version === "0.1.0";
  const deep = to.version === benchmark.deepVersion;
  if (!offline && !(from.version === benchmark.version && benchmarkHasRandomIO(to)) &&
      !(from.version === benchmark.advancedVersion && deep)) return null;
  const old = offline ? offlinePermissions : speedPermissions;
  const next = deep ? deepPermissions : speedPermissions;
  return sameStructure(from.permissions,old) && sameStructure(to.permissions,next) ? next.slice(old.length) : null;
}

function reviewedAdvancedReport(report, deep) {
  const fields = report?.fields;
  const kinds = [
    "cpu_score","cpu_ops","memory_mib_s","disk_write_mib_s","disk_read_mib_s","total_score","cores",
    "mem_total_mib","disk_file_mib","download_mbps","upload_mbps","download_peak_mbps","upload_peak_mbps",
    "latency_ms","jitter_ms","download_bytes","upload_bytes","ip_version",
    "cpu_quota_pct","disk_fs","disk_io_mode","disk_written_bytes",
    "random_read_ops","random_read_iops","random_read_p95_us","random_read_p99_us",
    "random_write_ops","random_write_iops","random_write_p95_us","random_write_p99_us",
    ...(deep ? ["cpu_threads","cpu_multi_ops","memory_read_mib_s","memory_write_mib_s","memory_latency_ns"] : []),
    "download_sample","upload_sample",
  ];
  const fixed = deep ? 35 : 30;
  return report?.min_rows === fixed && report.max_rows === fixed + 10 && sameStructure(report.row_key,["kind","rank"]) &&
    fields && Object.keys(fields).length === 5 && fields.kind?.type === "enum" && !fields.kind.nullable &&
    sameStructure(fields.kind.choices,kinds) && fields.status?.type === "enum" && !fields.status.nullable &&
    sameStructure(fields.status.choices,["ok","unavailable","partial"]) &&
    fields.rank?.type === "integer" && !fields.rank.nullable && fields.rank.minimum === 0 && fields.rank.maximum === 5 &&
    fields.value?.type === "number" && fields.value.nullable && fields.value.minimum === 0 && fields.value.maximum === 1e12 &&
    fields.note?.type === "string" && fields.note.nullable && fields.note.max_length === 128;
}

function reviewedBenchmark(item) {
  const all = ["cpu","memory","disk"];
  const network = benchmarkHasNetwork(item);
  const advanced = benchmarkHasRandomIO(item);
  const deep = item.version === benchmark.deepVersion;
  return (network || item.version === "0.1.0") && item.name === "硬件测评" && item.category === "benchmark" &&
    item.metadata.author === "FeatherProbe" && item.metadata.min_agent_version === (advanced ? "0.13.0" : network ? "0.12.0" : "0.10.0") &&
    (!advanced || reviewedAdvancedReport(item.report,deep)) &&
    sameStructure(item.permissions,deep ? deepPermissions : network ? speedPermissions : offlinePermissions) &&
    sameStructure(item.cost,{cpu_threads:deep ? 4 : 1, temporary_bytes:268435456, ...(network && {network_bytes:524288000})}) && item.cache_ttl_sec === 0 &&
    sameStructure(item.limits,{memory_mib:32, min_interval_sec:600, stderr_bytes:1024, stdout_bytes:8192, timeout_sec:60}) &&
    sameStructure(item.parameters,{
      items:{type:"enum_list", choices:network ? [...all,"network"] : all, default:all},
      ...(network && {
        network_mib:{type:"integer", minimum:10, maximum:500, default:10},
        ip:{type:"enum", choices:["auto","4","6"], default:"auto"},
      }),
      seconds:{type:"integer", minimum:1, maximum:5, default:2},
      disk_mib:{type:"integer", minimum:16, maximum:256, default:64},
      ...(advanced && {disk_mode:{type:"enum",choices:["sequential","random4k","both"],default:"sequential"}}),
      ...(deep && {
        cpu_threads:{type:"integer",minimum:1,maximum:4,default:1},
        memory_mode:{type:"enum",choices:["copy","deep"],default:"copy"},
      }),
    });
}

// This is a separate, opt-in local broker. An ICMP grant or a TCP
// connectivity test must never qualify a plugin to request hop data.
export const tcpRoute = Object.freeze({id:"featherprobe-tcproute",permission:"network.tcp_route"});
function reviewedTcpRoute(m) {
  const regions = ["bj","sh","gd","sc"], carriers = ["ct","cu","cm"], ip = ["4","6"];
  const targets = regions.flatMap(r=>carriers.map(c=>r+"_"+c));
  const statuses = ["hop","timeout","unknown","reached","refused","unreachable","dns_failed",
    "no_public_address","unavailable","no_listener","deadline"];
  const lines = ["ct163","cn2","cu4837","cu9929","cug","cmi","cmin2","cmnet","cernet","unknown"];
  const fields = m.report?.fields;
  const shape = fields && Object.fromEntries(Object.entries(fields).map(([k,{label,...f}])=>[k,f]));
  return m.version === "0.1.0" && m.manifest_version === 1 && m.schema_version === 1 &&
    m.category === "network" && m.name === "TCP 回程线路检测" && m.metadata.author === "FeatherProbe" &&
    m.metadata.min_agent_version === "0.13.0" && sameStructure(m.permissions,[tcpRoute.permission]) &&
    m.cache_ttl_sec === 300 && sameStructure(m.limits,{
      timeout_sec:75,stdout_bytes:65536,stderr_bytes:1024,memory_mib:32,min_interval_sec:120,
    }) && sameStructure(m.parameters,{
      region:{type:"enum",choices:regions,default:"bj"},
      carriers:{type:"enum_list",choices:carriers,default:carriers},
      ip:{type:"enum",choices:ip,default:"4"},
      rounds:{type:"integer",minimum:1,maximum:3,default:2},
      max_hops:{type:"integer",minimum:1,maximum:25,default:24},
      timeout_ms:{type:"integer",minimum:100,maximum:800,default:500},
    }) && m.report?.min_rows === 1 && m.report.max_rows === 225 && !m.report.coverage &&
    sameStructure(m.report.row_key,["target","round","hop"]) && sameStructure(shape,{
      target:{type:"enum",choices:targets},ip:{type:"enum",choices:ip},
      round:{type:"integer",minimum:1,maximum:3},hop:{type:"integer",minimum:1,maximum:25},
      address:{type:"string",max_length:39,nullable:true},
      rtt_ms:{type:"number",minimum:0,maximum:75000,unit:"ms",nullable:true},
      asn:{type:"integer",minimum:1,maximum:4294967295,nullable:true},
      country:{type:"string",max_length:2,nullable:true},
      status:{type:"enum",choices:statuses},line:{type:"enum",choices:lines},
    });
}

export const trinet = Object.freeze({id:"featherprobe-trinet", permission:"network.tcp_connect"});
// A signed package cannot change the address families, test set, request
// budget or shape of the matrix. Keep this review independent of the draft.
function reviewedTrinet(item) {
  const regions = "bj tj he sx nm ln jl hl sh js zj ah fj jx sd ha hb hn gd gx hi cq sc gz yn xz sn gs qh nx xj".split(" ");
  const carriers = ["ct","cu","cm"];
  const families = ["4","6"];
  const status = ["ok","partial","timeout","refused","unreachable","dns_failed","no_public_address","deadline","unavailable"];
  const f = item.report?.fields;
  const count = ["attempts","successful","timeouts","refused","unreachable"];
  const timing = ["median_ms","min_ms","max_ms","jitter_ms"];
  const choices = (k,list) => f[k]?.type === "enum" && !f[k].nullable && sameStructure(f[k].choices,list);
  return item.version === "0.1.0" && item.name === "全国三网质量" && item.category === "network" &&
    item.metadata.author === "FeatherProbe" && item.metadata.min_agent_version === "0.13.0" &&
    sameStructure(item.permissions,[trinet.permission]) && item.cache_ttl_sec === 120 &&
    sameStructure(item.limits,{timeout_sec:120,memory_mib:32,stdout_bytes:32768,stderr_bytes:1024,min_interval_sec:300}) &&
    sameStructure(item.parameters,{
      regions:{type:"enum_list",choices:regions,default:["bj","sh","gd"]},
      carriers:{type:"enum_list",choices:carriers,default:carriers},
      ip:{type:"enum",choices:families,default:"4"},
      samples:{type:"integer",minimum:3,maximum:5,default:3},
    }) && item.report?.min_rows === 1 && item.report.max_rows === 93 &&
    sameStructure(item.report.row_key,["region","carrier","ip"]) &&
    f && Object.keys(f).length === 13 && choices("region",regions) && choices("carrier",carriers) &&
    choices("ip",families) && choices("status",status) &&
    count.every(k=>f[k]?.type === "integer" && !f[k].nullable && f[k].minimum === 0 && f[k].maximum === 5) &&
    timing.every(k=>f[k]?.type === "number" && f[k].nullable && f[k].minimum === 0 && f[k].maximum === 120000 && f[k].unit === "ms");
}

const costly = new Set(["cpu.benchmark","cpu.multithread","network.bulk","disk.temporary"]);
const normal = new Set(["system.read","network.https","network.icmp",trinet.permission,tcpRoute.permission,"network.stun","network.smtp",...costly]);
export function permissionProfile(item) {
  const {version, permissions, descriptor_sha256 = null} = item;
  // A capability outside the ordinary sandbox must never be labelled
  // ordinary. This classification grants nothing: unknowns still fail
  // descriptor validation, and optional actions have a separate gate.
  return {version, descriptor_sha256, tier:permissions.every(p => normal.has(p)) ? "normal" : "advanced",
    high_cost:permissions.some(p => costly.has(p)), optional:allowsSummary(item) ? [sshSummary.action] : []};
}

// JSON.parse has already validated syntax, but discards repeated object
// members and turns 1.0 into 1. Check the original tokens before accepting
// parameters or a generic response. Only declared number columns may use
// floating-point literals in a plugin_result -> report -> results[] row.
// Automation settings permit a decimal only at config.rule.value.
export function strictTokens(raw, fields, automation=false) {
  const stack = [];
  let key;
  for (const [token] of raw.matchAll(/"(?:[^"\\]|\\.)*"(?:\s*:)?|[{}]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    if (token === "{") stack.push({key,seen:new Set()});
    else if (token === "}") stack.pop();
    else if (token.endsWith(":")) {
      key = JSON.parse(token.slice(0, -1));
      const keys = stack.at(-1)?.seen;
      if (!keys || keys.has(key)) return false;
      keys.add(key);
    } else if (token[0] !== '"' && /[.eE]/.test(token) &&
               !(stack.length === 3 && fields?.[key]?.type === "number") &&
               !(automation && stack.length===3 && stack[1].key==="config" && stack[2].key==="rule" && key==="value")) return false;
  }
  return true;
}

export async function readPluginBody(request, {automation=false}={}) {
  // Settings include the entire bounded parameter set plus the user policy.
  const limit = automation ? 8192 : 4096;
  if (!/^application\/json\b/i.test(request.headers.get("content-type") || "") ||
      Number(request.headers.get("content-length")) > limit || !request.body) return null;
  try {
    const reader = request.body.getReader(), bytes = new Uint8Array(limit);
    let size = 0;
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      if (size + value.length > bytes.length) {
        await reader.cancel();
        return null;
      }
      bytes.set(value, size);
      size += value.length;
    }
    const raw = new TextDecoder("utf-8", {fatal:true, ignoreBOM:true}).decode(bytes.subarray(0, size));
    const data = JSON.parse(raw);
    return strictTokens(raw,undefined,automation) ? data : null;
  } catch { return null; }
}

export function normalizeParameters(params = {}, { parameters, id, version }) {
  if (!only(params, Object.keys(parameters))) return null;
  const result = {};
  for (const [key, spec] of Object.entries(parameters)) {
    if (!["enum", "enum_list", "integer"].includes(spec.type)) return null;
    const v = Object.hasOwn(params, key) ? params[key] : spec.default;
    if (spec.type === "enum" && !spec.choices.includes(v)) return null;
    if (spec.type === "integer" && !int(v, spec.minimum, spec.maximum)) return null;
    if (spec.type === "enum_list" && (!Array.isArray(v) || !v.length || v.length > spec.choices.length
      || new Set(v).size !== v.length || v.some(s => !spec.choices.includes(s)))) return null;
    result[key] = v;
  }
  if (id === regionSpeedID && !regionAllocation(result)) return null;
  if (id === benchmark.id && version === benchmark.deepVersion &&
      ((result.cpu_threads > 1 && !result.items.includes("cpu")) ||
       (result.memory_mode === "deep" && !result.items.includes("memory")))) return null;
  return new TextEncoder().encode(JSON.stringify(result)).length <= 4096 ? result : null;
}

function validValue(field, value) {
  if (value === null) return field.nullable === true;
  switch (field.type) {
    case "enum": return field.choices.includes(value);
    case "string": return printable(value, field.max_length);
    case "boolean": return typeof value === "boolean";
    case "integer": return int(value, field.minimum, field.maximum);
    case "number": return numeric(value) && field.minimum <= value && value <= field.maximum;
    default: return false;
  }
}

export function validGenericRows(spec, rows, params) {
  const { fields, row_key, coverage } = spec;
  const selected = coverage && params?.[coverage.parameter];
  if (!int(rows.length, spec.min_rows, spec.max_rows) ||
      (coverage && (!Array.isArray(selected) || selected.length !== rows.length))) return false;
  const columns = Object.entries(fields);
  const seen = new Set();
  return rows.every((row, i) => {
    if (!row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).length !== columns.length ||
        !columns.every(([k, f]) => Object.hasOwn(row, k) && validValue(f, row[k]))) return false;
    const key = JSON.stringify(row_key.map(k => row[k]));
    if (seen.has(key)) return false;
    seen.add(key);
    return !coverage || String(row[coverage.field]) === selected[i];
  });
}

function validField([key, field]) {
  if (!validKey(key) || !printable(field.label, 64) || !field.label ||
      (field.nullable !== undefined && typeof field.nullable !== "boolean")) return false;
  const base = ["type","label","nullable"];
  switch (field.type) {
    case "enum": return only(field,[...base,"choices"]) && unique(field.choices, 64, validToken);
    case "string": return only(field,[...base,"max_length"]) && int(field.max_length, 1, 256);
    case "boolean": return only(field,base);
    case "integer":
    case "number": {
      const valid = field.type === "integer" ? Number.isSafeInteger : numeric;
      return only(field,[...base,"minimum","maximum","unit"]) &&
        (field.unit === undefined || ["ms","s","min","bytes","pct","count"].includes(field.unit)) &&
        valid(field.minimum) && valid(field.maximum) && field.minimum <= field.maximum;
    }
    default: return false;
  }
}

function validReporting({ report, views, parameters }) {
  const { fields, row_key: keys, coverage, min_rows: min, max_rows: max } = report;
  const has = key => validKey(key) && Object.hasOwn(fields, key);
  const measure = key => has(key) && ["number", "integer"].includes(fields[key].type);
  const columns = Object.entries(fields);
  if (!only(report,["row_key","fields","min_rows","max_rows","coverage"]) ||
      !int(max, 1, 512) || !int(min, 0, max) || !int(columns.length, 1, 32) ||
      !columns.every(validField) || !unique(keys, 4, k => has(k) && !fields[k].nullable &&
        ["string","integer","enum"].includes(fields[k].type))) return false;
  if (coverage !== undefined) {
    if (!only(coverage,["parameter","field"]) || !validKey(coverage.parameter)) return false;
    const param = parameters[coverage.parameter], field = fields[keys[0]];
    if (keys.length !== 1 || keys[0] !== coverage.field || param?.type !== "enum_list" ||
        min > 1 || param.choices.length > max || !param.choices.every(token => field.type === "integer"
          ? /^(0|[1-9]\d*)$/.test(token) && validValue(field, Number(token))
          : validValue(field, token))) return false;
  }
  return Array.isArray(views) && views.length <= 8 && views.some(v => v.type === "table") &&
    views.every(v => {
      switch (v.type) {
        case "table": return only(v,["type","columns"]) && unique(v.columns, 32, has);
        case "metric": return only(v,["type","field"]) && measure(v.field);
        case "chart": return only(v,["type","style","x","y"]) &&
          ["line","bar"].includes(v.style) && keys.length === 1 && keys[0] === v.x && measure(v.y);
        case "status": {
          const field = fields[v.field];
          const known = value => field.choices.includes(value);
          return only(v,["type","field","positive","negative"]) &&
            has(v.field) && field.type === "enum" && unique(v.positive, 64, known) &&
            unique(v.negative, 64, value => known(value) && !v.positive.includes(value));
        }
        default: return false;
      }
    });
}

function supportsIcmp(version) {
  if (typeof version !== "string" || !/^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/.test(version)) return false;
  const [major, minor] = version.split(".").map(Number);
  return major > 0 || minor >= 6;
}

// Fail closed at startup for unsupported permissions, budgets, mappings and
// views, even when a build step was accidentally skipped.
export function genericManifest(doc) {
  const { standard_version, manifest, descriptor_sha256, metadata, report, views } = doc;
  const item = { ...manifest, standard_version, descriptor_sha256, metadata, report, views };
  const { limits: l, parameters, permissions, artifacts } = item;
  const measured = item.id === benchmark.id;
  if (measured || item.id===regionSpeedID) item.cost = doc.cost;
  if (standard_version !== "1.1" || !isDigest(descriptor_sha256) ||
      Object.keys(doc).some(k => !["standard_version","manifest","descriptor_sha256","metadata","report","views","cost"].includes(k)) ||
      Object.keys(manifest).some(k => !["manifest_version","schema_version","id","name","version","category",
        "permissions","parameters","limits","cache_ttl_sec","artifacts"].includes(k)) ||
      !only(metadata,["author","icon","description","min_agent_version"]) ||
      !only(l,["timeout_sec","memory_mib","stdout_bytes","stderr_bytes","min_interval_sec",
        ...(item.id===regionSpeedID && item.version==="0.2.0" ? ["community_min_interval_sec"] : [])]) ||
      !only(artifacts,["linux-x86_64","linux-aarch64","macos-aarch64"]) ||
      !Object.values(artifacts).every(a => only(a,["bytes","sha256","signature"])) ||
      !printable(item.name, 64) || !item.name || !printable(metadata.author, 64) || !metadata.author ||
      !printable(metadata.description, 240) || !metadata.description ||
      !["activity","network","globe","cpu","hard-drive","server","gauge","puzzle"].includes(metadata.icon) ||
      !Array.isArray(permissions) ||
      (ipMatrix(item) && !reviewedIPQuality(item,sameStructure)) ||
      (measured ? !reviewedBenchmark(item) :
        item.id === regionSpeedID ? !reviewedRegionSpeed(item,sameStructure) :
        item.id === tcpRoute.id ? Object.hasOwn(doc,"cost") || !reviewedTcpRoute(item) :
        item.id === mailcheckID ? Object.hasOwn(doc,"cost") || !reviewedMailcheck(item,sameStructure) :
        item.id === netdiagID ? Object.hasOwn(doc,"cost") || !reviewedNetdiag(item,sameStructure) :
        item.id === trinet.id ? Object.hasOwn(doc,"cost") || !reviewedTrinet(item) :
        Object.hasOwn(doc,"cost") || !["network","system"].includes(item.category) ||
        permissions.some(p => !["system.read","network.https","network.icmp"].includes(p))) ||
      (permissions.includes("network.icmp") && (permissions.length !== 1 || item.category !== "network" ||
        !supportsIcmp(metadata.min_agent_version))) ||
      new Set(permissions).size !== permissions.length || !int(l.timeout_sec, 1, 360) ||
      !int(l.min_interval_sec, 1, 86400) || !int(l.stdout_bytes, 1, 65536) || !int(l.stderr_bytes, 1, 4096) ||
      !int(l.memory_mib, 1, 40) || !int(item.cache_ttl_sec, 0, 86400) ||
      !parameters || typeof parameters !== "object" || Array.isArray(parameters) ||
      !Object.entries(parameters).every(([key, p]) => validKey(key) &&
        !["version","help","json","pretty","list"].includes(key) &&
        (p.type === "integer" ? only(p,["type","minimum","maximum","default"]) &&
          int(p.minimum, 0, 2147483647) && int(p.maximum, p.minimum, 2147483647)
          : only(p,["type","choices","default"]) && ["enum","enum_list"].includes(p.type) &&
            unique(p.choices, 64, validToken))) ||
      !validReporting(item)) throw new Error("Invalid generic plugin descriptor: " + item.id);
  return item;
}
