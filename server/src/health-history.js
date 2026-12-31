const DAY = 86_400_000;
const RECENT = 600_000;

// Only the Hub's receipt clock is authoritative. The first retained point
// may be inside a packed block, in the tail, or still on a live socket.
export class HealthHistory {
  constructor(hub) {
    this.hub = hub;
    this.cache = new Map();
    try { hub.sql.exec("ALTER TABLE servers ADD COLUMN health_history TEXT"); }
    catch (e) { if (!/duplicate column name/i.test(e.message)) throw e; }
  }

  state(row, now) {
    const saved = row.health_history ? JSON.parse(row.health_history) : {};
    if (!saved.first) {
      const oldest = this.hub.sql.exec(
        "SELECT COALESCE(json_extract(prior_samples,'$[0][0]'),ts) AS first " +
        "FROM metrics WHERE server_id=? ORDER BY ts LIMIT 1", row.id,
      ).toArray()[0];
      saved.first = oldest?.first ?? (row.metric_tail && JSON.parse(row.metric_tail)[0]?.[0])
        ?? this.hub.metrics.pending(row.id)?.[0] ?? null;
    }
    // Seed an existing installation once. The shared 200-alert list may
    // subsequently roll over without losing this node's reconnect intervals.
    saved.gaps ??= row.last_seen ? this.hub.sql.exec(
      "SELECT started_at, recovered_at FROM alert_events WHERE server_id=? " +
      "AND type='offline' AND status='recovered' AND recovered_at>? ORDER BY started_at",
      row.id, now - DAY,
    ).toArray().map(r => [r.started_at, r.recovered_at]) : [];
    return saved;
  }

  // Piggyback on the existing connection write, even if notifications are
  // disabled or an alarm has not run yet. A live socket replacement is not
  // an outage. A never-sampled server does not earn uptime before installation.
  reconnect(row, now, replacing) {
    this.cache.delete(row.id);
    const state = this.state(row, now);
    state.gaps = state.gaps.filter(([,end]) => end > now - DAY);
    const last = Math.max(row.last_seen || 0, this.hub.latest.get(row.id)?.receivedAt || 0);
    if (!replacing && state.first && last && now - last >= this.hub.offlineDelayMs())
      state.gaps.push([last, now]);
    // Even a custom sub-minute grace period cannot create an unbounded row.
    if (state.gaps.length > 1440) {
      state.gaps = state.gaps.slice(-1440);
      state.first = state.gaps[0][0];
    }
    return JSON.stringify(state);
  }

  summary(row, now) {
    let state = this.cache.get(row.id);
    if (!state) {
      state = this.state(row, now);
      state.rtt = Array.from(this.hub.metrics.samples(row, now - RECENT, now), p => [p.ts,p.latency_ms]);
      this.cache.set(row.id, state);
    }
    return summarizeHealth(state, now);
  }

  sampled(id, now, latency) {
    const state = this.cache.get(id);
    if (!state) {
      if (!this.hub.ctx.getWebSockets("browser").length) return;
      const row = this.hub.serverRow(id);
      return row ? this.summary(row, now) : undefined;
    }
    state.first ??= now;
    state.rtt.push([now, latency]);
    return summarizeHealth(state, now);
  }
}

export function summarizeHealth(state, now) {
  const since = Math.max(state.first ?? now, now - DAY);
  const observed_ms = Math.max(0, now - since);
  let cursor = since, offline_ms = 0, outages = 0;
  for (const [start,end] of state.gaps) {
    const from = Math.max(start,cursor), to = Math.min(end,now);
    if (from >= to) continue;
    offline_ms += to - from;
    if (!outages || start > cursor) outages++;
    cursor = to;
  }
  // Don't compare RTTs across an outage or across a missing latency probe.
  const points = state.rtt;
  const cutoff = Math.max(cursor, now - RECENT);
  while (points.length && points[0][0] < cutoff) points.shift();
  let count = 0, total = 0;
  for (let i = 0; i < points.length; i++) {
    const [ts,rtt] = points[i];
    if (!(rtt > 0) || !i || ts - points[i-1][0] > 60_000) {
      count = total = 0;
    } else if (points[i-1][1] > 0) {
      total += Math.abs(rtt - points[i-1][1]);
      count++;
    }
  }
  return {observed_ms, offline_ms, outages, jitter_ms:count >= 2 ? Math.round(total * 10 / count) / 10 : null};
}
