import { updateApproval } from "./telegram.js";
import { bindingRelease, isSummaryAction, summaryActionFromBinding, summaryRelease } from "./plugin-contract.js";

// Both the prompt and deferred edits keep the reviewed plugin ID and action,
// never the connection ID, inventory generation or descriptor digest.
export function pluginReceipt({action_target,plugin}) {
  if (isSummaryAction(action_target) || action_target === "")
    return {action_target, plugin:summaryRelease(plugin)?.id};
  return {action_target:summaryActionFromBinding(action_target), plugin:bindingRelease(action_target)?.id};
}

// Store only fields the Bot can display. In particular a challenge may carry a
// browser ticket, HMAC, owner IP and callback code that must never be copied.
function receipt(row) {
  const {config_id, message_id, purpose, match_code, server, server_name, audit_id} = row;
  const safe = {config_id, message_id, purpose, match_code, server, server_name, audit_id};
  if (purpose === "uninstall") return {...safe,action_target:row.action_target.split(":")[0]};
  if (purpose === "plugin") return {...safe, ...pluginReceipt(row)};
  const action_target = purpose === "revoke" && row.action_target !== "others" ? "one" : row.action_target;
  return {...safe, action_target};
}

export class ApprovalFeedback {
  constructor(hub) {
    this.hub = hub;
    this.sql = hub.sql;
    this.requests = new WeakMap();
    this.sending = new Set();
    this.sql.exec(`CREATE TABLE IF NOT EXISTS auth_feedback (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, config_id TEXT NOT NULL, message_id INTEGER NOT NULL,
      payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0,
      UNIQUE(config_id, message_id)
    )`);
  }

  // Only an atomically redeemed approval can be attached to a business
  // request. Never infer the outcome from a successful callback or poll.
  attach(request, config, row) {
    if (row.message_id && request) this.requests.set(request, {config, row:receipt(row)});
  }

  describe(request, details) {
    const item = this.requests.get(request);
    if (item) item.details = details;
  }

  // Long-running operations persist the safe receipt with their own state.
  defer(request, stage) {
    const item = this.requests.get(request);
    if (!item) return;
    this.requests.delete(request);
    this.send(item.row, stage, {}, item.config);
    return item.row;
  }

  finish(request, ok) {
    const item = this.requests.get(request);
    if (!item) return;
    this.requests.delete(request);
    this.send(item.row, ok ? "success" : "failed", item.details, item.config);
  }

  send(row, status, details = {}, config) {
    if (!row?.message_id) return;
    config ??= this.hub.auth.bot;
    if (!config.id || row.config_id !== config.id) return;
    const payload = JSON.stringify({row:receipt(row), status,
      details:row.purpose === "plugin" ? {reason:details.reason} : details});
    // Newer states supersede queued edits. No bot credential in the outbox.
    this.sql.exec(`INSERT OR REPLACE INTO auth_feedback(config_id,message_id,payload)
      VALUES (?,?,?)`, config.id, row.message_id, payload);
    this.deliver(config, row.message_id);
  }

  deliver(config, messageId) {
    const key = config.id + "/" + messageId;
    if (this.sending.has(key)) return;
    this.sending.add(key);
    const work = this.drain(config, messageId, key);
    this.hub.ctx.waitUntil?.(work);
  }

  // Serialize edits to each message, even when the browser redeems an
  // approval before Telegram has acknowledged the preceding edit.
  async drain(config, messageId, key) {
    try {
      for (;;) {
        const item = this.sql.exec(`SELECT * FROM auth_feedback WHERE config_id=? AND message_id=?`,
          config.id, messageId).toArray()[0];
        if (!item || item.due > Date.now()) return;
        const {row, status, details} = JSON.parse(item.payload);
        try {
          await updateApproval(this.hub.env, config, row, status, details);
        } catch (error) {
          if (error.retryable !== false && item.attempts < 3 && this.hub.auth.bot.id === config.id) {
            const delay = error.retryAfter || [3, 15, 60][item.attempts];
            const due = Date.now() + delay * 1000;
            const saved = this.sql.exec(`UPDATE auth_feedback SET attempts=attempts+1,due=? WHERE seq=?`,
              due, item.seq);
            if (!saved.rowsWritten) continue; // A more recent result is ready.
            await this.hub.wakeBy(due);
            continue;
          }
        }
        this.sql.exec("DELETE FROM auth_feedback WHERE seq=?", item.seq);
      }
    } finally {
      this.sending.delete(key);
    }
  }

  async sweep(config) {
    const pending = this.sql.exec("SELECT config_id,message_id,due FROM auth_feedback ORDER BY due").toArray();
    let next = null;
    for (const row of pending) {
      if (row.config_id !== config.id) {
        // Never deliver an old result to a newly bound private chat.
        if (!this.sending.has(row.config_id + "/" + row.message_id))
          this.sql.exec("DELETE FROM auth_feedback WHERE config_id=? AND message_id=?", row.config_id, row.message_id);
      } else if (row.due <= Date.now()) this.deliver(config, row.message_id);
      else next ??= row.due;
    }
    if (next != null) await this.hub.wakeBy(next);
  }
}
