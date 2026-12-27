// Single-admin audit trail, independent of expiring auth/terminal/plugin rows.
// No request bodies, raw user agents, cookies, tickets or PTY bytes belong here.
import { json } from "./auth.js";
import { auditCSV } from "./audit-csv.js";

const DAY = 86_400_000;
const RETENTION = 30 * DAY;
const CATEGORIES = ["login", "operation", "terminal"];
const STATUSES = ["success", "failed", "denied", "pending", "cancelled", "expired", "limited", "closed"];
const METHODS = ["password", "totp", "telegram"];
const DETAILS = new Set([
  "targets", "direction", "disk_mode", "disk_write_mib", "cpu_threads", "memory_mode",
  "reason", "verification", "grant_hours", "grant_expires_at", "new_device", "new_region", "from", "to", "seconds", "source",
  "notifications", "schedule", "interval_min", "plugin", "version", "from_version", "items", "disk_mib", "network_mib", "ip", "duration_ms", "group", "threshold", "cooldown_min",
  "share_hours", "include_text", "reviewed",
  "tg_enabled", "webhook_enabled", "telegram_changed", "webhook_changed", "channel", "renewal_date", "cycle", "auto_renew",
  "audit_id", "stage", "source_changed", "category", "rows", "files", "scope", "revoked", "allow_plugin_install",
]);
const clean = (s, max = 80) => typeof s === "string" ? s.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, max) : "";
const uuid = value => typeof value === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value) ? value : "";

function safeDetail(detail) {
  const out = {};
  for (const [key, value] of Object.entries(detail || {})) {
    if (!DETAILS.has(key)) continue;
    if (typeof value === "string") out[key] = clean(value, 96);
    else if (value === null || typeof value === "boolean" || Number.isFinite(value)) out[key] = value;
  }
  return out;
}

// Deliberately coarse. A browser family on an OS is a hint, not a device ID.
function device(ua) {
  const browser = /Edg[A-Za-z]*\//.test(ua) ? "Edge" : /(?:Firefox|FxiOS)\//.test(ua) ? "Firefox"
    : /(?:Chrome|CriOS)\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "";
  const os = /iPhone|iPad|iPod/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android"
    : /Windows/.test(ua) ? "Windows" : /Macintosh|Mac OS/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
  return [browser, os].filter(Boolean).join(" / ");
}

function masked(ip) {
  if (!ip) return "";
  if (ip.includes(":")) {
    const visible = ip.split(":").slice(0, 2).filter(Boolean).join(":");
    return visible ? visible + ":••••" : "::••••";
  }
  return ip.split(".").slice(0, 2).join(".") + ".*.*";
}

function ipAddress(text) {
  if (typeof text !== "string" || text.length > 45) return "";
  if (text.includes(":") && /^[0-9a-f:.]+$/i.test(text)) {
    try { return new URL("http://[" + text + "]/").hostname.slice(1, -1); }
    catch { return ""; }
  }
  const octets = text.split(".");
  return octets.length === 4 && octets.every(n => /^\d{1,3}$/.test(n) && +n <= 255) ? text : "";
}

// Only the outer Worker calls this. It overwrites any client-supplied copy.
export function edgeAuditSource(request) {
  const headers = request.headers;
  return encodeURIComponent(JSON.stringify({
    ip: ipAddress(headers.get("CF-Connecting-IP")),
    country: clean(request.cf?.country, 8), region: clean(request.cf?.region),
    device: device((headers.get("user-agent") || "").slice(0, 512)),
  }));
}

export class Audit {
  constructor(hub) {
    this.hub = hub;
    this.sql = hub.sql;
    this.facets = new Map();
    this.limited = new Map();
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL, last_ts INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 1,
        category TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL,
        actor TEXT NOT NULL, trace TEXT NOT NULL, method TEXT NOT NULL,
        ip TEXT NOT NULL, ip_masked TEXT NOT NULL, country TEXT NOT NULL, region TEXT NOT NULL,
        device TEXT NOT NULL, server_id TEXT NOT NULL, server_name TEXT NOT NULL,
        ref TEXT NOT NULL, detail TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS audit_category ON audit_logs(category,id);
      CREATE INDEX IF NOT EXISTS audit_time ON audit_logs(ts);
    `);
  }

  context(request, session) {
    let source = {};
    try { source = JSON.parse(decodeURIComponent(request?.headers?.get("x-fp-audit") || "{}")); }
    catch { /* older requests have no source metadata */ }
    return { ip: ipAddress(source.ip), country: clean(source.country, 8), region: clean(source.region),
      device: clean(source.device), actor: session ? "admin" : "anonymous",
      trace: uuid(session?.trace), method: METHODS.includes(session?.method) ? session.method : "" };
  }

  record(ctx, category, action, status, options = {}) {
    const now = Date.now();
    const actor = ["admin","anonymous"].includes(ctx?.actor) ? ctx.actor : "system";
    const trace = uuid(ctx?.trace), method = METHODS.includes(ctx?.method) ? ctx.method : "";
    const ip = ipAddress(ctx?.ip), country = clean(ctx?.country, 8), region = clean(ctx?.region);
    const device = clean(ctx?.device);
    const server = clean(options.server_id, 64);
    const name = clean(options.server_name || (server && this.hub.serverRow(server)?.name), 64);
    const detail = safeDetail(options.detail);
    if (category === "login" && action === "login" && status === "success") {
      const prior = this.sql.exec(`SELECT
        max(1) AS seen, max(device=?) AS known_device, max(country=? AND region=?) AS known_region
        FROM audit_logs WHERE category='login' AND action='login' AND status='success' AND ts>=?`,
        device,country,region,now-RETENTION).toArray()[0];
      if (prior?.seen && device && !prior.known_device) detail.new_device = true;
      if (prior?.seen && country && !prior.known_region) detail.new_region = true;
    }
    const payload = JSON.stringify(detail);
    // Bound the lookup even for high-cardinality attempts. Never fold successes.
    // Authentication has already rejected these requests. Keep the first
    // event durable immediately and batch excess 429 counters on hot sources.
    const bucket = category === "login" && status === "limited" ? method + "/" + ip : null;
    if (bucket && this.limited.has(bucket)) {
      const item = this.limited.get(bucket);
      if (now < item.expires) {
        item.extra++;
        item.last = now;
        if (!this.flushScheduled && this.hub.ctx.waitUntil) {
          this.flushScheduled = true;
          this.hub.ctx.waitUntil(this.hub.wakeBy(now + 5_000));
        }
        return item.id;
      }
      this.flushLimited();
      this.limited.delete(bucket);
    }
    if (category === "login" && ["failed","limited","denied"].includes(status)) {
      const hit = this.sql.exec(`SELECT id FROM (SELECT id,ts,action,status,method,ip,device,detail
          FROM audit_logs WHERE category='login' ORDER BY id DESC LIMIT 32)
        WHERE ts>=? AND action=? AND status=? AND method=? AND ip=? AND device=? AND detail=?
        ORDER BY id DESC LIMIT 1`, now-300_000,action,status,method,ip,device,payload).toArray()[0];
      if (hit) {
        this.sql.exec("UPDATE audit_logs SET count=count+1, last_ts=? WHERE id=?", now,hit.id);
        if (bucket) this.rememberLimit(bucket,hit.id,now);
        return hit.id;
      }
    }
    const row = this.sql.exec(`INSERT INTO audit_logs
      (ts,last_ts,category,action,status,actor,trace,method,ip,ip_masked,country,region,device,server_id,server_name,ref,detail)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`,
      now,now,category,action,status,actor,trace,method,ip,masked(ip),country,region,device,
      server,name,uuid(options.ref),payload).toArray()[0];
    this.facets.delete(category);
    if (bucket) this.rememberLimit(bucket,row.id,now);
    // One alarm is shared with login challenges, plugins and offline checks.
    if (!this.scheduled && this.hub.ctx.waitUntil) {
      this.scheduled = true;
      this.hub.ctx.waitUntil(this.hub.wakeBy(this.nextWake()));
    }
    return row.id;
  }

  rememberLimit(bucket,id,now) {
    if (this.limited.size >= 128) {
      this.flushLimited();
      this.limited.delete(this.limited.keys().next().value);
    }
    this.limited.set(bucket,{id,extra:0,expires:now+60_000});
  }
  flushLimited() {
    for (const [bucket,item] of this.limited) {
      if (item.extra) {
        this.sql.exec("UPDATE audit_logs SET count=count+?,last_ts=? WHERE id=?",item.extra,item.last,item.id);
        item.extra = 0;
      }
      if (item.expires <= Date.now()) this.limited.delete(bucket);
    }
  }

  reference(id) {
    return id ? this.sql.exec("SELECT ref FROM audit_logs WHERE id=?",id).toArray()[0]?.ref || "" : "";
  }

  mask(ip) {
    return masked(ipAddress(ip));
  }

  loginSignals(id) {
    const row = this.sql.exec(`SELECT detail FROM audit_logs WHERE id=? AND ts>=?
      AND category='login' AND action='login' AND status='success'`,id,Date.now()-RETENTION).toArray()[0];
    const detail = row ? JSON.parse(row.detail) : {};
    return { new_device:detail.new_device === true, new_region:detail.new_region === true,
      source_changed:detail.source_changed === true };
  }

  follow(id, status, detail = {}) {
    if (!id) return;
    const row = this.sql.exec("SELECT * FROM audit_logs WHERE id=? AND ts>=?",id,Date.now()-RETENTION).toArray()[0];
    if (!row) return;
    return this.record(row,row.category,row.action,status,{
      server_id: row.server_id, server_name: row.server_name, ref: row.ref,
      detail: { ...JSON.parse(row.detail), ...detail },
    });
  }

  nextWake() {
    const oldest = this.sql.exec("SELECT ts FROM audit_logs ORDER BY ts LIMIT 1").toArray()[0];
    if (!oldest) return null;
    const expires = oldest.ts+RETENTION;
    // Hide expired rows immediately at read time, batch physical cleanup by hour.
    return expires < Date.now() ? Date.now()+1000 : (Math.floor(expires/3_600_000)+1)*3_600_000;
  }
  sweep() {
    this.flushScheduled = false;
    this.flushLimited();
    const cursor = this.sql.exec(`DELETE FROM audit_logs WHERE id IN (
      SELECT id FROM audit_logs WHERE ts < ? ORDER BY ts LIMIT 500)`, Date.now()-RETENTION);
    if (cursor.rowsWritten) this.facets.clear();
    const next = this.nextWake();
    this.scheduled = next !== null;
    return next;
  }

  exists(id) {
    return Number.isSafeInteger(id) && id > 0 &&
      !!this.sql.exec("SELECT 1 FROM audit_logs WHERE id=? AND ts>=?", id,Date.now()-RETENTION).toArray().length;
  }

  async reveal(request, session, id) {
    if (!this.exists(id)) return json({ error:"not_found" },404);
    const body = await request.json().catch(() => null);
    const ctx = this.context(request,session);
    const valid = body && typeof body === "object" && await this.hub.auth.verifyAudit(request,session,id,body);
    const detail = { audit_id:id, verification:body?.totp ? "totp" : body?.proof ? "telegram" : "" };
    if (!valid) {
      this.record(ctx,"operation","audit.reveal","denied",{ detail:{ ...detail, reason:"verification_failed" } });
      return json({ error:"verification_failed" },403);
    }
    const row = this.sql.exec("SELECT ip FROM audit_logs WHERE id=? AND ts>=?",id,Date.now()-RETENTION).toArray()[0];
    if (!row || !this.hub.auth.active(session.id)) return json({ error:"not_found" },404);
    this.record(ctx,"operation","audit.reveal","success",{ detail });
    return json({ ip:row.ip });
  }

  // Facets include deleted servers, with their most recent name in this category.
  filters(category, cutoff) {
    const cached = this.facets.get(category);
    if (cached && cached.until > Date.now()) return cached.value;
    const actions = this.sql.exec("SELECT DISTINCT action FROM audit_logs WHERE category=? AND ts>=? ORDER BY action",
      category,cutoff).toArray().map(row => row.action);
    const servers = this.sql.exec(`SELECT a.server_id AS id,a.server_name AS name FROM audit_logs a
      WHERE a.id IN (SELECT max(id) FROM audit_logs WHERE category=? AND ts>=? AND server_id!=''
        GROUP BY server_id) ORDER BY name LIMIT 500`,category,cutoff).toArray();
    const value = { actions,servers };
    this.facets.set(category,{ value, until: Date.now()+60_000 });
    return value;
  }

  list(url) {
    const result = this.query(url);
    if (result instanceof Response) return result;
    const {events,next,category,cutoff} = result;
    return json({events,next,...this.filters(category,cutoff)});
  }

  exportCSV(request, url, session) {
    const ctx = this.context(request,session);
    const limit = 5000;
    const result = this.query(url,limit);
    if (result instanceof Response) {
      this.record(ctx,"operation","audit.export","failed",{ detail:{reason:"invalid_filter"} });
      return result;
    }
    const {events,next,category} = result;
    if (next !== null) {
      this.record(ctx,"operation","audit.export","failed",{ detail:{category,reason:"export_too_large"} });
      return json({error:"export_too_large",limit},413);
    }
    const response = auditCSV(category,events);
    this.record(ctx,"operation","audit.export","success",{ detail:{category,rows:events.length} });
    return response;
  }

  // Exports use the same redacted projection, filters and retention boundary as
  // the list. Never include a page cursor in a whole-result export.
  query(url, exportLimit = 0) {
    const p = url.searchParams, category = p.get("category") || "login";
    const invalid = () => json({error:"invalid_filter"},400);
    if (!CATEGORIES.includes(category)) return invalid();
    if (exportLimit && (p.has("limit") || p.has("before"))) return invalid();
    if (category === "login") this.flushLimited();
    for (const key of ["limit","before","from","to"]) {
      const s = p.get(key);
      if (s !== null && (!/^\d{1,16}$/.test(s) || !Number.isSafeInteger(Number(s)))) return invalid();
    }
    const limit = exportLimit || Number(p.get("limit") ?? 25), before = Number(p.get("before") ?? Number.MAX_SAFE_INTEGER);
    const cutoff = Date.now() - RETENTION, start = Number(p.get("from") || 0);
    const end = Number(p.get("to") ?? Number.MAX_SAFE_INTEGER);
    const q = (p.get("q") || "").trim();
    if (limit < 1 || limit > (exportLimit || 100) || before < 1 || start >= end || q.length > 80) return invalid();
    const where = ["category=?","id<?","ts>=?","ts<?"];
    const args = [category,before,Math.max(start,cutoff),end];
    for (const key of ["action","status","server_id"]) {
      const v = p.get(key);
      if (!v) continue;
      if (!/^[\w.-]{1,64}$/.test(v) || (key === "status" && !STATUSES.includes(v))) return invalid();
      where.push(key + "=?");
      args.push(v);
    }
    if (q) {
      // Never filter on the raw IP. Partial matches would bypass step-up auth.
      where.push(`instr(lower(server_name||' '||server_id||' '||country||' '||region||' '||device||' '||
        trace||' '||ref||' '||action||' '||ip_masked||' '||method||' '||actor),lower(?))>0`);
      args.push(q);
    }
    const events = this.sql.exec(`SELECT id,ts,last_ts,count,category,action,status,actor,trace,method,
      ip_masked AS ip,country,region,device,server_id,server_name,ref,detail FROM audit_logs
      WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`,...args,limit+1).toArray();
    const more = events.length > limit;
    if (more) events.pop();
    const live = new Map();
    if (category === "terminal") {
      for (const row of this.sql.exec("SELECT audit_ref,created_at FROM term_sessions WHERE audit_ref IS NOT NULL").toArray()) {
        live.set(row.audit_ref,row.created_at);
      }
    }
    for (const e of events) {
      e.detail = JSON.parse(e.detail);
      if (live.has(e.ref) && ["terminal.open","terminal.restore"].includes(e.action) &&
          ["pending","success"].includes(e.status)) {
        e.detail.stage = "active";
        e.detail.duration_ms = Math.max(0,Date.now()-live.get(e.ref));
      }
    }
    return {events,next:more ? events.at(-1).id : null,category,cutoff};
  }
}
