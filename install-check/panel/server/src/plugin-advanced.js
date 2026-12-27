// Private, one-use actions share the node's execution slot, never the ordinary
// report/history table. No executable path, parameters or raw log from a caller.
import { json } from "./auth.js";
import { allowsSummary, bindingRelease, summaryRelease, isSummaryAction, sshSummary as policy, strictTokens, summaryActionFromBinding } from "./plugin-contract.js";
import { agentAtLeast, currentPlugins, genericError, readPluginBody } from "./plugins.js";

const cooldown = 60_000;
const active = row => row?.status === "pending" || row?.status === "running" || row?.status === "confirming";
const fail = (error,status=400) => json({error},status);
const allowedErrors = new Set(["disabled","busy","offline","not_installed","unsupported_version","policy_denied",
  "rate_limited","timeout","cancelled","verification_failed","output_limit","invalid_report","unavailable",
  "unsupported_arch","install_disabled","already_installed","download_failed","install_failed"]);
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
      status TEXT NOT NULL, audit_id INTEGER NOT NULL, receipt TEXT, code TEXT, report TEXT, read_until INTEGER
    ) WITHOUT ROWID`);
    // An install must not delay the first read or reset an existing read
    // cooldown. Rows created before this column were all read operations.
    try { this.sql.exec("SELECT read_until FROM plugin_private LIMIT 0"); }
    catch { this.sql.exec("ALTER TABLE plugin_private ADD COLUMN read_until INTEGER"); }
  }

  row(server) {
    return this.sql.exec("SELECT * FROM plugin_private WHERE server=?",server).toArray()[0];
  }

  // Re-evaluate against this socket's exact inventory. A Telegram proof must
  // not travel across a reconnect, disable/re-enable, update, or node rename.
  inspect(server, action, pluginId = policy.id) {
    let release = summaryRelease(pluginId);
    if (typeof server !== "string" || !isSummaryAction(action) || !release) return {error:"invalid_params"};
    const node = this.hub.serverRow(server);
    if (!node) return {error:"server_not_found"};
    const ws = this.hub.agentSocket(server), att = ws?.deserializeAttachment();
    if (!att?.connection || att.server_id !== server) return {error:"offline"};
    // The legacy collector only knows the diagnostic. Security's base
    // plugin can run on older Agents, its advanced action cannot.
    if (release.id !== policy.id && !agentAtLeast(att.agent_version,"0.11.0"))
      return {error:"unsupported_version"};
    const capabilities = att.capabilities ?? [];
    const store = att.ssh_install && capabilities.includes(policy.installCapability) &&
      capabilities.includes("plugin_install_v1") && capabilities.includes("plugin_manage_v1") &&
      capabilities.includes("plugin_generic_v1") && capabilities.includes("plugins_v1");
    const managed = store && capabilities.includes(policy.managedCapability);
    const ready = capabilities.includes(policy.capability);
    if (action !== policy.action && !store) return {error:"install_disabled"};
    const list = currentPlugins(att,node);
    if (!att.summary_generation || !list) return {error:"policy_denied"};
    if (action === policy.action) {
      if (!ready || !(att.ssh_summary || managed)) return {error:"policy_denied"};
    } else {
      if (action === policy.installAction && (ready || managed)) return {error:"already_installed"};
      if (action === policy.removeAction && !managed) return {error:"policy_denied"};
    }
    const item = list.find(p => p.id === release.id);
    // Uninstall remains available through the original shared collector binding.
    if (action !== policy.removeAction && item?.version === "0.2.1" && item.id === policy.id) {
      if (!agentAtLeast(att.agent_version,"0.13.0")) return {error:"unsupported_version"};
      release = summaryRelease(item.id,item.version);
    }
    const binding = JSON.stringify([action,server,node.name,att.connection,att.summary_generation,
      release.id,release.version,release.descriptor_sha256]);
    // Revocation stays available after the user removes the diagnostic.
    if (action === policy.removeAction) return {binding,ws,att};
    if (!item) return {error:"not_installed"};
    // Fresh store installs are disabled. Let the user finish setup here
    // without activating the diagnostic or granting it any read permission.
    if (action === policy.action && !item.enabled) return {error:"disabled"};
    const catalog = this.hub.plugins.resolve(release.id,item);
    if (!allowsSummary(item) || !allowsSummary(catalog) || item.schema_version !== 1 || genericError(att,catalog))
      return {error:"unsupported_version"};
    return {binding,ws,att};
  }

  target(server, action, pluginId) {
    return this.inspect(server,action,pluginId).binding ?? null;
  }

  busy(server) {
    const row = this.row(server);
    if (!active(row)) return false;
    if (row.deadline > Date.now()) return true;
    this.finish(row,"timeout");
    return false;
  }

  blocked(server, action = policy.action) {
    if (this.hub.uninstalls?.locked(server) || this.hub.plugins.pending(server) || this.busy(server)) return "busy";
    const row = this.row(server);
    return action === policy.action && (row?.read_until ?? row?.expires) > Date.now() ? "rate_limited" : null;
  }

  finish(row, code, report = null) {
    const status = !code ? "succeeded" : code === "cancelled" ? "cancelled" : code === "timeout" ? "timed_out" : "failed";
    const change = this.sql.exec(`UPDATE plugin_private SET status=?,code=?,report=?,receipt=NULL
      WHERE server=? AND run_id=? AND status IN ('pending','running','confirming')`,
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
    const rows = this.sql.exec("SELECT * FROM plugin_private WHERE deadline<=? AND status IN ('pending','running','confirming')",now);
    for (const row of rows.toArray()) this.finish(row,"timeout");
    this.sql.exec("DELETE FROM plugin_private WHERE expires<=?",now);
    return this.sql.exec(`SELECT MIN(CASE WHEN status IN ('pending','running','confirming') THEN deadline ELSE expires END)
      AS wake FROM plugin_private`).one().wake;
  }

  message(att,msg,raw) {
    const row = this.row(att.server_id);
    if (!active(row) || row.connection !== att.connection || msg.run_id !== row.run_id) return;
    if (row.deadline <= Date.now()) return this.finish(row,"timeout");
    if (raw.length > 1024 || !strictTokens(raw)) return this.finish(row,"invalid_report");
    if (msg.type === "plugin_error")
      return this.finish(row,allowedErrors.has(msg.code) ? msg.code : "plugin_failed");
    const action = summaryActionFromBinding(row.binding);
    const release = bindingRelease(row.binding);
    if (!action || !release || (action === policy.action && !this.hub.auth.active(row.owner)) ||
        this.target(row.server,action,release.id) !== row.binding)
      return this.finish(row,"policy_denied");
    if (msg.type === "plugin_started" && row.status === "pending" &&
        msg.plugin === release.id && msg.version === release.version) {
      this.sql.exec("UPDATE plugin_private SET status='running' WHERE server=?",row.server);
      return;
    }
    if (msg.type !== "plugin_result" || row.status !== "running")
      return this.finish(row,"invalid_report");
    if (action !== policy.action) {
      if (msg.report?.action !== action || Object.keys(msg.report).length !== 1)
        return this.finish(row,"invalid_report");
      // Wait for a fresh inventory on the same socket before announcing
      // success. Persist this step across Durable Object hibernation.
      this.sql.exec("UPDATE plugin_private SET status='confirming' WHERE server=?",row.server);
      return;
    }
    if (!validReport(msg.report)) return this.finish(row,"invalid_report");
    this.finish(row,null,msg.report);
  }

  inventory(att, info) {
    const row = this.row(att.server_id);
    if (row?.status !== "confirming" || row.connection !== att.connection) return;
    if (row.deadline <= Date.now()) return this.finish(row,"timeout");
    const action = summaryActionFromBinding(row.binding);
    const release = bindingRelease(row.binding);
    const managed = info.capabilities.includes(policy.managedCapability);
    const ready = info.capabilities.includes(policy.capability);
    const supported = info.capabilities.includes(policy.installCapability);
    // A pre-existing local pin may remain valid when its managed sibling is
    // removed. In that case the Agent withdraws store management entirely.
    const confirmed = release && info.plugins_reported_at && info.capabilities.includes("plugin_install_v1") &&
      info.capabilities.includes("plugin_generic_v1") &&
      (action === policy.installAction ? managed && ready && supported &&
        info.plugins.some(p => p.id === release.id && allowsSummary(p) && p.schema_version === 1)
        : action === policy.removeAction && !managed && (!ready || !supported && att.ssh_summary));
    this.finish(row,confirmed ? null : "verification_failed");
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
    if (!isSummaryAction(body?.action) || Object.keys(body).some(k=>!["action","plugin","totp","proof"].includes(k)) ||
        ("plugin" in body && !summaryRelease(body.plugin)) ||
        ("proof" in body && "totp" in body)) return fail("invalid_params");
    const {action, plugin = policy.id} = body;
    const {auth,plugins} = this.hub;
    const node = this.hub.serverRow(server);
    if (!node) return fail("server_not_found",404);
    const plan = this.inspect(server,action,plugin);
    const release = bindingRelease(plan.binding) ?? summaryRelease(plugin);
    const grant = plugins.operation(request,session,node,"authorize",release);
    const verification = "totp" in body ? "totp" : "proof" in body ? "telegram" : "";
    const deny = (reason,status) => {
      grant.record(status === 429 ? "limited" : "denied",{reason,verification,scope:action});
      auth.feedback.describe(request,{reason});
      return fail(reason,status);
    };
    if (!verification) return deny("verification_required",403);
    if (plan.error) return deny(plan.error,409);
    // Don't spend an authenticator code during cooldown. A Telegram proof
    // already exists, so redeem it and return the actual outcome to the Bot.
    const blocked = verification === "totp" && this.blocked(server,action);
    if (blocked) return deny(blocked,blocked === "busy" ? 409 : 429);
    if (!await auth.verifyPlugin(request,session,server,plan.binding,body))
      return deny(verification === "totp" ? "invalid_totp" : "invalid_proof",403);

    // No asynchronous work between the final checks, reservation and send.
    if (!auth.active(session.id)) return deny("unauthorized",401);
    const current = this.inspect(server,action,plugin);
    if (current.binding !== plan.binding) return deny("policy_denied",409);
    const reason = this.blocked(server,action);
    if (reason) return deny(reason,reason === "busy" ? 409 : 429);
    const now = Date.now(), timeout = action === policy.action ? 5 : 45;
    const previous = this.row(server);
    const readUntil = action === policy.action ? now+cooldown : previous?.read_until ?? previous?.expires ?? 0;
    const ref = crypto.randomUUID(), token = crypto.randomUUID(), deadline = now + (timeout+5)*1000;
    grant.record("success",{verification,scope:action},ref);
    const audit = plugins.operation(request,session,node,action,release).record("pending",{verification},ref);
    const receipt = auth.feedback.defer(request,"running");
    this.sql.exec(`INSERT OR REPLACE INTO plugin_private
      (server,run_id,owner,connection,binding,created,deadline,expires,status,audit_id,receipt,read_until)
      VALUES(?,?,?,?,?,?,?,?,'pending',?,?,?)`,server,token,session.id,current.att.connection,plan.binding,
      now,deadline,now+cooldown,audit,receipt ? JSON.stringify(receipt) : null,readUntil);
    this.hub.ctx.waitUntil(this.hub.wakeBy(deadline));
    try {
      current.ws.send(JSON.stringify({type:"plugin_run",protocol_version:1,run_id:token,
        plugin:release.id,version:release.version,descriptor_sha256:release.descriptor_sha256,
        action,params:{},timeout_sec:timeout}));
    } catch {
      this.finish(this.row(server),"offline");
      return fail("offline",409);
    }
    return json({run_id:token,action,status:"pending"},202);
  }

  status(server,runId,cancel,session) {
    this.busy(server);
    let row = this.row(server);
    if (row?.run_id !== runId || row.owner !== session.id || row.expires <= Date.now())
      return fail("run_not_found",404);
    const action = summaryActionFromBinding(row.binding);
    if (!action) return fail("run_not_found",404);
    if (cancel && action !== policy.action) return fail("method_not_allowed",405);
    if (cancel && active(row)) {
      this.finish(row,"cancelled");
      const ws = this.hub.agentSocket(server);
      if (ws?.deserializeAttachment()?.connection === row.connection) {
        try { ws.send(JSON.stringify({type:"plugin_cancel",protocol_version:1,run_id:runId})); } catch {}
      }
      row = this.row(server);
    }
    if (row.report && this.target(server,policy.action,bindingRelease(row.binding)?.id) !== row.binding) return fail("run_not_found",404);
    return json({run_id:runId,action,status:row.status === "confirming" ? "running" : row.status,
      ...(row.code && {code:row.code}),...(row.report && {report:JSON.parse(row.report)})});
  }
}
