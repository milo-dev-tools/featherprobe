// Simulate the Hub clock, eviction, an old database and interrupted rotation.
// This suite counts local SQL operations. It does not contact Cloudflare.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { serialize } from "node:v8";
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
      if (/^\s*SELECT|\bRETURNING\b/i.test(q)) return { toArray: () => stmt.all(...args) };
      return { rowsWritten: stmt.run(...args).changes };
    },
  };
  const storage = {
    sql,
    async getAlarm() { return this.alarm ?? null; },
    async setAlarm(ts) { this.alarm = ts; },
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
  const browsers = [];
  const ctx = { storage, getWebSockets(tag) {
    if (tag === "agent") return [...peers.values()];
    if (tag === "browser") return browsers;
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
    browsers,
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

test("daily traffic is opt-in, private, and refreshes without reading chart blocks or writing SQL", async (t) => {
  const f = fixture(t);
  const request = (query, id = "a") =>
    f.hub.fetch(new Request(`https://panel.example/api/servers/${id}/history?${query}`));
  assert.equal((await request("traffic=daily")).status, 401);
  t.mock.method(f.hub.auth, "session", async () => ({ id: "test" }));
  assert.equal((await request("traffic=daily", "missing")).status, 404);
  f.connect();
  f.send("a", 0, totals(100, 200));
  f.send("a", 30_000, totals(125, 210));
  assert.doesNotMatch(JSON.stringify(f.hub.listServers()), /daily_traffic/);
  assert.doesNotMatch(JSON.stringify(f.hub.publicWallPayload()), /daily_traffic|traffic_state/);

  f.log.length = 0;
  const plain = await (await request("hours=24")).json();
  assert.deepEqual(Object.keys(plain).sort(), ["hours", "points", "server_id"]);
  const combined = await (await request("hours=24&traffic=daily")).json();
  const { daily_traffic: daily, ...chart } = combined;
  assert.deepEqual(chart, plain);
  assert.equal(daily.now, start + 30_000);
  assert.equal(daily.updated_at, daily.now);
  assert.equal(daily.days.length, 7);
  assert.deepEqual(daily.days[0], {
    date: "2026-01-01", rx_bytes: 25, tx_bytes: 10, total_bytes: 35, partial: true,
  });
  assert.ok(f.log.every(sql => /^\s*SELECT/i.test(sql)));

  f.log.length = 0;
  const refresh = await (await request("traffic=daily")).json();
  assert.deepEqual(refresh, { server_id: "a", daily_traffic: daily });
  const other = await (await request("traffic=daily", "b")).json();
  assert.equal(other.daily_traffic.updated_at, null);
  assert.equal(other.daily_traffic.days.length, 7);
  assert.ok(other.daily_traffic.days.every(d => d.total_bytes === null));
  assert.ok(f.log.every(sql => /^\s*SELECT/i.test(sql) && !/\bFROM metrics\b/i.test(sql)));
});

test("daily traffic keeps yesterday across a purchase-day reset, eviction and a pending socket sample", async (t) => {
  const f = fixture(t);
  const ws = f.connect();
  const read = async () => (await f.hub.handleHistory("a",
    new URL("https://panel.example/api/servers/a/history?traffic=daily")).json()).daily_traffic;
  f.hub.renewals.setDate("a", "2026-02-02", { purchase_date: "2025-02-02", interval: 1, unit: "month" }, null, false);
  const midnight = 16 * 3_600_000; // Jan 2 at 00:00 in Beijing.
  f.send("a", midnight - 45_000, totals(100, 200));
  f.send("a", midnight - 15_000, totals(130, 215));
  f.reboot();
  assert.equal((await read()).days[0].total_bytes, 45);
  f.send("b", midnight); // The new cycle begins before A's next sample.
  assert.equal(f.hub.listServers()[0].traffic, null);
  const rollover = await read();
  assert.equal(rollover.now, start + midnight);
  assert.equal(rollover.updated_at, start + midnight - 15_000);
  assert.deepEqual(rollover.days.slice(0, 2).map(d => d.total_bytes), [null, 45]);
  f.send("a", midnight + 15_000, totals(150, 225));
  f.send("a", midnight + 45_000, totals(200, 250));
  const pending = ws.deserializeAttachment();
  assert.ok(pending.traffic_point);
  const daily = await read();
  assert.deepEqual(daily.days.slice(0, 2), [
    { date: "2026-01-02", rx_bytes: 60, tx_bytes: 30, total_bytes: 90, partial: false },
    { date: "2026-01-01", rx_bytes: 40, tx_bytes: 20, total_bytes: 60, partial: true },
  ]);
  f.reboot();
  assert.deepEqual(await read(), daily);
  assert.equal(f.hub.listServers()[0].traffic.total_bytes, 90);
  ws.close();
  f.hub.metrics.flush(pending);
  f.reboot();
  assert.deepEqual(await read(), daily);
});

test("only visible, unexpired viewers of the sampled node receive daily traffic", (t) => {
  const f = fixture(t);
  f.connect();
  const browser = (detail, visible = true, expires = start + day) => {
    const peer = {
      frames: [],
      deserializeAttachment: () => ({ role: "browser", detail, visible, expires }),
      send(text) { this.frames.push(JSON.parse(text)); },
      close(code) { this.closed = code; },
    };
    f.browsers.push(peer);
    return peer;
  };
  const expired = browser("a", true, start);
  const others = [browser(null), browser("b"), browser("a", false)];
  const build = t.mock.method(f.hub.metrics, "dailyTraffic");
  f.send("a", 0, totals(100, 200));
  assert.equal(expired.closed, 4001);
  assert.equal(expired.frames.length, 0);
  assert.equal(build.mock.callCount(), 0);
  const first = browser("a"), second = browser("a");
  f.log.length = 0;
  f.send("a", 2_000, totals(101, 201));
  f.send("a", 30_000, totals(125, 210));
  assert.equal(f.log.length, 0);
  assert.equal(build.mock.callCount(), 1);
  assert.deepEqual(first.frames, second.frames);
  assert.equal(first.frames.length, 2);
  assert.ok(!("daily_traffic" in first.frames[0]));
  const sampled = first.frames[1];
  assert.equal(sampled.daily_traffic.days[0].total_bytes, 35);
  assert.equal(sampled.daily_traffic.updated_at, start + 30_000);
  for (const peer of others) {
    assert.ok(peer.frames.every(frame => !("daily_traffic" in frame)));
    assert.equal(peer.frames.at(-1).traffic.total_bytes, 35);
  }
});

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

function trafficApi(t,f) {
  t.mock.method(f.hub.auth,"session",async()=>({id:"test"}));
  t.mock.method(f.hub.auth,"active",()=>true);
  return (nic,offset_minutes,extra={})=> f.hub.fetch(new Request("https://panel.example/api/servers/a/traffic", {
    method:"PUT", headers:{"content-type":"application/json"},
    body:JSON.stringify({interface:nic,offset_minutes,...extra}),
  }));
}
const nics = (total,rx,tx) => ({
  ...totals(total,total), net_default_interface:"eth0",
  net_interfaces:[["eth0",rx,tx],["docker0",total-rx,total-tx]],
});

test("traffic settings require authentication, known devices and supported fixed offsets", async t=>{
  const f = fixture(t);
  const req = () => new Request("https://panel.example/api/servers/a/traffic", {method:"PUT"});
  assert.equal((await f.hub.fetch(req())).status,401);
  f.connect();
  const put = trafficApi(t,f);
  for (const offset of [-735,855,1,null,1.5,"480"])
    assert.equal((await put(null,offset)).status,400);
  for (const nic of ["", "lo", "../etc","x".repeat(16),"eth0\n",[],1,"<img>"])
    assert.equal((await put(nic,480)).status,400);
  assert.equal((await put(null,480,{unrelated:true})).status,400);
  assert.equal((await put("eth0",480)).status,409);
  f.send("a",0,totals(20,40)); // Old Agent
  assert.equal((await put("eth0",0)).status,409);
  assert.equal((await put(null,-210)).status,200);
  f.send("a",30000,totals(50,60));
  f.send("a",60000,totals(51,63));
  const daily = f.hub.metrics.dailyTraffic(f.hub.serverRow("a"),Date.now());
  assert.equal(daily.days[0].date,"2025-12-31");
  assert.equal(daily.days[0].total_bytes,4);
  assert.deepEqual(daily.interfaces,[]);
  assert.equal(f.hub.listServers()[0].traffic.offset_minutes,-210);
  assert.equal(f.hub.metrics.dailyTraffic(f.hub.serverRow("b"),Date.now()).offset_minutes,480);
  f.send("a",90000,{...totals(60,70),net_interfaces:[["eth0",4,5],["eth0",3,6]]});
  assert.equal((await put("eth0",0)).status,409);
  assert.equal((await put(null,480)).status,200);
  assert.equal(f.hub.listServers()[0].traffic.total_bytes,70);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action='server.traffic' AND status='success'").get().n,2);
});

test("a node tracks only the selected NIC across pending points, eviction and profile changes",async t=>{
  const f=fixture(t), ws=f.connect();
  const daily = ()=>f.hub.metrics.dailyTraffic(f.hub.serverRow("a"),Date.now());
  const total = ()=>f.hub.listServers()[0].traffic?.total_bytes;
  let put=trafficApi(t,f);
  f.send("a",0,nics(1000,100,30));
  f.send("a",30000,nics(1200,110,40));
  assert.ok(ws.deserializeAttachment().traffic_point);
  assert.equal(total(),400);
  assert.equal((await put("eth0",0)).status,200);
  f.reboot();
  put=trafficApi(t,f);
  assert.equal(total(),undefined,"old pending point cannot become the new baseline");
  assert.equal(daily().default_interface,"eth0");
  f.send("a",60000,nics(1500,500,200));
  f.send("a",90000,nics(1700,530,205));
  assert.equal(total(),35);
  assert.equal(daily().days[0].rx_bytes,30);
  assert.equal(daily().days[0].tx_bytes,5);
  assert.equal((await put("eth0",0)).status,200,"idempotent save");
  assert.equal(total(),35);
  assert.equal((await put(null,480)).status,200);
  assert.equal(total(),1400,"default counters continue during custom measurements");
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM traffic_profiles").get().n,1);
  f.reboot();
  put=trafficApi(t,f);
  f.send("a",120000,nics(3000,1000,1200));
  assert.equal(total(),4000);
  assert.equal((await put("eth0",0)).status,200);
  assert.equal(total(),35,"previous profile kept its own history");
  f.send("a",150000,nics(4000,2000,1800));
  assert.equal(total(),35,"no backfill for inactive intervals");
  f.send("a",180000,nics(5000,2003,1807));
  assert.equal(total(),45);
  assert.equal(daily().days[0].partial,true);
  assert.equal(f.points().length,7,"saving preferences never flushes chart points twice");
  assert.doesNotMatch(JSON.stringify(f.hub.publicWallPayload()),/eth0|docker0|net_interfaces|traffic_state/);
  assert.equal((await put(null,480)).status,200);
  f.hub.metrics.remove("a");
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM traffic_profiles").get().n,0);
});

test("an idle NIC establishes a zero baseline, disappearance pauses it even across hibernation",async t=>{
  const f=fixture(t);
  f.connect();
  const put=trafficApi(t,f);
  const summary=()=>f.hub.listServers()[0].traffic;
  f.send("a",0,nics(1000,0,0));
  assert.equal((await put("eth0",480)).status,200);
  f.send("a",30000,nics(2000,0,0));
  f.send("a",60000,nics(3000,3,7));
  assert.equal(summary().total_bytes,10);
  f.send("a",90000,{...totals(4000,4000), net_interfaces:[["docker0",4000,4000]]});
  f.reboot();
  assert.equal(summary().total_bytes,10);
  assert.equal(summary().partial,true);
  assert.equal(summary().updated_at,start+60000);
  assert.deepEqual(f.hub.metrics.dailyTraffic(f.hub.serverRow("a"),Date.now()).interfaces,["docker0"]);
  f.send("a",120000,nics(9000,5000,5000));
  assert.equal(summary().total_bytes,10);
  f.send("a",150000,nics(10000,5003,5008));
  assert.equal(summary().total_bytes,21);
});

test("an interrupted traffic preference change cannot replace the live ledger",async t=>{
  const f=fixture(t);
  f.connect();
  const put=trafficApi(t,f);
  f.send("a",0,nics(10,3,4));
  await put("eth0",480);
  f.send("a",30000,nics(20,5,6));
  f.send("a",60000,nics(30,7,9));
  const row = f.hub.serverRow("a");
  f.db.exec("CREATE TRIGGER fail BEFORE UPDATE OF traffic_state ON servers BEGIN SELECT RAISE(ABORT,'retry'); END");
  assert.throws(()=>f.hub.metrics.changeTraffic("a",f.hub.metrics.trafficStateFor(row),{interface:null,offset_minutes:480},Date.now()),/retry/);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM traffic_profiles").get().n,0);
  assert.equal(f.hub.listServers()[0].traffic.total_bytes,5);
  f.reboot();
  assert.equal(f.hub.listServers()[0].traffic.total_bytes,5);
});

test("32 interfaces, full capabilities and pending health/history fit a hibernation attachment", async t=>{
  const f=fixture(t), ws=f.connect();
  const put=trafficApi(t,f);
  const capabilities=["plugins_v1","report_interval_v1","plugin_generic_v1","adaptive_metrics_v1",
    "plugin_manage_v1","plugin_install_v1","plugin_benchmark_v1","plugin_regionspeed_pool_v1",
    "plugin_ssh_summary_v1","plugin_ssh_install_v1","plugin_ssh_managed_v1"];
  ws.serializeAttachment({...ws.deserializeAttachment(),capabilities,connected_at:start,connection:randomUUID(),
    agent_version:"0.16.0",arch:"x86_64",uninstall_v1:true,generic:true,ssh_summary:true,ssh_install:true,
    benchmark:true,region_speed_pool:true,report_supported:true,report_local:5,report_actual:5,report_target:2,
    report_ref:randomUUID(),threshold:90,summary_generation:randomUUID(),benchmark_generation:randomUUID(),
    plugins_reported_at:start,legacy_agent:false});
  const net_interfaces=Array.from({length:32},(_,i)=>["veth"+String(i).padStart(11,"0"),1e12+i,2e12+i]);
  const nic=net_interfaces[31][0];
  const metrics={...totals(4e13,8e13),net_interfaces,net_default_interface:nic,net_interfaces_truncated:true,
    uptime_sec:25000,mem_used:1e10,mem_total:3e10,swap_used:1e10,swap_total:1e10,disk_used:1e11,disk_total:1e12,
    iowait_pct:2.5,steal_pct:0.1,cpu_psi:0.12,mem_psi:0.34,io_psi:0.56};
  f.send("a",0,metrics);
  assert.equal((await put(nic,345)).status,200);
  f.send("a",30000,metrics);
  const a=ws.deserializeAttachment(), bytes=serialize(a).length;
  assert.ok(a.metric_point && a.traffic_point && a.health_sample);
  assert.ok(bytes<2048,"serialized attachment size: "+bytes);
  assert.doesNotMatch(JSON.stringify(a),/1000000000004/,"unselected lifetime counters stay out of the socket");
  f.reboot();
  const daily=f.hub.metrics.dailyTraffic(f.hub.serverRow("a"), Date.now());
  assert.equal(daily.interfaces.length,32);
  assert.equal(daily.default_interface,nic);
  assert.equal(daily.interfaces_truncated,true);
  assert.equal(daily.offset_minutes,345);
  assert.equal(daily.updated_at,start+30000);
});

test("legacy socket counters drain onto the original Beijing ledger before a new selection", async t=>{
  const f=fixture(t), ws=f.connect(), put=trafficApi(t,f);
  const ledger={point:[start,120,80,null],days:[[start-8*3600000,110,60,start-100000,true]]};
  f.db.prepare("UPDATE servers SET traffic_state=? WHERE id='a'").run(JSON.stringify(ledger));
  ws.serializeAttachment({...ws.deserializeAttachment(),metric_point:[start+30000,12,1,1,2,2,0,0,1,0],
    traffic_point:[start+30000,160,100,null]});
  assert.equal((await put(null,0)).status,200);
  assert.equal(f.hub.listServers()[0].traffic,null);
  assert.equal((await put(null,480)).status,200);
  f.reboot();
  assert.equal(f.hub.listServers()[0].traffic.total_bytes,230);
  const pending=ws.deserializeAttachment();
  ws.close();
  f.hub.metrics.flush(pending);
  assert.equal(f.hub.listServers()[0].traffic.total_bytes,230);
});
