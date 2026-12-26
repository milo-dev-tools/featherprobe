// Only a completed, previously claimed removal can retire a server. A lost
// socket, a successful Telegram approval, and an Agent ACK are not receipts.
import {json, safeEqual, sha256Hex} from "./auth.js";
import {readPluginBody} from "./plugin-contract.js";
import {uninstallCommand} from "./releases.js";

const nodeID = /^srv_[a-z0-9]{1,32}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ticket = /^[0-9a-f]{64}$/;
const failures = ["not_installed","mismatch","unsafe_path","busy","systemd","cleanup_failed","cancelled"];
const active = row => row?.status === "pending" || row?.status === "accepted";
const only = (body,keys) => body && typeof body === "object" && !Array.isArray(body) &&
  Object.keys(body).every(key => keys.includes(key));
const fail = (error,status=409) => json({error},status);
function view({job,mode,status,expires,reason}) {
  // Older timeout rows do not tell us whether the Agent already started.
  const unclaimed = mode === "manual" && status === "expired" && reason === "claim_timeout";
  return {job,mode,status,expires,reason:unclaimed ? "timeout" : reason,...(unclaimed && {unclaimed:true})};
}

export class Uninstalls {
  constructor(hub) {
    this.hub = hub;
    this.sql = hub.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS agent_uninstall (
      server TEXT PRIMARY KEY, job TEXT UNIQUE NOT NULL, mode TEXT NOT NULL,
      origin TEXT NOT NULL, connection TEXT NOT NULL, owner TEXT NOT NULL,
      status TEXT NOT NULL, reason TEXT NOT NULL, expires INTEGER NOT NULL,
      token_hash TEXT NOT NULL, audit_id INTEGER, receipt TEXT)`);
  }

  // No bearer credentials or approval context in browser snapshots.
  views() {
    return new Map(this.sql.exec("SELECT server,job,mode,status,expires,reason FROM agent_uninstall").toArray()
      .map(row => [row.server,view(row)]));
  }
  view(id) {
    const row = this.sql.exec("SELECT job,mode,status,expires,reason FROM agent_uninstall WHERE server=?",id).toArray()[0];
    return row && view(row);
  }
  row(id) {
    return this.sql.exec("SELECT * FROM agent_uninstall WHERE server=?",id).toArray()[0];
  }
  locked(id) {
    const row = this.row(id);
    return active(row) && row.expires > Date.now();
  }
  update(id) {
    const server = this.hub.serverRow(id);
    if (server) this.hub.broadcastToBrowsers({type:"server_updated",
      server:this.hub.publicServer(server,this.hub.onlineAgents())});
  }
  busy(id) {
    this.hub.cleanupStaleTermSessions();
    return !!(this.hub.plugins.pending(id) || this.hub.advanced.busy(id) ||
      this.sql.exec("SELECT 1 FROM term_sessions WHERE server_id=? LIMIT 1",id).toArray().length);
  }
  target(id,mode) {
    if (mode === "manual") return "manual";
    const att = this.hub.agentSocket(id)?.deserializeAttachment();
    return mode === "remote" && att?.uninstall_v1 && att.connection ? "remote:"+att.connection : null;
  }
  blocked(id,mode) {
    if (this.locked(id)) return "job_pending";
    if (this.busy(id)) return "uninstall_busy";
    if (!this.target(id,mode)) return this.hub.agentSocket(id) ? "unavailable" : "offline";
    return null;
  }
  forget(id) {
    this.sql.exec("DELETE FROM agent_uninstall WHERE server=?",id);
  }
  expire(id) {
    const row = this.row(id);
    if (active(row) && row.expires <= Date.now()) this.finish(row,"timeout");
  }
  sweep() {
    for (const {server} of this.sql.exec("SELECT server FROM agent_uninstall WHERE status IN ('pending','accepted') AND expires<=?",Date.now()).toArray())
      this.expire(server);
    return this.sql.exec("SELECT MIN(expires) AS t FROM agent_uninstall WHERE status IN ('pending','accepted')").one().t;
  }
  finish(row,reason) {
    const status = reason === "ok" ? "success" : reason === "timeout" ? "expired" :
      reason === "cancelled" ? "cancelled" : "failed";
    const storedReason = row.mode === "manual" && row.status === "pending" && reason === "timeout"
      ? "claim_timeout" : reason;
    const result = this.sql.exec(`UPDATE agent_uninstall SET token_hash='',owner='',receipt=NULL,status=?,reason=?
      WHERE job=? AND status IN ('pending','accepted')`,status === "cancelled" ? "failed" : status,storedReason,row.job);
    if (!result.rowsWritten) return;
    this.hub.audit.follow(row.audit_id,status,{reason});
    if (status === "success") this.hub.removeServer(row.server,null,row.job);
    else this.update(row.server);
    if (row.receipt) this.hub.auth.feedback.send(JSON.parse(row.receipt),status,{reason});
  }

  async route(request,session,id) {
    const url = new URL(request.url);
    if (!nodeID.test(id) || !this.hub.serverRow(id)) return fail("server_not_found",404);
    this.expire(id);
    if (request.method === "GET") {
      const row = this.row(id);
      return json(row ? view(row) : {status:"idle"});
    }
    if (!["POST","DELETE"].includes(request.method)) return fail("method_not_allowed",405);
    if (url.protocol !== "https:") return fail("https_required",403);
    if (request.headers.get("origin") !== url.origin) return fail("forbidden",403);
    const body = await readPluginBody(request);
    const {auth,audit} = this.hub;
    if (!auth.active(session.id)) return fail("unauthorized",401);
    if (request.method === "DELETE") {
      const row = this.row(id);
      if (!only(body,["job"]) || !row || body.job !== row.job ||
          row.mode !== "manual" || row.status !== "pending") return fail("unavailable");
      this.finish(row,"cancelled");
      return json(view(this.row(id)));
    }

    const context = audit.context(request,session);
    const verification = body?.totp ? "totp" : body?.proof ? "telegram" : "";
    const reject = (error,status=409) => {
      audit.record(context,"operation","server.uninstall","denied",{server_id:id,detail:{verification,reason:error}});
      return fail(error,status);
    };
    if (auth.limit("uninstall:"+session.id,8)) return fail("rate_limited",429);
    if (!only(body,["mode","confirm","totp","proof"]) || body.confirm !== true ||
        !["manual","remote"].includes(body.mode)) return reject("confirmation_required",400);
    if (Object.hasOwn(body,"totp") === Object.hasOwn(body,"proof")) return reject("step_up_required",403);
    const {mode} = body;
    const blocked = this.blocked(id,mode);
    if (blocked) return reject(blocked);
    const target = this.target(id,mode);
    const job = crypto.randomUUID();
    const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2,"0")).join("");
    const tokenHash = await sha256Hex(token);
    const command = mode === "manual" ? uninstallCommand(url.origin,id,job,token) : undefined;

    if (Object.hasOwn(body,"totp")) {
      if (!await auth.useTotp(body.totp)) return reject("invalid_totp",403);
    } else if (!auth.telegramEnabled(url) || !auth.consume(request,body.proof,session,"uninstall",id,0,target))
      return reject("invalid_proof",403);

    // WebCrypto may have yielded. No await between revalidation, reservation
    // and dispatch. Never transfer authority to a replacement socket.
    if (!auth.active(session.id)) return reject("unauthorized",401);
    if (!this.hub.serverRow(id)) return reject("server_not_found",404);
    this.expire(id);
    const changed = this.blocked(id,mode);
    if (changed || target !== this.target(id,mode)) return reject(changed || "unavailable");
    const connection = mode === "remote" ? this.hub.agentSocket(id).deserializeAttachment().connection : "";
    const expires = Date.now() + (mode === "manual" ? 600_000 : 120_000);
    const auditId = audit.record(context,"operation","server.uninstall","pending",
      {server_id:id,ref:job,detail:{scope:mode,verification}});
    const receipt = auth.feedback.defer(request,"running");
    this.sql.exec(`INSERT OR REPLACE INTO agent_uninstall
      (server,job,mode,origin,connection,owner,status,reason,expires,token_hash,audit_id,receipt)
      VALUES(?,?,?,?,?,?,'pending','',?,?,?,?)`,id,job,mode,url.origin,connection,session.id,expires,
      tokenHash,auditId,receipt ? JSON.stringify(receipt) : null);
    this.hub.ctx.waitUntil(this.hub.wakeBy(expires));
    if (mode === "remote") {
      try { this.hub.agentSocket(id).send(JSON.stringify({type:"agent_uninstall",job,token})); }
      catch { this.finish(this.row(id),"offline"); return fail("offline"); }
    }
    this.update(id);
    return json({job,mode,status:"pending",expires,command},202);
  }

  ack(att,msg) {
    const row = this.row(att.server_id);
    if (!row || row.mode !== "remote" || row.connection !== att.connection || row.job !== msg.job ||
        row.status !== "pending") return;
    // "accepted" means that systemd launched the helper. Only the helper's
    // HTTPS claim and final result can confirm that any cleanup took place.
    if (msg.status === "failed" && ["busy","unauthorized","launch_failed"].includes(msg.reason))
      this.finish(row,msg.reason);
  }

  async callback(request,stage) {
    const url = new URL(request.url);
    if (request.method !== "POST" || url.protocol !== "https:" || url.search) return fail("uninstall_request_invalid",403);
    const body = await readPluginBody(request);
    const fields = ["server_id","job","token"];
    if (stage !== "claim") fields.push("status","reason");
    if (!only(body,fields) || ![body.server_id,body.job,body.token].every(v=>typeof v==="string") ||
        !nodeID.test(body.server_id) || !uuid.test(body.job) || !ticket.test(body.token)) return fail("invalid_request",400);
    const digest = await sha256Hex(body.token);
    const row = this.row(body.server_id);
    // Distinguish a Hub refusal from an HTML/edge 403 without revealing
    // whether an unauthenticated caller guessed an existing node or task.
    if (!row || row.job !== body.job || row.origin !== url.origin || !safeEqual(row.token_hash,digest) ||
        !active(row) || row.expires <= Date.now()) return fail("uninstall_ticket_invalid",403);
    if (stage === "claim") {
      if (row.status !== "pending") return fail("unavailable");
      const error = !this.hub.auth.active(row.owner) ? "unauthorized" :
        this.busy(row.server) ? "busy" :
        row.mode === "remote" && this.target(row.server,row.mode) !== "remote:"+row.connection ? "offline" : "";
      if (error) { this.finish(row,error); return fail("unavailable"); }
      const expires = Date.now()+120_000;
      this.sql.exec("UPDATE agent_uninstall SET status='accepted',expires=? WHERE job=?",expires,row.job);
      this.hub.ctx.waitUntil(this.hub.wakeBy(expires));
      this.update(row.server);
      return new Response("claimed",{headers:{"cache-control":"no-store"}});
    }
    if (stage === "reject" ? row.status !== "pending" : row.status !== "accepted") return fail("unavailable");
    if (body.status === "failed" && failures.includes(body.reason)) this.finish(row,body.reason);
    else if (stage === "result" && body.status === "success" && body.reason === "ok") {
      this.hub.ctx.storage.transactionSync(() => this.finish(row,"ok"));
    } else return fail("invalid_request",400);
    return json({ok:true});
  }
}
