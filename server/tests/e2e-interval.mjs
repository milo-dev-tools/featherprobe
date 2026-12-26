// Disposable local Hub and mock WebSockets. No production variables or network.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { mock } from "node:test";
import WebSocket from "ws";
import { Hub } from "../src/index.js";
import { startLocalWorker } from "./auth-fixture.mjs";

// The SQL clock is independent of the Agent's timestamp. Check exact write
// boundaries and simulate a cold start without waiting for a real DO eviction.
function testStorage() {
  const db = new DatabaseSync(":memory:");
  let purges = 0, updates = 0;
  const sql = { exec(query, ...args) {
    if (/^\s*CREATE/.test(query)) return db.exec(query);
    if (query.startsWith("UPDATE servers SET last_seen")) updates++;
    if (query.startsWith("DELETE FROM metrics")) purges++;
    const stmt = db.prepare(query);
    if (/^\s*SELECT/.test(query)) return { toArray: () => stmt.all(...args) };
    return { rowsWritten: stmt.run(...args).changes };
  }};
  const storage = { sql, transactionSync(fn) {
    db.exec("BEGIN");
    try { const result = fn(); db.exec("COMMIT"); return result; }
    catch (e) { db.exec("ROLLBACK"); throw e; }
  }};
  const boot = () => new Hub({ storage, getWebSockets: () => [] }, { SESSION_SECRET: randomUUID() });
  const start = Date.now();
  let elapsed = 0;
  const clock = mock.method(Date, "now", () => start + elapsed);
  try {
    db.exec(`CREATE TABLE servers(id TEXT PRIMARY KEY, name TEXT, created_at INTEGER, last_seen INTEGER);
      INSERT INTO servers VALUES ('live','live',1,NULL), ('offline','offline',2,NULL);`);
    let hub = boot();
    assert.equal(hub.serverRow("live").report_interval, null);
    const expired = start - 7 * 86_400_000 - 1;
    const offline = db.prepare("INSERT INTO metrics (server_id, ts) VALUES ('offline', ?)");
    offline.run(expired);
    offline.run(start);
    const points = () => hub.metrics.history(hub.serverRow("live"), 24, Date.now()).points;
    for (elapsed = 0; elapsed < 30_000; elapsed += 2000) {
      if (elapsed === 12_000) hub = boot();
      hub.onAgentMetrics("live", { ts: start + elapsed * 1000 });
      assert.equal(hub.listServers()[0].last_seen, start + elapsed);
    }
    assert.equal(updates, 1);
    assert.deepEqual(points().map(p => p.ts), [start]);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM metrics WHERE server_id='offline'").get().n, 1);
    assert.equal(hub.serverRow("live").last_seen, start);
    hub.onAgentMetrics("live", { ts: 1 });
    assert.deepEqual(points().map(p => p.ts), [start, start + 30_000]);
    assert.equal(hub.serverRow("live").last_seen, start + 30_000);
    assert.equal(purges, 1);
    elapsed = 32_000;
    hub.onAgentMetrics("live", { ts: 2 });
    hub.scheduleOfflineCheck = () => {};
    hub.agentOffline("live");
    assert.equal(hub.serverRow("live").last_seen, start + elapsed);
    assert.equal(updates, 3);
    elapsed = 3_600_000;
    hub = boot();
    assert.equal(hub.listServers()[0].latest.ts, start + 30_000);
    hub.onAgentMetrics("live", {});
    assert.deepEqual(points().map(p => p.ts), [start, start + 30_000, start + elapsed]);
    assert.equal(purges, 2);
    console.log("ok - migration, last_seen, 30s sampling and hourly retention across cold starts");
  } finally {
    clock.mock.restore();
    db.close();
  }
}

testStorage();
const password = randomUUID();
const { base, close } = await startLocalWorker({ password });
const sockets = [];
let cookie = "";
async function api(path, method = "GET", body, status = 200) {
  const r = await fetch(base + "/api/" + path, {
    method, headers: { cookie, origin: base, "content-type": "application/json" },
    body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(8000),
  });
  assert.equal(r.status, status, method + " " + path);
  if (path === "login") cookie = r.headers.get("set-cookie").split(";")[0];
  return r.json();
}
const reporting = "settings/reporting";
const setDefault = seconds => api(reporting, "PUT", { seconds });
const create = (name, report_interval) => api("servers", "POST", { name, report_interval }, 201);
const patch = (id, report_interval) => api("servers/" + id, "PATCH", { report_interval }).then(r => r.server);
const read = async id => (await api("servers")).servers.find(s => s.id === id);

async function connect(server, hidden = false) {
  const kind = server ? "agent" : "browser";
  const headers = server ? { "x-server-id": server.id, authorization: "Bearer " + server.token } : { cookie, origin: base };
  const ws = new WebSocket(base.replace("http:", "ws:") + "/ws/" + kind + (hidden ? "?hidden=1" : ""), { headers });
  sockets.push(ws);
  const messages = [];
  ws.on("message", data => messages.push(JSON.parse(data)));
  await once(ws, "open", { signal: AbortSignal.timeout(8000) });
  function send(data) { ws.send(JSON.stringify(data)); }
  async function take(type, match = () => true) {
    const signal = AbortSignal.timeout(5000);
    for (;;) {
      const i = messages.findIndex(m => m.type === type && match(m));
      if (i !== -1) return messages.splice(i, 1)[0];
      await once(ws, "message", { signal });
    }
  }
  // An explicit timestamp bypasses the runtime's exact-text auto-response.
  async function flush() {
    send({ type: "ping", ts: 123 });
    await take("pong", m => m.ts === 123);
    assert(!messages.some(m => m.type === "set_report_interval"), "unexpected interval command");
  }
  async function command(seconds) {
    assert.deepEqual(await take("set_report_interval"), { type: "set_report_interval", seconds });
  }
  async function demand(mode, threshold = 85) {
    assert.deepEqual(await take("metric_demand"), { type:"metric_demand", mode, threshold });
  }
  return { ws, send, take, flush, command, demand, messages };
}
const hello = { type: "hello", report_interval_secs: 17, capabilities: ["plugins_v1", "report_interval_v1"], plugins: [] };
function status(s, override, target, actual, pending = false) {
  assert.equal(s.report_interval, override);
  assert.equal(s.report_effective, target);
  assert.equal(s.report_actual, actual);
  assert.equal(s.report_supported, actual !== null);
  assert.equal(s.report_pending, pending);
}

try {
  await api(reporting, "GET", undefined, 401);
  await api(reporting, "PUT", { seconds: 2 }, 401);
  await api("login", "POST", { password });
  assert.deepEqual(await api(reporting), { seconds: null });
  for (const seconds of [undefined, "2", 3, false, -5, 2.1]) await api(reporting, "PUT", { seconds }, 400);
  await api("servers", "POST", { name: "invalid", report_interval: 1 }, 400);
  const first = await create("custom");
  const { id } = first;
  status(first, null, 5, null);
  assert.match(first.install_command, / --interval 5\b/);
  assert.match(first.manual_command, / FEATHERPROBE_INTERVAL=5 /);
  await api("servers/" + id, "PATCH", { name: "invalid", report_interval: "5" }, 400);
  assert.equal((await read(id)).name, "custom");
  const browser = await connect();
  assert.deepEqual((await browser.take("snapshot")).reporting, { seconds: null });
  const agent = await connect(first);
  agent.send(hello);
  await agent.flush();
  status(await read(id), null, 17, 17);
  console.log("ok - auth, validation, install defaults and preserving local intervals");

  await setDefault(2);
  await agent.command(2);
  await browser.take("reporting_updated", m => m.seconds === 2);
  status((await browser.take("server_updated", m => m.server.report_pending)).server, null, 2, 17, true);
  agent.send({ type: "report_interval", seconds: 5 });
  agent.send({ type: "report_interval", seconds: "2" });
  agent.send({ type: "plugins_updated", capabilities: ["plugins_v1"], plugins: [] });
  await agent.flush();
  status(await read(id), null, 2, 17, true);
  agent.send({ type: "report_interval", seconds: 2 });
  status((await browser.take("server_updated", m => m.server.report_actual === 2)).server, null, 2, 2);
  assert.deepEqual((await read(id)).hello.capabilities, hello.capabilities);
  const inherited = await create("legacy");
  assert.match(inherited.install_command, / --interval 2\b/);
  const legacy = await connect(inherited);
  legacy.send({ type: "hello" });
  legacy.send({ type: "metrics", cpu_pct: 19 });
  await legacy.flush();
  const old = await read(inherited.id);
  status(old, null, 2, null);
  assert.equal(old.latest.cpu_pct, 19);
  const pinned = await create("pinned", 5);
  status(pinned, 5, 5, null);
  assert.match(pinned.install_command, / --interval 5\b/);
  console.log("ok - live push, ACK, plugin inventory, legacy monitoring and creation overrides");

  status(await patch(id, 5), 5, 5, 2, true);
  await agent.command(5);
  await setDefault(null);
  await agent.flush();
  status(await patch(id, null), null, 17, 2, true);
  await agent.command(null);
  agent.send({ type: "report_interval", seconds: 5 }); // superseded
  await agent.flush();
  status(await read(id), null, 17, 2, true);
  agent.send({ type: "report_interval", seconds: 17 });
  await agent.flush();
  status(await read(id), null, 17, 17);
  await setDefault(5);
  await agent.command(5);
  await legacy.flush();
  const next = await connect(first);
  status(await read(id), null, 5, null);
  next.send(hello);
  await next.command(5);
  status(await read(id), null, 5, 17, true);
  next.ws.close();
  await browser.take("server_offline", m => m.server_id === id);
  status(await patch(id, 2), 2, 2, null);
  const reconnected = await connect(first);
  reconnected.send(hello);
  await reconnected.command(2);
  reconnected.send({ type: "report_interval", seconds: 2 });
  await reconnected.flush();
  status(await read(id), 2, 2, 2);
  assert.deepEqual((await api("servers")).reporting, { seconds: 5 });
  const {events} = await api("audit?category=operation&limit=100");
  const saved = events.find(e => e.action === "reporting.default" && e.detail.to === 2);
  assert.ok(saved?.ref && saved.actor === "admin");
  const applied = events.filter(e => e.action === "reporting.applied" && e.server_id === id);
  assert.ok(applied.some(e => e.ref === saved.ref && e.detail.seconds === 2 && e.actor === "system"));
  assert.ok(!applied.some(e => e.detail.seconds === 5), "stale acknowledgement is never counted as applied");
  console.log("ok - local reset, stale ACK, socket replacement and offline configuration");

  const adaptive = { ...hello, report_interval_secs:5, capabilities:[...hello.capabilities,"adaptive_metrics_v1"] };
  const a = await connect(pinned);
  const second = await create("other");
  const b = await connect(second);
  a.send(adaptive);
  b.send(adaptive);
  await Promise.all([a.demand("overview"), b.demand("overview")]);
  const view = (tab, visible, detail = null) => tab.send({type:"metric_view", visible, detail});
  view(browser, true, pinned.id);
  await a.demand("detail");
  view(browser, true, pinned.id); // idempotent
  view(browser, true, {}); // invalid input must not clear selection
  const tab = await connect();
  await tab.take("snapshot");
  view(tab, true, second.id);
  await b.demand("detail");
  view(browser, false, pinned.id);
  await a.demand("overview");
  tab.ws.close();
  await Promise.all([a.demand("idle"), b.demand("idle")]);
  const background = await connect(null, true);
  await background.take("snapshot");
  await api("settings/alerts", "PUT", {threshold:62.5});
  await Promise.all([a.demand("idle",62.5), b.demand("idle",62.5)]);
  a.send({type:"plugins_updated", capabilities:["plugins_v1"], plugins:[]});
  await a.flush();
  assert.equal((await read(pinned.id)).report_adaptive, true);
  view(browser, true, pinned.id);
  await Promise.all([a.demand("detail",62.5), b.demand("overview",62.5)]);
  const replacement = await connect(pinned);
  replacement.send(adaptive);
  await replacement.demand("detail",62.5);
  replacement.ws.close();
  await browser.take("server_offline", m => m.server_id === pinned.id);
  await legacy.flush();
  for (const peer of [legacy, reconnected, a, b])
    assert.ok(!peer.messages.some(m => m.type === "metric_demand"), "unexpected demand frame");
  assert.equal((await read(pinned.id)).report_interval,5);
  console.log("ok - idle, per-node focus, multiple tabs, hidden reconnects, live threshold and legacy peers");
} finally {
  for (const ws of sockets) ws.terminate();
  await close();
}
