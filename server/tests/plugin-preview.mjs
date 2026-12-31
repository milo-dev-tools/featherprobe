// Run with node tests/plugin-preview.mjs. This loopback-only UI fixture is
// outside public/ and uses no Worker secrets, terminal, Agent or live checks.
import { agentRelease } from "../src/releases.js";
import { evaluateHealth } from "../public/health.js";
import { forestStatus } from "../src/forest-growth.js";
import { dailyMeter, meterSummary, validateSettings } from "../src/traffic-meter.js";
import { createServer } from "node:http";
import { readFile, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { WebSocketServer } from "ws";
import media from "../../plugins/media/manifest.json" with { type:"json" };
import mediaSample from "../../plugins/media/next/report.example.json" with {type:"json"};
import loadSample from "../../plugins/load/next/report.example.json" with { type:"json" };
import ipSample from "../../plugins/ipquality/next/report.example.json" with { type:"json" };
import traceSample from "../../plugins/trace/report.example.json" with { type:"json" };
import backtraceSample from "../../plugins/backtrace/report.example.json" with { type:"json" };
import {benchmarkPlan} from "../src/benchmark-confirmations.js";
import benchmarkSample from "../../plugins/benchmark/previous/report.example.json" with { type:"json" };
import { normalize, validReport, PluginStore } from "../src/plugins.js";
import { permissionProfile, validGenericRows } from "../src/plugin-contract.js";
import { ReportShares } from "../src/report-shares.js";
import { ruleOptions } from "../src/plugin-alert-rules.js";

// Exercise the real sharing policy and lifecycle against simulated reports.
// The database and link secret live only for this loopback process.
const db = new DatabaseSync(":memory:");
const shareHub = {
  env:{SESSION_SECRET:randomUUID()}, serverRow:id => nodes.find(n => n.id === id),
  ctx:{waitUntil(){},storage:{transactionSync:fn=>fn()}}, wakeBy(){},
  sql:{exec(sql,...args) {
    if (sql.startsWith("CREATE")) return db.exec(sql);
    const stmt = db.prepare(sql);
    if (!/^\s*SELECT|\bRETURNING\b/i.test(sql)) return {rowsWritten:stmt.run(...args).changes};
    const rows = stmt.all(...args);
    return {toArray:() => rows, one:() => rows[0]};
  }},
};
shareHub.plugins = new PluginStore(shareHub);

// Bind simulations to the bundled descriptors. The test modules provide
// result rows only. A same-version draft cannot replace a signed release.
const released = slug => {
  const item = shareHub.plugins.registry.get("featherprobe-"+slug);
  if (!item) throw Error("Missing bundled fixture: " + slug);
  return item;
};

// Checkup combines only the local, synthetic fixtures. No live plugin runs,
// installations or remote catalog changes are possible in this process.
const checkup = process.argv.includes("--checkup");
const selected = flag => checkup || process.argv.includes(flag);
const mailFixture = selected("--mailcheck") ? await import("./mailcheck-fixture.mjs") : null;
const mailcheck = mailFixture && released("mailcheck");
const diagnosis = selected("--netdiag") ? await import("./netdiag-fixture.mjs") : null;
const netdiag = diagnosis && released("netdiag");
const speed = selected("--regionspeed") ? await import("./regionspeed-fixture.mjs") : null;
// This preview simulates an existing Agent 0.13 installation with seven targets.
const regional = speed && [...shareHub.plugins.previous.values()].find(
  p => p.id === speed.manifest.id && p.version === speed.manifest.version);
if (speed && !regional) throw Error("Missing bundled RegionSpeed 0.1.0 fixture");
const mediaEvidence = selected("--media-evidence");
const ipQuality = selected("--ipquality") ? await import("./ipquality-fixture.mjs") : null;
const installDiagnostics = process.argv.includes("--install-diagnostics");
const overview = process.argv.includes("--atlas");
const deep = selected("--benchmark-deep");
const advanced = deep ? await import("./benchmark-deep-fixture.mjs") : process.argv.includes("--benchmark-advanced") ? await import("./benchmark-advanced-fixture.mjs") : null;
const routes = selected("--tcproute") ? await import("./tcproute-fixture.mjs") : null;
const tcpRoute = routes && released("tcproute");
const port = Number(process.env.PORT || (checkup ? 8812 : mailcheck ? 8813 : netdiag ? 8811 : speed ? 8810 : mediaEvidence ? 8804 : ipQuality ? 8803 : deep ? 8802 : installDiagnostics ? 8801 : overview ? 17858 : routes ? 8798 : advanced ? 8797 : 8795));
const host = "127.0.0.1:" + port;
const origin = "http://" + host;
const root = fileURLToPath(new URL("../public/", import.meta.url));
const assets = new Set(["index.html","mark.svg","favicon.ico","apple-touch-icon.png","setup.js","setup.css","dashboard.js","dashboard.css","globe.js","vendor/earth.js","style.css","workspace.css","preferences-layout.css","node-panel.css","action-confirm.js","daily-traffic.js","app.js","project.js","project.css","telegram.js","telegram.css","uninstall.js","audit.js","audit.css",
  "plugins.js","plugins.css","briefs.js","briefs.css","plugin-store.js","plugin-store.css","plugin-report.js","plugin-automation.js","plugin-runner.js","plugin-runner.css",
  "checkup.js","checkup.css","checkup-export.js","checkup-report.js","renewals.js","renewals.css","renewal-calendar.js",
  "health.js","health-ui.js","health.css",
  "wall-preferences.css","wall-preferences.js","forest.css","forest-art.js","forest-birds.js","install-stats.js",
  "report-sharing.js","share.html","share.js","share.css","wall.html","wall.js","report-orbit.svg","capsules.css","benchmark.css","ipquality.css","glass-theme.css",
  "plugin-icons.js","plugin-icons.css",...["media","load","trace","backtrace","benchmark","docker","security","ipquality"].map(id=>"plugins/"+id+"/icon.svg"),"vendor/panel-icons.svg","vendor/inter-latin.woff2","vendor/uplot.min.js",
  "vendor/uplot.min.css","vendor/xterm.css","vendor/xterm.js","vendor/addon-fit.js","vendor/qrcode.js"]);
const mime = {html:"text/html",js:"text/javascript",css:"text/css",svg:"image/svg+xml",ico:"image/x-icon",png:"image/png",woff2:"font/woff2"};

// Dummy artifact metadata exercises the signed-package UI. No binary is served.
const pkg = bytes => ({bytes, sha256:"0".repeat(64), signature:"0".repeat(128)});
const choice = (...choices) => ({type:"enum", choices, default:choices[0]});
const multiple = (...choices) => ({type:"enum_list", choices, default:choices});
const count = (minimum, maximum, value) => ({type:"integer", minimum, maximum, default:value});
function fixture(slug, name, category, permission, parameters, ttl, seconds, memory) {
  return { manifest_version:1, id:"featherprobe-" + slug, name, version:"0.2.0", schema_version:1, category,
    permissions:[permission], parameters, cache_ttl_sec:ttl,
    limits:{ timeout_sec:seconds, memory_mib:memory, min_interval_sec:5, stdout_bytes:65536, stderr_bytes:4096 },
    artifacts:{"linux-x86_64":pkg(912384),"linux-aarch64":pkg(806912)} };
}
const ipInfo = ipQuality ? released("ipquality") : fixture("ip-info","查看出口 IP、网络运营商与地区信息。","network","network.https",
  {ip:choice("both","4","6"), timeout:count(1,10,5)},86400,20,16);
const network = fixture("network","对比不同地区的 HTTPS 延迟和连接成功率。","network","network.https",
  {targets:multiple("tokyo","singapore","frankfurt"), attempts:count(1,5,3)},300,45,24);
const system = fixture("system","查看 CPU、内存与磁盘的使用快照。","system","system.read",
  {metrics:multiple("cpu","memory","disk")},15,5,8);
// The 0.2 and 0.3 walkthroughs exercise the old network and random-I/O
// interfaces separately. The latter never shipped and has a test-only issuer.
const priorBenchmark = [...shareHub.plugins.previous.values()].find(p=>p.id==="featherprobe-benchmark" && p.version==="0.2.0");
const benchmark = deep ? released("benchmark") : advanced?.manifest ?? priorBenchmark;
if (advanced && !deep) {
  shareHub.plugins.registry.set(benchmark.id,priorBenchmark);
  shareHub.plugins.accept([advanced]);
  if (released("benchmark") !== benchmark) throw Error("Benchmark preview rejected");
}
const trinet = selected("--trinet") && released("trinet");
const trinetSample = trinet && (await import("../../plugins/trinet/report.example.json",{with:{type:"json"}})).default;
const diagnostics = selected("--diagnostics") ? await import("./diagnostics-fixture.mjs") : null;
const load = released("load");
const trace = released("trace");
const backtrace = released("backtrace");
const publishedIpQuality = ipQuality ? null : released("ipquality");
const docker = released("docker");
const security = released("security");
const dockerSample = checkup && (await import("../../plugins/docker/report.example.json",{with:{type:"json"}})).default;
const securitySample = checkup && (await import("../../plugins/security/report.example.json",{with:{type:"json"}})).default;
const plugins = [media, load, trace, backtrace, ipInfo, ...(checkup ? [docker,security] : [network,system]), benchmark];
if (publishedIpQuality) plugins.push(publishedIpQuality);
if (mailcheck) plugins.unshift(mailcheck);
if (netdiag) plugins.unshift(netdiag);
if (regional) plugins.unshift(regional);
if (trinet) plugins.unshift(trinet);
if (routes) plugins.unshift(tcpRoute);
const find = id => plugins.find(p => p.id === id);
const digest = p => p.descriptor_sha256 ? {descriptor_sha256:p.descriptor_sha256} : {};
const installed = (p, enabled = true) => ({id:p.id, version:p.version, schema_version:1, enabled,...digest(p)});
const mib = 1024 ** 2;
function server(id, name, provider, cpu, ram, disk, rate, entries = []) {
  const online = id !== "kr", legacy = id === "us", arm = ["sg","de","kr"].includes(id);
  const at = Date.now() - (online ? cpu * 1000 : 7200000);
  return {id, name, online, last_seen:at, group:"", terminal_enabled:false,
    net:{country:id.toUpperCase(), as_org:provider, ip:"192.0.2." + (cpu+1)},
    hello:{hostname:name.split(" · ")[1].toLowerCase(), os:"Debian 12", cpu_cores:2, arch:arm ? "aarch64" : "x86_64",
      agent_version:legacy ? "0.2.1" : "0.7.0", plugins:entries, plugins_reported_at:at,
      capabilities:legacy ? ["plugins_v1"] : ["plugins_v1","plugin_manage_v1","plugin_install_v1","plugin_generic_v1"]},
    latest:online ? {ts:at, cpu_pct:cpu, mem_used:ram/100*2048*mib, mem_total:2048*mib,
      disk_used:disk/100*40960*mib, disk_total:40960*mib, net_rx_bps:rate*mib, net_tx_bps:rate*mib/4,
      load1:cpu/100, uptime_sec:(cpu+8)*86400, latency_ms:cpu+11} : null};
}
const nodes = [
  server("jp","东京 · JP-01","Vultr",31,42,48,.62,[installed(media),installed(ipInfo),installed(network)]),
  server("sg","新加坡 · SG-02","DigitalOcean",18,37,40,1.27),
  server("hk","香港 · HK-01","阿里云",53,69,61,3.84,[installed(media,false),installed(load),installed(backtrace),installed(system),...(publishedIpQuality ? [installed(publishedIpQuality)] : [])]),
  server("us","洛杉矶 · US-01","CloudCone",26,35,45,.23),
  server("de","法兰克福 · DE-01","Hetzner",12,43,37,1.16,
    [installed(trace),installed(backtrace),installed(benchmark),{...installed(network),version:"0.1.0",update_available:true}]),
  server("kr","首尔 · KR-01","Oracle Cloud",0,0,0,0,[installed(media,false)]),
];
for (const node of nodes.filter(n => n.id === "de" || n.id === "jp")) {
  node.hello.agent_version = "0.12.0";
  node.hello.capabilities.push("plugin_benchmark_v1");
}
if (checkup) {
  for (const node of nodes) {
    node.name += "（模拟）";
    node.hello.plugins = node.hello.plugins.filter(p => find(p.id));
  }
  nodes[0].hello.agent_version = "0.13.0";
  nodes[0].hello.plugins = plugins.map(p => installed(p));
  nodes[1].hello.agent_version = "0.13.0";
  nodes[1].hello.plugins.push(installed(load),installed(docker),installed(netdiag,false));
  nodes[4].hello.agent_version = "0.13.0";
  nodes[4].hello.plugins.push(installed(ipInfo),installed(tcpRoute));
} else {
  if (ipQuality) {
    for (const i of [0,1,2,4]) {
      nodes[i].name += "（模拟）";
      if (i) nodes[i].hello.plugins.push(installed(ipInfo));
    }
  }
  if (mailcheck) {
    nodes[0].name += "（模拟）";
    nodes[0].hello.agent_version = "0.13.0";
    nodes[0].hello.plugins.push(installed(mailcheck));
  }
  if (netdiag) {
    nodes[0].name += "（模拟）";
    nodes[0].hello.agent_version = "0.13.0";
    nodes[0].hello.plugins.push(installed(netdiag));
  }
  if (regional) {
    nodes[0].name += "（模拟）";
    nodes[0].hello.agent_version = "0.13.0";
    nodes[0].hello.plugins.push(installed(regional));
  }
  if (mediaEvidence) nodes[0].name += "（模拟）";
  if (trinet) {
    nodes[0].name += "（模拟）";
    nodes[0].hello.agent_version = "0.13.0";
    nodes[0].hello.plugins.push(installed(trinet));
  }
  if (diagnostics) {
    for (const i of [0,2,4]) {
      nodes[i].name += "（模拟）";
      if (i !== 2) nodes[i].hello.plugins.push(installed(load));
    }
    nodes[2].hello.agent_version = "0.12.0";
    nodes[2].hello.capabilities.push("plugin_benchmark_v1");
    nodes[2].hello.plugins.push(installed(benchmark));
  }
  if (advanced) {
    for (const node of [nodes[2],nodes[4]]) {
      node.hello.agent_version = "0.13.0";
      if (!diagnostics) node.name += "（模拟）";
    }
    if (!diagnostics) {
      nodes[2].hello.capabilities.push("plugin_benchmark_v1");
      nodes[2].hello.plugins.push(installed(benchmark));
    }
  }
  if (routes) {
    const node = nodes[4];
    node.hello.agent_version = "0.13.0";
    if (!advanced && !diagnostics) node.name += "（模拟）";
    node.hello.plugins.push(installed(tcpRoute));
  }
}
// This mode models different VPS download paths. Only the simulation's
// inventory changes. No packages are served and no upstream requests are made.
const updateFailures = new Map();
if (installDiagnostics) {
  const raw = await readFile(new URL("../public/plugins/load/0.1.0/plugin.json",import.meta.url));
  const previous = {...JSON.parse(raw).manifest,descriptor_sha256:createHash("sha256").update(raw).digest("hex")};
  nodes.splice(5,1,server("fr","巴黎 · FR-01","OVH",19,29,22,.7),
    server("gb","伦敦 · GB-01","Vultr",27,33,46,.98),
    server("au","悉尼 · AU-01","Vultr",12,36,34,.45));
  const scenarios = {
    jp:["更新重试","0.13.0","cdn_tls"],
    sg:["当前版本",agentRelease.version],
    hk:["签名校验","0.13.0","signature_invalid"],
    us:["Agent 过旧","0.2.1"],
    de:["受限网络","0.13.0","github_forbidden"],
    fr:["架构不支持","0.13.0"],
    gb:["旧版下载","0.7.0","download_failed"],
    au:["首次安装","0.13.0"],
  };
  for (const n of nodes) {
    const [label,version,failure] = scenarios[n.id];
    n.name += "（模拟）";
    n.group = label;
    n.hello.agent_version = version;
    if (n.id === "fr") n.hello.arch = "riscv64";
    n.hello.plugins = n.hello.plugins.filter(p=>p.id !== load.id);
    if (failure || n.id === "sg")
      n.hello.plugins.push({...installed(previous),update_available:true});
    if (failure) updateFailures.set(n.id,failure);
  }
}
// Optional fleet for testing search, paging, and routing with duplicate names.
// Each node has its own mutable inventory and can be managed in the demo.
const fleetSize = Number(process.env.PREVIEW_NODES || (overview ? 16 : nodes.length));
if (!Number.isInteger(fleetSize) || fleetSize < nodes.length || fleetSize > 254)
  throw new Error("PREVIEW_NODES requires an integer from 6 to 254");
const templates = nodes.slice();
while (nodes.length < fleetSize) {
  const i = nodes.length;
  const duplicate = i === 6 || i === 7;
  const base = templates[duplicate ? 2 : i % templates.length];
  const node = structuredClone(base);
  const suffix = String(i+1).padStart(3,"0");
  node.id = "srv_demo" + suffix;
  node.name = duplicate ? "香港 · 边缘网关" : base.name.split("-")[0] + "-" + suffix;
  node.group = ["生产环境","测试环境","备份节点"][i % 3];
  node.hello.hostname = base.id + "-" + suffix;
  node.net.ip = "198.51.100." + (i+1);
  nodes.push(node);
}
const sample=overview ? (await import("./atlas-fixture.mjs")).sampleDashboard(nodes) : null;
// This loopback fixture starts with a visible forest. A real Hub defaults to private.
let wallEnabled = true;
const forestStart = Date.now();
const stableHours = [984,264,79,0.5,9,433,177,1020,117,380,2,841,740,45,558,200];
const simulatedTraffic = new Map();
// Local walkthrough only. Give each choice a synthetic pre-existing week
// so the user can compare interfaces without waiting for a day to elapse.
function simulateTraffic(node, settings = {interface:null,offset_minutes:480}) {
  const now = Date.now(), day = 86_400_000;
  function ledger(minutes, share) {
    const today = now - (now + minutes * 60_000) % day;
    const scale = (1 + nodes.indexOf(node) / 5) * 2 ** 30 * share;
    const days = [[9,3],[6.1,1.2],[18.5,9.7],[7.54,3.1],[10.7,8.12],[14.34,6.25],[4.2,1.84]]
      .map(([rx,tx],i) => {
        const start = today - (6 - i) * day;
        return [start,Math.round(rx * scale),Math.round(tx * scale),start,i === 1,[]];
      });
    if (!node.online) days.pop();
    return { days, point: [node.online ? now : today - 1] };
  }
  const state = {...ledger(480,1),names:"eth0,docker0",route:0};
  if (settings.interface || settings.offset_minutes !== 480) {
    const share = settings.interface === "eth0" ? 0.8 : settings.interface === "docker0" ? 0.2 : 1;
    state.custom = {...settings,ledger:ledger(settings.offset_minutes,share)};
  }
  simulatedTraffic.set(node.id,state);
  node.traffic = meterSummary(state,null,now);
  return {daily_traffic:dailyMeter(state,now),traffic:node.traffic};
}
if (overview) nodes.forEach(node=>simulateTraffic(node));
function trend(node) {
  if (!node.online) return [];
  const {cpu_pct, ts} = node.latest;
  return Array.from({length:40}, (_,i) => {
    const t = (39-i)*(0.18+cpu_pct/160);
    return {...node.latest, ts:ts-(39-i)*300000,
      cpu_pct:cpu_pct + 5*Math.sin(t) + 3*Math.sin(t*3.7) + 2*Math.sin(t*12)};
  });
}
const families = p => p.ip === "both" ? [4,6] : [Number(p.ip)];
function traceResults({target,ip,max_hops,timeout_ms}) {
  const destination = {
    cloudflare:{"4":"1.1.1.1","6":"2606:4700:4700::1111"},
    google:{"4":"8.8.8.8","6":"2001:4860:4860::8888"},
    alidns:{"4":"223.5.5.5","6":"2400:3200::1"},
  }[target][ip];
  return traceSample.results.slice(0,max_hops).map(row => {
    if (row.status === "reached") return {...row,destination,address:destination};
    // The sample's missing hop has a simulated late reply. No packets leave this fixture.
    const rtt_ms = row.rtt_ms ?? 900;
    if (rtt_ms > timeout_ms) return {...row,destination,status:"timeout",address:null,rtt_ms:null};
    const address = ip === "6" ? "2001:db8::" + row.hop : row.address ?? "192.0.2." + row.hop;
    return {...row,destination,address,rtt_ms,status:"hop"};
  });
}
function backtraceResults({targets,max_hops,timeout_ms}) {
  // Replay only the selected routes, in selection order. A late response
  // must not leak the address or route classification into the summary.
  return targets.flatMap(target => backtraceSample.results
    .filter(row => row.target === target && row.hop <= max_hops)
    .map(row => row.rtt_ms > timeout_ms
      ? {...row,status:"timeout",address:null,rtt_ms:null,asn:null,country:null,line:"unknown"}
      : row));
}
function results(node, plugin, params) {
  if (plugin === docker) return dockerSample.results.filter(row=>params.detail==="full" || row.kind!=="container");
  if (plugin === security) return securitySample.results.map(row=>{
    const result={...row};
    if (row.kind==="ssh_failed") result.label=params.hours+"h";
    if (row.detail) result.detail=row.detail.replace("24h",params.hours+"h");
    if (params.detail==="full") {
      if (row.kind==="ssh_sources") result.detail="独立来源 IP 数；明细为完整来源";
      if (row.kind==="ssh_top") result.label=row.label.replace(".0/24",".1");
    }
    return result;
  });
  if (plugin===mailcheck) return mailFixture.mailRows(params);
  if (plugin===netdiag) return diagnosis.netdiagRows(params);
  if (plugin===regional) return speed.regionRows(params,{mixed:true});
  if (plugin === media) return params.services.flatMap(service=>families(params).map(ip=>
    structuredClone(mediaSample.results.find(row=>row.service===service && row.ip_version===ip))));
  if (plugin === tcpRoute) return routes.routeRows(params);
  if (plugin === trinet) {
    const {regions,carriers,ip,samples} = params;
    return regions.flatMap((region,i) => carriers.map((carrier,j) => {
      const sample = trinetSample.results.find(r=>r.region===region && r.carrier===carrier);
      if (sample && ip === "4" && samples === 3) return sample;
      const value = (i*11 + j*13)%87 + 14;
      return {region,carrier,ip,status:"ok",attempts:samples,successful:samples,timeouts:0,refused:0,unreachable:0,
        median_ms:value,min_ms:value-1,max_ms:value+1,jitter_ms:1};
    }));
  }
  if (plugin === trace) return traceResults(params);
  if (plugin === backtrace) return backtraceResults(params);
  if (plugin === publishedIpQuality) return ipSample.results;
  if (plugin === load) {
    const rows = (diagnostics?.sample ?? loadSample).results;
    const changes = {disk_sample_ms:1000*params.seconds+1};
    if (diagnostics) {
      if (node.id === "jp") Object.assign(changes,{read_mib_s:null,write_mib_s:null,disk_state:2,psi_state:3,cpu_psi:0.25});
      if (node.id === "de") Object.assign(changes,{read_mib_s:0.000244,write_mib_s:2.75,psi_state:0,cpu_psi:0,mem_psi:0,io_psi:0});
    }
    if (params.processes === "summary") Object.assign(changes,{visible:null,truncated:null});
    return rows.filter(r=>!r.rank || params.processes === "top").map(r =>
      Object.hasOwn(changes,r.kind) ? {...r,value:changes[r.kind]} : r);
  }
  if (ipQuality && plugin === ipInfo) return ipQuality.ipRows(["jp","sg","hk","de"].includes(node.id) ? node.id : "jp");
  if (plugin === ipInfo) return families(params).map(ip => ({ip_version:ip, country:node.net.country,
    address:ip === 4 ? node.net.ip : "2001:db8::1", provider:node.net.as_org}));
  if (plugin === network) return params.targets.map((target,i) => ({target, attempts:params.attempts,
    success_pct:100, latency_ms:[23,72,194][i]}));
  if (plugin === system) return params.metrics.map(metric => ({metric, used_pct:Math.round({
    cpu:node.latest.cpu_pct, memory:100*node.latest.mem_used/node.latest.mem_total,
    disk:100*node.latest.disk_used/node.latest.disk_total}[metric])}));
  if (plugin === benchmark && advanced) return advanced.benchmarkRows(params,{tmpfs:node.id==="hk",refused:deep && node.id==="hk"});
  if (plugin === benchmark) {
    const hardware = params.items.filter(item => item !== "network").length;
    return benchmarkSample.results.flatMap(row => {
      const item = row.kind.split("_")[0];
      if (row.rank) return params.items.includes("network") ? [row] : [];
      const skipped = {...row,status:"unavailable",value:null,note:"not_selected"};
      if (row.kind === "total_score") return !hardware ? skipped :
        hardware < 3 ? {...row,status:"partial",note:"模拟数据"} : row;
      if (row.kind === "cores" || row.kind === "mem_total_mib") return row;
      if (!params.items.includes(["cpu","memory","disk"].includes(item) ? item : "network")) return skipped;
      if (row.kind === "disk_file_mib") return {...row,value:params.disk_mib};
      if (row.kind === "ip_version") return {...row,value:params.ip === "6" ? 6 : 4};
      if (row.kind.endsWith("_bytes")) return {...row,value:params.network_mib*mib/2};
      return row;
    });
  }
  throw new Error("No preview sample for " + plugin.id);
}

const shares = new ReportShares(shareHub);
const history = new Map(), busy = new Set(), changes = new Map();
const reviews = new Map(), preferences = new Map();
const keyOf = (node, plugin) => node.id + "/" + plugin.id;
function start(node, plugin, params, initial = false, baseline = false) {
  const key = keyOf(node,plugin);
  const prior = history.get(key);
  const previous = prior?.latest.report ? prior.latest : prior?.previous || null;
  const age = baseline ? 3600000 : plugin === mailcheck ? 360000 : plugin === netdiag ? 180000 : (advanced && plugin === benchmark || plugin === regional) ? 720000 : plugin === tcpRoute ? 360000 : 120000;
  const began = Date.now() - (initial ? age : 0);
  const run = { run_id:randomUUID(), server_id:node.id, plugin:plugin.id, version:plugin.version, schema_version:1,
    ...digest(plugin), params, created_at:began, finished_at:null, status:"running", fresh:false };
  const rows = results(node,plugin,params);
  // Feed a simulated earlier report through the same private history path.
  // One round is inconclusive for ICMP. Both TCP rounds confirm the CU change.
  if (baseline) for (const [i,r] of rows.entries()) {
    if (plugin === tcpRoute && r.target === "bj_cu" && [4,5].includes(r.hop))
      rows[i] = {...r,asn:4837,line:"cu4837",country:"CN",address:"219.158.36.161"};
    if (plugin === backtrace && r.target === "bj_ct" && r.hop === 3)
      rows[i] = {...r,asn:4809,line:"cn2",address:"1.81.92.1"};
  }
  const duration_ms = plugin === trace ? Math.ceil(rows.reduce((ms,row) => ms + (row.rtt_ms ?? params.timeout_ms),0))
    : plugin === docker ? params.seconds*1000+12
    : plugin === security ? securitySample.duration_ms
    : ipQuality && plugin === ipInfo ? ipQuality.sample.duration_ms
    : plugin === mailcheck ? 1520
    : plugin === netdiag ? (params.checks.every(k=>k==="local") ? 10 : 1820)
    : plugin === regional ? rows.reduce((sum,r)=>sum+r.elapsed_ms,30)
    : plugin === tcpRoute ? routes.sample.duration_ms
    : plugin === trinet ? trinetSample.duration_ms
    : plugin === load ? params.seconds*1000+18
    : deep && plugin === benchmark ? Math.max(1,
        (params.items.includes("cpu") ? params.cpu_threads > 1 ? 2 : 1 : 0) * params.seconds * 1000 +
        (params.items.includes("memory") ? params.memory_mode === "deep" ? 4 : 1 : 0) * params.seconds * 1000 +
        (params.items.includes("disk") ? 760 : 0) + (params.items.includes("network") ? 2400 : 0))
    : plugin === benchmark ? params.seconds*1000 : mediaSample.duration_ms;
  const complete = () => {
    if (run.finished_at) return;
    if (checkup && process.env.CHECKUP_FAIL===plugin.id) {
      Object.assign(run,{status:"failed",code:"plugin_failed",finished_at:Date.now()});
      busy.delete(node.id);
      return;
    }
    const report = {schema_version:1, plugin:plugin.id, version:plugin.version, checked_at_ms:began,
      duration_ms, results:rows};
    if (plugin === benchmark && !advanced ? !validGenericRows(plugin.report,rows,params) :
        (plugin === media || plugin.standard_version === "1.1") && !validReport(report,params,plugin))
      throw new Error("Invalid preview report for " + plugin.id);
    const expires = plugin === media && report.results.some(r => ["network_error","unknown"].includes(r.status))
      ? 300 : plugin.cache_ttl_sec;
    const finished = checkup ? Date.now() : began+report.duration_ms;
    Object.assign(run,{status:"succeeded", finished_at:finished, report,
      expires_at:finished+expires*1000, fresh:expires > 0});
    if (shareHub.plugins.registry.has(plugin.id)) {
      shareHub.sql.exec(`INSERT INTO plugin_runs
        (run_id,server_id,connection,plugin,version,schema_version,params,status,actor,trigger,
         created_at,deadline,finished_at,report,descriptor_sha256)
        VALUES(?,?,'local',?,?,1,?,'succeeded','demo','manual',?,?,?,?,?)`,
        run.run_id,node.id,plugin.id,plugin.version,JSON.stringify(params),began,run.finished_at,
        run.finished_at,JSON.stringify(report),plugin.descriptor_sha256 ?? null);
      if (routes && (plugin === tcpRoute || plugin === backtrace))
        run.route_changes = shareHub.plugins.routeHistory.record(run,report,began-7*86400000);
    }
    busy.delete(node.id);
  };
  history.set(key,{latest:run,previous});
  if (initial) complete();
  else {
    busy.add(node.id);
    // Keep the measured sample times, but accelerate the local queue.
    setTimeout(complete,checkup ? 300 : plugin===regional ? Math.min(1800,duration_ms) : duration_ms);
  }
  return run;
}
if (!checkup) {
  for (const plugin of [media, ipInfo, network]) start(nodes[0],plugin,normalize({},plugin),true);
  if (routes) {
    for (const plugin of [tcpRoute,backtrace]) start(nodes[4],plugin,normalize({},plugin),true,true);
    start(nodes[4],tcpRoute,normalize({},tcpRoute),true);
  }
  if (ipQuality) for (const i of [1,2,4]) start(nodes[i],ipInfo,{},true);
  else start(nodes[2],publishedIpQuality,normalize({},publishedIpQuality),true);
  if (advanced) for (const i of [2,4]) start(nodes[i],benchmark,normalize({disk_mode:"both",...(deep && {cpu_threads:4,memory_mode:"deep"})},benchmark),true);
  if (mailcheck) start(nodes[0],mailcheck,normalize(mailFixture.allParams,mailcheck),true);
  if (netdiag) start(nodes[0],netdiag,normalize(diagnosis.allParams,netdiag),true);
  if (regional) start(nodes[0],regional,normalize(speed.allParams,regional),true);
  if (trinet) start(nodes[0],trinet,normalize({},trinet),true);
  if (!installDiagnostics) start(nodes[2],load,normalize({},load),true);
  if (diagnostics) for (const i of [0,4]) start(nodes[i],load,normalize({},load),true);
  start(nodes[4],trace,normalize({},trace),true);
  for (const node of [nodes[2],nodes[4]]) start(node,backtrace,normalize({},backtrace),true);
}

const ws = new WebSocketServer({noServer:true, maxPayload:1024});
function broadcast(msg) {
  for (const client of ws.clients) if (client.readyState === 1) client.send(JSON.stringify(msg));
}
function change(node, plugin, action, entry) {
  const key = keyOf(node,plugin);
  const job = {action, request_id:randomUUID(), status:"pending"};
  changes.set(key,job);
  busy.add(node.id);
  setTimeout(() => {
    const failure = plugin === load && action === "update" && updateFailures.get(node.id);
    if (failure) {
      // The first manual retry fails on JP, then a fresh retry succeeds.
      if (node.id === "jp") updateFailures.delete(node.id);
      job.status = "failed";
      job.code = failure === "signature_invalid" ? "verification_failed" : "download_failed";
      if (failure !== "download_failed") job.diagnostic = failure;
      job.retained_version = entry.version;
      busy.delete(node.id);
      return;
    }
    const list = node.hello.plugins;
    if (action === "install") list.push(installed(plugin,false));
    if (action === "update") list.splice(list.indexOf(entry),1,installed(plugin,entry.enabled));
    if (action === "uninstall") list.splice(list.indexOf(entry),1);
    if (action === "enable" || action === "disable") entry.enabled = action === "enable";
    const record = history.get(key);
    if (record) record.latest.fresh = false;
    node.hello.plugins_reported_at = Date.now();
    busy.delete(node.id);
    job.status = "succeeded";
    broadcast({ type:"plugins_updated", server_id:node.id, hello:node.hello, request_id:job.request_id, action });
  },action === "install" || action === "update" ? 900 : 340);
  return job;
}

const sparks = Object.fromEntries(nodes.map(n => [n.id,trend(n).map(m => [m.ts/1000,m.cpu_pct])]));
const previewScript = `
(() => {
  const demo = document.getElementById("app-view");
  function openStore() {
    if (demo.classList.contains("hidden")) return;
    watch.disconnect();
    if (${checkup}) {
      const showCheckup = () => {
        if (!state.servers.has("jp") || !pluginDirectory.size) return requestAnimationFrame(showCheckup);
        openCheckup("jp");
      };
      showCheckup();
      return;
    }
    if (${!!(mailcheck || netdiag || regional || mediaEvidence || ipQuality || installDiagnostics || trinet || diagnostics || advanced || routes)}) {
      const server = "${routes || advanced ? "de" : diagnostics ? "hk" : "jp"}";
      const ready = new MutationObserver(() => {
        if (!state.servers.has(server) || !document.querySelector("#ps-list article")) return;
        ready.disconnect();
        if (${installDiagnostics}) {
          const {plugins,agent_version,arch} = state.servers.get(server).hello;
          if (plugins.some(p=>p.id === "featherprobe-load" && p.version === "0.1.0")) {
            pluginChanges.set(changeKey(server,"featherprobe-load"),{action:"update",pending:false,
              error:"更新失败",code:"download_failed",diagnostic:"cdn_tls",retained_version:"0.1.0",
              from_version:"0.1.0",version:pluginDirectory.get("featherprobe-load").version,agent_version,arch,from_enabled:true,
              from_descriptor:plugins.find(p=>p.id === "featherprobe-load").descriptor_sha256,
              descriptor:pluginDirectory.get("featherprobe-load").descriptor_sha256});
          }
          openPluginStore(server,"featherprobe-load");
          return;
        }
        openPluginRunner(server,"${mailcheck ? mailcheck.id : netdiag ? netdiag.id : regional ? regional.id : mediaEvidence ? "featherprobe-media" : ipQuality ? "featherprobe-ipquality" : routes ? "featherprobe-tcproute" : advanced ? "featherprobe-benchmark" : diagnostics ? "featherprobe-load" : "featherprobe-trinet"}");
        if (${!!(mailcheck || netdiag || regional || mediaEvidence || ipQuality || diagnostics)}) {
          const report = new MutationObserver(() => {
            if (!document.querySelector("#pr-output ${mailcheck ? ".pr-mailcheck" : netdiag ? ".pr-netdiag" : regional ? ".pr-region-speed" : mediaEvidence ? ".pr-results" : ipQuality ? ".iq-report" : ".pr-diagnostics"}")) return;
            report.disconnect();
            document.getElementById("pr-report-tab").click();
          });
          report.observe(demo,{childList:true,subtree:true});
        }
      });
      ready.observe(demo, {childList:true, subtree:true});
    }
    if (!${overview} || ${!!(mailcheck || netdiag || regional || mediaEvidence || ipQuality || installDiagnostics || trinet || diagnostics || advanced || routes)}) document.querySelector('[data-nav="plugins"]').click();
  }
  const watch = new MutationObserver(openStore);
  watch.observe(demo, {attributes:true, attributeFilter:["class"]});
  openStore();
  const charts = new MutationObserver(() => {
    if (!state.servers.size) return;
    charts.disconnect();
    const data = ${JSON.stringify(sparks)};
    for (const node of state.servers.values()) node.spark = data[node.id];
    syncSparks();
    // Fixed links for local walkthroughs. No node or action comes from the URL.
    if (!${overview}) return;
    const scene = new URLSearchParams(location.search).get("demo");
    if (scene === "traffic") {
      document.querySelector('[data-nav="servers"]').click();
      openDetail("jp").then(() => {
        if (state.detailId !== "jp") return;
        const box = document.getElementById("daily-traffic");
        box.open = true;
        document.getElementById("daily-toggle").click();
        box.scrollIntoView({block:"start"});
      });
    } else if (scene === "inspection") {
      document.querySelector('[data-nav="servers"]').click();
      openDetail("hk","plugins");
    } else if (scene === "handoff") {
      const alerts = document.getElementById("alerts-list");
      const ready = new MutationObserver(() => {
        const button = alerts.querySelector('[data-brief-alert="2"]');
        if (!button) return;
        ready.disconnect();
        button.click();
      });
      ready.observe(alerts,{childList:true});
      document.querySelector('[data-nav="alerts"]').click();
    }
  });
  charts.observe(document.getElementById("grid"), {childList:true});
  document.addEventListener("click", event => {
    if (${overview} && event.target.closest('[data-nav="settings"]')) {
      event.preventDefault(); event.stopImmediatePropagation();
      prefReturnFocus = event.target.closest('[data-nav="settings"]');
      setMobileSidebar(false);
      document.getElementById("settings-modal").classList.remove("hidden");
      choosePreferences("panel");
      return;
    }
    if (event.target.closest("#settings-modal") && event.target.closest("a,button,input,select") &&
        !event.target.closest("#wall-preferences,#settings-tab-panel,[data-close]")) {
      event.preventDefault(); event.stopImmediatePropagation();
      toast("本地演示仅支持修改公开状态墙开关");
      return;
    }
    if (event.target.closest('[data-nav="terminal"],[data-nav="audit"],[data-nav="settings"],#logout-btn,#add-btn,#d-delete,[data-detail-tab="terminal"],[data-detail-tab="settings"]')) {
      event.preventDefault(); event.stopImmediatePropagation();
      toast("本地演示仅提供监控预览和模拟插件操作");
    }
  },true);
})();
`;

const http = createServer(async (req, res) => {
  res.setHeader("X-Content-Type-Options","nosniff");
  res.setHeader("Cache-Control","no-store");
  res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws://" + host + "; frame-ancestors 'none'; object-src 'none'; base-uri 'none'");
  const reply = (data, status=200, type="application/json") => {
    res.writeHead(status, {"Content-Type":type + "; charset=utf-8"});
    res.end(type === "application/json" ? JSON.stringify(data) : data);
  };
  const fail = (error="not_found",status=404) => reply({error},status);
  if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)) return fail("forbidden",403);
  try {
    const {pathname:path, searchParams} = new URL(req.url, origin);
    const get = req.method === "GET";
    const wallPage = /^\/wall(?:\/|\.html)?$/.test(path);
    if (wallPage || path === "/api/public/wall") {
      if (!wallEnabled) return fail();
      if (req.method === "HEAD") return reply("",200,wallPage ? "text/html" : "application/json");
    }
    if (path === "/api/settings/wall") {
      if (req.method === "PUT") {
        if (req.headers.origin !== origin) return fail("forbidden",403);
        if (req.headers["content-type"]?.split(";")[0] !== "application/json")
          return fail("invalid_wall_settings",400);
        let raw = "";
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 4096) return fail("invalid_wall_settings",400);
        }
        const body = JSON.parse(raw);
        if (typeof body?.enabled !== "boolean" || Object.keys(body).length !== 1)
          return fail("invalid_wall_settings",400);
        if (body.enabled !== wallEnabled) {
          wallEnabled = body.enabled;
          broadcast({type:"wall_updated",enabled:wallEnabled});
        }
      } else if (!get) return fail();
      return reply({enabled:wallEnabled});
    }
    if (req.method === "POST" && path === "/api/agent-release/check")
      return reply({agent_release:{...agentRelease,source:"bundled",status:"off"}});
    if (get) {
      const file = path === "/" ? "index.html" : path === "/share" ? "share.html" : wallPage ? "wall.html" : path.slice(1);
      if (assets.has(file) && await realpath(root + file) === root + file) {
        let data = await readFile(root + file);
        const ext = file.split(".").at(-1);
        if (file === "index.html") data = data.toString()
          .replace('<span id="np-connection">', '<small style="margin-left:auto;font-size:12px;white-space:nowrap;color:var(--link)">本地演示</small><span id="np-connection" style="margin-left:0">')
          .replace("</body>",'<script defer src="/preview.js"></script></body>');
        return reply(data,200,mime[ext]);
      }
      if (path === "/favicon.ico") return reply("",204,"image/x-icon");
      if (path === "/preview.js") return reply(previewScript,200,"text/javascript");
      if (path === "/api/overview") return reply({now:Date.now(),points:sample?.history() || []});
      if (path === "/api/project") return reply({status:sample?"ok":"off",panel:"0.1.0",now:Date.now(),entries:sample?.ads||[]});
      if (path === "/api/me") return reply({logged_in:true});
      if (overview && path === "/api/settings/reporting") return reply({seconds:5});
      if (path === "/api/servers") return reply({servers:nodes, agent_release:agentRelease, groups:[...new Set(nodes.map(n => n.group).filter(Boolean))]});
      if (path === "/api/public/wall") {
        const maskIp = (ip) => {
          const parts = String(ip || "").split(".");
          return parts.length === 4 ? `${parts[0]}.${parts[1]}.x.x` : "";
        };
        const now = Date.now();
        const wallServers = nodes.map((n, i) => {
          const m = n.latest;
          const mem = m ? m.mem_used / m.mem_total * 100 : 0;
          const disk = m ? m.disk_used / m.disk_total * 100 : 0;
          const alert = !n.online || (!!m && ((m.cpu_pct || 0) > 85 || mem > 85 || disk > 85)) ||
            !!sample?.alerts.some(a => a.server_id === n.id && a.status === "active");
          const health_score = evaluateHealth(n).score;
          const {growing} = forestStatus(n, alert, health_score, now, [0,now]);
          const stable_seconds = stableHours[i % stableHours.length] * 3600 +
            (growing ? Math.floor((now-forestStart)/1000) : 0);
          return {
            name:n.name, group:n.group || "", online:n.online, alert,
            health_score, stable_seconds, growing,
            city:n.net?.city || "", country:n.net?.country || "", org:n.net?.as_org || "",
            ip_masked:maskIp(n.net?.ip), os:n.hello?.os || "", cores:n.hello?.cpu_cores || 0,
            mem_total:m?.mem_total || 0, latest:m || null,
            spark:trend(n).slice(-48).map(p => [p.ts,p.cpu_pct]),
          };
        });
        const online = wallServers.filter(s => s.online);
        const avg = xs => xs.length ? Math.round(xs.reduce((a,b)=>a+b,0)/xs.length) : null;
        return reply({
          generated_at:now, refresh_seconds:20,
          summary:{
            total:wallServers.length, online:online.length,
            alert:wallServers.filter(s=>s.alert).length,
            offline:wallServers.length-online.length,
            cpu:avg(online.map(s=>s.latest?.cpu_pct).filter(Number.isFinite)),
            mem:avg(online.map(s=>s.latest ? s.latest.mem_used/s.latest.mem_total*100 : null).filter(Number.isFinite)),
          },
          servers:wallServers,
        });
      }
      if (path === "/api/plugins") return reply({plugins,supported:plugins.map(p => p.id),
        permission_profiles:Object.fromEntries(plugins.map(p=>[p.id,permissionProfile(p)]))});
      if (path === "/api/alerts") return reply({alerts:sample?.alerts || [],active_count:sample?.alerts.length || 0});
    }
    const share = /^\/api\/servers\/([\w-]+)\/plugin-shares(?:\/([\w-]+))?$/.exec(path);
    if (share || path === "/api/public/plugin-report") {
      const request = new Request(origin + req.url,{method:req.method,headers:req.headers,
        ...(req.method === "POST" ? {body:req,duplex:"half"} : {})});
      const response = share ? await shares.manage(request,share[1],share[2]) : await shares.read(request);
      return reply(await response.json(),response.status);
    }
    const match = /^\/api\/servers\/([a-z]{2}|srv_demo\d{3})\/(history|traffic|plugins\/(featherprobe-[a-z-]+)\/(?:manage|automation)|plugin-runs)(?:\/([a-f0-9-]+)(\/cancel)?)?$/.exec(path);
    const node = match && nodes.find(n => n.id === match[1]);
    if (!node || (match[2] === "traffic" ? (!overview || match[4] || req.method !== "PUT") : (!get && req.method !== "POST"))) return fail();
    if (get && match[2] === "history") {
      const now = Date.now(), state = simulatedTraffic.get(node.id);
      const data = searchParams.get("traffic") === "daily"
        ? {daily_traffic:dailyMeter(state,now)} : {};
      if (!data.daily_traffic || searchParams.has("hours")) data.points = trend(node);
      return reply(data);
    }
    let body = {};
    if (!get) {
      if (req.headers.origin !== origin) return fail("forbidden",403);
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 4096) return fail("invalid_params",400);
      }
      body = JSON.parse(raw);
    }
    if (match[2] === "traffic") {
      const error = validateSettings(body,simulatedTraffic.get(node.id));
      return error ? fail(error,400) : reply(simulateTraffic(node,body));
    }
    // The Hub accepts run IDs with or without an explicit plugin filter.
    const byId = !match[3] && match[4] && [...history.values()].flatMap(h=>[h.latest,h.previous])
      .find(r=>r?.server_id===node.id && r.run_id===match[4]);
    const plugin = find(match[3] || searchParams.get("plugin") || body.plugin || byId?.plugin || media.id);
    if (!plugin) return fail("plugin_not_found");
    const key = keyOf(node,plugin);
    if (match[2].endsWith("/automation") && !match[4]) {
      // Loopback preview only. Never schedule jobs or deliver anything.
      if (plugin === mailcheck || plugin === netdiag || plugin === trinet || plugin === regional) return fail("schedule_denied",403);
      const can_schedule = plugin !== tcpRoute && !permissionProfile(plugin).high_cost;
      const saved = preferences.get(key);
      if (!get) {
        if (body.revision !== (saved?.revision ?? null)) return fail("conflict",409);
        if (!body.config || (body.config.schedule && !can_schedule)) return fail("invalid_params",400);
        preferences.set(key,{config:body.config,revision:randomUUID()});
      }
      return reply({preview:true,version:plugin.version,descriptor_sha256:plugin.descriptor_sha256 ?? null,
        channels:{telegram:true,webhook:true},can_schedule,min_interval_min:5,
        rule_options:plugin !== tcpRoute && (plugin === media || plugin.report) ? ruleOptions(plugin) : {status:false,fields:[],selectors:[]},
        config:{enabled:false,channels:[],events:[],cooldown_min:30,rule:null,schedule:false,interval_min:60,params:null},
        revision:null,...preferences.get(key)});
    }
    const historyItem = history.get(key);
    const run = byId?.plugin===plugin.id ? byId : historyItem?.latest;
    if (get) {
      if (match[3]) {
        const task = changes.get(key);
        return task && task.request_id === match[4] ? reply(task) : fail();
      }
      if (match[4]) return run?.run_id === match[4] ? reply(run) : fail();
      return reply({latest:run || null, previous:run?.report ? null : historyItem?.previous || null});
    }
    if (match[5] && !match[3] && run?.run_id === match[4]) {
      if (!run.finished_at) {
        Object.assign(run,{status:"cancelled",code:"cancelled",finished_at:Date.now()});
        busy.delete(node.id);
      }
      return reply(run);
    }
    if (match[4] || match[2] === "history") return fail();
    if (!node.online) return fail("offline",409);
    if (plugin.standard_version === "1.1" && !node.hello.capabilities.includes("plugin_generic_v1")) return fail("unsupported_version",409);
    if ((plugin === mailcheck || plugin === netdiag || plugin === regional || plugin === trinet || plugin === tcpRoute) && node.hello.agent_version !== "0.13.0") return fail("unsupported_version",409);
    if ((plugin === regional || plugin === benchmark) && !node.hello.capabilities.includes("plugin_benchmark_v1")) return fail("benchmark_unsupported",409);
    if (busy.has(node.id)) {
      // A matching regular run may be followed by a second caller, who
      // never receives the dispatch marker needed for checkup cancellation.
      if (checkup && !match[3] && run && !run.finished_at && plugin!==regional && plugin!==benchmark &&
          JSON.stringify(normalize(body.params,plugin))===JSON.stringify(run.params)) return reply(run,202);
      return fail("busy",409);
    }
    const entry = node.hello.plugins.find(p => p.id === plugin.id);
    if (match[3]) {
      if (installDiagnostics && plugin === load && ["install","update"].includes(body.action)) {
        if (!["x86_64","aarch64"].includes(node.hello.arch)) return fail("unsupported_arch",409);
        if (body.action === "update" && entry?.version === plugin.version) return fail("already_current",409);
      }
      if (!node.hello.capabilities.includes("plugin_manage_v1")) return fail("management_disabled",409);
      if (!["install","update","enable","disable","uninstall"].includes(body.action) ||
          (body.action === "uninstall" && body.confirm !== true)) return fail("invalid_params",400);
      if (entry && body.action === "install") return fail("already_installed",409);
      if (!entry && body.action !== "install") return fail("not_installed",409);
      return reply(change(node,plugin,body.action,entry),202);
    }
    if (!entry?.enabled) return fail(entry ? "disabled" : "not_installed",409);
    if (entry.version !== plugin.version) return fail("unsupported_version",409);
    const params = normalize(body.params, plugin);
    if (!params) return fail("invalid_params",400);
    // Simulate one-use confirmation in memory. The preview never starts a process.
    if (plugin === regional || plugin === benchmark) {
      const now = Math.floor(Date.now()/1000);
      if (body.confirmation === "prepare") {
        if (body.multithread_confirmed !== undefined) return fail("invalid_params",400);
        const review = {confirmation_id:randomUUID(),expires_at:now+60,...benchmarkPlan(node,plugin,params)};
        reviews.set(key,review);
        return reply(review);
      }
      const review = reviews.get(key);
      if (!review || review.confirmation_id !== body.confirmation_id) return fail("confirmation_required",409);
      reviews.delete(key);
      if (body.confirm === false) return reply({cancelled:true});
      if (now >= review.expires_at) return fail("confirmation_expired",409);
      if (review.budget.cpu_threads > 1 ? body.multithread_confirmed !== true : body.multithread_confirmed !== undefined)
        return fail("confirmation_required",409);
      if (body.confirm !== true || JSON.stringify(params) !== JSON.stringify(review.params))
        return fail("confirmation_invalid",409);
    }
    if (!body.refresh && run?.fresh && run.expires_at > Date.now() &&
        JSON.stringify(run.params) === JSON.stringify(params)) return reply({...run,cached:true});
    const started = start(node,plugin,params);
    return reply(checkup ? {...started,started:true} : started,202);
  } catch { return fail("invalid_request",400); }
});
http.on("upgrade", (req,socket,head) => {
  if (req.url !== "/ws/browser" || req.headers.host !== host || req.headers.origin !== origin) return socket.destroy();
  ws.handleUpgrade(req,socket,head, client => {
    client.on("error", () => client.terminate());
    client.on("message",msg => { if (String(msg) === '{"type":"ping"}') client.send('{"type":"pong"}'); });
    client.send(JSON.stringify({type:"snapshot",servers:nodes,agent_release:agentRelease,alerts:sample?.alerts || [],active_alert_count:sample?.alerts.length || 0,term_sessions:[]}));
  });
});
http.listen(port,"127.0.0.1",() => console.log("FeatherProbe 本地演示  " + origin));
