import assert from "node:assert/strict";
import { test } from "node:test";
import { recordTraffic, trafficCycle, trafficPoint, trafficSummary } from "../src/traffic.js";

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
