// NodePulse server — Cloudflare Worker + single Hub Durable Object.
//
// Architecture (single-user MVP):
//   Browser panel ──HTTPS/WS──▶ Worker ──▶ Hub DO (idFromName("hub"))
//   VPS Agent     ──WSS───────▶ Worker ──▶ Hub DO
//   Static panel files in public/ are served same-origin via the ASSETS binding.
//
// The Hub uses the WebSocket Hibernation API (ctx.acceptWebSocket) so idle
// connections do not keep the DO awake/billed. Every accepted socket carries
// a serialized attachment plus tags ("agent", "agent:<id>", "browser"); both
// survive hibernation. Browser attachments hold {role, term_sessions:[ids],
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

const SESSION_COOKIE = "np_session";
const SESSION_TTL_SEC = 7 * 24 * 3600;
const METRICS_STORE_INTERVAL_MS = 30_000; // downsample: at most 1 row / 30s / server
const METRICS_RETENTION_MS = 7 * 24 * 3600 * 1000;
const MAX_TERM_PER_SERVER = 4;
const MAX_TERM_TOTAL = 16;
// Agent closes shells after 10 min without input/output; registry rows
// older than that (+grace) with no activity are stale and cleaned up.
const TERM_SESSION_TTL_MS = 11 * 60 * 1000;
const FRAME_VERSION = 1;
const FRAME_FLAG_REPLAY = 0x01;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const enc = new TextEncoder();

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

function base64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64urlDecode(str) {
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Constant-time-ish comparison over equal-length hex/base64 strings.
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hmac(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return base64url(new Uint8Array(sig));
}

function randomToken(bytes = 32) {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

// --- TOTP (RFC 6238, SHA-1, 30s step, 6 digits) ---------------------------
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32Encode(bytes) {
  let bits = 0, value = 0, out = "";
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0, value = 0; const out = [];
  for (const c of clean) {
    value = (value << 5) | B32.indexOf(c); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out);
}
async function totpCode(secretB32, counter) {
  const key = await crypto.subtle.importKey(
    "raw", base32Decode(secretB32), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const msg = new Uint8Array(8);
  let c = BigInt(counter);
  for (let i = 7; i >= 0; i--) { msg[i] = Number(c & 255n); c >>= 8n; }
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  const off = sig[sig.length - 1] & 15;
  const code = (((sig[off] & 127) << 24) | (sig[off + 1] << 16) |
    (sig[off + 2] << 8) | sig[off + 3]) % 1_000_000;
  return String(code).padStart(6, "0");
}
// Returns matched counter or -1. Window +-1 step; caller enforces anti-replay.
async function verifyTotp(secretB32, code, nowMs = Date.now()) {
  const given = String(code || "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(given)) return -1;
  const counter = Math.floor(nowMs / 30000);
  for (const delta of [0, -1, 1]) {
    if (safeEqual(await totpCode(secretB32, counter + delta), given)) return counter + delta;
  }
  return -1;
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

function parseCookies(request) {
  const out = {};
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// Session cookie value: "<expUnixSec>.<base64url HMAC-SHA256(exp)>"
async function makeSessionCookie(env, url) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
  const sig = await hmac(env.SESSION_SECRET, String(exp));
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${SESSION_COOKIE}=${exp}.${sig}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_TTL_SEC}${secure}`;
}

async function isLoggedIn(request, env) {
  if (!env.SESSION_SECRET) return false;
  const raw = parseCookies(request)[SESSION_COOKIE];
  if (!raw) return false;
  const dot = raw.indexOf(".");
  if (dot < 1) return false;
  const exp = Number(raw.slice(0, dot));
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const expected = await hmac(env.SESSION_SECRET, String(exp));
  return safeEqual(raw.slice(dot + 1), expected);
}

// ---------------------------------------------------------------------------
// Worker entry: route API/WS to the Hub DO, everything else to static assets.
// ---------------------------------------------------------------------------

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
    if (path.startsWith("/api/") || path === "/ws/agent" || path === "/ws/browser") {
      const stub = env.HUB.get(env.HUB.idFromName("hub"));
      // x-np-net is set only here, from request.cf; strip any client-sent
      // copy so agents cannot spoof their region/IP/ASN.
      const headers = new Headers(request.headers);
      headers.delete("x-np-net");
      if (path === "/ws/agent") {
        const net = netInfoFromRequest(request, env);
        if (net) headers.set("x-np-net", JSON.stringify(net));
      }
      return stub.fetch(new Request(request, { headers }));
    }
    if (env.ASSETS) return env.ASSETS.fetch(request);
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
    // In-memory latest metrics per server. Lost on hibernation by design:
    // snapshot falls back to the newest SQLite row until the agent's next
    // metrics frame (<=5s after wake) repopulates it.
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
    this.lastStoredAt = new Map();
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
    // net_json: {ip,country,city,region,colo,asn,as_org} from request.cf.
    try { this.sql.exec("ALTER TABLE servers ADD COLUMN net_json TEXT"); }
    catch { /* column already exists */ }
    try { this.sql.exec("ALTER TABLE metrics ADD COLUMN latency_ms REAL"); }
    catch { /* column already exists */ }
  }

  // -- connection bookkeeping (hibernation-safe: tags + attachments) --------

  onlineServerIds(excludeWs = null) {
    const ids = new Set();
    for (const ws of this.ctx.getWebSockets("agent")) {
      if (ws === excludeWs || ws.readyState !== 1) continue;
      const att = ws.deserializeAttachment();
      if (att?.server_id) ids.add(att.server_id);
    }
    return ids;
  }

  agentSocket(serverId) {
    // Skip sockets that are closing/closed but not yet reaped, so a
    // terminal attach right after an agent drop gets term_waiting (and
    // retries on reconnect) instead of vanishing into a dead socket.
    return this.ctx.getWebSockets(`agent:${serverId}`)
      .find((ws) => ws.readyState === 1) || null;
  }

  broadcastToBrowsers(obj, excludeWs = null) {
    const text = JSON.stringify(obj);
    for (const ws of this.ctx.getWebSockets("browser")) {
      if (ws === excludeWs) continue;
      try { ws.send(text); } catch { /* socket going away */ }
    }
  }

  // -- data access -----------------------------------------------------------

  serverRow(id) {
    return this.sql.exec("SELECT * FROM servers WHERE id = ?", id).toArray()[0] || null;
  }

  latestMetrics(serverId) {
    const mem = this.latest.get(serverId);
    if (mem) return mem;
    const row = this.sql.exec(
      "SELECT ts, cpu_pct, mem_used, mem_total, disk_used, disk_total, net_rx_bps, net_tx_bps, load1, latency_ms " +
      "FROM metrics WHERE server_id = ? ORDER BY ts DESC LIMIT 1", serverId,
    ).toArray()[0];
    return row || null;
  }

  publicServer(row, onlineIds) {
    let hello = null;
    try { hello = row.hello_json ? JSON.parse(row.hello_json) : null; } catch { hello = null; }
    let net = null;
    try { net = row.net_json ? JSON.parse(row.net_json) : null; } catch { net = null; }
    return {
      id: row.id,
      name: row.name,
      group: row.group_name || "",
      terminal_enabled: !!row.terminal_enabled,
      created_at: row.created_at,
      last_seen: row.last_seen,
      online: onlineIds.has(row.id),
      hello,
      net,
      latest: this.latestMetrics(row.id),
    };
  }

  listServers() {
    const onlineIds = this.onlineServerIds();
    return this.sql.exec("SELECT * FROM servers ORDER BY created_at ASC").toArray()
      .map((row) => this.publicServer(row, onlineIds));
  }

  // -- HTTP / WS entry ---------------------------------------------------------

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (path === "/ws/agent") return this.handleAgentConnect(request);
    if (path === "/ws/browser") {
      if (!(await isLoggedIn(request, this.env))) return json({ error: "unauthorized" }, 401);
      return this.handleBrowserConnect(request);
    }

    // Auth endpoints
    if (path === "/api/login" && method === "POST") return this.handleLogin(request, url);
    if (path === "/api/logout" && method === "POST") {
      const secure = url.protocol === "https:" ? "; Secure" : "";
      return json({ ok: true }, 200, {
        "set-cookie": `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${secure}`,
      });
    }
    if (path === "/api/me" && method === "GET") {
      return json({ logged_in: await isLoggedIn(request, this.env) });
    }

    // Everything below requires a session.
    if (!(await isLoggedIn(request, this.env))) return json({ error: "unauthorized" }, 401);

    if (path === "/api/servers" && method === "GET") {
      return json({ servers: this.listServers(), groups: this.listGroups() });
    }
    if (path === "/api/groups" && method === "GET") {
      return json({ groups: this.listGroups() });
    }
    if (path === "/api/alerts" && method === "GET") return this.handleListAlerts(url);
    if (path === "/api/settings/alerts" && method === "GET") return json(this.publicAlertConfig());
    if (path === "/api/settings/alerts" && method === "PUT") return this.handlePutAlerts(request);
    if (path === "/api/settings/alerts/test" && method === "POST") return this.handleTestAlert(request);
    if (path === "/api/settings/totp" && method === "GET") {
      return json({ enabled: !!this.getSetting("totp", {}).enabled });
    }
    if (path === "/api/settings/totp/setup" && method === "POST") return this.handleTotpSetup();
    if (path === "/api/settings/totp/enable" && method === "POST") return this.handleTotpEnable(request);
    if (path === "/api/settings/totp/disable" && method === "POST") return this.handleTotpDisable(request);
    if (path === "/api/servers" && method === "POST") return this.handleCreateServer(request, url);

    const m = path.match(/^\/api\/servers\/([^/]+)(\/history)?$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      if (m[2] === "/history" && method === "GET") return this.handleHistory(id, url);
      if (!m[2] && method === "PATCH") return this.handlePatchServer(id, request);
      if (!m[2] && method === "DELETE") return this.handleDeleteServer(id);
    }
    return json({ error: "not found" }, 404);
  }

  async handleLogin(request, url) {
    if (!this.env.ADMIN_PASSWORD || !this.env.SESSION_SECRET) {
      return json({ error: "server not configured: set ADMIN_PASSWORD and SESSION_SECRET secrets" }, 500);
    }
    let body = {};
    try { body = await request.json(); } catch { /* fall through */ }
    const given = typeof body.password === "string" ? body.password : "";
    const [givenHash, realHash] = await Promise.all([sha256Hex(given), sha256Hex(this.env.ADMIN_PASSWORD)]);
    if (!safeEqual(givenHash, realHash)) return json({ error: "invalid password" }, 401);
    const totp = this.getSetting("totp", {});
    if (totp.enabled) {
      if (!body.totp) return json({ error: "totp_required", totp_required: true }, 401);
      const counter = await verifyTotp(totp.secret, body.totp);
      if (counter < 0 || counter <= (totp.last_counter || 0)) {
        return json({ error: "invalid totp code" }, 401);
      }
      totp.last_counter = counter; // anti-replay
      this.setSetting("totp", totp);
    }
    return json({ ok: true }, 200, { "set-cookie": await makeSessionCookie(this.env, url) });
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
      ...this.getSetting("alerts", {}),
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
  async handlePutAlerts(request) {
    let body = {};
    try { body = await request.json(); } catch { /* fall through */ }
    const c = this.alertConfig();
    if (typeof body.tg_enabled === "boolean") c.tg_enabled = body.tg_enabled;
    if (typeof body.webhook_enabled === "boolean") c.webhook_enabled = body.webhook_enabled;
    // Empty secret fields mean "keep existing" (UI never receives plaintext).
    if (typeof body.tg_bot_token === "string" && body.tg_bot_token.trim()) {
      c.tg_bot_token = body.tg_bot_token.trim();
    }
    if (body.tg_bot_token_clear) c.tg_bot_token = "";
    if (typeof body.tg_chat_id === "string") c.tg_chat_id = body.tg_chat_id.trim().slice(0, 64);
    if (typeof body.webhook_url === "string" && body.webhook_url.trim()) {
      const u = body.webhook_url.trim();
      if (!/^https?:\/\//.test(u)) return json({ error: "webhook_url must start with http(s)://" }, 400);
      c.webhook_url = u;
    }
    if (body.webhook_url_clear) c.webhook_url = "";
    if (body.threshold != null) c.threshold = Math.min(99, Math.max(50, num(body.threshold, 85)));
    if (body.cooldown_min != null) c.cooldown_min = Math.min(1440, Math.max(1, num(body.cooldown_min, 30)));
    this.setSetting("alerts", c);
    return json(this.publicAlertConfig());
  }
  async sendAlert(event) {
    const c = this.alertConfig();
    const results = {};
    const text = event.message;
    if (c.tg_enabled && c.tg_bot_token && c.tg_chat_id) {
      const base = (this.env.ALERT_TG_API_BASE || "https://api.telegram.org").replace(/\/$/, "");
      try {
        const res = await fetch(`${base}/bot${c.tg_bot_token}/sendMessage`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: c.tg_chat_id, text }),
        });
        results.telegram = res.ok ? "ok" : `http_${res.status}`;
      } catch (e) { results.telegram = `error: ${e.message}`; }
    }
    if (c.webhook_enabled && c.webhook_url) {
      try {
        const res = await fetch(c.webhook_url, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify(event),
        });
        results.webhook = res.ok ? "ok" : `http_${res.status}`;
      } catch (e) { results.webhook = `error: ${e.message}`; }
    }
    return results;
  }
  async handleTestAlert(request) {
    let body = {};
    try { body = await request.json(); } catch { /* fall through */ }
    const c = this.alertConfig();
    if (!c.tg_enabled && !c.webhook_enabled) {
      return json({ error: "no alert channel enabled" }, 400);
    }
    const results = await this.sendAlert({
      event: "test", server_id: null, server_name: null, metric: null,
      value: null, threshold: c.threshold, ts: Date.now(),
      message: "✅ NodePulse 测试通知：告警通道配置正常。",
    });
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
  checkMetricAlerts(serverId, data) {
    const c = this.alertConfig();
    const row = this.serverRow(serverId);
    if (!row) return;
    const pctOf = (u, t) => (t > 0 ? (u / t) * 100 : 0);
    const checks = [
      ["cpu", "CPU", data.cpu_pct],
      ["memory", "内存", pctOf(data.mem_used, data.mem_total)],
      ["disk", "磁盘", pctOf(data.disk_used, data.disk_total)],
    ];
    for (const [type, label, value] of checks) {
      const rounded = Math.round(value * 10) / 10;
      if (value > c.threshold) {
        const message = `⚠️ NodePulse 告警：${row.name} ${label} ${value.toFixed(1)}% 超过阈值 ${c.threshold}%`;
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
          recoveryMessage: `🟢 NodePulse 恢复：${row.name} ${label} 已降至 ${value.toFixed(1)}%（阈值 ${c.threshold}%）`,
        });
      }
    }
  }
  offlineDelayMs() { return Math.max(1000, num(this.env.ALERT_OFFLINE_DELAY_MS, 60_000)); }
  scheduleOfflineCheck() {
    // DO alarm wakes us even while hibernating, so offline alerts fire
    // ~offlineDelay after the agent socket drops (default 60s grace so
    // brief reconnects / socket replacement do not alert).
    this.ctx.storage.setAlarm(Date.now() + this.offlineDelayMs()).catch(() => {});
  }
  async alarm() {
    const online = this.onlineServerIds();
    const now = Date.now();
    const rows = this.sql.exec("SELECT * FROM servers").toArray();
    let pending = false;
    for (const row of rows) {
      if (online.has(row.id)) continue;
      const state = this.sql.exec(
        "SELECT * FROM alert_state WHERE server_id = ? AND type = 'offline'", row.id,
      ).toArray()[0];
      if (row.last_seen && now - row.last_seen >= this.offlineDelayMs()) {
        const message = `🔴 NodePulse 告警：${row.name} 已离线（最后上报 ${new Date(row.last_seen).toISOString()}）`;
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
    const message = `🟢 NodePulse 恢复：${row.name} 已重新上线`;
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

  // -- TOTP two-factor ----------------------------------------------------------

  handleTotpSetup() {
    const totp = this.getSetting("totp", {});
    if (totp.enabled) return json({ error: "totp already enabled; disable it first" }, 400);
    const secret = base32Encode(crypto.getRandomValues(new Uint8Array(20)));
    this.setSetting("totp", { enabled: false, pending_secret: secret, last_counter: 0 });
    return json({
      secret,
      otpauth_url: `otpauth://totp/NodePulse:admin?secret=${secret}&issuer=NodePulse&digits=6&period=30`,
    });
  }
  async handleTotpEnable(request) {
    let body = {};
    try { body = await request.json(); } catch { /* fall through */ }
    const totp = this.getSetting("totp", {});
    if (totp.enabled) return json({ error: "totp already enabled" }, 400);
    if (!totp.pending_secret) return json({ error: "call setup first" }, 400);
    const counter = await verifyTotp(totp.pending_secret, body.code);
    if (counter < 0) return json({ error: "invalid totp code" }, 401);
    this.setSetting("totp", {
      enabled: true, secret: totp.pending_secret, last_counter: counter,
    });
    return json({ ok: true, enabled: true });
  }
  async handleTotpDisable(request) {
    let body = {};
    try { body = await request.json(); } catch { /* fall through */ }
    const totp = this.getSetting("totp", {});
    if (!totp.enabled) return json({ ok: true, enabled: false });
    const [givenHash, realHash] = await Promise.all([
      sha256Hex(String(body.password || "")), sha256Hex(this.env.ADMIN_PASSWORD || "")]);
    if (!safeEqual(givenHash, realHash)) return json({ error: "invalid password" }, 401);
    const counter = await verifyTotp(totp.secret, body.code);
    // Password already verified; allow the current window's code even if it
    // was just used to log in (login itself stays strictly anti-replay).
    if (counter < 0 || counter < (totp.last_counter || 0)) {
      return json({ error: "invalid totp code" }, 401);
    }
    this.setSetting("totp", { enabled: false, last_counter: 0 });
    return json({ ok: true, enabled: false });
  }

  async handleCreateServer(request, url) {
    let body = {};
    try { body = await request.json(); } catch { /* fall through */ }
    const name = typeof body.name === "string" ? body.name.trim().slice(0, 64) : "";
    if (!name) return json({ error: "name is required" }, 400);
    const group = typeof body.group === "string" ? body.group.trim().slice(0, 64) : "";
    const id = "srv_" + randomToken(9).replace(/[^A-Za-z0-9]/g, "").slice(0, 12).toLowerCase();
    const token = "np_" + randomToken(32);
    const tokenHash = await sha256Hex(token);
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO servers (id, name, group_name, token_hash, terminal_enabled, created_at) VALUES (?, ?, ?, ?, 0, ?)",
      id, name, group, tokenHash, now,
    );
    const origin = url.origin;
    // The plaintext token is returned exactly once, here; only its hash is stored.
    return json({
      id,
      name,
      group,
      token,
      terminal_enabled: false,
      created_at: now,
      install_command:
        `curl -fsSL ${origin}/install.sh | sudo bash -s -- --server ${origin} --id ${id} --token ${token}`,
      manual_command:
        `NODEPULSE_SERVER=${origin} NODEPULSE_SERVER_ID=${id} NODEPULSE_TOKEN=${token} ./nodepulse-agent`,
    }, 201);
  }

  async handlePatchServer(id, request) {
    const row = this.serverRow(id);
    if (!row) return json({ error: "server not found" }, 404);
    let body = {};
    try { body = await request.json(); } catch { /* fall through */ }
    if (typeof body.name === "string" && body.name.trim()) {
      this.sql.exec("UPDATE servers SET name = ? WHERE id = ?", body.name.trim().slice(0, 64), id);
    }
    if (typeof body.group === "string") {
      this.sql.exec("UPDATE servers SET group_name = ? WHERE id = ?",
        body.group.trim().slice(0, 64), id);
    }
    if (typeof body.terminal_enabled === "boolean") {
      this.sql.exec("UPDATE servers SET terminal_enabled = ? WHERE id = ?",
        body.terminal_enabled ? 1 : 0, id);
      if (!body.terminal_enabled) this.forceCloseTerminals(id, "closed");
    }
    const updated = this.publicServer(this.serverRow(id), this.onlineServerIds());
    this.broadcastToBrowsers({ type: "server_updated", server: updated });
    return json({ server: updated });
  }

  handleDeleteServer(id) {
    const row = this.serverRow(id);
    if (!row) return json({ error: "server not found" }, 404);
    this.forceCloseTerminals(id, "closed");
    const agent = this.agentSocket(id);
    if (agent) { try { agent.close(4001, "server deleted"); } catch { /* ignore */ } }
    this.sql.exec("DELETE FROM metrics WHERE server_id = ?", id);
    this.sql.exec("DELETE FROM alert_state WHERE server_id = ?", id);
    this.sql.exec(
      "UPDATE alert_events SET status = 'recovered', recovered_at = ?, " +
      "duration_ms = MAX(0, ? - started_at) WHERE server_id = ? AND status = 'active'",
      Date.now(), Date.now(), id);
    this.broadcastToBrowsers({ type: "alerts_changed", active_alert_count: this.activeAlertCount() });
    this.sql.exec("DELETE FROM servers WHERE id = ?", id);
    this.latest.delete(id);
    this.lastStoredAt.delete(id);
    this.broadcastToBrowsers({ type: "server_deleted", server_id: id });
    this.broadcastToBrowsers({ type: "server_offline", server_id: id });
    return json({ ok: true });
  }

  handleHistory(id, url) {
    if (!this.serverRow(id)) return json({ error: "server not found" }, 404);
    const hours = Math.min(168, Math.max(1, num(url.searchParams.get("hours"), 24)));
    const since = Date.now() - hours * 3600 * 1000;
    const points = this.sql.exec(
      "SELECT ts, cpu_pct, mem_used, mem_total, disk_used, disk_total, net_rx_bps, net_tx_bps, load1, latency_ms " +
      "FROM metrics WHERE server_id = ? AND ts >= ? ORDER BY ts ASC LIMIT 10000",
      id, since,
    ).toArray();
    return json({ server_id: id, hours, points });
  }

  // -- Agent WebSocket ---------------------------------------------------------

  async handleAgentConnect(request) {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "expected websocket upgrade" }, 426);
    }
    const serverId = request.headers.get("x-server-id") || "";
    const auth = request.headers.get("authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const row = serverId ? this.serverRow(serverId) : null;
    if (!row || !token || !safeEqual(await sha256Hex(token), row.token_hash)) {
      return json({ error: "unauthorized" }, 401);
    }
    // One live agent connection per server: replace any previous socket.
    const previous = this.agentSocket(serverId);
    if (previous) { try { previous.close(4000, "replaced by new connection"); } catch { /* ignore */ } }

    // Network identity injected by the Worker from request.cf (trusted
    // header; client-sent copies are stripped at the edge entry).
    let net = null;
    try { net = JSON.parse(request.headers.get("x-np-net") || "null"); } catch { net = null; }
    if (net && typeof net === "object") {
      const str = (v, n = 80) => (typeof v === "string" && v ? v.slice(0, n) : "");
      net = {
        ip: str(net.ip, 64), country: str(net.country, 8), city: str(net.city),
        region: str(net.region), colo: str(net.colo, 8),
        asn: Number.isFinite(Number(net.asn)) && Number(net.asn) > 0 ? Number(net.asn) : null,
        as_org: str(net.as_org, 120), updated_at: Date.now(),
      };
      if (!net.ip && !net.country && !net.city && !net.asn && !net.as_org) net = null;
    } else net = null;

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, ["agent", `agent:${serverId}`]);
    server.serializeAttachment({ role: "agent", server_id: serverId, connected_at: Date.now() });
    if (net) {
      this.sql.exec("UPDATE servers SET last_seen = ?, net_json = ? WHERE id = ?",
        Date.now(), JSON.stringify(net), serverId);
    } else {
      this.sql.exec("UPDATE servers SET last_seen = ? WHERE id = ?", Date.now(), serverId);
    }
    this.broadcastToBrowsers({ type: "server_online", server_id: serverId, ...(net ? { net } : {}) });
    this.onServerBackOnline(serverId);
    return new Response(null, { status: 101, webSocket: client });
  }

  // -- Browser WebSocket ---------------------------------------------------------

  handleBrowserConnect(request) {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "expected websocket upgrade" }, 426);
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, ["browser"]);
    server.serializeAttachment({ role: "browser", term_sessions: [], pending_replays: {} });
    this.cleanupStaleTermSessions();
    server.send(JSON.stringify({
      type: "snapshot", servers: this.listServers(), term_sessions: this.listTermSessions(),
      alerts: this.listAlertEvents("all", 200), active_alert_count: this.activeAlertCount(),
    }));
    return new Response(null, { status: 101, webSocket: client });
  }

  // -- Hibernation message handlers -------------------------------------------

  async webSocketMessage(ws, message) {
    const att = ws.deserializeAttachment() || {};
    const isBinary = typeof message !== "string";

    if (att.role === "agent") {
      if (isBinary) return this.onAgentTermOutput(att.server_id, message);
      let msg;
      try { msg = JSON.parse(message); } catch { return; }
      if (msg.type === "ping") {
        // Agent RTT probe (every ~30s): echo its timestamp back as pong.
        try { ws.send(JSON.stringify({ type: "pong", ts: num(msg.ts) })); } catch { /* ignore */ }
      }
      else if (msg.type === "hello") this.onAgentHello(att.server_id, msg, att.connected_at || 0);
      else if (msg.type === "metrics") this.onAgentMetrics(att.server_id, msg);
      else if (msg.type === "term_closed" && validSessionId(msg.session_id)) {
        const reason = msg.reason === "idle_timeout" ? "idle_timeout" : "exit";
        this.removeTermSession(msg.session_id, att.server_id, reason);
      } else if (msg.type === "term_error" && validSessionId(msg.session_id)) {
        this.removeTermSession(msg.session_id, att.server_id, "exit");
        this.broadcastToBrowsers({
          type: "error", message: String(msg.message || "terminal error"),
          session_id: msg.session_id, server_id: att.server_id,
        });
      } else if (msg.type === "term_attached" && validSessionId(msg.session_id)) {
        // Replay frame already routed by attach_id; confirm to that browser.
        const target = this.browserWithPendingReplay(msg.attach_id);
        if (target) {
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
      if (isBinary) {
        // Terminal input, routed by the session_id in the frame header.
        const frame = parseTermFrame(message);
        if (!frame) return;
        const row = this.termSessionRow(frame.session_id);
        if (!row) return;
        const agent = this.agentSocket(row.server_id);
        if (agent) { try { agent.send(message); } catch { /* ignore */ } }
        this.touchTermSession(frame.session_id);
        return;
      }
      let msg;
      try { msg = JSON.parse(message); } catch { return; }
      if (msg.type === "term_open") this.onBrowserTermOpen(ws, msg);
      else if (msg.type === "term_attach") this.onBrowserTermAttach(ws, msg);
      else if (msg.type === "term_resize") {
        const row = validSessionId(msg.session_id) ? this.termSessionRow(msg.session_id) : null;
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
        if (validSessionId(msg.session_id)) {
          const row = this.termSessionRow(msg.session_id);
          if (row) {
            const agent = this.agentSocket(row.server_id);
            if (agent) {
              try {
                agent.send(JSON.stringify({ type: "term_close", session_id: msg.session_id }));
              } catch { /* ignore */ }
            }
            this.removeTermSession(msg.session_id, row.server_id, "closed");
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
    for (const row of stale) this.removeTermSession(row.session_id, row.server_id, "idle_timeout");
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
      if (att.pending_replays && att.pending_replays[attachId]) {
        return { ws: b, att, session_id: att.pending_replays[attachId] };
      }
    }
    return null;
  }

  // Delete registry row, drop subscriptions, tell every browser.
  removeTermSession(sessionId, serverId, reason) {
    const row = this.termSessionRow(sessionId);
    this.sql.exec("DELETE FROM term_sessions WHERE session_id = ?", sessionId);
    this.termTouchedAt.delete(sessionId);
    this.unsubscribeAllBrowsers(sessionId);
    if (row) {
      this.broadcastToBrowsers({
        type: "term_closed", session_id: sessionId,
        server_id: serverId || row.server_id, reason,
      });
    }
  }

  // Close every session of one server (permission off / server deleted).
  forceCloseTerminals(serverId, reason) {
    const rows = this.sql.exec(
      "SELECT session_id FROM term_sessions WHERE server_id = ?", serverId,
    ).toArray();
    if (!rows.length) return;
    const agent = this.agentSocket(serverId);
    if (agent) { try { agent.send(JSON.stringify({ type: "term_close_all" })); } catch { /* ignore */ } }
    for (const row of rows) this.removeTermSession(row.session_id, serverId, reason);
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
      if ((b.deserializeAttachment()?.term_sessions || []).includes(frame.session_id)) {
        try { b.send(message); } catch { /* ignore */ }
      }
    }
  }

  termError(ws, message, sessionId, serverId) {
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
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO term_sessions (session_id, server_id, created_at, last_active) VALUES (?, ?, ?, ?)",
      sessionId, serverId, now, now,
    );
    this.termTouchedAt.set(sessionId, now);
    this.subscribeBrowser(ws, sessionId);
    try {
      agent.send(JSON.stringify({
        type: "term_open", session_id: sessionId,
        cols: num(msg.cols, 80), rows: num(msg.rows, 24),
      }));
    } catch { /* agent socket going away; hello reconciliation will clean up */ }
    this.broadcastToBrowsers({ type: "term_opened", session_id: sessionId, server_id: serverId });
  }

  onBrowserTermAttach(ws, msg) {
    const serverId = String(msg.server_id || "");
    const sessionId = msg.session_id;
    if (!validSessionId(sessionId)) return this.termError(ws, "invalid session_id", sessionId, serverId);
    const row = this.termSessionRow(sessionId);
    if (!row || row.server_id !== serverId) {
      // Session is gone (closed / expired / agent restarted): tell the
      // panel so it can mark the tab closed.
      try {
        ws.send(JSON.stringify({
          type: "term_closed", session_id: sessionId, server_id: serverId, reason: "exit",
        }));
      } catch { /* ignore */ }
      return;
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
    } catch { /* ignore */ }
  }

  onAgentHello(serverId, msg, connectedAt = 0) {
    const hello = {
      hostname: String(msg.hostname || ""), os: String(msg.os || ""),
      kernel: String(msg.kernel || ""), cpu_model: String(msg.cpu_model || ""),
      cpu_cores: num(msg.cpu_cores), arch: String(msg.arch || ""),
      agent_version: String(msg.agent_version || ""),
    };
    this.sql.exec("UPDATE servers SET hello_json = ?, last_seen = ? WHERE id = ?",
      JSON.stringify(hello), Date.now(), serverId);
    this.broadcastToBrowsers({ type: "server_online", server_id: serverId, hello });
    this.reconcileTermSessions(serverId, msg.term_sessions, connectedAt);
  }

  // Agent hello lists its live terminal sessions (they survive agent WS
  // reconnects). Registry rows the agent no longer has are dead; sessions
  // the registry lost (e.g. DO state reset) are re-registered.
  reconcileTermSessions(serverId, reported, connectedAt = 0) {
    if (!Array.isArray(reported)) return;
    const live = new Set(reported.filter(validSessionId));
    const rows = this.sql.exec(
      "SELECT session_id, created_at FROM term_sessions WHERE server_id = ?", serverId,
    ).toArray();
    for (const row of rows) {
      // Only reap rows that predate this agent connection: a session opened
      // after connect (whose term_open may be processed before this hello)
      // is not in the hello list yet and must not be deleted.
      if (!live.has(row.session_id) && row.created_at < connectedAt) {
        this.removeTermSession(row.session_id, serverId, "exit");
      }
    }
    const known = new Set(rows.map((r) => r.session_id));
    const now = Date.now();
    for (const sid of live) {
      if (!known.has(sid)) {
        this.sql.exec(
          "INSERT OR IGNORE INTO term_sessions (session_id, server_id, created_at, last_active) VALUES (?, ?, ?, ?)",
          sid, serverId, now, now,
        );
      }
    }
    this.broadcastToBrowsers({ type: "term_sessions", term_sessions: this.listTermSessions() });
  }

  onAgentMetrics(serverId, msg) {
    const data = {
      ts: num(msg.ts, Date.now()),
      cpu_pct: num(msg.cpu_pct), mem_used: num(msg.mem_used), mem_total: num(msg.mem_total),
      swap_used: num(msg.swap_used), swap_total: num(msg.swap_total),
      disk_used: num(msg.disk_used), disk_total: num(msg.disk_total),
      net_rx_bps: num(msg.net_rx_bps), net_tx_bps: num(msg.net_tx_bps),
      net_rx_total: num(msg.net_rx_total), net_tx_total: num(msg.net_tx_total),
      load1: num(msg.load1), load5: num(msg.load5), load15: num(msg.load15),
      uptime_sec: num(msg.uptime_sec), tcp_conn: num(msg.tcp_conn),
      process_count: num(msg.process_count),
      // Agent-measured WS RTT (ping/pong every ~30s); null for old agents.
      latency_ms: Number.isFinite(Number(msg.latency_ms)) &&
        Number(msg.latency_ms) > 0 && Number(msg.latency_ms) < 60_000
        ? Math.round(Number(msg.latency_ms) * 10) / 10 : null,
    };
    this.latest.set(serverId, data);
    this.broadcastToBrowsers({ type: "metrics", server_id: serverId, data });
    this.checkMetricAlerts(serverId, data);
    this.sql.exec("UPDATE servers SET last_seen = ? WHERE id = ?", Date.now(), serverId);

    // Downsampled persistence: at most one row per 30s per server, 7d retention.
    let lastStored = this.lastStoredAt.get(serverId);
    if (lastStored === undefined) {
      // After hibernation the in-memory map is empty; recover from SQLite.
      const row = this.sql.exec(
        "SELECT MAX(ts) AS max_ts FROM metrics WHERE server_id = ?", serverId,
      ).toArray()[0];
      lastStored = row?.max_ts ?? 0;
      this.lastStoredAt.set(serverId, lastStored);
    }
    if (data.ts - lastStored >= METRICS_STORE_INTERVAL_MS || lastStored === 0) {
      this.sql.exec(
        "INSERT INTO metrics (server_id, ts, cpu_pct, mem_used, mem_total, disk_used, disk_total, net_rx_bps, net_tx_bps, load1, latency_ms) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        serverId, data.ts, data.cpu_pct, data.mem_used, data.mem_total,
        data.disk_used, data.disk_total, data.net_rx_bps, data.net_tx_bps, data.load1,
        data.latency_ms,
      );
      this.lastStoredAt.set(serverId, data.ts);
      this.sql.exec("DELETE FROM metrics WHERE ts < ?", data.ts - METRICS_RETENTION_MS);
    }
  }

  webSocketClose(ws, code, reason) {
    const att = ws.deserializeAttachment() || {};
    if (att.role === "agent" && att.server_id) {
      // Only report offline if no replacement socket for this server remains.
      // Terminal sessions are NOT closed here: shells live in the agent and
      // survive its WS reconnect; hello reconciliation / idle expiry cleans
      // up the ones that really died.
      if (!this.onlineServerIds(ws).has(att.server_id)) {
        this.broadcastToBrowsers({ type: "server_offline", server_id: att.server_id });
        this.scheduleOfflineCheck();
      }
    }
    // Browser disconnect deliberately does nothing to terminal sessions:
    // they keep running and can be reattached on reconnect.
    try { ws.close(code, reason); } catch { /* already closed */ }
  }

  webSocketError(ws) {
    const att = ws.deserializeAttachment() || {};
    // Same rule as webSocketClose: an agent socket error never deletes
    // terminal registry rows; shells live in the agent and hello
    // reconciliation after reconnect decides what really died.
    if (att.role === "agent" && att.server_id && !this.onlineServerIds(ws).has(att.server_id)) {
      this.broadcastToBrowsers({ type: "server_offline", server_id: att.server_id });
      this.scheduleOfflineCheck();
    }
    // Reap the errored socket so agentSocket() cannot hand it out again.
    try { ws.close(1011, "websocket error"); } catch { /* already closed */ }
  }
}
