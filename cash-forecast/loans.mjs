/**
 * The loan from Unearthed: what is owed, and which repayments are in the cash
 * flow. Pure, shared by the engine, the page and the functions.
 *
 * WHAT COMES FROM WHERE
 * ---------------------
 * Xero holds the balance and what has been repaid. It has no future repayment
 * dates, so the month of a planned repayment is chosen on the page. A repayment
 * only reaches the cash flow when it is ticked. Everything else stays
 * outstanding.
 */

const cents = (n) => Math.round(n * 100) / 100;

/** The settings with one unticked repayment for the whole balance as the start. */
export function loanSettings(assumptions) {
  return assumptions?.loan ?? { repayments: [{ id: "r1", month: null, amount: null, include: false }] };
}

/** Repaid in each month: how far the balance fell from one month to the next. */
export function repaidByMonth(data) {
  const out = {};
  const points = [...(data?.history ?? [])].sort((a, b) => a.month.localeCompare(b.month));
  for (let i = 1; i < points.length; i++) {
    const fell = points[i - 1].owed - points[i].owed;
    if (fell > 0.5) out[points[i].month] = cents(fell);
  }
  return out;
}

/**
 * Work out every planned repayment.
 *
 * A repayment already made after the last locked month is in Xero's loan balance
 * but not in the bank balance the forecast starts from. So those amounts are
 * added back before planned repayments are taken off: a ticked repayment stays
 * in the month it is paid and is never counted twice.
 *
 * @returns {{ owed, base, included, outstanding, byMonth, rows }}
 *   owed         Xero's balance now
 *   outstanding  what is still owed after every ticked repayment
 *   rows         each repayment with `counted` and a `status`:
 *                ok | unticked | no-month | locked | passed | nothing-left | capped
 */
export function planRepayments(loan, data, { closedThrough = null, thisMonth }) {
  const owed = Math.max(0, Number(data?.owed) || 0);
  const repaid = repaidByMonth(data);
  const isOpen = (m) => !closedThrough || m > closedThrough;
  const base = cents(owed + Object.entries(repaid)
    .filter(([m]) => isOpen(m) && m <= thisMonth).reduce((s, [, v]) => s + v, 0));

  const rows = (loan?.repayments ?? []).map((r) => ({ ...r, counted: 0,
    status: !r.include ? "unticked" : !r.month ? "no-month" : !isOpen(r.month) ? "locked" : "ok" }));
  const byMonth = {};
  let left = base;
  const take = (r, want) => {
    // A month that has passed holds only what Xero shows was really repaid.
    const most = r.month < thisMonth ? Math.min(want, Math.max(0, (repaid[r.month] ?? 0) - (byMonth[r.month] ?? 0))) : want;
    r.counted = cents(Math.min(most, left));
    left = cents(left - r.counted);
    if (r.counted > 0) byMonth[r.month] = cents((byMonth[r.month] ?? 0) + r.counted);
    if (r.month < thisMonth && r.counted < want) r.status = "passed";
    else if (r.counted <= 0) r.status = "nothing-left";
    else if (r.counted < want) r.status = "capped";
  };
  const live = rows.filter((r) => r.status === "ok").sort((a, b) => a.month.localeCompare(b.month));
  // Fixed amounts first; a blank amount means "whatever is left".
  for (const r of live) if (r.amount !== null && r.amount !== undefined) take(r, r.amount);
  for (const r of live) if (r.amount === null || r.amount === undefined) take(r, left);

  const included = cents(base - left);
  return { owed, base, included, outstanding: left, byMonth, rows, repaid };
}
