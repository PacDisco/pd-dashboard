// netlify/functions/_shared/cash-store.mjs
//
// Assumptions storage for the Cash Forecast dashboard.
//
// WHY BLOBS RATHER THAN NEON
// --------------------------
// Every other stateful surface here (field budget, instructors, time tracking)
// uses Postgres, because those are relational — many rows, queried and filtered.
// This is the opposite shape: one JSON document per fiscal year, always read and
// written whole, never queried by field. Modelling programs, payment rules,
// booking curves and twelve months of overheads as tables would mean five joins
// to reconstruct a document nothing ever queries into. Blobs is already a
// dependency (auth-gate.js reads dashboard permissions from it) and is the
// closer fit. If this ever needs per-field history or cross-year reporting,
// that's the point to move it.
//
// Every save also writes a timestamped copy. Assumptions ARE the model now —
// if someone changes a pax number and November moves by 300k, you want to see
// who changed what and roll back. That's what the versioned-filename workbook
// ("...v5 - 31 August 2026.xlsx") never actually gave anyone.

import { getStore } from "@netlify/blobs";
import { defaultAssumptions } from "../../../cash-forecast/model.mjs";
import { withTimingDefaults } from "../../../cash-forecast/timing.mjs";

const STORE = "cash-assumptions";

function store() {
  return getStore({ name: STORE, consistency: "strong" });
}

function currentKey(fiscalYearStartYear) {
  return `current/${fiscalYearStartYear}`;
}

/** Fiscal year starting April. Before April we're still in last year's. */
export function currentFiscalYear(now = new Date()) {
  return now.getUTCMonth() + 1 >= 4 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
}

export async function loadAssumptions(fiscalYearStartYear) {
  const saved = await store().get(currentKey(fiscalYearStartYear), { type: "json" });
  return withTimingDefaults(saved ?? defaultAssumptions(fiscalYearStartYear));
}

export async function saveAssumptions(assumptions, editedBy) {
  // Figures the page works out are never part of the model.
  const { timingData, collectedToDate, loanData, ...model } = withTimingDefaults(assumptions);
  const next = {
    ...model,
    updatedAt: new Date().toISOString(),
    updatedBy: editedBy,
  };
  const s = store();
  await s.setJSON(currentKey(next.fiscalYearStartYear), next);
  await s.setJSON(`history/${next.fiscalYearStartYear}/${next.updatedAt}`, next);
  return next;
}

export async function listVersions(fiscalYearStartYear) {
  const { blobs } = await store().list({ prefix: `history/${fiscalYearStartYear}/` });
  return blobs
    .map((b) => ({ at: b.key.split("/").pop() }))
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 50);
}

export async function loadVersion(fiscalYearStartYear, at) {
  return store().get(`history/${fiscalYearStartYear}/${at}`, { type: "json" });
}

/**
 * Decide the 1 April opening balances the forecast should actually run from.
 *
 * The year's opening flows through all twelve months untouched, so a wrong
 * NZD/USD split converts at the wrong times for the whole year — which is why
 * this is worth taking from the bank rather than from a number typed once.
 *
 * April's `opening` is the balance at the FIRST of the month, so unlike a
 * closing balance it is trustworthy even while April is still in progress.
 *
 * Falls back per currency, not wholesale: if Xero has no account in a currency,
 * that currency keeps its typed figure. Zeroing a real USD balance because no
 * USD account was found in Xero would be a silent, expensive lie.
 *
 * Pure — no I/O, so it is testable without Blobs or Xero.
 *
 * @param {object} assumptions
 * @param {object|null} aprilRecord  the stored `{fy}-04` month, or null
 * @returns {{balances: object, source: string, fromXero: object, typed: object, mixed: boolean}}
 */
export function resolveOpeningBalances(assumptions, aprilRecord) {
  const typed = { ...(assumptions.openingBalances ?? {}) };
  const want = assumptions.openingBalanceSource ?? "xero";

  const byCurrency = aprilRecord?.byCurrency ?? null;
  if (want !== "xero" || !byCurrency) {
    // Still report what Xero WOULD have said, even when the typed figure is
    // pinned. Someone looking at a balance that does not reconcile needs the
    // comparison in front of them — "you are using -501,125, Xero's April
    // opening is -463,330" is an answer; "manual" on its own is a shrug.
    const wouldBe = {};
    if (byCurrency) {
      const r = aprilRecord?.tx?.impliedRates ?? {};
      for (const [cur, v] of Object.entries(byCurrency)) {
        if (!Number.isFinite(v?.opening)) continue;
        const implied = r[cur];
        const usable = implied && Number.isFinite(implied.rate) && implied.rate > 0 && !implied.thin;
        wouldBe[cur] = usable ? v.opening / implied.rate : v.opening;
      }
    }
    return {
      balances: typed,
      source: want === "xero" ? "manual-no-data" : "manual",
      fromXero: Object.keys(wouldBe).length ? wouldBe : null,
      typed,
      mixed: false,
      openingRateSource: {},
    };
  }

  const fromXero = {};
  const balances = { ...typed };
  let usedXero = 0;
  let usedTyped = 0;

  /* THE OPENING IS IN THE WRONG CURRENCY UNTIL IT IS CONVERTED.
   *
   * Xero's Bank Summary reports every account in the organisation's base
   * currency, so the "opening" under USD is New Zealand dollars. Feeding that
   * straight in as a USD balance starts the whole year's treasury chain roughly
   * 1.7x too high, and every conversion after it is sized off that.
   *
   * The month's own transaction detail gives the rate to undo it: the same
   * month's movement, seen once in base and once in account currency. Measured
   * from the data rather than taken from an FX series, so it is the rate Xero
   * itself used.
   *
   * One honest caveat: the implied rate is an AVERAGE over April's transactions,
   * while the opening is a balance at a single instant on 1 April. So this is
   * close, not exact, and the error shrinks to nothing as soon as the real
   * transaction chain takes over from the second month. `openingRateSource`
   * says which it was, so nobody has to guess later.
   */
  const rates = aprilRecord?.tx?.impliedRates ?? {};
  const rateSource = {};

  for (const cur of Object.keys(typed)) {
    const opening = byCurrency[cur]?.opening;
    if (Number.isFinite(opening)) {
      const implied = rates[cur];
      const usable = implied && Number.isFinite(implied.rate) && implied.rate > 0 && !implied.thin;
      const converted = usable ? opening / implied.rate : opening;
      fromXero[cur] = converted;
      balances[cur] = converted;
      rateSource[cur] = usable
        ? { rate: implied.rate, basedOn: implied.basedOn, source: "implied" }
        : { rate: 1, source: implied ? "too-little-movement-to-imply" : "no-transaction-detail" };
      usedXero++;
    } else {
      usedTyped++;
    }
  }
  // A currency Xero knows about that the model does not is worth surfacing —
  // it usually means a real account nobody put in the model.
  for (const [cur, v] of Object.entries(byCurrency)) {
    if (!(cur in balances) && Number.isFinite(v?.opening)) {
      const implied = rates[cur];
      const usable = implied && Number.isFinite(implied.rate) && implied.rate > 0 && !implied.thin;
      const converted = usable ? v.opening / implied.rate : v.opening;
      fromXero[cur] = converted;
      balances[cur] = converted;
      rateSource[cur] = usable
        ? { rate: implied.rate, basedOn: implied.basedOn, source: "implied" }
        : { rate: 1, source: implied ? "too-little-movement-to-imply" : "no-transaction-detail" };
      usedXero++;
    }
  }

  return {
    balances,
    source: usedXero === 0 ? "manual-no-data" : "xero",
    fromXero: usedXero ? fromXero : null,
    typed,
    mixed: usedXero > 0 && usedTyped > 0,
    // Which rate turned each base-currency opening into account currency, and
    // where it came from. A converted figure with no stated rate is exactly the
    // kind of number this dashboard exists to stop producing.
    openingRateSource: rateSource,
  };
}

/**
 * Decide the twelve monthly overhead figures the forecast should run on.
 *
 * Three sources, in priority order, per month:
 *
 *   actual   a month that has been closed off, taken from the P&L. What was
 *            really spent, non-cash lines removed.
 *   budget   any other month, from Xero's Budget Manager. What is planned.
 *   typed    neither of the above — the figure someone entered by hand.
 *
 * That ordering is the point of the whole thing: the past comes from the books,
 * the future comes from the budget, and twelve numbers copied out of a workbook
 * once a year stop being load-bearing.
 *
 * EVERY MONTH REPORTS ITS SOURCE. A figure that silently changed where it came
 * from is worse than a wrong one, because nobody can tell which is which. The
 * UI labels each month from `sources`.
 *
 * Pure — no I/O, so it is testable without Blobs or Xero.
 *
 * @param {object} assumptions
 * @param {{opexByMonth?: object, budgetMonths?: number[]|null}} xero
 * @returns {{months: number[], sources: string[], counts: object}}
 */
export function resolveMonthlyOverheads(assumptions, xero = {}) {
  const typed = Array.isArray(assumptions.monthlyOverheads)
    ? assumptions.monthlyOverheads.map((n) => Number(n) || 0)
    : Array(12).fill(0);

  // "manual" pins the typed figures outright, for a year someone wants frozen.
  if ((assumptions.overheadSource ?? "auto") !== "auto") {
    return { months: typed, sources: Array(12).fill("typed"), counts: { typed: 12 } };
  }

  const fy = assumptions.fiscalYearStartYear;
  const through = assumptions.actualsThroughMonth || null;
  // "total" is the P&L line as reported; "cash" removes the non-cash lines.
  const basis = assumptions.overheadBasis ?? "total";
  const opex = xero.opexByMonth ?? {};
  const budget = Array.isArray(xero.budgetMonths) ? xero.budgetMonths : null;

  const months = [];
  const sources = [];
  /* THE FORWARD BASIS — what a month costs when it has not happened.
   *
   * Same twelve slots, resolved WITHOUT the actual: budget if there is one,
   * otherwise the typed figure. It exists for the runway months past the
   * fiscal year, which repeat a slot from this year.
   *
   * Repeating `months` there would have been the obvious thing and it is
   * wrong: April 2026 is closed, so months[0] is what was actually spent, and
   * April 2028 would inherit a figure from the books rather than from the plan.
   * That silently mixes "what happened once" into a forecast two years out,
   * and it gets worse every month as more of the year closes — by March the
   * entire repeated year would be actuals.
   *
   * Budget is the answer to "what will a month cost", so the runway repeats the
   * budget. */
  const forward = [];
  const forwardSources = [];
  for (let slot = 0; slot < 12; slot++) {
    const abs = 3 + slot;
    const key = `${fy + Math.floor(abs / 12)}-${String((abs % 12) + 1).padStart(2, "0")}`;
    const closed = Boolean(through) && key <= through;
    const actual = opex[key];

    // `total` is the P&L's Total Operating Expenses as reported. `cash` strips
    // the non-cash lines — revaluations and unrealised currency movements —
    // which on these books swing by tens of thousands a month in both
    // directions. June 2026 reported 72,856 and cost 106,661; the difference was
    // entirely the dollar moving. Both are stored, so this is a display choice
    // rather than something needing a re-sync.
    const figure = basis === "cash" ? actual?.cashTotal : actual?.total;
    const budgeted = budget && Number.isFinite(budget[slot]) && budget[slot] !== 0;

    // The forward basis is decided first and independently — it must never see
    // the actual, whatever this month's status is.
    forward.push(budgeted ? budget[slot] : typed[slot]);
    forwardSources.push(budgeted ? "budget" : "typed");

    // A closed month with a real figure wins. The figure can legitimately be
    // zero, so presence is tested rather than truthiness — a genuinely zero
    // month must not fall through to the budget and look like a forecast.
    if (closed && actual && Number.isFinite(figure)) {
      months.push(figure);
      sources.push("actual");
      continue;
    }
    if (budgeted) {
      months.push(budget[slot]);
      sources.push("budget");
      continue;
    }
    months.push(typed[slot]);
    sources.push("typed");
  }

  const counts = sources.reduce((acc, s) => ({ ...acc, [s]: (acc[s] || 0) + 1 }), {});
  const forwardCounts = forwardSources.reduce((acc, s) => ({ ...acc, [s]: (acc[s] || 0) + 1 }), {});
  return { months, sources, counts, forward, forwardSources, forwardCounts };
}

/**
 * Reject anything that would corrupt the model before it reaches storage.
 *
 * The UI validates too, but the UI is not the only thing that can POST here —
 * and a bad write lands in the blob that every subsequent read trusts.
 *
 * @returns {{ok: true, value: object} | {ok: false, error: string}}
 */
export function validateAssumptions(input) {
  if (typeof input !== "object" || input === null) {
    return { ok: false, error: "Body must be an object" };
  }

  const fy = Number(input.fiscalYearStartYear);
  if (!Number.isInteger(fy) || fy < 2000 || fy > 2100) {
    return { ok: false, error: "fiscalYearStartYear must be a sensible year" };
  }

  if (!Array.isArray(input.programs)) {
    return { ok: false, error: "programs must be an array" };
  }
  const seenIds = new Set();
  for (const p of input.programs) {
    if (!p || !p.id || !p.name) {
      return { ok: false, error: "every program needs an id and a name" };
    }
    if (seenIds.has(p.id)) {
      return { ok: false, error: `duplicate program id "${p.id}"` };
    }
    seenIds.add(p.id);

    for (const field of ["price", "fixedCost", "variableCostPerPax", "paxForecast"]) {
      const v = Number(p[field]);
      if (!Number.isFinite(v) || v < 0) {
        return { ok: false, error: `${p.name}: ${field} must be a number of at least 0` };
      }
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(p.startDate ?? "")) {
      return { ok: false, error: `${p.name}: startDate must be yyyy-mm-dd` };
    }
    if (!["Fall", "Spring", "Summer"].includes(p.season)) {
      return { ok: false, error: `${p.name}: season must be Fall, Spring or Summer` };
    }
  }

  for (const field of ["monthlyOverheads", "monthlyCapital", "monthlyTax"]) {
    const arr = input[field];
    if (!Array.isArray(arr) || arr.length !== 12 || arr.some((n) => !Number.isFinite(Number(n)))) {
      return { ok: false, error: `${field} must be 12 numbers, April first` };
    }
  }

  if (typeof input.fxRates !== "object" || input.fxRates === null) {
    return { ok: false, error: "fxRates must be an object" };
  }
  if (!Number.isFinite(Number(input.fxRates.NZD))) {
    return { ok: false, error: "fxRates must include a rate for NZD" };
  }

  if (typeof input.openingBalances !== "object" || input.openingBalances === null) {
    return { ok: false, error: "openingBalances must be an object keyed by currency" };
  }
  for (const [cur, v] of Object.entries(input.openingBalances)) {
    if (!Number.isFinite(Number(v))) {
      return { ok: false, error: `opening balance for ${cur} must be a number` };
    }
  }

  if (!Number.isFinite(Number(input.baseMinimumBuffer)) || Number(input.baseMinimumBuffer) < 0) {
    return { ok: false, error: "baseMinimumBuffer must be a number of at least 0" };
  }

  if (input.actualsThroughMonth != null && !/^\d{4}-\d{2}$/.test(input.actualsThroughMonth)) {
    return { ok: false, error: "actualsThroughMonth must be YYYY-MM or null" };
  }

  if (input.overheadSource != null && !["auto", "manual"].includes(input.overheadSource)) {
    return { ok: false, error: "overheadSource must be auto or manual" };
  }
  if (input.overheadBasis != null && !["total", "cash"].includes(input.overheadBasis)) {
    return { ok: false, error: "overheadBasis must be total or cash" };
  }
  if (input.xeroBudgetId != null && typeof input.xeroBudgetId !== "string") {
    return { ok: false, error: "xeroBudgetId must be a string" };
  }

  const nzdShare = input.defaultPaymentRules?.nzdReceiptShare;
  if (nzdShare != null && (!Number.isFinite(Number(nzdShare)) || Number(nzdShare) < 0 || Number(nzdShare) > 1)) {
    return { ok: false, error: "nzdReceiptShare must be a share between 0 and 1" };
  }

  // Curves decide WHICH MONTH money lands in, which is the whole output of a
  // cash forecast. A malformed one silently moves millions between months.
  for (const which of ["bookingCurve", "balanceCurve", "receiptsCurve"]) {
    const curve = input.defaultPaymentRules?.[which];
    if (curve == null) continue;
    if (!Array.isArray(curve) || curve.length === 0) {
      return { ok: false, error: `${which} must be a non-empty array` };
    }
    for (const p of curve) {
      if (!Number.isFinite(Number(p?.monthsBefore)) || Number(p.monthsBefore) < 0 || Number(p.monthsBefore) > 36) {
        return { ok: false, error: `${which}: monthsBefore must be between 0 and 36` };
      }
      if (!Number.isFinite(Number(p?.share)) || Number(p.share) < 0) {
        return { ok: false, error: `${which}: every share must be a number of at least 0` };
      }
    }
    if (curve.reduce((s, p) => s + Number(p.share), 0) <= 0) {
      return { ok: false, error: `${which}: shares cannot all be zero` };
    }
  }

  if (input.loan != null) {
    const list = input.loan.repayments;
    if (input.loan.ticked != null && (typeof input.loan.ticked !== "object" || Object.values(input.loan.ticked).some((v) => typeof v !== "boolean"))) {
      return { ok: false, error: "loan.ticked must be true or false for each repayment" };
    }
    if (!Array.isArray(list) || list.length > 60) return { ok: false, error: "loan.repayments must be a list" };
    for (const r of list) {
      if (typeof r?.include !== "boolean" || (r.month !== null && !/^\d{4}-(0[1-9]|1[0-2])$/.test(r.month ?? ""))) {
        return { ok: false, error: "every loan repayment needs a tick and a month" };
      }
      if (r.amount !== null && (!Number.isFinite(r.amount) || r.amount < 0)) {
        return { ok: false, error: "a loan repayment must be a number of at least 0, or blank for the whole balance" };
      }
    }
  }

  if (input.timing != null) {
    const t = input.timing;
    if (typeof t !== "object" || !["auto", "manual"].includes(t.mode)) {
      return { ok: false, error: "timing.mode must be auto or manual" };
    }
    if (t.completedSuppliers !== undefined && !(Array.isArray(t.completedSuppliers) && t.completedSuppliers.every((s) => /^(Fall|Spring|Summer) 20\d\d$/.test(s)))) {
      return { ok: false, error: "timing.completedSuppliers must be a list like \"Fall 2026\"" };
    }
    for (const [side, unit, lo, hi] of [["students", "monthsBefore", 0, 36], ["suppliers", "monthOffset", -24, 12]]) {
      for (const [season, curve] of Object.entries(t.manual?.[side] ?? {})) {
        if (!Array.isArray(curve) || curve.some((p) => !Number.isInteger(p?.[unit]) || p[unit] < lo || p[unit] > hi
            || !Number.isFinite(p.share) || p.share < 0)) {
          return { ok: false, error: `${season} ${side} timing: every month needs a share of at least 0` };
        }
        if (curve.length && curve.reduce((s, p) => s + p.share, 0) <= 0) {
          return { ok: false, error: `${season} ${side} timing: shares cannot all be zero` };
        }
      }
    }
  }

  // A wrong recognition month can move an entire season's revenue out of the
  // fiscal year, so this is checked rather than trusted.
  if (input.recognitionMonths != null) {
    if (typeof input.recognitionMonths !== "object") {
      return { ok: false, error: "recognitionMonths must be an object keyed by season" };
    }
    for (const [season, month] of Object.entries(input.recognitionMonths)) {
      const m = Number(month);
      if (!Number.isInteger(m) || m < 1 || m > 12) {
        return { ok: false, error: `recognition month for ${season} must be a month number 1-12` };
      }
    }
    for (const season of ["Fall", "Spring", "Summer"]) {
      if (input.recognitionMonths[season] == null) {
        return { ok: false, error: `recognitionMonths is missing ${season}` };
      }
    }
  }

  if (input.openingBalanceSource != null
      && !["xero", "manual"].includes(input.openingBalanceSource)) {
    return { ok: false, error: "openingBalanceSource must be xero or manual" };
  }

  const sources = ["manual", "avg30", "avg60", "avg90", "current"];
  if (input.planningRateSource && !sources.includes(input.planningRateSource)) {
    return { ok: false, error: `planningRateSource must be one of ${sources.join(", ")}` };
  }

  return { ok: true, value: input };
}

export default { loadAssumptions, saveAssumptions, validateAssumptions, currentFiscalYear };
