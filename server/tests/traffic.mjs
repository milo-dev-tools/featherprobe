import assert from "node:assert/strict";
import { test } from "node:test";
import { recordTraffic, trafficCycle, trafficDays, trafficPoint, trafficSummary } from "../src/traffic.js";

const time = date => Date.parse(date + "T00:00:00+08:00");
const start = time("2026-03-01");
const day = 86_400_000;
const point = (now, rx, tx, uptime) => trafficPoint(now, {
  net_rx_total: rx, net_tx_total: tx, uptime_sec: uptime,
});

test("traffic follows Beijing purchase anniversaries, recovering the anchor after short months", () => {
  const monthEnd = "2024-01-31";
  assert.deepEqual(trafficCycle(time("2026-02-28") - 1, monthEnd),
    { start_date: "2026-01-31", next_date: "2026-02-28", purchase_day: 31 });
  assert.deepEqual(trafficCycle(time("2026-02-28"), monthEnd),
    { start_date: "2026-02-28", next_date: "2026-03-31", purchase_day: 31 });
  assert.deepEqual(trafficCycle(time("2028-02-29"), monthEnd),
    { start_date: "2028-02-29", next_date: "2028-03-31", purchase_day: 31 });
  assert.deepEqual(trafficCycle(time("2026-12-31"), null),
    { start_date: "2026-12-01", next_date: "2027-01-01", purchase_day: null });
  assert.deepEqual(trafficCycle(time("2027-01-10"), "2025-03-11"),
    { start_date: "2026-12-11", next_date: "2027-01-11", purchase_day: 11 });
});

test("first valid counters establish the baseline; invalid or transient zero readings never rebill lifetime usage", () => {
  const first = start + 1_000;
  for (const bad of [undefined, null, NaN, Infinity, -1, 0.2, 2 ** 53, "42"]) {
    assert.equal(point(first, bad, 4), null);
    assert.equal(point(first, 4, bad), null);
  }
  assert.equal(point(first, 0, 0), null);
  assert.equal(trafficSummary(null, null, first), null);
  let state = recordTraffic(null, point(first, 800, 100, 60));
  assert.deepEqual(trafficSummary(state, null, first), {
    start_date: "2026-03-01", next_date: "2026-04-01", purchase_day: null,
    rx_bytes: 0, tx_bytes: 0, total_bytes: 0,
    observed_since: first, updated_at: first, partial: true,
  });
  for (const [rx, tx] of [[0, 0], [0, 102], [812, 0], [undefined, 103], [834, undefined]]) {
    assert.equal(recordTraffic(state, point(first + 30_000, rx, tx, 0)), state);
  }
  state = recordTraffic(state, point(first + 60_000, 840, 106, 120));
  assert.equal(trafficSummary(state, null, first + 60_000).total_bytes, 46);
  assert.equal(recordTraffic(state, point(first, 800, 100)), state);
  assert.equal(recordTraffic(state, point(first + 60_000, 999, 999)), state);
});

test("independent counter resets and host reboots preserve prior usage, including larger post-boot counters", () => {
  let state = recordTraffic(null, point(start, 1000, 500, 1000));
  state = recordTraffic(state, point(start + 30_000, 1030, 520, 1030));
  assert.equal(trafficSummary(state, null, start + 30_000).partial, false);
  state = recordTraffic(state, point(start + 60_000, 970, 530, 1060));
  assert.equal(trafficSummary(state, null, start + 60_000).total_bytes, 60, "dropping a virtual NIC must not re-bill the remaining counters");
  state = recordTraffic(state, point(start + 90_000, 20, 580, 10));
  const result = trafficSummary(state, null, start + 90_000);
  assert.equal(result.rx_bytes, 50);
  assert.equal(result.tx_bytes, 610);
  assert.ok(result.partial);
});

test("midnight deltas are split once, and moving the anniversary recomputes from daily totals", () => {
  let state = recordTraffic(null, point(start - 40_000, 900, 90));
  state = recordTraffic(state, point(start - 10_000, 940, 110));
  assert.equal(trafficSummary(state, null, start), null, "old cycle must expire even while offline");
  state = recordTraffic(state, point(start + 20_000, 970, 125));
  const result = trafficSummary(state, null, start + 20_000);
  assert.deepEqual([result.rx_bytes, result.tx_bytes, result.observed_since, result.partial], [20, 10, start, false]);
  assert.equal(trafficSummary(state, "2026-01-31", start + 20_000).total_bytes, 105);
  assert.equal(trafficSummary(state, "2026-01-01", start + 20_000).total_bytes, 30);
});

test("a long cross-cycle gap cannot inflate the new cycle; same-cycle reconnections retain the measured difference", () => {
  let state = recordTraffic(null, point(start - day, 800, 50));
  state = recordTraffic(state, point(start + day, 2800, 150));
  state = recordTraffic(state, point(start + day + 30_000, 2807, 153));
  const result = trafficSummary(state, null, start + day + 30_000);
  assert.equal(result.total_bytes, 10);
  assert.equal(result.observed_since, start + day);
  assert.ok(result.partial);
  assert.equal(trafficSummary(state, "2025-01-18", start + day + 30_000).total_bytes, 2110);
});

test("a reboot during an outage can be recognized even if the new uptime exceeds the previous one", () => {
  let state = recordTraffic(null, point(start - 600_000, 10, 20, 30));
  state = recordTraffic(state, point(start + 300_000, 100, 200, 60));
  const result = trafficSummary(state, null, start + 300_000);
  assert.equal(result.total_bytes, 300);
  assert.equal(result.observed_since, start + 240_000);
  assert.ok(result.partial);
});

test("daily storage is bounded independently of seven-day metric retention", () => {
  let state;
  for (let i = 0; i < 100; i++) state = recordTraffic(state, point(start + i * day, 100 + i, 200 + i));
  assert.equal(state.days.length, 32);
  assert.equal(state.days[0][0], start + 68 * day);
  state = recordTraffic(state, point(start + 200 * day, 800, 900));
  assert.equal(state.days.length, 1);
});

test("the seven Beijing calendar days include today and distinguish missing intervals from measured zeroes", () => {
  const jan = time("2027-01-01");
  const empty = trafficDays(null, jan);
  assert.deepEqual(empty.map(d => d.date), [
    "2027-01-01", "2026-12-31", "2026-12-30", "2026-12-29", "2026-12-28", "2026-12-27", "2026-12-26",
  ]);
  for (const {date, ...reading} of empty)
    assert.deepEqual(reading, { rx_bytes: null, tx_bytes: null, total_bytes: null, partial: false });
  let state = recordTraffic(null, point(jan + 1_000, 400, 60));
  assert.deepEqual(trafficDays(state, jan + 1_000), empty);
  state = recordTraffic(state, point(jan + 31_000, 400, 60));
  assert.deepEqual(trafficDays(state, jan + 31_000)[0],
    { date: "2027-01-01", rx_bytes: 0, tx_bytes: 0, total_bytes: 0, partial: true });
  assert.ok(trafficDays(state, jan + 7 * day).every(d => d.total_bytes === null));
});

test("a purchase-day reset leaves yesterday visible, including the midnight split, even after eviction", () => {
  let state = recordTraffic(null, point(start - day, 100, 50));
  state = recordTraffic(state, point(start - 10_000, 140, 70));
  assert.equal(trafficDays(state, start - 10_000)[0].partial, false);
  assert.equal(trafficSummary(state, null, start), null);
  const offline = trafficDays(state, start);
  assert.equal(offline[0].total_bytes, null);
  assert.equal(offline[1].total_bytes, 60);
  assert.equal(offline[1].partial, true);
  state = recordTraffic(state, point(start + 20_000, 170, 85));
  const days = trafficDays(JSON.parse(JSON.stringify(state)), start + 20_000);
  assert.deepEqual(days.slice(0, 2), [
    { date: "2026-03-01", rx_bytes: 20, tx_bytes: 10, total_bytes: 30, partial: false },
    { date: "2026-02-28", rx_bytes: 50, tx_bytes: 25, total_bytes: 75, partial: false },
  ]);
  assert.equal(trafficSummary(state, "2025-01-01", start + 20_000).total_bytes, 30);
  assert.equal(trafficSummary(state, "2025-01-18", start + 20_000).total_bytes, 105);
  assert.equal(trafficDays(state, start + 140_001)[0].partial, true);
  assert.equal(trafficDays(state, start + 140_001)[1].partial, false);
});

test("a long gap stays in the billing cycle without polluting either day or filling intervening dates", () => {
  let state = recordTraffic(null, point(start - day, 100, 50));
  state = recordTraffic(state, point(start - 60_000, 200, 80));
  state = recordTraffic(state, point(start + day + 10_000, 9200, 580));
  state = recordTraffic(state, point(start + day + 40_000, 9212, 588));
  const now = state.point[0];
  const days = trafficDays(JSON.parse(JSON.stringify(state)), now);
  assert.deepEqual(days.slice(0, 3), [
    { date: "2026-03-02", rx_bytes: 12, tx_bytes: 8, total_bytes: 20, partial: true },
    { date: "2026-03-01", rx_bytes: null, tx_bytes: null, total_bytes: null, partial: false },
    { date: "2026-02-28", rx_bytes: 100, tx_bytes: 30, total_bytes: 130, partial: true },
  ]);
  assert.equal(trafficSummary(state, "2025-01-18", now).total_bytes, 9_650);
  assert.equal(trafficSummary(state, null, now).total_bytes, 20);
});

test("a reboot across midnight marks both days partial and later resets do not spoil a complete prior day", () => {
  let state = recordTraffic(null, point(start - day, 100, 50, 600));
  state = recordTraffic(state, point(start - 20_000, 300, 80, 86980));
  const rebooted = recordTraffic(state, point(start + 20_000, 120, 60, 30));
  assert.deepEqual(trafficDays(rebooted, start + 20_000).slice(0, 2).map(d => [d.total_bytes, d.partial]),
    [[120, true], [290, true]]);
  state = recordTraffic(state, point(start + 20_000, 330, 90, 87020));
  state = recordTraffic(state, point(start + 50_000, 30, 100, 87050));
  assert.deepEqual(trafficDays(state, start + 50_000).slice(0, 2).map(d => [d.total_bytes, d.partial]),
    [[30, true], [250, false]]);
});

test("legacy history retains ordinary days, but an old unquantifiable cross-day delta is hidden", () => {
  const state = { point: point(start + 120_000, 5000, 400), days: [
    [start - 2 * day, 100, 20, start - 2 * day, false],
    [start - day, 4500, 200, start - day, false],
    [start, 18, 6, start + 90_000, true],
  ] };
  assert.deepEqual(trafficDays(state, state.point[0]).slice(0, 3).map(d => [d.total_bytes, d.partial]),
    [[24, true], [null, false], [120, false]]);
  assert.equal(trafficSummary(state, "2025-01-18", state.point[0]).total_bytes, 4844);
  state.days[2][3] = start;
  assert.equal(trafficDays(state, state.point[0])[1].total_bytes, 4700,
    "a legacy reset after midnight should not hide yesterday");
});

test("billing periods, day labels and midnight splits use the same fixed offset", () => {
  for (const offset of [-720, -210, 0, 345, 480, 840]) {
    const reset = Date.UTC(2028, 1, 29) - offset * 60_000;
    const plan = "2025-01-31";
    let state = recordTraffic(null,point(reset - 60_000,100,160),offset);
    assert.equal(trafficSummary(state,plan,reset-1,offset).start_date,"2028-01-31");
    assert.equal(trafficSummary(state,plan,reset,offset),null);
    state = recordTraffic(state,point(reset - 20_000,120,170),offset);
    state = recordTraffic(state,point(reset + 10_000,180,200),offset);
    const period = trafficSummary(state,plan,reset + 10_000,offset);
    assert.equal(period.total_bytes,30);
    assert.equal(period.observed_since,reset);
    assert.equal(period.next_date,"2028-03-31");
    assert.deepEqual(trafficDays(state,reset + 10_000,offset).slice(0,2).map(d=>[d.date,d.total_bytes]),
      [["2028-02-29",30],["2028-02-28",90]]);
  }
});

test("a paused ledger cannot inherit a new device's counters or imply a measured zero", () => {
  let s = recordTraffic(null, point(start, 10, 5));
  s = recordTraffic(s, point(start + 120_000, 1e6, 2e6),480,true);
  assert.equal(trafficDays(s,s.point[0])[0].total_bytes,null);
  s = recordTraffic(s, point(start + 150_000, 1e6+5, 2e6+1));
  s = recordTraffic(s, point(start + day + 30_000, 3e6, 4e6),480,true);
  const daily = trafficDays(s,s.point[0]);
  assert.equal(daily[1].total_bytes,6);
  assert.equal(daily[1].partial,true);
  assert.equal(daily[0].total_bytes,null);
  assert.equal(trafficSummary(s,null,s.point[0]).total_bytes,6);
});
