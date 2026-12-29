/**
 * The loan from Unearthed: what is owed, what has been repaid, and which
 * repayments still to come are in the cash flow. Pure, shared by the engine, the
 * page and the functions.
 *
 * THREE KINDS OF REPAYMENT
 * ------------------------
 *   recorded  a bank payment in Xero, either way. The money has moved, so it is
 *             always in the cash flow and never needs a tick. Once its month is
 *             locked the bank figures already hold it.
 *   upcoming  entered in Xero but not paid: a bill awaiting payment, or a payment
 *             dated ahead. In the cash flow only when ticked.
 *   planned   added on the page, for what is not in Xero yet. Same rule.
 *
 * Everything not ticked is outstanding.
 */

const cents = (n) => Math.round(n * 100) / 100;

/** The settings. Nothing is ticked until someone ticks it. */
export function loanSettings(assumptions) {
  return { repayments: [], ticked: {}, ...(assumptions?.loan ?? {}) };
}

/**
 * Months where the loan balance moved by something other than a bank payment: a
 * journal, or a cost one company met for the other. Worth seeing, because the
 * cash flow is right to ignore it and the balance is right to include it.
 */
export function unexplainedMoves(data) {
  const points = [...(data?.history ?? [])].sort((a, b) => a.month.localeCompare(b.month));
  const read = new Set(data?.monthsRead ?? []);
  const out = {};
  for (let i = 1; i < points.length; i++) {
    const { month } = points[i];
    if (!read.has(month)) continue;
    const moved = points[i].owed - points[i - 1].owed;
    const banked = (data.recorded ?? []).filter((r) => r.date.slice(0, 7) === month)
      .reduce((s, r) => s + (r.kind === "borrowed" ? r.amount : -r.amount), 0);
    // Exchange differences and rounding are not worth a line.
    if (Math.abs(moved - banked) > Math.max(5, Math.abs(moved) * 0.03)) out[month] = cents(moved - banked);
  }
  return out;
}

/**
 * Put every repayment in its month.
 *
 * @param settings loanSettings(assumptions)
 * @param data { owed, billed, recorded: [{id, date, amount, kind}], upcoming: [{id, date, amount, source}] }
 *   owed    the loan account's balance
 *   billed  unpaid bills already posted to the loan. Entering the bill took them
 *           off the account, but nobody has been paid, so they are still owed.
 */
export function planRepayments(settings, data, { closedThrough = null, thisMonth }) {
  const isOpen = (m) => !closedThrough || m > closedThrough;
  // The first month a repayment can still be made in.
  let first = thisMonth;
  if (closedThrough && closedThrough >= thisMonth) {
    const [y, m] = closedThrough.split("-").map(Number);
    first = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  }
  const owed = cents(Math.max(0, (Number(data?.owed) || 0) + (Number(data?.billed) || 0)));
  const byMonth = {};
  const received = {};
  const put = (m, v) => { if (v > 0) byMonth[m] = cents((byMonth[m] ?? 0) + v); };

  const recorded = (data?.recorded ?? []).map((r) => {
    const month = r.date.slice(0, 7);
    const counts = isOpen(month) && month <= thisMonth;
    if (counts && r.kind === "borrowed") received[month] = cents((received[month] ?? 0) + r.amount);
    else if (counts) put(month, r.amount);
    return { ...r, month, status: counts ? "counted" : "banked" };
  }).sort((a, b) => b.date.localeCompare(a.date));

  let left = owed;
  const take = (r, want) => {
    r.counted = cents(Math.min(want, left));
    left = cents(left - r.counted);
    put(r.month, r.counted);
    r.status = r.counted <= 0 ? "nothing-left" : r.counted < want ? "capped" : "ok";
  };

  // A bill past its date and still unpaid is due now, not in a month gone by.
  const upcoming = (data?.upcoming ?? []).map((u) => {
    const due = u.date.slice(0, 7);
    return { ...u, month: due < first ? first : due, overdue: due < first, include: Boolean(settings.ticked?.[u.id]), counted: 0, status: "unticked" };
  }).sort((a, b) => a.date.localeCompare(b.date));
  for (const u of upcoming) if (u.include) take(u, u.amount);

  const rows = (settings.repayments ?? []).map((r) => ({ ...r, counted: 0,
    status: !r.include ? "unticked" : !r.month ? "no-month" : r.month < first ? "passed" : "ok" }));
  // A repayment paid this month now shows as recorded. The plan it came from
  // gives way by that amount, or the same money would go out twice.
  let paidNow = recorded.filter((r) => r.status === "counted" && r.kind === "repaid" && r.month === first).reduce((s, r) => s + r.amount, 0);
  const live = rows.filter((r) => r.status === "ok").sort((a, b) => a.month.localeCompare(b.month));
  for (const r of live) if (r.amount !== null && r.amount !== undefined) {
    const done = r.month === first ? Math.min(paidNow, r.amount) : 0;
    paidNow -= done;
    if (done >= r.amount) r.status = "paid";
    else take(r, r.amount - done);
  }
  // Blank means whatever the others leave.
  for (const r of live) if (r.amount === null || r.amount === undefined) take(r, left);

  return { owed, included: cents(owed - left), outstanding: left, byMonth, received, recorded, upcoming, rows,
    unexplained: unexplainedMoves(data) };
}
