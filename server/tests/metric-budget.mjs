// Replay one UTC day entirely in local workerd. Use its SQLite counters
// (including indexes and deletes), not a count of SQL statements.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

async function replay(req) {
  const { nodes, mode } = await req.json();
  const start = Date.UTC(2026, 0, 10);
  const sql = this.sql;
  const peers = new Map();
  this.setSetting("next_metrics_purge", start);
  const tail = JSON.stringify(Array.from({length:20}, (_,i) =>
    [start-(20-i)*30000,43,1e8,4e8,0,0,1556,1098,0,null]));
  this.agentSocket = id => peers.get(id);
  for (let i = 0; i < nodes; i++) {
    const id = "srv_" + i;
    let att = { server_id: id, adaptive: true };
    peers.set(id, {
      deserializeAttachment: () => ({ ...att }),
      serializeAttachment: a => { att = a; },
    });
    sql.exec("INSERT INTO servers(id,name,created_at,token_hash,last_seen,metric_tail) VALUES(?,?,?,?,?,?)",
      id,id,start-8*86400000,"test",start-30000,tail);
    // Seven days of completed blocks plus one hour awaiting the next
    // hourly purge. Only the keys are needed for retention/index costs.
    sql.exec("WITH RECURSIVE blocks(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM blocks WHERE n<1013) " +
      "INSERT INTO metrics(server_id,ts,cpu_pct) SELECT ?,? - n*600000,43 FROM blocks", id,start-30000);
  }
  let now = start;
  const before = Date.now;
  Date.now = () => now;
  const stats = { nodes, mode, frames: 0, read: 0, written: 0 };
  this.sql = { exec(query, ...args) {
    const c = sql.exec(query, ...args);
    const rows = /^\s*SELECT/.test(query) ? c.toArray() : null;
    stats.read += c.rowsRead;
    stats.written += c.rowsWritten;
    return rows ? { toArray: () => rows } : c;
  }};
  try {
    const normal = { cpu_pct:43, mem_used:100000000, mem_total:400000000, net_rx_bps:1556, net_tx_bps:1098 };
    const hot = { ...normal, cpu_pct:96 };
    for (let s = 0; s < 86400; s++) {
      now = start + s * 1000;
      if (mode === "cold" && s % 30 === 0) {
        // Stress the metrics path with a cold cache at every idle tick.
        // Attachments persist across hibernation, maps do not.
        this.metrics.last.clear();
        this.metrics.nextPurge = this.alertSettings = this.activeMetricServers = null;
        this.latest.clear();
      }
      // One detail open all day, remaining nodes in overview. In the
      // incident case only the affected node publishes every 5 seconds.
      for (const [id, ws] of peers) {
        const alarm = mode === "incident" && id === "srv_0";
        const focused = mode === "detail" && id === "srv_0";
        const active = mode === "overview" || mode === "baseline" || mode === "detail" || alarm;
        const rate = focused ? 2 : active ? 5 : 30;
        if (s % rate) continue;
        const frame = alarm ? hot : normal;
        frame.net_rx_total = 900000 + s * frame.net_rx_bps;
        frame.net_tx_total = 500000 + s * frame.net_tx_bps;
        frame.net_interfaces = [["eth0", frame.net_rx_total - 100, frame.net_tx_total - 50], ["docker0",100,50]];
        frame.net_default_interface = "eth0";
        frame.uptime_sec = s + 100;
        this.onAgentMetrics(id, frame, mode === "baseline" ? null : ws);
        if (s === 0 && focused) {
          this.metrics.changeTraffic(id, this.metrics.trafficStateFor(this.serverRow(id)),
            {interface:"eth0",offset_minutes:0}, now);
        }
        stats.frames++;
      }
    }
    if (mode === "overview" || mode === "detail") {
      this.metrics.overview(now);
      if (mode === "detail") this.metrics.history(this.serverRow("srv_0"),24,now);
    }
    this.sql = sql;
    const overview = this.metrics.overview(now);
    stats.minutes = overview.points.length;
    stats.complete = overview.points.every(p => p.reporting === nodes);
    stats.points = Array.from(peers.keys(), id =>
      this.metrics.history(this.serverRow(id), 24, now).points.length);
    return Response.json(stats);
  } finally {
    Date.now = before;
    this.sql = sql;
  }
}

const contents = `
import {Hub} from "./index.js";
export class Meter extends Hub { fetch = ${replay.toString()} }
export default { fetch(r, env) { return env.TEST.get(env.TEST.idFromName(r.url)).fetch(r); } };
`;
const result = await build({
  stdin: { contents, resolveDir: fileURLToPath(new URL("../src/", import.meta.url)) },
  bundle: true, format: "esm", target: "es2022", write: false, platform: "browser",
});
const mf = new Miniflare(convertV4MiniflareOptions({ cf:false, workers:[{
  name:"main", modules:true, compatibilityDate:"2025-04-01", script:result.outputFiles[0].text,
  durableObjects:{ TEST:{ className:"Meter", useSQLite:true } },
}]}));
try {
  for (const [nodes, mode] of [
    [20,"idle"], [30,"idle"], [30,"cold"], [30,"overview"], [30,"detail"],
    [30,"incident"], [30,"baseline"],
  ]) {
    const response = await mf.dispatchFetch("https://local/" + nodes + "/" + mode, {
      method: "POST", body: JSON.stringify({ nodes, mode }),
    });
    if (!response.ok) throw new Error(await response.text());
    const { points, complete, ...stats } = await response.json();
    console.log({ ...stats, pointsPerNode: Math.min(...points) });
    assert.deepEqual(points, Array(nodes).fill(2880));
    assert.equal(stats.minutes, 1440);
    assert.ok(complete);
    if (mode !== "baseline") {
      assert.ok(stats.written < 80000);
      assert.ok(stats.read < 5000000);
    }
  }
} finally {
  await mf.dispose();
}
