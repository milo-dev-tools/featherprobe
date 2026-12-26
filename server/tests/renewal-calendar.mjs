import test from "node:test";
import assert from "node:assert/strict";
import {
  advanceDue, beijingDate, dueOnOrAfter, shiftMonths, validRenewalDate, AMOUNT_PATTERN, CURRENCIES,
} from "../public/renewal-calendar.js";

const monthly = { purchase_date: "2025-01-31", unit: "month", interval: 1 };

test("price format keeps decimal strings unambiguous", () => {
  assert.ok(CURRENCIES.includes("CNY") && CURRENCIES.includes("USD"));
  for (const amount of ["0", "0.01", "5.9", "5.99", "999999999.99"]) assert.match(amount, AMOUNT_PATTERN);
  for (const amount of ["", "01", "-1", "2e5", "3.000", "1000000000", "5."]) assert.doesNotMatch(amount, AMOUNT_PATTERN);
});

test("calendar accepts only real ISO dates within the supported range", () => {
  for (const date of ["2000-01-01", "2000-02-29", "9999-12-31"]) assert.ok(validRenewalDate(date));
  for (const date of [null, undefined, "", "1999-12-31", "10000-01-01", "2026-2-28",
    "2100-02-29", "2026-04-31", "2026-03-03T00:00:00Z", ["2020-01-01"], 20200101]) {
    assert.equal(validRenewalDate(date), false);
  }
});

test("Beijing midnight moves the default reference exactly once regardless of viewer timezone", t => {
  const midnight = Date.parse("2025-03-01T00:00:00+08:00");
  assert.equal(beijingDate(midnight - 1), "2025-02-28");
  assert.equal(beijingDate(Date.parse("2025-02-28T08:00:00-08:00")), "2025-03-01");
  const now = t.mock.method(Date, "now", () => midnight - 1);
  assert.equal(dueOnOrAfter(monthly), "2025-02-28");
  now.mock.mockImplementation(() => midnight);
  assert.equal(dueOnOrAfter(monthly), "2025-03-31");
});

test("first invoice is after purchase and an invoice due today stays visible", () => {
  for (const reference of ["2024-12-01", "2025-01-31", "2025-02-28"]) {
    assert.equal(dueOnOrAfter(monthly, reference), "2025-02-28");
  }
  assert.equal(dueOnOrAfter(monthly, "2025-03-31"), "2025-03-31");
  assert.equal(dueOnOrAfter({ ...monthly, interval: 3 }, "2025-05-01"), "2025-07-31");
  assert.equal(dueOnOrAfter({ ...monthly, interval: 36 }, "2031-02-01"), "2034-01-31");
});

test("month-end and leap day recover the purchase day after short months", () => {
  const feb = advanceDue(monthly, "2025-01-31");
  assert.equal(feb, "2025-02-28");
  assert.equal(advanceDue(monthly, feb), "2025-03-31");
  assert.equal(advanceDue(monthly, "2025-04-30"), "2025-05-31");
  assert.equal(shiftMonths("2025-01-31", 3), "2025-04-30");
  const annual = { ...monthly, purchase_date: "2024-02-29", interval: 12 };
  assert.equal(advanceDue(annual, "2024-02-29"), "2025-02-28");
  assert.equal(advanceDue(annual, "2027-02-28"), "2028-02-29");
  assert.equal(advanceDue(annual, "2028-02-29", "2100-02-28"), "2100-02-28");
  assert.equal(dueOnOrAfter(annual, "2100-03-01"), "2101-02-28");
});

test("manual correction changes the period's starting month, retaining the purchase day", () => {
  const quarterly = { ...monthly, interval: 3 };
  assert.equal(advanceDue(quarterly, "2025-05-12"), "2025-08-31");
  assert.equal(advanceDue(quarterly, "2025-05-12", "2027-02-28"), "2027-02-28");
  assert.equal(advanceDue(quarterly, "2025-05-12", "2027-03-01"), "2027-05-31");
  assert.equal(advanceDue({ ...monthly, purchase_date: "2025-01-03" },
    "2025-03-22", "2027-04-04"), "2027-05-03");
});

test("fixed-day cycles use exact days, including long overdue schedules", () => {
  const plan = { purchase_date: "2000-01-01", unit: "day", interval: 30 };
  assert.equal(dueOnOrAfter(plan, "2000-01-01"), "2000-01-31");
  assert.equal(advanceDue(plan, "2024-02-10"), "2024-03-11");
  assert.equal(advanceDue(plan, "2024-02-10", "2024-03-11"), "2024-03-11");
  assert.equal(advanceDue(plan, "2024-02-10", "2024-03-12"), "2024-04-10");
  assert.equal(dueOnOrAfter({ ...plan, interval: 1 }, "9999-12-31"), "9999-12-31");
});

test("impossible schedules never wrap beyond the supported calendar", () => {
  assert.equal(shiftMonths("2000-01-01", -1), null);
  assert.equal(shiftMonths("9999-12-01", 1), null);
  assert.equal(advanceDue(monthly, "9999-12-31"), null);
  assert.equal(advanceDue({ ...monthly, unit: "day" }, "9999-12-31"), null);
  assert.equal(advanceDue(monthly, "2025-01-30"), null);
  assert.equal(advanceDue(monthly, "2025-02-28", "2026-02-29"), null);
  assert.equal(dueOnOrAfter({ ...monthly, interval: 0 }), null);
  assert.equal(dueOnOrAfter(null), null);
});
