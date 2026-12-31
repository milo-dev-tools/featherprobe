import { evaluateHealth } from "../public/health.js";
import { summarizeHealth } from "./health-history.js";

// Idle agents send once every 30 s. Leave room for scheduling jitter but
// never turn a long silence, a new connection or an Agent clock into uptime.
const MAX_GAP = 60_000;

export function forestStatus(row, alert, score, now, point) {
  const age = now - point?.[1];
  return {
    stable_seconds: forestSeconds(row, point),
    growing: !!(!alert && score >= 80 && point?.[1] > 0 && age >= 0 && age <= MAX_GAP),
  };
}

function forestSeconds(row, point) {
  return Math.floor((point?.[0] ?? (row.forest_state && JSON.parse(row.forest_state).ms) ?? 0) / 1000);
}

// Keep just the rolling RTT window alongside the accumulated time. The
// history query for a viewer must never run on every idle wake-up. Reuse
// reconnect intervals from HealthHistory and its exact scoring algorithm.
export function forestContext(row, pending) {
  const saved = row?.forest_state ? JSON.parse(row.forest_state) : {};
  const health = row?.health_history ? JSON.parse(row.health_history) : {};
  const rtt = saved.rtt ?? [];
  if (pending && pending[0] > (rtt.at(-1)?.[0] ?? 0)) rtt.push([pending[0], pending[9]]);
  return { first: health.first ?? saved.first ?? pending?.[0], gaps: health.gaps ?? [],
    rtt, cpu_cores: row?.cpu_cores, ms: saved.ms ?? 0 };
}

export function forestCheckpoint(context, point) {
  return JSON.stringify({ms: point[0], first: context.first, rtt: context.rtt});
}

// The socket holds [total ms, receipt ms]. A negative receipt marks a
// pause. Only this socket owns a baseline, never a replacement connection.
export function advanceForest(context, previous, now, data, sampled, alert) {
  const [total, last] = previous ?? [context.ms, 0];
  if (now < Math.abs(last)) return [total, -Math.abs(last)];
  context.first ??= now;
  if (sampled && now > (context.rtt.at(-1)?.[0] ?? 0)) context.rtt.push([now, data.latency_ms]);
  const history = summarizeHealth(context, now);
  // Old stability data alone must not make an empty frame count.
  if (alert || !(Number.isFinite(data.cpu_pct) || data.mem_total > 0 && data.mem_used != null ||
    data.disk_total > 0 && data.disk_used != null)) return [total, -now];
  const score = evaluateHealth({ online: true, latest: data,
    hello: {cpu_cores: context.cpu_cores}, health_history: history }).score;
  if (score == null || score < 80) return [total, -now];
  const delta = now - last;
  return [total + (last > 0 && delta <= MAX_GAP ? delta : 0), now];
}
