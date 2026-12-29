// test/cash-loan.test.mjs
//
// The Unearthed loan: in the cash flow only when ticked, outstanding otherwise.
// Run: node test/cash-loan.test.mjs

import assert from "node:assert/strict";
import { loanSettings, planRepayments } from "../cash-forecast/loans.mjs";
import { buildForecast } from "../cash-forecast/engine.mjs";
import { defaultAssumptions } from "../cash-forecast/model.mjs";
import { fiscalYearReport } from "../cash-forecast/report.mjs";
import { accountBalances, fetchLoan } from "../netlify/functions/_shared/cash-loan.mjs";
import { validateAssumptions } from "../netlify/functions/_shared/cash-store.mjs";

const test = async (name, fn) => { await fn(); console.log(`✓ ${name}`); };
const when = { closedThrough: "2026-11", thisMonth: "2026-12" };
const DATA = { owed: 65_000, history: [{ month: "2026-11", owed: 65_000 }, { month: "2026-12", owed: 65_000 }] };
const r = (month, amount, include = true) => ({ id: month + amount, month, amount, include });
const plan = (rows, data = DATA, w = when) => planRepayments({ repayments: rows }, data, w);

const forecast = (rows, data = DATA) => buildForecast({ ...defaultAssumptions(2026), loan: rows && { repayments: rows }, loanData: data },
  {}, { today: new Date("2026-12-30T00:00:00Z") });
const at = (f, k) => f.months.find((m) => m.key === k);

await test("nothing is in the cash flow until it is ticked", () => {
  const p = planRepayments(loanSettings({}), DATA, when);
  assert.equal(p.included, 0);
  assert.equal(p.outstanding, 65_000);
  assert.equal(plan([r("2027-02", 20_000, false)]).outstanding, 65_000);
  assert.equal(at(forecast([r("2027-02", 20_000, false)]), "2027-02").cashOut, 0);
});

await test("a ticked repayment leaves the NZD account in its month and every month after", () => {
  const off = forecast([r("2027-02", 20_000, false)]), on = forecast([r("2027-02", 20_000)]);
  assert.equal(at(on, "2027-02").cashOut, 20_000);
  for (const [k, d] of [["2027-01", 0], ["2027-02", 20_000], ["2027-03", 20_000]]) {
    assert.equal(at(off, k).baseClosing - at(on, k).baseClosing, d, k);
  }
  assert.equal(on.loan.outstanding, 45_000);
});

await test("a blank amount repays whatever the others leave", () => {
  const p = plan([r("2027-01", null), r("2027-03", 25_000)]);
  assert.deepEqual(p.byMonth, { "2027-03": 25_000, "2027-01": 40_000 });
  assert.equal(p.outstanding, 0);
});

await test("repayments never add to more than is owed", () => {
  const p = plan([r("2027-01", 50_000), r("2027-02", 50_000), r("2027-03", 10)]);
  assert.equal(p.included, 65_000);
  assert.deepEqual(p.rows.map((x) => x.status), ["ok", "capped", "nothing-left"]);
});

await test("a repayment made this month is still counted once", () => {
  // 20,000 paid in December: Xero's loan is down to 45,000, but the bank balance
  // the forecast starts from is November's, so the cash still has to leave.
  const data = { owed: 45_000, history: [{ month: "2026-11", owed: 65_000 }, { month: "2026-12", owed: 45_000 }] };
  const p = plan([r("2026-12", 20_000), r("2027-02", null)], data);
  assert.deepEqual(p.byMonth, { "2026-12": 20_000, "2027-02": 45_000 });
  assert.equal(p.outstanding, 0);
});

await test("once its month is locked a repayment drops out", () => {
  const data = { owed: 45_000, history: [{ month: "2026-11", owed: 65_000 }, { month: "2026-12", owed: 45_000 }, { month: "2027-01", owed: 45_000 }] };
  const p = plan([r("2026-12", 20_000)], data, { closedThrough: "2026-12", thisMonth: "2027-01" });
  assert.equal(p.included, 0);
  assert.equal(p.outstanding, 45_000);
  assert.equal(p.rows[0].status, "locked");
});

await test("a repayment missed in a month that has passed goes back to outstanding", () => {
  const data = { owed: 65_000, history: [...DATA.history, { month: "2027-01", owed: 65_000 }] };
  const p = plan([r("2026-12", 20_000)], data, { closedThrough: "2026-11", thisMonth: "2027-01" });
  assert.equal(p.rows[0].status, "passed");
  assert.equal(p.outstanding, 65_000);
});

await test("no balance from Xero means no loan figures, not a zero", () => {
  assert.equal(forecast([r("2027-02", 20_000)], null).loan, null);
  assert.equal(forecast([r("2027-02", 20_000)], { owed: null, error: "403" }).loan, null);
});

await test("the PDF gets the row only when there is a repayment", () => {
  const has = (f) => fiscalYearReport(f, 2026, {}).rows.some((x) => x.label === "Unearthed loan repaid");
  assert.equal(has(forecast([r("2027-02", 20_000)])), true);
  assert.equal(has(forecast([r("2027-02", 20_000, false)])), false);
});

const sheet = (columns, values, id = "acc") => ({ Reports: [{ Rows: [
  { RowType: "Header", Cells: [{ Value: "" }, ...columns.map((c) => ({ Value: c }))] },
  { RowType: "Section", Title: "Assets", Rows: [] },
  { RowType: "Section", Title: "Fixed Assets", Rows: [
    { RowType: "Row", Cells: ["Loan - Unearthed", ...values].map((v) => ({ Value: v, Attributes: [{ Id: "account", Value: id }] })) }] },
] }] });

await test("balances are read by account id, a missing row is zero and a bad report is null", () => {
  assert.deepEqual(accountBalances(sheet(["a", "b"], ["-65000.00", "(45,000.50)"]), "acc"), [-65_000, -45_000.5]);
  assert.deepEqual(accountBalances(sheet(["a", "b"], ["1", "2"]), "other"), [0, 0]);
  assert.equal(accountBalances({}, "acc"), null);
});

await test("a negative asset balance is money owed, with each month in the right place", async () => {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(url);
    const body = url.pathname.endsWith("/Accounts")
      ? { Accounts: [{ Code: "705", AccountID: "acc", Name: "Loan - Unearthed", Class: "ASSET" }] }
      : url.searchParams.get("periods") ? sheet(["30 Nov", "31 Oct"], ["-65000", "-30000"]) : sheet(["30 Dec"], ["-45000"]);
    return { ok: true, status: 200, json: async () => body };
  };
  try {
    const loan = await fetchLoan("t", "tenant", new Date("2026-12-30T00:00:00Z"));
    assert.equal(loan.owed, 45_000);
    assert.deepEqual(loan.history, [{ month: "2026-10", owed: 30_000 }, { month: "2026-11", owed: 65_000 }, { month: "2026-12", owed: 45_000 }]);
    assert.equal(asked.find((u) => u.searchParams.get("periods")).searchParams.get("date"), "2026-11-30");
    assert.equal(planRepayments({ repayments: [] }, loan, when).repaid["2026-12"], 20_000);
  } finally { globalThis.fetch = real; }
});

await test("saved repayments are checked", () => {
  const ok = (rows) => validateAssumptions({ ...defaultAssumptions(2026), loan: { repayments: rows } }).ok;
  assert.equal(ok([r("2027-02", null)]), true);
  assert.equal(ok([r(null, 5, false)]), true);
  assert.equal(ok([r("2027-13", 5)]), false);
  assert.equal(ok([r("2027-02", -5)]), false);
});

console.log("\nAll loan tests passed.");
