// Worker-side only. The panel can schedule a backup and read its status, never
// fetch an object, configure a destination or supply an encryption key.
import { json } from "./auth.js";

const DAY = 86_400_000;
const STATE = "audit_archive";
const LIMIT = 64;
const enc = new TextEncoder();
const header = enc.encode("NPAG1");

function keyBytes(env) {
  const key = env.AUDIT_ARCHIVE_KEY;
  if (typeof env.AUDIT_ARCHIVE?.put !== "function" || typeof key !== "string" ||
      !/^[A-Za-z0-9+/]{43}=$/.test(key) || key === env.SESSION_SECRET) return null;
  const raw = atob(key);
  if (raw.length !== 32 || btoa(raw) !== key) return null;
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}

async function seal(raw, document) {
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name:"AES-GCM", iv, additionalData:header, tagLength:128 },
    key, enc.encode(JSON.stringify(document)),
  );
  const bytes = new Uint8Array(header.length + iv.length + data.byteLength);
  bytes.set(header);
  bytes.set(iv, header.length);
  bytes.set(new Uint8Array(data), header.length + iv.length);
  return bytes;
}

export class AuditArchive {
  constructor(hub) {
    this.hub = hub;
    this.writing = false;
  }

  read() {
    return this.hub.getSetting(STATE, { enabled:false, next:null, last:null, error:null });
  }

  nextWake() {
    const state = this.read();
    return state.enabled ? state.next : null;
  }

  status() {
    const { enabled, next, last, error, job } = this.read();
    const configured = !!keyBytes(this.hub.env);
    return json({ configured, enabled, last, next:enabled ? next : null,
      error:enabled && !configured ? "archive_not_configured" : error,
      busy:enabled && !!job && !error && configured });
  }

  async handle(request, session) {
    if (!session || !this.hub.auth.active(session.id)) return json({ error:"unauthorized" },401);
    if (request.method === "GET") return this.status();
    if (request.method !== "POST") return json({ error:"method_not_allowed" },405);
    const body = await request.json().catch(() => null);
    const action = body?.action;
    if (!["enable","disable","run"].includes(action)) return json({ error:"invalid_action" },400);
    const ctx = this.hub.audit.context(request,session);
    const detail = { verification:body.totp ? "totp" : body.proof ? "telegram" : "" };
    const reject = (error,status) => {
      this.hub.auth.feedback?.describe(request,{reason:error});
      this.hub.audit.record(ctx,"operation","archive." + action,status === 403 ? "denied" : "failed",
        { detail:{ ...detail, reason:error } });
      return json({ error },status);
    };
    if (!await this.hub.auth.verifyAction(request,session,"archive",action,body))
      return reject("verification_failed",403);
    if (!this.hub.auth.active(session.id)) return json({ error:"unauthorized" },401);
    if (action !== "disable" && !keyBytes(this.hub.env)) return reject("archive_not_configured",503);
    const state = this.read();
    if (action === "run" && !state.enabled) return reject("archive_disabled",409);
    if (action !== "disable" && (this.writing || (state.enabled && state.job && !state.error)))
      return reject("archive_busy",409);

    const retry = action === "run" && !!state.job;
    const ref = (retry && state.job.ref) || crypto.randomUUID();
    if (retry) detail.stage = "retry";
    const id = this.hub.audit.record(ctx,"operation","archive." + action,
      action === "run" ? "pending" : "success",{ detail, ref });
    if (action === "enable" && state.enabled) return this.status();

    state.enabled = action !== "disable";
    state.error = null;
    state.next = state.enabled ? Date.now() + 1000 : null;
    // Pausing retains the last committed page and any unacknowledged ciphertext.
    if (state.enabled) {
      state.job ??= {};
      // A retry is a new approval for the same job. Preserve the initiating
      // event for its eventual outcome and correlate every retry by reference.
      if (action === "run" && !state.job.manual) Object.assign(state.job,{manual:id,ref});
      if (action === "run") {
        const receipt = this.hub.auth.feedback?.defer(request,"queued");
        if (receipt) state.job.receipt = receipt;
      } else if (state.job.receipt) this.hub.auth.feedback.send(state.job.receipt,"queued");
    } else if (state.job?.receipt) {
      this.hub.auth.feedback.send(state.job.receipt,"paused");
    }
    this.hub.setSetting(STATE,state);
    if (state.enabled) {
      try { await this.hub.wakeBy(state.next); }
      catch {
        this.failure();
        return json({ error:"archive_failed" },503);
      }
    }
    return this.status();
  }

  // Capture a fixed half-open window, then page in (ts,id) order using the
  // existing audit_time index. A login row may be merged for 5 minutes and
  // a rate-limited source can keep its counter open for another 60 seconds.
  // last_ts puts a revised row in the next window even if its id is old.
  page(job) {
    return this.hub.sql.exec(`SELECT * FROM audit_logs
      WHERE (ts,id)>(?,?) AND ts<? AND last_ts>=? AND last_ts<?
      ORDER BY ts,id LIMIT ?`,
      job.ts,job.id,job.until,job.since,job.until,LIMIT+1).toArray();
  }

  async stage(job, raw) {
    const rows = this.page(job);
    if (!rows.length) return null;
    const more = rows.length > LIMIT;
    if (more) rows.pop();
    const { ts, id } = rows.at(-1);
    const key = "audit/v1/" + new Date(job.until).toISOString().slice(0,10) +
      "/" + job.uuid + "-" + String(job.files + 1).padStart(6,"0") + ".npag";
    const bytes = await seal(raw,{ version:1, key, since:job.since, until:job.until, rows });
    const pending = { key, more, ts, id, rows:rows.length,
      activity:rows.some(row => row.actor !== "system" || row.action !== "archive.run") };
    // Keep only ciphertext in the outbox. If R2 accepted a PUT but its reply
    // was lost, the same bytes and object key survive eviction and TTL cleanup.
    this.hub.sql.exec("CREATE TABLE IF NOT EXISTS audit_archive_batch (slot INTEGER PRIMARY KEY, body BLOB NOT NULL)");
    this.hub.sql.exec("INSERT OR REPLACE INTO audit_archive_batch(slot,body) VALUES (1,?)",bytes.buffer);
    job.pending = pending;
    return bytes.buffer;
  }

  outcome(job, status, reason) {
    const detail = { rows:job.rows, files:job.files, source:job.manual ? "manual" : "automatic" };
    if (reason) detail.reason = reason;
    if (job.receipt) this.hub.auth.feedback.send(job.receipt,status,{
      rows:job.rows, files:job.files, reason, retrying:status === "failed",
    });
    if (job.manual) this.hub.audit.follow(job.manual,status,detail);
    // An automatic completion gets archived exactly once without generating
    // a new completion event every day on an otherwise idle installation.
    else if (reason || job.activity) this.hub.audit.record(null,"operation","archive.run",status,{ detail });
  }

  failure(error = "archive_failed") {
    // Discard provider exceptions, which may contain account or object data.
    try {
      const state = this.read();
      if (!state.enabled) return;
      const first = !state.error;
      state.error = error;
      state.next = Date.now() + (error === "archive_not_configured" ? 3_600_000 : 300_000);
      this.hub.setSetting(STATE,state);
      if (first && state.job) this.outcome(state.job,"failed",error);
    } catch { /* a failed storage operation may also prevent checkpointing */ }
  }

  async sweep() {
    if (this.writing) return;
    this.writing = true;
    try {
      const state = this.read();
      const now = Date.now();
      if (!state.enabled || state.next > now) return;
      const raw = keyBytes(this.hub.env);
      if (!raw) return this.failure("archive_not_configured");
      this.hub.audit.flushLimited();
      const job = state.job ??= {};
      if (!job.uuid) {
        const since = Math.max(state.through || 0,now-30*DAY);
        const floor = Math.max(since-360_000,now-30*DAY);
        Object.assign(job,{ uuid:crypto.randomUUID(), since, until:now, ts:floor, id:0, files:0, rows:0 });
        this.hub.setSetting(STATE,state);
      }
      let bytes;
      if (job.pending) {
        bytes = this.hub.sql.exec("SELECT body FROM audit_archive_batch WHERE slot=1").toArray()[0].body;
      } else {
        bytes = await this.stage(job,raw);
        // An authenticated pause may interleave with encryption or the PUT.
        if (!this.read().enabled) {
          this.hub.setSetting(STATE,{ ...state, enabled:false, next:null, error:null });
          return;
        }
        if (bytes) this.hub.setSetting(STATE,state);
      }
      const part = job.pending;
      if (part) {
        const saved = await this.hub.env.AUDIT_ARCHIVE.put(part.key,bytes,
          { httpMetadata:{ contentType:"application/octet-stream" } });
        if (!saved) throw Error("archive_failed");
        job.rows += part.rows;
        job.files++;
        job.activity ||= part.activity;
        job.ts = part.ts;
        job.id = part.id;
        delete job.pending;
      }
      state.error = null;
      if (part?.more) {
        state.next = Date.now() + 1000;
      } else {
        state.through = job.until;
        state.last = { ts:Date.now(), rows:job.rows, files:job.files };
        state.next = (Math.floor(job.until / DAY)+1)*DAY;
        delete state.job;
        this.outcome(job,"success");
      }
      if (!this.read().enabled) {
        state.enabled = false;
        state.next = null;
      }
      this.hub.setSetting(STATE,state);
      if (part) this.hub.sql.exec("DELETE FROM audit_archive_batch WHERE slot=1");
    } catch {
      // Never propagate an R2 failure into auth, terminal or alert scheduling.
      this.failure();
    } finally {
      this.writing = false;
    }
  }
}
