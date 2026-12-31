import { purchaseDate } from "./traffic.js";
import { advanceForest, forestCheckpoint, forestContext } from "./forest-growth.js";
import { dailyMeter, meterSample, meterSummary, switchMeter, updateMeter } from "./traffic-meter.js";

// Keep one 30s point on the live socket between SQLite writes. This state
// survives hibernation. Read it alongside the durable tail and drain it on
// close, error, replacement, or rotation. Never buffer in DO memory alone.
// Completed blocks keep their final sample in the original indexed columns.
// Old, single-sample rows therefore need no backfill or index rebuild.
const INTERVAL = 30_000;
const BLOCK = 10 * 60_000;
const DAY = 86_400_000;
const RETENTION = 7 * DAY;
const COLUMNS =
  "ts, cpu_pct, mem_used, mem_total, disk_used, disk_total, net_rx_bps, net_tx_bps, load1, latency_ms";
const FOREST_FIELDS = "forest_state, health_history, CASE WHEN json_valid(hello_json) " +
  "THEN json_extract(hello_json,'$.cpu_cores') END AS cpu_cores";
const trafficState = row => row?.traffic_state ? JSON.parse(row.traffic_state) : null;

// Compact tuples keep a full 20-point block small. Preserve this on-disk
// ordering when adding fields; the public API still returns named objects.
function pack(ts, p) {
  return [
    ts,
    p.cpu_pct,
    p.mem_used,
    p.mem_total,
    p.disk_used,
    p.disk_total,
    p.net_rx_bps,
    p.net_tx_bps,
    p.load1,
    p.latency_ms,
  ];
}
function unpack([
  ts,
  cpu_pct,
  mem_used,
  mem_total,
  disk_used,
  disk_total,
  net_rx_bps,
  net_tx_bps,
  load1,
  latency_ms,
]) {
  return { ts, cpu_pct, mem_used, mem_total, disk_used, disk_total, net_rx_bps, net_tx_bps, load1, latency_ms };
}

export class MetricHistory {
  constructor(hub) {
    this.hub = hub;
    this.last = new Map();
    this.growth = new Map();
    hub.sql.exec(`CREATE TABLE IF NOT EXISTS traffic_profiles (
      server_id TEXT NOT NULL, nic TEXT NOT NULL, offset_minutes INTEGER NOT NULL,
      last_ts INTEGER NOT NULL, ledger TEXT NOT NULL,
      PRIMARY KEY(server_id, nic, offset_minutes)
    )`);
    for (const column of ["servers ADD COLUMN metric_tail TEXT", "servers ADD COLUMN traffic_state TEXT",
      "servers ADD COLUMN forest_state TEXT", "metrics ADD COLUMN prior_samples TEXT"]) {
      try {
        hub.sql.exec("ALTER TABLE " + column);
      } catch (e) {
        if (!/duplicate column name/i.test(e.message)) throw e;
      }
    }
  }

  pending(id) {
    return this.hub.agentSocket(id)?.deserializeAttachment()?.metric_point;
  }

  trafficStateFor(row) {
    const cached = this.last.get(row.id);
    if (cached) return cached.traffic;
    const att = this.hub.agentSocket(row.id)?.deserializeAttachment();
    return updateMeter(trafficState(row), att?.traffic_point);
  }

  // publicServer receives the fresh row on every renewal edit. Refresh the
  // cached calendar then, without looking it up on incoming metrics frames.
  traffic(row, now = Date.now()) {
    const cached = this.last.get(row.id);
    const purchase = purchaseDate(row);
    if (cached) cached.purchase = purchase;
    return meterSummary(this.trafficStateFor(row), purchase, now);
  }

  dailyTraffic(row, now) {
    return dailyMeter(this.trafficStateFor(row), now);
  }

  trafficFor(id, now = Date.now()) {
    const cached = this.last.get(id);
    return meterSummary(cached?.traffic, cached?.purchase, now);
  }

  changeTraffic(id, state, settings, now) {
    const next = this.hub.ctx.storage.transactionSync(() =>
      switchMeter(this.hub.sql, id, state, settings, now));
    const cached = this.last.get(id);
    if (cached) cached.traffic = next;
  }

  latest(row) {
    const point = this.pending(row.id);
    if (point) return unpack(point);
    if (row.metric_tail) return unpack(JSON.parse(row.metric_tail).at(-1));
    return (
      this.hub.sql
        .exec("SELECT " + COLUMNS + " FROM metrics WHERE server_id = ? ORDER BY ts DESC LIMIT 1", row.id)
        .toArray()[0] || null
    );
  }

  remove(id) {
    this.hub.sql.exec("DELETE FROM traffic_profiles WHERE server_id = ?", id);
    this.hub.sql.exec("DELETE FROM metrics WHERE server_id = ?", id);
    this.last.delete(id);
    this.growth.delete(id);
    this.overviewCache = null;
  }

  // A close callback can run after the replacement hello, or after error.
  // Never append the same sample twice or resurrect a deleted node.
  flush(att) {
    const point = att?.metric_point;
    if (!att) return;
    const id = att.server_id;
    const context = this.growth.get(id);
    this.growth.delete(id);
    const seen = Math.abs(att.tree?.[1] ?? 0);
    if (!point) {
      // Close/replacement can occur between two 30 s history samples.
      if (att.tree) this.hub.sql.exec(
        "UPDATE servers SET last_seen=?, forest_state=json_set(COALESCE(forest_state,'{}'),'$.ms',?) " +
        "WHERE id=? AND COALESCE(last_seen,0)<?", seen, att.tree[0], id, seen);
      return;
    }
    const cached = this.last.get(id);
    const row = (!cached && att.traffic_point || !context && att.tree) &&
      this.hub.sql.exec("SELECT traffic_state, " + FOREST_FIELDS + " FROM servers WHERE id = ?", id).toArray()[0];
    const baseline = cached ? cached.traffic : att.traffic_point && trafficState(row);
    const forest = att.tree ? forestCheckpoint(context || forestContext(row, point), att.tree) : null;
    const traffic = updateMeter(baseline, att.traffic_point);
    this.hub.sql.exec(
      "UPDATE servers SET last_seen = MAX(COALESCE(last_seen,0), ?), " +
      "traffic_state = COALESCE(?, traffic_state), forest_state = COALESCE(?, forest_state), " +
      "metric_tail = json_insert(COALESCE(metric_tail,'[]'), '$[#]', json(?)) " +
      "WHERE id = ? AND COALESCE(json_extract(metric_tail,'$[#-1][0]'),0) < ?",
      Math.max(point[0], seen), traffic ? JSON.stringify(traffic) : null, forest, JSON.stringify(point), id, point[0],
    );
    this.last.delete(id);
  }

  store(id, now, data, ws = null, raw = data, alert = false) {
    const { sql, ctx } = this.hub;
    const att = ws?.deserializeAttachment();
    const pending = att?.metric_point;
    const grace = att?.adaptive ? 1500 : 0;
    const early = att?.metric_due && now < att.metric_due - grace;
    let cached = this.last.get(id);
    let row;
    if (!cached && !early) {
      row = sql.exec("SELECT metric_tail, traffic_state, renewal_plan" + (att ? ", " + FOREST_FIELDS : "") +
        " FROM servers WHERE id = ?", id).toArray()[0];
      if (!row) return;
      const ts = pending?.[0] ?? (row.metric_tail
        ? JSON.parse(row.metric_tail).at(-1)[0]
        : (sql.exec("SELECT MAX(ts) AS ts FROM metrics WHERE server_id = ? AND ts <= ?", id, now).toArray()[0]
            ?.ts ?? 0));
      cached = { ts, traffic: updateMeter(trafficState(row), att?.traffic_point), purchase: purchaseDate(row) };
      this.last.set(id, cached);
    }
    // A slightly faster network must not discard every other idle sample.
    // Anchor the deadline to the previous slot to avoid cumulative drift.
    const last = pending?.[0] ?? cached?.ts;
    const deadline = att?.metric_due ?? last + INTERVAL;
    const sampled = !early && (!last || now >= deadline - grace);
    let context = this.growth.get(id);
    if (att) {
      if (!context) {
        row ??= sql.exec("SELECT " + FOREST_FIELDS + " FROM servers WHERE id = ?", id).toArray()[0];
        if (!row) return;
        context = forestContext(row, pending);
        this.growth.set(id, context);
      }
      att.tree = advanceForest(context, att.tree, now, data, sampled, alert);
      if (!sampled) ws.serializeAttachment(att);
    }
    if (!sampled) return;

    const point = pack(now, data);
    const counters = meterSample(now, raw, cached.traffic);
    const traffic = updateMeter(cached.traffic, counters);
    const next = { ts: now, traffic, purchase: cached.purchase };
    const rotateBlock = Math.floor(last / BLOCK) !== Math.floor(now / BLOCK);
    if (att) {
      // Keep the latest live score reproducible after hibernation without
      // widening the seven-day history or adding a storage write.
      const {swap_used,swap_total,iowait_pct,steal_pct,cpu_psi,mem_psi,io_psi} = data;
      att.health_sample = {ts:now,swap_used,swap_total,iowait_pct,steal_pct,cpu_psi,mem_psi,io_psi};
      // A late frame must not move the next deadline past an on-time
      // sample. Only start a new schedule after a substantial gap.
      const anchored = att.adaptive && now - deadline < INTERVAL / 2;
      att.metric_due = (anchored ? deadline : now) + INTERVAL;
      if (!pending && !rotateBlock) {
        att.metric_point = point;
        if (counters) att.traffic_point = counters;
        ws.serializeAttachment(att);
        this.last.set(id, next);
        return true;
      }
    }
    // Rotate at UTC boundaries, even after a gap. The previous block is
    // indexed by its newest ts so a range query never misses a partial block.
    const encoded = traffic ? JSON.stringify(traffic) : null;
    const forest = att ? forestCheckpoint(context, att.tree) : null;
    if (rotateBlock) {
      const rotate = () => {
        if (last >= now - RETENTION) {
          const old = sql.exec("SELECT metric_tail FROM servers WHERE id = ?", id).toArray()[0]?.metric_tail;
          // During migration the previous sample may be a standalone row.
          // The socket's first pending point then has no durable tail yet.
          if (old || pending) {
            const prior = old ? JSON.parse(old) : [];
            if (pending) prior.push(pending);
            const end = prior.pop();
            sql.exec(
              "INSERT INTO metrics (server_id, " +
                COLUMNS +
                ", prior_samples) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
              id,
              ...end,
              prior.length ? JSON.stringify(prior) : null,
            );
          }
        }
        sql.exec(
          "UPDATE servers SET last_seen = ?, traffic_state = ?, forest_state = COALESCE(?,forest_state), metric_tail = ? WHERE id = ?",
          now,
          encoded, forest,
          JSON.stringify([point]),
          id,
        );
      };
      ctx.storage.transactionSync(rotate);
    } else if (pending) {
      sql.exec(
        "UPDATE servers SET last_seen = ?, traffic_state = ?, forest_state = COALESCE(?,forest_state), metric_tail = json_insert(COALESCE(metric_tail,'[]'), " +
          "'$[#]', json(?), '$[#]', json(?)) WHERE id = ?",
        now, encoded, forest, JSON.stringify(pending), JSON.stringify(point), id,
      );
    } else {
      sql.exec(
        "UPDATE servers SET last_seen = ?, traffic_state = ?, forest_state = COALESCE(?,forest_state), metric_tail = json_insert(COALESCE(metric_tail,'[]'), '$[#]', json(?)) WHERE id = ?",
        now, encoded, forest,
        JSON.stringify(point),
        id,
      );
    }
    if (att) {
      delete att.metric_point;
      delete att.traffic_point;
      ws.serializeAttachment(att);
    }
    this.last.set(id, next);
    if (this.overviewCache && !this.overviewCache.points.length) this.overviewCache = null;

    this.nextPurge ??= this.hub.getSetting("next_metrics_purge", 0);
    if (now >= this.nextPurge) {
      sql.exec("DELETE FROM traffic_profiles WHERE last_ts < ?", now - 32 * DAY);
      sql.exec("DELETE FROM metrics WHERE server_id IN (SELECT id FROM servers) AND ts < ?", now - RETENTION);
      // A disconnected node may never rotate its final block.
      sql.exec(
        "UPDATE servers SET metric_tail = NULL WHERE metric_tail IS NOT NULL AND json_extract(metric_tail,'$[#-1][0]') < ?",
        now - RETENTION,
      );
      this.nextPurge = now + 3_600_000;
      this.hub.setSetting("next_metrics_purge", this.nextPurge);
    }
    return true;
  }

  // Read only indexed blocks in range. Filter the first block's individual
  // timestamps too, and never synthesize points during an outage.
  *samples(row, since, until) {
    // A block ending beyond "until" can still include that minute.
    const endOfBlock = (Math.floor(until / BLOCK) + 1) * BLOCK - 1;
    const rows = this.hub.sql
      .exec(
        "SELECT " +
          COLUMNS +
          ", prior_samples FROM metrics " +
          "WHERE server_id = ? AND ts >= ? AND ts <= ? ORDER BY ts",
        row.id,
        since,
        endOfBlock,
      )
      .toArray();
    for (const { prior_samples, ...end } of rows) {
      if (prior_samples) {
        for (const point of JSON.parse(prior_samples))
          if (point[0] >= since && point[0] <= until) yield unpack(point);
      }
      if (end.ts <= until) yield end;
    }
    if (row.metric_tail) {
      for (const point of JSON.parse(row.metric_tail)) {
        if (point[0] >= since && point[0] <= until) yield unpack(point);
      }
    }
    const pending = this.pending(row.id);
    if (pending && pending[0] >= since && pending[0] <= until) yield unpack(pending);
  }

  history(row, hours, now = Date.now()) {
    // Bound the query by time, not row count. Seven days at 30s can
    // contain 20,161 points including both endpoints, even before packing.
    const since = now - Math.min(RETENTION, hours * 3_600_000);
    const points = Array.from(this.samples(row, since, now));
    return { server_id: row.id, hours, points };
  }

  overview(now) {
    const cache = this.overviewCache;
    if (cache && now >= cache.now && now - cache.now < 300_000) return cache;
    const since = now - DAY;
    // A rolling window changes at both ends. Retain only complete minutes
    // and re-read the partial first and last minutes, even across a gap.
    const minute = (t) => Math.floor(t / 60_000) * 60_000;
    const from = cache && cache.now > since && cache.now <= now ? minute(cache.now) : since;
    const points = cache?.points.filter((p) => p.ts > minute(since) && p.ts < from) || [];
    const totals = new Map();
    const rows = this.hub.sql.exec("SELECT id, metric_tail FROM servers").toArray();
    for (const row of rows) {
      const buckets = new Map();
      const accumulate = (start, end) => {
        for (const p of this.samples(row, start, end)) {
          const ts = minute(p.ts);
          let b = buckets.get(ts);
          if (!b) {
            b = { n: 0, cpu: 0, c: 0, mem: 0, m: 0, rx: 0, tx: 0 };
            buckets.set(ts, b);
          }
          b.n++;
          if (Number.isFinite(p.cpu_pct)) {
            b.cpu += p.cpu_pct;
            b.c++;
          }
          if (p.mem_total && Number.isFinite(p.mem_used)) {
            b.mem += (p.mem_used * 100) / p.mem_total;
            b.m++;
          }
          b.rx += Math.max(0, p.net_rx_bps);
          b.tx += Math.max(0, p.net_tx_bps);
        }
      };
      if (minute(from) > minute(since)) accumulate(since, minute(since) + 59_999);
      accumulate(Math.max(from, since), now);
      for (const [ts, b] of buckets) {
        let t = totals.get(ts);
        if (!t) {
          t = { ts, reporting: 0, cpu: 0, c: 0, mem: 0, m: 0, rx: 0, tx: 0, bytes: 0 };
          totals.set(ts, t);
        }
        t.reporting++;
        if (b.c) {
          t.cpu += b.cpu / b.c;
          t.c++;
        }
        if (b.m) {
          t.mem += b.mem / b.m;
          t.m++;
        }
        t.rx += b.rx / b.n;
        t.tx += b.tx / b.n;
        t.bytes += (b.rx + b.tx) * (INTERVAL / 1000);
      }
    }
    for (const t of totals.values())
      points.push({
        ts: t.ts,
        reporting: t.reporting,
        cpu: t.c ? Math.round((t.cpu / t.c) * 10) / 10 : null,
        mem: t.m ? Math.round((t.mem / t.m) * 10) / 10 : null,
        rx: Math.round(t.rx),
        tx: Math.round(t.tx),
        bytes: Math.round(t.bytes),
      });
    points.sort((a, b) => a.ts - b.ts);
    return (this.overviewCache = { now, points });
  }
}
