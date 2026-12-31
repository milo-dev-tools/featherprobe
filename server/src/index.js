// FeatherProbe server — Cloudflare Worker + single Hub Durable Object.
//
// Architecture (single-user MVP):
//   Browser panel ──HTTPS/WS──▶ Worker ──▶ Hub DO (idFromName("hub"))
//   VPS Agent     ──WSS───────▶ Worker ──▶ Hub DO
//   Static panel files in public/ are served same-origin via the ASSETS binding.
//
// The Hub uses the WebSocket Hibernation API (ctx.acceptWebSocket) so idle
// connections do not keep the DO awake/billed. Every accepted socket carries
// a serialized attachment plus tags ("agent", "agent:<id>", "browser"); both
// survive hibernation. Browser attachments hold {role, session, expires, term_sessions:[ids],
// pending_replays:{attach_id: session_id}} — the terminal sessions that
// socket is subscribed to — which is how routing is recovered after wake.
//
// Terminals are multi-session: a browser may open several shells on the
// same or different servers (max 4 per server, 16 total). Sessions live in
// the agent (PTY + 64KB replay buffer) and are registered in DO SQLite
// (term_sessions), so closing/switching browser tabs does not end them;
// a reconnecting browser reattaches and gets the recent output replayed.
// Binary terminal frames: [version=1][flags][sid_len][session_id][payload],
// flags bit0 = replay (payload starts [attach_id_len][attach_id][data]).
// No setInterval keepalives are used anywhere (they would defeat hibernation).
// Keepalive instead rides two runtime mechanisms that never wake the DO:
// WebSocket protocol Ping frames (the Cloudflare runtime answers Pong
// itself; webSocketMessage is not called for control frames) and an
// application-level auto-response for the exact text {"type":"ping"}
// (setWebSocketAutoResponse in the constructor), which the agent sends
// every 30s as its latency probe and the browser panel every 25s.
//
// Storage is DO SQLite (ctx.storage.sql): servers + downsampled metrics.
// Agent tokens are stored only as SHA-256 hashes.

import { PluginStore, inventory, catalog, currentPlugins, legacyAgent } from "./plugins.js";
import { Uninstalls } from "./uninstall.js";
import { Renewals, renewalChange, renewalFields } from "./renewals.js";
import { evaluateHealth } from "../public/health.js";
import { alertChannels } from "./alert-channels.js";
import { AdvancedPlugins } from "./plugin-advanced.js";
import { installCommand } from "./releases.js";
import { AgentUpdates } from "./agent-updates.js";
import { ReportShares } from "./report-shares.js";
import { strictTokens, readPluginBody, sshSummary, benchmark } from "./plugin-contract.js";
import { poolCapability } from "./regionspeed.js";
import { PanelProject } from "./project.js";
import { ProjectCatalog } from "./project-catalog.js";
import { syncMetricDemand, updateMetricView } from "./metric-demand.js";
import { MetricHistory } from "./metric-history.js";
import { trafficSettings, validateSettings } from "./traffic-meter.js";
import { HealthHistory } from "./health-history.js";
import { forestStatus } from "./forest-growth.js";
import { CloudflareUsage } from "./usage.js";
import { UsageOAuth, usageReturn } from "./usage-oauth.js";
import { Audit, edgeAuditSource } from "./audit.js";
import { AuditArchive } from "./archive.js";
import { Auth, json, randomToken, safeEqual, sha256Hex } from "./auth.js";

const DEFAULT_REPORT_SECONDS = 5;
const MAX_TERM_PER_SERVER = 4;
const MAX_TERM_TOTAL = 16;
// Agent closes shells after 10 min without input/output; registry rows
// older than that (+grace) with no activity are stale and cleaned up.
const TERM_SESSION_TTL_MS = 11 * 60 * 1000;
const FRAME_VERSION = 1;
const FRAME_FLAG_REPLAY = 0x01;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const PUBLIC_REPORT = "/api/public/plugin-report";
const PUBLIC_WALL_API = "/api/public/wall";
const WALL_HEADERS = { "cache-control":"no-store", "x-robots-tag":"noindex, nofollow, nosnippet" };
const PUBLIC_PLUGIN_ICON = /^\/api\/plugin-icons\/([a-f0-9]{64})\.svg$/;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const enc = new TextEncoder();

// null removes an override. An inherited, unset default respects the Agent's
// own CLI/environment value, which may differ from both panel presets.
function validReportInterval(value) {
  return value === null || value === 2 || value === 5;
}

function reportStatus(row, agent, seconds, hello) {
  const local = agent?.report_local ?? hello?.report_interval_secs ?? DEFAULT_REPORT_SECONDS;
  return {
    report_interval: row.report_interval ?? null,
    report_effective: row.report_interval ?? seconds ?? local,
    report_supported: !!agent?.report_supported,
    report_actual: agent?.report_actual ?? null,
    report_adaptive: !!agent?.adaptive,
    report_pending: agent?.report_target != null,
  };
}

// A successful WebSocket handshake persists last_seen even before the first
// hello. Also exclude older rows with stored network or metric history.
function canReissueInstall(row, online, latest) {
  return !online && row.last_seen == null && row.hello_json == null &&
    row.net_json == null && row.metric_tail == null && !latest;
}

function validSessionId(sid) {
  return typeof sid === "string" && SESSION_ID_RE.test(sid);
}

// Parse a binary terminal frame (ArrayBuffer). Returns
// {flags, session_id, payload:Uint8Array} or null.
function parseTermFrame(message) {
  const buf = new Uint8Array(message);
  if (buf.length < 3 || buf[0] !== FRAME_VERSION) return null;
  const sidLen = buf[2];
  if (buf.length < 3 + sidLen) return null;
  const session_id = new TextDecoder().decode(buf.subarray(3, 3 + sidLen));
  if (!validSessionId(session_id)) return null;
  return { flags: buf[1], session_id, payload: buf.subarray(3 + sidLen), raw: buf };
}

function encodeTermFrame(session_id, flags, payload) {
  const sid = enc.encode(session_id);
  const out = new Uint8Array(3 + sid.length + payload.length);
  out[0] = FRAME_VERSION;
  out[1] = flags;
  out[2] = sid.length;
  out.set(sid, 3);
  out.set(payload, 3 + sid.length);
  return out;
}

function num(v, fallback = 0) {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

const metricValue = (v, max = Infinity) => Number.isFinite(v) && v >= 0 && v <= max ? v : null;

// ---------------------------------------------------------------------------
// Worker entry: route API/WS to the Hub DO, everything else to static assets.
// ---------------------------------------------------------------------------

// Keep only coarse edge coordinates for the authenticated overview. Never
// interpret absent, malformed or empty values as a location in the Gulf of Guinea.
function edgeCoordinates(source) {
  const parse = (v, max) => {
    if (typeof v !== "number" && !(typeof v === "string" && /^-?\d{1,3}(?:\.\d+)?$/.test(v))) return null;
    const n = Number(v);
    return Number.isFinite(n) && Math.abs(n) <= max ? Math.round(n * 10) / 10 : null;
  };
  const latitude = parse(source.latitude, 90), longitude = parse(source.longitude, 180);
  return latitude == null || longitude == null ? {} : {latitude, longitude};
}

// Real network identity of an agent connection, from Cloudflare's edge:
// request.cf (country/city/region/colo/asn/asOrganization) + CF-Connecting-IP.
// NP_SIMULATE_NET (JSON, local dev / tests only) stands in for request.cf
// when the edge provides none; it is never set in production.
function netInfoFromRequest(request, env) {
  const cf = request.cf || {};
  let sim = null;
  // Simulation is honored only on localhost (wrangler dev), never in prod,
  // and overrides miniflare's built-in fake cf values there.
  const host = new URL(request.url).hostname;
  if (env.NP_SIMULATE_NET && (host === "localhost" || host === "127.0.0.1" || host === "::1")) {
    try { sim = JSON.parse(env.NP_SIMULATE_NET); } catch { sim = null; }
  }
  const src = sim || cf;
  const str = (v, n = 80) => (typeof v === "string" && v ? v.slice(0, n) : "");
  const net = {
    ip: str((sim && sim.ip) || request.headers.get("cf-connecting-ip") || "", 64),
    ...edgeCoordinates(src),
    country: str(src.country, 8),
    city: str(src.city),
    region: str(src.region),
    colo: str(src.colo, 8),
    asn: Number.isFinite(Number(src.asn)) && Number(src.asn) > 0 ? Number(src.asn) : null,
    as_org: str(src.asOrganization || src.as_org, 120),
  };
  return Object.values(net).some((v) => v) ? net : null;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/api/settings/usage/oauth/return") return usageReturn(request);
    if (path.startsWith("/api/") || path === "/ws/agent" || path === "/ws/browser") {
      const stub = env.HUB.get(env.HUB.idFromName("hub"));
      // x-fp-net is set only here, from request.cf; strip any client-sent
      // copy so agents cannot spoof their region/IP/ASN.
      const headers = new Headers(request.headers);
      headers.delete("x-fp-net");
      headers.delete("x-fp-audit");
      if (path === PUBLIC_REPORT || path === PUBLIC_WALL_API || PUBLIC_PLUGIN_ICON.test(path)) {
        // Public read-only endpoints do not inherit administrator sessions.
        headers.delete("cookie");
        headers.delete("authorization");
      } else if (path === "/ws/browser" || path === "/api/audit/export.csv" || path === "/api/devices" ||
          (path.startsWith("/api/") && request.method !== "GET")) {
        headers.set("x-fp-audit", edgeAuditSource(request));
      }
      if (path === "/ws/agent") {
        const net = netInfoFromRequest(request, env);
        if (net) headers.set("x-fp-net", JSON.stringify(net).replace(/[^\x20-\x7e]/g,
          c => "\\u" + c.charCodeAt(0).toString(16).padStart(4,"0")));
      }
      return stub.fetch(new Request(request, { headers }));
    }
    // Keep release files private even when the local assets server ignores .assetsignore.
    if (path.startsWith("/agent/") || /^\/plugins\/.*\/(?:featherprobe-[^/]+|plugin\.json(?:\.sig)?)$/.test(path))
      return new Response(null,{status:404});
    if (env.ASSETS) {
      const isSharePage = /^\/share(?:\/|\.html)?$/.test(path);
      const isWallPage = /^\/wall(?:\/|\.html)?$/.test(path);
      if (!isSharePage && !isWallPage) return env.ASSETS.fetch(request);
      if (isWallPage) {
        // Probe only visibility, without an admin cookie or the cost of rendering all metrics.
        const hub = env.HUB.get(env.HUB.idFromName("hub"));
        const gate = await hub.fetch(new Request(new URL(PUBLIC_WALL_API, url), { method:"HEAD" }));
        if (!gate.ok) return new Response("Not found", { status:404, headers:WALL_HEADERS });
      }
      let asset = isWallPage
        ? await env.ASSETS.fetch(new Request(new URL("/wall", url), request))
        : await env.ASSETS.fetch(request);
      if (isWallPage && asset.status >= 300 && asset.status < 400) {
        const location = asset.headers.get("location");
        if (location) {
          const redirectUrl = new URL(location, url);
          if (redirectUrl.origin === url.origin) {
            asset = await env.ASSETS.fetch(new Request(redirectUrl, request));
          }
        }
      }
      const response = new Response(asset.body,asset);
      const headers = response.headers;
      headers.set("cache-control","no-store");
      headers.set("referrer-policy","no-referrer");
      headers.set("x-robots-tag","noindex, nofollow, nosnippet");
      headers.set("x-content-type-options","nosniff");
      headers.set("content-security-policy",[
        "default-src 'none'", "script-src 'self'", "connect-src 'self'", "font-src 'self'",
        "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
        "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
      ].join("; "));
      return response;
    }
    return new Response("Not found", { status: 404 });
  },
};

// ---------------------------------------------------------------------------
// Hub Durable Object
// ---------------------------------------------------------------------------

export class Hub {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.audit = new Audit(this);
    this.plugins = new PluginStore(this);
    this.advanced = new AdvancedPlugins(this);
    this.reportShares = new ReportShares(this);
    this.auth = new Auth(this);
    this.uninstalls = new Uninstalls(this);
    this.archive = new AuditArchive(this);
    this.usage = new CloudflareUsage(this);
    this.usageOAuth = new UsageOAuth(this,this.usage);
    this.project = new PanelProject();
    this.projectCatalog = new ProjectCatalog(items => this.plugins.accept(items));
    // In-memory latest metrics per server. Lost on hibernation by design:
    // snapshot falls back to the newest SQLite row until the agent's next
    // metrics frame repopulates it. Live sockets retain pending history.
    // Exact-string auto-response: answered by the runtime without waking
    // this DO from hibernation. Agent latency pings and browser panel
    // pings both use this exact payload; a ping carrying extra fields
    // (old agents send {"type":"ping","ts":...}) does not match and is
    // answered in webSocketMessage instead.
    try {
      this.ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
    } catch { /* older local runtime without auto-response: handler replies */ }
    this.latest = new Map();
    this.termTouchedAt = new Map(); // session_id -> last SQLite last_active write (throttle)
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        terminal_enabled INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        hello_json TEXT,
        last_seen INTEGER
      );
      CREATE TABLE IF NOT EXISTS metrics (
        server_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        cpu_pct REAL, mem_used INTEGER, mem_total INTEGER,
        disk_used INTEGER, disk_total INTEGER,
        net_rx_bps REAL, net_tx_bps REAL, load1 REAL
      );
      CREATE INDEX IF NOT EXISTS idx_metrics_server_ts ON metrics(server_id, ts);
      CREATE TABLE IF NOT EXISTS term_sessions (
        session_id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_active INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_term_sessions_server ON term_sessions(server_id);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS alert_state (
        server_id TEXT NOT NULL, type TEXT NOT NULL,
        last_sent INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (server_id, type)
      );
      CREATE TABLE IF NOT EXISTS alert_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        server_id TEXT NOT NULL,
        server_name TEXT NOT NULL,
        group_name TEXT NOT NULL DEFAULT '',
        type TEXT NOT NULL,
        metric TEXT,
        severity TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        value REAL,
        peak_value REAL,
        threshold REAL,
        message TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        recovered_at INTEGER,
        duration_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_alert_events_status_started
        ON alert_events(status, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_alert_events_server_type_status
        ON alert_events(server_id, type, status);
    `);
    // Migrations for already-deployed databases.
    try { this.sql.exec("ALTER TABLE servers ADD COLUMN group_name TEXT NOT NULL DEFAULT ''"); }
    catch { /* column already exists */ }
    // net_json: {ip,country,city,latitude,longitude,region,colo,asn,as_org} from request.cf.
    try { this.sql.exec("ALTER TABLE servers ADD COLUMN net_json TEXT"); }
    catch { /* column already exists */ }
    try { this.sql.exec("ALTER TABLE servers ADD COLUMN report_interval INTEGER CHECK(report_interval IN (2,5))"); }
    catch { /* column already exists */ }
    try { this.sql.exec("ALTER TABLE servers ADD COLUMN renewal_date TEXT"); }
    catch (e) { if (!/duplicate column name/i.test(e.message)) throw e; }
    this.renewals = new Renewals(this);
    try { this.sql.exec("ALTER TABLE metrics ADD COLUMN latency_ms REAL"); }
    catch { /* column already exists */ }
    this.metrics = new MetricHistory(this);
    this.health = new HealthHistory(this);
    this.agentUpdates = new AgentUpdates(this);
    try { this.sql.exec("ALTER TABLE term_sessions ADD COLUMN audit_ref TEXT"); }
    catch (e) { if (!/duplicate column name/i.test(e.message)) throw e; }
    for (const r of this.sql.exec("SELECT session_id FROM term_sessions WHERE audit_ref IS NULL").toArray()) {
      this.sql.exec("UPDATE term_sessions SET audit_ref=? WHERE session_id=?",crypto.randomUUID(),r.session_id);
    }
  }

  // -- connection bookkeeping (hibernation-safe: tags + attachments) --------

  onlineAgents(excludeWs = null) {
    const agents = new Map();
    for (const ws of this.ctx.getWebSockets("agent")) {
      if (ws === excludeWs || ws.readyState !== 1) continue;
      const att = ws.deserializeAttachment();
      if (att?.server_id) agents.set(att.server_id, att);
    }
    return agents;
  }

  agentSocket(serverId) {
    // Skip sockets that are closing/closed but not yet reaped, so a
    // terminal attach right after an agent drop gets term_waiting (and
    // retries on reconnect) instead of vanishing into a dead socket.
    return this.ctx.getWebSockets(`agent:${serverId}`)
      .find((ws) => ws.readyState === 1) || null;
  }

  broadcastToBrowsers(obj, excludeWs = null, detailFields = null) {
    const browsers = this.ctx.getWebSockets("browser");
    if (!browsers.length) return;
    const text = JSON.stringify(obj);
    let detailText;
    for (const ws of browsers) {
      if (ws === excludeWs) continue;
      const att = ws.deserializeAttachment();
      if (!(att?.expires > Date.now())) {
        try { ws.close(4001, "session expired"); } catch { /* already closed */ }
        continue;
      }
      // Build the larger frame at most once, only for this node's viewers.
      const detailed = detailFields && att.visible && att.detail === obj.server_id;
      if (detailed) detailText ??= JSON.stringify({ ...obj, ...detailFields() });
      try { ws.send(detailed ? detailText : text); } catch { /* socket going away */ }
    }
  }

  // -- data access -----------------------------------------------------------

  serverRow(id) {
    return this.sql.exec("SELECT * FROM servers WHERE id = ?", id).toArray()[0] || null;
  }

  publicServer(row, onlineAgents, seconds = this.reportingSeconds(), jobs) {
    let hello = null;
    try { hello = row.hello_json ? JSON.parse(row.hello_json) : null; } catch { hello = null; }
    // A newer deployment can change the catalog without a fresh hello.
    // Re-evaluate availability without changing the original report time.
    if (hello?.plugins_reported_at && !Array.isArray(hello.legacy_plugins)) {
      const att = onlineAgents.get(row.id);
      const info = inventory(hello,this.plugins.registry,true,
        att?.plugins_reported_at === hello.plugins_reported_at ? att : undefined);
      hello.plugins = info.plugins;
      if (info.legacy_plugins) {
        hello.legacy_plugins = info.legacy_plugins;
        if (hello.capabilities?.includes("report_interval_v1")) info.capabilities.push("report_interval_v1");
        hello.capabilities = info.capabilities;
      }
    }
    let net = null;
    try { net = row.net_json ? JSON.parse(row.net_json) : null; } catch { net = null; }
    const live = this.latest.get(row.id);
    const connection = onlineAgents.get(row.id);
    let latest = live?.data ?? this.metrics.latest(row);
    // Do not grade a new socket using the previous connection's last frame.
    // Only compare receipt timestamps, never the Agent's clock.
    if (connection && (live?.receivedAt ?? latest?.ts) < connection.connected_at) latest = null;
    const extra = connection?.health_sample;
    if (extra && latest?.ts === extra.ts && !live) Object.assign(latest,extra);
    return {
      id: row.id,
      name: row.name,
      group: row.group_name || "",
      ...renewalFields(row),
      traffic: this.metrics.traffic(row),
      terminal_enabled: !!row.terminal_enabled,
      ...reportStatus(row, onlineAgents.get(row.id), seconds, hello),
      created_at: row.created_at,
      last_seen: Math.max(row.last_seen || 0, this.latest.get(row.id)?.receivedAt || 0,
        onlineAgents.get(row.id)?.metric_point?.[0] || 0) || null,
      online: onlineAgents.has(row.id),
      uninstall_available: onlineAgents.get(row.id)?.uninstall_v1 === true,
      uninstall_job: (jobs ? jobs.get(row.id) : this.uninstalls?.view(row.id)) ?? null,
      can_reissue_install: canReissueInstall(row,onlineAgents.has(row.id),latest),
      // Keep the previous hello for offline history, but never use it to
      // claim that a replacement connection has already reported plugins.
      plugins_pending: onlineAgents.has(row.id) && !onlineAgents.get(row.id).capabilities,
      health_history: latest && onlineAgents.has(row.id) ? this.health.summary(row, Date.now()) : null,
      hello,
      net,
      latest,
    };
  }

  serverRows() {
    // Stable order even when two nodes have the same name or creation timestamp.
    return this.sql.exec("SELECT * FROM servers ORDER BY created_at ASC, id ASC").toArray();
  }

  listServers(seconds = this.reportingSeconds()) {
    const onlineAgents = this.onlineAgents();
    const jobs = this.uninstalls.views();
    return this.serverRows().map((row) => this.publicServer(row, onlineAgents, seconds, jobs));
  }

  maskPublicIp(ip) {
    const value = typeof ip === "string" ? ip.trim() : "";
    if (!value) return "";
    const v4 = value.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
    if (v4) return `${v4[1]}.${v4[2]}.x.x`;
    if (value.includes(":") && /^[0-9a-f:.]+$/i.test(value)) {
      // Preserve only the leading network prefix. Groups after :: can be host
      // identifiers, including the entire IPv4 address in a mapped address.
      try {
        const canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1);
        const prefix = canonical.split("::", 1)[0].split(":").slice(0, 3).join(":");
        return prefix ? prefix + "::" : "";
      } catch { return ""; }
    }
    return "";
  }

  publicWallPayload() {
    const now = Date.now();
    if (this.publicWallCache?.payload && now - this.publicWallCache.at < 10_000)
      return this.publicWallCache.payload;

    const activeRows = this.sql.exec(
      "SELECT DISTINCT server_id FROM alert_events WHERE status = 'active'",
    ).toArray();
    const activeServers = new Set(activeRows.map((row) => row.server_id));
    const onlineAgents = this.onlineAgents();
    const seconds = this.reportingSeconds();
    const noJobs = new Map(); // Public visitors never need private uninstall jobs.
    const servers = this.serverRows().map((row) => {
      const server = this.publicServer(row, onlineAgents, seconds, noJobs);
      const m = server.latest || null;
      const memPct = m?.mem_total ? (m.mem_used / m.mem_total) * 100 : 0;
      const diskPct = m?.disk_total ? (m.disk_used / m.disk_total) * 100 : 0;
      const thresholdAlert = !!server.online && !!m &&
        ((m.cpu_pct || 0) > 85 || memPct > 85 || diskPct > 85);
      const alert = !server.online || thresholdAlert || activeServers.has(server.id);
      const score = evaluateHealth(server).score;
      const {stable_seconds, growing} = forestStatus(row, alert, score, now, onlineAgents.get(row.id)?.tree);
      let spark = [];
      if (server.online && m) {
        try {
          spark = this.metrics.history(row, 1, now)
            .points
            .map((point) => [point.ts, point.cpu_pct || 0]);
        } catch {
          spark = [];
        }
      }
      return {
        name: server.name,
        group: server.group || "",
        online: !!server.online,
        alert,
        city: server.net?.city || "",
        country: server.net?.country || "",
        org: server.net?.as_org || "",
        ip_masked: this.maskPublicIp(server.net?.ip),
        health_score: score,
        stable_seconds,
        growing,
        os: server.hello?.os || "",
        cores: Number(server.hello?.cpu_cores) || 0,
        mem_total: m?.mem_total || 0,
        latest: m ? {
          ts: m.ts || null,
          cpu_pct: m.cpu_pct ?? null,
          mem_used: m.mem_used || 0,
          mem_total: m.mem_total || 0,
          disk_used: m.disk_used || 0,
          disk_total: m.disk_total || 0,
          net_rx_bps: m.net_rx_bps || 0,
          net_tx_bps: m.net_tx_bps || 0,
          load1: m.load1 ?? null,
          uptime_sec: m.uptime_sec ?? null,
          latency_ms: m.latency_ms ?? null,
        } : null,
        spark,
      };
    });

    const online = servers.filter((s) => s.online);
    const alertCount = servers.filter((s) => s.alert).length;
    const avg = (xs) => xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null;
    const payload = {
      generated_at: now,
      refresh_seconds: 20,
      summary: {
        total: servers.length,
        online: online.length,
        alert: alertCount,
        offline: servers.length - online.length,
        cpu: avg(online.map((s) => s.latest?.cpu_pct).filter(Number.isFinite)),
        mem: avg(online.map((s) => s.latest?.mem_total
          ? (s.latest.mem_used / s.latest.mem_total) * 100 : null).filter(Number.isFinite)),
      },
      servers,
    };
    this.publicWallCache = { at: now, payload };
    return payload;
  }

  publicWallEnabled() {
    return this.wallEnabled ??= this.getSetting("public_wall", null)?.enabled === true;
  }

  publicWall(method) {
    // Only the Hub may cache data. Recheck visibility before every cached response.
    const enabled = this.publicWallEnabled();
    if (method === "HEAD") return new Response(null, {status:enabled ? 200 : 404, headers:WALL_HEADERS});
    if (!enabled) return json({error:"not found"}, 404, WALL_HEADERS);
    return json(this.publicWallPayload(), 200, WALL_HEADERS);
  }

  async handlePutWall(request, session) {
    const body = await readPluginBody(request);
    if (!this.auth.active(session.id)) return json({error:"unauthorized"}, 401);
    const ctx = this.audit.context(request, session);
    if (typeof body?.enabled !== "boolean" || Object.keys(body).length !== 1) {
      this.audit.record(ctx,"operation","wall.update","failed",{detail:{reason:"invalid_wall_settings"}});
      return json({error:"invalid_wall_settings"}, 400);
    }
    const enabled = body.enabled, previous = this.publicWallEnabled();
    if (enabled !== previous) {
      this.setSetting("public_wall", {enabled});
      this.audit.record(ctx,"operation","wall.update","success",{detail:{from:previous,to:enabled}});
      this.broadcastToBrowsers({type:"wall_updated",enabled});
    }
    return json({enabled});
  }

  // -- HTTP / WS entry ---------------------------------------------------------

  async fetch(request) {
    let response;
    try {
      response = await this.route(request);
      return response;
    } finally {
      this.auth.feedback.finish(request, response?.ok);
    }
  }

  async route(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (path === "/ws/agent") return this.handleAgentConnect(request);
    if (path === "/api/telegram/webhook" && method === "POST") return this.auth.webhook(request);
    // Same-origin browser mutations and WS upgrades only. Non-browser clients
    // may omit Origin, but still need the session and action-specific proof.
    if ((method !== "GET" || path === "/ws/browser" || path === "/api/audit/export.csv") &&
        request.headers.has("origin") && request.headers.get("origin") !== url.origin) {
      return json({ error: "invalid origin" }, 403);
    }
    if (path === "/api/audit/export.csv" && ["cross-site","same-site"].includes(request.headers.get("sec-fetch-site")))
      return json({ error: "invalid origin" }, 403);
    const receipt = path.match(/^\/api\/uninstall\/(claim|reject|result)$/);
    if (receipt) return this.uninstalls.callback(request,receipt[1]);
    if (path === PUBLIC_REPORT) return this.reportShares.read(request);
    const artwork = method === "GET" && !url.search && path.match(PUBLIC_PLUGIN_ICON);
    if (artwork) return this.projectCatalog.icon(artwork[1],this.plugins);
    if (path === PUBLIC_WALL_API && (method === "GET" || method === "HEAD")) return this.publicWall(method);
    if (path === "/api/setup") return this.auth.setup(request, url);
    const session = await this.auth.session(request);
    if (path === "/api/me" && method === "GET") {
      const setup = session ? {} : this.auth.setupStatus();
      return json({ logged_in: !!session, telegram_enabled: this.auth.telegramEnabled(url),
        ...(setup.required && {setup_required:true}),
        ...(setup.setup_blocked && {setup_blocked:true}) });
    }
    if (path === "/api/login" && method === "POST") return this.auth.login(request, url);
    if (path === "/api/logout" && method === "POST") return this.auth.logout(session, url, request);
    if (path.startsWith("/api/telegram/") && method === "POST") {
      return this.auth.telegram(request, url, session);
    }
    if (!session) return json({ error: "unauthorized" }, 401);
    if (path === "/api/agent-release/check" && method === "POST") {
      return json({agent_release: await this.agentUpdates.manual(url.protocol === "https:")});
    }
    if (path === "/ws/browser" || path === "/api/servers" || path.endsWith("/reissue-install")) {
      await this.agentUpdates.ready();
      if (url.protocol === "https:") this.ctx.waitUntil(this.agentUpdates.schedule(true));
    }
    const uninstall = path.match(/^\/api\/servers\/([^/]+)\/uninstall$/);
    if (uninstall) return this.uninstalls.route(request,session,uninstall[1]);
    if (path === "/ws/browser" || path === "/api/plugins" || path === "/api/servers" || path.startsWith("/api/servers/"))
      await this.plugins.ready();
    if (path === "/api/devices" || path === "/api/devices/revoke" || path === "/api/devices/notifications")
      return this.auth.devices(request, url, session);
    if (path === "/api/audit" && method === "GET") return this.audit.list(url);
    if (path === "/api/audit/export.csv" && method === "GET") return this.audit.exportCSV(request, url, session);
    if (path === "/api/audit/archive") return this.archive.handle(request, session);
    const reveal = path.match(/^\/api\/audit\/([1-9]\d{0,15})\/reveal$/);
    if (reveal && method === "POST") return this.audit.reveal(request, session, Number(reveal[1]));
    if (path === "/ws/browser") return this.handleBrowserConnect(request, session);
    if (path.startsWith("/api/settings/telegram") || path.startsWith("/api/settings/totp") ||
        path === "/api/terminal/authorize") return this.auth.settings(request, url, session);

    if (path.startsWith("/api/ad-images/") && method === "GET")
      return this.project.image(path.slice("/api/ad-images/".length));
    if (path === "/api/overview" && method === "GET") return this.overviewHistory();
    if (path === "/api/project" && method === "GET") {
      this.installationStats ??= this.getSetting("installation_v1", null)?.installation_stats === true;
      return json(await this.project.read(url.searchParams.get("refresh") === "1", this.installationStats));
    }
    if (path === "/api/plugins" && method === "GET") {
      const listing = await this.projectCatalog.read(url.searchParams.get("refresh") === "1");
      return catalog(this.plugins.registry, listing, this.plugins.previous);
    }
    const shares = path.match(/^\/api\/servers\/([^/]+)\/plugin-shares(?:\/([^/]+))?$/);
    if (shares) return this.reportShares.manage(request,shares[1],shares[2],session);
    const notice = path.match(/^\/api\/plugin-notices\/([0-9a-f-]{36})$/);
    if (notice && method==="GET") {
      await this.plugins.ready();
      return this.plugins.automation.notice(notice[1]);
    }
    const automation = path.match(/^\/api\/servers\/([^/]+)\/plugins\/([^/]+)\/automation$/);
    if (automation) return this.plugins.automation.route(request,automation[1],automation[2],session);
    const manage = path.match(/^\/api\/servers\/([^/]+)\/plugins\/([^/]+)\/manage(?:\/([^/]+))?$/);
    if (manage) return this.plugins.manage(request, manage[1], manage[2], manage[3], session);
    const advanced = path.match(/^\/api\/servers\/([^/]+)\/plugin-advanced(?:\/([^/]+)(\/cancel)?)?$/);
    if (advanced && !advanced[2] && method === "POST" && request.headers.get("origin") === url.origin &&
        legacyAgent(this.agentSocket(advanced[1])?.deserializeAttachment(),this.serverRow(advanced[1])))
      return json({error:"legacy_agent"},409);
    if (advanced) return this.advanced.route(request, advanced[1], advanced[2], !!advanced[3], session);
    const run = path.match(/^\/api\/servers\/([^/]+)\/plugin-runs(?:\/([^/]+)(\/cancel)?)?$/);
    if (run) return this.plugins.route(request, run[1], run[2], !!run[3], session);

    if (path === "/api/servers" && method === "GET") {
      const seconds = this.reportingSeconds();
      return json({ servers: this.listServers(seconds), agent_release: this.agentUpdates.view(), groups: this.listGroups(),
        reporting: { seconds }, alert_channels: alertChannels(this) });
    }
    if (path === "/api/settings/usage" && method === "GET") {
      const day = url.searchParams.get("day") ?? "today";
      if (day !== "today" && day !== "yesterday") return json({ error: "invalid_day" }, 400);
      return json(await this.usageOAuth.read(day,session,url.origin));
    }
    if (path.startsWith("/api/settings/usage/oauth/")) return this.usageOAuth.handle(request,session,url);
    if (path === "/api/settings/wall" && method === "GET") return json({enabled:this.publicWallEnabled()});
    if (path === "/api/settings/wall" && method === "PUT") return this.handlePutWall(request,session);
    if (path === "/api/settings/reporting" && method === "GET") return json({ seconds: this.reportingSeconds() });
    if (path === "/api/settings/reporting" && method === "PUT") return this.handlePutReporting(request, session);
    if (path === "/api/groups" && method === "GET") {
      return json({ groups: this.listGroups() });
    }
    if (path === "/api/alerts" && method === "GET") return this.handleListAlerts(url);
    if (path === "/api/settings/alerts" && method === "GET") return json(this.publicAlertConfig());
    if (path === "/api/settings/alerts" && method === "PUT") return this.handlePutAlerts(request, session);
    if (path === "/api/settings/alerts/test" && method === "POST") return this.handleTestAlert(request, session);

    if (path === "/api/servers" && method === "POST") return this.handleCreateServer(request, url, session);

    const reissue = path.match(/^\/api\/servers\/([^/]+)\/reissue-install$/);
    if (reissue) {
      if (method !== "POST") return json({error:"method_not_allowed"},405,{allow:"POST"});
      return this.handleReissueInstall(reissue[1],request,url,session);
    }

    const m = path.match(/^\/api\/servers\/([^/]+)(\/history|\/traffic)?$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      if (m[2] === "/history" && method === "GET") return this.handleHistory(id, url);
      if (m[2] === "/traffic" && method === "PUT") return this.handlePutTraffic(id, request, session);
      if (!m[2] && method === "PATCH") return this.handlePatchServer(id, request, session);
      if (!m[2] && method === "DELETE") return this.handleDeleteServer(id, request, session);
    }
    return json({ error: "not found" }, 404);
  }

  // -- settings / groups ------------------------------------------------------

  getSetting(key, fallback) {
    const row = this.sql.exec("SELECT value FROM settings WHERE key = ?", key).toArray()[0];
    if (!row) return fallback;
    try { return JSON.parse(row.value); } catch { return fallback; }
  }
  setSetting(key, value) {
    this.sql.exec(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key, JSON.stringify(value));
    if (key === "alerts") this.alertSettings = null;
    if (key === "public_wall") {
      this.wallEnabled = value?.enabled === true;
      this.publicWallCache = null;
    }
  }
  reportingSeconds() {
    return this.getSetting("reporting", null)?.seconds ?? null;
  }

  async handlePutReporting(request, session) {
    const body = await request.json().catch(() => null);
    const seconds = body?.seconds;
    const ctx = this.audit.context(request,session);
    if (!validReportInterval(seconds)) {
      this.audit.record(ctx,"operation","reporting.default","failed",{ detail:{ reason:"invalid_report_interval" } });
      return json({ error: "invalid_report_interval" }, 400);
    }
    const previous = this.reportingSeconds();
    if (seconds !== previous) {
      const ref = crypto.randomUUID();
      this.setSetting("reporting", { seconds });
      this.audit.record(ctx,"operation","reporting.default","success",{ ref, detail:{ from:previous,to:seconds } });
      this.broadcastToBrowsers({ type: "reporting_updated", seconds });
      for (const row of this.sql.exec("SELECT * FROM servers WHERE report_interval IS NULL").toArray()) {
        this.syncReportInterval(row, seconds, ref);
      }
    }
    return json({ seconds });
  }

  // Commands are scoped to the current socket. Keep the last acknowledged
  // value and any outstanding target in its hibernation-safe attachment.
  syncReportInterval(row, seconds = this.reportingSeconds(), auditRef = "") {
    const ws = this.agentSocket(row.id);
    const att = ws?.deserializeAttachment();
    if (att?.report_supported) {
      const selected = row.report_interval ?? seconds;
      const target = selected ?? att.report_local;
      if (target !== (att.report_target ?? att.report_actual)) {
        try {
          ws.send(JSON.stringify({ type: "set_report_interval", seconds: selected }));
          att.report_target = target;
          att.report_ref = auditRef;
          ws.serializeAttachment(att);
        } catch { /* settings persist and are retried after reconnect */ }
      }
    }
    const server = this.publicServer(row, att ? new Map([[row.id, att]]) : new Map(), seconds);
    this.broadcastToBrowsers({ type: "server_updated", server });
    return server;
  }

  acknowledgeReportInterval(ws, att, seconds) {
    if (!att.report_supported || att.report_target == null || att.report_target !== seconds ||
        this.agentSocket(att.server_id) !== ws) return;
    att.report_actual = seconds;
    delete att.report_target;
    const ref = att.report_ref;
    delete att.report_ref;
    ws.serializeAttachment(att);
    const row = this.serverRow(att.server_id);
    if (row) {
      this.audit.record(null,"operation","reporting.applied","success",{
        server_id:row.id,server_name:row.name,ref,detail:{seconds},
      });
      this.syncReportInterval(row);
    }
  }

  listGroups() {
    return this.sql.exec(
      "SELECT DISTINCT group_name FROM servers WHERE group_name != '' ORDER BY group_name ASC",
    ).toArray().map((r) => r.group_name);
  }

  // -- alert event center (persisted message cards) ---------------------------
  // Events are recorded whether or not TG/Webhook notifications are enabled.
  // One active event per (server,type); recovery closes it and adds a
  // separate recovery message card. Only the newest 200 events are retained.

  publicAlertEvent(row) {
    if (!row) return null;
    const server = this.serverRow(row.server_id);
    const end = row.recovered_at || Date.now();
    return {
      id: row.id,
      server_id: row.server_id,
      server_name: server?.name || row.server_name,
      group: server ? (server.group_name || "") : (row.group_name || ""),
      type: row.type,
      metric: row.metric,
      severity: row.severity,
      status: row.status,
      value: row.value,
      peak_value: row.peak_value,
      threshold: row.threshold,
      message: row.message,
      started_at: row.started_at,
      last_seen_at: row.last_seen_at,
      recovered_at: row.recovered_at,
      duration_ms: row.duration_ms ?? Math.max(0, end - row.started_at),
    };
  }
  activeAlertCount() {
    return this.sql.exec(
      "SELECT COUNT(*) AS n FROM alert_events WHERE status = 'active'",
    ).toArray()[0].n;
  }
  listAlertEvents(status = "all", limit = 200) {
    const capped = Math.min(200, Math.max(1, Math.floor(num(limit, 200))));
    const rows = status === "active"
      ? this.sql.exec(
          "SELECT * FROM alert_events WHERE status = 'active' ORDER BY started_at DESC, id DESC LIMIT ?",
          capped).toArray()
      : this.sql.exec(
          "SELECT * FROM alert_events ORDER BY started_at DESC, id DESC LIMIT ?",
          capped).toArray();
    return rows.map((row) => this.publicAlertEvent(row));
  }
  handleListAlerts(url) {
    const status = url.searchParams.get("status") === "active" ? "active" : "all";
    return json({
      alerts: this.listAlertEvents(status, url.searchParams.get("limit")),
      active_count: this.activeAlertCount(),
    });
  }
  broadcastAlertEvent(row) {
    const event = this.publicAlertEvent(row);
    this.broadcastToBrowsers({
      type: "alert_event", event, active_alert_count: this.activeAlertCount(),
    });
    return event;
  }
  pruneAlertEvents() {
    this.activeMetricServers = null;
    this.sql.exec(
      "DELETE FROM alert_events WHERE id NOT IN " +
      "(SELECT id FROM alert_events ORDER BY started_at DESC, id DESC LIMIT 200)");
  }
  insertAlertEvent(fields) {
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO alert_events " +
      "(server_id, server_name, group_name, type, metric, severity, status, value, peak_value, threshold, message, started_at, last_seen_at, recovered_at, duration_ms) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      fields.server_id, fields.server_name, fields.group_name || "", fields.type,
      fields.metric || null, fields.severity, fields.status || "active",
      fields.value ?? null, fields.peak_value ?? fields.value ?? null,
      fields.threshold ?? null, fields.message,
      fields.started_at || now, fields.last_seen_at || fields.started_at || now,
      fields.recovered_at ?? null, fields.duration_ms ?? null);
    const row = this.sql.exec(
      "SELECT * FROM alert_events WHERE id = last_insert_rowid()").toArray()[0];
    this.pruneAlertEvents();
    // Pruning could theoretically remove an old active row; only broadcast
    // rows that still exist.
    if (row && this.sql.exec("SELECT id FROM alert_events WHERE id = ?", row.id).toArray()[0]) {
      this.broadcastAlertEvent(row);
    }
    return row;
  }
  activeAlertEvent(serverId, type) {
    return this.sql.exec(
      "SELECT * FROM alert_events WHERE server_id = ? AND type = ? AND status = 'active' " +
      "ORDER BY started_at DESC, id DESC LIMIT 1", serverId, type,
    ).toArray()[0] || null;
  }
  ensureActiveAlert(server, type, fields = {}) {
    const now = Date.now();
    const existing = this.activeAlertEvent(server.id, type);
    if (existing) {
      const value = fields.value ?? existing.value;
      const peak = value == null ? existing.peak_value
        : Math.max(existing.peak_value ?? value, value);
      // Keep first, peak and recovery writes immediate. A steady incident
      // should not rewrite the same alert every two seconds. Notification
      // cooldowns are evaluated independently on every received sample.
      if (["cpu","memory","disk"].includes(type) && peak === existing.peak_value &&
          fields.threshold === existing.threshold && now - existing.last_seen_at < 60_000) {
        const live = { ...existing, value, message:fields.message, last_seen_at:now };
        if (this.ctx.getWebSockets("browser").length) this.broadcastAlertEvent(live);
        return live;
      }
      this.sql.exec(
        "UPDATE alert_events SET server_name = ?, group_name = ?, value = ?, peak_value = ?, " +
        "threshold = ?, message = ?, last_seen_at = ? WHERE id = ?",
        server.name, server.group_name || "", value, peak,
        fields.threshold ?? existing.threshold, fields.message || existing.message,
        now, existing.id);
      const row = this.sql.exec("SELECT * FROM alert_events WHERE id = ?", existing.id).toArray()[0];
      this.broadcastAlertEvent(row);
      return row;
    }
    return this.insertAlertEvent({
      server_id: server.id, server_name: server.name, group_name: server.group_name || "",
      type, metric: fields.metric ?? (type === "offline" ? null : type),
      severity: fields.severity || (type === "offline" ? "critical" : "warning"),
      status: "active", value: fields.value ?? null, threshold: fields.threshold ?? null,
      message: fields.message, started_at: fields.started_at || now, last_seen_at: now,
    });
  }
  resolveActiveAlert(server, type, fields = {}) {
    const existing = this.activeAlertEvent(server.id, type);
    if (!existing) return null;
    const now = Date.now();
    const duration = Math.max(0, now - existing.started_at);
    this.sql.exec(
      "UPDATE alert_events SET status = 'recovered', recovered_at = ?, duration_ms = ?, " +
      "value = ?, last_seen_at = ? WHERE id = ?",
      now, duration, fields.value ?? existing.value, now, existing.id);
    this.activeMetricServers = null;
    const recovered = this.sql.exec(
      "SELECT * FROM alert_events WHERE id = ?", existing.id).toArray()[0];
    this.broadcastAlertEvent(recovered);
    if (fields.createRecoveryEvent !== false) {
      this.insertAlertEvent({
        server_id: server.id, server_name: server.name, group_name: server.group_name || "",
        type: "recovery", metric: existing.metric || type, severity: "recovery",
        status: "recovered", value: fields.value ?? null,
        threshold: existing.threshold,
        message: fields.recoveryMessage || `${server.name} 已恢复`,
        started_at: now, last_seen_at: now, recovered_at: now, duration_ms: duration,
      });
    }
    return recovered;
  }

  // -- alert notifications (Telegram + generic webhook) ------------------------

  alertConfig() {
    return {
      tg_enabled: false, tg_bot_token: "", tg_chat_id: "",
      webhook_enabled: false, webhook_url: "",
      threshold: 85, cooldown_min: 30,
      ...(this.alertSettings ??= this.getSetting("alerts", {})),
    };
  }
  publicAlertConfig() {
    const c = this.alertConfig();
    const mask = (v) => (v ? `${String(v).slice(0, 3)}•••${String(v).slice(-2)}` : "");
    let webhookHost = "";
    try { webhookHost = c.webhook_url ? new URL(c.webhook_url).host : ""; } catch { /* ignore */ }
    return {
      tg_enabled: !!c.tg_enabled,
      tg_bot_token_set: !!c.tg_bot_token, tg_bot_token_masked: mask(c.tg_bot_token),
      tg_chat_id: c.tg_chat_id || "",
      webhook_enabled: !!c.webhook_enabled,
      webhook_url_set: !!c.webhook_url, webhook_host: webhookHost,
      threshold: c.threshold, cooldown_min: c.cooldown_min,
    };
  }
  async handlePutAlerts(request, session) {
    const ctx = this.audit.context(request,session);
    const reject = reason => {
      this.audit.record(ctx,"operation","alerts.update","failed",{detail:{reason:"invalid_request"}});
      return json({error:reason},400);
    };
    let body = {};
    try { body = await request.json(); } catch { return reject("invalid body"); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return reject("invalid body");
    const c = this.alertConfig();
    const before = { ...c };
    if (typeof body.tg_enabled === "boolean") c.tg_enabled = body.tg_enabled;
    if (typeof body.webhook_enabled === "boolean") c.webhook_enabled = body.webhook_enabled;
    // Snapshot a verified login credential on explicit request. Editing or
    // clearing one configuration later must never redirect the other.
    if (body.use_login_bot === true) {
      if ("tg_bot_token" in body || body.tg_bot_token_clear) {
        return reject("ambiguous_bot_token");
      }
      const bot = this.auth.bot;
      if (!bot.enabled || !bot.token) return reject("login_bot_missing");
      c.tg_bot_token = bot.token;
    } else if (typeof body.tg_bot_token === "string" && body.tg_bot_token.trim()) {
      c.tg_bot_token = body.tg_bot_token.trim();
    }
    if (body.tg_bot_token_clear) c.tg_bot_token = "";
    if (typeof body.tg_chat_id === "string") c.tg_chat_id = body.tg_chat_id.trim().slice(0, 64);
    if (typeof body.webhook_url === "string" && body.webhook_url.trim()) {
      const u = body.webhook_url.trim();
      if (!/^https?:\/\//.test(u)) return reject("webhook_url must start with http(s)://");
      c.webhook_url = u;
    }
    if (body.webhook_url_clear) c.webhook_url = "";
    if (body.threshold != null) c.threshold = Math.min(99, Math.max(50, num(body.threshold, 85)));
    if (body.cooldown_min != null) c.cooldown_min = Math.min(1440, Math.max(1, num(body.cooldown_min, 30)));
    this.setSetting("alerts", c);
    if (before.threshold !== c.threshold) syncMetricDemand(this);
    this.ctx.waitUntil(this.renewals.schedule());
    this.broadcastToBrowsers({ type:"alert_channels", alert_channels:alertChannels(this) });
    // Record changed switches/thresholds and only the fact a credential changed.
    const detail = {};
    for (const key of ["tg_enabled","webhook_enabled","threshold","cooldown_min"]) {
      if (before[key] !== c[key]) detail[key] = c[key];
    }
    if (before.tg_bot_token !== c.tg_bot_token || before.tg_chat_id !== c.tg_chat_id) detail.telegram_changed = true;
    if (before.webhook_url !== c.webhook_url) detail.webhook_changed = true;
    if (Object.keys(detail).length) this.audit.record(ctx,"operation","alerts.update","success",{detail});
    return json(this.publicAlertConfig());
  }
  async sendAlert(event, channel) {
    const c = this.alertConfig();
    const results = {};
    const text = event.message;
    const bounded = event.plugin || event.event === "renewal";
    if ((!channel || channel === "telegram") && c.tg_enabled && c.tg_bot_token && c.tg_chat_id) {
      const base = (this.env.ALERT_TG_API_BASE || "https://api.telegram.org").replace(/\/$/, "");
      try {
        const res = await fetch(`${base}/bot${c.tg_bot_token}/sendMessage`, {
          method: "POST", redirect: "manual", headers: { "content-type": "application/json" },
          ...(bounded && {signal:AbortSignal.timeout(8000)}),
          body: JSON.stringify({ chat_id: c.tg_chat_id, text,
            ...(event.report_url && {link_preview_options:{is_disabled:true}}) }),
        });
        results.telegram = res.ok ? "ok" : `http_${res.status}`;
      } catch { results.telegram = "delivery_failed"; }
    }
    if ((!channel || channel === "webhook") && c.webhook_enabled && c.webhook_url) {
      try {
        const res = await fetch(c.webhook_url, {
          method: "POST", headers: { "content-type": "application/json" },
          ...(bounded && {redirect:"manual",signal:AbortSignal.timeout(8000)}),
          body: JSON.stringify(event),
        });
        results.webhook = res.ok ? "ok" : `http_${res.status}`;
      } catch { results.webhook = "delivery_failed"; }
    }
    return results;
  }
  async handleTestAlert(request, session) {
    const ctx = this.audit.context(request,session);
    const reject = message => {
      this.audit.record(ctx,"operation","alerts.test","failed",{detail:{reason:"invalid_request"}});
      return json({error:message},400);
    };
    // An empty request or {} retains the original test-all behavior. Never
    // broadcast when a caller selected an invalid or incomplete channel.
    const body = request.body ? await request.json().catch(() => null) : {};
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        (body.channel !== undefined && !["telegram", "webhook"].includes(body.channel))) {
      return reject("invalid_alert_channel");
    }
    const c = this.alertConfig();
    if ((body.channel === "telegram" && !(c.tg_enabled && c.tg_bot_token && c.tg_chat_id)) ||
        (body.channel === "webhook" && !(c.webhook_enabled && c.webhook_url))) {
      return reject("alert_channel_unavailable");
    }
    if (!c.tg_enabled && !c.webhook_enabled) {
      return reject("no alert channel enabled");
    }
    const results = await this.sendAlert({
      event: "test", server_id: null, server_name: null, metric: null,
      value: null, threshold: c.threshold, ts: Date.now(),
      message: "✅ FeatherProbe 测试通知：告警通道配置正常。",
    }, body.channel);
    for (const [channel,result] of Object.entries(results)) {
      this.audit.record(ctx,"operation","alerts.test",result === "ok" ? "success" : "failed",{detail:{channel}});
    }
    if (!Object.keys(results).length) this.audit.record(ctx,"operation","alerts.test","failed",{detail:{reason:"invalid_request"}});
    return json({ ok: true, results });
  }
  // Cooldown gate per (server,type); recovery events bypass cooldown.
  async maybeAlert(serverId, type, event, { bypassCooldown = false } = {}) {
    const c = this.alertConfig();
    if (!c.tg_enabled && !c.webhook_enabled) return;
    const now = Date.now();
    const row = this.sql.exec(
      "SELECT * FROM alert_state WHERE server_id = ? AND type = ?", serverId, type,
    ).toArray()[0];
    if (!bypassCooldown && row && now - row.last_sent < c.cooldown_min * 60_000) return;
    this.sql.exec(
      "INSERT INTO alert_state (server_id, type, last_sent, active) VALUES (?, ?, ?, 1) " +
      "ON CONFLICT(server_id, type) DO UPDATE SET last_sent = excluded.last_sent, active = 1",
      serverId, type, now);
    await this.sendAlert(event);
  }
  hasOpenAlert(serverId) {
    this.activeMetricServers ??= new Set(this.sql.exec(
      "SELECT server_id FROM alert_events WHERE status = 'active'"
    ).toArray().map(r => r.server_id));
    return this.activeMetricServers.has(serverId);
  }
  checkMetricAlerts(serverId, data) {
    const c = this.alertConfig();
    const pctOf = (u, t) => (u != null && t > 0 ? (u / t) * 100 : null);
    const checks = [
      ["cpu", "CPU", data.cpu_pct],
      ["memory", "内存", pctOf(data.mem_used, data.mem_total)],
      ["disk", "磁盘", pctOf(data.disk_used, data.disk_total)],
    ].filter(([, , value]) => Number.isFinite(value));
    // Only threshold crossings and nodes with open incidents need SQLite.
    // The Hub is the only writer. Insert/prune, recovery and deletion all
    // invalidate the set. A cold Hub rebuilds it before checking recovery.
    // The public wall also flags usage above 85% even if notifications
    // use a higher threshold. A pending incident can outlive a missing signal.
    const high = checks.some(([, , value]) => value > 85);
    const crossed = checks.some(([, , value]) => value > c.threshold);
    if (!crossed && !this.hasOpenAlert(serverId)) return high;
    const row = this.serverRow(serverId);
    if (!row) return;
    for (const [type, label, value] of checks) {
      const rounded = Math.round(value * 10) / 10;
      if (value > c.threshold) {
        const message = `⚠️ FeatherProbe 告警：${row.name} ${label} ${value.toFixed(1)}% 超过阈值 ${c.threshold}%`;
        this.ensureActiveAlert(row, type, {
          metric: type, value: rounded, threshold: c.threshold, message,
        });
        // Fire-and-forget: metrics path must not block on notification HTTP.
        // maybeAlert itself is a no-op when no notification channel is on.
        this.ctx.waitUntil(this.maybeAlert(serverId, type, {
          event: "threshold", server_id: serverId, server_name: row.name,
          metric: type, value: rounded, threshold: c.threshold,
          ts: Date.now(), message,
        }));
      } else if (this.activeAlertEvent(serverId, type)) {
        this.sql.exec(
          "UPDATE alert_state SET active = 0 WHERE server_id = ? AND type = ?", serverId, type);
        this.resolveActiveAlert(row, type, {
          value: rounded,
          recoveryMessage: `🟢 FeatherProbe 恢复：${row.name} ${label} 已降至 ${value.toFixed(1)}%（阈值 ${c.threshold}%）`,
        });
      }
    }
    return high || crossed || this.hasOpenAlert(serverId);
  }
  offlineDelayMs() { return Math.max(1000, num(this.env.ALERT_OFFLINE_DELAY_MS, 60_000)); }
  async wakeBy(time) {
    // Serialize the read/compare/write when auth, plugins and audit schedules
    // are armed from the same request. Never postpone an earlier deadline.
    const schedule = async () => {
      const previous = await this.ctx.storage.getAlarm();
      if (previous == null || previous > time) await this.ctx.storage.setAlarm(time);
    };
    const next = (this.wakeQueue || Promise.resolve()).then(schedule,schedule);
    this.wakeQueue = next;
    try { await next; }
    finally { if (this.wakeQueue === next) this.wakeQueue = null; }
  }
  scheduleOfflineCheck() {
    // DO alarm wakes us even while hibernating, so offline alerts fire
    // ~offlineDelay after the agent socket drops (default 60s grace so
    // brief reconnects / socket replacement do not alert).
    this.ctx.waitUntil(this.wakeBy(Date.now() + this.offlineDelayMs()));
  }
  async alarm() {
    await this.auth.sweep();
    const usageWake = await this.usageOAuth.sweep();
    if (usageWake != null) await this.wakeBy(usageWake);
    const uninstallWake = this.uninstalls.sweep();
    if (uninstallWake != null) await this.wakeBy(uninstallWake);
    // A timeout or disconnect uses the identity captured at dispatch.
    // Restore signed adapters only when a schedule could start a new job.
    const scheduledAt = this.plugins.automation.nextWake();
    if (scheduledAt !== null) await this.plugins.ready();
    this.plugins.sweep();
    const privateWake = this.advanced.sweep();
    if (privateWake != null) await this.wakeBy(privateWake);
    const shareWake = this.reportShares.sweep();
    if (shareWake != null) await this.wakeBy(shareWake);
    const auditWake = this.audit.sweep();
    if (auditWake != null) await this.wakeBy(auditWake);
    const next = this.plugins.nextWake();
    if (next != null) await this.wakeBy(next);
    const online = this.onlineAgents();
    const now = Date.now();
    const rows = this.sql.exec("SELECT * FROM servers").toArray();
    let pending = false;
    for (const row of rows) {
      if (online.has(row.id)) continue;
      const state = this.sql.exec(
        "SELECT * FROM alert_state WHERE server_id = ? AND type = 'offline'", row.id,
      ).toArray()[0];
      if (row.last_seen && now - row.last_seen >= this.offlineDelayMs()) {
        const message = `🔴 FeatherProbe 告警：${row.name} 已离线（最后上报 ${new Date(row.last_seen).toISOString()}）`;
        this.ensureActiveAlert(row, "offline", {
          metric: null, severity: "critical", message, started_at: row.last_seen,
        });
        if (!state?.active) {
          await this.maybeAlert(row.id, "offline", {
            event: "offline", server_id: row.id, server_name: row.name,
            metric: null, value: null, threshold: null, ts: now, message,
          }, { bypassCooldown: true });
        }
      } else if (row.last_seen) {
        pending = true; // not yet past grace period; check again
      }
    }
    if (pending) this.scheduleOfflineCheck();
    await this.renewals.sweep();
    await this.archive.sweep();
    const archiveWake = this.archive.nextWake();
    if (archiveWake != null) await this.wakeBy(archiveWake);
    await this.agentUpdates.schedule();
  }
  onServerBackOnline(serverId) {
    const state = this.sql.exec(
      "SELECT * FROM alert_state WHERE server_id = ? AND type = 'offline'", serverId,
    ).toArray()[0];
    const row = this.serverRow(serverId);
    if (!row) return;
    const hadActiveEvent = !!this.activeAlertEvent(serverId, "offline");
    if (!state?.active && !hadActiveEvent) return;
    this.sql.exec(
      "UPDATE alert_state SET active = 0 WHERE server_id = ? AND type = 'offline'", serverId);
    const message = `🟢 FeatherProbe 恢复：${row.name} 已重新上线`;
    if (hadActiveEvent) {
      this.resolveActiveAlert(row, "offline", { recoveryMessage: message });
    } else {
      // Outage predates alert_events (or was only notification state):
      // still leave a recovery message card.
      const now = Date.now();
      this.insertAlertEvent({
        server_id: row.id, server_name: row.name, group_name: row.group_name || "",
        type: "recovery", metric: "offline", severity: "recovery", status: "recovered",
        message, started_at: now, last_seen_at: now, recovered_at: now,
        duration_ms: state?.last_sent ? Math.max(0, now - state.last_sent + this.offlineDelayMs()) : null,
      });
    }
    if (state?.active) {
      this.ctx.waitUntil(this.maybeAlert(serverId, "online", {
        event: "online", server_id: serverId, server_name: row.name,
        metric: null, value: null, threshold: null, ts: Date.now(), message,
      }, { bypassCooldown: true }));
    }
  }

  async handleCreateServer(request, url, session) {
    const ctx = this.audit.context(request,session);
    const reject = message => {
      this.audit.record(ctx,"operation","server.create","failed",{detail:{reason:"invalid_request"}});
      return json({error:message},400);
    };
    let body = {};
    try { body = await request.json(); } catch { /* fall through */ }
    if (!body || typeof body !== "object" || Array.isArray(body)) return reject("invalid body");
    const report_interval = body.report_interval ?? null;
    if (!validReportInterval(report_interval)) return reject("invalid_report_interval");
    const renewal = renewalChange(body);
    if (renewal?.error) return reject(renewal.error);
    const name = typeof body.name === "string" ? body.name.trim().slice(0, 64) : "";
    if (!name) return reject("name is required");
    const group = typeof body.group === "string" ? body.group.trim().slice(0, 64) : "";
    const id = "srv_" + randomToken(9).replace(/[^A-Za-z0-9]/g, "").slice(0, 12).toLowerCase();
    const token = "fp_" + randomToken(32);
    const tokenHash = await sha256Hex(token);
    const report = reportStatus({ report_interval }, null, this.reportingSeconds());
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO servers (id, name, group_name, token_hash, terminal_enabled, created_at, report_interval) VALUES (?, ?, ?, ?, 0, ?, ?)",
      id, name, group, tokenHash, now, report_interval,
    );
    this.publicWallCache = null;
    const origin = url.origin;
    // Approval is local to the Agent. Changing the database cannot grant it.
    const allowInstall = url.protocol === "https:" && body.allow_plugin_install === true;
    this.audit.record(ctx,"operation","server.create","success",{
      server_id:id,server_name:name,detail:{group,seconds:report.report_effective},
    });
    if (renewal?.date) {
      this.renewals.apply(id,name,renewal,ctx);
      this.broadcastToBrowsers({ type:"server_updated", server:this.publicServer(this.serverRow(id),new Map()) });
    }
    // The plaintext token is returned exactly once, here; only its hash is stored.
    return json({
      id,
      name,
      group,
      token,
      renewal_date: renewal?.date ?? null,
      renewal_plan: renewal?.plan ?? null,
      terminal_enabled: false,
      can_reissue_install: true,
      ...report,
      created_at: now,
      install_command: installCommand(origin,id,token,report.report_effective,allowInstall,false,this.agentUpdates.pin),
      manual_command:
        `FEATHERPROBE_SERVER=${origin} FEATHERPROBE_SERVER_ID=${id} FEATHERPROBE_TOKEN=${token} FEATHERPROBE_INTERVAL=${report.report_effective} ${allowInstall ? "FEATHERPROBE_PLUGIN_INSTALL=1 " : ""}./featherprobe-agent`,
    }, 201);
  }

  async handleReissueInstall(id, request, url, session) {
    if (request.headers.get("origin") !== url.origin) return json({error:"forbidden"},403);
    const ctx = this.audit.context(request,session);
    const initial = this.serverRow(id);
    if (!initial) return json({error:"server_not_found"},404);
    const record = (status,detail) => this.audit.record(ctx,"operation","server.reissue_install",status,
      {server_id:id,detail});
    const reject = (error,status) => {
      record(status === 409 ? "denied" : "failed",{reason:error});
      return json({error},status);
    };
    // Same bounded JSON parser as plugin requests, including duplicate keys.
    const body = await readPluginBody(request);
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some(key => key !== "allow_plugin_install") ||
        ("allow_plugin_install" in body && typeof body.allow_plugin_install !== "boolean"))
      return reject("invalid_request",400);
    const token = "fp_" + randomToken(32);
    const hash = await sha256Hex(token);
    if (!this.auth.active(session.id)) return json({error:"unauthorized"},401);

    // Reading the body and hashing can yield to another reissue, connection
    // or deletion. Recheck all live state and rotate only the original hash.
    return this.ctx.storage.transactionSync(() => {
      const row = this.serverRow(id);
      if (!row) return json({error:"server_not_found"},404);
      if (this.uninstalls.locked(id)) return reject("install_conflict",409);
      if (!canReissueInstall(row,this.agentSocket(id),this.latest.get(id)) || this.metrics.latest(row))
        return reject("server_already_used",409);
      const seconds = reportStatus(row,null,this.reportingSeconds()).report_effective;
      const allow = url.protocol === "https:" && body.allow_plugin_install === true;
      const command = installCommand(url.origin,id,token,seconds,allow,true,this.agentUpdates.pin);
      const changed = this.sql.exec("UPDATE servers SET token_hash=? WHERE id=? AND token_hash=? RETURNING id",
        hash,id,initial.token_hash).toArray();
      if (!changed.length) return reject("install_conflict",409);
      record("success",{seconds,allow_plugin_install:allow});
      return json({command});
    });
  }

  async handlePatchServer(id, request, session) {
    let body;
    try { body = await request.json(); } catch { /* reject below */ }
    let row = this.serverRow(id);
    if (!row) return json({ error: "server not found" }, 404);
    const ctx = this.audit.context(request,session);
    const target = {server_id:id,server_name:row.name};
    const change = (action,from,to,ref) => {
      if (from !== to) this.audit.record(ctx,"operation",action,"success",{...target,ref,detail:{from,to}});
    };
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "invalid body" }, 400);
    if (body.report_interval !== undefined && !validReportInterval(body.report_interval)) {
      this.audit.record(ctx,"operation","reporting.node","failed",{...target,detail:{reason:"invalid_report_interval"}});
      return json({ error: "invalid_report_interval" }, 400);
    }
    const rejectRenewal = result => {
      this.audit.record(ctx,"operation","server.renewal","failed",{...target,detail:{reason:result.error}});
      return json({ error:result.error },result.status || 400);
    };
    let renewal = renewalChange(body, row);
    if (renewal?.error) return rejectRenewal(renewal);
    if (body.terminal_enabled === true) {
      const error = await this.auth.authorize(session, id, "enable", body, request);
      if (error) {
        this.audit.record(ctx,"operation","terminal.enable","denied",{...target,detail:{reason:"verification_failed"}});
        return error;
      }
      row = this.serverRow(id);
      if (!row) return json({ error: "server not found" }, 404);
      target.server_name = row.name;
      renewal = renewalChange(body, row);
      if (renewal?.error) return rejectRenewal(renewal);
    }
    if (typeof body.name === "string" && body.name.trim()) {
      this.sql.exec("UPDATE servers SET name = ? WHERE id = ?", body.name.trim().slice(0, 64), id);
      this.publicWallCache = null;
      change("server.rename",row.name,body.name.trim().slice(0,64));
    }
    if (typeof body.group === "string") {
      this.sql.exec("UPDATE servers SET group_name = ? WHERE id = ?",
        body.group.trim().slice(0, 64), id);
      this.publicWallCache = null;
      change("server.group",row.group_name,body.group.trim().slice(0,64));
    }
    if (typeof body.terminal_enabled === "boolean") {
      this.sql.exec("UPDATE servers SET terminal_enabled = ? WHERE id = ?",
        body.terminal_enabled ? 1 : 0, id);
      change(body.terminal_enabled ? "terminal.enable" : "terminal.disable",!!row.terminal_enabled,body.terminal_enabled);
      if (!body.terminal_enabled) this.forceCloseTerminals(id, "permission_revoked",ctx);
    }
    let ref;
    if (body.report_interval !== undefined) {
      this.sql.exec("UPDATE servers SET report_interval = ? WHERE id = ?", body.report_interval, id);
      ref = crypto.randomUUID();
      change("reporting.node",row.report_interval,body.report_interval,ref);
    }
    if (renewal) this.renewals.apply(id, target.server_name, renewal, ctx);
    return json({ server: this.syncReportInterval(this.serverRow(id), this.reportingSeconds(),ref),
      grant_expires_at:body.terminal_enabled === true ? this.auth.grant(session.id,id)?.expires : undefined });
  }

  handleDeleteServer(id, request, session) {
    this.uninstalls.expire(id);
    if (this.uninstalls.locked(id)) return json({error:"job_pending"},409);
    return this.removeServer(id,this.audit.context(request,session));
  }

  removeServer(id,ctx,uninstallJob) {
    const row = this.serverRow(id);
    if (!row) return json({ error: "server not found" }, 404);
    this.forceCloseTerminals(id, "server_deleted",ctx);
    const agent = this.agentSocket(id);
    if (agent) { try { agent.close(4001, "server deleted"); } catch { /* ignore */ } }
    this.metrics.remove(id);
    this.health.cache.delete(id);
    this.activeMetricServers = null;
    this.sql.exec("DELETE FROM alert_state WHERE server_id = ?", id);
    this.sql.exec(
      "UPDATE alert_events SET status = 'recovered', recovered_at = ?, " +
      "duration_ms = MAX(0, ? - started_at) WHERE server_id = ? AND status = 'active'",
      Date.now(), Date.now(), id);
    this.broadcastToBrowsers({ type: "alerts_changed", active_alert_count: this.activeAlertCount() });
    this.plugins.removeServer(id);
    this.reportShares.removeServer(id);
    this.uninstalls.forget(id);
    this.renewals.remove(id);
    if (uninstallJob) this.sql.exec("DELETE FROM alert_events WHERE server_id=?",id);
    this.sql.exec("DELETE FROM servers WHERE id = ?", id);
    this.publicWallCache = null;
    if (!uninstallJob) this.audit.record(ctx,"operation","server.delete","success",{ server_id:id,server_name:row.name });
    this.latest.delete(id);
    this.broadcastToBrowsers({ type: "server_deleted", server_id: id, uninstall_job:uninstallJob });
    this.broadcastToBrowsers({ type: "server_offline", server_id: id });
    return json({ ok: true });
  }

  overviewHistory() {
    return json(this.metrics.overview(Date.now()));
  }

  async handlePutTraffic(id, request, session) {
    const body = await readPluginBody(request);
    if (!this.auth.active(session.id)) return json({error:"unauthorized"}, 401);
    const row = this.serverRow(id);
    if (!row) return json({error:"server not found"}, 404);
    const current = this.metrics.trafficStateFor(row);
    const target = {server_id:id, server_name:row.name};
    const ctx = this.audit.context(request, session);
    const error = validateSettings(body, current);
    if (error) {
      this.audit.record(ctx, "operation", "server.traffic", "failed", {...target, detail:{reason:error}});
      return json({error}, error === "traffic_interface_unavailable" ? 409 : 400);
    }
    const prev = trafficSettings(current);
    const changed = prev.offset_minutes !== body.offset_minutes || prev.interface !== body.interface;
    const now = Date.now();
    if (changed) {
      this.metrics.changeTraffic(id, current, body, now);
      const description = s => (s.interface ?? "全部网卡") + " · UTC " +
        (s.offset_minutes >= 0 ? "+" : "") + s.offset_minutes / 60;
      this.audit.record(ctx, "operation", "server.traffic", "success", {...target,
        detail:{from:description(prev), to:description(body)}});
    }
    const fresh = changed ? this.serverRow(id) : row;
    const traffic = this.metrics.traffic(fresh, now);
    const daily_traffic = this.metrics.dailyTraffic(fresh, now);
    if (changed) this.broadcastToBrowsers({type:"traffic_updated", server_id:id, traffic},
      null, () => ({daily_traffic}));
    return json({traffic, daily_traffic});
  }

  handleHistory(id, url) {
    const row = this.serverRow(id);
    if (!row) return json({ error: "server not found" }, 404);
    const now = Date.now();
    const daily = url.searchParams.get("traffic") === "daily" && this.metrics.dailyTraffic(row, now);
    // A date change or retry needs just the counters, not the chart samples.
    if (daily && !url.searchParams.has("hours")) return json({ server_id: id, daily_traffic: daily });
    const hours = Math.min(168, Math.max(1, num(url.searchParams.get("hours"), 24)));
    const result = this.metrics.history(row, hours, now);
    if (daily) result.daily_traffic = daily;
    return json(result);
  }

  // -- Agent WebSocket ---------------------------------------------------------

  async handleAgentConnect(request) {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "expected websocket upgrade" }, 426);
    }
    const serverId = request.headers.get("x-server-id") || "";
    const auth = request.headers.get("authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    // Never authenticate against a hash read before a concurrent reissue.
    const digest = serverId && token ? await sha256Hex(token) : null;
    const row = digest ? this.serverRow(serverId) : null;
    if (!row || !safeEqual(digest, row.token_hash)) {
      return json({ error: "unauthorized" }, 401);
    }
    // Never replace an installation during a claimed cleanup.
    const removal = this.uninstalls.view(serverId);
    if (removal?.status === "accepted" && removal.expires > Date.now())
      return json({error:"uninstall_busy"},409);
    // One live agent connection per server: replace any previous socket.
    // A closing socket can still own a pending sample when its successor
    // arrives before webSocketClose. Drain it before accepting the new one.
    const replacing = !!this.agentSocket(serverId);
    for (const previous of this.ctx.getWebSockets("agent:" + serverId)) {
      const prior = previous.deserializeAttachment();
      if (!prior || prior.offline_notified) continue;
      this.metrics.flush(prior);
      row.last_seen = Math.max(row.last_seen || 0, prior.metric_point?.[0] || 0);
      this.plugins.disconnect(prior);
      delete prior.metric_point;
      previous.serializeAttachment({ ...prior, offline_notified:true });
      try { previous.close(4000, "replaced by new connection"); } catch { /* already closed */ }
    }

    // Network identity injected by the Worker from request.cf (trusted
    // header; client-sent copies are stripped at the edge entry).
    let net = null;
    try { net = JSON.parse(request.headers.get("x-fp-net") || "null"); } catch { net = null; }
    if (net && typeof net === "object") {
      const str = (v, n = 80) => (typeof v === "string" && v ? v.slice(0, n) : "");
      net = {
        ...edgeCoordinates(net),
        ip: str(net.ip, 64), country: str(net.country, 8), city: str(net.city),
        region: str(net.region), colo: str(net.colo, 8),
        asn: Number.isFinite(Number(net.asn)) && Number(net.asn) > 0 ? Number(net.asn) : null,
        as_org: str(net.as_org, 120), updated_at: Date.now(),
      };
      if (!net.ip && !net.country && !net.city && !net.asn && !net.as_org && net.latitude == null) net = null;
    } else net = null;

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, ["agent", `agent:${serverId}`]);
    const now = Date.now();
    server.serializeAttachment({ role: "agent", server_id: serverId, connection: crypto.randomUUID(), connected_at: now });
    this.sql.exec("UPDATE servers SET last_seen = ?, net_json = COALESCE(?,net_json), health_history = ? WHERE id = ?",
      now, net ? JSON.stringify(net) : null, this.health.reconnect(row, now, replacing), serverId);
    this.broadcastToBrowsers({ type: "server_online", server_id: serverId, plugins_pending: true, ...(net ? { net } : {}) });
    this.onServerBackOnline(serverId);
    return new Response(null, { status: 101, webSocket: client });
  }

  // -- Browser WebSocket ---------------------------------------------------------

  handleBrowserConnect(request, session) {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "expected websocket upgrade" }, 426);
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, ["browser"]);
    const visible = new URL(request.url).searchParams.get("hidden") !== "1";
    server.serializeAttachment({ role: "browser", visible, detail: null, session: session.id, expires: session.expires, term_sessions: [], pending_replays: {},
      audit: this.audit.context(request,session) });
    this.cleanupStaleTermSessions();
    syncMetricDemand(this);
    const seconds = this.reportingSeconds();
    server.send(JSON.stringify({
      type: "snapshot", servers: this.listServers(seconds), agent_release: this.agentUpdates.view(), reporting: { seconds }, term_sessions: this.listTermSessions(),
      alert_channels: alertChannels(this),
      alerts: this.listAlertEvents("all", 200), active_alert_count: this.activeAlertCount(),
    }));
    return new Response(null, { status: 101, webSocket: client });
  }

  // -- Hibernation message handlers -------------------------------------------

  async webSocketMessage(ws, message) {
    let att = ws.deserializeAttachment() || {};
    const isBinary = typeof message !== "string";

    if (att.role === "agent") {
      if (isBinary) return this.onAgentTermOutput(att.server_id, message);
      let msg;
      try { msg = JSON.parse(message); } catch { return; }
      if (!msg) return;
      if (msg.type === "ping") {
        // Agent RTT probe (every ~30s): echo its timestamp back as pong.
        try { ws.send(JSON.stringify({ type: "pong", ts: num(msg.ts) })); } catch { /* ignore */ }
      }
      else if (msg.type === "agent_uninstall_ack") {
        if (message.length <= 384 && strictTokens(message) && this.agentSocket(att.server_id) === ws)
          this.uninstalls.ack(att,msg);
      }
      else if (msg.type === "hello" || msg.type === "plugins_updated" || msg.type === "plugin_managed") {
        await this.plugins.ready();
        if (this.agentSocket(att.server_id) !== ws) return;
        att = ws.deserializeAttachment(); // another frame may have refreshed the inventory while restoring
        if (message.length > 73728 || !strictTokens(message)) return;
        const managed = msg.type === "plugin_managed";
        const info = managed ? this.plugins.managed(att, msg) :
          inventory(msg,this.plugins.registry,true,msg.type === "hello" ? undefined : att);
        if (!info) return;
        const row = this.serverRow(att.server_id);
        if (!row) return;
        const previous = currentPlugins(att, row);
        if (info.plugins_reported_at) this.plugins.automation.reconcile(att.server_id,info.plugins);
        if (previous) this.plugins.invalidate(att.server_id, previous, info.plugins);
        // Only this socket's hello selects a Linux artifact. Never trust
        // a browser-supplied architecture or a previous connection's hello.
        if (msg.type === "hello") {
          att.arch = ["x86_64","aarch64"].includes(msg.arch) ? msg.arch : null;
          att.agent_version = typeof msg.agent_version === "string" && msg.agent_version.length <= 29 ?
            msg.agent_version : "";
          att.uninstall_v1 = !!att.arch && msg.uninstall_v1 === true && !info.legacy_plugins;
          att.generic = info.capabilities.includes("plugin_generic_v1");
          att.ssh_summary = info.capabilities.includes(sshSummary.capability);
          att.ssh_install = !!att.arch && info.capabilities.includes(sshSummary.installCapability);
          att.benchmark = info.capabilities.includes(benchmark.capability);
          att.region_speed_pool = info.capabilities.includes(poolCapability);
          const seconds = msg.report_interval_secs;
          att.report_supported = Array.isArray(msg.capabilities) && msg.capabilities.includes("report_interval_v1") &&
            Number.isSafeInteger(seconds) && seconds > 0;
          att.report_local = att.report_actual = att.report_supported ? seconds : null;
          att.adaptive = att.report_supported && msg.capabilities.includes("adaptive_metrics_v1");
          delete att.demand;
          delete att.threshold;
          delete att.report_target;
          delete att.report_ref;
          if (att.report_supported) info.report_interval_secs = seconds;
        }
        // A later inventory must not negotiate support on behalf of a legacy hello.
        if (!att.generic) info.capabilities = info.capabilities.filter(c => c !== "plugin_generic_v1");
        if (!att.ssh_install) info.capabilities = info.capabilities.filter(c =>
          c !== sshSummary.installCapability && c !== sshSummary.managedCapability);
        // A store-capable Agent can activate the collector without a
        // reconnect. An old Agent may only keep its original local grant.
        if (!att.ssh_summary && !info.capabilities.includes(sshSummary.managedCapability))
          info.capabilities = info.capabilities.filter(c => c !== sshSummary.capability);
        // Two inventories may arrive within the same millisecond. Never
        // resurrect an approval after disabling and re-enabling a plugin.
        if (att.ssh_summary || att.ssh_install) att.summary_generation = crypto.randomUUID();
        if (!att.benchmark) info.capabilities = info.capabilities.filter(c => c !== benchmark.capability);
        if (!att.region_speed_pool) info.capabilities = info.capabilities.filter(c => c !== poolCapability);
        if (att.benchmark_generation)
          this.plugins.confirmations.clear("server=? AND connection=?",att.server_id,att.connection);
        if (att.benchmark) att.benchmark_generation = crypto.randomUUID();
        else delete att.benchmark_generation;
        // Plugin inventory only knows plugin flags. Preserve the interval
        // capability from this connection's hello across inventory refreshes.
        if (att.report_supported) info.capabilities.push("report_interval_v1");
        if (att.adaptive) info.capabilities.push("adaptive_metrics_v1");
        // Keep the full inventory in SQLite, independent of attachment limits.
        delete att.plugins;
        // Keep the protocol choice on this connection even when a follow-up
        // inventory has no version and the last plugin has been removed.
        if (msg.type === "hello") delete att.legacy_agent;
        if (info.plugins_reported_at || info.legacy_plugins) att.legacy_agent = Array.isArray(info.legacy_plugins);
        ws.serializeAttachment({ ...att, capabilities:info.capabilities, plugins_reported_at:info.plugins_reported_at });
        if (msg.type === "hello") {
          this.onAgentHello(att.server_id, msg, info, att.connected_at || 0);
          if (att.adaptive) syncMetricDemand(this, { agent: ws });
        } else {
          if (!row.hello_json) return;
          const hello = { ...JSON.parse(row.hello_json), ...info };
          if (!info.legacy_plugins) delete hello.legacy_plugins;
          this.sql.exec("UPDATE servers SET hello_json = ? WHERE id = ?", JSON.stringify(hello), att.server_id);
          if (!managed && att.ssh_install) this.advanced.inventory(att,info);
          this.broadcastToBrowsers({ type: "plugins_updated", server_id: att.server_id, hello,
            ...(managed ? { request_id: msg.request_id, action: msg.action } : {}) });
        }
      }
      else if (msg.type === "report_interval") this.acknowledgeReportInterval(ws, att, msg.seconds);
      else if (["plugin_started","plugin_error","plugin_result"].includes(msg.type)) {
        await this.plugins.ready();
        if (this.agentSocket(att.server_id) === ws) this.plugins.message(ws.deserializeAttachment(), msg, message);
      }
      else if (msg.type === "metrics") {
        if (this.agentSocket(att.server_id) === ws) this.onAgentMetrics(att.server_id, msg, ws);
      }
      else if (msg.type === "term_closed" && validSessionId(msg.session_id)) {
        if (this.agentSocket(att.server_id) !== ws) return;
        const reason = msg.reason === "idle_timeout" ? "idle_timeout" : "exit";
        this.removeTermSession(msg.session_id, att.server_id, reason);
      } else if (msg.type === "term_error" && validSessionId(msg.session_id)) {
        if (this.agentSocket(att.server_id) !== ws ||
            this.termSessionRow(msg.session_id)?.server_id !== att.server_id) return;
        this.removeTermSession(msg.session_id, att.server_id, "exit", "agent_error");
        this.broadcastToBrowsers({
          type: "error", message: String(msg.message || "terminal error"),
          session_id: msg.session_id, server_id: att.server_id,
        });
      } else if (msg.type === "term_attached" && validSessionId(msg.session_id)) {
        // Replay frame already routed by attach_id; confirm to that browser.
        if (this.agentSocket(att.server_id) !== ws) return;
        const target = this.browserWithPendingReplay(msg.attach_id);
        const row = this.termSessionRow(msg.session_id);
        if (target && target.session_id === msg.session_id && row?.server_id === att.server_id) {
          this.termAudit(target.ws,"attach","success",row);
          const pending = { ...(target.att.pending_replays || {}) };
          delete pending[msg.attach_id];
          target.ws.serializeAttachment({ ...target.att, pending_replays: pending });
          try {
            target.ws.send(JSON.stringify({
              type: "term_attached", session_id: msg.session_id, server_id: att.server_id,
            }));
          } catch { /* ignore */ }
        }
      }
      // Agent "pong" (reply to a server ping) needs no action.
      return;
    }

    if (att.role === "browser") {
      if (!att.session || !(att.expires > Date.now())) return ws.close(4001, "session expired");
      const subscribed = sid => validSessionId(sid) && att.term_sessions?.includes(sid);
      if (isBinary) {
        // Terminal input, routed by the session_id in the frame header.
        const frame = parseTermFrame(message);
        if (!frame || !subscribed(frame.session_id)) return;
        const row = this.termSessionRow(frame.session_id);
        if (!row) return;
        const agent = this.agentSocket(row.server_id);
        if (agent) { try { agent.send(message); } catch { /* ignore */ } }
        this.touchTermSession(frame.session_id);
        return;
      }
      let msg;
      try { msg = JSON.parse(message); } catch { return; }
      if (!msg) return;
      if (msg.type === "metric_view") updateMetricView(this, ws, att, msg);
      else if (msg.type === "term_open") this.onBrowserTermOpen(ws, msg);
      else if (msg.type === "term_attach") this.onBrowserTermAttach(ws, msg);
      else if (msg.type === "term_resize") {
        const row = subscribed(msg.session_id) ? this.termSessionRow(msg.session_id) : null;
        if (row) {
          const agent = this.agentSocket(row.server_id);
          if (agent) {
            try {
              agent.send(JSON.stringify({
                type: "term_resize", session_id: msg.session_id,
                cols: num(msg.cols, 80), rows: num(msg.rows, 24),
              }));
            } catch { /* ignore */ }
          }
        }
      } else if (msg.type === "term_close") {
        // Manual close is the only browser action that ends a session.
        if (subscribed(msg.session_id)) {
          const row = this.termSessionRow(msg.session_id);
          if (row) {
            const agent = this.agentSocket(row.server_id);
            if (agent) {
              try {
                agent.send(JSON.stringify({ type: "term_close", session_id: msg.session_id }));
              } catch { /* ignore */ }
            }
            this.removeTermSession(msg.session_id, row.server_id, "closed", "manual", att.audit);
          }
        }
      } else if (msg.type === "ping") {
        try { ws.send(JSON.stringify({ type: "pong" })); } catch { /* ignore */ }
      }
    }
  }

  // -- terminal session registry ----------------------------------------------

  termSessionRow(sessionId) {
    return this.sql.exec(
      "SELECT * FROM term_sessions WHERE session_id = ?", sessionId,
    ).toArray()[0] || null;
  }

  listTermSessions() {
    return this.sql.exec(
      "SELECT session_id, server_id, created_at, last_active FROM term_sessions ORDER BY created_at ASC",
    ).toArray();
  }

  touchTermSession(sessionId) {
    const now = Date.now();
    if (now - (this.termTouchedAt.get(sessionId) || 0) < 30_000) return;
    this.termTouchedAt.set(sessionId, now);
    this.sql.exec("UPDATE term_sessions SET last_active = ? WHERE session_id = ?", now, sessionId);
  }

  cleanupStaleTermSessions() {
    const stale = this.sql.exec(
      "SELECT session_id, server_id FROM term_sessions WHERE last_active < ?",
      Date.now() - TERM_SESSION_TTL_MS,
    ).toArray();
    for (const row of stale) this.removeTermSession(row.session_id, row.server_id, "idle_timeout", "stale");
  }

  subscribeBrowser(ws, sessionId) {
    const att = ws.deserializeAttachment() || { role: "browser", term_sessions: [], pending_replays: {} };
    const subs = new Set(att.term_sessions || []);
    subs.add(sessionId);
    ws.serializeAttachment({ ...att, term_sessions: [...subs] });
  }

  unsubscribeAllBrowsers(sessionId) {
    for (const b of this.ctx.getWebSockets("browser")) {
      const att = b.deserializeAttachment() || {};
      if ((att.term_sessions || []).includes(sessionId)) {
        b.serializeAttachment({
          ...att,
          term_sessions: att.term_sessions.filter((id) => id !== sessionId),
        });
      }
    }
  }

  browserWithPendingReplay(attachId) {
    if (!attachId) return null;
    for (const b of this.ctx.getWebSockets("browser")) {
      const att = b.deserializeAttachment() || {};
      if (att.expires > Date.now() && att.term_sessions?.includes(att.pending_replays?.[attachId])) {
        return { ws: b, att, session_id: att.pending_replays[attachId] };
      }
    }
    return null;
  }

  // The PTY routing ID must never become a searchable audit identifier.
  termAudit(ws, action, status, row, detail = {}) {
    const source = ws ? ws.deserializeAttachment()?.audit || {actor:"admin"} : null;
    this.audit.record(source,"terminal","terminal." + action,status,{
      server_id:row.server_id, ref:row.audit_ref, detail,
    });
  }

  removeTermSession(sessionId, serverId, reason, cause = reason, source = null) {
    const row = this.termSessionRow(sessionId);
    // Ignore duplicate receipts and events from another server.
    if (!row || row.server_id !== serverId) return;
    this.sql.exec("DELETE FROM term_sessions WHERE session_id = ?", sessionId);
    this.termTouchedAt.delete(sessionId);
    this.unsubscribeAllBrowsers(sessionId);
    this.audit.record(source,"terminal","terminal.close",["agent_error","offline"].includes(cause) ? "failed" : "closed",{
      server_id:serverId, ref:row.audit_ref,
      detail:{reason:cause,duration_ms:Math.max(0,Date.now()-row.created_at)},
    });
    this.broadcastToBrowsers({type:"term_closed",session_id:sessionId,server_id:serverId,reason});
  }

  // Close every session of one server (permission off / server deleted).
  forceCloseTerminals(serverId, cause, source) {
    this.auth.revokeServer(serverId, cause === "permission_revoked");
    const rows = this.sql.exec(
      "SELECT session_id FROM term_sessions WHERE server_id = ?", serverId,
    ).toArray();
    if (!rows.length) return;
    const agent = this.agentSocket(serverId);
    if (agent) { try { agent.send(JSON.stringify({ type: "term_close_all" })); } catch { /* ignore */ } }
    for (const row of rows) this.removeTermSession(row.session_id, serverId, "closed", cause,source);
  }

  onAgentTermOutput(serverId, message) {
    const frame = parseTermFrame(message);
    if (!frame) return;
    const row = this.termSessionRow(frame.session_id);
    if (!row || row.server_id !== serverId) return;
    this.touchTermSession(frame.session_id);
    if (frame.flags & FRAME_FLAG_REPLAY) {
      // Payload: [attach_id_len][attach_id][data]. Deliver only to the
      // browser that asked for the replay, with the prefix stripped.
      const payload = frame.payload;
      if (!payload.length) return;
      const attachLen = payload[0];
      const attachId = new TextDecoder().decode(payload.subarray(1, 1 + attachLen));
      const data = payload.subarray(1 + attachLen);
      const target = this.browserWithPendingReplay(attachId);
      const out = encodeTermFrame(frame.session_id, FRAME_FLAG_REPLAY, data);
      if (target && target.session_id === frame.session_id) {
        // Keep the pending entry: the following term_attached uses it to
        // find this browser, then clears it.
        try { target.ws.send(out); } catch { /* ignore */ }
      }
      return;
    }
    for (const b of this.ctx.getWebSockets("browser")) {
      const att = b.deserializeAttachment();
      if (att?.expires > Date.now() && att.term_sessions?.includes(frame.session_id)) {
        try { b.send(message); } catch { /* ignore */ }
      }
    }
  }

  termError(ws, message, sessionId, serverId, action = "open") {
    const reason = message === "terminal_auth_required" ? message
      : message === "terminal is not enabled for this server" ? "terminal_disabled"
      : message === "server is offline" ? "offline"
      : message.includes("上限") ? "limit"
      : message === "terminal session already exists" ? "duplicate" : "invalid_request";
    const server = this.serverRow(serverId);
    const row = validSessionId(sessionId) && this.termSessionRow(sessionId);
    this.termAudit(ws,action,reason.startsWith("terminal_") ? "denied" : "failed",
      {server_id:server?.id,audit_ref:row?.server_id === serverId ? row.audit_ref : ""},{reason});
    try {
      ws.send(JSON.stringify({ type: "error", message, session_id: sessionId, server_id: serverId }));
    } catch { /* ignore */ }
  }

  onBrowserTermOpen(ws, msg) {
    const serverId = String(msg.server_id || "");
    const sessionId = msg.session_id;
    if (!validSessionId(sessionId)) return this.termError(ws, "invalid session_id", sessionId, serverId);
    const row = this.serverRow(serverId);
    if (!row) return this.termError(ws, "server not found", sessionId, serverId);
    if (!row.terminal_enabled) {
      return this.termError(ws, "terminal is not enabled for this server", sessionId, serverId);
    }
    if (this.uninstalls.locked(serverId)) return this.termError(ws,"卸载任务进行中",sessionId,serverId);
    const grant = this.auth.grant(ws.deserializeAttachment().session, serverId);
    if (!grant) {
      return this.termError(ws, "terminal_auth_required", sessionId, serverId);
    }
    const agent = this.agentSocket(serverId);
    if (!agent) return this.termError(ws, "server is offline", sessionId, serverId);
    this.cleanupStaleTermSessions();
    if (this.termSessionRow(sessionId)) {
      return this.termError(ws, "terminal session already exists", sessionId, serverId);
    }
    const perServer = this.sql.exec(
      "SELECT COUNT(*) AS n FROM term_sessions WHERE server_id = ?", serverId,
    ).toArray()[0].n;
    if (perServer >= MAX_TERM_PER_SERVER) {
      return this.termError(ws, `该服务器终端已达上限（${MAX_TERM_PER_SERVER} 个）`, sessionId, serverId);
    }
    const total = this.sql.exec("SELECT COUNT(*) AS n FROM term_sessions").toArray()[0].n;
    if (total >= MAX_TERM_TOTAL) {
      return this.termError(ws, `终端总数已达上限（${MAX_TERM_TOTAL} 个）`, sessionId, serverId);
    }
    const now = Date.now(), ref = crypto.randomUUID();
    this.sql.exec(
      "INSERT INTO term_sessions (session_id, server_id, created_at, last_active, audit_ref) VALUES (?, ?, ?, ?, ?)",
      sessionId, serverId, now, now, ref,
    );
    // Agent 0.4.x has no PTY-ready ACK. Record acceptance by the Hub only.
    this.termAudit(ws,"open","pending",{server_id:serverId,audit_ref:ref},{verification:grant.verification});
    this.termTouchedAt.set(sessionId, now);
    this.subscribeBrowser(ws, sessionId);
    try {
      agent.send(JSON.stringify({
        type: "term_open", session_id: sessionId,
        cols: num(msg.cols, 80), rows: num(msg.rows, 24),
      }));
    } catch {
      this.removeTermSession(sessionId,serverId,"exit","offline");
      return;
    }
    this.broadcastToBrowsers({ type: "term_opened", session_id: sessionId, server_id: serverId });
  }

  onBrowserTermAttach(ws, msg) {
    const serverId = String(msg.server_id || "");
    const sessionId = msg.session_id;
    if (!validSessionId(sessionId)) return this.termError(ws, "invalid session_id", sessionId, serverId,"attach");
    const row = this.termSessionRow(sessionId);
    if (!row || row.server_id !== serverId) {
      this.termAudit(ws,"attach","failed",{server_id:this.serverRow(serverId)?.id},{reason:"lost"});
      // Session is gone (closed / expired / agent restarted): tell the
      // panel so it can mark the tab closed.
      try {
        ws.send(JSON.stringify({
          type: "term_closed", session_id: sessionId, server_id: serverId, reason: "exit",
        }));
      } catch { /* ignore */ }
      return;
    }
    const browser = ws.deserializeAttachment();
    if (!this.serverRow(serverId)?.terminal_enabled ||
        (!browser.term_sessions?.includes(sessionId) && !this.auth.granted(browser.session, serverId))) {
      return this.termError(ws, "terminal_auth_required", sessionId, serverId,"attach");
    }
    // Subscribe before the agent check: if the agent is mid-reconnect the
    // registry row and this subscription both survive, live output resumes
    // on its own, and the panel retries attach on server_online for the
    // replay. term_waiting (not error) tells the panel to show
    // "reconnecting" and keep the tab, never to close it.
    this.subscribeBrowser(ws, sessionId);
    const agent = this.agentSocket(serverId);
    if (!agent) {
      try {
        ws.send(JSON.stringify({
          type: "term_waiting", session_id: sessionId, server_id: serverId,
        }));
      } catch { /* ignore */ }
      return;
    }
    const attachId = randomToken(9);
    const att = ws.deserializeAttachment() || { role: "browser", term_sessions: [], pending_replays: {} };
    ws.serializeAttachment({
      ...att,
      pending_replays: { ...(att.pending_replays || {}), [attachId]: sessionId },
    });
    this.touchTermSession(sessionId);
    try {
      const attach = { type: "term_attach", session_id: sessionId, attach_id: attachId };
      // Preserve the PTY size when a hidden/background pane attaches
      // without a trustworthy fitted size.
      if (Number(msg.cols) > 0 && Number(msg.rows) > 0) {
        attach.cols = num(msg.cols, 80);
        attach.rows = num(msg.rows, 24);
      }
      agent.send(JSON.stringify(attach));
    } catch { this.termAudit(ws,"attach","failed",row,{reason:"offline"}); }
  }

  onAgentHello(serverId, msg, info, connectedAt = 0) {
    const hello = {
      hostname: String(msg.hostname || ""), os: String(msg.os || ""),
      kernel: String(msg.kernel || ""), cpu_model: String(msg.cpu_model || ""),
      cpu_cores: num(msg.cpu_cores), arch: String(msg.arch || ""),
      agent_version: String(msg.agent_version || ""),
      ...info,
    };
    this.sql.exec("UPDATE servers SET hello_json = ?, last_seen = ? WHERE id = ?",
      JSON.stringify(hello), Date.now(), serverId);
    this.broadcastToBrowsers({ type: "server_online", server_id: serverId, hello,
      uninstall_available:this.agentSocket(serverId)?.deserializeAttachment()?.uninstall_v1 === true });
    const row = this.serverRow(serverId);
    if (row) this.syncReportInterval(row);
    this.reconcileTermSessions(serverId, msg.term_sessions, connectedAt);
  }

  // Agent hello lists its live terminal sessions (they survive agent WS
  // reconnects). Registry rows the agent no longer has are dead; sessions
  // the registry lost (e.g. DO state reset) are re-registered.
  reconcileTermSessions(serverId, reported, connectedAt = 0) {
    if (!Array.isArray(reported)) return;
    if (!this.serverRow(serverId)?.terminal_enabled) {
      if (reported.length) {
        try { this.agentSocket(serverId)?.send(JSON.stringify({ type: "term_close_all" })); }
        catch { /* retry on next hello */ }
      }
      return;
    }
    const live = new Set(reported.filter(validSessionId));
    const rows = this.sql.exec(
      "SELECT session_id, created_at, server_id, audit_ref FROM term_sessions WHERE server_id = ?", serverId,
    ).toArray();
    for (const row of rows) {
      // Only reap rows that predate this agent connection: a session opened
      // after connect (whose term_open may be processed before this hello)
      // is not in the hello list yet and must not be deleted.
      if (!live.has(row.session_id) && row.created_at < connectedAt) {
        this.removeTermSession(row.session_id, serverId, "exit", "lost");
      } else if (live.has(row.session_id) && row.created_at < connectedAt) {
        this.termAudit(null,"restore","success",row);
      }
    }
    const known = new Set(rows.map((r) => r.session_id));
    const now = Date.now();
    for (const sid of live) {
      if (!known.has(sid)) {
        const ref = crypto.randomUUID();
        const result = this.sql.exec(
          "INSERT OR IGNORE INTO term_sessions (session_id, server_id, created_at, last_active, audit_ref) VALUES (?, ?, ?, ?, ?)",
          sid, serverId, now, now, ref,
        );
        if (result.rowsWritten) this.termAudit(null,"restore","success",{server_id:serverId,audit_ref:ref});
      }
    }
    this.broadcastToBrowsers({ type: "term_sessions", term_sessions: this.listTermSessions() });
  }

  onAgentMetrics(serverId, msg, ws = null) {
    const receivedAt = Date.now();
    const data = {
      ts: num(msg.ts, receivedAt),
      cpu_pct: metricValue(msg.cpu_pct,100),
      mem_used: metricValue(msg.mem_used), mem_total: metricValue(msg.mem_total),
      swap_used: metricValue(msg.swap_used), swap_total: metricValue(msg.swap_total),
      disk_used: metricValue(msg.disk_used), disk_total: metricValue(msg.disk_total),
      iowait_pct: metricValue(msg.iowait_pct,100), steal_pct: metricValue(msg.steal_pct,100),
      cpu_psi: metricValue(msg.cpu_psi,100), mem_psi: metricValue(msg.mem_psi,100), io_psi: metricValue(msg.io_psi,100),
      net_rx_bps: num(msg.net_rx_bps), net_tx_bps: num(msg.net_tx_bps),
      net_rx_total: num(msg.net_rx_total), net_tx_total: num(msg.net_tx_total),
      load1: metricValue(msg.load1), load5: num(msg.load5), load15: num(msg.load15),
      uptime_sec: num(msg.uptime_sec), tcp_conn: num(msg.tcp_conn),
      process_count: num(msg.process_count),
      // Agent-measured WS RTT (ping/pong every ~30s); null for old agents.
      latency_ms: Number.isFinite(Number(msg.latency_ms)) &&
        Number(msg.latency_ms) > 0 && Number(msg.latency_ms) < 60_000
        ? Math.round(Number(msg.latency_ms) * 10) / 10 : null,
    };
    this.latest.set(serverId, { data, receivedAt });
    // Only receipt time participates in storage throttling. Never trust Agent clocks.
    const alert = this.checkMetricAlerts(serverId, data);
    const sampled = this.metrics.store(serverId, receivedAt, data, ws, msg, alert);
    const health_history = sampled ? this.health.sampled(serverId, receivedAt, data.latency_ms) : undefined;
    const traffic = sampled ? this.metrics.trafficFor(serverId, receivedAt) : undefined;
    this.broadcastToBrowsers({ type: "metrics", server_id: serverId, data, health_history, traffic },
      null, sampled ? () => ({ daily_traffic: this.metrics.dailyTraffic({ id: serverId }, receivedAt) }) : null);
  }

  agentOffline(serverId, attachment) {
    this.metrics.flush(attachment);
    for (const row of this.sql.exec("SELECT server_id,audit_ref FROM term_sessions WHERE server_id=?",serverId).toArray()) {
      this.termAudit(null,"disconnect","pending",row,{reason:"offline"});
    }
    const last = this.latest.get(serverId)?.receivedAt;
    if (last && !attachment?.tree) {
      this.sql.exec("UPDATE servers SET last_seen = ? WHERE id = ? AND (last_seen IS NULL OR last_seen < ?)",
        last, serverId, last);
    }
    this.broadcastToBrowsers({ type: "server_offline", server_id: serverId });
    this.scheduleOfflineCheck();
  }

  webSocketClose(ws, code, reason) {
    const att = ws.deserializeAttachment() || {};
    if (att.role === "browser") {
      this.auth.touch(att.session, att.expires);
      syncMetricDemand(this, { exclude: ws });
    }
    if (att.role === "agent" && att.server_id) {
      this.plugins.disconnect(att);
      // Only report offline if no replacement socket for this server remains.
      // Terminal sessions are NOT closed here: shells live in the agent and
      // survive its WS reconnect; hello reconciliation / idle expiry cleans
      // up the ones that really died.
      if (!att.offline_notified && !this.onlineAgents(ws).has(att.server_id)) this.agentOffline(att.server_id, att);
    }
    // Browser disconnect deliberately does nothing to terminal sessions:
    // they keep running and can be reattached on reconnect.
    try { ws.close(code, reason); } catch { /* already closed */ }
  }

  webSocketError(ws) {
    const att = ws.deserializeAttachment() || {};
    if (att.role === "browser") {
      this.auth.touch(att.session, att.expires);
      syncMetricDemand(this, { exclude: ws });
    }
    if (att.role === "agent") this.plugins.disconnect(att);
    // Same rule as webSocketClose: an agent socket error never deletes
    // terminal registry rows; shells live in the agent and hello
    // reconciliation after reconnect decides what really died.
    if (att.role === "agent" && att.server_id && !att.offline_notified && !this.onlineAgents(ws).has(att.server_id)) {
      ws.serializeAttachment({...att, offline_notified:true});
      this.agentOffline(att.server_id, att);
    }
    // Reap the errored socket so agentSocket() cannot hand it out again.
    try { ws.close(1011, "websocket error"); } catch { /* already closed */ }
  }
}
