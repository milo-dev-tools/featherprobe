// Run with node tests/plugin-preview.mjs. This loopback-only UI fixture is
// outside public/ and uses no Worker secrets, terminal, Agent or live checks.
import { agentRelease } from "../src/releases.js";
import { createServer } from "node:http";
import { readFile, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { WebSocketServer } from "ws";
import media from "../../plugins/media/manifest.json" with { type:"json" };
import loadSample from "../../plugins/load/report.example.json" with { type:"json" };
import ipSample from "../../plugins/ipquality/report.example.json" with { type:"json" };
import traceSample from "../../plugins/trace/report.example.json" with { type:"json" };
import backtraceSample from "../../plugins/backtrace/report.example.json" with { type:"json" };
import {benchmarkPlan} from "../src/benchmark-confirmations.js";
import benchmarkDraft from "../../plugins/benchmark/plugin.draft.json" with { type:"json" };
import benchmarkSample from "../../plugins/benchmark/report.example.json" with { type:"json" };
import { catalog, normalize, validReport, PluginStore } from "../src/plugins.js";
import { genericManifest, permissionProfile, validGenericRows } from "../src/plugin-contract.js";
import { ReportShares } from "../src/report-shares.js";
import { ruleOptions } from "../src/plugin-alert-rules.js";

const overview = process.argv.includes("--atlas");
const port = Number(process.env.PORT || (overview ? 17858 : 8795));
const host = "127.0.0.1:" + port;
const origin = "http://" + host;
const root = fileURLToPath(new URL("../public/", import.meta.url));
const assets = new Set(["index.html","mark.svg","favicon.ico","apple-touch-icon.png","setup.js","setup.css","dashboard.js","dashboard.css","globe.js","vendor/earth.js","style.css","workspace.css","app.js","project.js","project.css","telegram.js","telegram.css","audit.js","audit.css",
  "plugins.js","plugins.css","plugin-store.js","plugin-store.css","plugin-report.js","plugin-automation.js","plugin-runner.js","plugin-runner.css",
  "report-sharing.js","share.html","share.js","share.css","report-orbit.svg","capsules.css",
  "plugin-icons.js","plugin-icons.css",...["media","load","trace","backtrace","benchmark","docker","security","ipquality"].map(id=>"plugins/"+id+"/icon.svg"),"vendor/panel-icons.svg","vendor/inter-latin.woff2","vendor/uplot.min.js",
  "vendor/uplot.min.css","vendor/xterm.css","vendor/xterm.js","vendor/addon-fit.js","vendor/qrcode.js"]);
const mime = {html:"text/html",js:"text/javascript",css:"text/css",svg:"image/svg+xml",ico:"image/x-icon",png:"image/png",woff2:"font/woff2"};

// Dummy artifact metadata exercises the signed-package UI. No binary is served.
const pkg = bytes => ({bytes, sha256:"0".repeat(64), signature:"0".repeat(128)});
const choice = (...choices) => ({type:"enum", choices, default:choices[0]});
const multiple = (...choices) => ({type:"enum_list", choices, default:choices});
const count = (minimum, maximum, value) => ({type:"integer", minimum, maximum, default:value});
function fixture(slug, name, category, permission, parameters, ttl, seconds, memory) {
  return { manifest_version:1, id:"nodepulse-" + slug, name, version:"0.2.0", schema_version:1, category,
    permissions:[permission], parameters, cache_ttl_sec:ttl,
    limits:{ timeout_sec:seconds, memory_mib:memory, min_interval_sec:5, stdout_bytes:65536, stderr_bytes:4096 },
    artifacts:{"linux-x86_64":pkg(912384),"linux-aarch64":pkg(806912)} };
}
const ipInfo = fixture("ip-info","查看出口 IP、网络运营商与地区信息。","network","network.https",
  {ip:choice("both","4","6"), timeout:count(1,10,5)},86400,20,16);
const network = fixture("network","对比不同地区的 HTTPS 延迟和连接成功率。","network","network.https",
  {targets:multiple("tokyo","singapore","frankfurt"), attempts:count(1,5,3)},300,45,24);
const system = fixture("system","查看 CPU、内存与磁盘的使用快照。","system","system.read",
  {metrics:multiple("cpu","memory","disk")},15,5,8);
const benchmark = genericManifest({...benchmarkDraft,descriptor_sha256:"b".repeat(64),
  manifest:{...benchmarkDraft.manifest,artifacts:{"linux-x86_64":pkg(512384),"linux-aarch64":pkg(406912)}}});
const published = (await catalog().json()).plugins;
const load = published.find(p => p.id === "nodepulse-load");
const trace = published.find(p => p.id === traceSample.plugin);
const backtrace = published.find(p => p.id === backtraceSample.plugin);
const ipQuality = published.find(p => p.id === ipSample.plugin);
const plugins = [media, load, trace, backtrace, ipInfo, network, system, benchmark, ipQuality];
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
  server("hk","香港 · HK-01","阿里云",53,69,61,3.84,[installed(media,false),installed(load),installed(backtrace),installed(system),installed(ipQuality)]),
  server("us","洛杉矶 · US-01","CloudCone",26,35,45,.23),
  server("de","法兰克福 · DE-01","Hetzner",12,43,37,1.16,
    [installed(trace),installed(backtrace),installed(benchmark),{...installed(network),version:"0.1.0",update_available:true}]),
  server("kr","首尔 · KR-01","Oracle Cloud",0,0,0,0,[installed(media,false)]),
];
for (const node of nodes.filter(n => n.id === "de" || n.id === "jp")) {
  node.hello.agent_version = "0.12.0";
  node.hello.capabilities.push("plugin_benchmark_v1");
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
  if (plugin === trace) return traceResults(params);
  if (plugin === backtrace) return backtraceResults(params);
  if (plugin === ipQuality) return ipSample.results;
  if (plugin === load) return params.processes === "top" ? loadSample.results :
    loadSample.results.filter(r => !r.rank).map(r =>
      ["visible","truncated"].includes(r.kind) ? {...r,value:null} : r);
  if (plugin === ipInfo) return families(params).map(ip => ({ip_version:ip, country:node.net.country,
    address:ip === 4 ? node.net.ip : "2001:db8::1", provider:node.net.as_org}));
  if (plugin === network) return params.targets.map((target,i) => ({target, attempts:params.attempts,
    success_pct:100, latency_ms:[23,72,194][i]}));
  if (plugin === system) return params.metrics.map(metric => ({metric, used_pct:Math.round({
    cpu:node.latest.cpu_pct, memory:100*node.latest.mem_used/node.latest.mem_total,
    disk:100*node.latest.disk_used/node.latest.disk_total}[metric])}));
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
  return params.services.flatMap((service,i) => families(params).map(ip_version => {
    const v6 = ip_version === 6;
    const status = service === "disneyplus" || (v6 && service === "claude") ? "restricted"
      : v6 && service === "prime_video" ? "unknown" : v6 && service === "spotify" ? "network_error" : "reachable";
    const source = status === "reachable" && ({netflix:"request_country",youtube_premium:"page_gl",
      prime_video:"page_locale"})[service] || null;
    return {service, ip_version, status, truncated:false,
      reason:({restricted:"region_error", unknown:"challenge", network_error:"no_address"})[status] ||
        (service === "netflix" ? "title_metadata" : "public_page"),
      region_hint:source ? node.net.country : null, region_source:source,
      http_status:status === "network_error" ? null : status === "restricted" ? 403 : 200,
      elapsed_ms:91+(i*53)%198+(v6 ? 26 : 0)};
  }));
}

// Exercise the real sharing policy and lifecycle against simulated reports.
// The database and link secret live only for this loopback process.
const db = new DatabaseSync(":memory:");
const shareHub = {
  env:{SESSION_SECRET:randomUUID()}, serverRow:id => nodes.find(n => n.id === id),
  ctx:{waitUntil(){}}, wakeBy(){},
  sql:{exec(sql,...args) {
    if (sql.startsWith("CREATE")) return db.exec(sql);
    const stmt = db.prepare(sql);
    if (!/^\s*SELECT|\bRETURNING\b/i.test(sql)) return {rowsWritten:stmt.run(...args).changes};
    const rows = stmt.all(...args);
    return {toArray:() => rows, one:() => rows[0]};
  }},
};
shareHub.plugins = new PluginStore(shareHub);
const shares = new ReportShares(shareHub);
const history = new Map(), busy = new Set(), changes = new Map();
const reviews = new Map(), preferences = new Map();
const keyOf = (node, plugin) => node.id + "/" + plugin.id;
function start(node, plugin, params, initial = false) {
  const key = keyOf(node,plugin);
  const prior = history.get(key);
  const previous = prior?.latest.report ? prior.latest : prior?.previous || null;
  const began = Date.now() - (initial ? 120000 : 0);
  const run = { run_id:randomUUID(), server_id:node.id, plugin:plugin.id, version:plugin.version, schema_version:1,
    ...digest(plugin), params, created_at:began, finished_at:null, status:"running", fresh:false };
  const rows = results(node,plugin,params);
  const duration_ms = plugin === trace ? Math.ceil(rows.reduce((ms,row) => ms + (row.rtt_ms ?? params.timeout_ms),0))
    : plugin === load || plugin === benchmark ? params.seconds*1000 : 3160;
  const complete = () => {
    if (run.finished_at) return;
    const report = {schema_version:1, plugin:plugin.id, version:plugin.version, checked_at_ms:began,
      duration_ms, results:rows};
    if (plugin === benchmark ? !validGenericRows(plugin.report,rows,params) :
        (plugin === media || plugin.standard_version === "1.1") && !validReport(report,params,plugin))
      throw new Error("Invalid preview report for " + plugin.id);
    const expires = plugin === media && report.results.some(r => ["network_error","unknown"].includes(r.status))
      ? 300 : plugin.cache_ttl_sec;
    Object.assign(run,{status:"succeeded", finished_at:began+report.duration_ms, report,
      expires_at:began+report.duration_ms+expires*1000, fresh:expires > 0});
    if (shareHub.plugins.registry.has(plugin.id)) {
      shareHub.sql.exec(`INSERT INTO plugin_runs
        (run_id,server_id,connection,plugin,version,schema_version,params,status,actor,trigger,
         created_at,deadline,finished_at,report,descriptor_sha256)
        VALUES(?,?,'local',?,?,1,?,'succeeded','demo','manual',?,?,?,?,?)`,
        run.run_id,node.id,plugin.id,plugin.version,JSON.stringify(params),began,run.finished_at,
        run.finished_at,JSON.stringify(report),plugin.descriptor_sha256 ?? null);
    }
    busy.delete(node.id);
  };
  history.set(key,{latest:run,previous});
  if (initial) complete();
  else { busy.add(node.id); setTimeout(complete, duration_ms); }
  return run;
}
for (const plugin of [media, ipInfo, network]) start(nodes[0],plugin,normalize({},plugin),true);
start(nodes[2],load,normalize({},load),true);
start(nodes[2],ipQuality,normalize({},ipQuality),true);
start(nodes[4],trace,normalize({},trace),true);
for (const node of [nodes[2],nodes[4]]) start(node,backtrace,normalize({},backtrace),true);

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
    if (!${overview}) document.querySelector('[data-nav="plugins"]').click();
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
  });
  charts.observe(document.getElementById("grid"), {childList:true});
  document.addEventListener("click", event => {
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
    if (get) {
      const file = path === "/" ? "index.html" : path === "/share" ? "share.html" : path.slice(1);
      if (assets.has(file) && await realpath(root + file) === root + file) {
        let data = await readFile(root + file);
        const ext = file.split(".").at(-1);
        if (file === "index.html") data = data.toString()
          .replace('<span id="np-connection">', '<small style="margin-left:auto;font-size:12px;white-space:nowrap;color:var(--link)">本地演示</small><span id="np-connection" style="margin-left:0">')
          .replace("</body>",'<script src="/preview.js"></script></body>');
        return reply(data,200,mime[ext]);
      }
      if (path === "/favicon.ico") return reply("",204,"image/x-icon");
      if (path === "/preview.js") return reply(previewScript,200,"text/javascript");
      if (path === "/api/overview") return reply({now:Date.now(),points:sample?.history() || []});
      if (path === "/api/project") return reply({status:sample?"ok":"off",panel:"0.1.0",now:Date.now(),entries:sample?.ads||[]});
      if (path === "/api/me") return reply({logged_in:true});
      if (path === "/api/servers") return reply({servers:nodes, agent_release:agentRelease, groups:[...new Set(nodes.map(n => n.group).filter(Boolean))]});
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
    const match = /^\/api\/servers\/([a-z]{2}|srv_demo\d{3})\/(history|plugins\/(nodepulse-[a-z-]+)\/(?:manage|automation)|plugin-runs)(?:\/([a-f0-9-]+)(\/cancel)?)?$/.exec(path);
    const node = match && nodes.find(n => n.id === match[1]);
    if (!node || (!get && req.method !== "POST")) return fail();
    if (get && match[2] === "history") return reply({points:trend(node)});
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
    const plugin = find(match[3] || searchParams.get("plugin") || body.plugin || media.id);
    if (!plugin) return fail("plugin_not_found");
    const key = keyOf(node,plugin);
    if (match[2].endsWith("/automation") && !match[4]) {
      // Loopback preview only. Never schedule jobs or deliver anything.
      const can_schedule = !permissionProfile(plugin).high_cost;
      const saved = preferences.get(key);
      if (!get) {
        if (body.revision !== (saved?.revision ?? null)) return fail("conflict",409);
        if (!body.config || (body.config.schedule && !can_schedule)) return fail("invalid_params",400);
        preferences.set(key,{config:body.config,revision:randomUUID()});
      }
      return reply({preview:true,version:plugin.version,descriptor_sha256:plugin.descriptor_sha256 ?? null,
        channels:{telegram:true,webhook:true},can_schedule,min_interval_min:5,
        rule_options:plugin === media || plugin.report ? ruleOptions(plugin) : {status:false,fields:[],selectors:[]},
        config:{enabled:false,channels:[],events:[],cooldown_min:30,rule:null,schedule:false,interval_min:60,params:null},
        revision:null,...preferences.get(key)});
    }
    const historyItem = history.get(key);
    const run = historyItem?.latest;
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
    if (plugin === benchmark && !node.hello.capabilities.includes("plugin_benchmark_v1")) return fail("benchmark_unsupported",409);
    if (busy.has(node.id)) return fail("busy",409);
    const entry = node.hello.plugins.find(p => p.id === plugin.id);
    if (match[3]) {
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
    if (plugin === benchmark) {
      const now = Math.floor(Date.now()/1000);
      if (body.confirmation === "prepare") {
        const review = {confirmation_id:randomUUID(),expires_at:now+60,...benchmarkPlan(node,plugin,params)};
        reviews.set(key,review);
        return reply(review);
      }
      const review = reviews.get(key);
      if (!review || review.confirmation_id !== body.confirmation_id) return fail("confirmation_required",409);
      reviews.delete(key);
      if (body.confirm === false) return reply({cancelled:true});
      if (now >= review.expires_at) return fail("confirmation_expired",409);
      if (body.confirm !== true || JSON.stringify(params) !== JSON.stringify(review.params))
        return fail("confirmation_invalid",409);
    }
    if (!body.refresh && run?.fresh && run.expires_at > Date.now() &&
        JSON.stringify(run.params) === JSON.stringify(params)) return reply({...run,cached:true});
    return reply(start(node,plugin,params),202);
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
