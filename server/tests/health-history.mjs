import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {test} from "node:test";
import {Hub} from "../src/index.js";
import {evaluateHealth} from "../public/health.js";

const DAY = 86_400_000, BASE = Date.UTC(2026,0,8);

function fixture(t, browser = true) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let now = BASE, att = {server_id:"node",role:"agent",adaptive:true};
  t.mock.method(Date, "now", () => now);
  const queries = [], frames = [];
  const agent = {
    readyState:1, deserializeAttachment:() => ({...att}),
    serializeAttachment:value => { att = value; },
  };
  const viewer = {
    readyState:1, deserializeAttachment:() => ({expires:now+60_000}),
    send:text => frames.push(JSON.parse(text)),
  };
  const sql = { exec(q,...args) {
    if (/^\s*CREATE/.test(q)) return db.exec(q);
    queries.push(q);
    const s = db.prepare(q);
    if (/^\s*SELECT/.test(q)) return {toArray:() => s.all(...args)};
    return {rowsWritten:s.run(...args).changes};
  }};
  const boot = () => new Hub({
    storage:{sql,transactionSync:f=>f()},
    getWebSockets:tag => tag === "browser" ? (browser ? [viewer] : []) : [agent],
  }, {});
  let hub = boot();
  db.prepare("INSERT INTO servers(id,name,created_at,token_hash) VALUES('node','node',?,'fake')").run(BASE-DAY);
  return {
    db,queries,frames,
    get hub() {return hub;},
    reboot() {hub = boot();},
    server() {return hub.listServers()[0];},
    send(elapsed, latency) {
      now = BASE+elapsed;
      hub.onAgentMetrics("node", {
        ts:BASE+2*DAY, latency_ms:latency, cpu_pct:20, iowait_pct:18, steal_pct:5,
        cpu_psi:22, mem_psi:0, io_psi:4, swap_total:50, swap_used:25,
      },agent);
    },
    reconnect(elapsed,replacing=false) {
      now = BASE+elapsed;
      hub.metrics.flush(att);
      const saved = hub.health.reconnect(hub.serverRow("node"),now,replacing);
      db.prepare("UPDATE servers SET health_history=?,last_seen=? WHERE id='node'").run(saved,now);
      att = {server_id:"node",role:"agent",adaptive:true};
    },
  };
}

test("public wall masks host bits even in compressed and mapped addresses", t => {
  const {hub} = fixture(t);
  for (const [address, masked] of [
    ["192.0.2.184", "192.0.x.x"],
    ["2001:db8:7:1:2:3:4:5", "2001:db8:7::"],
    ["2001:db8::1234", "2001:db8::"],
    ["::ffff:192.0.2.184", ""], ["::1", ""], ["bad:ip", ""],
  ]) assert.equal(hub.maskPublicIp(address), masked);
});

test("health uses actual samples, not provisioning or Agent time, and survives hibernation", t => {
  const f = fixture(t);
  f.reconnect(0);
  f.reconnect(300_000);
  assert.equal(f.server().health_history,null);
  f.send(300_000,12);
  assert.deepEqual(f.frames.at(-1).health_history,{observed_ms:0,offline_ms:0,outages:0,jitter_ms:null});
  f.queries.length = 0;
  f.send(302_000,900);
  assert.equal("health_history" in f.frames.at(-1),false);
  assert.equal(f.queries.length,0);
  f.send(330_000,20);
  assert.equal(f.frames.at(-1).health_history.jitter_ms,null);
  f.reboot();
  assert.equal(f.server().latest.io_psi,4);
  f.send(360_000,16);
  const summary = {observed_ms:60_000,offline_ms:0,outages:0,jitter_ms:6};
  assert.deepEqual(f.frames.at(-1).health_history,summary);
  const score = evaluateHealth(f.server()).score;
  f.reboot();
  const server = f.server();
  assert.deepEqual(server.health_history,summary);
  assert.equal(evaluateHealth(server).score,score);
  assert.equal(server.latest.iowait_pct,18);
  assert.equal(server.latest.swap_used,25);
  const wall = f.hub.publicWallPayload().servers[0];
  assert.equal(wall.health_score,score);
  assert.ok(!("health_history" in wall));
  f.send(390_000,null);
  assert.equal(f.frames.at(-1).health_history.jitter_ms,null);
  f.send(420_000,20);
  f.send(450_000,30);
  f.send(480_000,40);
  assert.equal(f.frames.at(-1).health_history.jitter_ms,10);
  f.send(1_200_000,500);
  assert.equal(f.frames.at(-1).health_history.jitter_ms,null);
  f.reboot();
  assert.equal(f.server().health_history.observed_ms,900_000);
});

test("confirmed reconnects are counted without alerts, clipped to 24h, and not doubled by replacements", t => {
  const f = fixture(t);
  f.reconnect(0);
  f.send(0,5);
  f.reconnect(59_999);
  f.send(60_000,10);
  f.reconnect(150_000,true);
  f.send(150_000,20);
  assert.equal(f.server().health_history.outages,0);
  f.reconnect(210_000);
  f.send(210_000,200);
  f.reboot();
  assert.deepEqual(f.server().health_history,{observed_ms:210_000,offline_ms:60_000,outages:1,jitter_ms:null});
  f.send(270_000,210);
  f.reconnect(360_000);
  f.send(360_000,230);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM alert_events").get().n,0);
  assert.deepEqual(f.server().health_history,{observed_ms:360_000,offline_ms:150_000,outages:2,jitter_ms:null});
  f.send(DAY+170_000,40);
  assert.deepEqual(f.server().health_history,{observed_ms:DAY,offline_ms:130_000,outages:2,jitter_ms:null});
  f.send(DAY+360_000,40);
  assert.deepEqual(f.server().health_history,{observed_ms:DAY,offline_ms:0,outages:0,jitter_ms:null});
});

test("an idle cold Agent never queries extra history until a viewer asks", t => {
  const f = fixture(t,false);
  for (let i=0;i<21;i++) {
    f.reboot();
    f.queries.length = 0;
    f.send(i*30_000,10+i);
    assert.ok(!f.queries.some(q=>q.includes("AS first") || q.includes("prior_samples FROM metrics")));
  }
  f.reboot();
  assert.deepEqual(f.server().health_history,{observed_ms:600_000,offline_ms:0,outages:0,jitter_ms:1});
  f.queries.length = 0;
  f.server();
  assert.ok(!f.queries.some(q=>q.includes("AS first") || q.includes("prior_samples FROM metrics")));
});
