"use strict";
/* NodePulse panel — vanilla JS, no build step.
   Data: GET /api/servers + history API for first paint, then /ws/browser
   pushes snapshot / metrics / online / offline / term_closed in real time.
   Terminals are multi-session tabs in a bottom dock: switching servers or
   collapsing the dock never ends a shell; closing its tab does. Binary
   terminal frames: [version=1][flags][sid_len][session_id][payload],
   flags bit0 = replay of recent output after reattach. */

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------------------------------------------------------------------------
// Formatting + health score
// ---------------------------------------------------------------------------

function fmtBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / 1024 ** i;
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}
// net_rx_bps / net_tx_bps are treated as bytes per second (agent protocol).
const fmtRate = (n) => `${fmtBytes(n || 0)}/s`;
function fmtUptime(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return "–";
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  return d > 0 ? (h > 0 ? `${d}天${h}时` : `${d}天`) : h > 0 ? `${h}时${m}分` : `${m}分`;
}
const pct = (used, total) => (total > 0 ? Math.min(100, (used / total) * 100) : 0);
// Agent-measured WS RTT; null until the first ping/pong completes.
function fmtLatency(m) {
  const v = m?.latency_ms;
  if (!Number.isFinite(v) || v <= 0) return "–";
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`;
}
// Real network identity from Cloudflare request.cf (server.net), e.g.
// {country:"JP", city:"Tokyo", ip:"203.0.113.7", asn:64500, as_org:"..."}
// Returns {chip, text} or null when the edge gave us nothing (local dev).
function countryFlag(country) {
  const code = String(country || "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code) || code === "XX" || code === "T1") return "";
  return String.fromCodePoint(...[...code].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}
function netLine(server) {
  const net = server.net;
  if (!net || (!net.country && !net.city && !net.ip && !net.as_org && !net.asn)) return null;
  const place = [net.city, net.country].filter(Boolean).join(", ");
  const org = net.as_org ? (net.asn ? `AS${net.asn} ${net.as_org}` : net.as_org)
    : (net.asn ? `AS${net.asn}` : "");
  const text = [place, net.ip, org].filter(Boolean).join(" · ");
  const flag = countryFlag(net.country);
  return {
    flag,
    chip: flag ? `${flag} ${net.country}` : (net.country || net.colo || "—"),
    text,
  };
}
function fmtDurationMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "–";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时 ${min % 60} 分`;
  return `${Math.floor(hour / 24)} 天 ${hour % 24} 小时`;
}
const fmtDateTime = (ts) => ts
  ? new Date(ts).toLocaleString("zh-CN", { hour12: false }) : "–";

/* Health score 0–100, computed in the frontend:
   - offline (or no metrics yet) => 0 / unknown
   - start at 100, subtract threshold penalties so a normally-loaded box
     stays in the 90s and only sustained pressure pulls the score down:
       CPU  above 70%: -(cpu-70)  * 1.2   (max -36)
       MEM  above 70%: -(mem-70)  * 1.0   (max -30)
       DISK above 80%: -(disk-80) * 1.5   (max -30)
       load1 per core above 1.0: -(ratio-1) * 10 (max -20)
   - clamp to [0, 100], round to integer. */
function healthScore(server) {
  const m = server.latest;
  if (!server.online || !m) return null;
  let score = 100;
  score -= Math.min(36, Math.max(0, (m.cpu_pct || 0) - 40) * 0.55);
  score -= Math.min(30, Math.max(0, pct(m.mem_used, m.mem_total) - 50) * 0.55);
  score -= Math.min(30, Math.max(0, pct(m.disk_used, m.disk_total) - 60) * 0.7);
  const cores = server.hello?.cpu_cores || 0;
  if (cores > 0 && m.load1 != null) {
    score -= Math.min(20, Math.max(0, m.load1 / cores - 1) * 10);
  }
  return Math.max(0, Math.min(100, Math.round(score)));
}
function isAlert(server) {
  // Alert = offline, or CPU / memory / disk above 85% (real thresholds).
  const m = server.latest;
  if (!server.online) return true;
  if (!m) return false;
  return (m.cpu_pct || 0) > 85 || pct(m.mem_used, m.mem_total) > 85 || pct(m.disk_used, m.disk_total) > 85;
}
const healthColor = (s) => (s == null ? "#9aa3b8" : s >= 80 ? "#16a34a" : s >= 55 ? "#d97706" : "#dc2626");

// ---------------------------------------------------------------------------
// State + API
// ---------------------------------------------------------------------------

const state = {
  servers: new Map(), // id -> server (with .spark = recent cpu values)
  detailId: null,
  detailTab: "overview",
  detailHistory: [],
  ws: null,
  wsRetryMs: 1000,
  loggedIn: false,
  filter: "all",
  view: "servers",
  alerts: [],
  alertFilter: "active",
  activeAlertCount: null,
  sort: "default",
  paused: false,
  lastUpdate: null,
};

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "content-type": "application/json" },
    ...options,
  });
  if (res.status === 401 && path !== "/api/login") { showLogin(); throw new Error("unauthorized"); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function upsertServer(server) {
  const prev = state.servers.get(server.id);
  state.servers.set(server.id, { ...prev, ...server, spark: prev?.spark || [] });
}

function toast(message) {
  const el = $("toast");
  el.textContent = message;
  el.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add("hidden"), 3200);
}

// ---------------------------------------------------------------------------
// Rendering: stats + card grid
// ---------------------------------------------------------------------------

let renderQueued = false;
function scheduleRender() {
  if (state.paused) return; // data keeps flowing; panel repaint is paused
  if (renderQueued) return;
  renderQueued = true;
  setTimeout(() => { renderQueued = false; render(); }, 200);
}

function barRow(label, valuePct, valueText, cls = "") {
  const hot = valuePct > 85 ? " hot" : "";
  return `<div class="bar-row"><span>${label}</span>
    <span class="bar"><i class="${cls}${hot}" style="width:${Math.min(100, valuePct).toFixed(1)}%"></i></span>
    <span class="bar-val">${esc(valueText)}</span></div>`;
}

function cardHtml(server) {
  const m = server.latest || {};
  const score = healthScore(server);
  const status = !server.online ? ["offline", "离线"] : isAlert(server) ? ["alert", "告警"] : ["online", "在线"];
  const memPct = pct(m.mem_used, m.mem_total), diskPct = pct(m.disk_used, m.disk_total);
  const hello = server.hello || {};
  const spec = [
    hello.hostname,
    hello.cpu_cores ? `${hello.cpu_cores} 核` : "",
    m.mem_total ? fmtBytes(m.mem_total) : "",
    hello.os,
  ].filter(Boolean).join(" · ");
  const net = netLine(server);
  const chip = net ? net.chip : (hello.arch || "—");
  return `<article class="glass card ${server.online ? "" : "offline"} ${state.detailId === server.id ? "selected" : ""}" data-id="${esc(server.id)}" tabindex="0">
    <div class="card-head">
      <span class="dot ${server.online ? "on" : status[0] === "alert" ? "on" : "off"}" ${status[0] === "alert" ? 'style="background:var(--amber);box-shadow:0 0 8px rgba(217,119,6,.7)"' : ""}></span>
      <span class="card-name">${esc(server.name)}</span>
      <span class="status ${status[0]}">${status[1]}</span>
      <span class="card-health"><b style="color:${healthColor(score)}">${score ?? "–"}</b><small>健康分</small></span>
    </div>
    <div class="card-sub" title="${esc(net ? net.text : (spec || server.id))}"><span class="spec-chip">${esc(chip)}</span>${esc(net ? net.text : (spec || server.id))}</div>
    ${net && spec ? `<div class="card-sub2" title="${esc(spec)}">${esc(spec)}</div>` : ""}
    <div class="bars">
      ${barRow("CPU", m.cpu_pct || 0, server.latest ? `${(m.cpu_pct || 0).toFixed(0)}%` : "–", "cpu")}
      ${barRow("内存", memPct, server.latest ? `${memPct.toFixed(0)}%` : "–", "mem")}
      ${barRow("磁盘", diskPct, server.latest ? `${diskPct.toFixed(0)}%` : "–", "disk")}
    </div>
    <div class="spark" data-spark="${esc(server.id)}" aria-hidden="true"><span class="spark-empty">暂无曲线</span></div>
    <div class="card-foot">
      <span class="rate">↓ <b>${server.online ? fmtRate(m.net_rx_bps) : "–"}</b></span>
      <span class="rate">↑ <b>${server.online ? fmtRate(m.net_tx_bps) : "–"}</b></span>
      <span>负载 <b>${m.load1 != null ? Number(m.load1).toFixed(2) : "–"}</b></span>
      <span>运行 <b>${fmtUptime(m.uptime_sec)}</b></span>
      <span>延迟 <b>${fmtLatency(m)}</b></span>
    </div>
  </article>`;
}

// ---------------------------------------------------------------------------
// Charts (uPlot, vendored locally): card sparklines + detail trend.
// Instances are reused across re-renders (root node is re-attached into the
// fresh card placeholder and fed with setData) so realtime metrics never
// rebuild a chart; destroyed only when the server disappears.
// ---------------------------------------------------------------------------

const sparkCharts = new Map(); // server_id -> uPlot instance

function sparkData(server) {
  const pts = (server?.spark || []).filter((p) => Array.isArray(p));
  return [pts.map((p) => p[0]), pts.map((p) => p[1])];
}

function sparkYRange(u, min, max) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 100];
  // Real proportions with breathing room: pad by 25% of span (min 6 points),
  // keep at least a 24-point window, never exceed the 0-100 CPU domain.
  const span = Math.max(max - min, 1);
  const pad = Math.max(6, span * 0.25);
  let lo = Math.max(0, min - pad);
  let hi = Math.min(100, max + pad);
  if (hi - lo < 24) {
    const mid = (lo + hi) / 2;
    lo = Math.max(0, mid - 12);
    hi = Math.min(100, lo + 24);
    lo = Math.max(0, hi - 24);
  }
  return [lo, hi];
}

function syncSparks() {
  const seen = new Set();
  for (const mount of document.querySelectorAll("[data-spark]")) {
    const id = mount.dataset.spark;
    seen.add(id);
    const server = state.servers.get(id);
    const data = sparkData(server);
    const hasData = server?.online && data[0].length >= 2;
    const empty = mount.querySelector(".spark-empty");
    if (empty) empty.classList.toggle("hidden", !!hasData);
    let chart = sparkCharts.get(id);
    if (!hasData) {
      if (chart) { chart.destroy(); sparkCharts.delete(id); }
      continue;
    }
    const width = mount.clientWidth;
    if (!width) continue;
    if (!chart) {
      chart = new uPlot({
        width, height: 38,
        padding: [5, 2, 3, 2],
        legend: { show: false },
        cursor: { show: false },
        select: { show: false },
        scales: { x: { time: true }, y: { range: sparkYRange } },
        axes: [{ show: false }, { show: false }],
        series: [{}, {
          label: "CPU",
          stroke: "#3b82f6", width: 1.5,
          fill: "rgba(59,130,246,.12)",
          points: { show: false },
        }],
      }, data, mount);
      sparkCharts.set(id, chart);
    } else {
      if (chart.root.parentNode !== mount) mount.appendChild(chart.root);
      if (Math.abs(chart.width - width) > 1) chart.setSize({ width, height: 38 });
      chart.setData(data);
    }
  }
  // Destroy charts whose server is gone (deleted), keep filtered-out ones
  // detached for reuse when they become visible again.
  for (const [id, chart] of sparkCharts) {
    if (!state.servers.has(id)) { chart.destroy(); sparkCharts.delete(id); }
  }
}

let chartResizeQueued = false;
window.addEventListener("resize", () => {
  if (chartResizeQueued) return;
  chartResizeQueued = true;
  requestAnimationFrame(() => {
    chartResizeQueued = false;
    syncSparks();
    if (state.detailId) drawChart();
  });
});

function render() {
  const all = [...state.servers.values()];
  const online = all.filter((s) => s.online);
  const alerts = all.filter((s) => s.online && isAlert(s));
  const attention = alerts.length + (all.length - online.length);
  $("stat-online").textContent = online.length;
  $("stat-total").textContent = `/ ${all.length} 台`;
  $("stat-online-sub").textContent = all.length
    ? `${all.length - online.length} 台离线 · ${alerts.length} 台告警中` : "尚未添加服务器";
  const scores = online.map(healthScore).filter((s) => s != null);
  const avgHealth = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null;
  $("stat-health").textContent = avgHealth ?? "–";
  $("stat-health").style.color = healthColor(avgHealth);
  $("nav-server-count").textContent = all.length;
  const alertBadge = $("nav-alert-count");
  const badgeCount = state.activeAlertCount ?? attention;
  alertBadge.textContent = badgeCount;
  alertBadge.title = `${badgeCount} 条进行中的告警`;
  alertBadge.classList.toggle("hidden", badgeCount === 0);
  const mobileBadge = $("mobile-alert-count");
  if (mobileBadge) {
    mobileBadge.textContent = badgeCount;
    mobileBadge.classList.toggle("hidden", badgeCount === 0);
  }
  const lastUpdateEl = $("last-update");
  if (lastUpdateEl) {
    lastUpdateEl.textContent = state.lastUpdate
      ? new Date(state.lastUpdate).toLocaleTimeString("zh-CN", { hour12: false }) : "–";
  }
  const version = online.find((s) => s.hello?.agent_version)?.hello.agent_version;
  $("agent-version").textContent = version ? `v${version}` : "–";
  document.querySelectorAll("#filter-pills .pill").forEach((el) =>
    el.classList.toggle("active", el.dataset.filter === state.filter));

  $("empty-state").classList.toggle("hidden", all.length > 0);
  const q = $("search").value.trim().toLowerCase();
  const filter = state.filter;
  const visible = all.filter((s) => {
    if (q && !`${s.name} ${s.group || ""} ${s.hello?.hostname || ""} ${s.hello?.os || ""} ${s.id} ${s.net?.ip || ""} ${s.net?.city || ""} ${s.net?.country || ""} ${s.net?.as_org || ""} ${s.net?.asn ? "as" + s.net.asn : ""}`.toLowerCase().includes(q)) return false;
    if (filter === "online" && !s.online) return false;
    if (filter === "offline" && s.online) return false;
    if (filter === "alert" && !isAlert(s)) return false;
    return true;
  });
  if (state.sort === "health") visible.sort((a, b) => (healthScore(a) ?? -1) - (healthScore(b) ?? -1));
  else if (state.sort === "cpu") visible.sort((a, b) => (b.latest?.cpu_pct || 0) - (a.latest?.cpu_pct || 0));
  else if (state.sort === "name") visible.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  // Grouped sections: named groups A-Z, ungrouped last.
  const byGroup = new Map();
  for (const srv of visible) {
    const g = srv.group || "";
    if (!byGroup.has(g)) byGroup.set(g, []);
    byGroup.get(g).push(srv);
  }
  const groupRank = (g) => Math.min(...byGroup.get(g).map((x) => x.created_at || 0));
  const groupNames = [...byGroup.keys()].sort((a, b) =>
    a === "" ? 1 : b === "" ? -1 : groupRank(a) - groupRank(b));
  const showHeads = groupNames.length > 1 || (groupNames.length === 1 && groupNames[0] !== "");
  $("grid").innerHTML = groupNames.map((g) => {
    const list = byGroup.get(g);
    const onlineN = list.filter((x) => x.online).length;
    const head = showHeads ? `<div class="group-head"><h3>${esc(g || "未分组")}</h3>
      <span class="g-count">${list.length} 台</span>
      <span class="g-online" ${onlineN ? "" : 'style="color:var(--muted)"'}>${onlineN} 在线</span></div>` : "";
    return `<section class="group-section">${head}<div class="grid">${list.map(cardHtml).join("")}</div></section>`;
  }).join("");
  // Keep the group datalist (add-server + detail edit) current.
  const allGroups = [...new Set(all.map((x) => x.group).filter(Boolean))].sort();
  $("group-list").innerHTML = allGroups.map((g) => `<option value="${esc(g)}">`).join("");
  $("no-match").classList.toggle("hidden", !(all.length && !visible.length));
  syncSparks();
  if (state.detailId && state.servers.has(state.detailId)) renderDetailLite();
}

// ---------------------------------------------------------------------------
// Alert center: persisted message cards
// ---------------------------------------------------------------------------

const ALERT_TYPE_META = {
  offline: { icon: "🔴", label: "节点离线", cls: "critical" },
  cpu: { icon: "⚠️", label: "CPU 超阈值", cls: "warning" },
  memory: { icon: "⚠️", label: "内存超阈值", cls: "warning" },
  disk: { icon: "⚠️", label: "磁盘超阈值", cls: "warning" },
  recovery: { icon: "🟢", label: "已恢复", cls: "recovery" },
};
function alertCardHtml(event) {
  const meta = ALERT_TYPE_META[event.type] || { icon: "⚠️", label: event.type, cls: "warning" };
  const metricLabel = { cpu: "CPU", memory: "内存", disk: "磁盘", offline: "离线" }[event.metric] || "";
  const title = event.type === "recovery" && metricLabel
    ? `${metricLabel}恢复` : meta.label;
  const duration = event.status === "active"
    ? Date.now() - event.started_at : event.duration_ms;
  const trigger = event.type === "offline"
    ? "Agent 连接中断，超过离线宽限仍未恢复"
    : event.value != null
      ? `${metricLabel || "指标"} ${Number(event.value).toFixed(1)}%` +
        (event.threshold != null ? ` / 阈值 ${event.threshold}%` : "") +
        (event.peak_value != null && event.peak_value !== event.value
          ? ` · 峰值 ${Number(event.peak_value).toFixed(1)}%` : "")
      : "—";
  const server = state.servers.get(event.server_id);
  const flag = countryFlag(server?.net?.country);
  return `<article class="alert-card ${meta.cls} ${event.status}" data-alert-server="${esc(event.server_id)}" tabindex="0" title="点击查看服务器详情">
    <div class="alert-card-icon" aria-hidden="true">${meta.icon}</div>
    <div class="alert-card-main">
      <div class="alert-card-top">
        <h3>${esc(title)}</h3>
        <span class="alert-status ${event.status}">${event.status === "active" ? "进行中" : "已恢复"}</span>
      </div>
      <p class="alert-server">${flag ? `${flag} ` : ""}<b>${esc(event.server_name)}</b><span>${esc(event.group || "未分组")}</span></p>
      <p class="alert-message">${esc(String(event.message || "")
        .replace(/^[🔴🟢⚠️✅]\s*/u, "")
        .replace(/（最后上报 [^）]+）/, ""))}</p>
      <dl class="alert-meta">
        <div><dt>触发值</dt><dd>${esc(trigger)}</dd></div>
        <div><dt>发生时间</dt><dd>${esc(fmtDateTime(event.started_at))}</dd></div>
        <div><dt>持续时长</dt><dd data-alert-duration="${event.id}">${esc(fmtDurationMs(duration))}</dd></div>
        ${event.recovered_at && event.type !== "recovery"
          ? `<div><dt>恢复时间</dt><dd>${esc(fmtDateTime(event.recovered_at))}</dd></div>` : ""}
      </dl>
    </div>
  </article>`;
}
function renderAlerts() {
  const list = state.alertFilter === "active"
    ? state.alerts.filter((a) => a.status === "active") : state.alerts;
  const active = state.activeAlertCount ??
    state.alerts.filter((a) => a.status === "active").length;
  $("alerts-summary").textContent =
    `${active} 条进行中 · 共保留最近 ${state.alerts.length} 条告警消息`;
  document.querySelectorAll("[data-alert-filter]").forEach((el) =>
    el.classList.toggle("active", el.dataset.alertFilter === state.alertFilter));
  $("alerts-list").innerHTML = list.map(alertCardHtml).join("");
  const empty = list.length === 0;
  $("alerts-empty").classList.toggle("hidden", !empty);
  $("alerts-list").classList.toggle("hidden", empty);
  if (empty) {
    $("alerts-empty-title").textContent = state.alertFilter === "active"
      ? "暂无进行中的告警" : "暂无告警消息";
    $("alerts-empty-text").textContent = state.alertFilter === "active" && state.alerts.length
      ? "历史告警都已恢复，可切换到「全部」查看消息记录。"
      : "节点离线或 CPU / 内存 / 磁盘超过阈值时，告警消息会出现在这里。";
  }
  const badge = $("nav-alert-count");
  badge.textContent = active;
  badge.title = `${active} 条进行中的告警`;
  badge.classList.toggle("hidden", active === 0);
  const mobileBadge = $("mobile-alert-count");
  if (mobileBadge) {
    mobileBadge.textContent = active;
    mobileBadge.classList.toggle("hidden", active === 0);
  }
  renderDetailAlerts();
}
async function loadAlerts() {
  try {
    const data = await api("/api/alerts?status=all&limit=200");
    state.alerts = data.alerts || [];
    state.activeAlertCount = data.active_count ?? 0;
    renderAlerts();
    scheduleRender();
  } catch (e) {
    if (state.view === "alerts") toast(`告警加载失败：${e.message}`);
  }
}
function upsertAlertEvent(event, activeCount) {
  if (event) {
    const i = state.alerts.findIndex((a) => a.id === event.id);
    if (i >= 0) state.alerts[i] = event;
    else state.alerts.unshift(event);
    state.alerts.sort((a, b) => b.started_at - a.started_at || b.id - a.id);
    state.alerts = state.alerts.slice(0, 200);
  }
  if (Number.isFinite(activeCount)) state.activeAlertCount = activeCount;
  renderAlerts();
  scheduleRender();
}
const overviewTitleHtml = document.querySelector(".page-title p")?.innerHTML || "";
function showView(view) {
  state.view = view;
  const alerts = view === "alerts";
  $("alerts-panel").classList.toggle("hidden", !alerts);
  $("nodes-panel").classList.toggle("hidden", alerts);
  document.querySelector(".stat-grid")?.classList.toggle("hidden", alerts);
  document.querySelector(".head-actions")?.classList.toggle("hidden", alerts);
  const title = document.querySelector(".page-title h1");
  const subtitle = document.querySelector(".page-title p");
  if (title) title.textContent = alerts ? "告警中心" : "服务器总览";
  if (subtitle) {
    subtitle.innerHTML = alerts
      ? "离线、超阈值与恢复消息 · 每条告警一张卡片 · 保留最近 200 条"
      : overviewTitleHtml;
  }
  if (alerts) { renderAlerts(); loadAlerts(); }
}

// ---------------------------------------------------------------------------
// Detail drawer + chart
// ---------------------------------------------------------------------------

function detailTiles(server) {
  const m = server.latest || {};
  const tiles = [
    ["CPU", server.latest ? `${(m.cpu_pct || 0).toFixed(1)}%` : "–"],
    ["内存", server.latest ? `${fmtBytes(m.mem_used)} / ${fmtBytes(m.mem_total)}` : "–"],
    ["磁盘", server.latest ? `${fmtBytes(m.disk_used)} / ${fmtBytes(m.disk_total)}` : "–"],
    ["Swap", server.latest ? `${fmtBytes(m.swap_used || 0)} / ${fmtBytes(m.swap_total || 0)}` : "–"],
    ["网络 ↓/↑", server.latest ? `${fmtRate(m.net_rx_bps)} / ${fmtRate(m.net_tx_bps)}` : "–"],
    ["负载 1/5/15", server.latest ? [m.load1, m.load5, m.load15].map((v) => Number(v || 0).toFixed(2)).join(" / ") : "–"],
    ["TCP 连接 / 进程", server.latest ? `${m.tcp_conn ?? "–"} / ${m.process_count ?? "–"}` : "–"],
    ["延迟 (Agent↔服务端)", fmtLatency(m)],
    ["运行时间", fmtUptime(m.uptime_sec)],
  ];
  return tiles.map(([k, v]) => `<div class="d-metric"><div class="v">${esc(v)}</div><div class="k">${esc(k)}</div></div>`).join("");
}

function setDetailTab(tab) {
  if (!["overview", "terminal", "alerts", "settings"].includes(tab)) tab = "overview";
  state.detailTab = tab;
  document.querySelectorAll("[data-detail-tab]").forEach((el) => {
    const on = el.dataset.detailTab === tab;
    el.classList.toggle("active", on);
    el.setAttribute("aria-selected", String(on));
  });
  document.querySelectorAll("[data-detail-panel]").forEach((el) =>
    el.classList.toggle("hidden", el.dataset.detailPanel !== tab));
  $("drawer").scrollTop = 0;
  if (tab === "overview") requestAnimationFrame(() => drawChart());
  if (tab === "alerts") { renderDetailAlerts(); loadAlerts(); }
  if (tab === "terminal") renderDetailTermSessions();
}

function renderDetailAlerts() {
  const listEl = $("d-alerts-list");
  if (!listEl || !state.detailId) return;
  const mine = state.alerts.filter((a) => a.server_id === state.detailId);
  const active = mine.filter((a) => a.status === "active").length;
  const badge = $("d-alert-count");
  badge.textContent = active;
  badge.classList.toggle("hidden", active === 0);
  $("d-alerts-summary").textContent =
    `${active} 条进行中 · 共保留最近 ${mine.length} 条该服务器告警消息`;
  listEl.innerHTML = mine.map(alertCardHtml).join("");
  $("d-alerts-empty").classList.toggle("hidden", mine.length > 0);
  listEl.classList.toggle("hidden", mine.length === 0);
}

function renderDetailTermSessions() {
  const wrap = $("d-term-sessions");
  if (!wrap || !state.detailId) return;
  const mine = [...termTabs.values()].filter((t) => t.server_id === state.detailId);
  const live = mine.filter((t) => !t.closed).length;
  const badge = $("d-term-count");
  badge.textContent = live;
  badge.classList.toggle("hidden", live === 0);
  wrap.innerHTML = mine.map((t) => {
    const st = t.closed ? ["已结束", ""]
      : t.reconnecting ? ["重连中…", "warn"] : ["运行中", "on"];
    return `<div class="d-term-session">
      <span class="s-name">${esc(t.label)}</span>
      <span class="s-state ${st[1]}">${st[0]}</span>
      <button class="btn" data-detail-term-open="${esc(t.session_id)}">打开</button>
      <button class="btn ghost" data-detail-term-close="${esc(t.session_id)}" title="关闭终端">✕</button>
    </div>`;
  }).join("");
  $("d-term-empty").classList.toggle("hidden", mine.length > 0);
}

function renderDetailLite() {
  const server = state.servers.get(state.detailId);
  if (!server) return;
  const score = healthScore(server);
  $("d-name").textContent = server.name;
  const net = netLine(server);
  $("d-sub").textContent =
    `${server.online ? "在线" : "离线"} · ${server.hello?.hostname || server.id}` +
    (net ? ` · ${net.flag ? `${net.flag} ` : ""}${net.text}` : "") +
    (server.last_seen ? ` · 最后上报 ${new Date(server.last_seen).toLocaleString("zh-CN", { hour12: false })}` : "");
  const badge = $("d-health");
  badge.innerHTML = `${score ?? "–"}<small>健康分</small>`;
  badge.style.color = healthColor(score);
  $("d-metrics").innerHTML = detailTiles(server);
  renderSysinfo(server);
  document.querySelectorAll(".d-term-toggle").forEach((el) => {
    el.checked = !!server.terminal_enabled;
  });
  if (document.activeElement !== $("d-group")) $("d-group").value = server.group || "";
  if (document.activeElement !== $("d-rename")) $("d-rename").value = server.name || "";
  updateTermHint(server);
  renderDetailAlerts();
  renderDetailTermSessions();
  if (state.detailTab === "overview") drawChart();
}

let detailChart = null;

function detailChartData() {
  const seen = new Map();
  for (const p of state.detailHistory) {
    const ts = Number(p.ts);
    if (!Number.isFinite(ts) || ts <= 0) continue;
    seen.set(ts, p);
  }
  const points = [...seen.values()].sort((a, b) => a.ts - b.ts);
  return [
    points.map((p) => p.ts / 1000),
    points.map((p) => (Number.isFinite(p.cpu_pct) ? p.cpu_pct : null)),
    points.map((p) => (p.mem_total ? pct(p.mem_used, p.mem_total) : null)),
    points.map((p) => (p.net_rx_bps || 0) + (p.net_tx_bps || 0)),
  ];
}

function fmtChartTime(sec) {
  return new Date(sec * 1000).toLocaleString("zh-CN", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

function detailTooltipPlugin() {
  return {
    hooks: {
      setCursor: [(u) => {
        const tip = $("d-chart-tooltip");
        const idx = u.cursor.idx;
        if (idx == null || u.cursor.left < 0) { tip.classList.add("hidden"); return; }
        const [xs, cpu, mem, net] = u.data;
        const fmtPct = (v) => (v == null ? "–" : `${v.toFixed(1)}%`);
        tip.innerHTML =
          `<b>${esc(fmtChartTime(xs[idx]))}</b>` +
          `<span><i style="background:#3b82f6"></i>CPU ${fmtPct(cpu[idx])}</span>` +
          `<span><i style="background:#8b5cf6"></i>内存 ${fmtPct(mem[idx])}</span>` +
          `<span><i style="background:#10b981"></i>网络 ${fmtRate(net[idx])}</span>`;
        tip.classList.remove("hidden");
        const wrap = $("d-chart");
        const x = u.cursor.left + u.bbox.left / devicePixelRatio;
        const y = u.cursor.top + u.bbox.top / devicePixelRatio;
        const flip = x > wrap.clientWidth - 170;
        tip.style.left = `${flip ? x - 158 : x + 14}px`;
        tip.style.top = `${Math.max(6, Math.min(y - 10, wrap.clientHeight - 96))}px`;
      }],
    },
  };
}

function drawChart() {
  const wrap = $("d-chart");
  const mount = $("d-chart-mount");
  const empty = $("d-chart-empty");
  if (!wrap || !mount) return;
  const data = detailChartData();
  const hasData = data[0].length >= 2;
  empty.classList.toggle("hidden", hasData);
  if (!hasData) {
    $("d-chart-tooltip").classList.add("hidden");
    if (detailChart) detailChart.setData([[], [], [], []]);
    return;
  }
  const width = wrap.clientWidth;
  if (!width) return; // drawer hidden; redrawn on open/resize
  if (!detailChart) {
    detailChart = new uPlot({
      width, height: 200,
      padding: [10, 6, 0, 0],
      legend: { show: false },
      cursor: { points: { size: 6 } },
      select: { show: false },
      plugins: [detailTooltipPlugin()],
      scales: {
        x: { time: true },
        y: { range: [0, 100] },
        net: { range: (u, min, max) => [0, Math.max(max * 1.15, 1024)] },
      },
      axes: [
        {
          stroke: "#6b7488", space: 92, grid: { stroke: "rgba(120,140,200,.14)" },
          ticks: { stroke: "rgba(120,140,200,.25)" },
          values: (u, splits) => splits.map((s) => fmtChartTime(s)),
        },
        {
          scale: "y", stroke: "#6b7488", size: 38,
          grid: { stroke: "rgba(120,140,200,.18)" },
          ticks: { stroke: "rgba(120,140,200,.25)" },
          splits: [0, 25, 50, 75, 100],
          values: (u, splits) => splits.map((s) => `${s}%`),
        },
        {
          scale: "net", side: 1, stroke: "#0d9488", size: 64,
          grid: { show: false }, ticks: { stroke: "rgba(16,185,129,.3)" },
          values: (u, splits) => splits.map((s) => fmtRate(s)),
        },
      ],
      series: [{},
        { label: "CPU", scale: "y", stroke: "#3b82f6", width: 1.8, points: { show: false } },
        { label: "内存", scale: "y", stroke: "#8b5cf6", width: 1.8, points: { show: false } },
        { label: "网络", scale: "net", stroke: "#10b981", width: 1.5,
          fill: "rgba(16,185,129,.08)", points: { show: false } },
      ],
    }, data, mount);
  } else {
    if (Math.abs(detailChart.width - width) > 1) detailChart.setSize({ width, height: 200 });
    detailChart.setData(data);
  }
}

function renderSysinfo(server) {
  const hello = server.hello || {};
  const net = server.net || {};
  const flag = countryFlag(net.country);
  const place = [flag, net.city, net.region, net.country].filter(Boolean).join(" ");
  const org = net.as_org ? (net.asn ? `AS${net.asn} ${net.as_org}` : net.as_org)
    : (net.asn ? `AS${net.asn}` : "");
  $("d-sysinfo").innerHTML = [
    ["主机名", hello.hostname], ["操作系统", hello.os], ["内核", hello.kernel],
    ["CPU", hello.cpu_model ? `${hello.cpu_model} · ${hello.cpu_cores || "?"} 核` : ""],
    ["架构", hello.arch], ["Agent 版本", hello.agent_version],
    ["地区", place], ["IP", net.ip], ["运营商", org],
    ["Cloudflare 节点", net.colo], ["服务器 ID", server.id],
  ].map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v || "–")}</dd>`).join("");
}

async function openDetail(id, tab = "overview") {
  const server = state.servers.get(id);
  if (!server) return;
  state.detailId = id;
  state.detailHistory = [];
  $("drawer").classList.remove("hidden");
  $("drawer-overlay").classList.remove("hidden");
  setDetailTab(tab);
  renderSysinfo(server);
  renderDetailLite();
  try {
    const data = await api(`/api/servers/${encodeURIComponent(id)}/history?hours=24`);
    if (state.detailId === id) { state.detailHistory = data.points || []; drawChart(); }
  } catch (e) { toast(`历史数据加载失败：${e.message}`); }
}

function closeDetail() {
  state.detailId = null;
  $("drawer").classList.add("hidden");
  $("drawer-overlay").classList.add("hidden");
}

// ---------------------------------------------------------------------------
// Terminals: multi-tab dock (xterm.js, dark smoked glass)
// ---------------------------------------------------------------------------

const MAX_TERM_PER_SERVER = 4;
const MAX_TERM_TOTAL = 16;
const termTabs = new Map(); // session_id -> tab
const termSeqByServer = new Map(); // server_id -> last tab number
let activeTermId = null;

function encodeTermFrame(sessionId, payloadBytes) {
  const sid = new TextEncoder().encode(sessionId);
  const out = new Uint8Array(3 + sid.length + payloadBytes.length);
  out[0] = 1; out[1] = 0; out[2] = sid.length;
  out.set(sid, 3); out.set(payloadBytes, 3 + sid.length);
  return out;
}
function decodeTermFrame(buf) {
  const bytes = new Uint8Array(buf);
  if (bytes.length < 3 || bytes[0] !== 1) return null;
  const sidLen = bytes[2];
  if (bytes.length < 3 + sidLen) return null;
  return {
    flags: bytes[1],
    session_id: new TextDecoder().decode(bytes.subarray(3, 3 + sidLen)),
    payload: bytes.subarray(3 + sidLen),
  };
}
function newSessionId() {
  const rand = [...crypto.getRandomValues(new Uint8Array(12))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  return `term_${rand}`;
}
const liveTermTabs = () => [...termTabs.values()].filter((t) => !t.closed);

function openTermDock() {
  $("term-dock").classList.remove("hidden");
  document.body.classList.add("term-dock-open");
  const tab = termTabs.get(activeTermId);
  if (tab) scheduleFitTermTab(tab, true);
}
function closeTermDock() {
  $("term-dock").classList.add("hidden");
  document.body.classList.remove("term-dock-open");
}

function renderTermTabs() {
  const wrap = $("term-tabs");
  wrap.innerHTML = [...termTabs.values()].map((t) => `
    <span class="term-tab ${t.session_id === activeTermId ? "active" : ""} ${t.closed ? "closed" : ""} ${t.reconnecting && !t.closed ? "reconnecting" : ""}"
          data-term-tab="${esc(t.session_id)}" title="${esc(t.label)}${t.closed ? "（已结束）" : t.reconnecting ? "（Agent 重连中，会话保留）" : ""}">
      ${t.unread ? '<span class="unread"></span>' : ""}
      <span>${esc(t.label)}${t.reconnecting && !t.closed ? " · 重连中…" : ""}</span>
      <button class="tab-close" data-term-close="${esc(t.session_id)}" title="关闭终端">✕</button>
    </span>`).join("");
  const live = liveTermTabs().length;
  const badge = $("term-badge");
  badge.textContent = live;
  badge.classList.toggle("hidden", live === 0);
  const waiting = [...termTabs.values()].filter((t) => t.reconnecting && !t.closed).length;
  const status = $("term-reconnect-status");
  if (status) {
    status.textContent = waiting
      ? `连接中断，${waiting} 个终端会话保留中，Agent 重连后自动接回（期间输入会排队发送）`
      : "";
    status.classList.toggle("hidden", waiting === 0);
  }
  $("term-dock-empty").classList.toggle("hidden", termTabs.size > 0);
  $("term-panes").classList.toggle("hidden", termTabs.size === 0);
  if (state.detailId) renderDetailTermSessions();
}

function fitTermTab(tab, sendResize, forceResize = false) {
  if (!tab || tab.session_id !== activeTermId || !tab.instance) return false;
  if ($("term-dock").classList.contains("hidden") || tab.pane.classList.contains("hidden")) {
    return false;
  }
  const rect = tab.pane.getBoundingClientRect();
  if (rect.width < 20 || rect.height < 20) return false;
  try { tab.fit?.fit(); } catch { return false; }
  const cols = tab.instance.cols;
  const rows = tab.instance.rows;
  if (!cols || !rows) return false;
  const changed = tab.lastCols !== cols || tab.lastRows !== rows;
  tab.lastCols = cols;
  tab.lastRows = rows;
  if (sendResize && (changed || forceResize) && !tab.closed &&
      state.ws?.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({
      type: "term_resize", session_id: tab.session_id, server_id: tab.server_id,
      cols, rows,
    }));
  }
  return true;
}

// Fit after layout has settled. Two frames cover un-hiding the dock/pane
// and the browser applying the final flex size; force one resize sync so
// a full-screen program (vi/vim) redraws at the visible row count.
function scheduleFitTermTab(tab, sendResize = true) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    fitTermTab(tab, sendResize, true);
  }));
}

function activateTermTab(sessionId) {
  activeTermId = sessionId;
  for (const t of termTabs.values()) {
    t.pane.classList.toggle("hidden", t.session_id !== sessionId);
    if (t.session_id === sessionId) t.unread = false;
  }
  renderTermTabs();
  const tab = termTabs.get(sessionId);
  if (tab) {
    scheduleFitTermTab(tab, true);
    requestAnimationFrame(() => tab.instance?.focus());
  }
}

function createTermTab(sessionId, serverId, { confirmed = false } = {}) {
  const existing = termTabs.get(sessionId);
  if (existing) { existing.confirmed = existing.confirmed || confirmed; return existing; }
  const server = state.servers.get(serverId);
  const seq = (termSeqByServer.get(serverId) || 0) + 1;
  termSeqByServer.set(serverId, seq);
  const pane = document.createElement("div");
  pane.className = "term-pane hidden";
  $("term-panes").appendChild(pane);
  const tab = {
    session_id: sessionId, server_id: serverId,
    label: `${server?.name || serverId} · ${seq}`,
    pane, instance: null, fit: null,
    confirmed, closed: false, unread: false, awaitingReplay: false,
    reconnecting: false, inputQueue: "", lastAttachAt: 0, attachSocket: null,
  };
  if (typeof Terminal !== "undefined") {
    tab.instance = new Terminal({
      fontSize: 13, cursorBlink: true, scrollback: 5000,
      theme: { background: "rgba(0,0,0,0)", foreground: "#d7e3ff", cursor: "#9db8e8" },
      allowTransparency: true,
    });
    if (typeof FitAddon !== "undefined") {
      tab.fit = new FitAddon.FitAddon();
      tab.instance.loadAddon(tab.fit);
    }
    tab.instance.open(pane);
    // Keep wheel/touch scrolling inside xterm scrollback; CSS
    // overscroll-behavior + body scroll lock stop the page behind moving.
    pane.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });
    pane.addEventListener("touchmove", (e) => e.stopPropagation(), { passive: true });
    tab.instance.onData((data) => {
      if (tab.closed) return;
      const server = state.servers.get(tab.server_id);
      if (!tab.reconnecting && server?.online !== false &&
          state.ws?.readyState === WebSocket.OPEN) {
        state.ws.send(encodeTermFrame(sessionId, new TextEncoder().encode(data)));
      } else if (tab.inputQueue.length < 16384) {
        // Agent/panel connection is down: queue keystrokes (capped) and
        // flush after reattach instead of silently dropping them.
        tab.inputQueue += data;
      }
    });
    new ResizeObserver(() => fitTermTab(tab, true)).observe(pane);
  }
  termTabs.set(sessionId, tab);
  renderTermTabs();
  return tab;
}

// Mark every live tab of a server as waiting for its agent to come back.
// Tabs, scrollback and queued input are kept; nothing is closed.
function markTabsReconnecting(serverId, on = true) {
  let changed = false;
  for (const tab of termTabs.values()) {
    if (tab.closed || (serverId && tab.server_id !== serverId)) continue;
    if (tab.reconnecting !== on) { tab.reconnecting = on; changed = true; }
    if (on) tab.lastAttachAt = 0; // allow an immediate retry on server_online
  }
  if (changed) renderTermTabs();
}

function flushTabInput(tab) {
  if (!tab.inputQueue || tab.closed ||
      state.ws?.readyState !== WebSocket.OPEN) return;
  const data = tab.inputQueue;
  tab.inputQueue = "";
  state.ws.send(encodeTermFrame(tab.session_id, new TextEncoder().encode(data)));
}

function attachTermTab(tab) {
  if (!tab || tab.closed || state.ws?.readyState !== WebSocket.OPEN) return;
  // De-dupe the connect+hello double server_online, but never skip a
  // reattach on a fresh browser socket (its subscription is empty).
  if (tab.awaitingReplay && tab.attachSocket === state.ws &&
      Date.now() - tab.lastAttachAt < 4000) return;
  tab.awaitingReplay = true;
  tab.lastAttachAt = Date.now();
  tab.attachSocket = state.ws;
  const msg = {
    type: "term_attach", session_id: tab.session_id, server_id: tab.server_id,
  };
  // Only send a size measured from a visible, fitted pane. Hidden tabs
  // must not reset the PTY to xterm's 80x24 construction default.
  if (fitTermTab(tab, false) && tab.instance) {
    msg.cols = tab.instance.cols;
    msg.rows = tab.instance.rows;
  }
  state.ws.send(JSON.stringify(msg));
}

function newTerminal(serverId) {
  const server = state.servers.get(serverId);
  if (!server) { toast("先选择一台服务器"); return; }
  if (!server.terminal_enabled) { toast("该服务器终端权限未开启，先在详情里开启"); return; }
  if (!server.online) { toast("服务器离线，无法连接终端"); return; }
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) { toast("面板连接未就绪，请稍候再试"); return; }
  const live = liveTermTabs();
  if (live.filter((t) => t.server_id === serverId).length >= MAX_TERM_PER_SERVER) {
    toast(`该服务器终端已达上限（${MAX_TERM_PER_SERVER} 个）`); return;
  }
  if (live.length >= MAX_TERM_TOTAL) {
    toast(`终端总数已达上限（${MAX_TERM_TOTAL} 个）`); return;
  }
  const tab = createTermTab(newSessionId(), serverId);
  openTermDock();
  activateTermTab(tab.session_id);
  requestAnimationFrame(() => requestAnimationFrame(() => {
    fitTermTab(tab, false, true);
    state.ws.send(JSON.stringify({
      type: "term_open", session_id: tab.session_id, server_id: serverId,
      cols: tab.instance?.cols || 80, rows: tab.instance?.rows || 24,
    }));
    tab.instance?.focus();
  }));
}

// Manual tab close: the only panel action that ends a shell.
function closeTermTab(sessionId) {
  const tab = termTabs.get(sessionId);
  if (!tab) return;
  if (!tab.closed && state.ws?.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({
      type: "term_close", session_id: sessionId, server_id: tab.server_id,
    }));
  }
  tab.instance?.dispose();
  tab.pane.remove();
  termTabs.delete(sessionId);
  if (activeTermId === sessionId) {
    const next = [...termTabs.keys()].pop();
    activeTermId = null;
    if (next) activateTermTab(next);
  }
  renderTermTabs();
}

function markTermClosed(sessionId, reason) {
  const tab = termTabs.get(sessionId);
  if (!tab || tab.closed) return;
  tab.closed = true;
  tab.awaitingReplay = false;
  tab.reconnecting = false;
  tab.inputQueue = "";
  const text = reason === "idle_timeout" ? "空闲超时，会话已结束"
    : reason === "closed" ? "会话已关闭" : "会话已结束";
  tab.instance?.writeln(`\r\n\x1b[90m[${text}]\x1b[0m`);
  renderTermTabs();
  const server = state.servers.get(state.detailId);
  if (server) updateTermHint(server);
}

// Reconcile tabs with the server's live session registry (snapshot /
// term_sessions push). Unknown live sessions become tabs and attach for
// replay; confirmed tabs the server no longer lists are marked closed.
function syncTermSessions(list, { reattachExisting = false } = {}) {
  if (!Array.isArray(list)) return;
  const liveIds = new Set(list.map((s) => s.session_id));
  for (const sess of list) {
    const isNew = !termTabs.has(sess.session_id);
    const tab = createTermTab(sess.session_id, sess.server_id, { confirmed: true });
    const server = state.servers.get(sess.server_id);
    if (server && server.online === false && !tab.closed) {
      tab.reconnecting = true; // registry survived; agent has not (yet)
    } else if (isNew || reattachExisting || tab.reconnecting) {
      // term_sessions is also broadcast after agent hello reconciliation,
      // so a reconnecting tab reattaches here even if server_online was
      // missed; attachTermTab de-dupes the double trigger.
      attachTermTab(tab);
    }
  }
  for (const tab of termTabs.values()) {
    if (tab.confirmed && !tab.closed && !liveIds.has(tab.session_id)) {
      markTermClosed(tab.session_id, "exit");
    }
  }
  if (!activeTermId && termTabs.size) activateTermTab([...termTabs.keys()][0]);
  renderTermTabs();
}

function updateTermHint(server) {
  const hint = $("term-hint");
  const btn = $("term-connect");
  const mine = liveTermTabs().filter((t) => t.server_id === server.id).length;
  if (!server.terminal_enabled) {
    hint.textContent = "终端权限未开启：打开上方开关后才能新建终端（默认关闭，逐台开启）。";
    btn.disabled = true;
  } else if (!server.online) {
    hint.textContent = "服务器离线，无法新建终端（已有会话在 Agent 重连后可接回）。";
    btn.disabled = true;
  } else {
    const atLimit = mine >= MAX_TERM_PER_SERVER || liveTermTabs().length >= MAX_TERM_TOTAL;
    hint.textContent = atLimit
      ? `终端权限已开启，已达上限（本机 ${mine}/${MAX_TERM_PER_SERVER} 个），关闭一个标签后再新建。`
      : `终端权限已开启。本机已有 ${mine}/${MAX_TERM_PER_SERVER} 个终端，点「新建终端」再开一个。`;
    btn.disabled = atLimit;
  }
  $("term-status").textContent = liveTermTabs().length
    ? `共 ${liveTermTabs().length} 个终端运行中` : "";
}

// ---------------------------------------------------------------------------
// Browser WebSocket with auto-reconnect
// ---------------------------------------------------------------------------

function setWsStatus(on) {
  $("ws-dot").className = `dot ${on ? "on" : "off"}`;
  $("ws-label").textContent = on ? "运行中" : "已断开";
  $("ws-sub").textContent = on ? "Worker + DO 长连接 · 边缘节点"
    : "连接断开，数据可能过期，自动重连中…";
}

function connectWs() {
  if (!state.loggedIn) return;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws/browser`);
  ws.binaryType = "arraybuffer";
  state.ws = ws;
  // Panel keepalive: exact-string ping is answered by the DO runtime
  // auto-response without waking it. Any inbound frame refreshes the
  // watchdog; 65s of silence means a half-open socket, so force a
  // reconnect (terminal tabs survive and reattach from the snapshot).
  let lastInbound = Date.now();
  const pingTimer = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - lastInbound > 65000) { try { ws.close(); } catch { /* ignore */ } return; }
    try { ws.send('{"type":"ping"}'); } catch { /* onclose will retry */ }
  }, 25000);
  ws.onopen = () => { state.wsRetryMs = 1000; lastInbound = Date.now(); setWsStatus(true); };
  ws.onclose = () => {
    clearInterval(pingTimer);
    setWsStatus(false);
    markTabsReconnecting(null, true);
    // Terminal tabs/shells survive panel reconnects; snapshot reattaches.
    if (state.loggedIn) {
      setTimeout(connectWs, state.wsRetryMs);
      state.wsRetryMs = Math.min(15000, state.wsRetryMs * 2);
    }
  };
  ws.onmessage = (event) => {
    lastInbound = Date.now();
    if (event.data instanceof ArrayBuffer) {
      const frame = decodeTermFrame(event.data);
      const tab = frame && termTabs.get(frame.session_id);
      if (tab?.instance) {
        if (frame.flags & 1) { // replay: replace scrollback with buffered output
          tab.instance.clear();
          tab.awaitingReplay = false;
        }
        tab.instance.write(frame.payload);
        if (tab.session_id !== activeTermId || $("term-dock").classList.contains("hidden")) {
          tab.unread = true;
          renderTermTabs();
        }
      }
      return;
    }
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    handleWsMessage(msg);
  };
}

async function refreshServers() {
  try {
    const data = await api("/api/servers");
    for (const s of data.servers) upsertServer(s);
    scheduleRender();
  } catch { /* ws snapshot will catch up */ }
}

function handleWsMessage(msg) {
  switch (msg.type) {
    case "snapshot":
      state.lastUpdate = Date.now();
      for (const s of msg.servers || []) upsertServer(s);
      if (Array.isArray(msg.alerts)) state.alerts = msg.alerts;
      if (Number.isFinite(msg.active_alert_count)) {
        state.activeAlertCount = msg.active_alert_count;
      }
      scheduleRender();
      renderAlerts();
      syncTermSessions(msg.term_sessions || [], { reattachExisting: true });
      break;
    case "alert_event":
      upsertAlertEvent(msg.event, msg.active_alert_count);
      break;
    case "alerts_changed":
      if (Number.isFinite(msg.active_alert_count)) {
        state.activeAlertCount = msg.active_alert_count;
      }
      loadAlerts();
      break;
    case "term_sessions":
      syncTermSessions(msg.term_sessions || []);
      break;
    case "metrics": {
      const server = state.servers.get(msg.server_id);
      if (!server) { refreshServers(); break; }
      server.latest = msg.data;
      server.online = true;
      state.lastUpdate = Date.now();
      server.last_seen = Date.now();
      server.spark.push([Date.now() / 1000, msg.data.cpu_pct || 0]);
      if (server.spark.length > 48) server.spark.shift();
      if (state.detailId === msg.server_id) {
        state.detailHistory.push({
          ts: msg.data.ts, cpu_pct: msg.data.cpu_pct,
          mem_used: msg.data.mem_used, mem_total: msg.data.mem_total,
          net_rx_bps: msg.data.net_rx_bps, net_tx_bps: msg.data.net_tx_bps,
        });
        if (state.detailHistory.length > 4000) state.detailHistory.shift();
      }
      scheduleRender();
      break;
    }
    case "server_online": {
      const server = state.servers.get(msg.server_id);
      if (!server) { refreshServers(); break; }
      server.online = true;
      if (msg.hello) server.hello = msg.hello;
      if (msg.net) server.net = msg.net;
      scheduleRender();
      // Agent reconnected: reattach its live tabs for replay + input
      // flush. Fires on socket connect and again on hello; the attach
      // de-dupe in attachTermTab collapses the pair.
      for (const tab of termTabs.values()) {
        if (tab.server_id === msg.server_id && !tab.closed &&
            (tab.reconnecting || tab.awaitingReplay)) attachTermTab(tab);
      }
      break;
    }
    case "server_offline": {
      const server = state.servers.get(msg.server_id);
      if (server) { server.online = false; scheduleRender(); }
      markTabsReconnecting(msg.server_id, true);
      break;
    }
    case "server_updated":
      if (msg.server) { upsertServer(msg.server); scheduleRender(); }
      break;
    case "server_deleted":
      for (const t of termTabs.values()) {
        if (t.server_id === msg.server_id) markTermClosed(t.session_id, "closed");
      }
      state.servers.delete(msg.server_id);
      if (state.detailId === msg.server_id) closeDetail();
      scheduleRender();
      break;
    case "term_opened": {
      const tab = termTabs.get(msg.session_id) ||
        createTermTab(msg.session_id, msg.server_id, { confirmed: true });
      tab.confirmed = true;
      if (tab.session_id === activeTermId) tab.instance?.focus();
      else attachTermTab(tab); // opened from another panel: subscribe + replay
      renderTermTabs();
      const server = state.servers.get(state.detailId);
      if (server) updateTermHint(server);
      break;
    }
    case "term_attached": {
      const tab = termTabs.get(msg.session_id);
      if (tab) {
        tab.confirmed = true;
        tab.awaitingReplay = false;
        if (tab.reconnecting) { tab.reconnecting = false; renderTermTabs(); }
        flushTabInput(tab); // keystrokes queued while disconnected
        if (tab.session_id === activeTermId) tab.instance?.focus();
      }
      break;
    }
    case "term_waiting": {
      // Agent is mid-reconnect; session registry row is intact. Keep the
      // tab, show reconnecting, retry attach on server_online.
      const tab = termTabs.get(msg.session_id);
      if (tab && !tab.closed) {
        tab.awaitingReplay = false;
        tab.lastAttachAt = 0;
        markTabsReconnecting(tab.server_id, true);
      }
      break;
    }
    case "term_closed":
      markTermClosed(msg.session_id, msg.reason);
      break;
    case "error": {
      toast(msg.message || "操作失败");
      const tab = msg.session_id && termTabs.get(msg.session_id);
      if (tab && !tab.confirmed) closeTermTab(msg.session_id); // open was rejected
      break;
    }
  }
}

// ---------------------------------------------------------------------------
// Add server / share card
// ---------------------------------------------------------------------------

function openAddModal() {
  installCmdCopied = false;
  $("add-step1").classList.remove("hidden");
  $("add-step2").classList.add("hidden");
  $("add-error").classList.add("hidden");
  $("add-name").value = "";
  $("add-group").value = "";
  $("add-modal").classList.remove("hidden");
  $("add-name").focus();
}

async function createServer() {
  const name = $("add-name").value.trim();
  if (!name) { $("add-error").textContent = "请输入服务器名称"; $("add-error").classList.remove("hidden"); return; }
  try {
    const group = $("add-group").value.trim();
    const data = await api("/api/servers", {
      method: "POST", body: JSON.stringify({ name, group }),
    });
    $("install-cmd").textContent = data.install_command;
    $("manual-cmd").textContent = data.manual_command;
    $("add-step1").classList.add("hidden");
    $("add-step2").classList.remove("hidden");
    upsertServer({
      id: data.id, name: data.name, group: data.group || "", terminal_enabled: false,
      created_at: data.created_at, last_seen: null, online: false, hello: null, net: null, latest: null,
    });
    scheduleRender();
  } catch (e) {
    $("add-error").textContent = e.message;
    $("add-error").classList.remove("hidden");
  }
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawShareCard() {
  const canvas = $("share-canvas");
  const ctx = canvas.getContext("2d");
  const W = canvas.width, H = canvas.height; // 1200 x 630
  const server = state.servers.get($("share-select").value);
  const hide = $("share-hide").checked;
  const FONT = "'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif";
  const INK = "#1c2333", MUTED = "#667085", FAINT = "#98a2b3", LINE = "rgba(15,23,42,.09)";
  const L = 84, R = W - 84; // content grid

  // Ellipsize text to maxWidth at the current font.
  const fit = (text, maxWidth) => {
    let t = String(text ?? "");
    if (ctx.measureText(t).width <= maxWidth) return t;
    while (t.length > 1 && ctx.measureText(`${t}…`).width > maxWidth) t = t.slice(0, -1);
    return `${t}…`;
  };
  const now = new Date();
  const timeText = now.toLocaleString("zh-CN", { hour12: false });

  // --- backdrop: clean light gray + faint dot grid (panel language) ---
  ctx.fillStyle = "#eef0f3"; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = "rgba(15,23,42,.06)";
  for (let x = 22; x < W; x += 28) for (let y = 22; y < H; y += 28) {
    ctx.beginPath(); ctx.arc(x, y, 1.5, 0, Math.PI * 2); ctx.fill();
  }
  // --- glass card ---
  ctx.save();
  ctx.shadowColor = "rgba(15,23,42,.10)"; ctx.shadowBlur = 28; ctx.shadowOffsetY = 10;
  roundRect(ctx, 36, 32, W - 72, H - 64, 32);
  ctx.fillStyle = "rgba(255,255,255,.80)"; ctx.fill();
  ctx.restore();
  roundRect(ctx, 36, 32, W - 72, H - 64, 32);
  ctx.strokeStyle = "rgba(255,255,255,.95)"; ctx.lineWidth = 2; ctx.stroke();
  roundRect(ctx, 37, 33, W - 74, H - 66, 31);
  ctx.strokeStyle = LINE; ctx.lineWidth = 1; ctx.stroke();

  // --- header: brand left, status pill + time right ---
  ctx.beginPath(); ctx.arc(L + 11, 84, 11, 0, Math.PI * 2);
  ctx.fillStyle = INK; ctx.fill();
  ctx.beginPath(); ctx.arc(L + 11, 84, 4.5, 0, Math.PI * 2);
  ctx.fillStyle = "#fff"; ctx.fill();
  ctx.font = `700 30px ${FONT}`; ctx.fillStyle = INK; ctx.textAlign = "left";
  ctx.fillText("NodePulse", L + 34, 95);
  const brandW = ctx.measureText("NodePulse").width;
  ctx.font = `400 20px ${FONT}`; ctx.fillStyle = FAINT;
  ctx.fillText("节点脉冲", L + 34 + brandW + 12, 95);

  const online = !!server?.online;
  const statusText = server ? (online ? "在线" : "离线") : "无数据";
  ctx.font = `600 20px ${FONT}`;
  const pillText = `${statusText} · ${timeText}`;
  const pillW = ctx.measureText(pillText).width + 52;
  roundRect(ctx, R - pillW, 62, pillW, 44, 22);
  ctx.fillStyle = online ? "rgba(22,163,74,.10)" : "rgba(100,116,139,.10)"; ctx.fill();
  ctx.beginPath(); ctx.arc(R - pillW + 24, 84, 7, 0, Math.PI * 2);
  ctx.fillStyle = online ? "#16a34a" : "#94a3b8"; ctx.fill();
  if (online) {
    ctx.beginPath(); ctx.arc(R - pillW + 24, 84, 12, 0, Math.PI * 2);
    ctx.strokeStyle = "rgba(22,163,74,.35)"; ctx.lineWidth = 3; ctx.stroke();
  }
  ctx.fillStyle = online ? "#15803d" : MUTED;
  ctx.fillText(pillText, R - pillW + 42, 92);

  ctx.fillStyle = LINE; ctx.fillRect(L, 126, R - L, 1);

  if (!server) {
    ctx.font = `400 28px ${FONT}`; ctx.fillStyle = MUTED;
    ctx.fillText("暂无服务器数据", L, 220);
    ctx.font = `400 20px ${FONT}`; ctx.fillStyle = FAINT;
    ctx.fillText(`NodePulse · 生成于 ${timeText}`, L, 586);
    return;
  }

  const m = server.latest || {};
  const score = healthScore(server);

  // --- title row: server name + health score box ---
  const boxW = 188, boxX = R - boxW, boxY = 148, boxH = 92;
  ctx.font = `700 52px ${FONT}`; ctx.fillStyle = INK;
  ctx.fillText(fit(server.name, boxX - L - 36), L, 196);

  const net = netLine(server);
  const sub = hide
    ? "主机名 / IP / 地区 / 运营商已隐藏"
    : [net ? `${net.flag ? `${net.flag} ` : ""}${net.text}` : "",
       server.hello?.hostname || ""].filter(Boolean).join("  ·  ") || server.id;
  ctx.font = `400 23px ${FONT}`; ctx.fillStyle = MUTED;
  ctx.fillText(fit(sub, boxX - L - 36), L, 234);

  roundRect(ctx, boxX, boxY, boxW, boxH, 20);
  ctx.fillStyle = "rgba(15,23,42,.04)"; ctx.fill();
  ctx.strokeStyle = LINE; ctx.lineWidth = 1; ctx.stroke();
  ctx.textAlign = "center";
  ctx.font = `800 54px ${FONT}`; ctx.fillStyle = healthColor(score);
  ctx.fillText(score ?? "–", boxX + boxW / 2, boxY + 58);
  ctx.font = `400 19px ${FONT}`; ctx.fillStyle = MUTED;
  ctx.fillText("健康分", boxX + boxW / 2, boxY + 84);
  ctx.textAlign = "left";

  // --- metric bars: label | bar | percent + usage (right aligned) ---
  const rows = [
    ["CPU", m.cpu_pct || 0,
      server.latest ? `${(m.cpu_pct || 0).toFixed(0)}%${server.hello?.cpu_cores ? ` · ${server.hello.cpu_cores} 核` : ""}` : "–",
      "#3b82f6"],
    ["内存", pct(m.mem_used, m.mem_total),
      server.latest ? `${pct(m.mem_used, m.mem_total).toFixed(0)}% · ${fmtBytes(m.mem_used)} / ${fmtBytes(m.mem_total)}` : "–",
      "#8b5cf6"],
    ["磁盘", pct(m.disk_used, m.disk_total),
      server.latest ? `${pct(m.disk_used, m.disk_total).toFixed(0)}% · ${fmtBytes(m.disk_used)} / ${fmtBytes(m.disk_total)}` : "–",
      "#0d9488"],
  ];
  const barX = L + 92, barW = 520;
  rows.forEach(([label, value, text, color], i) => {
    const cy = 278 + i * 44;
    ctx.font = `500 23px ${FONT}`; ctx.fillStyle = MUTED;
    ctx.fillText(label, L, cy + 8);
    roundRect(ctx, barX, cy - 8, barW, 16, 8);
    ctx.fillStyle = "rgba(120,140,200,.18)"; ctx.fill();
    if (server.latest && value > 0) {
      roundRect(ctx, barX, cy - 8, Math.max(16, barW * Math.min(100, value) / 100), 16, 8);
      ctx.fillStyle = value > 85 ? "#dc2626" : color; ctx.fill();
    }
    ctx.font = `600 23px ${FONT}`; ctx.fillStyle = INK; ctx.textAlign = "right";
    ctx.fillText(text, R, cy + 8);
    ctx.textAlign = "left";
  });

  // --- sparkline: own titled section, never overlaps text ---
  const pts = (server.spark || []).filter((p) => Array.isArray(p) && Number.isFinite(p[1]));
  const spark = pts.map((p) => p[1]);
  const spanMin = pts.length >= 2 ? Math.max(1, Math.round((pts[pts.length - 1][0] - pts[0][0]) / 60)) : 0;
  ctx.font = `600 21px ${FONT}`; ctx.fillStyle = INK;
  ctx.fillText(spanMin ? `CPU 趋势 · 最近 ${spanMin} 分钟` : "CPU 趋势", L, 408);
  if (spark.length >= 2) {
    const avg = spark.reduce((a, b) => a + b, 0) / spark.length;
    ctx.font = `400 20px ${FONT}`; ctx.fillStyle = MUTED; ctx.textAlign = "right";
    ctx.fillText(`当前 ${(m.cpu_pct || 0).toFixed(0)}% · 平均 ${avg.toFixed(0)}% · 峰值 ${Math.max(...spark).toFixed(0)}%`, R, 408);
    ctx.textAlign = "left";
  }
  const chartX = L, chartY = 422, chartW = R - L, chartH = 68;
  roundRect(ctx, chartX, chartY, chartW, chartH, 16);
  ctx.fillStyle = "rgba(59,130,246,.05)"; ctx.fill();
  ctx.strokeStyle = LINE; ctx.lineWidth = 1; ctx.stroke();
  if (spark.length >= 2) {
    const padX = 18, padY = 12;
    const lo = Math.max(0, Math.min(...spark) - 6);
    const hi = Math.min(100, Math.max(lo + 24, Math.max(...spark) + 6));
    const px = (i) => chartX + padX + (i / (spark.length - 1)) * (chartW - padX * 2);
    const py = (v) => chartY + chartH - padY -
      ((Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * (chartH - padY * 2);
    // faint mid gridline
    ctx.strokeStyle = "rgba(15,23,42,.06)"; ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(chartX + padX, chartY + chartH / 2);
    ctx.lineTo(chartX + chartW - padX, chartY + chartH / 2);
    ctx.stroke();
    // area fill
    ctx.beginPath();
    spark.forEach((v, i) => (i === 0 ? ctx.moveTo(px(i), py(v)) : ctx.lineTo(px(i), py(v))));
    ctx.lineTo(px(spark.length - 1), chartY + chartH - 4);
    ctx.lineTo(px(0), chartY + chartH - 4);
    ctx.closePath();
    ctx.fillStyle = "rgba(59,130,246,.14)"; ctx.fill();
    // line + end dot
    ctx.beginPath();
    spark.forEach((v, i) => (i === 0 ? ctx.moveTo(px(i), py(v)) : ctx.lineTo(px(i), py(v))));
    ctx.strokeStyle = "#3b82f6"; ctx.lineWidth = 3; ctx.lineJoin = "round"; ctx.lineCap = "round";
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(px(spark.length - 1), py(spark[spark.length - 1]), 5, 0, Math.PI * 2);
    ctx.fillStyle = "#3b82f6"; ctx.fill();
    ctx.strokeStyle = "#fff"; ctx.lineWidth = 2; ctx.stroke();
  } else {
    ctx.font = `400 20px ${FONT}`; ctx.fillStyle = FAINT; ctx.textAlign = "center";
    ctx.fillText(server.online ? "曲线数据采集中…" : "离线 · 暂无曲线数据", W / 2, chartY + chartH / 2 + 7);
    ctx.textAlign = "left";
  }

  // --- bottom stats: five evenly spaced blocks with dividers ---
  const stats = [
    ["↓ 下载", server.latest ? fmtRate(m.net_rx_bps) : "–"],
    ["↑ 上传", server.latest ? fmtRate(m.net_tx_bps) : "–"],
    ["负载", server.latest ? Number(m.load1 || 0).toFixed(2) : "–"],
    ["运行", server.latest ? fmtUptime(m.uptime_sec) : "–"],
    ["延迟", fmtLatency(m)],
  ];
  const colW = (R - L) / stats.length;
  stats.forEach(([label, value], i) => {
    const x = L + i * colW;
    if (i > 0) { ctx.fillStyle = LINE; ctx.fillRect(x - 1, 506, 1, 34); }
    ctx.font = `400 19px ${FONT}`; ctx.fillStyle = FAINT;
    ctx.fillText(label, x + (i ? 24 : 0), 520);
    ctx.font = `700 26px ${FONT}`; ctx.fillStyle = INK;
    ctx.fillText(value, x + (i ? 24 : 0), 550);
  });

  // --- footer ---
  ctx.fillStyle = LINE; ctx.fillRect(L, 562, R - L, 1);
  ctx.font = `400 18px ${FONT}`; ctx.fillStyle = FAINT;
  ctx.fillText(`NodePulse · 生成于 ${timeText}`, L, 586);
  ctx.textAlign = "right";
  ctx.fillText("服务器探针 · 实时健康监控", R, 586);
  ctx.textAlign = "left";
}


function openShareModal(preselectId) {
  const select = $("share-select");
  select.innerHTML = [...state.servers.values()]
    .map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join("");
  if (preselectId) select.value = preselectId;
  $("share-hide").checked = localStorage.getItem("np-share-hide") !== "0";
  $("share-modal").classList.remove("hidden");
  drawShareCard();
}

// ---------------------------------------------------------------------------
// Login / boot / events
// ---------------------------------------------------------------------------

function showLogin() {
  state.loggedIn = false;
  $("login-view").classList.remove("hidden");
  $("app-view").classList.add("hidden");
}
function showApp() {
  state.loggedIn = true;
  $("login-view").classList.add("hidden");
  $("app-view").classList.remove("hidden");
  refreshServers();
  loadAlerts();
  connectWs();
}

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = e.target.querySelector("button[type=submit]");
  btn.disabled = true; btn.textContent = "登录中…";
  $("login-error").classList.add("hidden");
  try {
    await api("/api/login", {
      method: "POST",
      body: JSON.stringify({
        password: $("login-password").value,
        totp: $("login-totp").value.trim() || undefined,
      }),
    });
    $("login-password").value = "";
    $("login-totp").value = "";
    showApp();
  } catch (err) {
    if (err.message === "totp_required") {
      $("login-totp-wrap").classList.remove("hidden");
      $("login-error").textContent = "已开启两步验证，请输入 Authenticator 6 位验证码";
      $("login-totp").focus();
    } else {
      $("login-error").textContent = err.message === "invalid password" ? "口令不正确"
        : err.message === "invalid totp code" ? "验证码不正确或已使用，请等新码再试" : err.message;
    }
    $("login-error").classList.remove("hidden");
  } finally {
    btn.disabled = false; btn.textContent = "登录";
  }
});
$("logout-btn").addEventListener("click", async () => {
  await api("/api/logout", { method: "POST", body: "{}" }).catch(() => {});
  state.ws?.close();
  for (const sid of [...termTabs.keys()]) {
    const tab = termTabs.get(sid);
    tab.instance?.dispose(); tab.pane.remove(); termTabs.delete(sid);
  }
  activeTermId = null;
  closeTermDock(); renderTermTabs();
  closeDetail();
  showLogin();
});
$("search").addEventListener("input", scheduleRender);
$("filter-pills").addEventListener("click", (e) => {
  const pill = e.target.closest("[data-filter]");
  if (!pill) return;
  state.filter = pill.dataset.filter;
  render();
});
$("sort").addEventListener("change", (e) => { state.sort = e.target.value; render(); });
$("pause-btn").addEventListener("click", () => {
  state.paused = !state.paused;
  document.body.classList.toggle("paused", state.paused);
  $("pause-btn").setAttribute("aria-pressed", String(state.paused));
  $("pause-btn").textContent = state.paused ? "▶ 继续刷新" : "❚❚ 暂停刷新";
  if (!state.paused) render();
  toast(state.paused ? "已暂停面板刷新（终端不受影响）" : "已恢复刷新");
});
function setNavActive(name) {
  document.querySelectorAll("[data-nav]").forEach((el) =>
    el.classList.toggle("active", el.dataset.nav === name));
}
document.querySelectorAll("[data-nav]").forEach((el) =>
  el.addEventListener("click", () => {
    const nav = el.dataset.nav;
    if (nav === "overview" || nav === "servers") {
      state.filter = "all"; setNavActive(nav); showView("servers"); render();
      (nav === "overview" ? document.body : $("nodes-panel"))
        .scrollIntoView({ behavior: "smooth", block: "start" });
    } else if (nav === "alerts") {
      setNavActive(nav); showView("alerts");
      document.body.scrollIntoView({ behavior: "smooth", block: "start" });
    } else if (nav === "terminal") {
      if ($("term-dock").classList.contains("hidden")) openTermDock(); else closeTermDock();
    } else if (nav === "share") {
      setNavActive(nav); openShareModal();
    } else if (nav === "settings") {
      setNavActive(nav);
      $("setting-share-hide").checked = localStorage.getItem("np-share-hide") !== "0";
      $("settings-modal").classList.remove("hidden");
      loadSettings();
    }
  }));
$("setting-share-hide").addEventListener("change", (e) =>
  localStorage.setItem("np-share-hide", e.target.checked ? "1" : "0"));
$("settings-logout").addEventListener("click", () => $("logout-btn").click());
$("grid").addEventListener("click", (e) => {
  const card = e.target.closest("[data-id]");
  if (card) openDetail(card.dataset.id);
});
$("drawer-close").addEventListener("click", closeDetail);
document.querySelectorAll("[data-detail-tab]").forEach((el) =>
  el.addEventListener("click", () => setDetailTab(el.dataset.detailTab)));
document.querySelectorAll("[data-detail-goto]").forEach((el) =>
  el.addEventListener("click", () => setDetailTab(el.dataset.detailGoto)));
$("d-alerts-refresh").addEventListener("click", loadAlerts);
$("d-term-sessions").addEventListener("click", (e) => {
  const openBtn = e.target.closest("[data-detail-term-open]");
  if (openBtn) { openTermDock(); activateTermTab(openBtn.dataset.detailTermOpen); return; }
  const closeBtn = e.target.closest("[data-detail-term-close]");
  if (closeBtn) closeTermTab(closeBtn.dataset.detailTermClose);
});
$("d-rename-save").addEventListener("click", async () => {
  const server = state.servers.get(state.detailId);
  const name = $("d-rename").value.trim();
  if (!server || !name) { toast("名称不能为空"); return; }
  try {
    const data = await api(`/api/servers/${encodeURIComponent(server.id)}`, {
      method: "PATCH", body: JSON.stringify({ name }),
    });
    upsertServer(data.server);
    render();
    toast("名称已保存");
  } catch (e) { toast(`保存名称失败：${e.message}`); }
});
$("d-share-btn-settings").addEventListener("click", () => openShareModal(state.detailId));
$("drawer-overlay").addEventListener("click", closeDetail);
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  for (const id of ["settings-modal", "share-modal", "add-modal"]) {
    if (!$(id).classList.contains("hidden")) { $(id).classList.add("hidden"); return; }
  }
  if (state.detailId) { closeDetail(); return; }
  if (!$("term-dock").classList.contains("hidden")) closeTermDock();
});
document.querySelectorAll(".modal").forEach((modal) =>
  modal.addEventListener("click", (e) => { if (e.target === modal) modal.classList.add("hidden"); }));
$("grid").addEventListener("keydown", (e) => {
  const card = e.target.closest("[data-id]");
  if (card && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openDetail(card.dataset.id); }
});
$("clear-search").addEventListener("click", () => {
  $("search").value = ""; state.filter = "all"; setNavActive("servers"); showView("servers"); render();
});

$("add-btn").addEventListener("click", openAddModal);
$("empty-add-btn").addEventListener("click", openAddModal);
$("add-create").addEventListener("click", createServer);
$("add-name").addEventListener("keydown", (e) => { if (e.key === "Enter") createServer(); });
$("d-share-btn").addEventListener("click", () => openShareModal(state.detailId));
$("share-select").addEventListener("change", drawShareCard);
$("share-hide").addEventListener("change", drawShareCard);
$("share-download").addEventListener("click", () => {
  drawShareCard();
  const a = document.createElement("a");
  a.download = `nodepulse-share-${Date.now()}.png`;
  a.href = $("share-canvas").toDataURL("image/png");
  a.click();
});
let installCmdCopied = false;
document.querySelectorAll("[data-close]").forEach((btn) =>
  btn.addEventListener("click", () => {
    if (btn.dataset.close === "add-modal" &&
        !$("add-step2").classList.contains("hidden") && !installCmdCopied &&
        !confirm("安装命令里的 token 只显示这一次，关闭后将无法再查看。确定关闭吗？")) return;
    $(btn.dataset.close).classList.add("hidden");
  }));
document.querySelectorAll("[data-copy]").forEach((btn) =>
  btn.addEventListener("click", async () => {
    const text = $(btn.dataset.copy).textContent;
    try { await navigator.clipboard.writeText(text); if (["install-cmd", "manual-cmd"].includes(btn.dataset.copy)) installCmdCopied = true; toast("已复制"); }
    catch { toast("复制失败，请手动选中复制"); }
  }));

document.querySelectorAll(".d-term-toggle").forEach((toggleEl) =>
  toggleEl.addEventListener("change", async (e) => {
  const server = state.servers.get(state.detailId);
  if (!server) return;
  const enable = e.target.checked;
  if (enable && !confirm(
    "开启终端意味着：任何能登录本面板的人，都能在这台服务器上执行任意命令（Agent 的运行权限）。\n确定开启吗？",
  )) {
    e.target.checked = false;
    return;
  }
  try {
    const data = await api(`/api/servers/${encodeURIComponent(server.id)}`, {
      method: "PATCH", body: JSON.stringify({ terminal_enabled: enable }),
    });
    upsertServer(data.server);
    scheduleRender();
    toast(enable ? "终端权限已开启" : "终端权限已关闭");
  } catch (err) {
    e.target.checked = !enable;
    toast(`操作失败：${err.message}`);
  }
  }));
$("term-connect").addEventListener("click", () => newTerminal(state.detailId));
$("term-new").addEventListener("click", () => {
  const fallback = [...state.servers.values()].find((s) => s.terminal_enabled && s.online);
  newTerminal(state.detailId || fallback?.id);
});
$("term-dock-close").addEventListener("click", closeTermDock);
window.addEventListener("resize", () => {
  const tab = termTabs.get(activeTermId);
  if (tab) scheduleFitTermTab(tab, true);
});
$("term-tabs").addEventListener("click", (e) => {
  const closeBtn = e.target.closest("[data-term-close]");
  if (closeBtn) { closeTermTab(closeBtn.dataset.termClose); return; }
  const tabEl = e.target.closest("[data-term-tab]");
  if (tabEl) { openTermDock(); activateTermTab(tabEl.dataset.termTab); }
});
$("d-delete-btn").addEventListener("click", async () => {
  const server = state.servers.get(state.detailId);
  if (!server || !confirm(`确定删除服务器「${server.name}」？其历史指标也会一并删除，Agent 将无法再连接。`)) return;
  try {
    await api(`/api/servers/${encodeURIComponent(server.id)}`, { method: "DELETE" });
    state.servers.delete(server.id);
    closeDetail();
    scheduleRender();
    toast("已删除");
  } catch (err) { toast(`删除失败：${err.message}`); }
});


$("alert-filter-pills").addEventListener("click", (e) => {
  const pill = e.target.closest("[data-alert-filter]");
  if (!pill) return;
  state.alertFilter = pill.dataset.alertFilter;
  renderAlerts();
});
$("alerts-refresh").addEventListener("click", loadAlerts);
$("alerts-list").addEventListener("click", (e) => {
  const card = e.target.closest("[data-alert-server]");
  if (!card || !state.servers.has(card.dataset.alertServer)) return;
  setNavActive("servers");
  showView("servers");
  openDetail(card.dataset.alertServer, "alerts");
});
$("alerts-list").addEventListener("keydown", (e) => {
  const card = e.target.closest("[data-alert-server]");
  if (card && (e.key === "Enter" || e.key === " ")) {
    e.preventDefault();
    card.click();
  }
});
setInterval(() => {
  if (state.view !== "alerts") return;
  for (const el of document.querySelectorAll("[data-alert-duration]")) {
    const event = state.alerts.find((a) => String(a.id) === el.dataset.alertDuration);
    if (event?.status === "active") {
      el.textContent = fmtDurationMs(Date.now() - event.started_at);
    }
  }
}, 30_000);

// Background scroll lock while terminal dock / drawer / any modal is open.
// MutationObserver covers every existing open/close path (buttons, Esc,
// overlay clicks) without each caller having to remember to unlock.
function updateScrollLock() {
  const locked = !$("term-dock").classList.contains("hidden") ||
    !$("drawer").classList.contains("hidden") ||
    [...document.querySelectorAll(".modal")].some((m) => !m.classList.contains("hidden"));
  document.body.classList.toggle("scroll-locked", locked);
}
const scrollLockObserver = new MutationObserver(updateScrollLock);
for (const el of [$("term-dock"), $("drawer"), ...document.querySelectorAll(".modal")]) {
  scrollLockObserver.observe(el, { attributes: true, attributeFilter: ["class"] });
}
updateScrollLock();
for (const el of [$("term-dock"), $("drawer"), ...document.querySelectorAll(".modal")]) {
  el.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });
  el.addEventListener("touchmove", (e) => e.stopPropagation(), { passive: true });
}

// ---------------------------------------------------------------------------
// Settings: alert notifications + TOTP
// ---------------------------------------------------------------------------

async function loadSettings() {
  try {
    const a = await api("/api/settings/alerts");
    $("alert-tg-enabled").checked = a.tg_enabled;
    $("alert-tg-chat").value = a.tg_chat_id || "";
    $("alert-tg-token").value = "";
    $("alert-tg-token-state").textContent = a.tg_bot_token_set
      ? `（已配置 ${a.tg_bot_token_masked}，留空不改）` : "（未配置）";
    $("alert-webhook-enabled").checked = a.webhook_enabled;
    $("alert-webhook-url").value = "";
    $("alert-webhook-state").textContent = a.webhook_url_set
      ? `（已配置 ${a.webhook_host}，留空不改）` : "（未配置）";
    $("alert-threshold").value = a.threshold;
    $("alert-cooldown").value = a.cooldown_min;
  } catch (e) { toast(`告警设置加载失败：${e.message}`); }
  try {
    const t = await api("/api/settings/totp");
    $("totp-status").textContent = t.enabled
      ? "状态：已开启。登录时需要口令 + Authenticator 验证码。"
      : "状态：未开启。开启后登录需要口令 + Authenticator 验证码。";
    $("totp-off-area").classList.toggle("hidden", t.enabled);
    $("totp-disable-area").classList.toggle("hidden", !t.enabled);
    if (t.enabled) $("totp-setup-area").classList.add("hidden");
  } catch (e) { toast(`两步验证状态加载失败：${e.message}`); }
}

$("alert-save").addEventListener("click", async () => {
  try {
    await api("/api/settings/alerts", {
      method: "PUT",
      body: JSON.stringify({
        tg_enabled: $("alert-tg-enabled").checked,
        tg_bot_token: $("alert-tg-token").value.trim() || undefined,
        tg_chat_id: $("alert-tg-chat").value.trim(),
        webhook_enabled: $("alert-webhook-enabled").checked,
        webhook_url: $("alert-webhook-url").value.trim() || undefined,
        threshold: Number($("alert-threshold").value) || 85,
        cooldown_min: Number($("alert-cooldown").value) || 30,
      }),
    });
    $("alert-result").textContent = "已保存";
    toast("告警设置已保存");
    loadSettings();
  } catch (e) { toast(`保存失败：${e.message}`); }
});
$("alert-test").addEventListener("click", async () => {
  if (!$("alert-tg-enabled").checked && !$("alert-webhook-enabled").checked) {
    $("alert-result").textContent = "请先勾选并保存至少一个通知渠道，再发送测试";
    return;
  }
  $("alert-result").textContent = "发送中…（使用已保存的配置，未保存的修改不生效）";
  try {
    const data = await api("/api/settings/alerts/test", { method: "POST", body: "{}" });
    $("alert-result").textContent = "结果：" +
      Object.entries(data.results).map(([k, v]) => `${k}=${v}`).join("，");
  } catch (e) { $("alert-result").textContent = `失败：${e.message === "no alert channel enabled" ? "尚未启用任何通知渠道（请先保存）" : e.message}`; }
});
$("totp-start-setup").addEventListener("click", async () => {
  try {
    const data = await api("/api/settings/totp/setup", { method: "POST", body: "{}" });
    $("totp-secret").textContent = data.secret;
    const qr = qrcode(0, "M");
    qr.addData(data.otpauth_url);
    qr.make();
    $("totp-qr").innerHTML = qr.createSvgTag({ cellSize: 4, margin: 8, scalable: true });
    $("totp-setup-area").classList.remove("hidden");
    $("totp-off-area").classList.add("hidden");
    $("totp-enable-code").focus();
  } catch (e) { toast(`生成密钥失败：${e.message}`); }
});
$("totp-cancel-setup").addEventListener("click", () => {
  $("totp-setup-area").classList.add("hidden");
  $("totp-off-area").classList.remove("hidden");
  $("totp-secret").textContent = "";
  $("totp-enable-code").value = "";
});
$("totp-enable").addEventListener("click", async () => {
  try {
    await api("/api/settings/totp/enable", {
      method: "POST", body: JSON.stringify({ code: $("totp-enable-code").value.trim() }),
    });
    $("totp-setup-area").classList.add("hidden");
    toast("两步验证已开启，下次登录需要验证码");
    loadSettings();
  } catch (e) { toast(`开启失败：${e.message === "invalid totp code" ? "验证码不正确" : e.message}`); }
});
$("totp-disable").addEventListener("click", async () => {
  try {
    await api("/api/settings/totp/disable", {
      method: "POST",
      body: JSON.stringify({
        password: $("totp-disable-password").value,
        code: $("totp-disable-code").value.trim(),
      }),
    });
    $("totp-disable-password").value = "";
    $("totp-disable-code").value = "";
    toast("两步验证已关闭");
    loadSettings();
  } catch (e) { toast(`关闭失败：${e.message}`); }
});
$("d-group-save").addEventListener("click", async () => {
  const server = state.servers.get(state.detailId);
  if (!server) return;
  try {
    const data = await api(`/api/servers/${encodeURIComponent(server.id)}`, {
      method: "PATCH", body: JSON.stringify({ group: $("d-group").value.trim() }),
    });
    upsertServer(data.server);
    render();
    toast(data.server.group ? `已移到分组「${data.server.group}」` : "已移到未分组");
  } catch (e) { toast(`保存分组失败：${e.message}`); }
});

(async function boot() {
  try {
    const me = await fetch("/api/me").then((r) => r.json());
    if (me.logged_in) showApp(); else showLogin();
  } catch { showLogin(); }
})();
