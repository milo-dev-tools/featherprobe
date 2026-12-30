import { shiftMonths, validRenewalDate } from "../public/renewal-calendar.js";

const DAY = 86_400_000;
const MAX_SPLIT = 120_000;
export const DEFAULT_OFFSET = 480;
const dateAt = (now, offset) => new Date(now + offset * 60_000).toISOString().slice(0, 10);
const midnight = (date, offset) => Date.parse(date) - offset * 60_000;
const counter = value => Number.isSafeInteger(value) && value >= 0;

export function purchaseDate(row) {
  const date = row.renewal_plan && JSON.parse(row.renewal_plan)?.purchase_date;
  return validRenewalDate(date) ? date : null;
}

// Only the day-of-month anchor is shared with renewals. Changing the
// provider's fixed UTC offset must never move a renewal reminder.
export function trafficCycle(now, purchase, offset = DEFAULT_OFFSET) {
  const today = dateAt(now, offset);
  const anchor = purchase || "2000-01-01";
  const due = shiftMonths(today, 0, anchor);
  const start_date = due <= today ? due : shiftMonths(today, -1, anchor);
  return {
    start_date,
    next_date: shiftMonths(start_date, 1, anchor),
    purchase_day: purchase ? Number(purchase.slice(8)) : null,
  };
}

// Keep the raw counters only on the pending socket and in the latest
// baseline. Never derive consumption by integrating sampled bit rates.
export function trafficPoint(now, { net_rx_total: rx, net_tx_total: tx, uptime_sec: up }) {
  // A failed /proc/net/dev read can yield a pair of zeroes even at startup.
  if (!counter(rx) || !counter(tx) || (!rx && !tx)) return null;
  return [now, rx, tx, counter(up) && up ? up : null];
}

// One entry per settlement day: [midnight, received, sent, first observation,
// incomplete, optional closing data]. The first five fields retain the
// billing totals. Return a new state so a failed SQL transaction is safe to retry.
export function recordTraffic(state, point, offset = DEFAULT_OFFSET, resume = false) {
  if (!point) return state;
  const [now, rx, tx, up] = point;
  const day = midnight(dateAt(now, offset), offset);
  if (!state) return { point, days: [[day, 0, 0, now, false]] };
  const [last, oldRx, oldTx, oldUp] = state.point;
  if (now <= last) return state;
  if (resume) {
    // The interface was missing or this ledger was inactive. A same-named
    // replacement can have arbitrary lifetime counters. Never bridge the gap.
    const days = state.days.slice();
    const [previous, rx, tx, since] = days.pop();
    if (previous === day) {
      days.push([day, rx, tx, since === last ? now : since, true]);
    } else {
      days.push([previous, rx, tx, since, true, [last]], [day, 0, 0, now, true]);
      while (days[0][0] < day - 31 * DAY) days.shift();
    }
    return { point, days };
  }
  // A host can reboot early in a long outage and have *more* uptime by
  // reconnect. In that case the new boot still postdates our last sample.
  const elapsed = now - last;
  const reboot = up !== null && ((oldUp !== null && up < oldUp) ||
    (elapsed > MAX_SPLIT && elapsed > (up + 5) * 1000));
  // A transient zero on one interface must not cause its entire lifetime
  // value to be billed again on the next good sample.
  if (!reboot && ((!rx && oldRx) || (!tx && oldTx))) return state;
  const reset = reboot || rx < oldRx || tx < oldTx;
  // These totals span all interfaces. Removing a virtual NIC can lower
  // the sum without a reboot. Never charge the remaining NICs' lifetime
  // bytes a second time. Resume that direction from the lower baseline.
  const dr = reboot ? rx : Math.max(0, rx - oldRx);
  const dt = reboot ? tx : Math.max(0, tx - oldTx);
  const days = state.days.slice();
  const [previous, received, sent, since, incomplete] = days.pop();
  if (day === previous) {
    days.push([day, received + dr, sent + dt, since, incomplete || reset]);
  } else {
    // Divide a normal sample straddling midnight by elapsed time. After a
    // long outage retain the unsplittable delta only if the cycle includes
    // both observations. Never charge the new month for a prior month's gap.
    const from = reboot ? Math.max(last, now - up * 1000) : last;
    const gap = day > from && now - from > MAX_SPLIT;
    const fraction = from >= day ? 1 : gap ? 0 : (now - day) / (now - from);
    const r = Math.round(dr * fraction), t = Math.round(dt * fraction);
    // A closed row has [] for a regular boundary, or [observed until,
    // cycle-only RX, cycle-only TX] for an outage. The latter bytes cannot
    // be assigned to a single day, even when the billing cycle covers both.
    let close = [];
    if (gap || from >= day || previous + DAY !== day) close = [last, dr - r, dt - t];
    else if (reset) close = [day]; // Split succeeded but the old counter was lost.
    days.push([previous, received + dr - r, sent + dt - t, since, incomplete, close]);
    days.push([day, r, t, gap ? now : Math.max(day, from), gap || reset]);
    while (days[0][0] < day - 31 * DAY) days.shift();
  }
  return { point, days };
}

// Keep the seven calendar dates stable across missing days, even when the
// current billing cycle has no samples yet. No measured interval means no
// reading, whereas two unchanged counters measure a real zero.
export function trafficDays(state, now, offset = DEFAULT_OFFSET) {
  const today = midnight(dateAt(now, offset), offset);
  const days = state?.days ?? [];
  return Array.from({ length: 7 }, (_, age) => {
    const day = today - age * DAY;
    const date = dateAt(day, offset);
    const missing = { date, rx_bytes: null, tx_bytes: null, total_bytes: null, partial: false };
    const i = days.findIndex(([start]) => start === day);
    if (i < 0) return missing;
    const [, rx, tx, since, incomplete, close] = days[i];
    const next = days[i + 1];
    // Legacy rows folded long cross-midnight gaps into the earlier day.
    // A successor that began after midnight could indicate such a gap.
    // A reset later in the next day alone does not taint the previous day.
    if (!close && next && (next[0] !== day + DAY || next[3] > next[0])) return missing;
    const [until = next ? day + DAY : state.point[0], excludedRx = 0, excludedTx = 0] = close ?? [];
    if (until <= since) return missing;
    const rx_bytes = rx - excludedRx, tx_bytes = tx - excludedTx;
    const partial = incomplete || !!close?.length || since > day ||
      (age ? until < day + DAY : now - until > MAX_SPLIT);
    return { date, rx_bytes, tx_bytes, total_bytes: rx_bytes + tx_bytes, partial };
  });
}

export function trafficSummary(state, purchase, now, offset = DEFAULT_OFFSET) {
  if (!state) return null;
  const cycle = trafficCycle(now, purchase, offset);
  const start = midnight(cycle.start_date, offset);
  const updated_at = state.point[0];
  if (updated_at < start) return null;
  const days = state.days.filter(([day]) => day >= start);
  const observed_since = days[0][3];
  let rx_bytes = 0, tx_bytes = 0;
  let partial = observed_since > start || now - updated_at > MAX_SPLIT;
  for (const [, rx, tx, , incomplete] of days) {
    rx_bytes += rx;
    tx_bytes += tx;
    partial ||= incomplete;
  }
  return { ...cycle, rx_bytes, tx_bytes, total_bytes: rx_bytes + tx_bytes, observed_since, updated_at, partial };
}
