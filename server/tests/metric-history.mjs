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
  const peers = new Map();
  const ctx = { storage, getWebSockets(tag) {
    if (tag === "agent") return [...peers.values()];
    const peer = peers.get(tag?.split(":")[1]);
    return peer ? [peer] : [];
  }, waitUntil: () => {} };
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
    }, peers.get(id));
  }
  return {
    db,
    log,
    send,
    connect(id = "a") {
      let att = { role:"agent", server_id:id, adaptive:true, demand:"idle" };
      const peer = {
        readyState:1,
        deserializeAttachment: () => structuredClone(att),
        serializeAttachment: a => { att = structuredClone(a); },
        close() { peer.readyState = 3; peers.delete(id); },
      };
      peers.set(id,peer);
      return peer;
    },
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

test("the first pending sample after a legacy row survives rotation and restart exactly once", (t) => {
  const f = fixture(t);
  f.db.prepare("INSERT INTO metrics(server_id, ts, cpu_pct) VALUES ('a',?,1)").run(start + 540_000);
  f.connect();
  f.send("a", 570_000, { cpu_pct: 2 });
  f.reboot();
  const samples = () => f.points().map(p => [p.ts - start, p.cpu_pct]);
  assert.deepEqual(samples(), [[540_000, 1], [570_000, 2]]);
  f.send("a", 600_000, { cpu_pct: 3 });
  const expected = [[540_000, 1], [570_000, 2], [600_000, 3]];
  assert.deepEqual(samples(), expected);
  f.reboot();
  assert.deepEqual(samples(), expected);
});

test("seven days of mixed single rows and blocks include all 20,160 points in order", (t) => {
  const f = fixture(t);
  const interval = 30_000;
  const legacy = 4 * day / interval; // 11,520 rows, beyond the previous SQL limit.
  const total = 7 * day / interval;
  f.db.prepare(`WITH RECURSIVE seq(n) AS (
    VALUES(0) UNION ALL SELECT n + 1 FROM seq WHERE n + 1 < ?
  ) INSERT INTO metrics(server_id, ts, cpu_pct) SELECT 'a', ? + n * ?, n % 70 FROM seq`)
    .run(legacy, start, interval);
  f.connect();
  for (let i = legacy; i < total; i++) f.send("a", i * interval, { cpu_pct: i % 70 });
  f.reboot();
  const points = f.points("a", 168);
  assert.equal(points.length, total);
  assert.equal(points[0].ts, start);
  assert.equal(points.at(-1).ts, start + 7 * day - interval);
  for (let i = 0; i < total; i++) {
    assert.equal(points[i].ts, start + i * interval);
    assert.equal(points[i].cpu_pct, i % 70);
  }
});

test("public wall spark covers the entire last hour including both boundaries and the pending point", (t) => {
  const f = fixture(t);
  f.connect();
  f.send("a", 0, { cpu_pct: 81 }); // Just before the requested hour.
  for (let i = 0; i <= 120; i++) f.send("a", (i + 1) * 30_000, { cpu_pct: i / 2 });
  const now = Date.now();
  f.db.prepare("INSERT INTO metrics(server_id, ts, cpu_pct) VALUES ('a',?,82)").run(now + 1);
  f.reboot();
  const { spark } = f.hub.publicWallPayload().servers.find(s => s.name === "A");
  assert.equal(spark.length, 121);
  assert.deepEqual(spark[0], [now - 3_600_000, 0]);
  assert.deepEqual(spark.at(-1), [now, 60]);
  assert.deepEqual(spark, Array.from({ length: 121 }, (_, i) => [start + (i + 1) * 30_000, i / 2]));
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
  f.send("a", 11000, { cpu_pct: undefined });
  assert.equal(f.hub.activeAlertCount(), 1, "a missing CPU time delta is not a recovery");
  f.send("a", 12000);
  assert.equal(f.hub.activeAlertCount(), 0);
});

test("socket history survives hibernation, jitter, block rotation and an offline callback", (t) => {
  const f = fixture(t);
  const peer = f.connect();
  for (let i = 0; i < 22; i++) {
    f.send("a", i * 30000 + (i % 2 ? 0 : 350), {cpu_pct:i});
    f.reboot();
    const current = f.hub.listServers()[0];
    assert.equal(current.latest.cpu_pct,i);
    assert.equal(current.last_seen, Date.now());
    assert.equal(f.points().length,i+1);
  }
  assert.equal(f.log.filter(q => q.startsWith("UPDATE servers SET last_seen")).length,11);
  const last = peer.deserializeAttachment();
  assert.ok(last.metric_point);
  assert.equal(f.overview(631000).at(-1).cpu,20.5);
  let scheduled = 0;
  f.hub.scheduleOfflineCheck = () => { scheduled++; };
  peer.close();
  f.hub.webSocketClose(peer,1000,"bye");
  assert.equal(scheduled,1);
  f.hub.metrics.flush(last); // duplicate callback
  f.reboot();
  assert.deepEqual(f.points().map(p => p.cpu_pct),Array.from({length:22},(_,i)=>i));
  assert.equal(f.hub.serverRow("a").last_seen,start+630000);
  assert.equal(f.hub.listServers()[0].online,false);
});

test("pending history does not delay short alerts, peak values, recovery or notification checks", (t) => {
  const f = fixture(t);
  f.connect();
  f.send("a",0);
  f.send("a",30000);
  const notifications = [];
  f.hub.maybeAlert = (_, type) => notifications.push([type, Date.now()-start]);
  f.send("a",35000,{cpu_pct:95});
  assert.equal(f.hub.activeAlertEvent("a","cpu").started_at,start+35000);
  f.send("a",40000,{cpu_pct:94});
  f.send("a",45000,{cpu_pct:98});
  assert.equal(f.hub.activeAlertEvent("a","cpu").peak_value,98);
  assert.deepEqual(notifications,[["cpu",35000],["cpu",40000],["cpu",45000]]);
  f.reboot();
  f.send("a",50000);
  assert.equal(f.hub.activeAlertCount(),0);
  assert.equal(f.db.prepare("SELECT recovered_at FROM alert_events WHERE type='cpu'").get().recovered_at,start+50000);
  f.send("a",60000);
  assert.deepEqual(f.points().map(p=>p.ts-start),[0,30000,60000]);
});

test("socket error drains once, including a pending point after a failed rotation", (t) => {
  const f = fixture(t);
  const ws = f.connect();
  f.send("a",540000);
  f.send("a",570000);
  f.db.exec("CREATE TRIGGER fail BEFORE UPDATE OF metric_tail ON servers BEGIN SELECT RAISE(ABORT,'retry'); END");
  assert.throws(() => f.send("a",600000), /retry/);
  f.db.exec("DROP TRIGGER fail");
  f.reboot();
  let scheduled = 0;
  f.hub.scheduleOfflineCheck = () => { scheduled++; };
  f.hub.webSocketError(ws);
  f.hub.webSocketClose(ws,1011,"error");
  assert.equal(scheduled,1);
  assert.deepEqual(f.points().map(p=>p.ts-start),[540000,570000]);
});

test("a slow idle frame never suppresses the following on-time sample", (t) => {
  const f = fixture(t);
  f.connect();
  const times = [0,34000,60000,90000,181000,211000];
  for (const ts of times) f.send("a",ts);
  assert.deepEqual(f.points().map(p=>p.ts-start), times);
});

const totals = (rx, tx) => ({ net_rx_total: rx, net_tx_total: tx });

test("traffic shares metric writes, survives eviction and drains pending counters exactly once", (t) => {
  const f = fixture(t);
  const ws = f.connect();
  const summary = () => f.hub.listServers()[0].traffic;
  const frames = [];
  f.hub.broadcastToBrowsers = frame => { if (frame.type === "metrics") frames.push(frame); };
  f.send("a", 0, totals(1000, 2000));
  assert.equal(frames.at(-1).traffic.observed_since, start, "use Hub time, not Agent ts");
  assert.deepEqual(frames.at(-1).traffic, summary());
  f.log.length = 0;
  for (let n = 1; n < 15; n++) f.send("a", n * 2000, totals(1000 + n, 2000 + 2 * n));
  assert.equal(frames.at(-1).traffic, undefined);
  f.send("a", 30_000, totals(1015, 2030));
  assert.equal(f.log.length, 0, "no additional SQL through the socket-buffered sample");
  assert.equal(frames.at(-1).traffic.total_bytes, 45);
  assert.equal(f.hub.listServers()[1].traffic, null);
  f.reboot();
  assert.equal(summary().total_bytes, 45);
  f.log.length = 0;
  f.send("a", 32_000, totals(1016, 2032));
  assert.equal(f.log.filter(sql => /traffic_state|metric_tail/.test(sql)).length, 0);
  f.send("a", 60_000, totals(1030, 2060));
  assert.equal(f.log.filter(sql => sql.startsWith("UPDATE servers SET last_seen")).length, 1);
  assert.equal(summary().total_bytes, 90);
  assert.equal(ws.deserializeAttachment().traffic_point, undefined);
  f.send("a", 90_000, totals(1050, 2100));
  const pending = ws.deserializeAttachment();
  ws.close();
  f.reboot();
  f.hub.metrics.flush(pending);
  f.hub.metrics.flush(pending);
  f.reboot();
  assert.equal(summary().total_bytes, 150);
  f.connect();
  f.send("a", 120_000, totals(1070, 2150));
  assert.equal(summary().total_bytes, 220);
  assert.equal(f.points().length, 5);
  assert.ok(f.points().every(p => !("net_rx_total" in p)));
});

test("updating or removing a renewal plan refreshes the monthly counter and subsequent broadcasts", (t) => {
  const f = fixture(t);
  f.connect();
  f.send("a", 0, totals(100, 200));
  f.send("a", 30_000, totals(120, 240));
  f.send("a", day, totals(150, 270));
  const summary = () => f.hub.listServers()[0].traffic;
  assert.equal(summary().total_bytes, 120);
  f.hub.renewals.setDate("a", "2026-02-02", { purchase_date: "2025-02-02", interval: 12, unit: "month" }, null, false);
  assert.equal(summary().total_bytes, 0);
  assert.equal(summary().next_date, "2026-02-02", "annual renewals still reset traffic monthly");
  f.send("a", day + 30_000, totals(170, 280));
  assert.equal(f.hub.metrics.trafficFor("a").total_bytes, 30);
  f.reboot();
  f.send("a", day + 60_000, totals(180, 300));
  assert.equal(f.hub.metrics.trafficFor("a").purchase_day, 2);
  assert.equal(summary().total_bytes, 60);
  f.hub.renewals.setDate("a", null, null, null, false);
  assert.equal(summary().total_bytes, 180);
  assert.equal(f.hub.metrics.trafficFor("a").purchase_day, null);
});

test("a failed rotation never advances traffic; the pending baseline and reset survive retry", (t) => {
  const f = fixture(t);
  f.connect();
  f.send("a", 540_000, totals(100, 200));
  f.send("a", 570_000, { ...totals(120, 240), uptime_sec: 3600 });
  f.db.exec("CREATE TRIGGER fail BEFORE UPDATE OF metric_tail ON servers BEGIN SELECT RAISE(ABORT,'retry'); END");
  assert.throws(() => f.send("a", 600_000, { ...totals(3, 5), uptime_sec: 15 }), /retry/);
  assert.equal(f.hub.metrics.trafficFor("a").total_bytes, 60);
  f.db.exec("DROP TRIGGER fail");
  f.reboot();
  f.send("a", 600_000, { ...totals(3, 5), uptime_sec: 15 });
  f.reboot();
  assert.equal(f.hub.listServers()[0].traffic.total_bytes, 68);
});
