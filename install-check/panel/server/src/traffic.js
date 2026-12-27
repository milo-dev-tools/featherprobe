import { beijingDate, shiftMonths, validRenewalDate } from "../public/renewal-calendar.js";

const DAY = 86_400_000;
const MAX_SPLIT = 120_000;
const midnight = date => Date.parse(date + "T00:00:00+08:00");
const counter = value => Number.isSafeInteger(value) && value >= 0;

export function purchaseDate(row) {
  const date = row.renewal_plan && JSON.parse(row.renewal_plan)?.purchase_date;
  return validRenewalDate(date) ? date : null;
}

// Use the same China Standard Time calendar and day clipping as renewals.
// Renewal frequency and manual invoice corrections don't affect traffic.
export function trafficCycle(now, purchase) {
  const today = beijingDate(now);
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

// One entry per Beijing day: [midnight, received, sent, first observation,
// incomplete]. This permits a purchase-day edit without losing the current
// cycle. Return a new state so a failed SQL transaction is safe to retry.
export function recordTraffic(state, point) {
  if (!point) return state;
  const [now, rx, tx, up] = point;
  const day = midnight(beijingDate(now));
  if (!state) return { point, days: [[day, 0, 0, now, false]] };
  const [last, oldRx, oldTx, oldUp] = state.point;
  if (now <= last) return state;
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
    days.push([previous, received + dr - r, sent + dt - t, since, incomplete]);
    days.push([day, r, t, gap ? now : Math.max(day, from), gap || reset]);
    while (days[0][0] < day - 31 * DAY) days.shift();
  }
  return { point, days };
}

export function trafficSummary(state, purchase, now) {
  if (!state) return null;
  const cycle = trafficCycle(now, purchase);
  const start = midnight(cycle.start_date);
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
