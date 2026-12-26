import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Renewals, renewalChange, renewalFields } from "../src/renewals.js";

const DAY = 86_400_000;
const MINUTE = 60_000;
const date = "2028-03-03";
const due = Date.parse(date + "T09:00:00+08:00");
const midnight = Date.parse("2028-03-04T00:00:00+08:00");
const monthly = {purchase_date:"2028-02-03", unit:"month", interval:1, auto_renew:false, amount:"5.99", currency:"USD"};

function fixture(t, initialDate = date, plan = null) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE servers (id TEXT PRIMARY KEY, name TEXT, renewal_date TEXT);
    INSERT INTO servers VALUES ('s1', 'Tokyo', NULL);`);
  let now = due - DAY * 10;
  t.mock.method(Date, "now", () => now);
  const wake = [], sent = [], audit = [], broadcasts = [];
  const config = {tg_enabled:true, tg_bot_token:"mock", tg_chat_id:"1", webhook_enabled:true, webhook_url:"https://example.invalid"};
  const hub = {
    sql:{exec(query,...params) {
      if (query.startsWith("CREATE")) return db.exec(query);
      const statement = db.prepare(query);
      if (query.startsWith("SELECT")) return {toArray:() => statement.all(...params)};
      return {rowsWritten:statement.run(...params).changes};
    }},
    ctx:{storage:{transactionSync:fn=>fn()}, waitUntil(){}},
    serverRow:id => db.prepare("SELECT * FROM servers WHERE id=?").get(id),
    onlineAgents:() => new Map(),
    publicServer:row => ({id:row.id, ...renewalFields(row)}),
    broadcastToBrowsers:message => broadcasts.push(message),
    wakeBy:async time => wake.push(time),
    sendAlert:async (event,channel) => {
      sent.push({...event,channel});
      return {[channel]:"ok"};
    },
    alertConfig:() => config,
    audit:{record:(_ctx,_category,_action,result) => audit.push(result)},
  };
  let jobs = new Renewals(hub);
  jobs.setDate("s1", initialDate, plan);
  return {hub, config, db, wake, sent, audit, broadcasts,
    get jobs() { return jobs; },
    get row() { return hub.serverRow("s1"); },
    change(body) {
      const change = renewalChange(body, this.row);
      assert.equal(change.error, undefined);
      assert(jobs.apply("s1", "Tokyo", change, null));
    },
    async at(time) {
      now = time;
      wake.length = 0;
      // Discard all in-memory state, as after hibernation.
      jobs = new Renewals(hub);
      await jobs.sweep();
    },
  };
}

test("09:00 Beijing deadlines cross leap day and survive cold starts without repeat delivery",async t => {
  const f = fixture(t);
  assert.deepEqual(f.wake,[due - 7*DAY]);
  for (const lead of [7,3,1,0]) {
    const deadline = due - lead*DAY;
    const previous = f.sent.length;
    await f.at(deadline-1);
    assert.equal(f.sent.length,previous);
    assert.deepEqual(f.wake,[deadline]);
    await f.at(deadline);
    assert.equal(f.sent.length,previous+2);
    assert.deepEqual(f.sent.slice(-2).map(m=>m.days_left),[lead,lead]);
    await f.at(deadline+1);
    assert.equal(f.sent.length,previous+2);
  }
  await f.at(due+DAY);
  assert.equal(f.sent.length,8);
  assert.deepEqual(f.wake,[]);
});

test("skip obsolete stages, wait through the morning and avoid waking on a removed node",async t => {
  const f = fixture(t);
  await f.at(due - 3*DAY - 1);
  assert.deepEqual(f.sent,[]);
  assert.deepEqual(f.wake,[due - 3*DAY]);
  await f.at(due - 2*DAY);
  assert.deepEqual(f.sent.map(m=>m.days_left),[2,2]);
  assert.deepEqual(f.wake,[due - DAY]);
  f.db.exec("DELETE FROM servers");
  await f.at(due);
  assert.deepEqual(f.wake,[]);
  assert.equal(f.sent.length,2);
});

test("only failed channels retry, two retries maximum per stage", async t => {
  const f = fixture(t);
  f.hub.sendAlert = async (_event,channel) => {
    f.sent.push(channel);
    return {[channel]:channel === "telegram" ? "ok" : "http_503"};
  };
  const first = due - 7*DAY;
  await f.at(first);
  assert.deepEqual(f.wake,[first+5*MINUTE]);
  await f.at(first+5*MINUTE);
  assert.deepEqual(f.wake,[first+35*MINUTE]);
  await f.at(first+35*MINUTE);
  assert.deepEqual(f.wake,[due - 3*DAY]);
  assert.deepEqual(f.sent,["telegram","webhook","webhook","webhook"]);
  assert.deepEqual(f.audit,["success","failed","failed","failed"]);
});

test("a delayed delivery cannot consume the replacement date even if the user resets to the same date", async t => {
  const f = fixture(t);
  f.config.webhook_enabled = false;
  let finish;
  f.hub.sendAlert = () => new Promise(resolve => {finish=resolve;});
  const previous = f.at(due);
  f.jobs.setDate("s1", null);
  f.jobs.setDate("s1", date);
  finish({telegram:"ok"});
  await previous;
  assert.equal(f.jobs.next("telegram"),due-7*DAY);
});

test("automatic rollover wakes at the next Beijing midnight even with notifications disabled", async t => {
  const f = fixture(t);
  f.config.tg_enabled = f.config.webhook_enabled = false;
  f.wake.length = 0;
  const plan = {...monthly, auto_renew:true};
  f.change({renewal_plan:plan});
  assert.deepEqual(f.wake, [midnight]);
  await f.at(midnight - 1);
  assert.equal(f.row.renewal_date, date);
  assert.deepEqual(f.wake, [midnight]);
  assert.deepEqual(f.broadcasts, []);
  await f.at(midnight);
  assert.equal(f.row.renewal_date, "2028-04-03");
  assert.deepEqual(f.wake, [Date.parse("2028-04-04T00:00:00+08:00")]);
  assert.deepEqual(f.broadcasts, [{type:"server_updated", server:{
    id:"s1", renewal_date:"2028-04-03", renewal_plan:plan, renewal_anchor:null,
  }}]);
  await f.at(midnight + 1);
  assert.equal(f.broadcasts.length, 1);
  assert.deepEqual(f.sent, []);
});

test("automatic invoices remain due through the full day and issue the morning notification once", async t => {
  const f = fixture(t, date, {...monthly, auto_renew:true});
  await f.at(due - 1);
  assert.deepEqual(f.sent, []);
  await f.at(due);
  assert.deepEqual(f.sent.map(e => e.days_left), [0, 0]);
  assert(f.sent.every(e => e.message.includes("核对扣款结果")));
  assert.deepEqual(f.wake, [midnight]);
  await f.at(midnight - 1);
  assert.equal(f.row.renewal_date, date);
  await f.at(midnight);
  assert.equal(f.sent.length, 2);
  assert.equal(f.jobs.next("telegram"), Date.parse("2028-03-27T09:00:00+08:00"));
});

test("a two-day plan skips the 7-day and 3-day stages in each new cycle", async t => {
  const plan = {...monthly, purchase_date:"2028-03-01", unit:"day", interval:2, auto_renew:true};
  const f = fixture(t, date, plan);
  assert.deepEqual(f.wake, [due - DAY]);
  await f.at(due - 3 * DAY);
  assert.deepEqual(f.sent, []);
  await f.at(due - DAY);
  await f.at(due);
  await f.at(midnight);
  assert.equal(f.row.renewal_date, "2028-03-05");
  assert.deepEqual(f.wake, [due + DAY]);
  assert.deepEqual(f.sent.map(e => e.days_left), [1, 1, 0, 0]);
});

test("changing to a short cycle on the same due date cancels out-of-cycle reminders", async t => {
  const f = fixture(t);
  f.change({renewal_date:date, renewal_plan:{...monthly, purchase_date:"2028-03-01", unit:"day", interval:2}});
  await f.at(due - 7 * DAY);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.wake, [due - DAY]);
});

test("returning from a short cycle restores upcoming reminders without changing the due date", async t => {
  const f = fixture(t, date, {...monthly, unit:"day", interval:2});
  assert.equal(f.jobs.next("telegram"),due-DAY);
  f.change({renewal_date:date, renewal_plan:monthly});
  assert.equal(f.jobs.next("telegram"),due-7*DAY);
  await f.at(due-7*DAY);
  assert.deepEqual(f.sent.map(e=>e.days_left),[7,7]);
});

test("amount-only edits preserve successful deliveries and the failed channel's retry budget", async t => {
  const f = fixture(t, date, monthly);
  f.hub.sendAlert = async (_event, channel) => {
    f.sent.push(channel);
    return {[channel]:channel === "telegram" ? "ok" : "http_503"};
  };
  await f.at(due);
  f.change({renewal_plan:{...monthly, amount:"6.25"}});
  assert.equal(renewalFields(f.row).renewal_plan.amount, "6.25");
  assert.equal(f.jobs.next("telegram"), undefined);
  assert.equal(f.jobs.next("webhook"), due + 5 * MINUTE);
  await f.at(due + 5 * MINUTE);
  assert.deepEqual(f.wake, [due + 35 * MINUTE]);
  await f.at(due + 35 * MINUTE);
  assert.deepEqual(f.wake, []);
  assert.deepEqual(f.sent, ["telegram", "webhook", "webhook", "webhook"]);
});

test("expired manual invoices wait for confirmation and advance one cycle only", async t => {
  const f = fixture(t, date, monthly);
  await f.at(midnight + 90 * DAY);
  assert.equal(f.row.renewal_date, date);
  assert.deepEqual(f.wake, []);
  assert.deepEqual(f.broadcasts, []);
  f.change({renewal_confirm:date});
  assert.equal(f.row.renewal_date, "2028-04-03");
  assert.equal(renewalChange({renewal_confirm:date}, f.row).status, 409);
});

test("legacy monthly shortcuts retain the January anchor through a short February", async t => {
  const f = fixture(t, "2029-01-31");
  f.change({renewal_extend:1, renewal_previous:"2029-01-31"});
  assert.equal(f.row.renewal_date, "2029-02-28");
  await f.at(due);
  f.change({renewal_extend:1, renewal_previous:"2029-02-28"});
  assert.equal(f.row.renewal_date, "2029-03-31");
  assert.equal(f.row.renewal_plan, null);
  assert.equal(f.row.renewal_anchor, "2029-01-31");
});
