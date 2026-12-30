// test/cash-loan.test.mjs
//
// The Unearthed loan. Repayments made always count; ones to come only when ticked.
// Run: node test/cash-loan.test.mjs

import assert from "node:assert/strict";
import { loanSettings, planRepayments } from "../cash-forecast/loans.mjs";
import { buildForecast } from "../cash-forecast/engine.mjs";
import { defaultAssumptions } from "../cash-forecast/model.mjs";
import { dataSources, fiscalYearReport, loanMention } from "../cash-forecast/report.mjs";
import { accountBalances, fetchLoan, loanMovements } from "../netlify/functions/_shared/cash-loan.mjs";
import { validateAssumptions } from "../netlify/functions/_shared/cash-store.mjs";

const test = async (name, fn) => { await fn(); console.log(`✓ ${name}`); };
const when = { closedThrough: "2026-11", thisMonth: "2026-12" };
const paid = (date, amount, kind = "repaid") => ({ id: date, date, amount, kind });
const bill = (id, date, amount) => ({ id, date, amount, source: "bill" });
const DATA = { owed: 45_000, billed: 0, recorded: [paid("2026-10-05", 75_000, "borrowed"), paid("2026-11-12", 10_000), paid("2026-12-15", 20_000)], upcoming: [], history: [] };
const r = (month, amount, include = true) => ({ id: month + amount, month, amount, include });
const plan = (rows, data = DATA, w = when, ticked = {}) => planRepayments({ repayments: rows, ticked }, data, w);
const forecast = (loan, data = DATA) => buildForecast({ ...defaultAssumptions(2026), actualsThroughMonth: "2026-11", loan: loanSettings({ loan }), loanData: data },
  {}, { today: new Date("2026-12-30T00:00:00Z") });
const at = (f, k) => f.months.find((m) => m.key === k);

await test("a repayment already in Xero is in the cash flow without a tick", () => {
  const f = forecast(undefined);
  assert.equal(at(f, "2026-12").loanRepaid, 20_000);
  assert.equal(at(f, "2026-12").cashOut, 20_000);
  assert.equal(f.loan.outstanding, 45_000, "and what is left is outstanding");
});

await test("the report mentions what is owed and not in the cash flow, and stops once it is all ticked", () => {
  const data = { ...DATA, asOf: "2026-12-30T01:00:00Z" };
  const say = (loan, year = 2026) => { const f = forecast(loan, data); return loanMention(fiscalYearReport(f, year, { programs: [] }), f.loan, data); };
  assert.equal(say(undefined), "Loan from Unearthed: NZD 45,000 still owed (Xero, 30 December 2026). Repaying it is not included in this cash flow.");
  assert.equal(say({ repayments: [r("2027-02", 10_000, false)], ticked: {} }), say(undefined), "added but not ticked changes nothing");
  assert.match(say({ repayments: [r("2027-02", 10_000)], ticked: {} }), /NZD 10,000 of it is repaid in this cash flow\. NZD 35,000 has no repayment in the forecast\.$/);
  assert.equal(say({ repayments: [r("2027-02", null)], ticked: {} }), null, "all in the table already");
  assert.match(say({ repayments: [r("2027-06", null)], ticked: {} }), /NZD 45,000 is planned for a different year\.$/);
  const f = forecast(undefined, null), report = fiscalYearReport(f, 2026, { programs: [] });
  assert.match(loanMention(report, f.loan, null), /could not be read from Xero/);
  assert.equal(loanMention(report, null, data), say(undefined), "a forecast run without the loan still mentions it");
  assert.equal(loanMention(report, null, { owed: -5_000 }), null, "Unearthed owing Pacific Discovery is not a debt");
  assert.ok(dataSources({ report, loanNote: "x" }).some((x) => x.what === "Unearthed loan"));
});

await test("one in a locked month is left to the bank figures", () => {
  const p = plan([]);
  assert.deepEqual(p.byMonth, { "2026-12": 20_000 });
  assert.deepEqual(p.recorded.map((x) => x.status), ["counted", "banked", "banked"]);
});

await test("money borrowed in a month not locked yet is cash in, once", () => {
  // 21 December 2026: 24,769 came in and was missing from the forecast.
  const data = { ...DATA, recorded: [...DATA.recorded, paid("2026-12-21", 24_769, "borrowed")] };
  const f = forecast(undefined, data), before = forecast(undefined);
  assert.equal(at(f, "2026-12").loanReceived, 24_769);
  for (const k of ["2026-12", "2027-03"]) assert.equal(at(f, k).baseClosing - at(before, k).baseClosing, 24_769, k);
  assert.equal(at(f, "2026-12").loanRepaid, 20_000, "and it does not offset repayments");
  assert.equal(at(f, "2026-10").loanReceived, 0, "October is locked");
  assert.equal(at(f, "2027-02").deferredRevenueBalance, at(before, "2027-02").deferredRevenueBalance, "it is not income");
});

await test("a new repayment is picked up with no change to the settings", () => {
  const next = { ...DATA, owed: 30_000, recorded: [...DATA.recorded, paid("2027-01-14", 15_000)] };
  const p = plan([], next, { closedThrough: "2026-11", thisMonth: "2027-01" });
  assert.deepEqual(p.byMonth, { "2026-12": 20_000, "2027-01": 15_000 });
  assert.equal(p.outstanding, 30_000);
});

await test("an unpaid bill in Xero is outstanding until it is ticked", () => {
  // Posting the bill took 15,000 off the loan account; it is still owed.
  const data = { ...DATA, owed: 30_000, billed: 15_000, upcoming: [bill("b1", "2027-02-20", 15_000)] };
  const off = plan([], data);
  assert.deepEqual([off.owed, off.included, off.outstanding], [45_000, 0, 45_000]);
  const on = plan([], data, when, { b1: true });
  assert.equal(on.byMonth["2027-02"], 15_000);
  assert.equal(on.outstanding, 30_000);
});

await test("an overdue bill is due now, not in a month that has gone", () => {
  const p = plan([], { ...DATA, upcoming: [bill("b1", "2026-10-20", 5_000)] }, when, { b1: true });
  assert.equal(p.upcoming[0].month, "2026-12");
  assert.equal(p.byMonth["2026-12"], 25_000);
});

await test("a planned repayment gives way once Xero shows it paid", () => {
  const full = plan([r("2026-12", 20_000)]);
  assert.equal(full.byMonth["2026-12"], 20_000, "not 40,000");
  assert.equal(full.rows[0].status, "paid");
  assert.equal(plan([r("2026-12", 30_000)]).byMonth["2026-12"], 30_000, "part paid: only the rest is added");
});

await test("a ticked plan leaves the NZD account from its month on; unticked does not", () => {
  const off = forecast({ repayments: [r("2027-02", 25_000, false)] }), on = forecast({ repayments: [r("2027-02", 25_000)] });
  for (const [k, d] of [["2027-01", 0], ["2027-02", 25_000], ["2027-03", 25_000]]) {
    assert.equal(at(off, k).baseClosing - at(on, k).baseClosing, d, k);
  }
  assert.equal(off.loan.outstanding, 45_000);
  assert.equal(on.loan.outstanding, 20_000);
});

await test("blank repays what is left, and nothing goes past what is owed", () => {
  assert.deepEqual(plan([r("2027-01", null), r("2027-03", 25_000)]).byMonth, { "2026-12": 20_000, "2027-03": 25_000, "2027-01": 20_000 });
  const p = plan([r("2027-01", 40_000), r("2027-02", 40_000), r("2027-03", 10)]);
  assert.equal(p.included, 45_000);
  assert.deepEqual(p.rows.map((x) => x.status), ["ok", "capped", "nothing-left"]);
});

await test("a plan whose month has passed goes back to outstanding", () => {
  const p = plan([r("2026-12", 20_000)], { ...DATA, recorded: [] }, { closedThrough: "2026-11", thisMonth: "2027-01" });
  assert.equal(p.rows[0].status, "passed");
  assert.equal(p.outstanding, 45_000);
});

await test("a balance change with no bank payment is named, and only for months read", () => {
  const history = [{ month: "2026-10", owed: 75_000 }, { month: "2026-11", owed: 60_000 }, { month: "2026-12", owed: 45_000 }];
  assert.deepEqual(plan([], { ...DATA, history, monthsRead: ["2026-11"] }).unexplained, { "2026-11": -5_000 });
  assert.deepEqual(plan([], { ...DATA, history, monthsRead: [] }).unexplained, {});
});

await test("no balance from Xero means no loan figures, not a zero", () => {
  assert.equal(forecast(undefined, null).loan, null);
  assert.equal(forecast(undefined, { owed: null, error: "403" }).loan, null);
});

await test("the PDF gets the row only when there is a repayment", () => {
  const has = (f) => fiscalYearReport(f, 2026, {}).rows.some((x) => x.label === "Paid back to Unearthed");
  assert.equal(has(forecast(undefined)), true);
  assert.equal(has(forecast(undefined, { ...DATA, recorded: [] })), false);
});

const line = (AccountCode, LineAmount) => ({ AccountCode, LineAmount });
await test("repayments are found in bank payments and paid bills, by account", () => {
  const got = loanMovements({ code: "705", resolve: () => ({ currency: "NZD" }), rate: (c) => (c === "USD" ? 1.7 : null),
    bankTransactions: [
      { BankTransactionID: "a", Type: "SPEND", DateString: "2026-12-15T00:00:00", Total: 1_000, LineItems: [line("705", 600), line("400", 400)] },
      { BankTransactionID: "b", Type: "RECEIVE", Date: "/Date(1791158400000+0000)/", Total: 100, CurrencyCode: "USD", LineItems: [line("705", 100)] },
      { BankTransactionID: "c", Type: "SPEND-TRANSFER", DateString: "2026-12-15", Total: 9, LineItems: [line("705", 9)] },
      { BankTransactionID: "d", Type: "SPEND", DateString: "2026-12-15", Total: 9, LineItems: [line("285", 9)] },
      { BankTransactionID: "e", Type: "SPEND", DateString: "2026-12-15", Total: 9, CurrencyCode: "AUD", LineItems: [line("705", 9)] }],
    payments: [{ PaymentID: "p", PaymentType: "ACCPAYPAYMENT", Date: "2026-12-20", Amount: 500, Invoice: { InvoiceID: "i" } },
      { PaymentID: "q", PaymentType: "ACCRECPAYMENT", Date: "2026-12-20", Amount: 500, Invoice: { InvoiceID: "i" } }],
    invoicesById: new Map([["i", { LineItems: [line("705", 500)] }]]) });
  assert.deepEqual(got.map((x) => [x.id, x.kind, x.date, x.amount]), [["a", "repaid", "2026-12-15", 600], ["b", "borrowed", "2026-10-05", 170],
    ["e", "repaid", "2026-12-15", 9], ["p", "repaid", "2026-12-20", 500]]);
  assert.equal(got[2].unconverted, "AUD");
});

const sheet = (columns, values, id = "acc") => ({ Reports: [{ Rows: [
  { RowType: "Header", Cells: [{ Value: "" }, ...columns.map((c) => ({ Value: c }))] },
  { RowType: "Section", Title: "Fixed Assets", Rows: [
    { RowType: "Row", Cells: ["Loan - Unearthed", ...values].map((v) => ({ Value: v, Attributes: [{ Id: "account", Value: id }] })) }] },
] }] });

await test("balances are read by account id, a missing row is zero and a bad report is null", () => {
  assert.deepEqual(accountBalances(sheet(["a", "b"], ["-65000.00", "(45,000.50)"]), "acc"), [-65_000, -45_000.5]);
  assert.deepEqual(accountBalances(sheet(["a", "b"], ["1", "2"]), "other"), [0, 0]);
  assert.equal(accountBalances({}, "acc"), null);
});

await test("the balance, each month and unpaid bills are read from Xero", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const p = url.pathname, q = url.searchParams;
    const body = p.endsWith("/Accounts") ? { Accounts: [{ Code: "705", AccountID: "acc", Name: "Loan - Unearthed", Class: "ASSET" }] }
      : p.endsWith("/Invoices") ? { Invoices: [
        { InvoiceID: "due", DateString: "2026-12-01", DueDateString: "2027-02-20", AmountDue: 15_000, LineItems: [line("705", 15_000)] },
        { InvoiceID: "usd", DateString: "2027-01-05", DueDateString: "2027-03-01", AmountDue: 500, CurrencyCode: "USD", CurrencyRate: 0.5, LineItems: [line("705", 500)] },
        { InvoiceID: "other", DateString: "2026-12-01", DueDateString: "2027-02-20", AmountDue: 99, LineItems: [line("285", 99)] }] }
      : p.endsWith("/BankTransactions") ? { BankTransactions: [{ BankTransactionID: "ahead", Type: "SPEND", DateString: "2027-01-31", Total: 700, LineItems: [line("705", 700)] }] }
      : q.get("periods") ? sheet(["30 Nov", "31 Oct"], ["-65000", "-75000"]) : sheet(["30 Dec"], ["-30000"]);
    return { ok: true, status: 200, json: async () => body };
  };
  try {
    const loan = await fetchLoan("t", "tenant", new Date("2026-12-30T00:00:00Z"));
    assert.equal(loan.owed, 30_000);
    assert.equal(loan.billed, 15_000, "only the bill already dated");
    assert.deepEqual(loan.upcoming.map((u) => [u.id, u.date, u.amount]), [["due", "2027-02-20", 15_000], ["usd", "2027-03-01", 1_000], ["ahead", "2027-01-31", 700]]);
    assert.deepEqual(loan.history.map((h) => [h.month, h.owed]), [["2026-10", 75_000], ["2026-11", 65_000], ["2026-12", 30_000]]);
  } finally { globalThis.fetch = real; }
});

await test("saved settings are checked", () => {
  const ok = (loan) => validateAssumptions({ ...defaultAssumptions(2026), loan }).ok;
  assert.equal(ok({ repayments: [r("2027-02", null)], ticked: { b1: true } }), true);
  assert.equal(ok({ repayments: [r("2027-13", 5)] }), false);
  assert.equal(ok({ repayments: [r("2027-02", -5)] }), false);
  assert.equal(ok({ repayments: [], ticked: { b1: "yes" } }), false);
});

console.log("\nAll loan tests passed.");
