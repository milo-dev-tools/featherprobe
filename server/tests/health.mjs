import assert from "node:assert/strict";
import {test} from "node:test";
import {evaluateHealth} from "../public/health.js";

function score(latest = {}, history = {}) {
  return evaluateHealth({
    online:true, hello:{cpu_cores:2},
    latest:{cpu_pct:20,load1:1,mem_used:40,mem_total:100,swap_used:0,swap_total:0,
      disk_used:50,disk_total:100,iowait_pct:3,latency_ms:30,
      steal_pct:2,cpu_psi:10,mem_psi:1,io_psi:2,...latest},
    health_history:{observed_ms:86_400_000,offline_ms:0,outages:0,jitter_ms:5,...history},
  });
}

test("healthy limits are inclusive; the six weights add up to 100", () => {
  const clean = score();
  assert.equal(clean.score,100);
  assert.deepEqual(clean.parts.map(p=>p.weight),[25,20,20,15,15,5]);
  assert.ok(clean.parts.every(p=>p.loss===0));
  const screenshot = score({cpu_pct:19,mem_used:418,mem_total:963,disk_used:2.1,disk_total:10,
    load1:0.42,latency_ms:3.9,net_rx_bps:4_700_000,net_tx_bps:5_700_000});
  assert.equal(screenshot.score,99);
  assert.deepEqual(screenshot.parts.filter(p=>p.loss).map(p=>p.key),["memory"]);
});

test("the worst signal drives each dimension without double deductions", () => {
  assert.equal(score({cpu_pct:60,load1:2.5}).score,88);
  assert.equal(score({cpu_pct:100,load1:10}).score,75);
  assert.equal(score({swap_used:90,swap_total:100}).score,80);
  assert.equal(score({iowait_pct:30,disk_used:100}).score,80);
  assert.equal(score({latency_ms:500},{jitter_ms:120}).score,85);
  assert.equal(score({cpu_psi:90,io_psi:90,steal_pct:25}).score,95);
  const severe = score({cpu_pct:100,mem_used:100,disk_used:100,latency_ms:500,mem_psi:20},
    {offline_ms:15_000_000,outages:1});
  assert.equal(severe.score,0);
  assert.ok(severe.parts.every(p=>p.advice && p.loss===p.weight));
});

test("missing inputs are not zero values, including unavailable PSI, Swap and latency", () => {
  for (const latest of [null,{}, {cpu_pct:null,latency_ms:0,load1:2,mem_total:0,mem_used:0},
    {cpu_pct:NaN,steal_pct:-1,mem_psi:110,io_psi:Infinity,swap_total:0,swap_used:0}]) {
    assert.equal(evaluateHealth({online:true,latest}).score,null);
  }
  assert.equal(evaluateHealth({online:false,latest:{cpu_pct:20}}).score,null);
  const partial = evaluateHealth({online:true,latest:{cpu_pct:60,swap_total:0}});
  assert.equal(partial.weight,25);
  assert.equal(partial.score,50);
  assert.equal(score({cpu_psi:null,mem_psi:null,io_psi:null,steal_pct:0}).score,100);
});

test("a reconnect affects a healthy node; unobserved time earns no points", () => {
  assert.equal(score({},{observed_ms:299_999}).weight,85);
  assert.equal(score({},{observed_ms:300_000}).weight,100);
  assert.equal(score({},{observed_ms:60_000,offline_ms:45_000,outages:1}).score,85);
  assert.equal(score({},{offline_ms:864_000,outages:2}).score,97);
  assert.equal(score({},{offline_ms:86_400_001,outages:3}).weight,85);
});
