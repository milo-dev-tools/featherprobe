import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Hub } from "../src/index.js";
import { advanceForest, forestContext } from "../src/forest-growth.js";

const start = Date.UTC(2026, 1, 1);
const healthy = {
  cpu_pct: 12, mem_used: 100, mem_total: 1000, disk_used: 25, disk_total: 100,
  latency_ms: 10, load1: 0.1, uptime_sec: 900000, ts: start + 90 * 86400000,
};

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let now = start;
  t.mock.method(Date,"now",() => now);
  let attachment, hub;
  const ws = {
    readyState: 1, deserializeAttachment: () => structuredClone(attachment),
    serializeAttachment: value => { attachment = structuredClone(value); },
  };
  const writes = [];
  const sql = { exec(query, ...args) {
    if (/^\s*CREATE/.test(query)) return db.exec(query);
    const stmt = db.prepare(query);
    if (/^\s*SELECT/.test(query)) return { toArray: () => stmt.all(...args) };
    const rowsWritten = stmt.run(...args).changes;
    if (rowsWritten) writes.push(query);
    return { rowsWritten };
  }};
  const boot = () => {
    hub = new Hub({
      storage:{sql, transactionSync:fn => fn()},
      getWebSockets:tag => attachment && ["agent","agent:a"].includes(tag) ? [ws] : [],
      waitUntil() {},
    }, {});
  };
  const connect = () => {
    attachment = { role:"agent",server_id:"a",connected_at:now,adaptive:true };
  };
  boot();
  db.prepare("INSERT INTO servers(id,name,created_at,token_hash,hello_json) VALUES('a','A',1,'fake',?)")
    .run(JSON.stringify({cpu_cores:2}));
  connect();
  return {
    boot, connect, writes, db,
    get hub() {return hub;},
    send(sec, changes = {}) {
      now = start + Math.round(sec * 1000);
      hub.onAgentMetrics("a", {...healthy,...changes}, ws);
    },
    read(sec) {
      if (sec != null) now = start + Math.round(sec * 1000);
      hub.publicWallCache = null;
      return hub.publicWallPayload().servers[0];
    },
    disconnect() {
      hub.metrics.flush(attachment);
      const previous = attachment;
      attachment = null;
      return previous;
    },
  };
}

test("growth uses actual Hub receipts even with no visitors and never credits pre-install uptime", t => {
  const f = fixture(t);
  assert.equal(f.read().stable_seconds,0);
  assert.equal(f.read().growing,false);
  f.send(0);
  f.writes.length = 0;
  f.send(2,{ts:1});
  f.send(5,{ts:start-200000});
  f.send(29.1);
  assert.equal(f.writes.length,0);
  f.boot();
  f.send(59.7);
  assert.equal(f.writes.length,1);
  assert.equal(f.read().stable_seconds,59);
  assert.equal(f.read().growing,true);
  assert.equal(f.read(130).growing,false);
  assert.equal(f.read(500).stable_seconds,59);
  f.send(600);
  assert.equal(f.read().stable_seconds,59);
  f.send(630.3);
  assert.equal(f.read().stable_seconds,90);
});

test("pauses on an intermediate low score or active alert, then resumes from a new baseline", t => {
  const f = fixture(t);
  f.send(0);
  f.send(5);
  f.send(7,{load1:6});
  assert.ok(f.read().health_score < 80);
  assert.equal(f.read().alert,false);
  assert.equal(f.read().growing,false);
  f.send(10);
  f.send(12);
  assert.equal(f.read().stable_seconds,7);
  f.hub.alertSettings = {threshold:50};
  f.send(15,{mem_used:510});
  assert.ok(f.read().health_score >= 80);
  assert.equal(f.read().alert,true);
  assert.equal(f.read().growing,false);
  f.send(20,{mem_used:null});
  assert.equal(f.read().growing,false, "missing value cannot recover the alert");
  f.send(22);
  assert.equal(f.read().stable_seconds,7);
  f.send(30);
  assert.equal(f.read().stable_seconds,15);
  f.hub.alertSettings = {threshold:97};
  f.send(35,{disk_used:86});
  assert.equal(f.read().alert,true);
  assert.equal(f.read().growing,false);
  f.send(40);
  f.send(45);
  assert.equal(f.read().stable_seconds,20);
});

test("pending and between-sample disconnects flush once, with no credit across reconnection", t => {
  const f = fixture(t);
  f.send(0);
  f.send(30);
  f.send(38);
  f.boot();
  const old = f.disconnect();
  assert.ok(old.metric_point);
  f.hub.metrics.flush(old);
  assert.equal(f.read().stable_seconds,38);
  assert.equal(f.read().growing,false);
  f.connect();
  f.send(45);
  f.send(48);
  assert.equal(f.read().stable_seconds,41);
  f.disconnect();
  f.boot();
  assert.equal(f.read().stable_seconds,41);
  f.connect();
  f.send(60);
  f.send(90);
  assert.equal(f.read().stable_seconds,71);
  f.send(120);
  f.hub.metrics.remove("a");
  f.db.exec("DELETE FROM servers WHERE id='a'");
  f.disconnect();
  assert.equal(f.hub.serverRow("a"),null);
});

test("cold and warm Hubs agree across a rotating block and a latency burst", t => {
  const f = fixture(t);
  for (let i=0;i<42;i++) {
    f.boot();
    f.send(30*i,{latency_ms:i < 18 || i >= 23 ? 10 : (i%2 ? 1800 : 10), cpu_pct:45});
    const view = f.read();
    assert.equal(view.growing,view.health_score >= 80,"threshold at "+i);
    if (i===20) assert.equal(view.growing,false);
  }
  const {ms,rtt} = JSON.parse(f.hub.serverRow("a").forest_state);
  assert.ok(rtt.length <= 21);
  assert.ok(ms > 0 && ms < 1200000);
  f.send(9*86400);
  assert.ok(f.read().stable_seconds < 1230, "historic pruning never backfills a gap");
});

test("an empty frame, a backward clock or a missing live socket cannot add stable time", () => {
  const c=forestContext({});
  let p=advanceForest(c,undefined,start,healthy,true,false);
  p=advanceForest(c,p,start+20_000,healthy,false,false);
  for (const [ms,data] of [[10_000,healthy],[30_000,healthy],[35_000,{}],[40_000,healthy]]) {
    p=advanceForest(c,p,start+ms,data,false,false);
    assert.equal(p[0],20_000);
  }
  assert.equal(advanceForest({...c,ms:20000},undefined,start+41_000,healthy,true,false)[0],20_000);
});

test("a simulated month of idle reports crosses all five stages without accumulating samples in memory", () => {
  const context=forestContext({cpu_cores:2});
  const checkpoints=new Set([0,3600,86400,7*86400,30*86400]);
  let tree;
  for(let seconds=0;seconds<=30*86400;seconds+=30) {
    tree=advanceForest(context,tree,start+seconds*1000,healthy,true,false);
    if(checkpoints.has(seconds)) assert.equal(tree[0],seconds*1000);
    assert.ok(context.rtt.length<=21);
  }
});
