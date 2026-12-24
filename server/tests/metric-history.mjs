// Simulate the Hub clock, eviction, an old database and interrupted rotation.
// This suite counts local SQL operations. It does not contact Cloudflare.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { Hub } from "../src/index.js";

const start = Date.UTC(2026, 0, 1);
const day = 86_400_000;
function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let now = start;
  t.mock.method(Date, "now", () => now);
  const log = [];
  const sql = {
    exec(q, ...args) {
      if (/^\s*CREATE/.test(q)) return db.exec(q);
      log.push(q);
      const stmt = db.prepare(q);
      if (/^\s*SELECT/.test(q)) return { toArray: () => stmt.all(...args) };
      return { rowsWritten: stmt.run(...args).changes };
    },
  };
  const storage = {
    sql,
    transactionSync(fn) {
      db.exec("BEGIN");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
  const ctx = { storage, getWebSockets: () => [], waitUntil: () => {} };
  const boot = () => new Hub(ctx, { SESSION_SECRET: randomUUID() });
  let hub = boot();
  db.exec("INSERT INTO servers(id,name,created_at,token_hash) VALUES ('a','A',1,'x'), ('b','B',2,'y')");
  function send(id, elapsed, data = {}) {
    now = start + elapsed;
    hub.onAgentMetrics(id, {
      ts: 1,
      cpu_pct: 40,
      mem_used: 3,
      mem_total: 10,
      disk_used: 4,
      disk_total: 16,
      net_rx_bps: 100,
      net_tx_bps: 20,
      load1: 0.9,
      latency_ms: 17.1,
      ...data,
    });
  }
  return {
    db,
    log,
    send,
    get hub() {
      return hub;
    },
    reboot() {
      hub = boot();
    },
    points(id = "a", hours = 24) {
      return hub.metrics.history(hub.serverRow(id), hours, now).points;
    },
    overview(elapsed) {
      now = start + elapsed;
      return hub.metrics.overview(now).points;
    },
  };
}

test("30s samples are durable before the block closes, including migration and eviction", (t) => {
  const f = fixture(t);
  f.db.prepare("INSERT INTO metrics(server_id, ts, cpu_pct) VALUES ('a',?,1)").run(start - 10_000);
  f.send("a", 0);
  assert.equal(f.points().length, 1);
  for (let i = 0; i < 42; i++) {
    const at = 20_000 + i * 30_000;
    f.send("a", at, { cpu_pct: i });
    f.send("a", at + 2_000, { cpu_pct: 70 });
    assert.equal(f.hub.listServers()[0].latest.cpu_pct, 70);
    f.reboot();
    assert.equal(f.hub.listServers()[0].latest.cpu_pct, i);
    assert.equal(f.points().length, i + 2);
  }
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM metrics").get().n, 3);
  assert.deepEqual(
    f.points().map((p) => p.cpu_pct),
    [1, ...Array.from({ length: 42 }, (_, i) => i)],
  );
  assert.deepEqual(f.points()[1], {
    ts: start + 20_000,
    cpu_pct: 0,
    mem_used: 3,
    mem_total: 10,
    disk_used: 4,
    disk_total: 16,
    net_rx_bps: 100,
    net_tx_bps: 20,
    load1: 0.9,
    latency_ms: 17.1,
  });
});

test("24h history and rolling overview respect partial minutes, server weights and gaps", (t) => {
  const f = fixture(t);
  f.send("a", 0, { cpu_pct: 10, net_rx_bps: -20 });
  f.send("b", 0, { cpu_pct: 60, mem_total: 0 });
  f.send("a", 30_000, { cpu_pct: 30 });
  f.send("a", 330_000, { cpu_pct: 50 });
  f.send("a", 540_000, { cpu_pct: 55 });
  f.send("a", 600_000, { cpu_pct: 65 });
  f.reboot();
  const first = f.overview(600_001)[0];
  assert.deepEqual(first, { ts: start, reporting: 2, cpu: 40, mem: 30, rx: 150, tx: 40, bytes: 7800 });
  f.reboot();
  f.send("a", day, { cpu_pct: 70 });
  const points = f.overview(day + 5000);
  assert.deepEqual(
    points.map((p) => p.ts - start),
    [0, 300000, 540000, 600000, day],
  );
  assert.equal(points[0].cpu, 30);
  f.send("a", day + 30_000, { cpu_pct: 80 });
  const incremental = f.overview(day + 320_000);
  assert.deepEqual(
    incremental.map((p) => p.ts - start),
    [300000, 540000, 600000, day],
  );
  assert.deepEqual(
    incremental.map((p) => p.cpu),
    [50, 55, 65, 75],
  );
  assert.deepEqual(
    f.points().map((p) => p.cpu_pct),
    [50, 55, 65, 70, 80],
  );
  f.reboot();
  assert.deepEqual(f.overview(day + 320_000), incremental);
});

test("steady 2s reporting saves 120 samples per hour with no per-frame SQL for healthy nodes", (t) => {
  const f = fixture(t);
  f.send("a", 0);
  f.log.length = 0;
  for (let n = 1; n <= 1800; n++) f.send("a", n * 2000);
  assert.equal(f.log.filter((q) => q.startsWith("UPDATE servers SET last_seen")).length, 120);
  assert.equal(f.log.filter((q) => q.startsWith("INSERT INTO metrics")).length, 6);
  assert.equal(f.log.filter((q) => q.includes("alert_events")).length, 0);
  assert.equal(f.points().length, 121);
  f.send("b", 3_600_000);
  f.send("a", day * 8);
  f.reboot();
  assert.equal(f.points("b", 168).length, 0);
  assert.equal(f.hub.serverRow("b").metric_tail, null);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM metrics").get().n, 0);
  assert.equal(f.points("a", 168).length, 1);
});

test("failed rotation rolls back and the retried sample neither duplicates nor loses a point", (t) => {
  const f = fixture(t);
  f.send("a", 0);
  f.send("a", 30_000);
  f.db.exec("CREATE TRIGGER fail BEFORE UPDATE OF metric_tail ON servers BEGIN SELECT RAISE(ABORT,'retry'); END");
  assert.throws(() => f.send("a", 600_000), /retry/);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM metrics").get().n, 0);
  f.db.exec("DROP TRIGGER fail");
  f.send("a", 600_000);
  f.reboot();
  assert.deepEqual(
    f.points().map((p) => p.ts - start),
    [0, 30_000, 600_000],
  );
});

test("alert changes, peaks and immediate recovery survive warm caches and eviction", (t) => {
  const f = fixture(t);
  f.send("a", 0);
  f.hub.setSetting("alerts", { threshold: 60 });
  f.send("a", 2000, { cpu_pct: 65, mem_used: 8 });
  f.send("a", 4000, { cpu_pct: 75, mem_used: 7 });
  assert.equal(f.hub.activeAlertCount(), 2);
  assert.equal(f.hub.activeAlertEvent("a", "cpu").peak_value, 75);
  f.send("b", 4000);
  f.reboot();
  f.send("a", 6000, { cpu_pct: 76 });
  assert.equal(f.hub.activeAlertCount(), 1);
  f.hub.setSetting("alerts", { threshold: 90 });
  f.send("a", 8000, { cpu_pct: 76 });
  assert.equal(f.hub.activeAlertCount(), 0);
  f.send("a", 10000, { cpu_pct: 99 });
  f.send("a", 12000);
  assert.equal(f.hub.activeAlertCount(), 0);
});
