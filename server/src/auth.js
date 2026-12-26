import { registerBot, unregisterBot, sendApproval, sendLoginAlert, handleWebhook, validBotToken } from "./telegram.js";
import { ApprovalFeedback, pluginReceipt } from "./approval-feedback.js";
import { bindingRelease, isSummaryAction, sshSummary, summaryActionFromBinding, summaryRelease } from "./plugin-contract.js";
import { PANEL_VERSION } from "./project.js";

const LICENSE_VERSION = "1.0";
const SESSION_TTL_SEC = 7 * 24 * 3600;
// Only omission selects the default. Never coerce untrusted JSON or accept
// an absolute expiry from the browser.
const grantHours = (value = 12) => value === 12 || value === 24 ? value : null;
const CHALLENGE_MS = 120_000;
const DEVICE_TTL_SEC = 30 * 24 * 3600;
const SEEN_INTERVAL_MS = 60_000;
const ARCHIVE_TARGETS = ["enable","disable","run"];
const deviceId = value => typeof value === "string" &&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
const SETTING_ACTIONS = {
  "/api/settings/totp/setup": "totp.enable",
  "/api/settings/totp/enable": "totp.enable",
  "/api/settings/totp/disable": "totp.disable",
  "/api/settings/telegram/setup": "telegram.bind",
  "/api/settings/telegram/disable": "telegram.unbind",
};
const APPROVAL_ACTIONS = {
  login: ["login", "login"],
  bind: ["operation", "telegram.bind"],
  disable: ["operation", "telegram.unbind"],
  totp: ["operation", "totp.enable"],
  enable: ["terminal", "terminal.authorize"],
  terminal: ["terminal", "terminal.authorize"],
  plugin: ["operation", "plugin.authorize"],
  uninstall: ["operation", "server.uninstall"],
  audit: ["operation", "audit.reveal"],
  revoke: ["operation", "session.revoke"],
};

const enc = new TextEncoder();
// Native Workers WebCrypto limits PBKDF2 to 100,000 iterations. Keep the
// exact parameters with the verifier so a future migration can identify it.
const PASSWORD_ALGORITHM = "PBKDF2-SHA256";
const PASSWORD_ITERATIONS = 100_000;
const SETUP_BODY_LIMIT = 8192;

async function passwordVerifier(password, salt, iterations) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({
    name:"PBKDF2", hash:"SHA-256", salt:enc.encode(salt), iterations,
  }, key, 256);
  return base64url(new Uint8Array(bits));
}

// Bound even chunked bodies before parsing this unauthenticated request.
async function setupBody(request) {
  if (!request.body || Number(request.headers.get("content-length")) > SETUP_BODY_LIMIT) return null;
  const bytes = new Uint8Array(SETUP_BODY_LIMIT);
  const reader = request.body.getReader();
  let size = 0;
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      if (size + value.byteLength > bytes.byteLength) {
        await reader.cancel();
        return null;
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
    return JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(bytes.subarray(0,size)));
  } catch { return null; }
  finally { reader.releaseLock(); }
}

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "cache-control": "no-store", "content-type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

function base64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Constant-time-ish comparison over equal-length hex/base64 strings.
export function safeEqual(a, b) {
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

// Share IDs are random public identifiers. The proof is recoverable for
// authenticated lists without storing bearer credentials in SQLite.
export async function reportShareToken(secret, id) {
  return id + await hmac(secret, "featherprobe-plugin-share-v1:" + id);
}

export function randomToken(bytes = 32) {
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
  if (typeof code !== "string" && typeof code !== "number") return -1;
  const given = String(code || "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(given)) return -1;
  const counter = Math.floor(nowMs / 30000);
  for (const delta of [0, -1, 1]) {
    if (safeEqual(await totpCode(secretB32, counter + delta), given)) return counter + delta;
  }
  return -1;
}

const error = (name, status = 403) => json({ error: name }, status);
const limited = () => error("rate_limited", 429);
const expired = () => json({ status: "expired" });
async function readBody(request) {
  const body = await request.json().catch(() => null);
  return body && typeof body === "object" ? body : {};
}

function sessionCookie(url, value, ttl = SESSION_TTL_SEC) {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return { "set-cookie": `fp_session=${value}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${ttl}${secure}` };
}

// All authority lives in Hub SQLite, including during DO hibernation. Never
// use the public QR start parameter as the browser's polling credential.
export class Auth {
  constructor(hub) {
    this.hub = hub;
    this.sql = hub.sql;
    this.env = hub.env;
    this.feedback = new ApprovalFeedback(hub);
    this.pendingMessages = new Map();
    // A pre-existing installation can never become claimable by removing
    // ADMIN_PASSWORD. Mark ownership before creating the legacy auth tables.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS auth_admin (
      slot INTEGER PRIMARY KEY CHECK(slot=1), state TEXT NOT NULL,
      algorithm TEXT, iterations INTEGER, salt TEXT, verifier TEXT
    )`);
    this.sql.exec(`INSERT OR IGNORE INTO auth_admin(slot,state)
      SELECT 1, CASE WHEN ? OR EXISTS (
        SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('auth_sessions','servers','settings')
      ) THEN 'external' ELSE 'pending' END`, this.env.ADMIN_PASSWORD ? 1 : 0);
    if (this.env.ADMIN_PASSWORD) {
      this.sql.exec("UPDATE auth_admin SET state='external' WHERE slot=1 AND state='pending'");
    }
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS auth_sessions (id TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS auth_grants (
        session TEXT NOT NULL, server TEXT NOT NULL, expires INTEGER NOT NULL,
        PRIMARY KEY(session,server)
      );
      CREATE TABLE IF NOT EXISTS auth_session_audit (
        id TEXT PRIMARY KEY, expires INTEGER NOT NULL, trace TEXT NOT NULL, method TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS auth_session_trace ON auth_session_audit(trace);
      CREATE TABLE IF NOT EXISTS auth_activity (
        id TEXT PRIMARY KEY, expires INTEGER NOT NULL, created_at INTEGER NOT NULL,
        last_seen INTEGER NOT NULL, ip TEXT NOT NULL, country TEXT NOT NULL,
        region TEXT NOT NULL, device TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS auth_known_clients (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS auth_client_deadline ON auth_known_clients(expires);
      CREATE TABLE IF NOT EXISTS auth_grant_audit (
        session TEXT NOT NULL, server TEXT NOT NULL, expires INTEGER NOT NULL,
        verification TEXT NOT NULL, PRIMARY KEY(session,server)
      );
      CREATE TABLE IF NOT EXISTS auth_requests (
        code TEXT PRIMARY KEY, ticket TEXT UNIQUE NOT NULL, purpose TEXT NOT NULL,
        session TEXT NOT NULL, server TEXT NOT NULL, server_name TEXT NOT NULL,
        config_id TEXT NOT NULL, match_code TEXT NOT NULL, expires INTEGER NOT NULL,
        sent INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE INDEX IF NOT EXISTS auth_deadline ON auth_requests(expires);
      CREATE TABLE IF NOT EXISTS auth_limits (bucket TEXT PRIMARY KEY, hits INTEGER, expires INTEGER);
    `);
    // Older Workers insert sessions and grants by position, so their column
    // counts must stay stable. Challenge inserts already name their columns.
    for (const column of [
      "auth_requests ADD COLUMN audit_context TEXT",
      "auth_requests ADD COLUMN audit_id INTEGER NOT NULL DEFAULT 0",
      "auth_requests ADD COLUMN action_target TEXT NOT NULL DEFAULT ''",
      "auth_requests ADD COLUMN message_id INTEGER NOT NULL DEFAULT 0",
    ]) {
      try { this.sql.exec("ALTER TABLE " + column); }
      catch (err) { if (!/duplicate column name/i.test(err.message)) throw err; }
    }
  }

  get bot() { return this.hub.getSetting("telegram_auth", {}); }
  get totp() { return this.hub.getSetting("totp", {}); }
  telegramEnabled(url) {
    const c = this.bot;
    return !!c.enabled && c.origin === url.origin;
  }

  // Count attempts, not just failures, before any asynchronous work.
  limit(bucket, max) {
    const now = Date.now();
    this.sql.exec("DELETE FROM auth_limits WHERE expires<=?", now);
    const row = this.sql.exec("SELECT hits FROM auth_limits WHERE bucket=?", bucket).toArray()[0];
    if (row?.hits >= max) return true;
    this.sql.exec(`INSERT INTO auth_limits VALUES (?,1,?)
      ON CONFLICT(bucket) DO UPDATE SET hits=hits+1`, bucket, now + 60_000);
    return false;
  }

  async session(request) {
    const key = request.headers.get("cookie")?.match(/(?:^|;\s*)fp_session=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
    if (!key || !this.env.SESSION_SECRET) return null;
    const id = await hmac(this.env.SESSION_SECRET, key);
    const session = this.sql.exec(`SELECT s.id,s.expires,a.trace,a.method,d.last_seen FROM auth_sessions s
      LEFT JOIN auth_session_audit a ON a.id=s.id AND a.expires=s.expires
      LEFT JOIN auth_activity d ON d.id=s.id AND d.expires=s.expires
      WHERE s.id=? AND s.expires>?`, id, Date.now()).toArray()[0];
    if (!session) return null;
    this.ensureTrace(session);
    if (session.last_seen == null) {
      // Ordinary GETs omit the source header. Wait for a request carrying
      // metadata before backfilling an old session's device description.
      const source = this.hub.audit.context(request,session);
      if (source.device || source.ip) this.beginActivity(session,source,0);
    } else if (session.last_seen <= Date.now() - SEEN_INTERVAL_MS) this.touch(id,session.expires);
    return session;
  }

  ensureTrace(session) {
    // Legacy sessions have no recorded login method. Never expose or derive
    // the audit correlation ID from the cookie or from its server-side HMAC.
    if (!session.trace) {
      session.trace = crypto.randomUUID();
      session.method = "";
      this.sql.exec("INSERT OR REPLACE INTO auth_session_audit(id,expires,trace,method) VALUES (?,?,?,?)",
        session.id, session.expires, session.trace, session.method);
    }
  }

  beginActivity(session, context, createdAt) {
    this.sql.exec(`INSERT OR REPLACE INTO auth_activity
      (id,expires,created_at,last_seen,ip,country,region,device) VALUES (?,?,?,?,?,?,?,?)`,
      session.id,session.expires,createdAt,Date.now(),this.hub.audit.mask?.(context.ip) || "",
      context.country || "",context.region || "",context.device || "");
  }

  touch(id, expires) {
    const now = Date.now();
    if (id && expires > now) this.sql.exec(`UPDATE auth_activity SET last_seen=?
      WHERE id=? AND expires=? AND last_seen<=?`, now,id,expires,now-SEEN_INTERVAL_MS);
  }

  clearExpiredSessions(now) {
    this.sql.exec("DELETE FROM auth_known_clients WHERE expires<=?", now);
    this.sql.exec("DELETE FROM auth_activity WHERE expires<=?", now);
    this.sql.exec("DELETE FROM auth_session_audit WHERE expires<=?", now);
    this.sql.exec("DELETE FROM auth_sessions WHERE expires<=?", now);
  }

  async issue(url, data, context, detail, request, trace = crypto.randomUUID()) {
    if (!this.env.SESSION_SECRET) return error("server not configured", 503);
    const key = randomToken(), id = await hmac(this.env.SESSION_SECRET, key);
    // Separate, non-authoritative recognition cookie. An absent/unknown cookie
    // is a signal even when two browsers advertise the exact same UA family.
    const supplied = request?.headers.get("cookie")?.match(/(?:^|;\s*)fp_device=([A-Za-z0-9_-]{32})(?:;|$)/)?.[1];
    const candidate = supplied && await sha256Hex(supplied);
    const fresh = randomToken(24), digest = await sha256Hex(fresh);
    const now = Date.now();
    this.clearExpiredSessions(now);
    const known = candidate && this.sql.exec("SELECT 1 FROM auth_known_clients WHERE digest=?", candidate).toArray().length;
    if (!known && (this.sql.exec("SELECT 1 FROM auth_known_clients LIMIT 1").toArray().length ||
        this.sql.exec("SELECT 1 FROM auth_sessions LIMIT 1").toArray().length)) {
      detail = { ...detail, new_device:true };
    }
    this.sql.exec("INSERT OR REPLACE INTO auth_known_clients VALUES (?,?)",known ? candidate : digest,now + DEVICE_TTL_SEC * 1000);
    const expires = now + SESSION_TTL_SEC * 1000;
    this.sql.exec("INSERT INTO auth_sessions(id,expires) VALUES (?,?)", id, expires);
    this.sql.exec("INSERT INTO auth_session_audit(id,expires,trace,method) VALUES (?,?,?,?)",
      id, expires, trace, context.method);
    this.beginActivity({ id,expires },context,now);
    const source = { ...context, actor:"admin", trace };
    const auditId = this.hub.audit.record(source, "login", "login", "success", { detail });
    this.hub.ctx.waitUntil?.(this.notifyLogin(url,auditId,source,now));
    const response = json(data, 200, sessionCookie(url, key));
    const secure = url.protocol === "https:" ? "; Secure" : "";
    response.headers.append("set-cookie", `fp_device=${known ? supplied : fresh}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${DEVICE_TTL_SEC}${secure}`);
    return response;
  }

  activeUntil(id, now = Date.now()) {
    return this.sql.exec("SELECT expires FROM auth_sessions WHERE id=? AND expires>?", id, now).toArray()[0]?.expires;
  }

  active(id) { return !!this.activeUntil(id); }

  logout(session, url, request) {
    if (session) {
      this.dropSessions(new Set([session.id]));
      this.hub.audit.record(this.hub.audit.context(request, session), "login", "logout", "success");
    }
    return json({ ok: true }, 200, sessionCookie(url, "", 0));
  }

  dropSessions(ids) {
    const enrollment = this.totp;
    if (!enrollment.enabled && ids.has(enrollment.owner)) this.cancelEnrollment(enrollment);
    for (const id of ids) {
      this.clearChallenges("session=?", id);
      this.hub.plugins?.confirmations?.clear("owner=?", id);
      this.sql.exec("DELETE FROM auth_grant_audit WHERE session=?", id);
      this.sql.exec("DELETE FROM auth_grants WHERE session=?", id);
      this.sql.exec("DELETE FROM auth_activity WHERE id=?", id);
      this.sql.exec("DELETE FROM auth_session_audit WHERE id=?", id);
      this.sql.exec("DELETE FROM auth_sessions WHERE id=?", id);
    }
    // Invalidate the attachment before close. A queued terminal frame must
    // not reach a PTY or receive a replay while the close handshake finishes.
    for (const ws of this.hub.ctx.getWebSockets("browser")) {
      if (!ids.has(ws.deserializeAttachment()?.session)) continue;
      ws.serializeAttachment({ role:"browser", term_sessions:[], pending_replays:{} });
      try { ws.close(4001, "signed out"); } catch { /* already closed */ }
    }
  }

  listDevices(session) {
    const now = Date.now(), online = new Set();
    for (const ws of this.hub.ctx.getWebSockets("browser")) {
      const att = ws.deserializeAttachment();
      if (ws.readyState === 1 && att?.expires > now) online.add(att.session);
    }
    const rows = this.sql.exec(`SELECT s.id,s.expires,a.trace,a.method,
      d.created_at,d.last_seen,d.ip,d.country,d.region,d.device FROM auth_sessions s
      LEFT JOIN auth_session_audit a ON a.id=s.id AND a.expires=s.expires
      LEFT JOIN auth_activity d ON d.id=s.id AND d.expires=s.expires
      WHERE s.expires>? ORDER BY s.id=? DESC,d.last_seen DESC`,now,session.id).toArray();
    return rows.map(row => {
      this.ensureTrace(row);
      // Whitelist fields; the internal id is the session cookie HMAC.
      return { id:row.trace, current:row.id === session.id, online:online.has(row.id),
        created_at:row.created_at || 0, last_seen:online.has(row.id) ? now : row.last_seen || 0,
        expires:row.expires, ip:row.ip || "", country:row.country || "", region:row.region || "",
        device:row.device || "", method:row.method || "" };
    });
  }

  deviceTarget(trace) {
    return this.sql.exec(`SELECT s.id,d.device,d.ip,d.created_at FROM auth_session_audit a
      JOIN auth_sessions s ON a.id=s.id AND a.expires=s.expires
      LEFT JOIN auth_activity d ON d.id=s.id AND d.expires=s.expires
      WHERE a.trace=? AND s.expires>?`,trace,Date.now()).toArray()[0];
  }

  async notificationTarget(url) {
    const c = this.bot, alerts = this.hub.alertConfig();
    // Never redirect opt-in to a new chat or a new bot automatically.
    // Only private numeric IDs are accepted, never a group or channel.
    const target = c.enabled ? { origin:c.origin, token:c.token, user_id:c.user_id, source:"login" }
      : alerts.tg_enabled ? { origin:url.origin, token:alerts.tg_bot_token, user_id:alerts.tg_chat_id, source:"alerts" }
      : null;
    if (!validBotToken(target?.token) || !/^[1-9]\d{0,15}$/.test(target.user_id) ||
        !Number.isSafeInteger(+target.user_id)) return null;
    const key = await sha256Hex(JSON.stringify([target.source,target.token,target.user_id,c.enabled ? c.id : ""]));
    return { ...target,key };
  }

  async notifyLogin(url, auditId, context, now) {
    const recipient = this.hub.getSetting("login_notifications",{}).recipient;
    if (!recipient) return;
    const signals = this.hub.audit.loginSignals(auditId);
    if (!signals?.new_device && !signals?.new_region && !signals?.source_changed) return;
    const target = await this.notificationTarget(url);
    if (target?.key !== recipient || this.hub.getSetting("login_notifications",{}).recipient !== recipient) return;
    let status = "success";
    const detail = { audit_id:auditId, ...signals };
    try {
      await sendLoginAlert(this.env,target,{
        time:now, device:context.device, country:context.country, region:context.region,
        ip:this.hub.audit.mask(context.ip), signals,
      });
    } catch {
      status = "failed";
      detail.reason = "telegram_send_failed";
    }
    this.hub.audit.record({trace:context.trace},"operation","login.alert",status,{detail});
  }

  async devices(request, url, session) {
    if (!session || !this.active(session.id)) return error("unauthorized",401);
    const path = url.pathname;
    if (path === "/api/devices" && request.method === "GET") {
      const target = await this.notificationTarget(url);
      const enabled = !!target && this.hub.getSetting("login_notifications",{}).recipient === target.key;
      if (!this.active(session.id)) return error("unauthorized",401);
      return json({ devices:this.listDevices(session), notifications:{ enabled,available:!!target } });
    }
    const body = await readBody(request);
    const context = this.hub.audit.context(request,session);
    if (path === "/api/devices/notifications" && request.method === "PUT") {
      const target = await this.notificationTarget(url);
      if (!this.active(session.id)) return error("unauthorized",401);
      const reason = typeof body.enabled !== "boolean" ? "invalid_request"
        : body.enabled && !target ? "telegram_unavailable" : "";
      if (reason) {
        this.hub.audit.record(context,"operation","security.notifications","failed",{detail:{reason}});
        return error(reason,reason === "invalid_request" ? 400 : 409);
      }
      this.hub.setSetting("login_notifications",body.enabled ? { recipient:target.key } : {});
      this.hub.audit.record(context,"operation","security.notifications","success",{detail:{tg_enabled:body.enabled}});
      return json({ ok:true,notifications:{enabled:body.enabled,available:!!target} });
    }
    if (path !== "/api/devices/revoke" || request.method !== "POST") return error("not found",404);
    const id = body.id, others = id === "others";
    const detail = { scope:others ? "others" : "one", verification:body.totp ? "totp" : body.proof ? "telegram" : "" };
    const record = (status,fields) => this.hub.audit.record(context,"operation","session.revoke",status,
      { ref:deviceId(id) ? id : "", detail:{ ...detail,...fields } });
    const fail = (reason,status) => {
      this.feedback.describe(request,{reason});
      record(status === 403 ? "denied" : "failed",{reason});
      return error(reason,status);
    };
    if (!others && !deviceId(id)) return fail("invalid_device",400);
    if (id === session.trace) return fail("current_device",400);
    if (!others && !this.deviceTarget(id)) {
      this.consume(request,body.proof,session,"revoke","",0,id);
      return fail("device_not_found",404);
    }
    if (!await this.verifyAction(request,session,"revoke",id,body)) return fail("verification_failed",403);
    if (!this.active(session.id)) return error("unauthorized",401);
    const ids = new Set();
    if (others) {
      const rows = this.sql.exec("SELECT id FROM auth_sessions WHERE id!=? AND expires>?",session.id,Date.now()).toArray();
      for (const row of rows) ids.add(row.id);
    } else {
      const target = this.deviceTarget(id);
      if (!target || target.id === session.id) return fail("device_not_found",404);
      ids.add(target.id);
    }
    this.dropSessions(ids);
    this.feedback.describe(request,{revoked:ids.size});
    record("success",{revoked:ids.size});
    return json({ok:true,revoked:ids.size});
  }

  setupStatus() {
    if (this.env.ADMIN_PASSWORD) return {required:false};
    // Fail closed if a previous Worker took ownership after this one first
    // created its empty schema. Only an unclaimed Hub can show setup guidance.
    const pending = this.sql.exec(`SELECT 1 FROM auth_admin WHERE slot=1 AND state='pending'
      AND NOT EXISTS (SELECT 1 FROM auth_sessions)
      AND NOT EXISTS (SELECT 1 FROM auth_known_clients)
      AND NOT EXISTS (SELECT 1 FROM auth_requests)
      AND NOT EXISTS (SELECT 1 FROM servers)
      AND NOT EXISTS (SELECT 1 FROM settings)
      AND NOT EXISTS (SELECT 1 FROM audit_logs WHERE actor='admin')`).toArray().length;
    if (!pending) return {required:false};

    // All missing, malformed and reused secrets share a single public response.
    const { SETUP_TOKEN, SESSION_SECRET } = this.env;
    if (typeof SESSION_SECRET !== "string" || SESSION_SECRET.trim().length < 32 ||
        typeof SETUP_TOKEN !== "string" || !/^[!-~]{32,256}$/.test(SETUP_TOKEN) ||
        SETUP_TOKEN === SESSION_SECRET.trim()) return {required:false,setup_blocked:true};
    return {required:true};
  }

  requiresSetup() {
    return this.setupStatus().required;
  }

  async setup(request, url) {
    if (request.method === "GET") return json(this.setupStatus());
    if (request.method !== "POST") return error("method not allowed", 405);
    if (!this.requiresSetup()) return error("setup_unavailable", 409);
    if (url.protocol !== "https:" && !["localhost","127.0.0.1","[::1]"].includes(url.hostname)) {
      return error("https_required");
    }
    if (["cross-site","same-site"].includes(request.headers.get("sec-fetch-site"))) return error("invalid origin");
    const context = this.hub.audit.context(request);
    const reject = (reason, status) => {
      // Keep unauthenticated retries from generating unbounded audit writes.
      if (status !== 429 || !this.limit("setup-limit-log",1)) {
        this.hub.audit.record(context,"operation","admin.setup",status === 429 ? "limited" : "failed",
          {detail:{reason}});
      }
      return error(reason,status);
    };
    if (this.limit("setup:" + context.ip,8) || this.limit("setup-total",30)) return reject("rate_limited",429);
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return reject("invalid_setup_request",415);
    }
    const body = await setupBody(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) return reject("invalid_setup_request",400);
    const {token,password} = body;
    // Always compare fixed-length digests, with no prefix or length oracle.
    const [given, expected] = await Promise.all([
      sha256Hex(typeof token === "string" ? token : ""), sha256Hex(this.env.SETUP_TOKEN),
    ]);
    if (!safeEqual(given,expected)) return reject("invalid_setup_token",403);
    if (typeof password !== "string" || !password.trim() || /[\ud800-\udfff]/u.test(password) ||
        password === token || password === this.env.SESSION_SECRET) return reject("invalid_password",400);
    const length = Array.from(password).length;
    if (length < 15 || length > 128) return reject("invalid_password",400);
    if (body.license_version !== LICENSE_VERSION) return reject("license_required",400);
    if (body.installation_stats !== undefined && typeof body.installation_stats !== "boolean")
      return reject("invalid_setup_request",400);
    const optedIn = body.installation_stats === true;
    const salt = randomToken(32);
    const verifier = await passwordVerifier(password,salt,PASSWORD_ITERATIONS);
    // Never derive an installation ID from a domain, a credential or the password salt.
    const hash = optedIn ? await sha256Hex(randomToken(32)) : null;
    const acceptedAt = Date.now();
    // Only the winning claim records consent. Keep it local and atomic with ownership.
    const claimed = this.hub.ctx.storage.transactionSync(() => {
      if (!this.requiresSetup() || !this.sql.exec(`UPDATE auth_admin SET
        state='local',algorithm=?,iterations=?,salt=?,verifier=? WHERE slot=1 AND state='pending'`,
        PASSWORD_ALGORITHM,PASSWORD_ITERATIONS,salt,verifier).rowsWritten) return false;
      this.hub.setSetting("installation_v1", {
        license_version:LICENSE_VERSION, accepted_at:acceptedAt, installation_stats:optedIn,
      });
      return true;
    });
    if (!claimed) return error("setup_unavailable",409);
    const trace = crypto.randomUUID();
    this.hub.audit.record({...context,actor:"admin",trace},"operation","admin.setup","success");
    const data = {ok:true};
    if (optedIn) data.install_report = {install_hash:hash, installed_at:acceptedAt, version:PANEL_VERSION};
    return this.issue(url,data,{...context,method:"password"},undefined,request,trace);
  }

  async password(password) {
    if (typeof password !== "string") return false;
    if (this.env.ADMIN_PASSWORD) {
      const [a,b] = await Promise.all([sha256Hex(password), sha256Hex(this.env.ADMIN_PASSWORD)]);
      return safeEqual(a,b);
    }
    if (password.length > 256 || /[\ud800-\udfff]/u.test(password)) return false;
    const stored = this.sql.exec("SELECT * FROM auth_admin WHERE slot=1 AND state='local'").toArray()[0];
    if (!stored || stored.algorithm !== PASSWORD_ALGORITHM || stored.iterations !== PASSWORD_ITERATIONS ||
        typeof stored.salt !== "string" || typeof stored.verifier !== "string") return false;
    return safeEqual(await passwordVerifier(password,stored.salt,stored.iterations),stored.verifier);
  }

  async useTotp(code) {
    const initial = this.totp;
    if (!initial.enabled || !initial.secret || this.limit("totp", 10)) return false;
    const counter = await verifyTotp(initial.secret, code);
    // Re-read after WebCrypto yields. The check and update below are synchronous.
    const current = this.totp;
    if (!current.enabled || current.secret !== initial.secret || counter <= (current.last_counter || 0)) return false;
    this.hub.setSetting("totp", { ...current, last_counter: counter });
    return true;
  }

  async login(request, url) {
    if (!this.env.SESSION_SECRET || (!this.env.ADMIN_PASSWORD &&
        !this.sql.exec("SELECT 1 FROM auth_admin WHERE slot=1 AND state='local'").toArray().length)) {
      return error("server not configured", 503);
    }
    const context = { ...this.hub.audit.context(request), method:"password" };
    if (this.limit("password:" + request.headers.get("cf-connecting-ip"), 15) ||
        (!this.env.ADMIN_PASSWORD && this.limit("password-total",60))) {
      this.hub.audit.record(context, "login", "login", "limited", { detail:{ reason:"rate_limited" } });
      return limited();
    }
    const body = await readBody(request);
    if (!await this.password(body.password)) {
      this.hub.audit.record(context, "login", "login", "failed", { detail:{ reason:"invalid_password" } });
      return error("invalid password", 401);
    }
    if (this.totp.enabled) {
      if (!body.totp) return json({ error: "totp_required", totp_required: true }, 401);
      context.method = "totp";
      if (!await this.useTotp(body.totp)) {
        this.hub.audit.record(context, "login", "login", "failed", { detail:{ reason:"invalid_totp" } });
        return error("invalid totp code", 401);
      }
    }
    return this.issue(url, { ok: true }, context, undefined, request);
  }

  cancelEnrollment(enrollment) {
    this.hub.setSetting("totp",{ enabled:false });
    this.feedback.send(enrollment.receipt, enrollment.expires <= Date.now() ? "expired" : "cancelled");
  }

  async settings(request, url, session) {
    const path = url.pathname;
    const c = this.bot;
    if (request.method === "GET") {
      if (path === "/api/settings/totp") return json({ enabled: !!this.totp.enabled });
      if (path === "/api/settings/telegram") return json({
        enabled: !!c.enabled, username: c.enabled ? c.username : "",
        shared_bot: !!(c.enabled && c.token && safeEqual(c.token, this.hub.alertConfig().tg_bot_token)),
        totp_enabled: !!this.totp.enabled,
      });
      return error("not found", 404);
    }
    if (request.method !== "POST") return error("method not allowed", 405);
    const body = await readBody(request);
    if (path === "/api/terminal/authorize") {
      if (typeof body.server_id !== "string") return error("invalid_server", 400);
      const result = await this.authorize(session, body.server_id, "terminal", body, request);
      return result || json({ ok:true, grant_expires_at:this.grant(session.id,body.server_id)?.expires });
    }
    const action = SETTING_ACTIONS[path];
    if (!action) return error("not found", 404);
    const context = this.hub.audit.context(request, session);
    const record = (status, reason) => this.hub.audit.record(context, "operation", action, status,
      reason ? { detail:{ reason } } : {});
    // Only fixed error codes are logged. Never serialize the settings body
    // or response, which can contain passwords, bot tokens and TOTP seeds.
    const fail = (message, status = 403) => {
      const reason = message === "invalid totp code" ? "invalid_totp" : message.replaceAll(" ", "_");
      this.feedback.describe(request,{ reason });
      record(status === 429 ? "limited" : "failed", reason);
      return error(message, status);
    };
    if (this.limit("settings:" + session.id, 12)) return fail("rate_limited", 429);
    if (path === "/api/settings/totp/enable") {
      const t = this.totp;
      if (t.enabled || t.owner !== session.id || !(t.expires > Date.now()) || !t.pending_secret) {
        return fail("setup_expired", 400);
      }
      const counter = await verifyTotp(t.pending_secret, body.code);
      if (counter < 0 || this.totp.pending_secret !== t.pending_secret) return fail("invalid totp code", 401);
      this.hub.setSetting("totp", { enabled: true, secret: t.pending_secret, last_counter: counter });
      record("success");
      this.feedback.send(t.receipt,"success");
      return json({ ok: true, enabled: true });
    }

    if (!await this.password(body.password)) {
      if (path === "/api/settings/totp/setup") this.consume(request,body.proof,session,"totp");
      if (path === "/api/settings/telegram/disable") this.consume(request,body.proof,session,"disable");
      return path === "/api/settings/totp/disable" ? fail("invalid password", 401) : fail("invalid_password");
    }
    if (path === "/api/settings/totp/setup") {
      if (this.totp.enabled) return fail("already_enabled", 400);
      if (this.bot.enabled && !this.consume(request,body.proof, session, "totp")) return fail("invalid_proof");
      const previous = this.totp;
      if (previous.pending_secret) this.cancelEnrollment(previous);
      const secret = base32Encode(crypto.getRandomValues(new Uint8Array(20)));
      const expires = Date.now() + 300_000;
      const receipt = this.feedback.defer(request,"setup");
      this.hub.setSetting("totp", { enabled:false, pending_secret:secret, owner:session.id, expires, receipt });
      if (receipt) this.hub.ctx.waitUntil(this.hub.wakeBy(expires));
      return json({ secret, otpauth_url:
        `otpauth://totp/FeatherProbe:admin?secret=${secret}&issuer=FeatherProbe&digits=6&period=30` });
    }
    if (path === "/api/settings/totp/disable") {
      if (!await this.useTotp(body.code)) return fail("invalid totp code", 401);
      this.hub.setSetting("totp", { enabled: false });
      this.resetTerminalAccess();
      record("success");
      return json({ ok: true, enabled: false });
    }
    // Select a credential only. Alert recipients can be groups, so the
    // administrator must still supply a private ID and approve the binding.
    let token = typeof body.token === "string" ? body.token.trim() : "";
    if (path.endsWith("/setup") && body.use_alert_bot === true) {
      if ("token" in body) return fail("ambiguous_bot_token", 400);
      token = this.hub.alertConfig().tg_bot_token;
      if (!token) return fail("alert_bot_missing", 400);
    }
    if (this.totp.enabled) {
      if (!body.totp) return fail("totp_required");
      if (!await this.useTotp(body.totp)) return fail("invalid_totp");
    } else if (path.endsWith("/disable") && !this.consume(request,body.proof, session, "disable")) {
      return fail("invalid_proof");
    }
    if (this.changingBot || this.bot.id !== c.id) return fail("setup_in_progress", 409);
    if (path.endsWith("/disable")) {
      if (!c.enabled) return fail("telegram_disabled");
      this.resetTerminalAccess();
      const removed = await this.removeBot(c);
      this.feedback.describe(request,{webhook_removed:removed});
      record("success");
      return json({ ok: true, enabled: false, webhook_removed: removed });
    }
    if (c.enabled) return fail("already_enabled", 409);
    const user_id = String(body.user_id || "").trim();
    if (!/^[1-9]\d{0,15}$/.test(user_id) || !Number.isSafeInteger(Number(user_id))) return fail("invalid_user_id", 400);
    if (c.id && c.expires > Date.now()) return fail("setup_in_progress", 409);
    const enrolled = this.totp.secret;
    this.changingBot = true;
    try {
      if (c.id) await this.removeBot(c);
      const config = { token, user_id, origin: url.origin, id: randomToken(16), secret: randomToken(), enabled: false };
      config.username = await registerBot(this.env, config.origin, token, config.secret);
      // Credentials or a session may change during Telegram API requests.
      if (this.totp.secret !== enrolled || !this.active(session.id)) {
        await unregisterBot(this.env, config.origin, token).catch(() => {});
        return fail("setup_expired");
      }
      config.expires = Date.now() + CHALLENGE_MS;
      this.hub.setSetting("telegram_auth", config);
      return this.start(config, "bind", session, context);
    } catch (e) {
      return fail(["webhook_conflict","https_required","invalid_bot_token"].includes(e.message)
        ? e.message : "telegram_unavailable", 400);
    } finally { this.changingBot = false; }
  }

  async removeBot(c) {
    if (!c.id || this.bot.id !== c.id) return false;
    // Revoke locally before contacting Telegram, even if the token was revoked.
    const priorLock = this.changingBot;
    this.changingBot = true;
    const enrollment = this.totp;
    if (enrollment.receipt?.config_id === c.id) this.cancelEnrollment(enrollment);
    this.clearChallenges("config_id=?", c.id);
    this.hub.setSetting("telegram_auth", {});
    try {
      await unregisterBot(this.env, c.origin, c.token);
      return true;
    } catch { return false; }
    finally { this.changingBot = priorLock; }
  }

  // Attribute unredeemed challenges to their initiating browser.
  // Webhook requests belong to Telegram servers and polls can be replayed.
  challengeEvent(row, status, reason) {
    if (!row?.audit_context) return; // began before the audit migration
    const [category, action] = row.purpose === "archive" ? ["operation","archive." + row.action_target]
      : APPROVAL_ACTIONS[row.purpose];
    const detail = { verification:"telegram" };
    if (category === "terminal" && grantHours(Number(row.action_target))) detail.grant_hours = Number(row.action_target);
    if (reason) detail.reason = reason;
    if (row.audit_id) detail.audit_id = row.audit_id;
    if (row.purpose === "uninstall") detail.scope = row.action_target.split(":")[0];
    if (row.purpose === "revoke") detail.scope = row.action_target === "others" ? "others" : "one";
    if (row.purpose === "plugin") {
      const release = bindingRelease(row.action_target);
      if (release) Object.assign(detail, {
        plugin:release.id, version:release.version, scope:summaryActionFromBinding(row.action_target),
      });
    }
    this.hub.audit.record(JSON.parse(row.audit_context), category, action, status, {
      server_id:row.server, server_name:row.server_name, detail,
      ...(row.purpose === "revoke" && deviceId(row.action_target) ? {ref:row.action_target} : {}),
    });
  }

  clearChallenges(where, value) {
    // Only internal, fixed predicates reach this helper. Denials and delivery
    // failures were already recorded at the pending -> terminal transition.
    const rows = this.sql.exec(`SELECT code,purpose,server,server_name,audit_context,audit_id,action_target,expires,
      config_id,message_id,match_code
      FROM auth_requests WHERE (${where}) AND status IN ('pending','approved','issued')`,
      value).toArray();
    this.sql.exec(`DELETE FROM auth_requests WHERE ${where}`, value);
    for (const row of rows) {
      const outcome = row.expires <= Date.now() ? "expired" : "cancelled";
      this.challengeEvent(row, outcome, outcome);
      // Cancellation may arrive while sendMessage is still in flight.
      if (this.pendingMessages.has(row.code) && !row.message_id)
        this.pendingMessages.set(row.code, {row, outcome});
      this.feedback.send(row,outcome);
    }
  }

  async sweep() {
    const c = this.bot;
    const now = Date.now();
    this.clearChallenges("expires<=?", now);
    this.clearExpiredSessions(now);
    this.clearExpiredGrants(now);
    const enrollment = this.totp;
    if (!enrollment.enabled && enrollment.receipt) {
      if (enrollment.expires <= now) this.cancelEnrollment(enrollment);
      else await this.hub.wakeBy(enrollment.expires);
    }
    if (c.id && !c.enabled) {
      if (c.expires <= now) await this.removeBot(c);
      else await this.hub.wakeBy(c.expires);
    }
    const next = this.sql.exec("SELECT MIN(expires) AS next FROM auth_requests").toArray()[0].next;
    if (next != null) await this.hub.wakeBy(next);
    await this.feedback.sweep(this.bot);
  }

  messageSent(config, code, messageId) {
    const cancelled = this.pendingMessages.get(code);
    this.pendingMessages.delete(code);
    if (!messageId) return;
    if (cancelled) {
      this.feedback.send({...cancelled.row,message_id:messageId},cancelled.outcome,{},config);
      return;
    }
    this.sql.exec(`UPDATE auth_requests SET message_id=? WHERE code=? AND config_id=? AND message_id=0`,
      messageId,code,config.id);
  }

  async start(c, purpose, session, context, server = null, audit_id = 0, action_target = "", device = null) {
    const ticket = randomToken(), code = randomToken(24);
    const match = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6,"0");
    const expires_at = purpose === "bind" ? c.expires : Date.now() + CHALLENGE_MS;
    const scan = purpose === "login" || purpose === "bind";
    const server_id = server?.id || "", server_name = server?.name || "";
    this.clearChallenges("expires<=?", Date.now());
    this.sql.exec(`INSERT INTO auth_requests
      (code,ticket,purpose,session,server,server_name,config_id,match_code,expires,sent,audit_context,audit_id,action_target)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, code,ticket,purpose,session?.id || "",server_id,server_name,
      c.id,match,expires_at,scan ? 0 : 1,JSON.stringify(context),audit_id,action_target);
    this.hub.ctx.waitUntil?.(this.hub.wakeBy(expires_at));
    if (!scan) {
      this.pendingMessages.set(code,null);
      try {
        const messageId = await sendApproval(this.env, c, {code, purpose, origin:c.origin, server_id, server_name, audit_id, match,
          expires_at, ...(purpose === "plugin" ? pluginReceipt({action_target}) : {action_target}), device});
        this.messageSent(c,code,messageId);
      } catch {
        this.pendingMessages.delete(code);
        const removed = this.sql.exec("DELETE FROM auth_requests WHERE code=? AND status='pending'", code);
        if (removed.rowsWritten) this.challengeEvent({
          purpose, server:server_id, server_name, audit_context:JSON.stringify(context), audit_id, action_target,
        }, "failed", "telegram_send_failed");
        return error("telegram_send_failed", 502);
      }
    }
    const link = scan ? `https://t.me/${c.username}?start=${code}` : undefined;
    return json({ ticket, link, match, expires_at });
  }

  webhook(request) {
    const c = this.bot;
    if (c.origin !== new URL(request.url).origin) return error("forbidden");
    // These conditional updates consume start and confirmation exactly once.
    const change = (code, status, messageId = 0) => {
      const row = this.sql.exec(`UPDATE auth_requests SET status=?,message_id=?
        WHERE code=? AND config_id=? AND expires>? AND sent=1 AND status='pending'
        AND (message_id=0 OR message_id=?) RETURNING *`,
        status,messageId,code,c.id,Date.now(),messageId).toArray()[0];
      if (!row) return false;
      if (status !== "approved") {
        this.challengeEvent(row, status, status === "denied" ? "telegram_denied" : "telegram_send_failed");
      }
      this.feedback.send(row,status,{},c);
      return true;
    };
    return handleWebhook(this.env, request, c, {
      find: code => {
        const row = this.sql.exec(`SELECT code,purpose,match_code AS match,expires AS expires_at
          FROM auth_requests WHERE code=? AND config_id=? AND expires>? AND status='pending'`,
          code,c.id,Date.now()).toArray()[0];
        return row && { ...row, origin:c.origin };
      },
      claim: code => {
        const claimed = this.sql.exec(`UPDATE auth_requests SET sent=1 WHERE code=? AND config_id=?
          AND expires>? AND sent=0 AND status='pending'`, code,c.id,Date.now()).rowsWritten === 1;
        if (claimed) this.pendingMessages.set(code,null);
        return claimed;
      },
      sent: (code,id) => this.messageSent(c,code,id),
      decide: (code, approved, id) => change(code,approved ? "approved" : "denied",id),
      fail: code => {
        this.pendingMessages.delete(code);
        return change(code,"failed");
      },
    });
  }

  async telegram(request, url, session) {
    const body = await readBody(request);
    const c = this.bot;
    if (url.pathname === "/api/telegram/start") {
      const { purpose, server_id } = body;
      if (purpose !== "login" && !session) return error("unauthorized", 401);
      if (!c.enabled || c.origin !== url.origin) return error("telegram_disabled");
      if (purpose === "login") {
        const context = { ...this.hub.audit.context(request), method:"telegram" };
        if (this.limit("qr:" + request.headers.get("cf-connecting-ip"), 10) || this.limit("qr-total", 60)) {
          this.hub.audit.record(context, "login", "login", "limited", { detail:{ reason:"rate_limited" } });
          return limited();
        }
        return this.start(c,purpose,null,context);
      }
      if (!["enable","terminal","totp","disable","audit","revoke","archive","plugin","uninstall"].includes(purpose)) return error("invalid_purpose", 400);
      if (!this.active(session.id)) return error("unauthorized",401);
      let actionTarget = "", device = null;
      if (purpose === "revoke") {
        actionTarget = body.device_id;
        if (actionTarget !== "others") {
          if (!deviceId(actionTarget)) return error("invalid_device",400);
          if (session.trace === actionTarget) return error("current_device",400);
          const target = this.deviceTarget(actionTarget);
          if (!target) return error("device_not_found",404);
          device = { name:target.device, ip:target.ip, created_at:target.created_at };
        }
      } else if (purpose === "archive") {
        actionTarget = body.target;
        if (!ARCHIVE_TARGETS.includes(actionTarget)) return error("invalid_target",400);
      }
      const auditId = purpose === "audit" ? body.audit_id : 0;
      if (purpose === "audit") {
        if (!Number.isSafeInteger(auditId) || auditId <= 0) return error("invalid_audit_id", 400);
        if (!this.hub.audit.exists(auditId)) return error("audit_not_found", 404);
      }
      const terminal = ["enable","terminal"].includes(purpose);
      if (terminal) {
        const hours = grantHours(body.grant_hours);
        if (!hours) return error("invalid_grant_hours",400);
        // Scope the one-use proof to the exact duration displayed by the Bot.
        // Pre-upgrade requests have no target and cannot grant longer access.
        actionTarget = String(hours);
      }
      const needsServer = terminal || purpose === "plugin" || purpose === "uninstall";
      const server = needsServer && typeof server_id === "string" ? this.hub.serverRow(server_id) : null;
      if (needsServer && !server) return error("server not found", 404);
      if (purpose === "uninstall") {
        if (url.protocol !== "https:" || request.headers.get("origin") !== url.origin)
          return error("forbidden",403);
        if (!["remote","manual"].includes(body.mode) ||
            Object.keys(body).some(k => !["purpose","server_id","mode"].includes(k)))
          return error("invalid_target",400);
        const blocked = this.hub.uninstalls.blocked(server_id,body.mode);
        if (blocked) return error(blocked,409);
        actionTarget = this.hub.uninstalls.target(server_id,body.mode);
      }
      if (purpose === "plugin") {
        const release = summaryRelease("plugin" in body ? body.plugin : sshSummary.id);
        if (!release || !isSummaryAction(body.action) ||
            Object.keys(body).some(k => !["purpose","server_id","action","plugin"].includes(k)))
          return error("invalid_target",400);
        // Even when the collector is shared, each proof names the initiating
        // plugin, exact action, trusted descriptor and live connection.
        actionTarget = this.hub.advanced.target(server_id,body.action,release.id);
        if (summaryActionFromBinding(actionTarget) !== body.action || bindingRelease(actionTarget)?.id !== release.id)
          return error("policy_denied",409);
        const reason = this.hub.advanced.blocked(server_id,body.action);
        if (reason) return error(reason,reason === "busy" ? 409 : 429);
      }
      if (purpose === "terminal" && !server.terminal_enabled) return error("terminal_disabled");
      const context = this.hub.audit.context(request, session);
      if (this.limit("push", 6)) {
        this.challengeEvent({ purpose, server:server?.id, server_name:server?.name,
          audit_context:JSON.stringify(context), audit_id:auditId, action_target:actionTarget }, "limited", "rate_limited");
        return limited();
      }
      if (purpose === "plugin" || purpose === "uninstall") this.challengeEvent({
        purpose, server:server.id, server_name:server.name, audit_context:JSON.stringify(context), action_target:actionTarget,
      }, "pending");
      return this.start(c,purpose,session,context,server,auditId,actionTarget,device);
    }
    const cancel = url.pathname === "/api/telegram/cancel";
    if (!cancel && url.pathname !== "/api/telegram/status") return error("not found", 404);
    if (typeof body.ticket !== "string" || !c.id || c.origin !== url.origin) return expired();
    const row = this.sql.exec(`SELECT * FROM auth_requests
      WHERE ticket=? AND config_id=? AND status!='issued'`, body.ticket, c.id).toArray()[0];
    if (!row || (row.session && (row.session !== session?.id || !this.active(row.session)))) return expired();
    if (row.expires <= Date.now()) {
      this.clearChallenges("code=?", row.code);
      return expired();
    }
    if (!cancel && row.status === "pending") return json({ status:"pending" });
    // No awaits between read and consume, including during concurrent polls.
    if (cancel || row.status !== "approved") {
      this.clearChallenges("code=?", row.code);
      if (row.purpose === "bind") await this.removeBot(c);
      return cancel ? expired() : json({ status:row.status });
    }
    if (row.purpose === "bind") {
      this.sql.exec("DELETE FROM auth_requests WHERE code=?", row.code);
      this.feedback.attach(request,c,row);
      if (!this.totp.enabled) this.hub.setSetting("totp", { enabled:false });
      this.hub.setSetting("telegram_auth", { ...c, enabled:true, expires:null });
      this.challengeEvent(row, "success");
      return json({ status:"approved" });
    }
    if (!c.enabled) return expired();
    if (row.purpose === "login") {
      this.sql.exec("DELETE FROM auth_requests WHERE code=?", row.code);
      this.feedback.attach(request,c,row);
      // Only the browser redeeming the approved ticket receives the session.
      // Preserve a warning when it differs from the browser requesting the QR.
      const context = { ...this.hub.audit.context(request), method:"telegram" };
      const initial = row.audit_context && JSON.parse(row.audit_context);
      const changed = initial && ["ip","country","region","device"].some(k => initial[k] !== context[k]);
      return this.issue(url, { status:"approved" }, context, changed ? {source_changed:true} : undefined, request);
    }
    const proof = randomToken(), deadline = Date.now() + 30_000;
    this.sql.exec(`UPDATE auth_requests SET ticket=?, status='issued', expires=? WHERE code=?`,
      proof, deadline, row.code);
    this.hub.ctx.waitUntil?.(this.hub.wakeBy(deadline));
    return json({ status:"approved", proof });
  }

  consume(request, proof, session, purpose, server = "", auditId = 0, target = "") {
    const c = this.bot;
    if (!c.enabled || typeof proof !== "string") return false;
    const row = this.sql.exec(`DELETE FROM auth_requests WHERE ticket=? AND session=? AND config_id=? AND
      purpose=? AND server=? AND audit_id=? AND action_target=? AND expires>? AND status='issued'
      RETURNING config_id,message_id,purpose,server,server_name,match_code,audit_id,action_target`,
      proof, session.id, c.id, purpose, server, auditId, target, Date.now()).toArray()[0];
    if (!row) return false;
    this.feedback.attach(request,c,row);
    return true;
  }

  async verifyAction(request, session, purpose, target, body) {
    if (!session || !this.active(session.id) || !body || (body.totp && body.proof)) return false;
    const valid = purpose === "archive" ? ARCHIVE_TARGETS.includes(target)
      : purpose === "revoke" && (target === "others" || (deviceId(target) && target !== session.trace));
    if (!valid || this.limit("action:" + session.id,12)) return false;
    if (body.totp) return await this.useTotp(body.totp) && this.active(session.id);
    return this.telegramEnabled(new URL(request.url)) && this.consume(request,body.proof,session,purpose,"",0,target);
  }

  // A terminal grant never authorizes a plugin. Use the existing single-use
  // TOTP counter or atomically redeem this operation's Telegram proof.
  async verifyPlugin(request, session, serverId, target, body) {
    if (!session?.id || !this.active(session.id) || typeof serverId !== "string" ||
        typeof target !== "string" || !isSummaryAction(body?.action) || summaryActionFromBinding(target) !== body.action ||
        Object.keys(body).some(k => !["action","plugin","totp","proof"].includes(k)) ||
        bindingRelease(target)?.id !== ("plugin" in body ? body.plugin : sshSummary.id) ||
        Object.hasOwn(body,"totp") === Object.hasOwn(body,"proof") ||
        this.limit("plugin:" + session.id,12) ||
        target !== this.hub.advanced.target(serverId,body.action,body.plugin)) return false;
    if (Object.hasOwn(body,"totp")) {
      return await this.useTotp(body.totp) && this.active(session.id) &&
        target === this.hub.advanced.target(serverId,body.action,body.plugin);
    }
    return this.telegramEnabled(new URL(request.url)) &&
      this.consume(request,body.proof,session,"plugin",serverId,0,target);
  }

  // Revealing one full IP always requires a fresh factor, even with an active
  // terminal grant. A proof is scoped to that record and the initiating session.
  async verifyAudit(request, session, id, body) {
    if (!Number.isSafeInteger(id) || id <= 0 || !session || !this.active(session.id) ||
        this.limit("audit:" + session.id, 12)) return false;
    if (body?.totp && body?.proof) return false;
    if (body?.totp) return await this.useTotp(body.totp) && this.active(session.id);
    return this.telegramEnabled(new URL(request.url)) && this.consume(request,body?.proof, session, "audit", "", id);
  }

  clearExpiredGrants(now) {
    this.sql.exec("DELETE FROM auth_grant_audit WHERE expires<=?", now);
    this.sql.exec("DELETE FROM auth_grants WHERE expires<=?", now);
  }

  grant(sessionId, id) {
    // Only the authority table confers access. A previous Worker may renew
    // the same grant without refreshing its audit metadata.
    return sessionId && this.sql.exec(`SELECT g.expires, a.verification FROM auth_grants g
      LEFT JOIN auth_grant_audit a ON a.session=g.session AND a.server=g.server AND a.expires=g.expires
      WHERE g.session=? AND g.server=? AND g.expires>?`, sessionId,id,Date.now()).toArray()[0];
  }

  granted(sessionId, id) {
    return !!this.grant(sessionId,id);
  }

  async authorize(session, id, purpose, body, request) {
    const server = this.hub.serverRow(id);
    const context = this.hub.audit.context(request, session);
    const hours = grantHours(body.grant_hours);
    const record = (status, details) => this.hub.audit.record(context, "terminal", "terminal.authorize", status, {
      server_id:server?.id, server_name:server?.name,
      detail:{ verification:body.totp ? "totp" : body.proof ? "telegram" : "", ...(hours && {grant_hours:hours}), ...details },
    });
    const fail = (message, status = 403) => {
      this.feedback.describe(request,{reason:message.replaceAll(" ", "_")});
      record("failed", { reason:message.replaceAll(" ", "_") });
      return error(message, status);
    };
    if (!server) return fail("server not found",404);
    if (!hours) return fail("invalid_grant_hours",400);
    if (body.totp && body.proof) return fail("invalid_request",400);
    if (purpose === "terminal") {
      if (!server.terminal_enabled) return fail("terminal_disabled");
      // A reconnect only probes the stored grant. Never slide its expiry.
      if (!body.totp && !body.proof) return this.granted(session.id,id) ? null : error("terminal_auth_required");
    }
    if (body.totp) {
      if (!await this.useTotp(body.totp)) return fail("invalid_totp");
    } else if (!this.consume(request,body.proof,session,purpose,id,0,String(hours))) {
      return fail(body.proof ? "invalid_proof" : "terminal_auth_required");
    }
    const current = this.hub.serverRow(id);
    if (!current || (purpose === "terminal" && !current.terminal_enabled)) return fail("terminal_disabled");
    const now = Date.now();
    const sessionEnd = this.activeUntil(session.id,now);
    if (!sessionEnd) return fail("unauthorized", 401);
    const expires = Math.min(now + hours * 3_600_000, sessionEnd);
    this.clearExpiredGrants(now);
    this.sql.exec("INSERT OR REPLACE INTO auth_grants(session,server,expires) VALUES (?,?,?)",
      session.id,id,expires);
    this.sql.exec("INSERT OR REPLACE INTO auth_grant_audit(session,server,expires,verification) VALUES (?,?,?,?)",
      session.id,id,expires,body.totp ? "totp" : "telegram");
    this.feedback.describe(request,{grant_expires_at:expires});
    record("success", {grant_expires_at:expires});
    return null;
  }

  revokeServer(id, terminalOnly = false) {
    this.sql.exec("DELETE FROM auth_grant_audit WHERE server=?",id);
    this.sql.exec("DELETE FROM auth_grants WHERE server=?",id);
    this.clearChallenges(terminalOnly ? "server=? AND purpose IN ('enable','terminal')" : "server=?",id);
  }

  resetTerminalAccess() {
    this.sql.exec("DELETE FROM auth_grant_audit");
    this.sql.exec("DELETE FROM auth_grants");
    this.clearChallenges("server!=? OR purpose IN ('audit','archive','revoke')", "");
    // Remove subscriptions without killing processes on unrelated servers.
    for (const ws of this.hub.ctx.getWebSockets("browser")) {
      const att = ws.deserializeAttachment();
      if (!att?.term_sessions?.length) continue;
      ws.serializeAttachment({ ...att, term_sessions: [], pending_replays: {} });
      try { ws.send(JSON.stringify({ type:"term_locked", sessions:att.term_sessions })); } catch { /* closing */ }
    }
  }
}
