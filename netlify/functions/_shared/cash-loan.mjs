// netlify/functions/_shared/cash-loan.mjs
//
// The Unearthed loan from Xero: the balance, every repayment made, and the ones
// entered but not paid yet.
//
// Found by ACCOUNT CODE (705, "Loan - Unearthed"; XERO_UNEARTHED_LOAN_CODE
// overrides it), then matched in the report by account id. A name match would
// break quietly the day someone renames the account.
//
// DIRECTION. 705 is set up in Xero as an ASSET, a loan TO Unearthed. When
// Pacific Discovery is the borrower its balance is negative. So "owed" is the
// balance with its sign turned round, and a positive asset balance means
// Unearthed owes Pacific Discovery.
//
// READ-ONLY. Every request is a GET.

import { getStore } from "@netlify/blobs";
import { fiscalMonthKeys, xeroGet } from "./cash-xero.mjs";

export const LOAN_CODE = () => process.env.XERO_UNEARTHED_LOAN_CODE || "705";
/** How long a reading is reused, so repeated refresh passes do not repeat it. */
const FRESH_MS = 10 * 60 * 1000;
const store = () => getStore({ name: "cash-xero-loan", consistency: "strong" });

const number = (raw) => {
  const text = String(raw ?? "").trim();
  if (!text) return 0;
  const n = Number(text.replace(/[(),$\s]/g, ""));
  if (!Number.isFinite(n)) return null;
  return /^\(.*\)$/.test(text) ? -n : n;
};

/**
 * One account's figure in every column of a Balance Sheet.
 *
 * Xero leaves out accounts that are zero, so a missing row in a readable report
 * is a zero balance. An unreadable report is null, never zero: "nothing owed"
 * must not be what a failure looks like.
 */
export function accountBalances(report, accountId) {
  const rows = report?.Reports?.[0]?.Rows;
  const header = rows?.find((r) => r.RowType === "Header");
  const columns = (header?.Cells?.length ?? 0) - 1;
  if (columns < 1) return null;
  let found = null;
  (function walk(list) {
    for (const row of list ?? []) {
      if (row.Rows) walk(row.Rows);
      const cells = row.Cells ?? [];
      if (cells[0]?.Attributes?.some((a) => a.Value === accountId)) found = cells.slice(1).map((c) => number(c?.Value));
    }
  })(rows);
  if (found?.some((n) => n === null)) return null;
  return found ?? Array(columns).fill(0);
}

/** Xero sends dates as "/Date(1766534400000+0000)/", with a plain copy beside. */
const day = (row, field = "Date") => {
  const plain = row?.[`${field}String`];
  if (plain) return String(plain).slice(0, 10);
  const m = /Date\((-?\d+)/.exec(String(row?.[field] ?? ""));
  return m ? new Date(Number(m[1])).toISOString().slice(0, 10) : String(row?.[field] ?? "").slice(0, 10) || null;
};

/** The share of a document's lines coded to the loan account, 0 to 1. */
function loanShare(lines, code) {
  const all = (lines ?? []).reduce((s, l) => s + Math.abs(Number(l?.LineAmount) || 0), 0);
  const loan = (lines ?? []).filter((l) => String(l?.AccountCode) === code)
    .reduce((s, l) => s + Math.abs(Number(l?.LineAmount) || 0), 0);
  return all > 0 ? loan / all : 0;
}

/**
 * Every bank movement on the loan in one month of transactions. Pure.
 *
 * Called while the month's transactions are being stored, so finding the
 * repayments costs no extra Xero calls and each new one appears by itself.
 *
 * @param rate (currency) => NZD per unit, or null when it is not known
 */
export function loanMovements({ bankTransactions = [], payments = [], invoicesById = new Map(), resolve, rate, code = LOAN_CODE() }) {
  const out = [];
  const add = (id, date, kind, amount, currency) => {
    const r = currency === "NZD" ? 1 : rate(currency);
    out.push({ id, date, kind, amount: Math.round(amount * (r ?? 1) * 100) / 100, ...(r ? {} : { unconverted: currency }) });
  };
  for (const t of bankTransactions) {
    const type = String(t?.Type ?? "").toUpperCase();
    // Moving money between Pacific Discovery's own accounts repays nobody.
    if (type.endsWith("-TRANSFER")) continue;
    const share = loanShare(t?.LineItems, code);
    if (!share) continue;
    add(t.BankTransactionID, day(t), type.startsWith("SPEND") ? "repaid" : "borrowed",
      Math.abs(Number(t.Total) || 0) * share, t.CurrencyCode || resolve(t.BankAccount).currency);
  }
  for (const p of payments) {
    if (String(p?.PaymentType ?? "").toUpperCase() !== "ACCPAYPAYMENT") continue;
    const share = loanShare(invoicesById.get(p?.Invoice?.InvoiceID)?.LineItems, code);
    if (!share) continue;
    add(p.PaymentID, day(p), "repaid", Math.abs(Number(p.BankAmount) || Number(p.Amount) || 0) * share, resolve(p.Account).currency);
  }
  return out;
}

const lastDay = (y, m) => new Date(Date.UTC(y, m + 1, 0)).toISOString().slice(0, 10);

/** Pages through a list, and fails rather than returning part of it. */
async function all(token, tenantId, path, params) {
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const batch = (await xeroGet(token, tenantId, path, { ...params, page: String(page) }))?.[path] ?? [];
    out.push(...batch);
    if (batch.length < 100) return out;
  }
  throw new Error(`Too many ${path} to read`);
}

/** Repayments entered in Xero and not paid yet. */
async function fetchUpcoming(token, tenantId, code, today) {
  const now = today.toISOString().slice(0, 10);
  const [y, m, d] = now.split("-").map(Number);
  const [bills, ahead] = await Promise.all([
    all(token, tenantId, "Invoices", { where: 'Type=="ACCPAY"&&Status=="AUTHORISED"' }),
    all(token, tenantId, "BankTransactions", { where: `Date>DateTime(${y}, ${m}, ${d})&&Status=="AUTHORISED"` }),
  ]);
  const upcoming = [];
  let billed = 0;
  // A document's CurrencyRate is foreign units per NZD.
  const nzd = (amount, doc) => (!doc.CurrencyCode || doc.CurrencyCode === "NZD" ? amount : amount / (Number(doc.CurrencyRate) || 1));
  for (const b of bills) {
    const amount = Math.round(nzd((Number(b.AmountDue) || 0) * loanShare(b.LineItems, code), b) * 100) / 100;
    if (!(amount > 0)) continue;
    upcoming.push({ id: b.InvoiceID, date: day(b, "DueDate") || day(b), amount, source: "bill" });
    // Dated today or before, it has already come off the loan account.
    if (day(b) <= now) billed += amount;
  }
  for (const t of ahead) {
    const type = String(t.Type ?? "").toUpperCase();
    const amount = Math.round(nzd((Number(t.Total) || 0) * loanShare(t.LineItems, code), t) * 100) / 100;
    if (type.startsWith("SPEND") && !type.endsWith("-TRANSFER") && amount > 0) {
      upcoming.push({ id: t.BankTransactionID, date: day(t), amount, source: "dated ahead" });
    }
  }
  return { upcoming, billed: Math.round(billed * 100) / 100 };
}

/** Balance now, and at the end of each of the last twelve months. */
export async function fetchLoan(token, tenantId, today = new Date()) {
  const code = LOAN_CODE();
  const accounts = (await xeroGet(token, tenantId, "Accounts"))?.Accounts ?? [];
  const account = accounts.find((a) => String(a.Code) === code);
  if (!account) throw new Error(`No Xero account has the code ${code}`);
  const sign = account.Class === "ASSET" ? -1 : 1;

  const y = today.getUTCFullYear(), m = today.getUTCMonth();
  const [now, past, next] = await Promise.all([
    xeroGet(token, tenantId, "Reports/BalanceSheet", { date: today.toISOString().slice(0, 10), standardLayout: "true" }),
    xeroGet(token, tenantId, "Reports/BalanceSheet", { date: lastDay(y, m - 1), periods: "11", timeframe: "MONTH", standardLayout: "true" }),
    fetchUpcoming(token, tenantId, code, today),
  ]);
  const current = accountBalances(now, account.AccountID);
  const months = accountBalances(past, account.AccountID);
  if (!current || !months) throw new Error("The Balance Sheet could not be read");

  const owed = Math.round(current[0] * sign * 100) / 100;
  const key = (back) => lastDay(y, m - back).slice(0, 7);
  return {
    code, name: account.Name, owed, ...next, asOf: today.toISOString(),
    history: [
      ...months.map((v, i) => ({ month: key(i + 1), owed: Math.round(v * sign * 100) / 100 })).reverse(),
      { month: key(0), owed },
    ],
  };
}

/** Read and store. A failure keeps the last good figure and says why. */
export async function refreshLoan(token, tenantId, { force = false } = {}) {
  const old = await store().get(tenantId, { type: "json" });
  if (!force && old && !old.error && Date.now() - Date.parse(old.asOf) < FRESH_MS) return { owed: old.owed, cached: true, error: null };
  try {
    const loan = await fetchLoan(token, tenantId);
    await store().setJSON(tenantId, loan);
    return { owed: loan.owed, cached: false, error: null };
  } catch (err) {
    await store().setJSON(tenantId, { ...(old ?? { owed: null, history: [] }), error: err.message });
    return { owed: old?.owed ?? null, cached: true, error: err.message };
  }
}

/**
 * The loan as last read, with every bank movement from the stored months.
 * Movements come from this fiscal year and the last.
 */
export async function loadLoan(tenantId, today = new Date()) {
  try {
    const loan = await store().get(tenantId, { type: "json" });
    if (!loan) return null;
    const fy = today.getUTCMonth() >= 3 ? today.getUTCFullYear() : today.getUTCFullYear() - 1;
    const now = today.toISOString().slice(0, 7);
    const keys = [fy - 1, fy].flatMap((y) => fiscalMonthKeys(y, new Date(`${y + 1}-03-31T00:00:00Z`))).filter((k) => k <= now);
    const tx = getStore({ name: "cash-xero-tx" });
    const months = await Promise.all(keys.map((k) => tx.get(`${tenantId}/${k}`, { type: "json" })));
    // A month stored before loan movements were kept has no list at all, which
    // is "not read yet" and must not pass for "nothing repaid".
    const monthsRead = keys.filter((_, i) => Array.isArray(months[i]?.loan));
    return { ...loan, recorded: months.flatMap((m) => m?.loan ?? []), monthsRead, monthsMissing: keys.filter((k) => !monthsRead.includes(k)) };
  } catch (err) {
    console.warn(`[cash-loan] read failed: ${err.message}`);
    return null;
  }
}
