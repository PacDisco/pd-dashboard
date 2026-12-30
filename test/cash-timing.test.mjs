// test/cash-timing.test.mjs
//
// Season timing: last year's shape, and early or late payments.
// Run: node test/cash-timing.test.mjs

import assert from "node:assert/strict";
import { buildForecast } from "../cash-forecast/engine.mjs";
import { defaultAssumptions } from "../cash-forecast/model.mjs";
import {
  BASELINE_STUDENTS, BASELINE_SUPPLIERS, DEFAULT_TIMING, monthLeft, seasonCurve,
  summariseStudents, summariseSuppliers, supplierSchedule,
} from "../cash-forecast/timing.mjs";
import { dealRows, readSlot, supplierInputs } from "../netlify/functions/_shared/cash-timing-data.mjs";
import { parseProgramCost, isOpexRecordCurrent } from "../netlify/functions/_shared/cash-opex.mjs";
import { validateAssumptions } from "../netlify/functions/_shared/cash-store.mjs";

const near = (a, b, m, tol = 1) => assert.ok(Math.abs(a - b) <= tol, `${m}: got ${a}, expected ${b}`);
const test = (name, fn) => { fn(); console.log(`✓ ${name}`); };
const sum = (o) => Object.values(o).reduce((s, v) => s + v, 0);

const TODAY = new Date("2026-12-16T00:00:00Z");
const flat = { opening: 0, received: 0, spent: 0, closing: 0 };
const closedMonths = Object.fromEntries(["04","05","06","07","08","09","10","11"].map((m) => [`2026-${m}`, { byCurrency: { NZD: flat, USD: flat } }]));

/** Ten students at 10,000 on one Spring 2027 program, rate 1 so money adds up. */
function model(over = {}) {
  return { ...defaultAssumptions(2026), actualsThroughMonth: "2026-11", planningRateSource: "manual", baseMinimumBuffer: 0,
    fxRates: { NZD: 1, USD: 1 }, timing: structuredClone(DEFAULT_TIMING),
    programs: [{ id: "a", name: "A", season: "Spring", startDate: "2027-02-05", endDate: "2027-04-15", price: 10_000, currency: "USD",
      fixedCost: 50_000, variableCostPerPax: 0, costCurrency: "NZD", paxForecast: 10, active: true }], ...over };
}
const students = (bySeason, byMonth) => ({ collected: { currency: "USD", bySeason, byMonth }, curves: [] });
const row = (f, key) => f.months.find((m) => m.key === key);
const income = (f, from) => f.months.filter((m) => m.key >= from).reduce((s, m) => s + m.revenueIn, 0);

test("starting curves each add to 100%", () => {
  for (const set of [BASELINE_STUDENTS, BASELINE_SUPPLIERS]) for (const [k, c] of Object.entries(set)) {
    near(c.reduce((s, p) => s + p.share, 0), 1, k, 0.0011);
  }
});

test("a payment made after the last closed month is not lost", () => {
  // The bug: 20,000 paid in December lowered the forecast by 20,000.
  const run = (paid, dec) => buildForecast(model({ timingData: { students: students({ "Spring 2027": paid },
    { "Spring 2027": { "2026-11": 60_000, ...(dec ? { "2026-12": dec } : {}) } }) } }), closedMonths, { today: TODAY });
  near(income(run(60_000, 0), "2026-12"), 40_000, "before the December payment");
  near(income(run(80_000, 20_000), "2026-12"), 40_000, "after it");
});

test("students paying early leaves less to come, and paying late moves it later", () => {
  const f = (paid) => buildForecast(model({ timingData: { students: students({ "Spring 2027": paid }, { "Spring 2027": { "2026-11": paid } }) } }), closedMonths, { today: TODAY });
  near(income(f(90_000), "2026-12"), 10_000, "early");
  near(income(f(5_000), "2026-12"), 95_000, "late: all of the rest still arrives before the start");
  const s = f(5_000).timing.students[0];
  assert.ok(s.paid < s.expected, "and it reads as behind");
});

test("a month that has passed keeps only what arrived; the rest rolls forward", () => {
  const jan = new Date("2027-01-10T00:00:00Z");
  const f = buildForecast(model({ timingData: { students: students({ "Spring 2027": 30_000 },
    { "Spring 2027": { "2026-11": 20_000, "2026-12": 10_000 } }) } }), closedMonths, { today: jan });
  near(row(f, "2026-12").revenueIn, 10_000, "December");
  near(row(f, "2027-01").revenueIn + row(f, "2027-02").revenueIn, 70_000, "January and February");
});

test("income unpaid after the season starts is reported, not forecast", () => {
  const f = buildForecast(model({ timingData: { students: students({ "Spring 2027": 70_000 }, { "Spring 2027": { "2026-11": 70_000 } }) } }), closedMonths,
    { today: new Date("2027-03-10T00:00:00Z") });
  near(income(f, "2026-12"), 0, "nothing forecast");
  assert.ok(f.warnings.some((w) => /30,000 USD of the planned income was never paid/.test(w)), f.warnings.join("\n"));
  assert.equal(f.timing.students[0].remaining, 0);
});

test("payments with no date count as already banked", () => {
  const f = buildForecast(model({ timingData: { students: students({ "Spring 2027": 60_000 }, { "Spring 2027": {} }) } }), closedMonths, { today: TODAY });
  near(income(f, "2026-12"), 40_000, "remainder only");
});

test("a season follows the latest earlier year of the same season", () => {
  const curve = (year, share) => ({ season: "Fall", year, points: [{ monthsBefore: 1, share }] });
  const a = { timing: DEFAULT_TIMING, timingData: { students: { curves: [curve(2025, 0.5), curve(2026, 0.6), curve(2027, 0.7)] } } };
  assert.equal(seasonCurve(a, "students", "Fall", 2027).year, 2026);
  assert.equal(seasonCurve(a, "students", "Fall", 2026).year, 2025);
  assert.equal(seasonCurve(a, "students", "Spring", 2027).kind, "baseline");
  const typed = { ...a, timing: { mode: "manual", manual: { students: { Fall: [{ monthsBefore: 2, share: 1 }] } } } };
  assert.equal(seasonCurve(typed, "students", "Fall", 2027).kind, "manual");
});

test("a student year is used only when finished and mostly dated", () => {
  const deal = (year, date) => ({ season: "Fall", year, mini: false, totalPaid: 60_000, payments: [{ amount: 60_000, date }] });
  const s = summariseStudents([deal(2026, "2026-08-10"), deal(2025, null)], "2026-12");
  assert.deepEqual(s.curves.map((c) => c.year), [2026]);
  assert.deepEqual(s.curves[0].points, [{ monthsBefore: 1, share: 1 }]);
  assert.match(s.notUsed[0].reason, /0% of the money has a payment date/);
  assert.equal(summariseStudents([deal(2026, "2026-08-10")], "2026-10").curves.length, 0, "minis start in October");
});

test("minis are measured from their own start month", () => {
  const s = summariseStudents([{ season: "Fall", year: 2026, mini: true, totalPaid: 60_000, payments: [{ amount: 60_000, date: "2026-08-10" }] }], "2026-12");
  assert.equal(s.curves[0].points[0].monthsBefore, 2);
});

test("a deal's months never add to more than the deal was paid", () => {
  const s = summariseStudents([{ season: "Fall", year: 2026, mini: false, totalPaid: 8_000, payments: [{ amount: 10_000, date: "2026-08-10" }] }], "2026-12");
  near(sum(s.collected.byMonth["Fall 2026"]), 8_000, "scaled");
});

const CASH = { "2026-07": 50_716, "2026-08": 117_330, "2026-09": 370_241, "2026-10": 251_124, "2026-11": 94_357 };

test("Fall 2026 supplier shape matches the figures read from Xero", () => {
  const s = summariseSuppliers(CASH);
  assert.deepEqual(s.curves.map((c) => [c.season, c.year, c.basis]), [["Fall", 2026, "calendar"]]);
  assert.deepEqual(s.curves[0].points.map((p) => Math.round(p.share * 100)), [6, 13, 42, 28, 11]);
});

test("season tags are used when they cover the money, and ignored when they do not", () => {
  const good = Object.fromEntries(Object.entries(CASH).map(([k, v]) => [k, { "Fall 2026": v * 0.8, "Summer 2026": v * 0.1 }]));
  const s = summariseSuppliers(CASH, good);
  assert.equal(s.curves.find((c) => c.season === "Fall").basis, "tags");
  near(sum(s.paidBySeason["Fall 2026"]) + sum(s.paidBySeason["Summer 2026"]), sum(CASH), "every dollar placed");
  const thin = Object.fromEntries(Object.entries(CASH).map(([k, v]) => [k, { "Fall 2026": v * 0.3 }]));
  assert.equal(summariseSuppliers(CASH, thin).paidBySeason, null);
});

const spring = { name: "Spring 2027", season: "Spring", year: 2027, total: 100_000, start: "2027-02", points: BASELINE_SUPPLIERS.Spring };
const sched = (monthly, opts = {}) => supplierSchedule([spring], { monthly, last: Object.keys(monthly).sort().pop(), paidBySeason: null }, { closedThrough: "2026-11", ...opts });

test("suppliers paid early leaves less, paid late moves later, and the total holds", () => {
  const early = sched({ "2026-11": 0, "2026-12": 60_000 });
  near(early.actual["2026-12"], 60_000, "December is what Xero shows");
  near(sum(early.planned), 40_000, "40,000 left");
  const late = sched({ "2026-11": 0, "2026-12": 0 });
  near(sum(late.planned), 100_000, "nothing paid, all still due");
  assert.ok(!late.planned["2026-12"], "and none of it in the month that passed");
});

test("a bill a month late is still forecast; after that the season is taken as finished", () => {
  const paid = { "2026-12": 17_000, "2027-01": 15_000, "2027-02": 42_000, "2027-03": 10_000, "2027-04": 6_000 };
  near(sched(paid, { closedThrough: "2027-04" }).planned["2027-05"], 10_000, "May");
  const later = sched({ ...paid, "2027-05": 0 }, { closedThrough: "2027-05" });
  assert.equal(later.status[0].remaining, 0);
});

test("a season marked complete under budget forecasts nothing more; others are untouched", () => {
  const fall = { name: "Fall 2026", season: "Fall", year: 2026, total: 911_102, start: "2026-09", points: BASELINE_SUPPLIERS.Fall };
  const monthly = { "2026-07": 60_000, "2026-08": 110_000, "2026-09": 330_000, "2026-10": 250_000, "2026-11": 88_165 };
  const run = (completed, m = monthly) => supplierSchedule([fall, spring], { monthly: m, last: "2026-11", paidBySeason: { "Fall 2026": m } }, { closedThrough: "2026-10", completed });
  const open = run([]), shut = run(["Fall 2026"]);
  near(open.status[0].remaining, 72_937, "left over before");
  near(open.planned["2026-12"] - shut.planned["2026-12"], 72_937, "December drops by exactly that");
  assert.equal(shut.status[0].remaining, 0);
  assert.equal(shut.status[0].completed, true);
  near(shut.status[0].paid, 838_165, "paid is still shown");
  near(shut.planned["2026-10"], open.planned["2026-10"], "locked months keep the plan");
  assert.deepEqual(shut.actual, open.actual);
  assert.deepEqual(shut.status[1], open.status[1]);
  const gap = { ...monthly }; delete gap["2026-08"];
  assert.equal(run(["Fall 2026"], gap).status[0].remaining, 0, "even with a Xero month missing");
});

test("completed seasons are validated, and reach the forecast", () => {
  const m = model(); m.timing.completedSuppliers = ["Fall 2026"];
  assert.equal(validateAssumptions(m).ok, true, validateAssumptions(m).error);
  m.timing.completedSuppliers = ["everything"];
  assert.equal(validateAssumptions(m).ok, false);
  const done = model(); done.timing.completedSuppliers = ["Spring 2027"];
  near(buildForecast(done, closedMonths, { today: TODAY }).months.reduce((s, x) => s + x.programCostsOut, 0), 0, "nothing left to pay");
});

test("a missing Xero month turns the adjustment off rather than inventing a late payment", () => {
  const s = supplierSchedule([spring], { monthly: { "2027-01": 15_000 }, last: "2027-01", paidBySeason: null }, { closedThrough: "2026-11" });
  assert.equal(s.status[0].paid, null);
});

test("the supplier switch goes back to the plan", () => {
  near(sum(sched({ "2026-12": 60_000 }, { adjust: false }).planned), 100_000, "plan");
});

test("costs reach the forecast once", () => {
  const f = buildForecast(model({ timingData: { suppliers: { monthly: { "2026-11": 0 }, last: "2026-11", curves: [], paidBySeason: null } } }), closedMonths, { today: TODAY });
  near(f.months.reduce((s, m) => s + m.programCostsOut, 0), 50_000, "whole program cost");
  near(row(f, "2027-02").programCostsOut, 21_000, "42% in the start month");
});

test("a model without season timing is untouched", () => {
  const { timing, ...old } = model();
  const f = buildForecast(old, {}, { today: TODAY });
  near(row(f, "2027-02").programCostsOut, 22_500, "old 45%");
  assert.equal(f.timing, null);
});

test("both HubSpot payment formats are read", () => {
  assert.deepEqual(readSlot(1, "2250, pi_3TP4koAY32Ud1Dl, 2026-04-23"), { amount: 2250, date: "2026-04-23" });
  assert.deepEqual(readSlot(1, "Payment Reference - 88,\nPayment Type - Final Payment,\nAmount - USD $4,500.00,\nSurcharge - USD $157.50,\nTotal - USD $4,657.50"), { amount: 4500, date: null });
});

test("deals outside the programs, lost, or college credit are left out", () => {
  const p = { pipeline: "74958084", travel_year: "2026", pd_program: "NZA", dealstage: "won", payment_1: "250, x, 2026-04-23" };
  const rows = dealRows([p, { ...p, dealstage: "lost" }, { ...p, pd_program: "College Credit" }, { ...p, pd_program: "" }, { ...p, pipeline: "1" }]
    .map((properties) => ({ properties })), new Set(["lost"]));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].totalPaid, 250);
});

test("program cost leaves out headquarters contractors and commission", () => {
  const line = (n, v) => ({ RowType: "Row", Cells: [{ Value: n }, { Value: String(v) }] });
  assert.equal(parseProgramCost({ Reports: [{ Rows: [{ RowType: "Section", Title: "Less Cost of Sales",
    Rows: [line("Cost of Programs", 100), line("Contractors - Headquarters", 40), line("Commission", 5), line("Previous Season Expenses 24/25", 10)] }] }] }), 110);
  assert.equal(isOpexRecordCurrent({ parserVersion: 8, programCostCash: null }), false, "a failed cash read is tried again");
  assert.equal(isOpexRecordCurrent({ parserVersion: 8, programCostCash: 0 }), true);
});

test("tags and cash come out of the stored months", () => {
  const { monthly, tagged } = supplierInputs({ "2026-09": { programCostCash: 10 }, "2026-10": { programCostCash: null }, "2026-11": null },
    { "2026-09": { byCategory: { Season: { "Fall 2026": 8, Unearthed: 2 } } } });
  assert.deepEqual(monthly, { "2026-09": 10 });
  assert.deepEqual(tagged, { "2026-09": { "Fall 2026": 8 } });
});

test("saved timing is checked", () => {
  const ok = model();
  assert.equal(validateAssumptions(ok).ok, true, validateAssumptions(ok).error);
  assert.equal(validateAssumptions({ ...ok, timing: { mode: "maybe" } }).ok, false);
  assert.equal(validateAssumptions({ ...ok, timing: { mode: "manual", manual: { students: { Fall: [{ monthsBefore: 1, share: -1 }] } } } }).ok, false);
});

test("the current month only expects the days it has left", () => {
  near(monthLeft(new Date("2026-12-31T00:00:00Z")), 1 / 31, "last day", 0.001);
});

console.log("\nAll timing tests passed.");
