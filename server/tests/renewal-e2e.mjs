// Run with node tests/renewal-e2e.mjs. Only a disposable local Worker and
// loopback Telegram/Webhook receiver are used, even if BASE_URL is set.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { startLocalWorker } from "./auth-fixture.mjs";

const password = randomUUID(), bot = "123456:" + randomUUID(), hook = "/" + randomUUID();
const chat = "424242", privateValues = [password, bot, hook];
const telegram = [], webhooks = [];
let worker, cookie = "";
const mock = createServer(async (req, res) => {
  let raw = "";
  for await (const part of req) raw += part;
  const channel = req.url === hook ? webhooks : req.url === "/bot" + bot + "/sendMessage" ? telegram : null;
  assert(channel && req.method === "POST", "unexpected notification request");
  channel.push(JSON.parse(raw));
  res.writeHead(200, { "content-type": "application/json" });
  res.end('{"ok":true}');
});

function checkPrivacy(data) {
  const text = JSON.stringify(data);
  for (const secret of privateValues) assert(!text.includes(secret), "credential disclosed");
}

async function api(path, method = "GET", body, status = 200) {
  const headers = { origin: worker.base, "content-type": "application/json" };
  if (cookie && path !== "public/wall") headers.cookie = cookie;
  const res = await fetch(worker.base + "/api/" + path, {
    method, headers, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(8000),
  });
  assert.equal(res.status, status, method + " " + path);
  const data = await res.json();
  if (path === "login") {
    cookie = res.headers.get("set-cookie").split(";")[0];
    privateValues.push(cookie.split("=")[1]);
  }
  checkPrivacy(data);
  if (status === 201) privateValues.push(data.token);
  return data;
}

const create = (name, renewal_date) => api("servers", "POST", { name, renewal_date }, 201);
const patch = async (id, renewal_date) => {
  const { server } = await api("servers/" + id, "PATCH", { renewal_date });
  assert.equal(server.renewal_date, renewal_date);
};
const read = async id => (await api("servers")).servers.find(server => server.id === id);
const day = 86_400_000;
const beijing = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" });
const yesterday = () => beijing.format(Date.now() - day);

async function waitForDelivery(ready) {
  const deadline = Date.now() + 10_000;
  while (!ready() && Date.now() < deadline) await delay(50);
  checkPrivacy([telegram, webhooks]);
  assert(ready(), "timed out waiting for renewal notification");
}

async function expectReminder(node, date) {
  const matchesMessage = m => m.text?.includes(node.name);
  const matchesEvent = e => e.server_id === node.id;
  await waitForDelivery(() => telegram.some(matchesMessage) && webhooks.some(matchesEvent));
  const message = telegram.find(matchesMessage), event = webhooks.find(matchesEvent);
  assert.equal(message.chat_id, chat);
  assert.equal(event.event, "renewal");
  assert.equal(event.server_name, node.name);
  assert.equal(event.renewal_date, date);
  // Use the dispatch date in case the suite crosses midnight in Beijing.
  assert.equal(event.days_left, (Date.parse(date) - Date.parse(beijing.format(event.ts))) / day);
  assert(event.message.includes(node.name) && event.message.includes(date));
  assert.equal(message.text, event.message);
}

try {
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  const origin = "http://127.0.0.1:" + mock.address().port;
  worker = await startLocalWorker({ password, vars: { ALERT_TG_API_BASE: origin }, allowedOrigins: [origin] });
  await api("servers", "GET", undefined, 401);
  await api("login", "POST", { password });
  const future = "2400-02-29";
  const node = await create("updated", future);
  assert.equal(node.renewal_date, future);
  for (const renewal_date of ["", "1999-12-31", "10000-01-01", "2100-02-29", "2030-04-31",
    "2030-00-10", "2030-2-01", "2030-01-01T00:00:00Z", " 2030-01-01", 20300101, false, [future]]) {
    const body = { name: "invalid", renewal_date };
    await api("servers", "POST", body, 400);
    await api("servers/" + node.id, "PATCH", body, 400);
  }
  assert.equal((await api("servers")).servers.length, 1);
  assert.equal((await read(node.id)).name, node.name, "invalid patch must be atomic");
  await api("servers/" + node.id, "PATCH", { group: "test" });
  assert.equal((await read(node.id)).renewal_date, future, "unrelated patch preserves date");
  await api("settings/wall", "PUT", { enabled:true });
  const wall = await api("public/wall");
  assert(wall.servers.some(s => s.name === node.name));
  assert.doesNotMatch(JSON.stringify(wall), /renewal|days_left|2400-02-29/i);
  console.log("PASS date validation, atomic updates and anonymous wall privacy");

  // Stage overdue dates with channels disabled. Subsequent real alarms must
  // see the latest state and skip postponed, cleared and deleted servers.
  await api("settings/alerts", "PUT", {
    tg_enabled: false, tg_bot_token: bot, tg_chat_id: chat,
    webhook_enabled: false, webhook_url: origin + hook,
  });
  const postponed = await create("postponed", null);
  const cleared = await create("cleared");
  const catchup = await create("catchup", yesterday());
  assert.equal(postponed.renewal_date, null);
  assert.equal(cleared.renewal_date, null);
  await patch(postponed.id, yesterday());
  await patch(postponed.id, "9999-12-31");
  await patch(cleared.id, yesterday());
  await patch(cleared.id, null);
  const removed = await create("removed", "2000-02-29");
  await patch(removed.id, yesterday());
  await api("servers/" + removed.id, "DELETE");
  assert.equal(await read(removed.id), undefined);
  assert.equal((await read(postponed.id)).renewal_date, "9999-12-31");
  assert.equal((await read(cleared.id)).renewal_date, null);

  assert.equal(telegram.length + webhooks.length, 0, "disabled channels stay silent");
  await api("settings/alerts", "PUT", { tg_enabled: true });
  await waitForDelivery(() => telegram.some(m => m.text.includes(catchup.name)));
  assert.equal(webhooks.length, 0, "disabled Webhook stays silent");
  await api("settings/alerts", "PUT", { webhook_enabled: true });
  await expectReminder(catchup, catchup.renewal_date);
  assert.equal(telegram.length, 1, "enabling Webhook must not replay Telegram");
  assert.equal(webhooks.length, 1, "only currently due servers get a catch-up");
  const config = await api("settings/alerts");
  assert(config.tg_enabled && config.tg_bot_token_set && config.webhook_enabled && config.webhook_url_set);
  console.log("PASS per-channel catch-up, postponement, clearing and deletion");

  const due = yesterday();
  await patch(node.id, due);
  await expectReminder(node, due);
  await patch(node.id, due);
  await api("settings/alerts", "PUT", { threshold: 89 });
  assert.equal((await api("settings/alerts")).threshold, 89);
  // Creating another due server forces a new alarm pass after the no-op edit.
  const next = await create("created", yesterday());
  await expectReminder(next, next.renewal_date);
  const audit = await api("audit?category=operation&action=server.renewal&status=success&server_id=" + node.id);
  const changes = audit.events.filter(e => e.detail.from === future && e.detail.to === due);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].actor, "admin");
  assert(!audit.events.some(e => e.detail.from === due && e.detail.to === due));
  await delay(300);
  checkPrivacy([telegram, webhooks]);
  assert.equal(telegram.length, 3, "no duplicate or cancelled Telegram reminders");
  assert.equal(webhooks.length, 3, "no duplicate or cancelled Webhook reminders");
  console.log("PASS real alarms, dual delivery, deduplication and audit");
} finally {
  mock.close();
  await worker?.close();
}
