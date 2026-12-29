// netlify/functions/_shared/cash-loan.mjs
//
// The Unearthed loan balance, read from Xero's Balance Sheet.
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
import { xeroGet } from "./cash-xero.mjs";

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

const lastDay = (y, m) => new Date(Date.UTC(y, m + 1, 0)).toISOString().slice(0, 10);

/** Balance now, and at the end of each of the last twelve months. */
export async function fetchLoan(token, tenantId, today = new Date()) {
  const code = LOAN_CODE();
  const accounts = (await xeroGet(token, tenantId, "Accounts"))?.Accounts ?? [];
  const account = accounts.find((a) => String(a.Code) === code);
  if (!account) throw new Error(`No Xero account has the code ${code}`);
  const sign = account.Class === "ASSET" ? -1 : 1;

  const y = today.getUTCFullYear(), m = today.getUTCMonth();
  const [now, past] = await Promise.all([
    xeroGet(token, tenantId, "Reports/BalanceSheet", { date: today.toISOString().slice(0, 10), standardLayout: "true" }),
    xeroGet(token, tenantId, "Reports/BalanceSheet", { date: lastDay(y, m - 1), periods: "11", timeframe: "MONTH", standardLayout: "true" }),
  ]);
  const current = accountBalances(now, account.AccountID);
  const months = accountBalances(past, account.AccountID);
  if (!current || !months) throw new Error("The Balance Sheet could not be read");

  const owed = Math.round(current[0] * sign * 100) / 100;
  const key = (back) => lastDay(y, m - back).slice(0, 7);
  return {
    code, name: account.Name, owed, asOf: today.toISOString(),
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

export async function loadLoan(tenantId) {
  try {
    return await store().get(tenantId, { type: "json" });
  } catch (err) {
    console.warn(`[cash-loan] read failed: ${err.message}`);
    return null;
  }
}
