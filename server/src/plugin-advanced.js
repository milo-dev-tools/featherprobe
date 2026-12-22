// Private, one-use actions share the node's execution slot, never the ordinary
// report/history table. No executable path, parameters or raw log from a caller.
import { json } from "./auth.js";
import { allowsSummary, sshSummary as policy, bindingRelease, summaryRelease, strictTokens } from "./plugin-contract.js";
import { currentPlugins, genericError, readPluginBody } from "./plugins.js";

const timeout = 5, cooldown = 60_000;
const active = row => row?.status === "pending" || row?.status === "running";
const fail = (error,status=400) => json({error},status);
const allowedErrors = new Set(["disabled","busy","offline","not_installed","unsupported_version","policy_denied",
  "rate_limited","timeout","cancelled","verification_failed","output_limit","invalid_report","unavailable"]);
const count = n => Number.isSafeInteger(n) && n >= 0 && n <= 1048576;
function validReport(r) {
  return r?.action === policy.action && Object.keys(r).length === 5 &&
    count(r.bytes) && r.bytes > 0 && count(r.failed_password) && count(r.failed_publickey) &&
    (r.failed_password + r.failed_publickey) * 15 <= r.bytes &&
    typeof r.truncated === "boolean" && (!r.truncated || r.bytes === 1048576);
}

export class AdvancedPlugins {
  constructor(hub) {
    this.hub = hub;
    this.sql = hub.sql;
    // At most one short-lived record per node. owner is the internal session
    // identifier, never the cookie. The expiry is enforced even before sweep.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS plugin_private (
      server TEXT PRIMARY KEY, run_id TEXT NOT NULL, owner TEXT NOT NULL, connection TEXT NOT NULL,
      binding TEXT NOT NULL, created INTEGER NOT NULL, deadline INTEGER NOT NULL, expires INTEGER NOT NULL,
      status TEXT NOT NULL, audit_id INTEGER NOT NULL, receipt TEXT, code TEXT, report TEXT
    ) WITHOUT ROWID`);
  }

  row(server) {
    return this.sql.exec("SELECT * FROM plugin_private WHERE server=?",server).toArray()[0];
  }

  // Re-evaluate against this socket's exact inventory. A Telegram proof must
  // not travel across a reconnect, disable/re-enable, update, or node rename.
  inspect(server, action, pluginId = "nodepulse-load") {
    const release = summaryRelease(pluginId);
    if (typeof server !== "string" || action !== policy.action || !release) return {error:"invalid_params"};
    const node = this.hub.serverRow(server);
    if (!node) return {error:"server_not_found"};
    const ws = this.hub.agentSocket(server), att = ws?.deserializeAttachment();
    if (!att?.connection || att.server_id !== server) return {error:"offline"};
    if (!att.ssh_summary || !att.summary_generation || !att.capabilities?.includes(policy.capability))
      return {error:"policy_denied"};
    const item = currentPlugins(att,node)?.find(p => p.id === release.id);
    if (!item) return {error:"not_installed"};
    if (!item.enabled) return {error:"disabled"};
    const catalog = this.hub.plugins.resolve(release.id,item);
    if (!allowsSummary(item) || !allowsSummary(catalog) || item.schema_version !== 1 || genericError(att,catalog))
      return {error:"unsupported_version"};
    const binding = JSON.stringify([action,server,node.name,att.connection,att.summary_generation,
      release.id,release.version,release.descriptor_sha256]);
    return {binding,ws,att,release};
  }

  target(server, action, pluginId) {
    return this.inspect(server,action,pluginId).binding ?? null;
  }

  // The binding is Hub-generated; recover which reviewed release a stored
  // run belongs to so status/result checks re-validate that exact entry.
  bindingPlugin(binding) {
    return bindingRelease(binding)?.id ?? null;
  }

  busy(server) {
    const row = this.row(server);
    if (!active(row)) return false;
    if (row.deadline > Date.now()) return true;
    this.finish(row,"timeout");
    return false;
  }

  blocked(server) {
    if (this.hub.plugins.pending(server) || this.busy(server)) return "busy";
    return this.row(server)?.expires > Date.now() ? "rate_limited" : null;
  }

  finish(row, code, report = null) {
    const status = !code ? "succeeded" : code === "cancelled" ? "cancelled" : code === "timeout" ? "timed_out" : "failed";
    const change = this.sql.exec(`UPDATE plugin_private SET status=?,code=?,report=?,receipt=NULL
      WHERE server=? AND run_id=? AND status IN ('pending','running')`,
      status,code,report && JSON.stringify(report),row.server,row.run_id);
    if (!change.rowsWritten) return;
    this.hub.audit.follow(row.audit_id, code === "timeout" ? "expired" : code === "cancelled" ? "cancelled" :
      code ? "failed" : "success", {duration_ms:Math.max(0,Date.now()-row.created),...(code && {reason:code})});
    if (row.receipt) this.hub.auth.feedback.send(JSON.parse(row.receipt),
      code === "cancelled" ? "cancelled" : code ? "failed" : "success",code ? {reason:code} : {});
  }

  disconnect(att) {
    const row = this.row(att.server_id);
    if (active(row) && row.connection === att.connection) this.finish(row,"offline");
  }

  removeServer(server) {
    const row = this.row(server);
    if (active(row)) this.finish(row,"server_deleted");
    this.sql.exec("DELETE FROM plugin_private WHERE server=?",server);
  }

  sweep() {
    const now = Date.now();
    const rows = this.sql.exec("SELECT * FROM plugin_private WHERE deadline<=? AND status IN ('pending','running')",now);
    for (const row of rows.toArray()) this.finish(row,"timeout");
    this.sql.exec("DELETE FROM plugin_private WHERE expires<=?",now);
    return this.sql.exec(`SELECT MIN(CASE WHEN status IN ('pending','running') THEN deadline ELSE expires END)
      AS wake FROM plugin_private`).one().wake;
  }

  message(att,msg,raw) {
    const row = this.row(att.server_id);
    if (!active(row) || row.connection !== att.connection || msg.run_id !== row.run_id) return;
    if (row.deadline <= Date.now()) return this.finish(row,"timeout");
    if (raw.length > 1024 || !strictTokens(raw)) return this.finish(row,"invalid_report");
    if (msg.type === "plugin_error")
      return this.finish(row,allowedErrors.has(msg.code) ? msg.code : "plugin_failed");
    const release = summaryRelease(this.bindingPlugin(row.binding));
    if (!release || !this.hub.auth.active(row.owner) ||
        this.target(row.server,policy.action,release.id) !== row.binding)
      return this.finish(row,"policy_denied");
    if (msg.type === "plugin_started" && row.status === "pending" &&
        msg.plugin === release.id && msg.version === release.version) {
      this.sql.exec("UPDATE plugin_private SET status='running' WHERE server=?",row.server);
      return;
    }
    if (msg.type !== "plugin_result" || row.status !== "running" || !validReport(msg.report))
      return this.finish(row,"invalid_report");
    this.finish(row,null,msg.report);
  }

  async route(request,server,runId,cancel,session) {
    const url = new URL(request.url);
    if (url.search) return fail("invalid_params");
    const post = !runId || cancel;
    if (request.method !== (post ? "POST" : "GET")) return fail("method_not_allowed",405);
    if (post && request.headers.get("origin") !== url.origin) return fail("forbidden",403);
    if (!session?.id || !this.hub.auth.active(session.id)) return fail("unauthorized",401);
    if (runId) return this.status(server,runId,cancel,session);
    const body = await readPluginBody(request);
    if (body?.action !== policy.action ||
        Object.keys(body).some(k=>!["action","plugin","totp","proof"].includes(k)) ||
        ("plugin" in body && !summaryRelease(body.plugin)) ||
        ("proof" in body && "totp" in body)) return fail("invalid_params");
    const pluginId = body.plugin ?? "nodepulse-load";
    const {auth,plugins} = this.hub;
    const node = this.hub.serverRow(server);
    if (!node) return fail("server_not_found",404);
    const grant = plugins.operation(request,session,node,"authorize",summaryRelease(pluginId));
    const verification = "totp" in body ? "totp" : "proof" in body ? "telegram" : "";
    const deny = (reason,status) => {
      grant.record(status === 429 ? "limited" : "denied",{reason,verification,scope:policy.action});
      auth.feedback.describe(request,{reason});
      return fail(reason,status);
    };
    if (!verification) return deny("verification_required",403);
    const plan = this.inspect(server,body.action,pluginId);
    if (plan.error) return deny(plan.error,409);
    // Don't spend an authenticator code during cooldown. A Telegram proof
    // already exists, so redeem it and return the actual outcome to the Bot.
    const blocked = verification === "totp" && this.blocked(server);
    if (blocked) return deny(blocked,blocked === "busy" ? 409 : 429);
    if (!await auth.verifyPlugin(request,session,server,plan.binding,body))
      return deny(verification === "totp" ? "invalid_totp" : "invalid_proof",403);

    // No asynchronous work between the final checks, reservation and send.
    if (!auth.active(session.id)) return deny("unauthorized",401);
    const current = this.inspect(server,body.action,pluginId);
    if (current.binding !== plan.binding) return deny("policy_denied",409);
    const reason = this.blocked(server);
    if (reason) return deny(reason,reason === "busy" ? 409 : 429);
    const now = Date.now();
    const ref = crypto.randomUUID(), token = crypto.randomUUID(), deadline = now + (timeout+5)*1000;
    grant.record("success",{verification,scope:policy.action},ref);
    const audit = plugins.operation(request,session,node,policy.action,plan.release).record("pending",{verification},ref);
    const receipt = auth.feedback.defer(request,"running");
    this.sql.exec(`INSERT OR REPLACE INTO plugin_private
      (server,run_id,owner,connection,binding,created,deadline,expires,status,audit_id,receipt)
      VALUES(?,?,?,?,?,?,?,?,'pending',?,?)`,server,token,session.id,current.att.connection,plan.binding,
      now,deadline,now+cooldown,audit,receipt ? JSON.stringify(receipt) : null);
    this.hub.ctx.waitUntil(this.hub.wakeBy(deadline));
    try {
      current.ws.send(JSON.stringify({type:"plugin_run",protocol_version:1,run_id:token,
        plugin:plan.release.id,version:plan.release.version,descriptor_sha256:plan.release.descriptor_sha256,
        action:policy.action,params:{},timeout_sec:timeout}));
    } catch {
      this.finish(this.row(server),"offline");
      return fail("offline",409);
    }
    return json({run_id:token,action:policy.action,status:"pending"},202);
  }

  status(server,runId,cancel,session) {
    this.busy(server);
    let row = this.row(server);
    if (row?.run_id !== runId || row.owner !== session.id || row.expires <= Date.now())
      return fail("run_not_found",404);
    if (cancel && active(row)) {
      this.finish(row,"cancelled");
      const ws = this.hub.agentSocket(server);
      if (ws?.deserializeAttachment()?.connection === row.connection) {
        try { ws.send(JSON.stringify({type:"plugin_cancel",protocol_version:1,run_id:runId})); } catch {}
      }
      row = this.row(server);
    }
    if (row.report && this.target(server,policy.action,this.bindingPlugin(row.binding)) !== row.binding) return fail("run_not_found",404);
    return json({run_id:runId,action:policy.action,status:row.status,
      ...(row.code && {code:row.code}),...(row.report && {report:JSON.parse(row.report)})});
  }
}
