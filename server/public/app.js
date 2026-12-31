"use strict";
/* FeatherProbe panel — vanilla JS, no build step.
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

function fmtBytes(n, units = ["B", "KB", "MB", "GB", "TB", "PB"]) {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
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

// Compact drawer-tile visualizations. These are pure inline SVG so frequent
// metric re-renders do not create/destroy uPlot instances.
function detailValues(pick, limit = 60) {
  return state.detailHistory.slice(-limit).map((p) => {
    const v = typeof pick === "function" ? pick(p) : Number(p[pick]);
    return Number.isFinite(v) ? v : null;
  });
}

function miniChart(layers, options = {}) {
  const W = 100, H = 34, P = 3;
  const series = layers.map((layer) => ({ values: [], ...layer }));
  const valid = series.flatMap((layer) => layer.values).filter(Number.isFinite);
  if (valid.length < 2) return `<div class="d-viz-empty" aria-hidden="true"></div>`;

  const dataMin = Math.min(...valid);
  const dataMax = Math.max(...valid);
  let lo = Number.isFinite(options.min) ? options.min : 0;
  let hi = options.max;
  if (!Number.isFinite(hi)) {
    if (options.autoRange) {
      const span = Math.max(dataMax - dataMin, options.minSpan ?? 1);
      const pad = Math.max(options.minPad ?? span * 0.25, span * 0.25);
      lo = Math.max(0, dataMin - pad);
      hi = dataMax + pad;
      if (options.minWindow && hi - lo < options.minWindow) {
        const mid = (lo + hi) / 2;
        lo = Math.max(0, mid - options.minWindow / 2);
        hi = lo + options.minWindow;
      }
    } else {
      hi = Math.max(dataMax, 1);
      if (options.pad !== false) hi *= 1.12;
    }
  }
  const x = (i, n) => P + (i * (W - P * 2)) / Math.max(1, n - 1);
  const y = (v) => H - P - Math.max(0, Math.min(1, (v - lo) / (hi - lo))) * (H - P * 2);

  const paths = series.map((layer) => {
    const points = layer.values
      .map((v, i) => Number.isFinite(v) ? [x(i, layer.values.length), y(v)] : null)
      .filter(Boolean);
    if (points.length < 2) return "";
    const line = points.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join("");
    const area = layer.fill
      ? `${line} L${points.at(-1)[0].toFixed(1)},${H - P} L${points[0][0].toFixed(1)},${H - P} Z`
      : "";
    const cls = layer.cls ? ` ${layer.cls}` : "";
    return `${area ? `<path class="d-spark-area${cls}" d="${area}"/>` : ""}` +
      `<path class="d-spark-line${cls}" d="${line}"/>`;
  }).join("");

  return `<svg class="d-spark${options.cls ? ` ${options.cls}` : ""}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">${paths}</svg>`;
}

function metricMeter(used, total, warnAt = 80, badAt = 90) {
  if (!(Number(total) > 0)) {
    return `<div class="d-meter is-off" aria-hidden="true"><i></i></div>`;
  }
  const value = pct(used, total);
  const tone = value >= badAt ? "bad" : value >= warnAt ? "warn" : "";
  return `<div class="d-meter${tone ? ` is-${tone}` : ""}" role="img" aria-label="${value.toFixed(1)}%">` +
    `<i style="width:${value.toFixed(1)}%"></i></div>`;
}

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

// The public wall and the authenticated panel use the same six dimensions.
function healthScore(server) {
  return healthUI.score(server);
}
function isAlert(server) {
  // Alert = offline, or CPU / memory / disk above 85% (real thresholds).
  const m = server.latest;
  if (!server.online) return true;
  if (!m) return false;
  return (m.cpu_pct || 0) > 85 || pct(m.mem_used, m.mem_total) > 85 || pct(m.disk_used, m.disk_total) > 85;
}
const healthState = s => s == null ? "neutral" : s >= 80 ? "success" : s >= 55 ? "warning" : "danger";
const healthTone = s => `var(--pill-${healthState(s)}-fg)`;
const nodeDot = server => !server.online ? "off" : isAlert(server) ? "warn" : "on";

// ---------------------------------------------------------------------------
// State + API
// ---------------------------------------------------------------------------

const state = {
  servers: new Map(), // id -> server (with .spark = recent cpu values)
  reportSeconds: null, // null leaves each Agent's local interval in effect
  detailId: null,
  detailTab: "overview",
  detailHistory: [],
  ws: null,
  wsRetryMs: 1000,
  loggedIn: false,
  filter: "all",
  view: "overview",
  alerts: [],
  alertFilter: "active",
  activeAlertCount: null,
  sort: "default",
  paused: false,
  lastUpdate: null,
};

// Late replies from a revoked login must neither repopulate the UI nor
// invalidate a later login in the same tab.
let loginGeneration = 0;
async function api(path, options = {}) {
  const generation = loginGeneration;
  const res = await fetch(path, {
    headers: { "content-type": "application/json" },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (generation !== loginGeneration || options.signal?.aborted) throw new DOMException("Session ended","AbortError");
  if (res.status === 401 && data.error === "unauthorized") { showLogin(undefined,true); throw new Error("unauthorized"); }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function upsertServer(server) {
  const prev = state.servers.get(server.id);
  state.servers.set(server.id, { ...prev, ...server, spark: prev?.spark || [] });
}

function forgetServer(id) {
  for (const tab of termTabs.values()) {
    if (tab.server_id === id) markTermClosed(tab.session_id, "closed");
  }
  state.servers.delete(id);
  if (state.detailId === id) closeDetail();
}

function toast(message) {
  if (!state.loggedIn) return;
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
  if (state.paused) {
    // Pausing charts must not freeze plugin permissions.
    syncPluginViews();
    projectUI.render();
    if (state.detailId) renderReportStatus(state.servers.get(state.detailId));
    return;
  }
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

/* v2 card building blocks: score ring + metric tiles (shared with wall views). */
function scoreRingHtml(score, server) {
  const p = score == null ? 0 : score;
  return `<button type="button" data-health-id="${esc(server.id)}" aria-haspopup="dialog" class="score-ring${score == null ? " muted" : ""}" style="--p:${p};--c:${healthTone(score)}" title="健康分 ${score ?? "–"} · 查看明细" aria-label="查看${esc(server.name)}的健康分明细"><b>${score ?? "–"}</b></button>`;
}
function metricTile(label, valuePct, valueText, cls = "") {
  const w = Number.isFinite(valuePct) ? Math.max(0, Math.min(100, valuePct)) : 0;
  const hot = w > 85 ? " hot" : "";
  const text = String(valueText);
  const body = text.endsWith("%")
    ? `${esc(text.slice(0, -1))}<i>%</i>`
    : esc(text);
  return `<div class="mtile"><span>${label}</span><b>${body}</b>
    <div class="mtrack"><i class="${cls}${hot}" style="width:${w.toFixed(1)}%"></i></div></div>`;
}

// Daily comparisons distinguish decimal GB from binary GiB. Keep the
// existing billing amounts (base 1024) but label them unambiguously.
const trafficUnits = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
const fmtTraffic = bytes => fmtBytes(bytes, trafficUnits);

// Display the same billing clock as the Hub, regardless of browser zone.
function trafficStart(traffic) {
  const since = new Date(traffic.observed_since + (traffic.offset_minutes ?? 480) * 60_000);
  return Number.isFinite(since.getTime())
    ? since.toISOString().slice(0,16).replace("T"," ") : traffic.start_date;
}

function trafficCard(traffic) {
  const caption = !traffic ? "等待统计" : traffic.partial
    ? `${trafficStart(traffic).slice(5,10)} 起 · 部分数据`
    : `${traffic.next_date.slice(5)} 重置`;
  return `<span>本期流量 <b>${traffic ? fmtTraffic(traffic.total_bytes) : "—"}</b></span>
    <span>${esc(caption)}</span>`;
}

function trafficDetail(traffic) {
  const shell = '<section class="d-metric d-traffic" aria-label="本期流量">';
  if (!traffic) return shell + '<div><b>本期流量</b> · 等待网卡流量数据</div></section>';
  const {rx_bytes,tx_bytes,total_bytes,purchase_day} = traffic;
  const zone = (traffic.offset_minutes ?? 480) === 480 ? "北京时间" : dailyTraffic.zoneLabel(traffic.offset_minutes);
  const scope = traffic.interface ? "网卡 " + traffic.interface : "全部非回环网卡";
  const rule = purchase_day == null ? "按自然月，每月 1 日重置" :
    `按购买日，每月 ${purchase_day} 日重置` + (purchase_day > 28 ? "，短月取月末" : "");
  const share = pct(rx_bytes,total_bytes);
  return shell + `
    <div class="traffic-totals">
      <div>本期流量<b>${fmtTraffic(total_bytes)}</b></div>
      <div class="traffic-down">↓ 下行<b>${fmtTraffic(rx_bytes)}</b></div>
      <div class="traffic-up">↑ 上行<b>${fmtTraffic(tx_bytes)}</b></div>
    </div>
    ${total_bytes > 0 ? `<div class="traffic-split" aria-hidden="true"><i style="width:${share.toFixed(2)}%"></i></div>` : ""}
    <div class="traffic-dates">
      ${traffic.partial ? '<span data-pill="warning">部分数据</span>' : ""}
      <span>统计起点 ${esc(trafficStart(traffic))}</span>
      <span>下次重置 ${esc(traffic.next_date)} 00:00</span>
    </div>
    <div>${esc(rule)}（${esc(zone)}）。按${esc(scope)}收发统计，可能与服务商账单有差异。</div>
  </section>`;
}

// Retain the live chart and interactive controls when another reading arrives.
const lastMarkup = new WeakMap();
function setReadout(el, html) {
  if (lastMarkup.get(el) === html && el.hasChildNodes()) return;
  el.innerHTML = html;
  lastMarkup.set(el, html);
}
function renderNodeCard(server, card) {
  if (!card) {
    card = document.createElement("article");
    card.className = "glass card v2";
    card.dataset.id = server.id;
    card.tabIndex = 0;
    card.innerHTML = `
      <div class="card-head"></div>
      <div class="card-meta"></div>
      <div class="metric-tiles"></div>
      <div class="spark-well">
        <div class="spark-cap"><span>CPU 趋势</span></div>
        <div class="spark" data-spark="${esc(server.id)}" aria-hidden="true"><span class="spark-empty">暂无曲线</span></div>
      </div>
      <div class="card-foot"></div>
      <div class="card-traffic"></div>
      <div class="np-card-tools">
        <span class="card-down"></span><span class="card-up"></span>
        <div class="card-plugins"></div>
      </div>`;
  }
  card.classList.toggle("offline", !server.online);
  card.classList.toggle("selected", state.detailId === server.id);
  const fill = (selector, html) => setReadout(card.querySelector(selector),html);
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
  const loc = net ? `${net.flag ? net.flag + " " : ""}${net.text}` : (spec || server.id);
  fill(".card-head", `
      <div class="card-idblock">
        <span class="card-name">${esc(server.name)}</span>
        <span class="card-loc" title="${esc(net ? net.text : (spec || server.id))}">${esc(loc)}</span>
      </div>
      ${scoreRingHtml(score,server)}`);
  fill(".card-meta", `
      <span class="status ${status[0]}">${status[1]}</span>
      ${renewalUI.card(server)}
      <span class="card-spec" title="${esc(spec)}">${esc(spec || hello.arch || "等待 Agent 信息")}</span>
    `);
  fill(".metric-tiles", `
      ${metricTile("CPU", m.cpu_pct || 0, Number.isFinite(m.cpu_pct) ? `${m.cpu_pct.toFixed(0)}%` : "–", "cpu")}
      ${metricTile("内存", memPct, server.latest ? `${memPct.toFixed(0)}%` : "–", "mem")}
      ${metricTile("磁盘", diskPct, server.latest ? `${diskPct.toFixed(0)}%` : "–", "disk")}
    `);
  fill(".card-foot", `
      <div><span>负载</span><b>${m.load1 != null ? Number(m.load1).toFixed(2) : "–"}</b></div>
      <div><span>运行</span><b>${fmtUptime(m.uptime_sec)}</b></div>
      <div><span>延迟</span><b>${fmtLatency(m)}</b></div>
    `);
  fill(".card-traffic",trafficCard(server.traffic));
  fill(".card-down","↓ " + (server.online ? fmtRate(m.net_rx_bps) : "–"));
  fill(".card-up","↑ " + (server.online ? fmtRate(m.net_tx_bps) : "–"));
  fill(".card-plugins",pluginAvatars(server,true));
  return card;
}

// ---------------------------------------------------------------------------
// Charts (uPlot, vendored locally): card sparklines + detail trend.
// Instances are reused across re-renders (root node is re-attached into the
// fresh card placeholder and fed with setData) so realtime metrics never
// rebuild a chart; destroyed only when the server disappears.
// ---------------------------------------------------------------------------

const sparkCharts = new Map(); // server_id -> uPlot instance
const lastSparkPoint = new WeakMap();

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
  for (const mount of document.querySelectorAll("[data-spark]")) {
    const id = mount.dataset.spark;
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
      if (lastSparkPoint.get(chart) !== server.spark.at(-1)) chart.setData(data);
    }
    lastSparkPoint.set(chart, server.spark.at(-1));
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

function wallSparkSvg(server) {
  const pts = (server.spark || []).filter((p) => Array.isArray(p) && Number.isFinite(Number(p[1])));
  if (!server.online || pts.length < 2) return "";
  const w = 320, h = 68, pad = 6;
  const values = pts.map((p) => Number(p[1]));
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  if (hi - lo < 8) {
    const mid = (hi + lo) / 2;
    lo = Math.max(0, mid - 4);
    hi = Math.min(100, mid + 4);
  } else {
    const span = hi - lo;
    lo = Math.max(0, lo - span * 0.12);
    hi = Math.min(100, hi + span * 0.12);
  }
  const x = (i) => pad + i * (w - pad * 2) / (pts.length - 1);
  const y = (v) => h - pad - (Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo) * (h - pad * 2);
  const line = values.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const area = `${line} L${x(values.length - 1).toFixed(1)},${h - pad} L${x(0).toFixed(1)},${h - pad} Z`;
  return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
    <path d="${area}" fill="rgba(47,95,224,.10)"></path>
    <path d="${line}" fill="none" stroke="#2f5fe0" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></path>
  </svg>`;
}

const wallHistoryRequested = new Set();
function ensureWallSpark(server) {
  if (!server?.online || wallHistoryRequested.has(server.id)) return;
  if ((server.spark || []).filter((p) => Array.isArray(p)).length >= 2) return;
  wallHistoryRequested.add(server.id);
  api(`/api/servers/${encodeURIComponent(server.id)}/history?hours=1`)
    .then((data) => {
      const current = state.servers.get(server.id);
      if (!current) return;
      if ((current.spark || []).filter((p) => Array.isArray(p)).length < 2) {
        current.spark = (data.points || [])
          .slice(-48)
          .map((p) => [Number(p.ts) / 1000, Number(p.cpu_pct) || 0]);
      }
      if (state.view === "wall") renderWall();
      else scheduleRender();
    })
    .catch(() => {});
}

function wallMeter(label, pct, valueText, cls = "") {
  const width = Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
  const hot = width > 85 ? " hot" : "";
  return `<div class="wall-meter">
    <span>${label}</span>
    <div class="wall-track"><i class="${cls}${hot}" style="width:${width.toFixed(1)}%"></i></div>
    <b>${esc(valueText)}</b>
  </div>`;
}

function wallCardHtml(server) {
  const m = server.latest || {};
  const hello = server.hello || {};
  const score = healthScore(server);
  const status = !server.online ? ["offline", "离线"] : isAlert(server) ? ["alert", "告警"] : ["online", "在线"];
  const memPct = pct(m.mem_used, m.mem_total);
  const diskPct = pct(m.disk_used, m.disk_total);
  const net = netLine(server);
  const place = [server.net?.city, server.net?.country].filter(Boolean).join(", ");
  const ip = server.net?.ip || server.id;
  const osLine = [
    hello.os,
    hello.cpu_cores ? `${hello.cpu_cores} 核` : "",
    m.mem_total ? fmtBytes(m.mem_total) : "",
  ].filter(Boolean).join(" · ");
  const spark = wallSparkSvg(server);
  return `<article class="wall-card v2 ${status[0]}">
    <header class="wall-card-head">
      <div class="wall-nameblock">
        <h3>${esc(server.name)}</h3>
        <p>${net?.flag ? `${net.flag} ` : ""}${esc(place || "位置未知")}<span>${esc(ip)}</span></p>
      </div>
      ${scoreRingHtml(score,server)}
    </header>
    <div class="wall-tags">
      <span class="wall-state ${status[0]}">${status[1]}</span>
      <span class="wall-os" title="${esc(osLine)}">${esc(osLine || hello.hostname || "等待 Agent 信息")}</span>
    </div>
    <div class="metric-tiles">
      ${metricTile("CPU", server.online ? m.cpu_pct || 0 : NaN, server.online && Number.isFinite(m.cpu_pct) ? `${m.cpu_pct.toFixed(0)}%` : "–", "cpu")}
      ${metricTile("内存", memPct, server.online ? `${memPct.toFixed(0)}%` : "–", "mem")}
      ${metricTile("磁盘", diskPct, server.online ? `${diskPct.toFixed(0)}%` : "–", "disk")}
    </div>
    <div class="spark-well wall">
      <div class="spark-cap"><span>CPU · 近 1 小时</span></div>
      ${spark ? `<div class="wall-spark">${spark}</div>` : `<div class="wall-spark empty">暂无曲线</div>`}
    </div>
    <dl class="wall-facts">
      <div><dt>负载</dt><dd>${m.load1 != null ? Number(m.load1).toFixed(2) : "–"}</dd></div>
      <div><dt>延迟</dt><dd>${fmtLatency(m)}</dd></div>
      <div><dt>运行</dt><dd>${fmtUptime(m.uptime_sec)}</dd></div>
      <div><dt>下行</dt><dd>${server.online ? fmtRate(m.net_rx_bps) : "–"}</dd></div>
      <div><dt>上行</dt><dd>${server.online ? fmtRate(m.net_tx_bps) : "–"}</dd></div>
    </dl>
  </article>`;
}

function renderWall(allArg, onlineArg, alertArg) {
  const all = allArg || [...state.servers.values()];
  const online = onlineArg || all.filter((s) => s.online);
  const alerts = alertArg || all.filter((s) => s.online && isAlert(s));
  const offline = all.length - online.length;
  const cpuValues = online.map((s) => s.latest?.cpu_pct).filter(Number.isFinite);
  const memValues = online.map((s) => pct(s.latest?.mem_used, s.latest?.mem_total)).filter(Number.isFinite);
  const average = (xs) => xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null;
  $("wall-total").textContent = all.length;
  $("wall-online").textContent = online.length;
  $("wall-alert").textContent = alerts.length;
  $("wall-offline").textContent = offline;
  $("wall-cpu").textContent = average(cpuValues) == null ? "–" : `${average(cpuValues)}%`;
  $("wall-mem").textContent = average(memValues) == null ? "–" : `${average(memValues)}%`;
  const now = new Date();
  $("wall-time").textContent = now.toLocaleTimeString("zh-CN", { hour12: false });
  $("wall-date").textContent = state.lastUpdate
    ? `${now.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" })} · 更新于 ${new Date(state.lastUpdate).toLocaleTimeString("zh-CN", { hour12: false })}`
    : "等待实时数据";
  const rank = (s) => !s.online ? 2 : isAlert(s) ? 1 : 0;
  const list = [...all].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, "zh-CN"));
  $("wall-grid").innerHTML = list.map(wallCardHtml).join("");
  list.slice(0, 48).forEach(ensureWallSpark);
  $("wall-empty").classList.toggle("hidden", all.length > 0);
  $("wall-grid").classList.toggle("hidden", all.length === 0);
}

// Move existing nodes only when a filter, group or sort changes their order.
function renderNodeGrid(byGroup, groupNames) {
  const root = $("grid");
  const sections = new Map([...root.children].map(el => [el.dataset.group, el]));
  const cards = new Map([...root.querySelectorAll(".card[data-id]")].map(el => [el.dataset.id, el]));
  const showHeads = groupNames.length > 1 || (groupNames.length === 1 && groupNames[0] !== "");
  groupNames.forEach((name, i) => {
    const list = byGroup.get(name);
    let section = sections.get(name);
    if (!section) {
      section = document.createElement("section");
      section.className = "group-section";
      section.dataset.group = name;
      section.innerHTML = '<div class="group-head"></div><div class="grid"></div>';
    }
    sections.delete(name);
    if (root.children[i] !== section) root.insertBefore(section, root.children[i] || null);
    const [head, grid] = section.children;
    head.classList.toggle("hidden", !showHeads);
    if (showHeads) {
      const onlineN = list.filter(x => x.online).length;
      setReadout(head, `<h3>${esc(name || "未分组")}</h3>
        <span class="g-count">${list.length} 台</span>
        <span class="g-online" ${onlineN ? "" : 'style="color:var(--muted)"'}>${onlineN} 在线</span>`);
    }
    list.forEach((server, index) => {
      const card = renderNodeCard(server, cards.get(server.id));
      cards.delete(server.id);
      if (grid.children[index] !== card) grid.insertBefore(card, grid.children[index] || null);
    });
  });
  for (const el of cards.values()) el.remove();
  for (const el of sections.values()) el.remove();
}

function render() {
  syncPluginViews();
  healthUI.sync(state.servers);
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
  $("stat-health").style.color = healthTone(avgHealth);
  $("nav-server-count").textContent = all.length;
  const alertBadge = $("nav-alert-count");
  const badgeCount = state.activeAlertCount ?? attention;
  alertBadge.textContent = badgeCount;
  alertBadge.title = `${badgeCount} 条进行中的告警`;
  alertBadge.classList.toggle("hidden", badgeCount === 0);
  const lastUpdateEl = $("last-update");
  if (lastUpdateEl) {
    lastUpdateEl.textContent = state.lastUpdate
      ? new Date(state.lastUpdate).toLocaleTimeString("zh-CN", { hour12: false }) : "–";
  }
  const version = online.find((s) => s.hello?.agent_version)?.hello.agent_version;
  $("agent-version").textContent = version ? `v${version}` : "–";
  renderSidebar(all,online.length);
  renewalUI.renderNotice(all);
  dashboard.render(all,online,alerts.length);
  projectUI.render();
  document.querySelectorAll("#filter-pills .pill").forEach((el) =>
    el.classList.toggle("active", el.dataset.filter === state.filter));

  $("empty-state").classList.toggle("hidden", all.length > 0);
  const q = $("search").value.trim().toLowerCase();
  const filter = state.filter;
  const visible = all.filter((s) => {
    if (!dashboard.includes(s)) return false;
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
  renderNodeGrid(byGroup, groupNames);
  // Keep the group datalist (add-server + detail edit) current.
  const allGroups = [...new Set(all.map((x) => x.group).filter(Boolean))].sort();
  setReadout($("group-list"), allGroups.map(g => `<option value="${esc(g)}">`).join(""));
  $("no-match").classList.toggle("hidden", !(all.length && !visible.length));
  syncSparks();
  if (state.view === "wall") renderWall(all, online, alerts);
  if (state.detailId && state.servers.has(state.detailId)) renderDetailLite();
}

// ---------------------------------------------------------------------------
// Alert center: persisted message cards
// ---------------------------------------------------------------------------

const ALERT_TYPE_META = {
  offline: { icon: "unplug", label: "节点离线", cls: "critical" },
  cpu: { icon: "triangle-alert", label: "CPU 超阈值", cls: "warning" },
  memory: { icon: "triangle-alert", label: "内存超阈值", cls: "warning" },
  disk: { icon: "triangle-alert", label: "磁盘超阈值", cls: "warning" },
  recovery: { icon: "circle-check", label: "已恢复", cls: "recovery" },
};
function alertCardHtml(event, inDrawer = false) {
  const meta = ALERT_TYPE_META[event.type] || { icon: "triangle-alert", label: event.type, cls: "warning" };
  const {title,status,duration,label,value,timeLabel,time,end,endLabel} = nodeBriefs.alertFacts(event);
  const server = state.servers.get(event.server_id);
  const flag = countryFlag(server?.net?.country);
  return `<article class="alert-card ${meta.cls} ${event.status}" data-alert-server="${esc(event.server_id)}"
    ${!inDrawer && state.servers.has(event.server_id) ? 'tabindex="0" title="点击查看服务器详情"' : ""}>
    <div class="alert-card-icon" aria-hidden="true">${pluginIcon(meta.icon,20)}</div>
    <div class="alert-card-main">
      <div class="alert-card-top">
        <h3>${esc(title)}</h3>
        <span class="alert-status ${event.status}">${status}</span>
        <button type="button" class="brief-handoff" data-brief-alert="${esc(event.id)}" aria-haspopup="dialog" title="预览告警交接摘要">
          ${pluginIcon("copy",16)}交接摘要</button>
      </div>
      <p class="alert-server">${flag ? `${flag} ` : ""}<b>${esc(event.server_name)}</b><span>${esc(event.group || "未分组")}</span></p>
      <p class="alert-message">${esc(String(event.message || "")
        .replace(/^[🔴🟢⚠️✅]\s*/u, "")
        .replace(/（最后上报 [^）]+）/, ""))}</p>
      <dl class="alert-meta">
        <div><dt>${label}</dt><dd>${esc(value)}</dd></div>
        <div><dt>${timeLabel}</dt><dd>${esc(time)}</dd></div>
        <div><dt>持续时长</dt><dd data-alert-duration="${event.id}">${esc(fmtDurationMs(duration))}</dd></div>
        ${end ? `<div><dt>${endLabel}</dt><dd>${esc(end)}</dd></div>` : ""}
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
  $("alerts-list").innerHTML = list.map(event => alertCardHtml(event)).join("");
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
  dismissPluginMenu();
  if (state.view === "runner") {
    nodePlugins.close();
    if (view !== "runner") leaveRunnerHistory();
  }
  if (state.view === "audit") auditUI.close();
  state.runnerServer = null;
  state.view = view;
  queueMetricView();
  renewalUI.renderNotice([...state.servers.values()]);
  dashboard.view();
  projectUI.render();
  const runner = view === "runner";
  $("plugin-runner-panel").classList.toggle("hidden", !runner);
  const audit = view === "audit";
  const wall = view === "wall";
  $("audit-panel").classList.toggle("hidden", !audit);
  document.querySelector(".page-head").classList.toggle("hidden", runner || view === "plugins" || audit || wall);
  setWorkspaceTrail(audit ? "分享与管理" : "工作空间", ({overview:"仪表盘",servers:"服务器",plugins:"插件商店",alerts:"告警",audit:"日志审计",wall:"状态墙"})[view] || "插件");
  const alerts = view === "alerts";
  const store = view === "plugins";
  document.body.classList.toggle("wall-mode", wall);
  $("wall-view")?.classList.toggle("hidden", !wall);
  $("plugins-panel").classList.toggle("hidden", !store);
  if (store) pluginStore.open(); else pluginStore.close();
  $("alerts-panel").classList.toggle("hidden", !alerts);
  $("nodes-panel").classList.toggle("hidden", alerts || store || runner || audit || wall || view === "overview");
  document.querySelector(".head-actions")?.classList.toggle("hidden", alerts || store || runner || audit || wall);
  const title = document.querySelector(".page-title h1");
  const subtitle = document.querySelector(".page-title p");
  if (title) title.textContent = wall ? "状态墙" : alerts ? "告警中心" : view === "overview" ? "运行概览" : "服务器";
  if (subtitle) {
    subtitle.innerHTML = alerts
      ? "离线、超阈值与恢复记录 · 最近 200 条"
      : overviewTitleHtml;
  }
  if (alerts) { renderAlerts(); loadAlerts(); }
  if (audit) auditUI.open();
  if (wall) renderWall();
}

// ---------------------------------------------------------------------------
// Detail drawer + chart
// ---------------------------------------------------------------------------

function updateTraffic(id, traffic) {
  const server = state.servers.get(id);
  if (!server) return;
  server.traffic = traffic;
  if (state.paused && state.detailId === id) renderDetailLite();
  scheduleRender();
}
const dailyTraffic = createDailyTraffic({ api, esc, onSaved: updateTraffic });

function renderOverview(server) {
  if (!server) return;
  const box = $("d-metrics");
  const html = detailTiles(server);
  if (lastMarkup.get(box) !== html || !box.childElementCount) {
    const template = document.createElement("template");
    template.innerHTML = html;
    for (const [i, tile] of [...template.content.children].entries()) {
      const old = box.children[i];
      if (!old) box.append(tile);
      else if (!old.isEqualNode(tile)) old.replaceWith(tile);
    }
    lastMarkup.set(box, html);
  }
  $("d-system-summary").textContent = [server.hello?.os, server.hello?.arch].filter(Boolean).join(" · ");
  renderSysinfo(server);
}

function detailTiles(server) {
  const m = server.latest || {};
  const cores = Number(server.hello?.cpu_cores) || 0;
  const cpu = detailValues("cpu_pct");
  const netRx = detailValues("net_rx_bps");
  const netTx = detailValues("net_tx_bps");
  const load = detailValues("load1");
  const latency = detailValues("latency_ms");
  const loadWarn = cores > 0 && Number(m.load1) > cores;

  const tiles = [
    {
      k: "CPU",
      v: Number.isFinite(m.cpu_pct) ? `${m.cpu_pct.toFixed(1)}%` : "–",
      viz: miniChart([{ values: cpu, fill: true }], {
        autoRange: true, minWindow: 24, minPad: 6,
      }),
    },
    {
      k: "内存",
      v: server.latest ? `${fmtBytes(m.mem_used)} / ${fmtBytes(m.mem_total)}` : "–",
      viz: metricMeter(m.mem_used, m.mem_total, 80, 90),
    },
    {
      k: "磁盘",
      v: server.latest ? `${fmtBytes(m.disk_used)} / ${fmtBytes(m.disk_total)}` : "–",
      viz: metricMeter(m.disk_used, m.disk_total, 80, 90),
    },
    {
      k: "网络 ↓/↑",
      v: server.latest ? `${fmtRate(m.net_rx_bps)} / ${fmtRate(m.net_tx_bps)}` : "–",
      viz: miniChart([
        { values: netRx, fill: true, cls: "is-down" },
        { values: netTx, fill: false, cls: "is-up" },
      ]),
    },
    {
      k: "负载 1/5/15",
      v: server.latest ? [m.load1, m.load5, m.load15].map((v) => Number(v || 0).toFixed(2)).join(" / ") : "–",
      viz: miniChart([{ values: load, fill: false }], {
        autoRange: true,
        minSpan: 0.2,
        cls: loadWarn ? "is-warn" : "",
      }),
    },
    {
      k: "延迟（Agent ↔ 服务端）",
      v: fmtLatency(m),
      viz: miniChart([{ values: latency, fill: false, cls: "is-latency" }], {
        autoRange: true,
        minSpan: 8,
      }),
    },
  ];
  const secondary = [
    {
      k: "Swap",
      v: m.swap_total == null ? "–" : !m.swap_total ? "未启用" : `${fmtBytes(m.swap_used || 0)} / ${fmtBytes(m.swap_total)}`,
    },
    {
      k: "TCP 连接 / 进程",
      v: server.latest ? `${m.tcp_conn ?? "–"} / ${m.process_count ?? "–"}` : "–",
    },
    {
      k: "运行时间",
      v: fmtUptime(m.uptime_sec),
    },
  ];
  return tiles.map((tile) => `
    <div class="d-metric${tile.viz ? " has-viz" : ""}">
      <div class="v">${esc(tile.v)}</div>
      <div class="k">${esc(tile.k)}</div>
      ${tile.viz ? `<div class="d-viz">${tile.viz}</div>` : ""}
    </div>`).join("") + `
    <div class="node-facts">${secondary.map(tile => `
      <div><span>${esc(tile.k)}</span><strong>${esc(tile.v)}</strong></div>`).join("")}
    </div>` + trafficDetail(server.traffic);
}

function openNodeSection(name) {
  const section = [...document.querySelectorAll("[data-node-section]")].find(el => el.dataset.nodeSection === name);
  if (section) section.open = true;
}

function setDetailTab(tab) {
  if (!["overview", "terminal", "plugins", "alerts", "settings"].includes(tab)) tab = "overview";
  if (tab !== "settings") installReissue.clear();
  state.detailTab = tab;
  if (tab === "settings") window.serverRemoval?.enter();
  else window.serverRemoval?.clear();
  dismissPluginMenu();
  if (tab === "plugins" && state.detailId) {
    const server = state.servers.get(state.detailId);
    renderDrawerPlugins(server);
    if (!legacyAgent(server) && !pluginDirectory.size) pluginCatalog().catch(() => toast("插件目录加载失败"));
  }
  document.querySelectorAll("[data-detail-tab]").forEach((el) => {
    const on = el.dataset.detailTab === tab;
    el.classList.toggle("active", on);
    el.setAttribute("aria-selected", String(on));
  });
  document.querySelectorAll("[data-detail-panel]").forEach((el) =>
    el.classList.toggle("hidden", el.dataset.detailPanel !== tab));
  $("drawer-scroll").scrollTop = 0;
  if (tab === "overview") {
    renderOverview(state.servers.get(state.detailId));
    requestAnimationFrame(drawChart);
  }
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
  listEl.innerHTML = mine.map(event => alertCardHtml(event,true)).join("");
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
      : t.locked ? ["待验证", "warn"] : t.reconnecting ? ["重连中…", "warn"] : ["运行中", "on"];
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
  const count = displayPlugins(server).length;
  $("d-plugin-count").classList.toggle("hidden", !count || (!server.online && !legacyAgent(server)));
  $("d-plugin-count").textContent = count || "";
  $("d-name").textContent = server.name;
  const net = netLine(server);
  $("d-sub").textContent =
    `${server.online ? "在线" : "离线"} · ${server.hello?.hostname || server.id}` +
    (net ? ` · ${net.flag ? `${net.flag} ` : ""}${net.text}` : "") +
    (server.last_seen ? ` · 最后上报 ${new Date(server.last_seen).toLocaleString("zh-CN", { hour12: false })}` : "");
  $("d-sub").title = $("d-sub").textContent;
  $("d-name").title = server.name;
  $("d-next-renewal").textContent = server.renewal_date || "未设置";
  $("d-access-summary").textContent = server.terminal_enabled ? "已开启" : "已关闭";
  const badge = $("d-health");
  setReadout(badge, `${score ?? "–"}<small>健康分</small>`);
  badge.dataset.pill = healthState(score);
  badge.setAttribute("aria-label", (score == null ? "暂无健康分" : "健康分 " + score) + "，查看明细");
  if (state.detailTab === "overview") renderOverview(server);
  document.querySelectorAll(".d-term-toggle").forEach((el) => {
    el.checked = !!server.terminal_enabled;
  });
  // A metrics frame must not undo an edit when focus moves to another field.
  for (const [input, value] of [[$("d-group"),server.group],[$("d-rename"),server.name]]) {
    if (input.defaultValue !== (value || "")) input.value = input.defaultValue = value || "";
  }
  renderReportStatus(server);
  renewalUI.sync(server);
  window.serverRemoval?.sync();
  updateTermHint(server);
  renderDetailTermSessions();
  if (state.detailTab === "overview") drawChart();
}

let detailChart = null;
let lastTrendPoint = null;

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
  if (!wrap || !mount || !state.detailId || state.detailTab !== "overview") return;
  const width = wrap.clientWidth;
  if (!width) return;
  if (detailChart && Math.abs(detailChart.width - width) > 1) detailChart.setSize({width, height:200});
  // History is replaced on open and appended to only for the selected server.
  // Frames from other nodes shouldn't sort the same history or repaint this chart.
  const point = state.detailHistory.at(-1);
  if (detailChart && point && point === lastTrendPoint) return;
  lastTrendPoint = point;
  const data = detailChartData();
  const hasData = data[0].length >= 2;
  empty.classList.toggle("hidden", hasData);
  if (!hasData) {
    $("d-chart-tooltip").classList.add("hidden");
    if (detailChart) detailChart.setData([[], [], [], []]);
    return;
  }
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
          scale: "y", stroke: "#6b7488", size: 48,
          grid: { stroke: "rgba(120,140,200,.18)" },
          ticks: { stroke: "rgba(120,140,200,.25)" },
          splits: [0, 25, 50, 75, 100],
          values: (u, splits) => splits.map((s) => `${s}%`),
        },
        {
          scale: "net", side: 1, stroke: "#0d9488", size: 80,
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
  setReadout($("d-sysinfo"), [
    ["主机名", hello.hostname], ["操作系统", hello.os], ["内核", hello.kernel],
    ["CPU", hello.cpu_model ? `${hello.cpu_model} · ${hello.cpu_cores || "?"} 核` : ""],
    ["架构", hello.arch], ["Agent 版本", hello.agent_version],
    ["地区", place], ["IP", net.ip], ["运营商", org],
    ["Cloudflare 节点", net.colo], ["服务器 ID", server.id],
  ].map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v || "–")}</dd>`).join(""));
}

async function openDetail(id, tab = "overview") {
  const server = state.servers.get(id);
  if (!server) return;
  if (state.detailId !== id) {
    healthUI.close();
    installReissue.clear();
    for (const section of document.querySelectorAll("#drawer .node-section")) section.open = false;
    $("d-group").value = $("d-group").defaultValue = server.group || "";
    $("d-rename").value = $("d-rename").defaultValue = server.name || "";
    nodeReport.sync(server.report_interval, true);
  }
  state.detailId = id;
  const signal = dailyTraffic.reset(id);
  queueMetricView();
  state.detailHistory = [];
  $("drawer").classList.remove("hidden");
  $("drawer-overlay").classList.remove("hidden");
  setDetailTab(tab);
  if (tab !== "alerts") renderDetailAlerts();
  renderDetailLite();
  try {
    const data = await api(`/api/servers/${encodeURIComponent(id)}/history?hours=24&traffic=daily`, {signal});
    if (!signal.aborted && state.detailId === id) {
      dailyTraffic.initial(data.daily_traffic);
      state.detailHistory = data.points || [];
      renderDetailLite();
    }
  } catch (e) {
    if (signal.aborted) return;
    dailyTraffic.initial(null);
    toast(`历史数据加载失败：${e.message}`);
  }
}

function closeDetail() {
  healthUI.close();
  dismissPluginMenu();
  renewalUI.resetEditor();
  installReissue.clear();
  window.serverRemoval?.clear();
  state.detailId = null;
  dailyTraffic.reset();
  queueMetricView();
  $("d-report-command").textContent = "";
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
      <span>${esc(t.label)}${t.locked ? " · 待验证" : t.reconnecting && !t.closed ? " · 重连中…" : ""}</span>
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
  const locked = !!termTabs.get(activeTermId)?.locked;
  $("term-locked").classList.toggle("hidden", !locked);
  $("term-panes").classList.toggle("hidden", !termTabs.size || locked);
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
  if (tab && !tab.locked) {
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
      if (tab.closed || tab.locked) return;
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
    if (tab.closed || tab.locked || (serverId && tab.server_id !== serverId)) continue;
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
  if (!tab || tab.closed || tab.locked || state.ws?.readyState !== WebSocket.OPEN) return;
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

// A successful enable or verification grants this login access to this node.
// The Worker checks the grant again at WS open/attach, never trusting the UI.
let authorizing = false;
async function authorizeTerminal(server, enable = false) {
  if (authorizing || !state.loggedIn) return false;
  authorizing = true;
  const dialog = $("term-auth");
  const form = $("term-auth-form");
  const code = $("term-auth-code");
  const hours = $("term-auth-hours");
  const error = $("term-auth-error");
  const send = async credentials => {
    if (enable) {
      const data = await api(`/api/servers/${encodeURIComponent(server.id)}`, {
        method:"PATCH", body:JSON.stringify({terminal_enabled:true, ...credentials}),
      });
      upsertServer(data.server);
      scheduleRender();
      return data;
    } else {
      return api("/api/terminal/authorize", {
        method:"POST", body:JSON.stringify({server_id:server.id, ...credentials}),
      });
    }
  };
  try {
    if (!enable) {
      try { await send({}); return true; }
      catch (e) { if (e.message !== "terminal_auth_required") throw e; }
    }
    const conf = await api("/api/settings/telegram");
    if (!state.loggedIn) return false;
    form.reset();
    $("term-auth-title").textContent = enable ? "开启终端权限" : "连接终端";
    $("term-auth-submit").textContent = enable ? "验证并开启" : "验证并连接";
    $("term-auth-name").textContent = server.name;
    $("term-auth-id").textContent = server.id;
    hours.classList.toggle("hidden", !conf.enabled && !conf.totp_enabled);
    $("term-auth-totp").classList.toggle("hidden", !conf.totp_enabled);
    code.disabled = !conf.totp_enabled;
    $("term-auth-tg").classList.toggle("hidden", !conf.enabled);
    $("term-auth-tg").classList.toggle("primary", !conf.totp_enabled);
    $("term-auth-empty").classList.toggle("hidden", conf.enabled || conf.totp_enabled);
    error.classList.add("hidden");
    const busy = on => {
      hours.disabled = on;
      for (const id of ["term-auth-submit","term-auth-tg","term-auth-cancel"]) $(id).disabled = on;
      dialog.oncancel = on ? e => e.preventDefault() : null;
    };
    return await new Promise(resolve => {
      let authorized = false;
      dialog.onclose = () => {
        form.reset();
        form.onsubmit = dialog.onclose = null;
        $("term-auth-tg").onclick = null;
        resolve(authorized);
      };
      async function verify(useTelegram) {
        if (hours.disabled) return;
        const grant_hours = Number(form.elements.grant_hours.value);
        busy(true);
        error.classList.add("hidden");
        try {
          const credentials = useTelegram
            ? { proof: await telegramUI.approve(enable ? "enable" : "terminal", server.id, {grant_hours}) }
            : { totp: code.value.trim() };
          if (!dialog.open || !state.loggedIn || (useTelegram && !credentials.proof)) return;
          const result = await send({ ...credentials, grant_hours });
          authorized = true;
          dialog.close();
          const until = result.grant_expires_at;
          toast((enable ? "终端权限已开启" : "终端已授权") + (until ? "，连接授权至 " + fmtDateTime(until) : ""));
        } catch (e) {
          error.textContent = e.message === "invalid_totp" ? "验证码无效或已使用，请等下一组验证码。"
            : e.message === "invalid_grant_hours" ? "请选择 12 或 24 小时。"
            : e.message === "invalid_proof" ? "授权已失效，请重新确认。"
            : e.message === "terminal_disabled" ? "此服务器的终端权限已关闭。" : "授权失败，请重试。";
          error.classList.remove("hidden");
          code.select();
        } finally { busy(false); }
      }
      form.onsubmit = e => { e.preventDefault(); verify(false); };
      $("term-auth-tg").onclick = () => verify(true);
      $("term-auth-cancel").onclick = () => dialog.close();
      $("term-auth-settings").onclick = () => {
        dialog.close();
        closeTermDock();
        closeDetail();
        document.querySelector('[data-nav="settings"]').click();
      };
      busy(false);
      dialog.showModal();
      (conf.totp_enabled ? code : conf.enabled ? $("term-auth-tg") : $("term-auth-settings")).focus();
    });
  } catch (e) {
    toast(e.message === "terminal_disabled" ? "此服务器的终端权限已关闭" : "无法验证终端权限，请重试");
    return false;
  } finally { authorizing = false; }
}

function lockTab(tab) {
  tab.locked = true;
  tab.awaitingReplay = tab.reconnecting = false;
  tab.inputQueue = "";
}

function resumeLockedTabs(id) {
  for (const tab of liveTermTabs()) {
    if (tab.server_id !== id || !tab.locked) continue;
    tab.locked = false;
    tab.reconnecting = true;
    tab.awaitingReplay = false;
    attachTermTab(tab);
  }
  renderTermTabs();
  scheduleFitTermTab(termTabs.get(activeTermId));
}

$("term-unlock").onclick = async () => {
  const tab = termTabs.get(activeTermId);
  const server = tab && state.servers.get(tab.server_id);
  if (server && await authorizeTerminal(server)) resumeLockedTabs(server.id);
};

async function newTerminal(serverId) {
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
  if (!await authorizeTerminal(server)) return;
  if (!state.loggedIn || state.ws?.readyState !== WebSocket.OPEN) { toast("连接中断，请稍后重试"); return; }
  resumeLockedTabs(serverId);
  const tab = createTermTab(newSessionId(), serverId);
  openTermDock();
  activateTermTab(tab.session_id);
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (tab.closed || state.ws?.readyState !== WebSocket.OPEN) return;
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
  if (tab.locked) { toast("请先验证并连接，再关闭此终端"); return; }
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
  tab.locked = false;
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
    if (tab.locked) continue;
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
    hint.textContent = "打开开关后，选择授权 12 或 24 小时，使用验证器或 Telegram 确认。";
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
  $("np-connection").textContent = on ? "已连接" : "正在重连";
  $("np-connection").classList.toggle("connected",on);
  $("np-connection").title = on ? "已连接 Cloudflare" : "连接断开，数据可能过期，自动重连中…";
}

// A single navigation can close the drawer and open the plugin runner.
// Send only the final selection, never a per-frame subscription.
let queuedMetricView = false;
function queueMetricView() {
  if (queuedMetricView || !state.ws) return;
  queuedMetricView = true;
  queueMicrotask(() => {
    queuedMetricView = false;
    const ws = state.ws;
    if (!state.loggedIn || !ws || ws.readyState !== WebSocket.OPEN) return;
    const visible = !document.hidden && !state.paused;
    const detail = visible ? state.detailId || state.runnerServer || null : null;
    const frame = JSON.stringify({ type:"metric_view", visible, detail });
    if (ws.metricView === frame) return;
    ws.send(frame);
    ws.metricView = frame;
  });
}
document.addEventListener("visibilitychange", queueMetricView);

function connectWs() {
  if (!state.loggedIn) return;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws/browser${document.hidden || state.paused ? "?hidden=1" : ""}`);
  ws.binaryType = "arraybuffer";
  state.ws = ws;
  // Panel keepalive: exact-string ping is answered by the DO runtime
  // auto-response without waking it. Any inbound frame refreshes the
  // watchdog; 65s of silence means a half-open socket, so force a
  // reconnect (terminal tabs survive and reattach from the snapshot).
  let lastInbound = Date.now(), opened = false;
  const pingTimer = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - lastInbound > 65000) { try { ws.close(); } catch { /* ignore */ } return; }
    try { ws.send('{"type":"ping"}'); } catch { /* onclose will retry */ }
  }, 25000);
  ws.onopen = () => { opened = true; state.wsRetryMs = 1000; lastInbound = Date.now(); setWsStatus(true); queueMetricView(); };
  ws.onclose = event => {
    clearInterval(pingTimer);
    if (state.ws !== ws) return;
    if (event.code === 4001 && state.loggedIn) { showLogin(undefined,true); return; }
    setWsStatus(false);
    markTabsReconnecting(null, true);
    // An offline browser misses 4001. Browsers hide the HTTP status of a
    // rejected WebSocket upgrade, so check once per failed handshake.
    if (!opened && state.loggedIn) {
      api("/api/me",{cache:"no-store",redirect:"error"}).then(me => {
        if (state.loggedIn && me.logged_in === false) showLogin(me.telegram_enabled,true);
      }).catch(() => { /* offline, keep retrying */ });
    }
    // Terminal tabs/shells survive panel reconnects; snapshot reattaches.
    if (state.loggedIn) {
      setTimeout(() => { if (state.ws === ws) connectWs(); }, state.wsRetryMs);
      state.wsRetryMs = Math.min(15000, state.wsRetryMs * 2);
    }
  };
  ws.onmessage = (event) => {
    if (state.ws !== ws || !state.loggedIn) return;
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
    syncAgentRelease(data.agent_release);
    renewalUI.setChannels(data.alert_channels);
    syncReporting(data.reporting);
    dashboard.ready();
    for (const s of data.servers) upsertServer(s);
    scheduleRender();
  } catch { /* ws snapshot will catch up */ }
}

function handleWsMessage(msg) {
  switch (msg.type) {
    case "snapshot":
      dashboard.ready();
      state.lastUpdate = Date.now();
      syncAgentRelease(msg.agent_release);
      renewalUI.setChannels(msg.alert_channels);
      syncReporting(msg.reporting);
      if (Array.isArray(msg.servers)) {
        // A deletion (including its renewal schedule) could have been missed
        // while this tab was disconnected.
        const current = new Set(msg.servers.map(server => server.id));
        for (const id of state.servers.keys()) {
          if (!current.has(id)) forgetServer(id);
        }
        for (const server of msg.servers) upsertServer(server);
      }
      if (Array.isArray(msg.alerts)) state.alerts = msg.alerts;
      if (Number.isFinite(msg.active_alert_count)) {
        state.activeAlertCount = msg.active_alert_count;
      }
      scheduleRender();
      renderAlerts();
      syncTermSessions(msg.term_sessions || [], { reattachExisting: true });
      break;
    case "agent_release":
      syncAgentRelease(msg.agent_release);
      break;
    case "reporting_updated":
      syncReporting(msg);
      break;
    case "wall_updated":
      wallPreferences.sync(msg.enabled);
      break;
    case "alert_channels":
      renewalUI.setChannels(msg.alert_channels);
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
      if (Object.hasOwn(msg,"health_history")) server.health_history = msg.health_history;
      if (Object.hasOwn(msg,"traffic")) server.traffic = msg.traffic;
      server.online = true;
      state.lastUpdate = Date.now();
      server.last_seen = Date.now();
      if (Number.isFinite(msg.data.cpu_pct)) server.spark.push([Date.now() / 1000, msg.data.cpu_pct]);
      if (server.spark.length > 48) server.spark.shift();
      if (state.detailId === msg.server_id) {
        if (msg.daily_traffic) dailyTraffic.accept(msg.daily_traffic);
        state.detailHistory.push({
          ts: msg.data.ts,
          cpu_pct: msg.data.cpu_pct,
          mem_used: msg.data.mem_used,
          mem_total: msg.data.mem_total,
          disk_used: msg.data.disk_used,
          disk_total: msg.data.disk_total,
          net_rx_bps: msg.data.net_rx_bps,
          net_tx_bps: msg.data.net_tx_bps,
          load1: msg.data.load1,
          latency_ms: msg.data.latency_ms,
        });
        if (state.detailHistory.length > 4000) state.detailHistory.shift();
      }
      scheduleRender();
      break;
    }
    case "plugins_updated": {
      const server = state.servers.get(msg.server_id);
      if (!server) { refreshServers(); break; }
      server.hello = msg.hello;
      server.plugins_pending = false;
      scheduleRender();
      break;
    }
    case "server_online": {
      const server = state.servers.get(msg.server_id);
      if (!server) { refreshServers(); break; }
      if (msg.plugins_pending) server.latest = server.health_history = null;
      server.online = true;
      server.can_reissue_install = false;
      server.uninstall_available = msg.uninstall_available === true;
      if (state.detailId === server.id) installReissue.sync(server);
      server.plugins_pending = !!msg.plugins_pending;
      if (server.plugins_pending) clearReportAck(server);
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
      if (server) { server.online = false; clearReportAck(server); scheduleRender(); }
      markTabsReconnecting(msg.server_id, true);
      break;
    }
    case "traffic_updated":
      if (msg.daily_traffic && state.detailId === msg.server_id && !dailyTraffic.accept(msg.daily_traffic)) break;
      updateTraffic(msg.server_id, msg.traffic);
      break;
    case "server_updated":
      if (msg.server) { upsertServer(msg.server); window.serverRemoval?.sync(); scheduleRender(); }
      break;
    case "server_deleted":
      if (msg.uninstall_job && state.servers.has(msg.server_id)) {
        toast("已收到卸载成功回执，已移除「" + state.servers.get(msg.server_id).name + "」。");
      }
      dashboard.reload();
      forgetServer(msg.server_id);
      renderAlerts();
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
    case "term_locked":
      for (const sid of msg.sessions) {
        const tab = termTabs.get(sid);
        if (tab && !tab.closed) lockTab(tab);
      }
      renderTermTabs();
      break;
    case "term_closed":
      markTermClosed(msg.session_id, msg.reason);
      break;
    case "error": {
      const tab = msg.session_id && termTabs.get(msg.session_id);
      if (msg.message === "terminal_auth_required" && tab?.confirmed) {
        lockTab(tab);
        renderTermTabs();
        break;
      }
      toast(msg.message === "terminal_auth_required" ? "请重新验证终端权限" : msg.message || "操作失败");
      if (tab && !tab.confirmed) closeTermTab(msg.session_id); // open was rejected
      break;
    }
  }
}

// ---------------------------------------------------------------------------
// Agent metrics reporting. Keep edited choices across metric renders and
// accept interval acknowledgements only from the current Agent connection.
// ---------------------------------------------------------------------------

function reportPicker(id, inherit, onChange) {
  const group = $(id), save = $(id + "-save");
  group.innerHTML = [["", inherit], ["2", "2 秒"], ["5", "5 秒"]].map(([seconds, label]) =>
    `<label><input type="radio" name="${id}" value="${seconds}" ${seconds ? "" : "checked"}><span>${label}</span></label>`
  ).join("");
  let saved = null;
  const read = () => Number(group.querySelector(":checked").value) || null;
  const update = () => {
    if (save) save.disabled = group.disabled || read() === saved;
  };
  group.onchange = () => { update(); onChange(); };
  return {
    read,
    lock(disabled) { group.disabled = disabled; update(); },
    sync(seconds = null, reset = false) {
      if (!reset && seconds === saved) return;
      if (reset || read() === saved) group.querySelector(`input[value="${seconds ?? ""}"]`).checked = true;
      saved = seconds;
      update();
    },
  };
}
const addReport = reportPicker("add-report", "跟随全局", showAddInterval);
const nodeReport = reportPicker("d-report", "跟随全局", () => renderReportStatus(state.servers.get(state.detailId)));
const defaultReport = reportPicker("setting-report", "沿用本机", showDefaultInterval);
function syncAgentRelease(release) {
  if (!pluginAgentAtLeast(release?.version, "0.0.0") ||
      release.page !== "https://github.com/milo-dev-tools/featherprobe/releases/tag/featherprobe-agent-v"+release.version) return false;
  // A snapshot requested before a check may arrive after the WebSocket event.
  if ((state.agentRelease?.checked_at || 0) > (release.checked_at || 0)) return true;
  state.agentRelease = release;
  $("bundled-agent-version").textContent = release.version;
  $("agent-release-page").href = release.page;
  projectUI.render();
  if (state.view === "plugins") pluginStore.sync();
  if (state.detailId) renderAgentVersion(state.servers.get(state.detailId));
  return true;
}

function agentVersionState(server) {
  const installed = server?.hello?.agent_version;
  const verified = state.agentRelease?.version;
  if (installed !== verified && pluginAgentAtLeast(installed,verified)) return "ahead";
  if (legacyAgent(server)) return "legacy";
  if (!server?.hello && !server?.online && !server?.last_seen) return "new";
  if (!pluginAgentAtLeast(installed,"0.0.0")) return "unknown";
  if (!verified) return "pending";
  return installed === verified ? "current" : "older";
}

function renderAgentVersion(server) {
  if (!server) return;
  const release = state.agentRelease;
  const kind = agentVersionState(server);
  const [label,tone,reason] = {
    new:["未接入","neutral","请使用首次安装命令接入节点。"],
    unknown:["未知版本","neutral","等待节点上报可识别的 Agent 版本后再升级。"],
    pending:["等待验证","neutral","尚未收到已验证的 Agent 发布信息。"],
    legacy:["需迁移","warning"],
    ahead:["节点版本更高","neutral","节点版本高于面板已验证版本，为避免降级，已隐藏升级命令。"],
    current:["版本一致","success"],
    older:["可升级","info"],
  }[kind];
  const legacy = kind === "legacy";
  const secure = location.protocol === "https:";
  const command = legacy ? migrationCommand(release?.migrate,server.id,location.origin) :
    (secure && (kind === "older" || kind === "current") && release?.upgrade) || "";
  const action = legacy ? "迁移" : kind === "current" ? "重装" : "升级";
  const info = reason || (!secure ? "请使用 HTTPS 打开面板后复制命令。" :
    !command ? "暂无可用命令，请在面板偏好中检查更新。" :
    (kind === "current" ? "仅在需要修复时重装同一版本。" : "") +
    action + "会重启 Agent，保留配置和插件授权。请先结束终端和检测任务，再通过独立 SSH 或 VPS 控制台执行。");
  const installed = server.hello?.agent_version;
  const setText = (el,text) => { if (el.textContent !== text) el.textContent = text; };
  setText($("d-agent-installed"),pluginAgentAtLeast(installed,"0.0.0") ? "v"+installed : "—");
  setText($("d-agent-verified"),release ? "v"+release.version : "—");
  setText($("d-agent-state"),label);
  $("d-agent-state").dataset.pill = tone;
  $("d-upgrade-info").classList.toggle("hidden",legacy);
  setText($("d-upgrade-info"),legacy ? "" : info);
  $("d-migration-info").classList.toggle("hidden",!legacy);
  $("d-migration-keep").classList.toggle("hidden",!command);
  $("d-migration-fallback").classList.toggle("hidden",!!command);
  $("d-report-copy").classList.toggle("hidden",!command);
  setText($("d-report-command"),command);
  setText($("d-report-copy").querySelector("[data-copy]"),"复制"+action+"命令");
}

function migrationCommand(template, id, origin) {
  // The two substitutions become shell arguments in a server-provided script.
  if (typeof template !== "string" || template.includes("--upgrade") ||
      !template.includes("__PANEL__") || !template.includes("__NODE__") ||
      typeof id !== "string" || !/^srv_[a-z0-9]+$/.test(id) ||
      !/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/.test(origin)) return "";
  try {
    const url = new URL(origin);
    if (url.origin !== origin || !url.hostname.split(".").every(label =>
        /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return "";
  } catch { return ""; }
  const command = template.replace("__PANEL__",origin).replace("__NODE__",id);
  return /__PANEL__|__NODE__/.test(command) ? "" : command;
}

function openAgentMigration(id) {
  if (legacyAgent(state.servers.get(id))) openAgentVersion(id);
}

function openAgentVersion(id) {
  if (!state.servers.has(id)) return;
  if (state.detailId === id) setDetailTab("settings");
  else openDetail(id,"settings");
  openNodeSection("agent");
  const section = $("d-report-upgrade");
  section.focus({preventScroll:true});
  section.scrollIntoView({block:"nearest"});
}

function showAddInterval() {
  const seconds = addReport.read() ?? state.reportSeconds ?? 5;
  $("add-report-info").textContent = `安装后每 ${seconds} 秒采样一次，支持自适应上报的节点空闲时每 30 秒发送一次。`;
}
function showDefaultInterval() {
  const seconds = defaultReport.read();
  const change = seconds === state.reportSeconds ? "" : "保存后，";
  $("setting-report-status").textContent = change + (seconds == null
    ? "各节点沿用本机配置，新安装的节点默认每 5 秒采样一次。"
    : `单台全天查看总览约上报 ${seconds === 2 ? "43,200" : "17,280"} 次，折合约 ${seconds === 2 ? "2,160" : "864"} 次 DO 请求，仅计算指标消息。`);
}
function syncReporting(reporting, reset = false) {
  if (!reporting) return;
  state.reportSeconds = reporting.seconds;
  defaultReport.sync(state.reportSeconds, reset);
  showDefaultInterval();
  showAddInterval();
}
function clearReportAck(server) {
  server.report_actual = null;
  server.report_adaptive = false;
  server.report_supported = server.report_pending = false;
}
function renderReportStatus(server) {
  if (!server) return;
  installReissue.sync(server);
  nodeReport.sync(server.report_interval);
  const status = $("d-report-status");
  const target = server.report_interval ?? state.reportSeconds;
  $("d-sampling-summary").textContent = server.report_interval != null
    ? server.report_interval + " 秒" : "跟随全局" + (target ? " · " + target + " 秒" : "");
  const oldAgent = server.online && !server.plugins_pending && !server.report_supported;
  const confirmed = server.online && server.report_supported && !server.report_pending &&
    server.report_actual != null && server.report_actual === server.report_effective;
  const selected = nodeReport.read();
  const draft = selected !== (server.report_interval ?? null);
  let message;
  if (!server.online) message = "节点离线，下次连接时同步";
  else if (server.plugins_pending) message = "等待 Agent 上报配置";
  else if (oldAgent) message = "在线切换需升级至 Agent 0.4.0 或以上版本";
  else if (confirmed) message = draft
    ? `当前每 ${server.report_actual} 秒上报`
    : `已生效 · 每 ${server.report_actual} 秒上报`;
  else message = `等待 Agent 确认 · 当前 ${server.report_actual ?? "–"} 秒`;
  if (confirmed && server.report_adaptive)
    message = `基础间隔 ${server.report_actual} 秒 · 总览 ${Math.min(5,server.report_actual)} 秒，详情 ${Math.min(2,server.report_actual)} 秒，空闲 30 秒`;
  if (!confirmed) message = (target == null ? "沿用本机" : `目标 ${target} 秒`) + " · " + message;
  if (draft) {
    const inherited = state.reportSeconds == null ? "沿用本机" : `${state.reportSeconds} 秒`;
    message += selected == null ? ` · 保存后跟随全局（${inherited}）` : ` · 保存后固定为 ${selected} 秒`;
  }
  if (message !== status.textContent) status.textContent = message;
  status.classList.toggle("is-on", !!confirmed && !draft);
  renderAgentVersion(server);
}

$("setting-report-save").onclick = async () => {
  defaultReport.lock(true);
  try {
    const data = await api("/api/settings/reporting", {
      method: "PUT", body: JSON.stringify({ seconds: defaultReport.read() }),
    });
    syncReporting(data, true);
    if (state.ws?.readyState !== WebSocket.OPEN) refreshServers();
    toast("默认采样间隔已保存");
  } catch { toast("保存默认采样间隔失败，请重试"); }
  finally { defaultReport.lock(false); }
};
$("d-report-save").onclick = async () => {
  const server = state.servers.get(state.detailId);
  if (!server) return;
  nodeReport.lock(true);
  try {
    const data = await api(`/api/servers/${encodeURIComponent(server.id)}`, {
      method: "PATCH", body: JSON.stringify({ report_interval: nodeReport.read() }),
    });
    // A WebSocket update with the Agent's ACK may have overtaken this response.
    if (state.servers.get(server.id) === server) upsertServer(data.server);
    if (server.id === state.detailId) renderReportStatus(state.servers.get(server.id));
    toast("节点采样间隔已保存");
  } catch { toast("保存节点采样间隔失败，请重试"); }
  finally { nodeReport.lock(false); }
};

// ---------------------------------------------------------------------------
// Add server / share card
// ---------------------------------------------------------------------------

// Keep the one-time command only in the visible drawer. A late response must
// never repopulate it after navigating away, even if the same node is reopened.
const installReissue = (() => {
  const section = $("d-reissue"), form = $("d-reissue-form"), result = $("d-reissue-result");
  const command = $("d-reissue-command"), error = $("d-reissue-error");
  const generate = $("d-reissue-generate"), plugins = $("d-reissue-plugins");
  let pending;
  function eligible(node) {
    return location.protocol === "https:" && node?.can_reissue_install === true &&
      !node.online && !node.hello && !node.last_seen && !node.latest;
  }
  function clear() {
    pending?.abort();
    pending = null;
    command.textContent = error.textContent = "";
    result.classList.add("hidden");
    form.classList.remove("hidden");
    plugins.checked = false;
    plugins.disabled = generate.disabled = false;
    generate.textContent = "重新生成安装命令";
  }
  function sync(node) {
    const show = eligible(node);
    if (!show && !section.classList.contains("hidden")) clear();
    section.classList.toggle("hidden",!show);
  }
  function active() {
    return state.loggedIn && state.detailTab === "settings" && eligible(state.servers.get(state.detailId));
  }
  generate.onclick = async () => {
    if (!active() || pending || command.textContent) return;
    const node = state.servers.get(state.detailId);
    const allow = plugins.checked;
    if (!await window.confirmAction({
      title:"重新生成安装命令？", subject:node.name + " · " + node.id,
      message:"插件安装授权　" + (allow ? "开启" : "关闭") + "\n\n旧令牌和旧安装命令将立即失效，即使从未使用。新命令含有凭据，仅显示一次，复制后请保密。",
      confirmLabel:"重新生成", danger:true,
    })) return;
    if (!active() || state.detailId !== node.id || plugins.checked !== allow || pending || command.textContent) return;
    const controller = pending = new AbortController();
    error.textContent = "";
    plugins.disabled = generate.disabled = true;
    generate.textContent = "正在生成…";
    try {
      const data = await api(`/api/servers/${encodeURIComponent(node.id)}/reissue-install`, {
        method:"POST",cache:"no-store",redirect:"error",signal:controller.signal,
        body:JSON.stringify({allow_plugin_install:allow}),
      });
      if (controller !== pending || !active() || state.detailId !== node.id) return;
      if (typeof data.command !== "string" || !data.command.trim()) throw new Error("invalid_response");
      command.textContent = data.command;
      form.classList.add("hidden");
      result.classList.remove("hidden");
      result.querySelector("[data-copy]").focus({preventScroll:true});
      result.scrollIntoView({block:"nearest"});
    } catch (e) {
      if (controller !== pending || !active()) return;
      const messages = {
        server_already_used:"此节点已接入过，不能重新生成安装命令。",
        server_not_found:"此节点已删除，请刷新服务器列表。",
        install_conflict:"安装令牌已变更，请先核对是否有人重新生成了命令。",
        invalid_request:"请求无效，请刷新面板后重试。",
        forbidden:"当前请求没有换发权限，请从原面板操作。",
      };
      error.textContent = Object.hasOwn(messages,e.message) ? messages[e.message] :
        "无法确认生成结果，旧令牌可能已失效。请先刷新并核对节点状态。";
      if (["server_already_used","server_not_found"].includes(e.message)) refreshServers();
    } finally {
      if (controller === pending) {
        pending = null;
        plugins.disabled = generate.disabled = false;
        generate.textContent = "重新生成安装命令";
      }
    }
  };
  $("d-reissue-clear").onclick = () => { clear(); generate.focus(); };
  window.addEventListener("pagehide",clear);
  return {sync,clear,active};
})();

let installCmdCopied = false;
async function closePanelModal(id) {
  if (id === "add-modal") {
    if ($("add-create").disabled) return;
    if (!$("add-step2").classList.contains("hidden") && !installCmdCopied) {
      const command = $("install-cmd").textContent;
      if (!await window.confirmAction({
        title:"还没复制安装命令", message:"安装令牌仅显示这一次。关闭后，你将无法再次查看这条命令。",
        confirmLabel:"仍然关闭", danger:true,
      }) || command !== $("install-cmd").textContent) return;
    }
    $("install-cmd").textContent = $("manual-cmd").textContent = "";
  }
  $(id).classList.add("hidden");
}

function openAddModal() {
  installCmdCopied = false;
  addReport.sync(null, true);
  showAddInterval();
  $("add-step1").classList.remove("hidden");
  $("add-step2").classList.add("hidden");
  $("add-error").classList.add("hidden");
  $("add-plugins").checked = location.protocol === "https:";
  $("add-plugin-option").classList.toggle("hidden", !$("add-plugins").checked);
  $("add-name").value = "";
  $("add-group").value = "";
  renewalUI.resetAdd();
  $("add-modal").classList.remove("hidden");
  $("add-name").focus();
}

async function createServer() {
  if ($("add-create").disabled) return;
  const name = $("add-name").value.trim();
  if (!name) { $("add-error").textContent = "请输入服务器名称"; $("add-error").classList.remove("hidden"); return; }
  const renewal = renewalUI.readAdd();
  if (!renewal) return;
  $("add-create").disabled = true;
  $("add-create").textContent = "正在生成安装命令…";
  try {
    const group = $("add-group").value.trim();
    const data = await api("/api/servers", {
      method: "POST", body: JSON.stringify({ name, group, report_interval: addReport.read(),
        allow_plugin_install: $("add-plugins").checked, ...renewal }),
    });
    $("install-cmd").textContent = data.install_command;
    $("manual-cmd").textContent = data.manual_command;
    $("add-step1").classList.add("hidden");
    $("add-step2").classList.remove("hidden");
    upsertServer({
      id: data.id, name: data.name, group: data.group || "", terminal_enabled: false,
      renewal_date: data.renewal_date, renewal_plan: data.renewal_plan,
      report_interval: data.report_interval, report_effective: data.report_effective,
      created_at: data.created_at, last_seen: null, online: false, hello: null, net: null, latest: null,
      can_reissue_install: data.can_reissue_install === true,
    });
    scheduleRender();
  } catch (e) {
    $("add-error").textContent = renewalUI.errorMessage(e.message) || e.message;
    $("add-error").classList.remove("hidden");
  } finally {
    $("add-create").disabled = false;
    $("add-create").textContent = "创建并生成安装命令";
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
  const mark = document.querySelector(".side-brand img");
  if (mark.complete && mark.naturalWidth) ctx.drawImage(mark, L, 63, 42, 42);
  const brandX = L + 55;
  ctx.font = `700 30px ${FONT}`; ctx.fillStyle = INK; ctx.textAlign = "left";
  ctx.fillText("FeatherProbe", brandX, 95);
  const brandW = ctx.measureText("FeatherProbe").width;
  ctx.font = `500 20px ${FONT}`; ctx.fillStyle = MUTED;
  ctx.fillText("羽毛探针", brandX + brandW + 14, 94);

  const online = !!server?.online;
  const statusText = server ? (online ? "在线" : "离线") : "无数据";
  // Exports always have a light background. Read the resolved CSS pair from
  // the canvas so the PNG uses the same colors even in the dark workspace.
  canvas.dataset.pill = server ? (online ? "success" : "danger") : "neutral";
  const pill = getComputedStyle(canvas);
  ctx.font = `600 20px ${FONT}`;
  const pillText = `${statusText} · ${timeText}`;
  const pillW = ctx.measureText(pillText).width + 52;
  roundRect(ctx, R - pillW, 62, pillW, 44, 22);
  ctx.fillStyle = pill.backgroundColor; ctx.fill();
  ctx.beginPath(); ctx.arc(R - pillW + 24, 84, 7, 0, Math.PI * 2);
  ctx.fillStyle = pill.color; ctx.fill();
  if (online) {
    ctx.beginPath(); ctx.arc(R - pillW + 24, 84, 12, 0, Math.PI * 2);
    ctx.save();
    ctx.strokeStyle = pill.color; ctx.globalAlpha = .35; ctx.lineWidth = 3; ctx.stroke();
    ctx.restore();
  }
  ctx.fillStyle = pill.color;
  ctx.fillText(pillText, R - pillW + 42, 92);

  ctx.fillStyle = LINE; ctx.fillRect(L, 126, R - L, 1);

  if (!server) {
    ctx.font = `400 28px ${FONT}`; ctx.fillStyle = MUTED;
    ctx.fillText("暂无服务器数据", L, 220);
    ctx.font = `400 20px ${FONT}`; ctx.fillStyle = FAINT;
    ctx.fillText(`FeatherProbe · 生成于 ${timeText}`, L, 586);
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
  canvas.dataset.pill = healthState(score);
  ctx.fillStyle = pill.backgroundColor; ctx.fill();
  ctx.strokeStyle = LINE; ctx.lineWidth = 1; ctx.stroke();
  ctx.textAlign = "center";
  ctx.font = `800 54px ${FONT}`; ctx.fillStyle = pill.color;
  ctx.fillText(score ?? "–", boxX + boxW / 2, boxY + 58);
  ctx.font = `400 19px ${FONT}`; ctx.fillStyle = MUTED;
  ctx.fillText("健康分", boxX + boxW / 2, boxY + 84);
  ctx.textAlign = "left";

  // --- metric bars: label | bar | percent + usage (right aligned) ---
  const rows = [
    ["CPU", m.cpu_pct || 0,
      Number.isFinite(m.cpu_pct) ? `${m.cpu_pct.toFixed(0)}%${server.hello?.cpu_cores ? ` · ${server.hello.cpu_cores} 核` : ""}` : "–",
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
  ctx.fillText(`FeatherProbe · 生成于 ${timeText}`, L, 586);
  ctx.textAlign = "right";
  ctx.fillText("轻量部署，随时掌握服务器状态。", R, 586);
  ctx.textAlign = "left";
}


function openShareModal(preselectId) {
  const select = $("share-select");
  const names = new Set(), duplicates = new Set();
  for (const {name} of state.servers.values()) {
    if (names.has(name)) duplicates.add(name);
    names.add(name);
  }
  select.innerHTML = [...state.servers.values()]
    .map((s) => `<option value="${esc(s.id)}">${esc(duplicates.has(s.name) ? s.id + " · " + s.name : s.name)}</option>`).join("");
  if (preselectId) select.value = preselectId;
  $("rs-manage").disabled = !select.value;
  $("share-hide").checked = localStorage.getItem("np-share-hide") !== "0";
  $("share-modal").classList.remove("hidden");
  drawShareCard();
}

// ---------------------------------------------------------------------------
// Login / boot / events
// ---------------------------------------------------------------------------

function showLogin(telegramEnabled, expired = false) {
  if ($("action-confirm").open) $("action-confirm").close();
  setupUI.stop();
  loginGeneration++;
  state.loggedIn = false;
  reportSharing.close();
  nodeBriefs.close();
  healthUI.close();
  projectUI.stop();
  pluginUpdates.stop();
  dashboard.stop();
  clearTimeout(toast._t);
  $("toast").classList.add("hidden");
  state.ws?.close();
  state.ws = null;
  state.wsRetryMs = 1000;
  $("term-auth").close();
  $("term-auth-form").reset();
  for (const modal of document.querySelectorAll(".modal")) modal.classList.add("hidden");
  clearPreferences();
  for (const tab of termTabs.values()) {
    tab.closed = true;
    tab.inputQueue = "";
    tab.instance?.dispose();
    tab.pane.remove();
  }
  termTabs.clear();
  termSeqByServer.clear();
  activeTermId = null;
  closeTermDock();
  renderTermTabs();
  if (state.detailId) closeDetail();
  $("plugin-confirm").close("cancel");
  if (state.view !== "overview") { showView("overview"); setNavActive("overview"); }
  if (typeof checkup !== "undefined") checkup.clear();
  pluginChanges.clear();
  pluginDirectory.clear();
  previousPlugins.clear();
  pluginListings = null;
  pluginListingStatus = supportedPlugins = undefined;
  catalogRequest = null;
  dismissPluginMenu();
  state.servers.clear();
  $("d-sub").removeAttribute("title");
  $("d-name").removeAttribute("title");
  $("d-rename").defaultValue = $("d-group").defaultValue = "";
  renewalUI.resetAdd();
  renewalUI.setChannels(null);
  state.agentRelease = null;
  state.alerts = [];
  state.detailHistory = [];
  state.activeAlertCount = state.lastUpdate = state.reportSeconds = null;
  state.filter = "all";
  setPanelPaused(false);
  detailChart?.destroy();
  detailChart = null;
  lastTrendPoint = null;
  for (const id of ["toast","install-cmd","manual-cmd","share-select","term-auth-name","term-auth-id",
    "d-name","d-sub","d-system-summary","d-next-renewal","d-access-summary","d-sampling-summary","d-health","d-metrics","d-chart-tooltip","d-sysinfo","d-alerts-list","d-plugin-panel",
    "d-term-sessions","plugin-confirm-node","alert-webhook-state"]) $(id).replaceChildren();
  delete $("d-plugin-panel").dataset.key;
  for (const id of ["d-rename","d-group","add-name","add-group","search"]) $(id).value = "";
  const canvas = $("share-canvas");
  canvas.getContext("2d")?.clearRect(0,0,canvas.width,canvas.height);
  renderAlerts();
  render();
  setMobileSidebar(false);
  telegramUI.login(telegramEnabled);
  if (expired) {
    $("login-error").textContent = "当前登录已失效，请重新登录。";
    $("login-error").classList.remove("hidden");
  }
  $("login-view").classList.remove("hidden");
  $("app-view").classList.add("hidden");
}
// A notification fragment identifies a private job. Resolve only after
// login and strip it before navigation. A missing job never falls back
// to the most recent report, which might belong to another measurement.
let noticeSequence = 0;
async function openPluginNotice(ready) {
  const ref = /^#plugin-report=([a-f0-9-]{36})$/.exec(location.hash)?.[1];
  if (!state.loggedIn || !ref) return;
  const generation = loginGeneration, seq = ++noticeSequence;
  history.replaceState(history.state,"",location.pathname + location.search);
  const current = () => state.loggedIn && generation===loginGeneration && seq===noticeSequence;
  try {
    const [notice] = await Promise.all([api("/api/plugin-notices/"+ref,{cache:"no-store"}),ready]);
    if (!current()) return;
    const {server_id,plugin,run_id} = notice;
    if (!state.servers.has(server_id) || !validPluginID(plugin) || !/^[0-9a-f-]{36}$/.test(run_id))
      throw Error("run_not_found");
    openPluginRunner(server_id,plugin,false,run_id);
  } catch (error) {
    if (current()) toast(error.message==="run_not_found"?"这份插件报告已过期或版本已变化":"插件报告读取失败，请重新打开通知链接");
  }
}
window.addEventListener("hashchange",()=>openPluginNotice());

function applyEntryView() {
  const view = new URLSearchParams(location.search).get("view");
  if (view === "wall") showView("wall");
  else if (view === "servers") document.querySelector('[data-nav="servers"]')?.click();
  else showView(state.view || "overview");
}

function showApp() {
  telegramUI.stop();
  $("login-password").type = "password";
  if (state.loggedIn) return;
  state.loggedIn = true;
  projectUI.load();
  dashboard.start();
  pluginUpdates.start();
  pluginCatalog().catch(() => toast("插件目录加载失败，可前往插件商店重试"));
  $("login-view").classList.add("hidden");
  $("app-view").classList.remove("hidden");
  openPluginNotice(refreshServers());
  loadAlerts();
  connectWs();
  applyEntryView();
  if (usageReturn) {
    prefReturnFocus = document.querySelector('[data-nav="settings"]');
    preferences.classList.remove("hidden");
    choosePreferences("usage");
    usageFeedback(usageReturn);
    usageReturn = null;
  }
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
    $("login-form").reset();
    showApp();
  } catch (err) {
    if (err.message === "totp_required") {
      $("login-totp-wrap").classList.remove("hidden");
      $("login-error").textContent = "已开启两步验证，请输入 Authenticator 6 位验证码";
      $("login-totp").focus();
    } else {
      $("login-error").textContent = err.message === "rate_limited" ? "登录尝试过于频繁，请稍后重试"
        : err.message === "server not configured" ? "面板登录配置不完整，请联系部署者检查 Worker 运行时密钥。"
        : err.message === "invalid password" ? "口令不正确"
        : err.message === "invalid totp code" ? "验证码不正确或已使用，请等新码再试" : err.message;
    }
    $("login-error").classList.remove("hidden");
  } finally {
    btn.disabled = false; btn.textContent = "登录";
  }
});
$("logout-btn").addEventListener("click", async () => {
  state.loggedIn = false;
  await api("/api/logout", { method: "POST", body: "{}" }).catch(() => {});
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
$("wall-exit").addEventListener("click", () => {
  const url = new URL(location.href);
  url.searchParams.set("view", "servers");
  history.replaceState(null, "", url);
  document.querySelector('[data-nav="servers"]')?.click();
});
$("pause-btn").addEventListener("click", () => {
  setPanelPaused(!state.paused);
  if (!state.paused) render();
  toast(state.paused ? "已暂停面板刷新（终端不受影响）" : "已恢复刷新");
});
function setPanelPaused(paused) {
  state.paused = paused;
  queueMetricView();
  document.body.classList.toggle("paused", state.paused);
  $("pause-btn").setAttribute("aria-pressed", String(state.paused));
  $("pause-btn").textContent = state.paused ? "▶ 继续刷新" : "❚❚ 暂停刷新";
}
function setWorkspaceTrail(parent, current, back) {
  const root = $("np-trail");
  root.innerHTML = (back ? `<button type="button">${esc(parent)}</button>` : `<span>${esc(parent)}</span>`)
    + pluginIcon("chevron-right",14) + `<b>${esc(current)}</b>`;
  if (back) root.firstChild.onclick = back;
}
function setMobileSidebar(open) {
  document.body.classList.toggle("np-drawer",open);
  $("np-toggle").setAttribute("aria-expanded",String(innerWidth <= 860 ? open : !document.body.classList.contains("np-mini")));
  document.querySelector(".main").inert = open;
  if (open) $("sidebar").querySelector(".nav-item.active")?.focus();
}
function renderSidebar(servers, online) {
  $("np-nodes").textContent = online + " / " + servers.length;
  $("np-online").max = servers.length || 1;
  $("np-online").value = online;
  const box = $("side-shortcuts");
  const html = servers.length ? '<p class="nav-sec">快速访问</p>' + servers.slice(0,3).map(s =>
    `<button type="button" data-quick="${esc(s.id)}" title="查看 ${esc(s.name)} 的概览" aria-controls="drawer"><span>${esc(countryFlag(s.net?.country)) || pluginIcon("server",16)}</span>
      <b>${esc(s.name)}</b><i class="dot ${nodeDot(s)}"></i></button>`).join("") : "";
  if (html !== box.dataset.key) {
    box.dataset.key = html;
    box.innerHTML = html;
  }
}
function applyWorkspaceTheme(dark) {
  document.documentElement.classList.toggle("dark",dark);
  $("np-theme").innerHTML = pluginIcon(dark?"sun":"moon",17);
  $("np-theme").title = dark ? "切换浅色模式" : "切换深色模式";
}
$("np-theme").onclick = () => {
  const dark = !document.documentElement.classList.contains("dark");
  applyWorkspaceTheme(dark);
  try { localStorage.setItem("np-theme",dark?"dark":"light"); }
  catch { /* Keep the current page usable when preference storage is blocked. */ }
};
$("side-shortcuts").onclick = e => {
  const id = e.target.closest("[data-quick]")?.dataset.quick;
  if (!id) return;
  setMobileSidebar(false);
  openDetail(id);
};
$("np-scrim").onclick = () => setMobileSidebar(false);
$("np-toggle").innerHTML = pluginIcon("panel-left");
$("np-toggle").onclick = () => {
  if (innerWidth <= 860) return setMobileSidebar(true);
  document.body.classList.toggle("np-mini");
  setMobileSidebar(false);
  requestAnimationFrame(syncSparks);
};
window.matchMedia("(max-width:860px)").addEventListener("change",() => setMobileSidebar(false));
document.querySelectorAll("#sidebar [data-nav]").forEach(b => {
  b.title = b.firstElementChild.nextSibling.textContent;
  b.setAttribute("aria-label",b.title);
});
$("logout-btn").insertAdjacentHTML("afterbegin",pluginIcon("log-out",17));
applyWorkspaceTheme(document.documentElement.classList.contains("dark"));
setWorkspaceTrail("工作空间","仪表盘");
setMobileSidebar(false);


function setNavActive(name) {
  document.querySelectorAll("[data-nav]").forEach((el) =>
    el.classList.toggle("active", el.dataset.nav === name));
}
document.querySelectorAll("[data-nav]").forEach((el) =>
  el.addEventListener("click", () => {
    setMobileSidebar(false);
    const nav = el.dataset.nav;
    if (nav === "overview" || nav === "servers") {
      if (state.view === "runner" && runnerVisit?.view === nav && !runnerReturnsToDrawer()) return returnToServers();
      dashboard.clearRegion(); state.filter = "all"; setNavActive(nav); showView(nav); render();
      window.scrollTo(0,0);
    } else if (nav === "plugins" || nav === "alerts" || nav === "audit") {
      setNavActive(nav); showView(nav);
      window.scrollTo(0,0);
    } else if (nav === "terminal") {
      if ($("term-dock").classList.contains("hidden")) openTermDock(); else closeTermDock();
    } else if (nav === "share") {
      openShareModal();
    } else if (nav === "settings") {
      prefReturnFocus = el;
      $("settings-modal").classList.remove("hidden");
      choosePreferences("telegram");
    }
  }));
$("setting-share-hide").addEventListener("change", (e) =>
  localStorage.setItem("np-share-hide", e.target.checked ? "1" : "0"));
$("settings-logout").addEventListener("click", () => $("logout-btn").click());
$("grid").addEventListener("click", (e) => {
  const card = e.target.closest("[data-id]");
  if (e.target.closest("[data-health-id]")) return;
  if (e.target.closest("[data-node-plugin]")) handleAvatarClick(e);
  else if (card && e.target.closest(".renewal-chip")) renewalUI.edit(card.dataset.id);
  else if (card) openDetail(card.dataset.id);
});
$("d-health").onclick = e => healthUI.open(state.servers.get(state.detailId), e.currentTarget);
for (const id of ["grid","wall-grid"]) $(id).addEventListener("click", e => {
  const button = e.target.closest("[data-health-id]");
  if (button) healthUI.open(state.servers.get(button.dataset.healthId),button);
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
  if (e.key !== "Escape" || document.querySelector("dialog[open]") || dismissPluginMenu(true)) return;
  if (document.body.classList.contains("np-drawer")) { setMobileSidebar(false); return; }
  for (const id of ["settings-modal", "share-modal", "add-modal"]) {
    if (!$(id).classList.contains("hidden")) {
      // Do not let this Escape also dismiss the confirmation it just opened.
      e.preventDefault();
      closePanelModal(id);
      return;
    }
  }
  if (state.detailId) { closeDetail(); return; }
  if (!$("term-dock").classList.contains("hidden")) closeTermDock();
});
document.querySelectorAll(".modal").forEach((modal) =>
  modal.addEventListener("click", (e) => { if (e.target === modal) closePanelModal(modal.id); }));
$("grid").addEventListener("keydown", (e) => {
  if (e.target.closest("button")) return;
  const card = e.target.closest("[data-id]");
  if (card && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openDetail(card.dataset.id); }
});
$("clear-search").addEventListener("click", () => {
  dashboard.clearRegion(); $("search").value = ""; state.filter = "all"; setNavActive("servers"); showView("servers"); render();
});

$("add-btn").addEventListener("click", openAddModal);
$("empty-add-btn").addEventListener("click", openAddModal);
$("add-create").addEventListener("click", createServer);
$("add-name").addEventListener("keydown", (e) => { if (e.key === "Enter") createServer(); });
$("d-share-btn").addEventListener("click", () => openShareModal(state.detailId));
$("share-select").addEventListener("change", drawShareCard);
$("rs-manage").addEventListener("click", () => reportSharing.open($("share-select").value));
$("share-hide").addEventListener("change", drawShareCard);
$("share-download").addEventListener("click", async () => {
  await document.querySelector(".side-brand img").decode().catch(() => {});
  drawShareCard();
  const a = document.createElement("a");
  a.download = `featherprobe-share-${Date.now()}.png`;
  a.href = $("share-canvas").toDataURL("image/png");
  a.click();
});
document.querySelectorAll("[data-close]").forEach((btn) =>
  btn.addEventListener("click", () => closePanelModal(btn.dataset.close)));
document.querySelectorAll("[data-copy]").forEach((btn) =>
  btn.addEventListener("click", async () => {
    if (btn.dataset.copy === "d-reissue-command" && !installReissue.active()) return;
    if (btn.dataset.copy === "d-uninstall-command" && !window.serverRemoval?.canCopy()) return;
    const text = $(btn.dataset.copy).textContent;
    if (!text) return;
    if (btn.dataset.copy === "d-report-command") {
      // A fresh inventory may have arrived during the dashboard render delay.
      const node = state.servers.get(state.detailId);
      if (!node || state.detailTab !== "settings") return;
      const action = btn.textContent;
      renderAgentVersion(node);
      if (text !== $("d-report-command").textContent || action !== btn.textContent)
        return toast("Agent 版本已变化，请重新核对节点");
    }
    try {
      await navigator.clipboard.writeText(text);
      if (text && text === $(btn.dataset.copy).textContent && ["install-cmd", "manual-cmd"].includes(btn.dataset.copy))
        installCmdCopied = true;
      toast("已复制");
    }
    catch { toast("复制失败，请手动选中复制"); }
  }));

document.querySelectorAll(".d-term-toggle").forEach((toggleEl) =>
  toggleEl.addEventListener("change", async (e) => {
  const server = state.servers.get(state.detailId);
  if (!server) return;
  const enable = e.target.checked;
  const toggles = document.querySelectorAll(".d-term-toggle");
  for (const el of toggles) { el.disabled = true; el.checked = !!server.terminal_enabled; }
  try {
    if (enable) {
      if (!await authorizeTerminal(server, true)) return;
    } else {
      const data = await api(`/api/servers/${encodeURIComponent(server.id)}`, {
        method: "PATCH", body: JSON.stringify({ terminal_enabled: false }),
      });
      upsertServer(data.server);
      scheduleRender();
      toast("终端权限已关闭");
    }
  } catch { toast("终端权限更新失败"); }
  finally {
    for (const el of toggles) {
      el.disabled = false;
      el.checked = !!state.servers.get(state.detailId)?.terminal_enabled;
    }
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



$("alert-filter-pills").addEventListener("click", (e) => {
  const pill = e.target.closest("[data-alert-filter]");
  if (!pill) return;
  state.alertFilter = pill.dataset.alertFilter;
  renderAlerts();
});
nodeBriefs.bind();
$("alerts-refresh").addEventListener("click", loadAlerts);
$("alerts-list").addEventListener("click", (e) => {
  if (e.target.closest("button")) return;
  const card = e.target.closest("[data-alert-server]");
  if (!card || !state.servers.has(card.dataset.alertServer)) return;
  // Keep the incident list and its current filter behind the drawer.
  openDetail(card.dataset.alertServer, "alerts");
});
$("alerts-list").addEventListener("keydown", (e) => {
  if (e.target.closest("button")) return;
  const card = e.target.closest("[data-alert-server]");
  if (card && (e.key === "Enter" || e.key === " ")) {
    e.preventDefault();
    card.click();
  }
});
setInterval(() => {
  if (state.view !== "alerts" && !(state.detailId && state.detailTab === "alerts")) return;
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

const preferences = $("settings-modal");
const wallPreferences = createWallPreferences({ api, state });
const prefTabs = [...preferences.querySelectorAll("[data-settings-tab]")];
let prefLoad, currentPref, prefReturnFocus;
function clearTotpForm() {
  $("totp-secret").textContent = "";
  $("totp-qr").replaceChildren();
  for (const id of ["totp-enable-code","totp-setup-password","totp-disable-password","totp-disable-code"]) {
    $(id).value = "";
  }
  $("totp-setup-area").classList.add("hidden");
}
function clearPreferences() {
  prefLoad?.abort();
  prefLoad = null;
  wallPreferences.clear();
  clearTimeout(usageTimer);
  usageDay = "today";
  $("usage-rows").replaceChildren();
  $("usage-stamp").textContent = "";
  $("usage-target").replaceChildren();
  $("usage-feedback").textContent = "";
  usageConsent.close();
  usageConsentMode = null;
  usageBridge = false;
  setUsageBridgePending(false);
  showUsageManual(false);
  for (const id of ["days","refresh","table","note","error","connect","picker","connection","manual-status"])
    $("usage-" + id).classList.add("hidden");
  telegramUI.clearSettings();
  clearTotpForm();
  $("alert-form").reset();
  $("alert-result").textContent = "";
}
new MutationObserver(() => {
  if (!preferences.classList.contains("hidden")) return;
  clearPreferences();
  currentPref = null;
  if (state.loggedIn && state.view === "audit") auditUI.refreshDevices();
  if (state.loggedIn) prefReturnFocus?.focus({preventScroll:true});
}).observe(preferences, { attributes:true, attributeFilter:["class"] });

function choosePreferences(name) {
  if (currentPref === name) return;
  currentPref = name;
  clearPreferences();
  for (const tab of prefTabs) {
    const selected = tab.dataset.settingsTab === name;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
    $(tab.getAttribute("aria-controls")).classList.toggle("hidden",!selected);
  }
  preferences.querySelector(".pref-body").scrollTop = 0;
  $("settings-tab-" + name).focus({preventScroll:true});
  loadSettings();
}
for (const tab of prefTabs) tab.onclick = () => choosePreferences(tab.dataset.settingsTab);
preferences.querySelectorAll("[data-go-settings]").forEach(button =>
  button.onclick = () => choosePreferences(button.dataset.goSettings));
$("pref-tabs").onkeydown = event => {
  let index = prefTabs.indexOf(event.target);
  if (index < 0) return;
  switch (event.key) {
    case "ArrowLeft": case "ArrowUp": index--; break;
    case "ArrowRight": case "ArrowDown": index++; break;
    case "Home": index = 0; break;
    case "End": index = prefTabs.length - 1; break;
    default: return;
  }
  event.preventDefault();
  prefTabs[(index + prefTabs.length) % prefTabs.length].click();
};
preferences.addEventListener("keydown", event => {
  if (event.key !== "Tab") return;
  const controls = [...preferences.querySelectorAll("a[href],button,input,select")].filter(
    e => !e.disabled && e.tabIndex >= 0 && e.getClientRects().length);
  if (event.shiftKey && document.activeElement === controls[0]) {
    event.preventDefault(); controls.at(-1).focus();
  } else if (!event.shiftKey && document.activeElement === controls.at(-1)) {
    event.preventDefault(); controls[0].focus();
  }
});

// Analytics is fetched only while the authenticated usage tab is open.
const usageDays = [...preferences.querySelectorAll("[data-usage-day]")];
const usageConsent = $("usage-consent");
const USAGE_CONSENT = "usage-v1";
const USAGE_RELAY = "https://console.featherprobe.com";
let usageBridge = false, usageBridgePending = false;
let usageConsentMode = null;
let usageDay = "today", usageTimer;
// The callback marker is a navigation hint, never evidence of authorization.
let usageReturn = /^#cf-usage=(connected|select|cancelled|expired|failed|denied|no_hub|forbidden|revoked_incomplete)$/.exec(location.hash)?.[1];
if (usageReturn) history.replaceState(history.state, "", location.pathname + location.search);
function usageFeedback(result) {
  $("usage-feedback").textContent = {
    connected: "", select: "", cancelled: "已取消连接。",
    expired: "授权请求已过期，请重新连接。", failed: "未能完成授权，请重新连接。",
    denied: "未允许访问 Cloudflare，可以稍后再连接。",
    no_hub: "未找到此面板的 Hub，请确认授权账号和 Worker 绑定后重试。",
    forbidden: "权限不足，请检查账号分析、账号设置和 Workers 元数据的读取权限。",
    consent_required: "授权方式已变更，请刷新页面并重新核对权限。",
    popup_blocked: "无法打开授权页，请允许此面板打开弹窗后重试，或改用手动配置。",
    popup_closed: "授权页已关闭。你可以重新打开授权页或使用手动配置。",
    popup_timeout: "连接官方授权页超时，请检查网络后重试，或改用手动配置。",
    disconnected: "已断开连接。",
    revoked_incomplete: "未能确认撤销授权，请在 Cloudflare 个人资料中检查并撤销此应用的权限。",
  }[result] || "";
}

const usageActions = preferences.querySelectorAll("#settings-usage :is(button, select)");
function setUsageBusy(busy) {
  for (const control of usageActions) control.disabled = busy;
}
const usageCheckLabel = document.createElement("span");
usageCheckLabel.textContent = "检查连接";
usageCheckLabel.className = "hidden";
$("usage-refresh").append(usageCheckLabel);
function setUsageBridgePending(pending) {
  usageBridgePending = pending;
  const refresh = $("usage-refresh");
  refresh.setAttribute("aria-label", pending ? "检查连接" : "刷新用量");
  refresh.title = pending ? "检查连接" : "刷新用量，每 3 分钟更新一次";
  refresh.style.width = pending ? "5em" : "";
  refresh.querySelector("svg").classList.toggle("hidden", pending);
  usageCheckLabel.classList.toggle("hidden", !pending);
  if (pending) {
    refresh.classList.remove("hidden");
    $("usage-start-label").textContent = "重新打开授权页";
    $("usage-feedback").textContent = "请在新页面核对面板域名并完成授权。完成后该页面会返回面板，也可在这里点「检查连接」。";
  }
}

// Open synchronously from the consent click. The official page receives only
// the public PKCE challenge and state. It never receives the verifier.
function startUsageBridge(request, signal) {
  const nonce = [...crypto.getRandomValues(new Uint8Array(16))]
    .map(byte => byte.toString(16).padStart(2,"0")).join("");
  let popup;
  try { popup = window.open(USAGE_RELAY + "/api/cloudflare/oauth/connect#" + nonce, "_blank"); }
  catch { throw Error("popup_blocked"); }
  if (!popup || popup.closed) throw Error("popup_blocked");

  return new Promise((resolve, reject) => {
    const handoff = new AbortController();
    const until = Date.now() + 15_000;
    let message;
    function finish(error) {
      if (handoff.signal.aborted) return;
      clearInterval(retry);
      clearTimeout(timeout);
      handoff.abort();
      if (!error) return resolve();
      try { popup.close(); } catch { /* A cross-origin window may already have detached. */ }
      reject(error);
    }
    function send() {
      if (popup.closed) return finish(Error("popup_closed"));
      if (Date.now() >= until) return finish(Error("popup_timeout"));
      if (message) popup.postMessage(message, USAGE_RELAY);
    }
    const retry = setInterval(send, 300);
    const timeout = setTimeout(() => finish(Error("popup_timeout")), 15_000);
    const cancel = () => finish(Error("cancelled"));
    signal.addEventListener("abort", cancel, {signal:handoff.signal});
    window.addEventListener("pagehide", cancel, {signal:handoff.signal});
    window.addEventListener("message", e => {
      if (!message || e.origin !== USAGE_RELAY || e.source !== popup ||
          e.data?.type !== "fp-usage-ready" || e.data.nonce !== nonce) return;
      finish(Date.now() >= until ? Error("popup_timeout") : null);
    }, {signal:handoff.signal});
    request(handoff.signal).then(({bridge}) => {
      if (handoff.signal.aborted) return;
      if (![bridge?.state,bridge?.challenge].every(s => typeof s === "string" && /^[A-Za-z0-9_-]{43}$/.test(s)))
        throw Error("invalid_authorization");
      message = {type:"fp-usage-start",nonce,state:bridge.state,challenge:bridge.challenge};
      send();
    }).catch(finish);
  });
}
async function usageAction(action, body = {}) {
  const {signal} = prefLoad;
  clearTimeout(usageTimer);
  setUsageBusy(true);
  $("usage-feedback").textContent = "正在处理…";
  try {
    const request = signal => api("/api/settings/usage/oauth/" + action, {
      method: "POST", body: JSON.stringify(body), signal, redirect: "error",
    });
    if (action === "start" && body.bridge === true) {
      await startUsageBridge(request, signal);
      if (!signal.aborted) setUsageBridgePending(true);
      return;
    }
    const data = await request(signal);
    if (signal.aborted) return;
    if (action === "start") {
      const url = new URL(data.url);
      if (url.origin !== "https://dash.cloudflare.com" || url.pathname !== "/oauth2/auth" ||
          url.username || url.password || url.hash || !url.search) throw Error("invalid_authorization");
      $("usage-feedback").textContent = "";
      location.assign(url.href);
      return;
    }
    if (data.ok !== true) throw Error("failed");
    usageFeedback(data.revoked === false ? "revoked_incomplete" :
      action === "disconnect" ? "disconnected" : action === "cancel" ? "cancelled" : "connected");
  } catch (error) {
    if (signal.aborted) return;
    if (error.message === "cancelled") { usageFeedback("cancelled"); return; }
    if (["popup_blocked","popup_closed","popup_timeout"].includes(error.message)) {
      usageFeedback(error.message);
      return;
    }
    if (["expired","no_hub","forbidden","denied","revoked_incomplete","consent_required"].includes(error.message)) usageFeedback(error.message);
    else if (error.message === "rate_limited") $("usage-feedback").textContent = "操作过于频繁，请稍后重试。";
    else $("usage-feedback").textContent = "操作未完成，请确认连接状态后重试。";
  } finally {
    if (!signal.aborted) setUsageBusy(false);
  }
  if (!signal.aborted) loadSettings();
}
function showUsageManual(open) {
  const toggle = $("usage-manual-toggle");
  toggle.setAttribute("aria-expanded", String(open));
  toggle.querySelector("span").textContent = open ? "收起配置步骤" : "查看配置步骤";
  $("usage-manual-steps").classList.toggle("hidden", !open);
  if (open) {
    $("usage-manual-steps").focus({preventScroll:true});
    $("usage-manual-steps").scrollIntoView({block:"start"});
  }
}
$("usage-manual-toggle").onclick = () => showUsageManual($("usage-manual-steps").classList.contains("hidden"));
$("usage-recheck").onclick = async () => {
  const pending = loadSettings(), {signal} = prefLoad;
  await pending;
  if (signal.aborted) return;
  if (!$("usage-connect").classList.contains("hidden") && $("usage-connection").classList.contains("hidden")) {
    $("usage-stamp").textContent = "仍未连接，请核对四项配置并确认已部署。";
  }
  $("usage-stamp").scrollIntoView({block:"nearest"});
};
$("usage-skip").onclick = () => closePanelModal("settings-modal");
$("usage-start").onclick = () => {
  if (!usageConsentMode || currentPref !== "usage" || usageConsent.open) return;
  $("usage-consent-host").textContent = location.host;
  const transfer = usageConsentMode === "relay"
    ? "FeatherProbe 官方回调将收到一次性授权码和随机校验值，网络服务可见来源 IP。官方回调不保存授权码。"
    : "授权结果直接返回当前面板，不经过 FeatherProbe 官方回调。";
  const storage = location.hostname === "demo.featherprobe.com"
    ? "令牌由官方运营的演示站加密保存。请勿在此绑定个人或生产账号。"
    : "令牌由当前面板加密保存。请只在你自己管理的面板上授权。";
  const next = usageBridge ? "请在官方新窗口核对面板域名，再确认应用为 FeatherProbe Usage Connect。域名仅在浏览器内用于本次回跳。" : "";
  $("usage-privacy-link").classList.toggle("hidden", !usageBridge);
  $("usage-recipient").textContent = transfer + storage + next;
  usageConsent.showModal();
};
$("usage-consent-cancel").onclick = () => usageConsent.close();
$("usage-consent-manual").onclick = () => {
  usageConsent.close();
  showUsageManual(true);
};
$("usage-consent-submit").onclick = () => {
  if (!usageConsent.open || !usageConsentMode || currentPref !== "usage") return;
  usageConsent.close();
  usageAction("start", {consent:USAGE_CONSENT, mode:usageConsentMode, ...(usageBridge ? {bridge:true} : {})});
};
$("usage-cancel").onclick = () => usageAction("cancel");
$("usage-disconnect").onclick = async () => {
  if (await window.confirmAction({
    title:"断开 Cloudflare 连接？", message:"撤销授权后，面板将停止通过此授权读取用量。服务器监控不受影响。",
    confirmLabel:"撤销授权", danger:true,
  }) && currentPref === "usage" && state.loggedIn && !$("usage-disconnect").disabled)
    usageAction("disconnect");
};
$("usage-picker").onsubmit = event => {
  event.preventDefault();
  usageAction("select", {id: $("usage-target").value});
};

function paintUsageConnection(data) {
  const {enabled, connected, choices = [], reauthorize, mode, consent, bridge = false} = data.oauth || {};
  const pick = data.status === "select_required";
  const waiting = pick && !choices.length;
  const offer = !pick && (data.status === "unconfigured" || reauthorize);
  $("usage-connect").classList.toggle("hidden", !offer);
  // Only offer consent when this version can describe the exact callback path.
  const knownRoute = bridge === false || (bridge === true && mode === "relay");
  usageConsentMode = offer && enabled === true && consent === USAGE_CONSENT && knownRoute &&
    (mode === "direct" || mode === "relay") ? mode : null;
  usageBridge = !!usageConsentMode && bridge === true;
  if (usageBridgePending && !usageBridge) {
    setUsageBridgePending(false);
    $("usage-feedback").textContent = "";
  }
  $("usage-start").classList.toggle("hidden", !usageConsentMode);
  $("usage-auto-hint").textContent = usageConsentMode
    ? "经你确认后申请三项只读权限，自动识别 Worker 和 Hub。授权可随时撤销。"
    : enabled ? "授权说明已更新，请刷新页面。也可使用手动配置。"
      : "此面板暂未开启自动授权。可直接手动配置，无需创建 OAuth 应用。";
  $("usage-manual-warning").classList.toggle("hidden", !connected);
  $("usage-manual-status").classList.toggle("hidden", !data.worker || !!enabled || !!connected || offer || pick);
  if (!offer) showUsageManual(false);
  $("usage-start-label").textContent = usageBridgePending ? "重新打开授权页" : reauthorize ? "重新连接 Cloudflare" : "连接 Cloudflare";
  $("usage-connect-title").textContent = reauthorize ? "请重新授权或改用手动配置" : "选择配置方式";
  $("usage-picker").classList.toggle("hidden", !pick || waiting);
  const select = $("usage-target");
  select.replaceChildren();
  if (pick && !waiting) {
    select.add(new Option("请选择 Worker", ""));
    for (const item of choices) select.add(new Option(item.label, item.id));
  }
  $("usage-connection").classList.toggle("hidden", !connected || pick);
  const badge = $("usage-connection").querySelector(".pref-flag");
  badge.textContent = reauthorize ? "需重新授权" : "已连接 · 只读";
  badge.classList.toggle("is-on", !reauthorize);
  $("usage-days").classList.toggle("hidden", offer || pick);
  $("usage-refresh").classList.toggle("hidden", (offer && !usageBridgePending) || (pick && !waiting));
  if (waiting) $("usage-stamp").textContent = "请在发起授权的浏览器中选择面板，完成后刷新。";
  else if (offer || pick) $("usage-stamp").textContent = pick ? "等待选择面板" : reauthorize ? "授权已失效" : "可选 · 未连接";
  if (data.oauth?.revoked === false) usageFeedback("revoked_incomplete");
  return offer || pick;
}
for (const button of usageDays) button.onclick = () => {
  if (usageDay === button.dataset.usageDay) return;
  usageDay = button.dataset.usageDay;
  $("usage-rows").replaceChildren();
  loadSettings();
};
$("usage-refresh").onclick = () => loadSettings();

function usageValue(key, value) {
  if (key === "storage") {
    const unit = value < 1000 ? 0 : Math.min(3, Math.floor(Math.log10(value) / 3));
    return Number((value / 1000 ** unit).toFixed(2)) + " " + ["B","KB","MB","GB"][unit];
  }
  if (key === "duration" && value > 0 && value < 0.01) return "<0.01";
  return value.toLocaleString("en-US", {maximumFractionDigits:2});
}
function usageCell(key, value, limit) {
  if (!Number.isFinite(value)) return '<td class="usage-none">—</td>';
  const percent = value * 100 / limit;
  const share = percent > 0 && percent < 0.01 ? "&lt;0.01" : Number(percent.toFixed(2));
  const tone = percent >= 100 ? "over" : percent >= 80 ? "near" : "";
  return `<td class="${tone}"><div><strong>${esc(usageValue(key, value))}</strong><span>${share}%</span></div>
    <i aria-hidden="true"><b style="width:${Math.min(percent,100)}%"></b></i></td>`;
}
function paintUsage(data) {
  const rows = [["workers","Workers 请求"], ["requests","DO 请求 ≈"], ["duration","DO 时长","GB·s"],
    ["writes","SQLite 写入","行"], ["reads","SQLite 读取","行"], ["storage","存储峰值"]];
  $("usage-rows").innerHTML = rows.map(([key, label, unit]) => {
    const limit = data.limits[key];
    const total = esc(usageValue(key,limit)) + (unit ? " " + unit : "");
    return `<tr><th scope="row">${label}<small>额度 ${total}</small></th>
      ${usageCell(key,data.panel[key],limit)}${usageCell(key,data.account[key],limit)}<td>${total}</td></tr>`;
  }).join("");
  const time = usageDay === "today" ? "截至 " + data.asOf.slice(11,16) : "全天";
  $("usage-stamp").textContent = `${data.worker} · ${data.date} ${time} UTC`;
  $("usage-table").classList.remove("hidden");
}
async function loadUsage(signal) {
  clearTimeout(usageTimer);
  for (const button of usageDays) button.setAttribute("aria-pressed", String(usageDay === button.dataset.usageDay));
  const error = $("usage-error"), empty = !$("usage-rows").children.length;
  setUsageBusy(true);
  $("usage-table").classList.toggle("hidden", empty);
  error.classList.add("hidden");
  if (empty) $("usage-stamp").textContent = "正在读取 Cloudflare 数据…";
  let data;
  try { data = await api("/api/settings/usage?day=" + usageDay, {signal}); }
  catch { data = { status: "unavailable" }; }
  if (signal.aborted) return;
  setUsageBusy(false);
  const setup = paintUsageConnection(data);
  $("usage-note").classList.toggle("hidden", setup || !data.panel);
  if (data.panel && !setup) paintUsage(data);
  else {
    $("usage-rows").replaceChildren();
    $("usage-table").classList.add("hidden");
    if (!setup) $("usage-stamp").textContent = "暂时没有用量数据";
  }
  if (!setup && data.status !== "ok") {
    const message = {
      forbidden: "无法访问账号分析。请检查令牌的有效期、账号范围和帐户分析读取权限。",
      rate_limited: "Cloudflare 暂时限制查询频率，请稍后刷新。",
    }[data.status] || "暂时无法读取 Cloudflare 数据，请稍后刷新。";
    error.textContent = message + (data.stale ? " 当前显示上次成功获取的数据。" : "");
    error.classList.remove("hidden");
  }
  if (usageDay === "today" && !setup) {
    usageTimer = setTimeout(() => { if (currentPref === "usage") loadSettings(); }, 180_000);
  }
}

async function loadSettings() {
  prefLoad?.abort();
  const {signal} = prefLoad = new AbortController();
  if (!currentPref) return;
  if (currentPref === "telegram") { telegramUI.settings(); return; }
  if (currentPref === "usage") return loadUsage(signal);
  if (currentPref === "panel") {
    projectUI.render();
    wallPreferences.load(signal);
    $("setting-share-hide").checked = localStorage.getItem("np-share-hide") !== "0";
    defaultReport.lock(true);
    $("setting-report-status").textContent = "正在读取默认间隔…";
    try {
      const data = await api("/api/settings/reporting", {signal});
      if (signal.aborted) return;
      syncReporting(data, true);
      defaultReport.lock(false);
    } catch {
      if (!signal.aborted) $("setting-report-status").textContent = "读取失败，请重新打开面板偏好。";
    }
    return;
  }
  if (currentPref === "alerts") {
    $("alert-webhook-state").textContent = "";
    $("alert-save").disabled = $("alert-test").disabled = true;
    try {
      const data = await api("/api/settings/alerts", {signal});
      if (signal.aborted) return;
      fillAlertForm(data);
    } catch { if (!signal.aborted) $("alert-result").textContent = "加载失败，请重新打开告警规则。"; }
    return;
  }
  clearTotpForm();
  $("totp-off-area").classList.add("hidden");
  $("totp-disable-area").classList.add("hidden");
  $("totp-state").textContent = "";
  $("totp-status").textContent = "正在读取验证状态…";
  try {
    const t = await api("/api/settings/totp", {signal});
    if (signal.aborted) return;
    $("totp-state").textContent = t.enabled ? "已开启" : "未开启";
    $("totp-state").classList.toggle("is-on",t.enabled);
    $("totp-status").textContent = t.enabled
      ? "使用口令登录时需要动态码。关闭验证器会撤销当前的终端授权。"
      : "用验证器保护口令登录，也可以用它验证终端权限。";
    $("totp-off-area").classList.toggle("hidden", t.enabled);
    $("totp-disable-area").classList.toggle("hidden", !t.enabled);
  } catch { if (!signal.aborted) $("totp-status").textContent = "读取失败，请重新打开登录安全。"; }
}

let savedWebhook = false;
function fillAlertForm(data) {
  savedWebhook = data.webhook_url_set;
  $("alert-webhook-enabled").checked = data.webhook_enabled;
  $("alert-webhook-url").value = "";
  $("alert-webhook-url").placeholder = savedWebhook ? "留空保留已保存的地址" : "https://";
  $("alert-webhook-state").textContent = savedWebhook ? "已保存 · " + data.webhook_host : "";
  $("alert-threshold").value = data.threshold;
  $("alert-cooldown").value = data.cooldown_min;
  $("alert-save").disabled = false;
  $("alert-test").disabled = !savedWebhook || !data.webhook_enabled;
}
$("alert-form").addEventListener("submit", async event => {
  event.preventDefault();
  const {signal} = prefLoad;
  const webhook_url = $("alert-webhook-url").value.trim();
  const webhook_enabled = $("alert-webhook-enabled").checked;
  if (webhook_enabled && !webhook_url && !savedWebhook) {
    $("alert-result").textContent = "启用前请先填写 Webhook URL。";
    $("alert-webhook-url").focus();
    return;
  }
  $("alert-save").disabled = true;
  try {
    // Telegram has its own editor. Never overwrite its state when saving rules.
    const updated = await api("/api/settings/alerts", {
      method:"PUT",signal,body:JSON.stringify({
        webhook_enabled,webhook_url:webhook_url || undefined,
        threshold:Number($("alert-threshold").value), cooldown_min:Number($("alert-cooldown").value),
      }),
    });
    if (signal.aborted) return;
    fillAlertForm(updated);
    $("alert-result").textContent = "告警规则已保存";
  } catch { if (!signal.aborted) $("alert-result").textContent = "保存失败，请检查地址和规则。"; }
  finally { if (!signal.aborted) $("alert-save").disabled = false; }
});
$("alert-test").onclick = () => {
  if ($("alert-webhook-url").value.trim() || !$("alert-webhook-enabled").checked) {
    $("alert-result").textContent = "请先保存 Webhook 设置。";
    return;
  }
  telegramUI.testChannel("webhook",$("alert-test"),"alert-result",prefLoad.signal);
};
$("totp-start-setup").addEventListener("click", async () => {
  const {signal} = prefLoad;
  try {
    const password = $("totp-setup-password").value;
    if (!password) { $("totp-setup-password").focus(); toast("请先输入管理员口令"); return; }
    $("totp-start-setup").disabled = true;
    const conf = await api("/api/settings/telegram");
    if (signal.aborted) return;
    const proof = conf.enabled ? await telegramUI.approve("totp") : undefined;
    if (signal.aborted || (conf.enabled && !proof)) return;
    const data = await api("/api/settings/totp/setup", { method: "POST", body: JSON.stringify({password,proof}) });
    if (signal.aborted) return;
    $("totp-secret").textContent = data.secret;
    const qr = qrcode(0, "M");
    qr.addData(data.otpauth_url);
    qr.make();
    $("totp-qr").innerHTML = qr.createSvgTag({ cellSize: 4, margin: 8, scalable: true });
    $("totp-setup-area").classList.remove("hidden");
    $("totp-off-area").classList.add("hidden");
    $("totp-enable-code").focus();
  } catch (e) { toast(e.message === "invalid_password" ? "管理员口令不正确" : "无法设置验证器，请稍后重试"); }
  finally { $("totp-start-setup").disabled = false; $("totp-setup-password").value = ""; }
});
$("totp-cancel-setup").addEventListener("click", () => {
  $("totp-setup-area").classList.add("hidden");
  $("totp-off-area").classList.remove("hidden");
  clearTotpForm();
});
$("totp-enable").addEventListener("click", async () => {
  try {
    await api("/api/settings/totp/enable", {
      method: "POST", body: JSON.stringify({ code: $("totp-enable-code").value.trim() }),
    });
    $("totp-setup-area").classList.add("hidden");
    toast("两步验证已开启，下次使用口令登录需要验证码");
    if (currentPref === "security") loadSettings();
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
    if (currentPref === "security") loadSettings();
  } catch (e) {
    toast(e.message === "invalid password" ? "管理员口令不正确"
      : e.message === "invalid totp code" ? "验证码无效或已使用，请等待新的验证码" : "关闭失败，请稍后重试");
  }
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
  let me;
  try {
    const response = await fetch("/api/me", {cache:"no-store",redirect:"error",signal:globalThis.AbortSignal?.timeout?.(12000)});
    if (!response.ok) throw new Error("panel_unavailable");
    me = await response.json();
    if (typeof me?.logged_in !== "boolean") throw new Error("invalid_panel_status");
  } catch { return setupUI.deployment(false,boot); }
  if (!me.logged_in && me.setup_blocked === true) return setupUI.deployment(true,boot);
  setupUI.stop();
  if (me.logged_in) showApp();
  else if (me.setup_required === true) setupUI.start();
  else showLogin(me.telegram_enabled);
})();
