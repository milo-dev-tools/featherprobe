// The newest partial block lives in the same SQLite row as last_seen. Every
// accepted 30s sample is durable immediately, including across DO eviction.
// Completed blocks keep their final sample in the original indexed columns.
// Old, single-sample rows therefore need no backfill or index rebuild.
const INTERVAL = 30_000;
const BLOCK = 10 * 60_000;
const DAY = 86_400_000;
const RETENTION = 7 * DAY;
const COLUMNS =
  "ts, cpu_pct, mem_used, mem_total, disk_used, disk_total, net_rx_bps, net_tx_bps, load1, latency_ms";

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
    for (const column of ["servers ADD COLUMN metric_tail TEXT", "metrics ADD COLUMN prior_samples TEXT"]) {
      try {
        hub.sql.exec("ALTER TABLE " + column);
      } catch (e) {
        if (!/duplicate column name/i.test(e.message)) throw e;
      }
    }
  }

  latest(row) {
    if (row.metric_tail) return unpack(JSON.parse(row.metric_tail).at(-1));
    return (
      this.hub.sql
        .exec("SELECT " + COLUMNS + " FROM metrics WHERE server_id = ? ORDER BY ts DESC LIMIT 1", row.id)
        .toArray()[0] || null
    );
  }

  remove(id) {
    this.hub.sql.exec("DELETE FROM metrics WHERE server_id = ?", id);
    this.last.delete(id);
    this.overviewCache = null;
  }

  store(id, now, data) {
    const { sql, ctx } = this.hub;
    let last = this.last.get(id);
    if (last === undefined) {
      const row = sql.exec("SELECT metric_tail FROM servers WHERE id = ?", id).toArray()[0];
      if (!row) return;
      last = row.metric_tail
        ? JSON.parse(row.metric_tail).at(-1)[0]
        : (sql.exec("SELECT MAX(ts) AS ts FROM metrics WHERE server_id = ? AND ts <= ?", id, now).toArray()[0]
            ?.ts ?? 0);
      this.last.set(id, last);
    }
    if (last && now - last < INTERVAL) return;

    const point = pack(now, data);
    // Rotate at UTC boundaries, even after a gap. The previous block is
    // indexed by its newest ts so a range query never misses a partial block.
    if (Math.floor(last / BLOCK) !== Math.floor(now / BLOCK)) {
      const rotate = () => {
        if (last >= now - RETENTION) {
          const old = sql.exec("SELECT metric_tail FROM servers WHERE id = ?", id).toArray()[0]?.metric_tail;
          if (old) {
            const prior = JSON.parse(old);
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
          "UPDATE servers SET last_seen = ?, metric_tail = ? WHERE id = ?",
          now,
          JSON.stringify([point]),
          id,
        );
      };
      ctx.storage.transactionSync(rotate);
    } else {
      sql.exec(
        "UPDATE servers SET last_seen = ?, metric_tail = json_insert(COALESCE(metric_tail,'[]'), '$[#]', json(?)) WHERE id = ?",
        now,
        JSON.stringify(point),
        id,
      );
    }
    this.last.set(id, now);
    if (this.overviewCache && !this.overviewCache.points.length) this.overviewCache = null;

    this.nextPurge ??= this.hub.getSetting("next_metrics_purge", 0);
    if (now >= this.nextPurge) {
      sql.exec("DELETE FROM metrics WHERE server_id IN (SELECT id FROM servers) AND ts < ?", now - RETENTION);
      // A disconnected node may never rotate its final block.
      sql.exec(
        "UPDATE servers SET metric_tail = NULL WHERE metric_tail IS NOT NULL AND json_extract(metric_tail,'$[#-1][0]') < ?",
        now - RETENTION,
      );
      this.nextPurge = now + 3_600_000;
      this.hub.setSetting("next_metrics_purge", this.nextPurge);
    }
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
          "WHERE server_id = ? AND ts >= ? AND ts <= ? ORDER BY ts LIMIT 10000",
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
  }

  history(row, hours, now) {
    const points = [];
    for (const point of this.samples(row, now - hours * 3_600_000, now)) {
      points.push(point);
      if (points.length === 10000) break;
    }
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
            b = { n: 0, cpu: 0, mem: 0, m: 0, rx: 0, tx: 0 };
            buckets.set(ts, b);
          }
          b.n++;
          b.cpu += p.cpu_pct;
          if (p.mem_total) {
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
          t = { ts, reporting: 0, cpu: 0, mem: 0, m: 0, rx: 0, tx: 0, bytes: 0 };
          totals.set(ts, t);
        }
        t.reporting++;
        t.cpu += b.cpu / b.n;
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
        cpu: Math.round((t.cpu / t.reporting) * 10) / 10,
        mem: t.m ? Math.round((t.mem / t.m) * 10) / 10 : null,
        rx: Math.round(t.rx),
        tx: Math.round(t.tx),
        bytes: Math.round(t.bytes),
      });
    points.sort((a, b) => a.ts - b.ts);
    return (this.overviewCache = { now, points });
  }
}
