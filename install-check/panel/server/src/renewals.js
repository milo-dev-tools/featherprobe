import { alertChannels } from "./alert-channels.js";
import {
  AMOUNT_PATTERN, CURRENCIES, advanceDue, beijingDate, dueOnOrAfter, shiftMonths, validRenewalDate,
} from "../public/renewal-calendar.js";

const DAY = 86_400_000;
const BEIJING_OFFSET = 8 * 3_600_000;
const LEAD_DAYS = [7, 3, 1, 0];
const RETRY_DELAYS = [5 * 60_000, 30 * 60_000];

const planKeys = ["purchase_date","interval","unit","auto_renew","amount","currency"];

function parsePlan(input) {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some(k => !planKeys.includes(k))) return null;
  const {purchase_date, interval, unit, auto_renew=false, amount=null, currency="CNY"} = input;
  if (!validRenewalDate(purchase_date) || !["day","month"].includes(unit) ||
      !Number.isInteger(interval) || interval < 1 || interval > (unit === "month" ? 120 : 3650) ||
      typeof auto_renew !== "boolean" || !CURRENCIES.includes(currency) ||
      (amount !== null && (typeof amount !== "string" || !AMOUNT_PATTERN.test(amount)))) return null;
  return {purchase_date, interval, unit, auto_renew, amount, currency};
}

export function renewalFields(row) {
  return {
    renewal_date: row.renewal_date ?? null,
    renewal_plan: row.renewal_plan ? JSON.parse(row.renewal_plan) : null,
    renewal_anchor: row.renewal_anchor ?? null,
  };
}

// Resolve and validate the whole request before changing any other server fields.
export function renewalChange(body, row) {
  const {renewal_date:date, renewal_plan:input, renewal_confirm:confirm, renewal_extend:months} = body;
  const invalidDate = {error:"invalid_renewal_date"};
  const invalidPlan = {error:"invalid_renewal_plan"};
  const conflict = {error:"renewal_changed", status:409};
  if (date === undefined && input === undefined && confirm === undefined && months === undefined) return null;
  if (date !== undefined && date !== null && !validRenewalDate(date)) return invalidDate;
  if (body.renewal_previous !== undefined && body.renewal_previous !== row?.renewal_date) return conflict;
  const current = row?.renewal_date;
  const existing = row?.renewal_plan ? JSON.parse(row.renewal_plan) : null;
  if (confirm !== undefined) {
    if (!row || !validRenewalDate(confirm) || Object.keys(body).length !== 1) return invalidPlan;
    if (confirm !== current || !existing || existing.auto_renew) return conflict;
    const next = advanceDue(existing, current);
    return next ? {date:next, plan:existing, action:"server.renewal_confirm"} : invalidDate;
  }
  if (months !== undefined) {
    if (!row || ![1,3,12].includes(months) || date !== undefined || input !== undefined ||
        !validRenewalDate(body.renewal_previous)) return invalidPlan;
    if (!current || existing) return conflict;
    // Keep the original day for consecutive legacy shortcuts, without inventing a purchase date.
    const anchor = row.renewal_anchor || current;
    const next = shiftMonths(current, months, anchor);
    return next ? {date:next, plan:null, anchor} : invalidDate;
  }
  if (date === null && input == null) return {date:null,plan:null};
  if (input === null) return {date:date ?? null,plan:null};
  const plan = input === undefined ? existing : parsePlan(input);
  if (input !== undefined && !plan) return invalidPlan;
  if (!plan) return {date,plan:null,anchor:date === current ? row?.renewal_anchor : null};
  const sameCycle = existing && ["purchase_date","interval","unit"].every(k => plan[k] === existing[k]);
  const next = date === undefined ? (sameCycle ? current : dueOnOrAfter(plan)) : date;
  if (!next || next <= plan.purchase_date) return invalidDate;
  return {date:next, plan};
}

// Date-only inputs are calendar dates in UTC+8. 09:00 there is 01:00 UTC.
function reminderTime(date, lead) {
  return Date.parse(date + "T01:00:00Z") - lead * DAY;
}

function firstLead(plan) {
  return plan?.unit === "day" ? LEAD_DAYS.find(n => n < plan.interval) : LEAD_DAYS[0];
}

function notification(row, days, now) {
  const timing = days < 0 ? `已过期 ${-days} 天` : days === 0 ? "今天到期" : `还有 ${days} 天到期`;
  const plan = row.renewal_plan && JSON.parse(row.renewal_plan);
  const note = plan?.auto_renew ? "已设为自动续费，请到服务商处核对扣款结果。"
    : plan ? "续费后请在服务器设置中点击「已续费」。" : "续费后请在服务器设置中更新到期日。";
  return {
    event: "renewal", server_id: row.server_id, server_name: row.name,
    renewal_date: row.renewal_date, days_left: days, ts: now,
    message: `📅 FeatherProbe 续费提醒\n${row.name} · ${timing}\n到期日 ${row.renewal_date}（北京时间）\n${note}`,
  };
}

export class Renewals {
  constructor(hub) {
    this.hub = hub;
    this.sql = hub.sql;
    for (const column of ["renewal_plan", "renewal_anchor"]) {
      try { this.sql.exec(`ALTER TABLE servers ADD COLUMN ${column} TEXT`); }
      catch (e) { if (!/duplicate column name/i.test(e.message)) throw e; }
    }
    // One cursor per channel. Changing the date discards both cursors.
    // A new row id prevents a late response touching a replacement schedule.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS renewal_reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      server_id TEXT NOT NULL, channel TEXT NOT NULL,
      lead INTEGER NOT NULL, next_at INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0,
      UNIQUE(server_id, channel)
    );
    CREATE INDEX IF NOT EXISTS renewal_next ON renewal_reminders(channel, next_at);`);
  }

  remove(id) {
    this.sql.exec("DELETE FROM renewal_reminders WHERE server_id=?", id);
  }

  setDate(id, date, plan = null, anchor = null, schedule = true) {
    const row = this.sql.exec("SELECT renewal_date,renewal_plan,renewal_anchor FROM servers WHERE id=?", id).toArray()[0];
    const encoded = plan && JSON.stringify(plan);
    if (!row || (row.renewal_date === date && row.renewal_plan === encoded && row.renewal_anchor === anchor)) return false;
    this.hub.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE servers SET renewal_date=?,renewal_plan=?,renewal_anchor=? WHERE id=?",
        date, encoded, anchor, id);
      if (!date) return this.remove(id);
      const lead = firstLead(plan);
      // Metadata-only edits must not replay messages already delivered for this invoice.
      if (row.renewal_date !== date) {
        this.remove(id);
        for (const channel of ["telegram", "webhook"]) {
          this.sql.exec(`INSERT INTO renewal_reminders (server_id,channel,lead,next_at)
            VALUES (?,?,?,?)`, id, channel, lead, reminderTime(date, lead));
        }
      } else {
        this.sql.exec("DELETE FROM renewal_reminders WHERE server_id=? AND channel='roll'",id);
        const before = firstLead(row.renewal_plan && JSON.parse(row.renewal_plan));
        if (lead < before) {
          this.sql.exec(`UPDATE renewal_reminders SET lead=?,next_at=?,failures=0
            WHERE server_id=? AND lead>?`,lead,reminderTime(date,lead),id,lead);
        } else if (lead > before && reminderTime(date,lead) > Date.now()) {
          // Restore future milestones when changing a short plan to a longer one.
          this.sql.exec(`UPDATE renewal_reminders SET lead=?,next_at=?
            WHERE server_id=? AND lead=? AND failures=0`,lead,reminderTime(date,lead),id,before);
        }
      }
      // This cursor runs independently of notification channels, after the full due day.
      if (plan?.auto_renew) {
        this.sql.exec(`INSERT INTO renewal_reminders (server_id,channel,lead,next_at)
          VALUES (?,'roll',0,?)`,id,Date.parse(date) + DAY - BEIJING_OFFSET);
      }
    });
    if (date && schedule) this.hub.ctx.waitUntil(this.schedule());
    return true;
  }

  apply(id, name, change, ctx) {
    if (!change) return false;
    const {date, plan, anchor, action="server.renewal"} = change;
    const previous = this.sql.exec("SELECT renewal_date FROM servers WHERE id=?", id).toArray()[0];
    if (!this.setDate(id, date, plan, anchor, action !== "server.renewal_roll")) return false;
    const detail = previous.renewal_date === date ? {renewal_date:date} : {from:previous.renewal_date, to:date};
    if (plan) {
      detail.cycle = plan.interval + (plan.unit === "month" ? " 个月" : " 天");
      detail.auto_renew = plan.auto_renew;
    }
    this.hub.audit.record(ctx,"operation",action,"success",{server_id:id,server_name:name,detail});
    return true;
  }

  roll(now) {
    const rows = this.sql.exec(`SELECT s.id,s.name,s.renewal_date,s.renewal_plan
      FROM renewal_reminders r JOIN servers s ON s.id=r.server_id
      WHERE r.channel='roll' AND r.next_at<=? ORDER BY r.next_at LIMIT 32`,now).toArray();
    if (!rows.length) return;
    const today = beijingDate(now);
    const online = this.hub.onlineAgents();
    for (const row of rows) {
      const plan = JSON.parse(row.renewal_plan);
      const date = advanceDue(plan, row.renewal_date, today);
      if (!date) {
        this.sql.exec("DELETE FROM renewal_reminders WHERE server_id=? AND channel='roll'",row.id);
        continue;
      }
      this.apply(row.id,row.name,{date,plan,action:"server.renewal_roll"},null);
      this.hub.broadcastToBrowsers({type:"server_updated", server:this.hub.publicServer(this.hub.serverRow(row.id),online)});
    }
  }

  next(channel) {
    return this.sql.exec(`SELECT r.next_at FROM renewal_reminders r JOIN servers s ON s.id=r.server_id
      WHERE r.channel=? AND s.renewal_date IS NOT NULL ORDER BY r.next_at LIMIT 1`,
      channel).toArray()[0]?.next_at;
  }

  async schedule() {
    const available = alertChannels(this.hub);
    let next = this.next("roll") ?? Infinity;
    for (const [channel, enabled] of Object.entries(available)) {
      if (enabled) next = Math.min(next, this.next(channel) ?? Infinity);
    }
    const now = Date.now();
    if (Number.isFinite(next)) await this.hub.wakeBy(next > now ? next : now + 1500);
  }

  async sweep() {
    // Work on one server per enabled channel at a time. More due rows will
    // re-arm the shared alarm without flooding a single Telegram chat.
    const available = alertChannels(this.hub);
    const now = Date.now();
    this.roll(now);
    const tasks = [];
    for (const [channel, enabled] of Object.entries(available)) {
      if (enabled) tasks.push(this.deliver(channel, now));
    }
    await Promise.all(tasks);
    await this.schedule();
  }

  async deliver(channel, now) {
    const row = this.sql.exec(`SELECT r.*, s.name, s.renewal_date, s.renewal_plan
      FROM renewal_reminders r JOIN servers s ON s.id=r.server_id
      WHERE r.channel=? AND s.renewal_date IS NOT NULL AND r.next_at<=?
      ORDER BY r.next_at, r.id LIMIT 1`, channel, now).toArray()[0];
    if (!row) return;
    const days = Date.parse(row.renewal_date) / DAY - Math.floor((now + BEIJING_OFFSET) / DAY);
    if (days < 0 && row.renewal_plan && JSON.parse(row.renewal_plan).auto_renew) return;
    // Catch up only the most recent milestone. A reminder for today waits
    // until 09:00 even when the alarm for a previous milestone arrived late.
    const lead = LEAD_DAYS.findLast(value => value >= days) ?? LEAD_DAYS[0];
    const due = reminderTime(row.renewal_date, lead);
    if (due > now) {
      this.sql.exec("UPDATE renewal_reminders SET lead=?,next_at=?,failures=0 WHERE id=?", lead, due, row.id);
      return;
    }
    const failures = lead === row.lead ? row.failures : 0;
    const claimed = this.sql.exec(`UPDATE renewal_reminders SET next_at=?
      WHERE id=? AND next_at=?`, now + 60_000, row.id, row.next_at);
    if (!claimed.rowsWritten) return;

    const result = await this.hub.sendAlert(notification(row, days, now), channel);
    const success = result[channel] === "ok";
    this.hub.audit.record(null, "operation", "server.renewal_notify", success ? "success" : "failed", {
      server_id: row.server_id, server_name: row.name, detail: {channel, renewal_date: row.renewal_date},
    });
    if (!success && failures < RETRY_DELAYS.length) {
      this.sql.exec("UPDATE renewal_reminders SET lead=?,next_at=?,failures=? WHERE id=?",
        lead, now + RETRY_DELAYS[failures], failures + 1, row.id);
      return;
    }
    const nextLead = LEAD_DAYS[LEAD_DAYS.indexOf(lead) + 1];
    if (nextLead === undefined) {
      this.sql.exec("DELETE FROM renewal_reminders WHERE id=?", row.id);
    } else {
      this.sql.exec("UPDATE renewal_reminders SET lead=?,next_at=?,failures=0 WHERE id=?",
        nextLead, reminderTime(row.renewal_date, nextLead), row.id);
    }
  }
}
