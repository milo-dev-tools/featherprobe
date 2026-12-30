"use strict";

// Only server-registered manifests supply capabilities. Never accept an icon
// URL, script, command or install source from an Agent's hello.
let pluginDirectory = new Map(), previousPlugins = new Map(), catalogRequest, supportedPlugins;
// Only the Hub can attach a permission profile to an exact release. Keep
// profiles out of the signed manifest, listings and Agent inventory.
const pluginProfiles = new WeakMap();
// A null store index means the bundled catalog. An empty Map is a valid
// project snapshot with no listings. Neither replaces the runner's manifests.
let pluginListings = null, pluginListingStatus;
const validPluginID = id => typeof id === "string" && id.length <= 48 && /^featherprobe-[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(id);
// Media signs the executable directly. Only reviewed earlier versions can
// stand in for a descriptor-bound installation or a finished report.
function previousMediaVersion(current,version) {
  const releases = ["0.1.0","0.2.0","0.2.1"];
  const index = releases.indexOf(version);
  return index >= 0 && index < releases.indexOf(current);
}
// Share the Hub's normal five-minute cache. Only an explicit refresh should
// bypass it. A hidden tab resumes with one request when the check is overdue.
const pluginUpdates = (() => {
  let active = false, timer, due;
  function allowed() {
    return active && state.loggedIn && !document.hidden && !pluginMenu &&
      !document.getElementById("plugin-confirm")?.open && !document.getElementById("action-confirm")?.open &&
      (state.view === "overview" || state.view === "servers" ||
        (state.view === "plugins" && pluginStore.canRefresh()));
  }
  function plan() {
    clearTimeout(timer);
    if (active && due && !document.hidden) timer = setTimeout(check,Math.max(0,due - Date.now()));
  }
  function check() {
    if (!active || !state.loggedIn || document.hidden || catalogRequest) return;
    if (!allowed()) return schedule(true);
    return pluginCatalog(false,true).catch(() => {});
  }
  function schedule(retry = false) {
    if (!active) return;
    due = retry || ["failed","stale","legacy"].includes(pluginListingStatus) ? Date.now() + 30000 :
      pluginListingStatus === "ok" ? Date.now() + 300000 : 0;
    plan();
  }
  function start() {
    active = true;
    document.addEventListener("visibilitychange",plan);
  }
  function stop() {
    active = false;
    due = 0;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange",plan);
  }
  return {start,stop,schedule,allowed};
})();

let catalogBackground;
function pluginCatalog(refresh = false, background = false) {
  if (catalogRequest && !refresh) {
    // An interactive open may join a pending background request.
    if (!background) catalogBackground = false;
    return catalogRequest;
  }
  catalogBackground = background;
  let deferred = false;
  const request = api(refresh ? "/api/plugins?refresh=1" : "/api/plugins").then(({plugins,supported,project,previous,permission_profiles,previous_permission_profiles}) => {
    if (!Array.isArray(plugins)) throw new Error("invalid_report");
    const list = plugins.filter(p => validPluginID(p?.id) && p.manifest_version === 1 && p.schema_version === 1);
    if (state.loggedIn && request === catalogRequest) {
      // The user may have opened a detail, confirmation or search meanwhile.
      if (catalogBackground && !pluginUpdates.allowed()) {
        deferred = true;
        return list;
      }
      const listings = Array.isArray(project?.entries) ? project.entries
        .filter(p => validPluginID(p?.id) && pluginAgentAtLeast(p.version,"0.0.0"))
        .sort((a,b) => Number(b.featured === true) - Number(a.featured === true) ||
          a.sort_order - b.sort_order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) : null;
      pluginListings = listings && new Map(listings.map(p => [p.id,p]));
      // Older Workers omitted the entire project object when disconnected.
      pluginListingStatus = project?.reason === "legacy_catalog" ? "legacy" : project?.status ?? "off";
      supportedPlugins = new Set(Array.isArray(supported) ? supported : ["featherprobe-media"]);
      pluginDirectory = new Map(list.map(p => [p.id,p]));
      function bindProfile(p,profile) {
        pluginProfiles.delete(p);
        if (profile && profile.version === p.version && profile.descriptor_sha256 === (p.descriptor_sha256 ?? null) &&
            ["normal","advanced"].includes(profile.tier) && Array.isArray(profile.optional))
          pluginProfiles.set(p,profile);
      }
      for (const p of list) bindProfile(p,permission_profiles?.[p.id]);
      previousPlugins = new Map();
      for (const p of Array.isArray(previous) ? previous : []) {
        const latest = pluginDirectory.get(p?.id);
        if (!latest || p.schema_version !== 1 || p.manifest_version !== 1) continue;
        if (p.id === "featherprobe-media") {
          if (previousMediaVersion(latest.version,p.version) &&
              p.standard_version == null && p.descriptor_sha256 == null)
            previousPlugins.set(p.id+"@"+p.version,p);
        } else if (p.standard_version === "1.1" && /^[a-f0-9]{64}$/.test(p.descriptor_sha256))
          previousPlugins.set(p.descriptor_sha256,p);
      }
      for (const [digest,p] of previousPlugins) bindProfile(p,previous_permission_profiles?.[digest]);
      scheduleRender();
    }
    return list;
  }).catch(error => {
    if (state.loggedIn && request === catalogRequest) {
      pluginListingStatus = "failed";
      scheduleRender();
    }
    throw error;
  }).finally(() => {
    if (request !== catalogRequest) return;
    catalogRequest = null;
    if (!state.loggedIn) return;
    pluginUpdates.schedule(deferred);
    if (typeof projectUI !== "undefined") projectUI.catalogStatus?.();
  });
  return catalogRequest = request;
}

function pluginName(p) {
  if (p.standard_version === "1.1") return p.name;
  return p.id.replace(/^featherprobe-/, "").split("-").map(s =>
    s.length <= 2 ? s.toUpperCase() : s[0].toUpperCase() + s.slice(1)).join(" ");
}
function pluginDescriptionHtml(p, text = p.metadata?.description || p.name) {
  // Keep the signed disclosure in the manifest and allow custom store copy.
  if (p.id === "featherprobe-ipquality" && text === p.metadata?.description) return "";
  if (p.id === "featherprobe-regionspeed" && p.version === "0.2.0" && regionSpeedPlugin(p))
    text = "常规测速可比较就近、全球和国内固定地点，合计 10–100 MiB。社区测速可多选地区，按选择顺序逐区下载，每区 10–100 MiB。协议开销另计。测速点和社区调度服务可见节点出口 IP。";
  return text ? `<p>${esc(text)}</p>` : "";
}
function pluginIcon(name, size = 18) {
  return `<svg aria-hidden="true" class="np-icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><use href="/vendor/panel-icons.svg#i-${esc(name)}"/></svg>`;
}
function pluginLogo(p, size = 40) {
  const listing = pluginListings?.get(p.id);
  if (listing && listing.version === p.version)
    return pluginArtwork.render({...p,category:listing.category ?? p.category},size,listing.icon);
  return pluginArtwork.render(p,size);
}
const pluginPermissions = {
  "network.smtp":"固定服务 SMTP 检测", "network.stun":"固定目标 STUN（UDP）",
  "network.tcp_route":"Agent 代测 TCP 回程", "network.tcp_connect":"固定目标 TCP 建连", "network.https":"出站 HTTPS", "network.icmp":"IPv4 ICMP 探测", "network.bulk":"网络测速", "system.read":"系统只读",
  "cpu.benchmark":"CPU 测试", "cpu.multithread":"多线程测评", "disk.temporary":"临时磁盘读写",
};
function pluginPermissionText(p) {
  return p.permissions.map(k => pluginPermissions[k] || k).join("、") || "无需额外权限";
}

function pluginAccess(p) {
  const profile = pluginProfiles.get(p);
  const advanced = profile?.tier === "advanced" ||
    !!p.permissions?.some(key => !Object.hasOwn(pluginPermissions,key));
  const ssh = !advanced && ((p.id === "featherprobe-load" && ["0.2.0","0.2.1"].includes(p.version)) ||
    (p.id === "featherprobe-security" && p.version === "0.2.0")) &&
    p.standard_version === "1.1" && !!profile?.optional.includes("ssh_summary");
  const highCost = profile?.high_cost === true ||
    !!p.permissions?.some(key => ["cpu.benchmark","cpu.multithread","network.bulk","disk.temporary"].includes(key));
  const label = advanced ? "高级权限" : ssh ? "普通权限 · 可选高级权限" : "普通权限";
  return {label,advanced,ssh,highCost};
}

function pluginAccessBadges(p) {
  const {label,advanced,ssh,highCost} = pluginAccess(p);
  return `<span class="np-access" data-pill="${advanced ? "warning" : ssh ? "accent" : "neutral"}">${label}</span>` +
    (highCost ? '<span class="np-access" data-pill="warning">高消耗</span>' : "");
}

// Only reviewed high-cost releases can use the one-shot budget workflow.
// Unrecognized releases must never fall back to the ordinary runner.
function benchmarkPlugin(p) {
  const legacy = p.version === "0.1.0", deep = p.version === "0.4.0", advanced = deep || p.version === "0.3.0";
  const permissions = ["cpu.benchmark","disk.temporary","system.read"];
  if (!legacy) permissions.push("network.bulk");
  if (deep) permissions.push("cpu.multithread");
  return p.id === "featherprobe-benchmark" && (legacy || p.version === "0.2.0" || advanced) && p.standard_version === "1.1" &&
    p.category === "benchmark" && pluginProfiles.get(p)?.high_cost === true &&
    p.metadata?.min_agent_version === (legacy ? "0.10.0" : advanced ? "0.13.0" : "0.12.0") && p.cache_ttl_sec === 0 &&
    p.cost?.cpu_threads === (deep ? 4 : 1) && p.cost.temporary_bytes === 256 * 1024 ** 2 &&
    Object.keys(p.cost).length === (legacy ? 2 : 3) &&
    p.permissions.length === permissions.length && permissions.every(k => p.permissions.includes(k)) &&
    JSON.stringify(p.parameters?.items?.default) === '["cpu","memory","disk"]' &&
    JSON.stringify(p.parameters.items.choices) === (legacy ? '["cpu","memory","disk"]' : '["cpu","memory","disk","network"]') &&
    (deep ? p.parameters.cpu_threads?.type === "integer" && p.parameters.cpu_threads.default === 1 &&
      p.parameters.cpu_threads.minimum === 1 && p.parameters.cpu_threads.maximum === 4 &&
      p.parameters.memory_mode?.type === "enum" && p.parameters.memory_mode.default === "copy" &&
      JSON.stringify(p.parameters.memory_mode.choices) === '["copy","deep"]' :
      !p.parameters.cpu_threads && !p.parameters.memory_mode) &&
    (advanced ? Object.keys(p.parameters).length === (deep ? 8 : 6) && p.parameters.seconds?.type === "integer" &&
      p.parameters.seconds.minimum === 1 && p.parameters.seconds.maximum === 5 && p.parameters.seconds.default === 2 &&
      p.parameters.disk_mib?.type === "integer" && p.parameters.disk_mib.minimum === 16 &&
      p.parameters.disk_mib.maximum === 256 && p.parameters.disk_mib.default === 64 &&
      p.parameters.disk_mode?.type === "enum" && p.parameters.disk_mode.default === "sequential" &&
      JSON.stringify(p.parameters.disk_mode.choices) === '["sequential","random4k","both"]' : !p.parameters.disk_mode) &&
    (legacy || (p.cost.network_bytes === 500 * 1024 ** 2 && p.parameters.network_mib?.minimum === 10 &&
      p.parameters.network_mib.maximum === 500 && p.parameters.network_mib.default === 10 &&
      p.parameters.ip?.default === "auto" && JSON.stringify(p.parameters.ip.choices) === '["auto","4","6"]'));
}

const regionSpeedPoolNotice = "社区测速可多选，按勾选顺序逐区进行 IPv4 下载。常规与社区地点分开测。调度服务和社区测速点均可见节点出口 IP。";
function regionSpeedPlugin(p) {
  const community = p.version === "0.2.0";
  const targets = ["cloudflare","tokyo","frankfurt","los_angeles","cn_north","cn_east","cn_south"];
  if (community) targets.push("community_hk","community_tokyo","community_sg","community_la","community_fra","community_uk",
    "community_us","community_fi");
  if (p.id !== "featherprobe-regionspeed" || p.name !== "分地区测速" || (!community && p.version !== "0.1.0") || p.standard_version !== "1.1" ||
      p.category !== "network" || p.metadata?.min_agent_version !== (community ? "0.16.0" : "0.13.0") || p.metadata.author !== "FeatherProbe" ||
      pluginProfiles.get(p)?.tier !== "normal" || pluginProfiles.get(p).high_cost !== true ||
      p.permissions?.length !== 1 || p.permissions[0] !== "network.bulk" || p.cache_ttl_sec !== 0) return false;
  const {cost,parameters:spec,limits} = p;
  const choice = (key,options,initial) => spec[key]?.type === "enum" &&
    JSON.stringify(spec[key].choices) === JSON.stringify(options) && spec[key].default === initial;
  return cost?.network_bytes === 100*1024**2 && Object.keys(cost).length === 1 &&
    limits?.min_interval_sec === 600 && limits.memory_mib === 32 && limits.timeout_sec === 90 &&
    (community ? limits.community_min_interval_sec === 0 : !Object.hasOwn(limits,"community_min_interval_sec")) &&
    Object.keys(limits).length === (community ? 6 : 5) &&
    limits.stdout_bytes === 16384 && limits.stderr_bytes === 1024 &&
    Object.keys(spec || {}).length === 4 && spec.targets?.type === "enum_list" &&
    JSON.stringify(spec.targets.choices) === JSON.stringify(targets) &&
    JSON.stringify(spec.targets.default) === '["cloudflare"]' &&
    choice("direction",["both","download","upload"],"both") && choice("ip",["auto","4","6"],"auto") &&
    spec.network_mib?.type === "integer" && spec.network_mib.minimum === 10 &&
    spec.network_mib.maximum === 100 && spec.network_mib.default === 10;
}

// SMTP is limited to the reviewed service list. DNS and reputation are opt-in.
function mailcheckPlugin(p) {
  if (p.id !== "featherprobe-mailcheck" || p.name !== "邮件可用性" || p.version !== "0.1.0" ||
      p.manifest_version !== 1 || p.schema_version !== 1 ||
      p.standard_version !== "1.1" || p.category !== "network" || p.metadata?.min_agent_version !== "0.13.0" ||
      p.metadata.author !== "FeatherProbe" || p.cache_ttl_sec !== 300 || Object.hasOwn(p,"cost")) return false;
  const profile = pluginProfiles.get(p);
  const {parameters:spec,limits} = p;
  return profile?.tier === "normal" && profile.high_cost === false &&
    JSON.stringify(p.permissions) === '["network.https","network.smtp"]' &&
    limits?.min_interval_sec === 300 && limits.timeout_sec === 60 && limits.memory_mib === 32 &&
    limits.stdout_bytes === 16384 && limits.stderr_bytes === 1024 &&
    Object.keys(spec || {}).length === 2 && spec.checks?.type === "enum_list" &&
    JSON.stringify(spec.checks.choices) === '["smtp","dns","reputation"]' && JSON.stringify(spec.checks.default) === '["smtp"]' &&
    spec.ip?.type === "enum" && JSON.stringify(spec.ip.choices) === '["4","6","both"]' && spec.ip.default === "4";
}

const mailcheckNotice = "默认只读取 Microsoft 365 和 Gmail 的 SMTP 欢迎语，不登录、不发信。可选通过 ipify 获取出口 IP，再向 Google 公共 DNS 查询反向解析，或向 ipto 查询一般信誉。所选服务可见出口 IP。";

// Both the individual runner and checkup disclose just the selected services.
function mailcheckExposure(selected,dual) {
  const providers = [];
  if (selected.has("smtp")) providers.push("Microsoft 365","Gmail");
  if (selected.has("dns") || selected.has("reputation")) providers.push("ipify");
  if (selected.has("dns")) providers.push("Google 公共 DNS");
  if (selected.has("reputation")) providers.push("ipto");
  const smtp = selected.has("smtp") ? `最多 ${dual ? 6 : 3} 次 SMTP 连接，只读欢迎语，不登录、不发信。` : "";
  return smtp + providers.join("、") + " 可见节点出口 IP。";
}

// Only this reviewed release may opt in to the two STUN services. The
// default selection must remain completely local, even after a reset.
function netdiagPlugin(p) {
  if (p.id !== "featherprobe-netdiag" || p.name !== "网络环境诊断" || p.version !== "0.1.0" ||
      p.standard_version !== "1.1" || p.category !== "network" || p.metadata?.min_agent_version !== "0.13.0" ||
      p.metadata.author !== "FeatherProbe" || p.cache_ttl_sec !== 120 || Object.hasOwn(p,"cost")) return false;
  const profile = pluginProfiles.get(p);
  const {parameters:spec,limits} = p;
  return profile?.tier === "normal" && profile.high_cost === false &&
    JSON.stringify(p.permissions) === '["system.read","network.https","network.stun"]' &&
    limits?.min_interval_sec === 120 && limits.timeout_sec === 60 && limits.memory_mib === 32 &&
    limits.stdout_bytes === 16384 && limits.stderr_bytes === 1024 &&
    Object.keys(spec || {}).length === 2 && spec.checks?.type === "enum_list" &&
    JSON.stringify(spec.checks.choices) === '["local","bgp","nat"]' && JSON.stringify(spec.checks.default) === '["local"]' &&
    spec.ip?.type === "enum" && JSON.stringify(spec.ip.choices) === '["both","4","6"]' && spec.ip.default === "both";
}

const netdiagNotice = "默认仅读取本机设置。选中 BGP 时，ipify 和 RIPEstat 可见节点出口 IP。选中 NAT 时，Cloudflare 和 Google 的 STUN 服务可见节点出口 IP。";

function trinetPlugin(p) {
  return p.id === "featherprobe-trinet" && p.version === "0.1.0" && p.standard_version === "1.1" &&
    p.category === "network" && p.metadata?.min_agent_version === "0.13.0" && pluginProfiles.get(p)?.tier === "normal" &&
    p.permissions?.length === 1 && p.permissions[0] === "network.tcp_connect" &&
    p.parameters?.regions?.choices?.length === 31 && p.parameters?.carriers?.choices?.length === 3 &&
    p.parameters?.samples?.minimum === 3 && p.parameters?.samples?.maximum === 5 &&
    JSON.stringify(p.parameters?.ip?.choices) === '["4","6"]';
}

// This permission is valid for one reviewed, broker-only profile. Neither
// the existing ICMP plugin nor a generic TCP plugin can stand in for it.
function tcpRoutePlugin(p) {
  if (p.id !== "featherprobe-tcproute" || p.version !== "0.1.0" || p.standard_version !== "1.1" ||
      p.category !== "network" || p.metadata?.min_agent_version !== "0.13.0" || p.metadata.author !== "FeatherProbe" ||
      pluginProfiles.get(p)?.tier !== "normal" || p.permissions?.length !== 1 || p.permissions[0] !== "network.tcp_route") return false;
  const spec = p.parameters;
  const range = (key,lo,hi,initial) => spec[key]?.type === "integer" && spec[key].minimum === lo &&
    spec[key].maximum === hi && spec[key].default === initial;
  return Object.keys(spec || {}).length === 6 &&
    spec.region?.type === "enum" && JSON.stringify(spec.region.choices) === '["bj","sh","gd","sc"]' && spec.region.default === "bj" &&
    spec.carriers?.type === "enum_list" && JSON.stringify(spec.carriers.choices) === '["ct","cu","cm"]' &&
    JSON.stringify(spec.carriers.default) === '["ct","cu","cm"]' &&
    spec.ip?.type === "enum" && JSON.stringify(spec.ip.choices) === '["4","6"]' && spec.ip.default === "4" &&
    range("rounds",1,3,2) && range("max_hops",1,25,24) && range("timeout_ms",100,800,500);
}

const benchmarkUpgradeHint = p => regionSpeedPlugin(p) && p.version === "0.2.0"
  ? "需要 Agent v0.16.0 或更高版本，且节点须上报测评和社区测速能力。"
  : `需要 Agent v${p.metadata.min_agent_version} 或更高版本，且节点须上报${regionSpeedPlugin(p) ? "分地区测速所需的测评" : "硬件测评"}能力。`;

// Compare stable release components numerically (0.10.0 comes after 0.5.0).
function pluginAgentAtLeast(version, minimum) {
  const valid = /^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/;
  if (typeof version !== "string" || typeof minimum !== "string" || !valid.test(version) || !valid.test(minimum)) return false;
  const v = version.split(".").map(Number), m = minimum.split(".").map(Number);
  return (v[0]-m[0] || v[1]-m[1] || v[2]-m[2]) >= 0;
}

function pluginListed(p) {
  const listing = pluginListings?.get(p.id);
  return !pluginListings || (listing?.compatible === true && listing.version === p.version);
}
function pluginMinimum(p) {
  const local = p.metadata?.min_agent_version || (p.id === "featherprobe-media" ? "0.3.0" : null);
  const listing = pluginListings?.get(p.id);
  const floor = listing && listing.version !== p.version ? null : local;
  return pluginAgentAtLeast(listing?.min_agent_version,floor || "0.0.0") ? listing.min_agent_version : floor;
}
const serviceSymbols = { netflix:"netflix", disneyplus:"disney", youtube_premium:"youtube",
  prime_video:"primevideo", hbo_max:"hbo", spotify:"spotify", tiktok:"tiktok", chatgpt:"openai",
  claude:"claude", gemini:"googlegemini" };
function pluginServiceLogo(id, size = 18) {
  const symbol = Object.hasOwn(serviceSymbols,id) && serviceSymbols[id];
  if (!symbol) return pluginIcon("globe",size);
  return `<span class="service-logo ${symbol}" aria-hidden="true" style="width:${size}px;height:${size}px">${symbol === "disney"
    ? "<b>D+</b>" : `<svg viewBox="0 0 24 24"><use href="/vendor/panel-icons.svg#s-${symbol}"/></svg>`}</span>`;
}

// Keep signed plugin descriptors intact when presenting the former publisher name.
function pluginAuthor(p) {
  const author = p.metadata?.author;
  return author === "FeatherProbe" ? "FeatherProbe" : author;
}

// Runtime actions use the signed descriptor installed on this server.
// The store always targets the latest listed version, even before the next hello.
function nodePlugin(server,id) {
  const item = server?.hello?.plugins?.find(p => p.id === id);
  const old = item && previousPlugins.get(id === "featherprobe-media" && item.descriptor_sha256 == null
    ? id+"@"+item.version : item.descriptor_sha256);
  return old && old.id === id && old.version === item.version && old.schema_version === item.schema_version &&
    (old.descriptor_sha256 ?? null) === (item.descriptor_sha256 ?? null) ? old : pluginDirectory.get(id);
}

function installedPlugins(server) {
  const h = server?.hello;
  if (legacyAgent(server) || !h?.plugins_reported_at || (server.online && server.plugins_pending) ||
      !h.capabilities?.includes("plugins_v1") || !Array.isArray(h.plugins)) return [];
  return h.plugins.map(e => nodePlugin(server,e.id)).filter(Boolean);
}

// The Hub marks an old Agent even when it reports an empty inventory.
// Its rows are display data only. Never look up a corresponding signed release.
function legacyAgent(server) {
  return Array.isArray(server?.hello?.legacy_plugins);
}

function displayPlugins(server) {
  if (!legacyAgent(server)) return installedPlugins(server);
  if (server.online && server.plugins_pending) return [];
  return server.hello.legacy_plugins.filter(p => typeof p?.id === "string" && p.id.length <= 48 &&
    /^nodepulse-[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(p.id) && typeof p.enabled === "boolean");
}

const legacyMigrationHint = "旧版插件仅供查看。请在服务器「设置」中迁移 Agent，上线后从商店重新安装所需插件。";
const legacyLabels = {
  media:["流媒体与 AI 服务检测","media"], load:["系统性能诊断","activity"],
  benchmark:["硬件测评","gauge"], docker:["Docker 容器监控","server"],
  security:["安全巡检","server"], ipquality:["IP 质量","globe"],
  trace:["路由跟踪工具","network"], backtrace:["回程线路检测","network"],
  mailcheck:["邮件可用性","network"], netdiag:["网络环境诊断","network"],
  regionspeed:["分地区测速","gauge"], tcproute:["TCP 回程线路检测","network"],
  trinet:["全国三网质量","network"],
};
function legacyPresentation(p, size) {
  const slug = p.id.slice("nodepulse-".length);
  const [name,icon] = Object.hasOwn(legacyLabels,slug) ? legacyLabels[slug] : [slug,"puzzle"];
  return {name,logo:pluginArtwork.render({},size,icon),
    version:pluginAgentAtLeast(p.version,"0.0.0") ? "v"+p.version : "版本未知",
    status:p.enabled ? "已启用" : "已停用"};
}

function legacyPluginPanel(server) {
  const list = displayPlugins(server);
  const note = server.online && server.plugins_pending ? "等待节点重新上报插件清单。" :
    !server.online ? "节点离线，以下为上次上报的清单。" : list.length ? "" : "该节点未上报已安装的旧版插件。";
  const rows = list.map(p => {
    const {name,logo,version,status} = legacyPresentation(p,32);
    return `<div class="brief-item">${logo}<div><b>${esc(name)}</b><p>${esc(p.id)} · ${esc(version)}</p></div>
      <span class="np-access" data-pill="${p.enabled ? "success" : "neutral"}">${status}</span></div>`;
  }).join("");
  return `<section class="brief-checks np-legacy"><header><h3>旧版插件 · 只读</h3>
    <button type="button" id="d-migrate-agent">查看迁移说明${pluginIcon("chevron-right",15)}</button></header>
    <p>${legacyMigrationHint}</p>${note ? `<p>${note}</p>` : ""}
    ${rows ? `<div class="brief-list">${rows}</div>` : ""}</section>`;
}

// Render the Agent inventory, never infer installation from a copied command.
function pluginInfo(node, manifest) {
  const hello = node?.hello;
  if (legacyAgent(node)) {
    return {pluginId:manifest.id,legacy:true,label:"旧版只读",display:"旧版只读",needsUpgrade:true,
      ready:false,current:false,reported:false,managed:false,authorized:false,action:null};
  }
  const waiting = !!(node?.online && (!hello || node.plugins_pending));
  const supported = !!hello?.capabilities?.includes("plugins_v1");
  const reported = !!(!waiting && supported && hello.plugins_reported_at);
  const installed = reported ? hello.plugins?.find(p => p.id === manifest.id) : undefined;
  const entry = installed && {...installed,update_available:installed.version !== manifest.version &&
    pluginAgentAtLeast(manifest.version,installed.version)};
  const generic = manifest.standard_version === "1.1";
  const {advanced,highCost} = pluginAccess(manifest);
  const benchmark = benchmarkPlugin(manifest);
  const regionSpeed = regionSpeedPlugin(manifest);
  const mailcheck = mailcheckPlugin(manifest);
  const netdiag = netdiagPlugin(manifest);
  const trinet = trinetPlugin(manifest), tcpRoute = tcpRoutePlugin(manifest);
  // The regular runner must never dispatch a standalone privileged task.
  const unsupported = advanced || !supportedPlugins?.has(manifest.id) || (manifest.standard_version != null && !generic) ||
    (!mailcheck && (manifest.id === "featherprobe-mailcheck" || manifest.permissions?.includes("network.smtp"))) ||
    (!netdiag && (manifest.id === "featherprobe-netdiag" || manifest.permissions?.includes("network.stun"))) ||
    (!tcpRoute && (manifest.id === "featherprobe-tcproute" || manifest.permissions?.includes("network.tcp_route"))) ||
    (!trinet && (manifest.id === "featherprobe-trinet" || manifest.permissions?.includes("network.tcp_connect"))) ||
    (!regionSpeed && manifest.id === "featherprobe-regionspeed") ||
    (!benchmark && !regionSpeed && (highCost || manifest.category === "benchmark" || manifest.id === "featherprobe-benchmark" || manifest.cost != null)) ||
    (generic && (!/^[a-f0-9]{64}$/.test(manifest.descriptor_sha256) || !manifest.metadata ||
      (!benchmark && !regionSpeed && !mailcheck && !netdiag && !trinet && !tcpRoute && !manifest.permissions.every(p => ["system.read","network.https","network.icmp"].includes(p)))));
  const agentUnsupported = !!(hello && !waiting && (!supported || (generic &&
    (!hello.capabilities.includes("plugin_generic_v1") ||
     ((benchmark || regionSpeed) && !hello.capabilities.includes("plugin_benchmark_v1")) ||
     (regionSpeed && manifest.version === "0.2.0" && !hello.capabilities.includes("plugin_regionspeed_pool_v1")) ||
     !pluginAgentAtLeast(hello.agent_version,manifest.metadata?.min_agent_version)))));
  const validArch = ["x86_64","aarch64"].includes(hello?.arch);
  const badArch = reported && !validArch && (generic || !entry || !!entry.update_available);
  const mismatch = !!(generic && entry && (!/^[a-f0-9]{64}$/.test(entry.descriptor_sha256) ||
    (entry.version === manifest.version && entry.descriptor_sha256 !== manifest.descriptor_sha256)));
  const compatible = !unsupported && !agentUnsupported && !badArch && !mismatch;
  const current = compatible && entry?.version === manifest.version &&
    !entry.update_available && entry.schema_version === manifest.schema_version;
  // Store restrictions gate downloads only. Previously installed plugins
  // keep the same runtime, management and removal checks after delisting.
  const listed = pluginListed(manifest);
  const minimum = listed && (!entry || entry.update_available) && pluginMinimum(manifest);
  const needsUpgrade = agentUnsupported || !!(hello && !waiting && minimum && !pluginAgentAtLeast(hello.agent_version,minimum));
  let label;
  if (unsupported) label = "暂未适配";
  else if (!node) label = "暂无节点";
  else if (waiting || !hello) label = waiting ? "等待上报" : "暂无上报";
  else if (needsUpgrade) label = "需升级 Agent";
  else if (!reported) label = "清单未上报";
  else if (badArch) label = "架构不支持";
  else if (mismatch) label = "描述不匹配";
  else if (!entry) label = "未安装";
  else if (entry.update_available && listed) label = "已安装 · 可更新";
  else if (!entry.version) label = "已安装 · 版本未知";
  else if (!current) label = "已安装 · 版本不兼容";
  else label = entry.enabled ? "已安装 · 已启用" : "已安装 · 已停用";
  const ready = !!(node?.online && current && entry.enabled);
  const previous = node && !node.online && hello?.plugins_reported_at;
  const display = previous ? "上次上报 · " + label : label;
  const time = node?.online && node.plugins_pending ? null : hello?.plugins_reported_at;
  const canManage = compatible && !!(node?.online && reported && hello.capabilities.includes("plugin_manage_v1"));
  const authorized = canManage && hello.capabilities.includes("plugin_install_v1");
  // A legacy .media-managed grant cannot authorize a generic binary.
  const managed = generic ? authorized : canManage;
  let action = null;
  const artifact = manifest.artifacts?.["linux-" + hello?.arch];
  if (listed && !needsUpgrade && authorized && validArch && /^[0-9a-f]{128}$/.test(artifact?.signature)) {
    if (!entry) action = "install";
    else if (entry.update_available && entry.version !== manifest.version) action = "update";
  }
  return { pluginId:manifest.id, unsupported, needsUpgrade, badArch, mismatch, current, label, display, ready, entry, time,
    managed, authorized, action, reported, waiting:waiting || (supported && !reported && !needsUpgrade) };
}

// The store, node menu and runner present the same inventory state.
function pluginStateTone(info) {
  if (info.unsupported) return "neutral";
  if (info.needsUpgrade || info.badArch || info.mismatch) return "warning";
  if (info.ready) return "success";
  if (info.entry?.update_available) return "info";
  if (info.entry?.version && !info.current) return "warning";
  return "neutral";
}

const managedMarker = "/usr/local/libexec/featherprobe/.media-managed";
const grantManagement = `sudo install -o root -g root -m 0644 /dev/null ${managedMarker}`;

async function copyPluginCommand(text) {
  try { await navigator.clipboard.writeText(text); toast("命令已复制"); }
  catch { toast("请手动复制命令"); }
}

const mediaErrors = {
  legacy_agent:legacyMigrationHint,
  tcp_route_disabled:"此节点尚未开启 TCP 回程代测。须由管理员在本机设置 FEATHERPROBE_TCP_ROUTE_BROKER=1 并重启 Agent，仅支持已审核的插件版本。",
  invalid_params:"请检查服务选择和检测参数", disabled:"此节点已停用插件",
  unsupported_version:"请检查 Agent 版本和插件文件摘要", not_installed:"请在此节点安装插件",
  offline:"节点已断开，检测未完成", policy_denied:"请检查文件权限、内核支持和执行限制",
  busy:"请等待当前任务完成后再操作", rate_limited:"操作过于频繁，请稍后重试",
  timeout:"检测超时", cancelled:"检测已取消", output_limit:"插件输出超限",
  management_disabled:"请先在节点上授权管理插件", inventory_pending:"等待 Agent 上报插件清单",
  already_enabled:"此节点的插件已启动", already_disabled:"此节点的插件已停用",
  install_disabled:"请升级 Agent 并授予该节点安装权限", unsupported_arch:"此节点的架构暂不支持插件",
  already_installed:"此节点已安装插件", already_current:"插件已是最新版本",
  plugin_not_found:"此插件未上架",
  plugin_version_changed:"插件版本已变化，请刷新目录并重新确认",
  confirmation_required:"请先核对本次测评的资源用量", confirmation_expired:"确认已过期，本次未运行。请重新核对用量",
  confirmation_invalid:"节点、插件或参数已变化，请重新核对用量", benchmark_unsupported:"请升级 Agent 并确认节点上报硬件测评能力。",
  insufficient_space:"临时磁盘空间不足，请预留至少两倍于临时文件大小的可用空间",
  scratch_unavailable:"无法准备测评临时文件，请检查可用空间和目录权限",
  scratch_cleanup_failed:"临时目录清理失败，请检查节点上的测评目录",
  download_failed:"下载失败，请检查 GitHub Releases 及其下载域名的 HTTPS 连接",
  verification_failed:"签名或文件校验失败，已中止操作", install_failed:"写入失败，请检查磁盘空间和目录权限",
  invalid_report:"节点回执或报告未通过校验", plugin_failed:"插件操作失败"
};
const mediaFailure = e => Object.hasOwn(mediaErrors,e.message) ? mediaErrors[e.message] : "插件请求失败，请重试";
const mediaVerbs = { install:"安装", update:"更新", enable:"启动", disable:"停用", uninstall:"卸载" };

// The collector and its read capability have separate lifecycles. A
// preconfigured collector can be used but must never be replaced or removed.
function sshCollectorState(node,info) {
  const has = cap => node?.hello?.capabilities?.includes(cap);
  const installed = !!has("plugin_ssh_summary_v1");
  const ready = info.ready && installed;
  const managed = has("plugin_ssh_managed_v1");
  const supported = has("plugin_ssh_install_v1") && has("plugin_install_v1") &&
    has("plugin_manage_v1") && has("plugin_generic_v1");
  if (!node?.online || !info.reported)
    return {label:"待上报",hint:"节点上线并上报清单后可查看采集器状态。"};
  if (info.pluginId === "featherprobe-load" && info.entry?.version === "0.2.1" &&
      !pluginAgentAtLeast(node.hello?.agent_version,"0.13.0"))
    return {label:"需 Agent 0.13.0+",tone:"warning",hint:"请升级至 Agent 0.13.0 或更高版本，以使用系统性能诊断 0.2.1 的 SSH 统计。普通检测不受影响。",
      action:managed && supported ? "ssh_summary_remove" : null};
  // Legacy manually pinned collectors only recognize the load descriptor.
  if (info.pluginId === "featherprobe-security" && !pluginAgentAtLeast(node.hello?.agent_version,"0.11.0"))
    return {label:"需 Agent 0.11.0+",tone:"warning",hint:"通过安全巡检统计 SSH 登录失败次数需要 Agent 0.11.0 或更高版本。"};
  if (managed) return {ready,label:installed ? "已安装" : "不可用",tone:installed ? "success" : "warning",
    action:supported ? "ssh_summary_remove" : null,
    hint:!installed ? "此节点未开放 SSH 统计，仍可卸载商店安装的共享采集器。" :
      ready ? "系统性能诊断和安全巡检共用此采集器。卸载采集器会影响两个插件的 SSH 统计。"
        : "主插件未启用，无法统计。卸载共享采集器会影响两个插件的 SSH 统计。"};
  if (installed) return {ready,label:"节点已配置",tone:"success",hint:"沿用此节点已有的采集器，商店不会覆盖或卸载。"};
  if (!supported && !pluginAgentAtLeast(node.hello?.agent_version,"0.11.0"))
    return {label:"需 Agent 0.11.0+",tone:"warning",hint:"请升级至 Agent 0.11.0 或更高版本，以便在商店安装 SSH 采集器。普通检测不受影响。"};
  if (!supported) return {label:"暂不可用",hint:info.authorized
    ? "节点未开放采集器管理，请核对已有的 SSH 统计配置。普通检测不受影响。"
    : "此节点尚未授权面板安装插件。普通检测不受影响。"};
  if (!info.current || !info.managed) return {label:"未安装",hint:"请先安装当前版本的插件。"};
  return {label:"未安装",action:"ssh_summary_install",
    hint:info.ready ? "Agent 自动下载并校验官方采集器。安装不会读取日志，每次统计都要单独验证。"
      : "安装不会读取日志或启动主插件。统计前请先在服务器页启动插件。"};
}

const sshActions = {
  ssh_summary:{
    title:"授权本次 SSH 登录失败统计",verb:"统计",detail:"当前认证日志末尾最多 1 MiB",
    scope:"将读取 auth.log 或 secure 末尾最多 1 MiB，统计密码和公钥登录失败记录。仅授权本次统计，原始日志保留在服务器上。",
  },
  ssh_summary_install:{
    title:"安装 SSH 采集器",verb:"安装",detail:"安装共享采集器，不读取日志",
    scope:"将使用本节点的共享采集器，供系统性能诊断和安全巡检按需调用。Agent 从 GitHub Releases 下载并校验，安装不读取日志或启动插件。每次统计需单独验证，最多读取认证日志末尾 1 MiB，仅返回计数和读取范围。",
  },
  ssh_summary_remove:{
    title:"卸载 SSH 采集器",verb:"卸载",detail:"卸载共享采集器，影响两个插件的 SSH 统计",
    scope:"使用本节点的共享采集器。卸载将同时影响系统性能诊断和安全巡检的 SSH 统计。两个插件、系统日志和节点原有配置都会保留。",
  },
};

// One credential authorizes one named operation on one node. Closing a view
// discards its private response. Only a read can be cancelled after dispatch.
function sshActionTask({nodeId,plugin,action,allowed,progress,finish}) {
  const read = action === "ssh_summary", copy = sshActions[action];
  // Older Hubs default to the load release. The security entry must name
  // its exact plugin in both the Telegram challenge and the operation.
  const operation = plugin.id === "featherprobe-load" ? {action} : {action,plugin:plugin.id};
  const pluginLabel = pluginName(plugin) + " v" + plugin.version;
  const path = "/api/servers/" + encodeURIComponent(nodeId) + "/plugin-advanced";
  const controller = new AbortController();
  const options = {signal:controller.signal,cache:"no-store",redirect:"error"};
  const task = {action,allowed,start,close,cancel:() => poll(true)};
  let timer, timeout, dialog, seq = 0;
  const current = () => !controller.signal.aborted && state.loggedIn && allowed();
  const uncertain = copy.verb + "结果未确认，请核对节点状态。";
  const reason = e => !read && (e instanceof TypeError || ["timeout","offline","run_not_found"].includes(e.message))
    ? uncertain : ({
      invalid_totp:"动态码无效或已使用，请等待下一组。",
      invalid_proof:"授权已失效，请重新确认。",
      unavailable:read ? "未检查。认证日志不可用，或未找到可识别的 SSH 记录。" : "采集器暂不可用，请刷新节点状态。",
      policy_denied:"节点未允许此操作，请核对采集器状态和节点权限。",
      run_not_found:"统计已过期或无法查看，请重新验证。",
      rate_limited:"操作过于频繁，请稍后再试。",
      already_installed:"此节点已有 SSH 采集器，请刷新节点状态。",
    })[e.message] || mediaFailure(e);

  function close() {
    clearTimeout(timer);
    clearTimeout(timeout);
    controller.abort();
    dialog?.close();
    dialog?.remove();
  }
  function done(message,run) {
    if (controller.signal.aborted) return;
    close();
    finish(message,run);
  }
  function display(run) {
    if (controller.signal.aborted) return;
    if (run?.action !== action || run.run_id !== task.id || (run.plugin !== undefined && run.plugin !== plugin.id))
      throw Error("invalid_report");
    if (["pending","running"].includes(run.status)) {
      timer = setTimeout(() => poll(),read ? 750 : 1250);
      progress();
      return;
    }
    if (run.status !== "succeeded") throw Error(run.code || (run.status === "timed_out" ? "timeout" : "plugin_failed"));
    if (!read && run.report !== undefined) throw Error("invalid_report");
    done(null,run);
  }
  async function poll(cancel = false) {
    if (controller.signal.aborted || !task.id || task.cancelling || (cancel && !read)) return;
    clearTimeout(timer);
    task.cancelling = cancel;
    if (cancel) progress();
    const request = ++seq;
    try {
      const run = await api(path+"/"+encodeURIComponent(task.id)+(cancel ? "/cancel" : ""),{
        ...options,...(cancel && {method:"POST",body:"{}"}),
      });
      if (request !== seq) return;
      task.cancelling = false;
      display(run);
    } catch (e) {
      if (request === seq) done(reason(e));
    }
  }
  async function start() {
    timeout = setTimeout(() => done("读取验证方式超时，请重试。"),15000);
    try {
      const conf = await api("/api/settings/telegram",options);
      clearTimeout(timeout);
      if (current()) confirm(conf);
      else done();
    } catch { done("无法读取验证方式，请重试。"); }
  }
  function confirm(conf) {
    dialog = document.createElement("dialog");
    dialog.id = "pr-approval";
    dialog.setAttribute("aria-labelledby","pr-approval-title");
    dialog.setAttribute("aria-describedby","pr-approval-scope");
    const node = state.servers.get(nodeId);
    dialog.innerHTML = `<form autocomplete="off">
      <div class="modal-head"><h2 id="pr-approval-title">${copy.title}</h2>
        <button class="btn ghost" type="button" aria-label="取消验证" id="pr-approval-close">✕</button></div>
      <div class="term-auth-node"><b>${esc(node.name)}</b><span>${esc(node.id)}</span></div>
      <p id="pr-approval-scope">${esc(pluginLabel)} ${copy.scope}</p>
      ${conf.totp_enabled ? `<label>验证器动态码
        <input id="pr-approval-code" type="text" inputmode="numeric" autocomplete="one-time-code"
          pattern="[0-9]{6}" maxlength="6" required placeholder="输入新的 6 位验证码"></label>
        <button class="btn primary block" type="submit">验证并${copy.verb}</button>` : ""}
      ${conf.enabled ? `<button type="button" class="btn block${conf.totp_enabled ? "" : " primary"}" id="pr-approval-tg">使用 Telegram 授权</button>` : ""}
      ${!conf.enabled && !conf.totp_enabled ? `<p>请先开启两步验证或绑定 Telegram。</p>
        <button class="btn primary block" type="button" id="pr-approval-setup">前往登录安全设置</button>` : ""}
      <p role="alert" id="pr-approval-error"></p>
    </form>`;
    document.body.append(dialog);
    const code = $("pr-approval-code"), tg = $("pr-approval-tg"), setup = $("pr-approval-setup");
    const error = $("pr-approval-error");
    let sending = false;
    function busy(on) {
      sending = on;
      for (const el of dialog.querySelector("form").elements) el.disabled = on;
    }
    function cancel() { if (!sending) done(); }
    async function verify(telegram) {
      if (sending || !dialog.open) return;
      if (!current()) return done();
      const totp = code?.value;
      if (code) code.value = "";
      error.textContent = "";
      busy(true);
      try {
        const proof = telegram && await telegramUI.approve("plugin",nodeId,{...operation,pluginLabel,signal:options.signal});
        if (!current() || !dialog.open) return done();
        if (telegram && !proof) return;
        timeout = setTimeout(() => done(read ? "统计超时，请稍后重试。" : uncertain),read ? 25000 : 55000);
        task.submitted = true;
        const run = await api(path,{...options,method:"POST",body:JSON.stringify({...operation,...(telegram ? {proof} : {totp})})});
        if (controller.signal.aborted) return;
        if (typeof run?.run_id !== "string" || !/^[\w-]{1,64}$/.test(run.run_id) || run.action !== action)
          throw Error("invalid_report");
        task.id = run.run_id;
        task.retryAt = Date.now() + 60000;
        dialog.close();
        dialog.remove();
        display(run);
      } catch (e) {
        if (controller.signal.aborted) return;
        clearTimeout(timeout);
        if (!["invalid_totp","invalid_proof"].includes(e.message) || task.id) return done(reason(e));
        task.submitted = false;
        if (!current()) return done();
        error.textContent = reason(e);
      } finally {
        if (dialog.open) {
          busy(false);
          (telegram ? tg : code)?.focus();
        }
      }
    }
    dialog.oncancel = e => { e.preventDefault(); cancel(); };
    $("pr-approval-close").onclick = cancel;
    if (tg) tg.onclick = () => verify(true);
    dialog.querySelector("form").onsubmit = e => { e.preventDefault(); if (code) verify(false); };
    if (setup) setup.onclick = () => {
      cancel();
      document.querySelector('[data-nav="settings"]').click();
      $("settings-tab-security").click();
    };
    dialog.showModal();
    (code || tg || setup).focus();
  }
  return task;
}

// Only a confirmed response for this job can add detail. Neither the Agent
// nor the upstream HTTP response supplies user-visible text or links.
function pluginInstallFailure(code, detail, agentVersion) {
  const failure = (stage,title,hint,diagnostic) => ({stage,title,hint,diagnostic});
  if (code === "legacy_agent") return failure("安装条件","需迁移旧版 Agent",legacyMigrationHint);
  if (code === "download_failed") {
    const origin = typeof detail === "string" &&
      /^(github|cdn)_(dns|tls|timeout|connect|forbidden|missing|limited|http)$/.exec(detail);
    if (origin) {
      const cdn = origin[1] === "cdn";
      const host = cdn ? "release-assets.githubusercontent.com 或 objects.githubusercontent.com" : "github.com";
      const stage = cdn ? "下载附件" : "访问 GitHub";
      const source = cdn ? "GitHub 附件服务器" : "GitHub";
      const [title,hint] = ({
        dns:["域名解析失败","检查节点的 DNS 能否解析 "+host+"。"],
        tls:["TLS 握手失败","检查节点时间、证书信任链，以及到 "+host+" 的 HTTPS 连接是否被拦截。"],
        timeout:["请求超时","检查节点到 "+host+" 的 HTTPS 连接和出口质量，稍后重试。"],
        connect:["连接失败","检查节点能否通过 TCP 443 端口连接 "+host+"，以及防火墙和出口规则。"],
        forbidden:["拒绝访问（401 / 403）","核对发布附件是否公开，检查节点到 "+host+" 的访问限制。"],
        missing:["未找到发布文件（404 / 410）","核对当前版本的发布标签和对应架构的附件是否仍可下载，再刷新商店目录。"],
        limited:["请求受限（429）","请等待 GitHub 解除限流后再重试，避免连续提交。"],
        http:["返回异常响应","检查发布文件是否可用，以及节点访问 "+host+" 时是否收到代理或网关的错误页。"],
      })[origin[2]];
      return failure(stage,source+" "+title,hint,detail);
    }
    if (detail === "redirect_blocked") return failure("下载跳转","下载地址的跳转不符合要求",
      "仅允许 GitHub 跳转一次到受信任的附件域名。请核对仓库地址和网络重定向规则，勿改用第三方镜像。",detail);
    if (detail === "transfer_interrupted") return failure("下载附件","文件传输中断",
      "检查节点出口连接和代理的下载限制，网络恢复后重试。",detail);
    return failure("下载附件","未能下载发布文件",
      "请在节点检查 github.com、release-assets.githubusercontent.com 和 objects.githubusercontent.com 的 HTTPS 连接。未收到具体原因。");
  }
  if (code === "verification_failed") {
    const checks = {
      signature_invalid:["发布签名无效","请核对官方签名和当前版本的发布文件。签名无效时不要手动覆盖插件。"],
      descriptor_mismatch:["插件描述不匹配","请刷新商店目录，核对插件 ID、版本及描述摘要是否与签名发布一致。"],
      size_mismatch:["文件大小不匹配","可能下载不完整或收到了网关错误页。请核对发布附件大小和节点出口。"],
      digest_mismatch:["文件 SHA-256 摘要不匹配","请核对对应架构的附件是否与签名清单一致，检查中间缓存。不要跳过校验。"],
    };
    if (typeof detail === "string" && Object.hasOwn(checks,detail)) return failure("发布校验",...checks[detail],detail);
    return failure("发布校验","签名或文件校验失败","请核对商店版本、节点上的插件描述、发布签名和对应架构的文件摘要。不要跳过校验。");
  }
  if (code === "install_failed") return failure("写入文件","无法完成本地安装",
    "请检查节点可用磁盘空间、目录写权限和只读挂载，然后刷新节点清单确认安装状态。");
  if (code === "unsupported_arch") return failure("安装条件","节点架构不支持","请选择具有对应 Linux 安装包的节点。");
  if (code === "plugin_version_changed") return failure("版本检查",mediaErrors[code],
    "本次操作未下发。请返回商店刷新目录，核对目标版本和权限后重新确认。");
  if (code === "unsupported_version") return failure("版本检查","版本不兼容",
    "请刷新目录，核对 Agent 要求和节点已有版本。不能直接覆盖未知版本或降级。");
  return failure("安装条件",mediaFailure({message:code}),"请刷新节点清单，核对版本和安装授权后再试。");
}

// Keep each task bound to its original server, even across view changes.
// A management request is never retried. Only poll the returned request ID.
const pluginChanges = new Map();
const changeKey = (server, plugin) => JSON.stringify([server, plugin]);
const pluginChange = (server, plugin) => pluginChanges.get(changeKey(server, plugin));
async function changePlugin(id, pluginId, action) {
  const download = action === "install" || action === "update";
  const manifest = download ? pluginDirectory.get(pluginId) : nodePlugin(state.servers.get(id),pluginId);
  if (!manifest || !Object.hasOwn(mediaVerbs, action)) return;
  const key = changeKey(id, pluginId);
  const node = state.servers.get(id);
  const info = pluginInfo(node,manifest);
  if (!node?.online || pluginChanges.get(key)?.pending) return;
  if (download ? info.action !== action : !info.managed || !info.current) return;
  if (action === "enable" && info.ready) return;
  const verb = mediaVerbs[action];
  const speedTest = benchmarkPlugin(manifest) && manifest.version !== "0.1.0";
  const threaded = speedTest && manifest.version === "0.4.0";
  const additions = [];
  if (speedTest && action === "update") {
    if (info.entry?.version === "0.1.0") additions.push("network.bulk");
    if (threaded) additions.push("cpu.multithread");
  }
  let message;
  if (regionSpeedPlugin(manifest) && (download || action === "enable")) {
    message = "网络测速（network.bulk）会消耗流量，测试点可见节点出口 IP。每次测速前须单独确认合计上限，安装或启用不会自动测速。" +
      (manifest.version === "0.2.0" ? "\n\n" + regionSpeedPoolNotice : "");
  } else if (speedTest && (additions.length || action === "install" || action === "enable")) {
    message = `权限　${pluginPermissionText(manifest)}\n\n` +
      (threaded ? "多线程测评（cpu.multithread）默认关闭。启用后最多同时使用 4 个线程，每次需单独授权。\n\n" : "") +
      "网络测速（network.bulk）默认关闭。仅在勾选并单次确认后消耗流量，speed.cloudflare.com 可见节点出口 IP。安装或更新不会自动执行测评。";
  } else if (manifest.standard_version === "1.1" && manifest.permissions.some(p => ["network.https","network.icmp","network.tcp_connect","network.tcp_route"].includes(p)) &&
      (action === "enable" || (action === "update" && info.entry.enabled))) {
    const ipQuality = manifest.id === "featherprobe-ipquality";
    const description = ipQuality ? "" : manifest.metadata.description + "\n\n";
    const notice = mailcheckPlugin(manifest) ? mailcheckNotice : netdiagPlugin(manifest) ? netdiagNotice :
      ipQuality ? "检测时会向第三方服务发送本机公网 IP。" : "运行时会从此节点向外部服务发起请求。";
    message = `${description}权限　${pluginPermissionText(manifest)}\n\n${notice}`;
  }
  if (message) {
    const snapshot = (server,status) => JSON.stringify([server.name, server.hello?.arch, server.hello?.agent_version, status]);
    const generation = loginGeneration, before = snapshot(node,info);
    const accepted = await window.confirmAction({
      title:`${verb}「${pluginName(manifest)}」？`, subject:`节点　${node.name}`, message, confirmLabel:"确认" + verb,
    });
    if (!accepted || !state.loggedIn || generation !== loginGeneration) return;
    // The inventory, release or management permissions can change while the dialog is open.
    const latest = state.servers.get(id);
    const release = download ? pluginDirectory.get(pluginId) : nodePlugin(latest,pluginId);
    if (!latest?.online || release !== manifest || pluginChanges.get(key)?.pending ||
        snapshot(latest,pluginInfo(latest,release)) !== before) {
      toast("节点或插件状态已变化，请核对后重试");
      return;
    }
  }
  const path = `/api/servers/${encodeURIComponent(id)}/plugins/${encodeURIComponent(pluginId)}/manage`;
  const notify = () => { syncPluginViews(); nodePlugins.onChange(id); };
  const task = { action, pending:true, version:manifest.version, agent_version:node.hello.agent_version,
    arch:node.hello.arch, from_version:info.entry?.version, from_enabled:info.entry?.enabled,
    from_descriptor:info.entry?.descriptor_sha256, descriptor:manifest.descriptor_sha256 };
  pluginChanges.set(key, task);
  notify();
  const controller = new AbortController();
  const signal = controller.signal;
  const timeout = setTimeout(() => controller.abort(), download ? 65000 : 15000);
  try {
    const body = action === "uninstall" ? {action, confirm:true} : {action};
    if (download) {
      body.expected_version = manifest.version;
      body.expected_descriptor_sha256 = manifest.descriptor_sha256 ?? null;
    }
    if (additions.length) body.approved_permissions = additions;
    let job = await api(path, {method:"POST",body:JSON.stringify(body),signal});
    const request = job.request_id;
    if (!request || job.action !== action) throw new Error("invalid_report");
    let delay = 500;
    while (job.status === "pending") {
      await new Promise(resolve => setTimeout(resolve, delay));
      if (!state.loggedIn || pluginChanges.get(key) !== task) return;
      try {
        job = await api(path + "/" + encodeURIComponent(request), {signal});
      } catch (e) {
        if (!signal.aborted && e instanceof TypeError) { delay = 2500; continue; }
        throw e;
      }
      if (job.request_id !== request || job.action !== action) throw new Error("invalid_report");
      if (download) delay = Math.min(delay + 500, 2500);
    }
    if (job.status !== "succeeded") {
      if (download && job.status === "failed") {
        task.diagnostic = pluginInstallFailure(job.code,job.diagnostic,task.agent_version).diagnostic;
        if (action === "update" && job.retained_version === task.from_version)
          task.retained_version = job.retained_version;
      }
      throw new Error(job.code || "plugin_failed");
    }
    if (state.loggedIn) toast(`${node.name} · ${pluginName(manifest)} 已${verb}`);
  } catch (e) {
    const uncertain = signal.aborted || e instanceof TypeError ||
      ["timeout","offline","request_not_found","invalid_report"].includes(e.message) || /^HTTP /.test(e.message);
    task.uncertain = uncertain;
    task.code = Object.hasOwn(mediaErrors,e.message) ? e.message : "plugin_failed";
    task.error = uncertain ? `${verb}未确认，请核对节点状态` : `${verb}失败 · ${mediaFailure(e)}`;
    if (download && !uncertain) task.error = verb+"失败 · "+pluginInstallFailure(task.code,task.diagnostic,task.agent_version).title;
    if (state.loggedIn && pluginChanges.get(key) === task) toast(`${node.name} · ${task.error}`);
  } finally {
    clearTimeout(timeout);
    // Reconcile even if the browser missed the inventory push.
    if (state.loggedIn) {
      // Allow a missed WebSocket update to settle before enabling another
      // action, without leaving the button stuck if this GET stalls.
      await Promise.race([refreshServers(), new Promise(resolve => setTimeout(resolve, 2000))]);
    }
    task.pending = false;
    if (pluginChanges.get(key) === task && (!task.error || !download || !state.loggedIn)) pluginChanges.delete(key);
    notify();
  }
}


function pluginUpdate(server,id) {
  const latest = pluginDirectory.get(id);
  if (!latest || !pluginListed(latest)) return;
  const info = pluginInfo(server,latest);
  if (info.entry?.update_available && !info.unsupported && !info.badArch && !info.mismatch) return latest;
}

function pluginAvatars(server, compact = false) {
  const list = displayPlugins(server);
  const legacy = legacyAgent(server);
  const shown = compact ? list.slice(0, 3) : list;
  const avatars = shown.map(p => {
    if (legacy) {
      const {name,logo,version,status} = legacyPresentation(p,28);
      const title = esc(`${name} · ${version} · ${status} · 旧版只读`);
      const mode = !server.online ? "offline" : p.enabled ? "enabled" : "disabled";
      return `<button type="button" class="np-avatar" data-mode="${mode}" data-node-plugin="more"
        aria-label="${esc(server.name)} · ${title}" title="${title}">${logo}<i></i></button>`;
    }
    const info = pluginInfo(server,p);
    const update = pluginUpdate(server,p.id);
    const mode = !server.online ? "offline" : update ? "update" : info.ready ? "enabled" : "disabled";
    const title = esc(pluginName(p) + " · " + info.display + (update ? " · 新版 v" + update.version : ""));
    return `<button type="button" class="np-avatar" data-mode="${mode}" data-node-plugin="${esc(p.id)}"
      aria-label="${esc(server.name)} · ${title}" title="${title}" aria-expanded="false">${pluginLogo(p, compact ? 28 : 36)}<i></i></button>`;
  }).join("");
  const extra = list.length - shown.length;
  // Small cards reserve one compact overflow control in place of the last
  // avatar and add button. The full set is available in the detail drawer.
  const more = compact && shown.length >= 3 ? `<button type="button" class="np-add np-more"
      data-node-plugin="more" aria-label="查看全部插件">+${list.length-2}</button>` : "";
  const label = extra ? "查看全部插件" : legacy ? "查看旧版插件与迁移说明" : "从商店添加插件";
  return `<div class="np-avatars" data-plugin-server="${esc(server.id)}">${avatars}${more}
    <button class="np-add" type="button" data-node-plugin="${extra || legacy ? "more" : "add"}"
      title="${label}" aria-label="${esc(server.name)} · ${label}">
      ${extra ? "+" + extra : pluginIcon(legacy ? "info" : "plus",16)}</button></div>`;
}

function renderDrawerPlugins(server) {
  const box = $("d-plugin-panel");
  const wait = server.online && (server.plugins_pending || !server.hello);
  const installed = installedPlugins(server);
  const updates = installed.filter(p => pluginUpdate(server,p.id)).length;
  const tip = wait ? "等待 Agent 上报插件清单" : !server.online ? "服务器离线，显示上次上报的插件" :
    updates ? `${updates} 个插件有新版，点击图标查看并确认更新` :
    installed.length ? "点击图标，查看报告或管理插件" : "点击加号，从商店安装插件";
  const html = legacyAgent(server) ? legacyPluginPanel(server) : `<button type="button" id="d-checkup" class="cu-entry">
    ${pluginIcon("badge-check",22)}<span><b>一键验机</b><small>组合检测，生成脱敏报告</small></span>
    ${pluginIcon("chevron-right")}</button>` + nodeBriefs.checklist(server) + '<h3>插件管理</h3>' + pluginAvatars(server) + `<p class="small muted">${tip}</p>`;
  if (box.dataset.key !== html) {
    box.innerHTML = html;
    box.dataset.key = html;
    if (legacyAgent(server)) box.querySelector("#d-migrate-agent").onclick = () => openAgentMigration(state.detailId);
    else box.querySelector("#d-checkup").onclick = () => openCheckup(server.id);
  }
}

function openPluginStore(serverId, pluginId, help = false) {
  closeDetail();
  pluginStore.select(serverId, pluginId, help);
  setNavActive("plugins");
  showView("plugins");
  window.scrollTo(0,0);
}

// Keep one browser entry per visit. Switching the active node is part of
// that visit, and neither node IDs nor plugin parameters go into the URL.
let runnerVisit;
let runnerSequence = Date.now(); // Avoid reusing a history marker after a reload.

function openPluginRunner(serverId, pluginId, forward = false, runId = null, preset = null) {
  if (!state.servers.has(serverId)) return;
  const switching = state.view === "runner";
  if (!switching && !forward) {
    const list = state.view === "servers" || state.view === "overview";
    runnerVisit = {
      key: ++runnerSequence, generation: loginGeneration,
      fromStore: state.view === "plugins" && !state.detailId,
      view: list ? state.view : "servers", y: list ? window.scrollY : 0,
      drawer: !!state.detailId || !list, drawerY: state.detailId ? $("drawer-scroll").scrollTop : 0,
      initialServer: serverId, initialPlugin: pluginId,
    };
    try { history.pushState({ npRunner:runnerVisit.key }, ""); }
    catch { runnerVisit.key = null; } // The in-panel button still works in a restricted webview.
  }
  runnerVisit.serverId = serverId;
  runnerVisit.pluginId = pluginId;
  runnerVisit.runId = runId;
  closeDetail();
  setNavActive("servers");
  showView("runner");
  state.runnerServer = serverId;
  setWorkspaceTrail("服务器", state.servers.get(serverId).name + " · 插件", returnToServers);
  nodePlugins.open(serverId,pluginId,switching,runId,preset);
  $("pr-back").focus({preventScroll:true});
  window.scrollTo(0,0);
}

function runnerReturnsToDrawer(visit = runnerVisit) {
  return visit && (visit.drawer || visit.serverId !== visit.initialServer);
}

function restorePluginOrigin(visit, toServers) {
  closeDetail();
  if (visit.fromStore && !toServers) {
    openPluginStore(visit.initialServer,visit.initialPlugin);
    return;
  }
  const {serverId,pluginId,view} = visit;
  const drawer = runnerReturnsToDrawer(visit) && state.servers.has(serverId);
  setNavActive(view);
  showView(view);
  render();
  if (drawer) openDetail(serverId,"plugins");
  // The node list retains its filter, sort and search while the runner is
  // open. Wait for the browser's history scroll restoration before focusing.
  requestAnimationFrame(() => {
    if (state.view !== view || !state.loggedIn) return;
    window.scrollTo(0,visit.y);
    if (drawer) $("drawer-scroll").scrollTop = visit.initialServer === serverId ? visit.drawerY : 0;
    const root = drawer ? $("d-plugin-panel") : $("grid");
    const anchor = [...root.querySelectorAll("[data-plugin-server]")].find(el => el.dataset.pluginServer === serverId);
    const button = [...(anchor?.querySelectorAll("[data-node-plugin]") || [])].find(el => el.dataset.nodePlugin === pluginId);
    (pluginId==="checkup" && drawer && $("d-checkup") || button || anchor?.querySelector(".np-add") || $("search")).focus({preventScroll:true});
  });
}

function returnToServers() {
  if (state.view !== "runner" || !runnerVisit) return;
  if (runnerVisit.key && history.state?.npRunner === runnerVisit.key) {
    if (runnerVisit.toServers) return;
    runnerVisit.toServers = true;
    history.back();
  } else restorePluginOrigin(runnerVisit,true);
}

// Exiting via the sidebar or logout also consumes our temporary entry.
function leaveRunnerHistory() {
  if (runnerVisit?.key && history.state?.npRunner === runnerVisit.key) {
    const pending = runnerVisit.toServers;
    runnerVisit = null;
    // Browser history would apply the old list's scroll offset to the new page.
    window.addEventListener("popstate", () => requestAnimationFrame(() => {
      if (state.view !== "runner") window.scrollTo(0,0);
    }), {once:true});
    if (!pending) history.back();
  }
}

window.addEventListener("popstate", e => {
  const visit = runnerVisit;
  if (!visit?.key || !state.loggedIn || visit.generation !== loginGeneration) return;
  if (e.state?.npRunner === visit.key) {
    openPluginRunner(visit.serverId,visit.pluginId,true,visit.runId);
  } else if (state.view === "runner") {
    const toServers = visit.toServers;
    visit.toServers = false;
    restorePluginOrigin(visit,toServers);
  }
});

let pluginMenu;
function dismissPluginMenu(focus = false) {
  if (!pluginMenu) return false;
  const {button, el, id, pid} = pluginMenu;
  pluginMenu = null;
  el.remove();
  button.setAttribute("aria-expanded","false");
  // Cards are replaced on every metrics tick.
  if (focus) {
    const anchor = button.isConnected ? button : Array.from(document.querySelectorAll("[data-node-plugin]"))
      .find(b => b.dataset.nodePlugin === pid && b.parentNode.dataset.pluginServer === id);
    anchor?.focus({preventScroll:true});
  }
  return true;
}

function confirmPluginRemoval(node, plugin, info) {
  const dialog = $("plugin-confirm");
  const id = node.id, pid = plugin.id;
  $("plugin-confirm-title").textContent = "卸载 " + pluginName(plugin) + "？";
  $("plugin-confirm-node").textContent = node.name;
  $("plugin-confirm-policy").textContent = info.authorized ? "此节点仍保留安装权限。" :
    pid === "featherprobe-media" ? "同时移除此插件的管理授权。" : "";
  if (["featherprobe-load","featherprobe-security"].includes(pid) && node.hello?.capabilities?.includes("plugin_ssh_managed_v1"))
    $("plugin-confirm-policy").textContent += "共享 SSH 采集器会保留，可在插件商店单独卸载。";
  dialog.returnValue = "cancel";
  dialog.onclose = () => {
    if (dialog.returnValue !== "uninstall" || !state.loggedIn) return;
    const latest = pluginInfo(state.servers.get(id),plugin);
    if (!latest.managed || !latest.current || latest.entry?.version !== info.entry.version || latest.time !== info.time) {
      toast("节点状态已变化，请核对后重试"); return;
    }
    changePlugin(id,pid,"uninstall");
  };
  dialog.showModal();
}

function showPluginMenu(button, id, pid) {
  const toggle = pluginMenu?.button === button;
  dismissPluginMenu();
  const node = state.servers.get(id), plugin = nodePlugin(node,pid);
  if (toggle || !node || !plugin) return;
  if (legacyAgent(node)) return openAgentMigration(id);
  const info = pluginInfo(node, plugin);
  const current = info.current;
  const managed = current && info.managed;
  const busy = nodePlugins.busy(id);
  const el = document.createElement("div");
  el.className = "np-menu";
  el.setAttribute("role","group");
  el.setAttribute("aria-label","管理 " + pluginName(plugin));
  el.innerHTML = `<div class="np-menu-top"><b>${esc(pluginName(plugin))}</b>${info.entry?.version ? "v"+esc(info.entry.version) : ""}
      <span data-pill="${node.online ? pluginStateTone(info) : "neutral"}">${esc(info.display.replace("已安装 · ",""))}</span></div>
      <p>${esc(node.name)}${info.time ? " · " + fmtDateTime(info.time) + " 上报" : ""}</p><hr>`;
  const add = (icon, text, callback, manages = false, danger = false) => {
    const b = document.createElement("button");
    b.type = "button";
    if (manages) b.dataset.manage = "";
    if (danger) b.className = "np-danger";
    b.innerHTML = pluginIcon(icon,16) + esc(text);
    b.onclick = () => { dismissPluginMenu(true); callback(); };
    el.append(b);
  };
  const note = text => {
    const p = document.createElement("p");
    p.textContent = text;
    el.append(p);
  };
  if (current && !info.unsupported && !button.closest("#plugin-runner-panel")) add("chart-no-axes-combined",busy ? "查看检测进度" : "检测与报告",() => openPluginRunner(id,pid));
  if (info.unsupported) note("当前版本暂未适配此插件。");
  else if (!node.online) note("节点离线，恢复连接后可管理。");
  else if (info.waiting) note("正在等待 Agent 上报清单。");
  else if (!current) {
    add("store",info.entry || info.needsUpgrade || info.badArch ? "前往商店查看详情" : "前往商店安装",() => openPluginStore(id,pid));
  } else if (managed) {
    note(pluginAccess(plugin).label + " · " + pluginPermissionText(plugin));
    const enabled = info.entry.enabled;
    add(enabled?"pause":"power",enabled?"停用":"启动",() => changePlugin(id,pid,enabled?"disable":"enable"),true);
    add("trash-2","卸载",() => confirmPluginRemoval(node,plugin,info),true,true);
    el.insertAdjacentHTML("beforeend",'<p class="np-wait" hidden>任务结束后可管理插件。</p>');
  } else {
    note("节点未授权面板管理插件。");
    if (pid === "featherprobe-media") {
      const enabled = info.entry.enabled;
      const cmd = `sudo chmod ${enabled ? "0644" : "0755"} /usr/local/libexec/featherprobe/featherprobe-media`;
      const details = document.createElement("details");
      details.innerHTML = `<summary>在节点本地操作</summary><p>Agent 0.2.1 及以上，以 root 运行时可授权管理。</p>
        <code>${esc(grantManagement)}</code><p>手动${enabled?"停用":"启动"} Media</p><code>${esc(cmd)}</code>`;
      el.append(details);
      add("copy","复制管理授权命令",() => copyPluginCommand(grantManagement));
      add("copy",enabled?"复制停用命令":"复制启动命令",() => copyPluginCommand(cmd));
    } else add("store","查看授权说明",() => openPluginStore(id,pid,true));
  }
  const latest = pluginUpdate(node,pid);
  if (current && latest)
    add("store","查看新版 v"+latest.version,() => openPluginStore(id,pid));
  if (!el.querySelector("button")) add("x","关闭",() => {});
  syncMenuActions(el,id,pid);
  document.body.append(el);
  const pos = button.getBoundingClientRect();
  el.style.left = Math.max(10,Math.min(innerWidth-el.offsetWidth-16,pos.right-el.offsetWidth+12))+"px";
  el.style.top = Math.max(8,Math.min(innerHeight-el.offsetHeight-8,
    pos.bottom + el.offsetHeight + 16 > innerHeight ? pos.top-el.offsetHeight-8 : pos.bottom+8))+"px";
  button.setAttribute("aria-expanded","true");
  pluginMenu = {id,pid,button,el,signature:JSON.stringify(info)};
  el.querySelector("button:not(:disabled)")?.focus({preventScroll:true});
}

function syncMenuActions(el,id,pid) {
  const wait = el.querySelector(".np-wait");
  if (!wait) return;
  const locked = nodePlugins.busy(id) || !!pluginChange(id,pid)?.pending;
  wait.hidden = !locked;
  for (const b of el.querySelectorAll("[data-manage]")) b.disabled = locked;
}

function syncPluginViews() {
  if (state.view === "plugins") pluginStore.sync();
  if (state.view === "runner") {
    if (!state.servers.has(state.runnerServer)) showView("servers");
    else nodePlugins.sync();
  }
  if (state.detailId && state.detailTab === "plugins") {
    const server = state.servers.get(state.detailId);
    if (server) renderDrawerPlugins(server);
  }
  if (pluginMenu) {
    const p = nodePlugin(state.servers.get(pluginMenu.id),pluginMenu.pid);
    if (!p || pluginMenu.signature !== JSON.stringify(pluginInfo(state.servers.get(pluginMenu.id),p)))
      dismissPluginMenu();
    else syncMenuActions(pluginMenu.el,pluginMenu.id,pluginMenu.pid);
  }
}

function handleAvatarClick(e) {
  const b = e.target.closest("[data-node-plugin]");
  if (!b) return;
  const id = b.parentNode.dataset.pluginServer, pid = b.dataset.nodePlugin;
  if (pid === "add") openPluginStore(id);
  else if (pid === "more") openDetail(id,"plugins");
  else showPluginMenu(b,id,pid);
}
document.addEventListener("pointerdown", e => {
  if (pluginMenu && !pluginMenu.el.contains(e.target) && !pluginMenu.button.contains(e.target)) dismissPluginMenu();
});
document.addEventListener("focusin", e => {
  if (pluginMenu && !pluginMenu.el.contains(e.target) && e.target !== pluginMenu.button) dismissPluginMenu();
});
window.addEventListener("resize",() => dismissPluginMenu());
window.addEventListener("scroll",() => dismissPluginMenu(), {passive:true});
document.getElementById("drawer").addEventListener("scroll",() => dismissPluginMenu(), {passive:true});
document.getElementById("d-plugin-panel").addEventListener("click",handleAvatarClick);
