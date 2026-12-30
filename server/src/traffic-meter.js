// The original {point,days} ledger continues to count all non-loopback
// traffic in UTC+08. A selected NIC/offset gets an independent baseline.
// Only its current ledger shares the regular 30s sample and SQLite writes.
import { DEFAULT_OFFSET, recordTraffic, trafficDays, trafficPoint, trafficSummary } from "./traffic.js";

const validName = name => typeof name === "string" && /^[a-zA-Z0-9_.-]{1,15}$/.test(name) &&
  name !== "lo" && name !== "." && name !== "..";
const validCounter = n => Number.isSafeInteger(n) && n >= 0;
const namesOf = state => state?.names ? state.names.split(",") : [];
const defaultLedger = state => state?.point ? state : null;
const currentLedger = state => state?.custom ? state.custom.ledger : defaultLedger(state);

export function trafficSettings(state) {
  return { interface: state?.custom?.interface ?? null, offset_minutes: state?.custom?.offset_minutes ?? DEFAULT_OFFSET };
}

export function validateSettings(body, state) {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 2 ||
      !Number.isInteger(body.offset_minutes) || body.offset_minutes % 15 ||
      body.offset_minutes < -720 || body.offset_minutes > 840 ||
      !(body.interface === null || validName(body.interface))) return "invalid_traffic_settings";
  if (body.interface && !namesOf(state).includes(body.interface) && body.interface !== state?.custom?.interface)
    return "traffic_interface_unavailable";
  return null;
}

// The hibernation attachment has a 2 KiB limit. The compact name list takes
// at most 511 ASCII bytes. Never keep all 32 pairs of lifetime counters.
export function meterSample(now, raw, state) {
  const all = trafficPoint(now, raw);
  const wanted = state?.custom?.interface;
  const entries = raw.net_interfaces;
  if (!all && !Array.isArray(entries) && !wanted) return null;
  const names = new Set();
  let selected;
  if (Array.isArray(entries) && entries.length <= 32) {
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length !== 3) continue;
      const [name, rx, tx] = entry;
      if (!validName(name) || !validCounter(rx) || !validCounter(tx)) continue;
      // Ambiguous identity is not a usable per-interface reading.
      if (names.has(name)) {
        names.clear();
        selected = undefined;
        break;
      }
      names.add(name);
      // An explicitly reported idle NIC can start at zero in both directions.
      if (name === wanted) selected = [rx, tx];
    }
  }
  const list = [...names];
  return { ts: now, all, names: list.join(","), selected,
    route: list.indexOf(raw.net_default_interface), truncated: raw.net_interfaces_truncated === true,
    up: all ? undefined : (validCounter(raw.uptime_sec) && raw.uptime_sec || null) };
}

export function updateMeter(state, sample) {
  if (!sample) return state;
  // A pre-upgrade Agent socket may still hold an old four-number point.
  if (Array.isArray(sample)) sample = { ts: sample[0], all: sample, names: "", route: -1 };
  const { ts, all, names, selected, route, truncated } = sample;
  // Saving a setting persists the old pending point before switching. The
  // pending chart sample still drains normally, including after eviction.
  if (ts <= (state?.sampled_at ?? state?.point?.[0] ?? 0)) return state;
  const base = recordTraffic(defaultLedger(state), all);
  let custom = state?.custom;
  if (custom) {
    const point = custom.interface
      ? selected && [ts, ...selected, all ? all[3] : sample.up]
      : all;
    const ledger = recordTraffic(custom.ledger, point, custom.offset_minutes, custom.paused);
    custom = { ...custom, ledger, paused: !point || ledger?.point[0] !== ts };
  }
  return { ...(base && {point:base.point, days:base.days}), sampled_at:ts, names, route, truncated, custom };
}

export function dailyMeter(state, now) {
  const config = trafficSettings(state);
  const interfaces = namesOf(state);
  const ledger = currentLedger(state);
  const days = trafficDays(ledger, now, config.offset_minutes);
  if (state?.custom?.paused && days[0].total_bytes !== null) days[0].partial = true;
  return { now, updated_at: ledger?.point[0] ?? null, days, ...config, interfaces,
    interfaces_truncated: !!state?.truncated, default_interface: interfaces[state?.route] ?? null };
}

export function meterSummary(state, purchase, now) {
  const config = trafficSettings(state);
  const summary = trafficSummary(currentLedger(state), purchase, now, config.offset_minutes);
  if (!summary || !state.custom) return summary;
  return { ...summary, ...config, partial: summary.partial || !!state.custom.paused };
}

// Inactive configurations are parked outside the hot row. They are
// accessed only on an explicit change, never during ordinary sampling.
export function switchMeter(sql, id, state, settings, now) {
  const previous = state?.custom;
  if (previous?.ledger) {
    sql.exec("INSERT OR REPLACE INTO traffic_profiles(server_id, nic, offset_minutes, last_ts, ledger) VALUES (?,?,?,?,?)",
      id, previous.interface ?? "", previous.offset_minutes, previous.ledger.point[0], JSON.stringify(previous.ledger));
  }
  let custom;
  if (settings.interface || settings.offset_minutes !== DEFAULT_OFFSET) {
    const key = [id, settings.interface ?? "", settings.offset_minutes];
    const saved = sql.exec("SELECT ledger FROM traffic_profiles WHERE server_id=? AND nic=? AND offset_minutes=? AND last_ts>=?",
      ...key, now - 32 * 86_400_000).toArray()[0];
    if (saved) sql.exec("DELETE FROM traffic_profiles WHERE server_id=? AND nic=? AND offset_minutes=?", ...key);
    custom = { ...settings, ledger: saved ? JSON.parse(saved.ledger) : null, paused: true };
  }
  const next = { ...state, custom };
  sql.exec("UPDATE servers SET traffic_state=? WHERE id=?", JSON.stringify(next), id);
  return next;
}
