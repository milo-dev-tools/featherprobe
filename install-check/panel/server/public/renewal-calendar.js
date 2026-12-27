export const CURRENCIES = [
  "CNY", "USD", "EUR", "HKD", "TWD", "JPY", "SGD", "GBP", "CAD", "AUD", "KRW", "INR", "TRY", "BRL",
];
export const AMOUNT_PATTERN = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/;

// Date-only values use UTC arithmetic so the browser and the Worker agree.
const DAY = 86_400_000;
const BEIJING = 8 * 3_600_000;
const MIN = Date.UTC(2000, 0, 1);
const MAX = Date.UTC(10000, 0, 1);

function iso(ms) {
  return ms >= MIN && ms < MAX ? new Date(ms).toISOString().slice(0, 10) : null;
}

export function validRenewalDate(date) {
  return typeof date === "string" && /^[2-9]\d{3}-\d{2}-\d{2}$/.test(date) &&
    iso(Date.parse(date)) === date;
}

export function beijingDate(ms = Date.now()) {
  return Number.isFinite(ms) ? iso(ms + BEIJING) : null;
}

export function shiftMonths(date, months, anchor = date) {
  if (!validRenewalDate(date) || !validRenewalDate(anchor) || !Number.isSafeInteger(months)) return null;
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7)) - 1 + months;
  const last = new Date(Date.UTC(year, month + 1, 0));
  last.setUTCDate(Math.min(Number(anchor.slice(8)), last.getUTCDate()));
  return iso(last.getTime());
}

function monthIndex(date) {
  return Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7));
}

// Advance at least one period. A corrected invoice date determines the next
// billing month, while the purchase day survives short months and leap years.
export function advanceDue(plan, due, reference = null) {
  const { purchase_date, unit, interval } = plan ?? {};
  if (!validRenewalDate(purchase_date) || !validRenewalDate(due) || due < purchase_date ||
      !Number.isSafeInteger(interval) || interval < 1 ||
      (reference !== null && !validRenewalDate(reference))) return null;
  const target = reference ?? due;
  if (unit === "day") {
    const start = Date.parse(due);
    const period = interval * DAY;
    const count = Math.max(1, Math.ceil((Date.parse(target) - start) / period));
    return iso(start + count * period);
  }
  if (unit !== "month") return null;
  // Jump directly to the first eligible month. Only that month's day can
  // still fall short of the target, so at most one further step is needed.
  const count = Math.max(1, Math.ceil((monthIndex(target) - monthIndex(due)) / interval));
  const next = shiftMonths(due, count * interval, purchase_date);
  return next && next < target ? shiftMonths(due, (count + 1) * interval, purchase_date) : next;
}

export function dueOnOrAfter(plan, reference = beijingDate()) {
  return validRenewalDate(reference) ? advanceDue(plan, plan?.purchase_date, reference) : null;
}
