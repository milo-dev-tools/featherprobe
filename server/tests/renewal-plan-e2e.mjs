// Run against a new, isolated local Hub with outbound traffic blocked.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startLocalWorker } from "./auth-fixture.mjs";

const beijing = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" });
const dateAt = (day, delta) => new Date(Date.parse(day) + delta * 86_400_000).toISOString().slice(0, 10);
function monthEnd(day) {
  const [year, month] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}

test("recurring server renewals on the local Worker", async t => {
  const password = randomUUID();
  const { base, close } = await startLocalWorker({ password });
  t.after(close);
  let cookie;
  async function api(path, method = "GET", body, expected = 200) {
    const headers = { origin: base, "content-type": "application/json" };
    if (cookie && path !== "public/wall") headers.cookie = cookie;
    const response = await fetch(base + "/api/" + path, {
      method, headers, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(8000),
    });
    assert.equal(response.status, expected, method + " " + path);
    if (path === "login") cookie = response.headers.get("set-cookie").split(";")[0];
    return response.json();
  }
  const create = body => api("servers", "POST", body, 201);
  const read = async id => (await api("servers")).servers.find(server => server.id === id);
  const update = async (id, body) => (await api("servers/" + id, "PATCH", body)).server;
  const monthly = {
    purchase_date: "2020-01-31", unit: "month", interval: 1,
    auto_renew: false, amount: "5.99", currency: "USD",
  };
  await api("servers", "GET", undefined, 401);
  await api("login", "POST", { password });

  await t.test("purchase day anchors the next Beijing deadline and remains private", async () => {
    const before = beijing.format(Date.now());
    const node = await create({ name: "Tokyo", renewal_plan: monthly });
    const after = beijing.format(Date.now());
    assert([monthEnd(before), monthEnd(after)].includes(node.renewal_date));
    assert.deepEqual(node.renewal_plan, monthly);
    const stored = await read(node.id);
    assert.deepEqual(stored.renewal_plan, monthly);
    assert.equal(stored.renewal_date, node.renewal_date);
    await api("settings/wall", "PUT", { enabled:true });
    const wall = await api("public/wall");
    assert(wall.servers.some(s => s.name === node.name));
    assert.doesNotMatch(JSON.stringify(wall), /renewal|purchase_date|auto_renew|amount|currency|2020-01-31|"5\.99"|USD/i);
  });

  await t.test("manual confirmations retain the original month and leap day, with replay protection", async () => {
    const node = await create({ name: "Frankfurt", renewal_plan: monthly, renewal_date: "2040-02-29" });
    assert.equal(node.renewal_date, "2040-02-29");
    const confirmation = { renewal_confirm: node.renewal_date };
    const advanced = await update(node.id, confirmation);
    assert.equal(advanced.renewal_date, "2040-03-31");
    assert.deepEqual(advanced.renewal_plan, monthly);
    await api("servers/" + node.id, "PATCH", confirmation, 409);
    assert.equal((await read(node.id)).renewal_date, "2040-03-31");

    const annual = { purchase_date: "2024-02-29", unit: "month", interval: 12 };
    const first = await update(node.id, { renewal_plan: annual, renewal_date: "2043-02-28" });
    assert.equal(first.renewal_plan.auto_renew, false);
    const next = await update(node.id, { renewal_confirm: first.renewal_date });
    assert.equal(next.renewal_date, "2044-02-29");
    assert.equal(next.renewal_plan.purchase_date, annual.purchase_date);
  });

  await t.test("invalid plans cannot leave a partial create or edit", async () => {
    const node = await create({ name: "London", renewal_plan: monthly, renewal_date: "2041-01-31" });
    const count = (await api("servers")).servers.length;
    const invalid = [
      { purchase_date: "2023-02-29" }, { purchase_date: null }, { unit: "week" },
      { interval: 0 }, { interval: -1 }, { interval: 1.5 }, { interval: "1" },
      { auto_renew: "false" }, { amount: "-0.01" }, { amount: "5e4" }, { currency: "US!" },
    ].map(change => ({ renewal_plan: { ...monthly, ...change } }));
    invalid.push({ renewal_plan: [] }, { renewal_plan: monthly, renewal_date: monthly.purchase_date },
      { renewal_plan: monthly, renewal_date: "2019-12-31" });
    for (const fields of invalid) {
      const body = { name: "Invalid", ...fields };
      await api("servers", "POST", body, 400);
      await api("servers/" + node.id, "PATCH", body, 400);
    }
    assert.equal((await api("servers")).servers.length, count);
    const stored = await read(node.id);
    assert.equal(stored.name, node.name);
    assert.deepEqual(stored.renewal_plan, monthly);
    assert.equal(stored.renewal_date, node.renewal_date);
  });

  await t.test("date-only nodes keep their due date and can adopt or remove a plan", async () => {
    const node = await create({ name: "Singapore", renewal_date: "2041-02-28" });
    assert.equal(node.renewal_plan, null);
    const renamed = await update(node.id, { name: "SG" });
    assert.equal(renamed.renewal_plan, null);
    assert.equal(renamed.renewal_date, node.renewal_date);
    const converted = await update(node.id, { renewal_plan: monthly, renewal_date: node.renewal_date });
    assert.deepEqual(converted.renewal_plan, monthly);
    const single = await update(node.id, { renewal_plan: null, renewal_date: node.renewal_date });
    assert.equal(single.renewal_plan, null);
    assert.equal(single.renewal_date, node.renewal_date);
    await update(node.id, { renewal_plan: monthly, renewal_date: node.renewal_date });
    await update(node.id, { renewal_date: null });
    const cleared = await read(node.id);
    assert.equal(cleared.renewal_date, null);
    assert.equal(cleared.renewal_plan, null);
  });

  await t.test("an alarm skips missed automatic cycles even with no notification channels", async () => {
    const today = beijing.format(Date.now());
    const plan = { purchase_date: dateAt(today, -96), unit: "day", interval: 10 };
    const due = dateAt(today, -86);
    const next = dateAt(today, 4);
    const manual = await create({ name: "Manual", renewal_plan: plan, renewal_date: due });
    const auto = await create({ name: "Automatic", renewal_plan: { ...plan, auto_renew: true }, renewal_date: due });
    const deadline = Date.now() + 10_000;
    let current = await read(auto.id);
    while (current.renewal_date === due && Date.now() < deadline) {
      await delay(200);
      current = await read(auto.id);
    }
    assert.equal(current.renewal_date, next);
    assert.equal(current.renewal_plan.purchase_date, plan.purchase_date);
    assert.equal(current.renewal_plan.auto_renew, true);
    assert.equal((await read(manual.id)).renewal_date, due);
    const confirmed = await update(manual.id, { renewal_confirm: due });
    assert.equal(confirmed.renewal_date, dateAt(due, plan.interval));
  });
});
