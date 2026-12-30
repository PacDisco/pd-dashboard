/**
 * WHEN money moves, by season: the curves, where they come from, and how what
 * has already been paid changes what is still to come.
 *
 * Pure: no I/O, no clock. The browser, the engine and the functions all import
 * this one copy, for the same reason engine.mjs is shared.
 *
 * TWO JOBS
 * --------
 *  1. SHAPE. Each season follows the most recent earlier year of the SAME
 *     season (Fall 2027 follows Fall 2026). Student shapes come from the dated
 *     payments on HubSpot deals, supplier shapes from Xero's cash-basis P&L.
 *     A year is only used once it has finished and enough of it is dated;
 *     until then the measured starting curves below stand in.
 *  2. EARLY OR LATE. Money already paid is taken off the season's total and only
 *     the rest is spread over the months left. Paid early: less to come. Paid
 *     late: the unpaid part moves into the months that remain.
 */

export const SEASON_LIST = ["Fall", "Spring", "Summer"];

/** Calendar month each season starts in. Minis start a month after semesters. */
export const START_MONTH = { Fall: 9, Spring: 2, Summer: 7 };
export const MINI_START_MONTH = { Fall: 10, Spring: 3, Summer: 7 };

/* Measured 30 December 2026, used until an automatic year qualifies.
 * Students: Fall = Fall 2026 dated instalments (HubSpot). Spring = Spring 2026
 * invoice settlement dates (Xero), so deposits read slightly late. Summer =
 * Summer 2026 dated instalments, 20 deals.
 * Suppliers: Fall = Jul–Nov 2025 and 2026 together, Spring = Dec 2025–Apr 2026,
 * both cash basis. Summer has never been measured: it is the old assumption. */
export const BASELINE_STUDENTS = {
  Fall: [
    { monthsBefore: 6, share: 0.013 }, { monthsBefore: 5, share: 0.045 },
    { monthsBefore: 4, share: 0.018 }, { monthsBefore: 3, share: 0.366 },
    { monthsBefore: 2, share: 0.174 }, { monthsBefore: 1, share: 0.281 },
    { monthsBefore: 0, share: 0.103 },
  ],
  Spring: [
    { monthsBefore: 3, share: 0.20 }, { monthsBefore: 2, share: 0.29 },
    { monthsBefore: 1, share: 0.37 }, { monthsBefore: 0, share: 0.14 },
  ],
  Summer: [
    { monthsBefore: 6, share: 0.048 }, { monthsBefore: 5, share: 0.053 },
    { monthsBefore: 4, share: 0.296 }, { monthsBefore: 3, share: 0.230 },
    { monthsBefore: 2, share: 0.327 }, { monthsBefore: 1, share: 0.031 },
    { monthsBefore: 0, share: 0.015 },
  ],
};
export const BASELINE_SUPPLIERS = {
  Fall: [
    { monthOffset: -2, share: 0.08 }, { monthOffset: -1, share: 0.14 },
    { monthOffset: 0, share: 0.39 }, { monthOffset: 1, share: 0.29 },
    { monthOffset: 2, share: 0.10 },
  ],
  Spring: [
    { monthOffset: -2, share: 0.17 }, { monthOffset: -1, share: 0.15 },
    { monthOffset: 0, share: 0.42 }, { monthOffset: 1, share: 0.20 },
    { monthOffset: 2, share: 0.06 },
  ],
  Summer: [
    { monthOffset: -1, share: 0.25 }, { monthOffset: 0, share: 0.45 },
    { monthOffset: 1, share: 0.25 }, { monthOffset: 2, share: 0.05 },
  ],
};
const BASELINE_LABEL = {
  students: { Fall: "Starting curve (Fall 2026)", Spring: "Starting curve (Spring 2026)", Summer: "Starting curve (Summer 2026)" },
  suppliers: { Fall: "Starting curve (Fall 2025 and 2026)", Spring: "Starting curve (Spring 2026)", Summer: "Old assumption, never measured" },
};

export const DEFAULT_TIMING = { mode: "auto", adjustSuppliers: true, manual: { students: {}, suppliers: {} } };

/** Fill in the timing settings on a model saved before they existed. */
export function withTimingDefaults(assumptions) {
  if (!assumptions || assumptions.timing) return assumptions;
  return { ...assumptions, timing: structuredClone(DEFAULT_TIMING) };
}

/* ---------------- months ---------------- */

export const monthIndex = (key) => Number(key.slice(0, 4)) * 12 + Number(key.slice(5, 7)) - 1;
export const indexToKey = (i) => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`;
export const shiftKey = (key, n) => indexToKey(monthIndex(key) + n);

/** Share of the current month still to run, so a month nearly over is not
 *  forecast to collect a whole month's money again. */
export function monthLeft(today) {
  const days = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0)).getUTCDate();
  return (days - today.getUTCDate() + 1) / days;
}

/* ---------------- choosing a curve ---------------- */

/**
 * The curve for one season departing in `year`.
 * @param side "students" | "suppliers"
 * @returns {{points: object[], source: string, year: number|null, kind: "manual"|"auto"|"baseline"}}
 */
export function seasonCurve(assumptions, side, season, year) {
  const timing = assumptions.timing ?? DEFAULT_TIMING;
  const baseline = (side === "students" ? BASELINE_STUDENTS : BASELINE_SUPPLIERS)[season];
  if (timing.mode === "manual") {
    const own = timing.manual?.[side]?.[season];
    if (own?.length && own.some((p) => p.share > 0)) return { points: own, source: "Typed in", year: null, kind: "manual" };
  } else {
    const found = (assumptions.timingData?.[side]?.curves ?? [])
      .filter((c) => c.season === season && c.year < year && c.points?.length)
      .sort((a, b) => b.year - a.year)[0];
    if (found) return { points: found.points, source: `${season} ${found.year}`, year: found.year, kind: "auto" };
  }
  return { points: baseline, source: BASELINE_LABEL[side][season], year: null, kind: "baseline" };
}

/* ---------------- measuring a year ---------------- */

const round4 = (n) => Math.round(n * 10_000) / 10_000;

/** A season's start month as "YYYY-MM". */
export function seasonStart(season, year, mini = false) {
  return `${year}-${String((mini ? MINI_START_MONTH : START_MONTH)[season]).padStart(2, "0")}`;
}

/**
 * Student payments, reduced to what the forecast needs. No names come out.
 *
 * @param deals [{ season, year, mini, totalPaid, payments: [{amount, date|null}] }]
 * @param thisMonth "YYYY-MM"
 */
export function summariseStudents(deals, thisMonth, { minCoverage = 0.8, minTotal = 50_000 } = {}) {
  const groups = new Map();
  for (const d of deals) {
    const key = `${d.season} ${d.year}`;
    if (!groups.has(key)) groups.set(key, { season: d.season, year: d.year, paid: 0, dated: 0, byMonth: {}, byOffset: {} });
    const g = groups.get(key);
    g.paid += d.totalPaid;
    const start = monthIndex(seasonStart(d.season, d.year, d.mini));
    // The deal's own total is what was collected. If its dated instalments add
    // to more than that (a refund lowers the total, not the instalments), scale
    // them, so a month can never carry money the deal does not have.
    const dated = d.payments.filter((p) => p.date && p.amount > 0 && p.date.slice(0, 7) <= thisMonth);
    const sum = dated.reduce((s, p) => s + p.amount, 0);
    const scale = sum > d.totalPaid && sum > 0 ? d.totalPaid / sum : 1;
    for (const p of dated) {
      const month = p.date.slice(0, 7);
      const amount = p.amount * scale;
      g.dated += amount;
      g.byMonth[month] = (g.byMonth[month] ?? 0) + amount;
      // Anything a year or more out counts as twelve; after the start, as the start.
      const before = Math.min(12, Math.max(0, start - monthIndex(month)));
      g.byOffset[before] = (g.byOffset[before] ?? 0) + amount;
    }
  }

  const collected = { currency: "USD", bySeason: {}, byMonth: {} };
  const curves = [];
  const notUsed = [];
  for (const [key, g] of groups) {
    collected.bySeason[key] = Math.round(g.paid * 100) / 100;
    collected.byMonth[key] = Object.fromEntries(Object.entries(g.byMonth).sort().map(([k, v]) => [k, Math.round(v * 100) / 100]));
    const finished = monthIndex(thisMonth) > monthIndex(seasonStart(g.season, g.year, true));
    if (!finished) continue;
    const coverage = g.paid > 0 ? g.dated / g.paid : 0;
    if (coverage < minCoverage || g.dated < minTotal) {
      notUsed.push({ season: g.season, year: g.year, reason: coverage < minCoverage
        ? `only ${Math.round(coverage * 100)}% of the money has a payment date` : "too little money to measure" });
      continue;
    }
    curves.push({
      season: g.season, year: g.year, coverage: round4(coverage), total: Math.round(g.dated),
      points: Object.entries(g.byOffset).map(([n, v]) => ({ monthsBefore: Number(n), share: round4(v / g.dated) }))
        .sort((a, b) => b.monthsBefore - a.monthsBefore),
    });
  }
  return { collected, curves, notUsed };
}

/** Season tags are trusted only when they explain this much of program cost. */
export const TAG_COVERAGE = 0.8;

/**
 * Supplier payments: the monthly cash paid, each finished season's shape, and
 * (when Xero's Season tags are good enough) how much each season has been paid.
 *
 * WITHOUT TAGS a season's shape is read off the calendar: the five months from
 * two before its start to two after. Fall is Jul–Nov and Spring is Dec–Apr,
 * which do not overlap. Summer sits inside Fall's run-up, so it cannot be
 * separated that way and keeps its fallback until tags can do it.
 *
 * @param monthly { "2026-04": 38797 }  cash-basis program cost, finished months only
 * @param tagged  { "2026-04": { "Fall 2026": 1234 } }  tagged spend, already parsed
 */
export function summariseSuppliers(monthly, tagged = {}, { minTotal = 50_000 } = {}) {
  const months = Object.keys(monthly).sort();
  const last = months[months.length - 1] ?? null;
  const known = new Set(months);
  const sum = (o) => Object.values(o ?? {}).reduce((s, v) => s + v, 0);

  const usable = (keys) => {
    const cost = keys.reduce((s, k) => s + monthly[k], 0);
    const tags = keys.reduce((s, k) => s + sum(tagged[k]), 0);
    return cost > 0 && tags / cost >= TAG_COVERAGE && tags / cost <= 1.25;
  };

  const curves = [];
  if (last) {
    const years = new Set(months.map((k) => Number(k.slice(0, 4))));
    for (const season of SEASON_LIST) for (const year of years) {
      const start = seasonStart(season, year);
      const window = [-2, -1, 0, 1, 2].map((n) => shiftKey(start, n));
      if (!window.every((k) => known.has(k))) continue;
      const name = `${season} ${year}`;
      const byTag = usable(window);
      if (!byTag && season === "Summer") continue;
      const amounts = window.map((k) => (byTag
        // Scaled to the month's real cash, so an untagged slice is shared out
        // rather than lost.
        ? Math.max(0, monthly[k] * (tagged[k]?.[name] ?? 0) / (sum(tagged[k]) || 1))
        : Math.max(0, monthly[k])));
      const total = amounts.reduce((s, v) => s + v, 0);
      if (total < minTotal) continue;
      curves.push({ season, year, basis: byTag ? "tags" : "calendar", total: Math.round(total),
        points: amounts.map((v, i) => ({ monthOffset: i - 2, share: round4(v / total) })) });
    }
  }

  // The last twelve months decide whether tags can say who has been paid.
  const recent = months.slice(-12);
  let paidBySeason = null;
  if (recent.length && usable(recent)) {
    paidBySeason = {};
    for (const k of months) {
      const t = sum(tagged[k]);
      if (!(t > 0)) continue;
      for (const [name, v] of Object.entries(tagged[k])) {
        (paidBySeason[name] ??= {})[k] = monthly[k] * v / t;
      }
    }
  }
  return { monthly, last, curves, paidBySeason };
}

/* ---------------- spreading what is left ---------------- */

/**
 * Spread `remaining` over the points still open, in the curve's proportions.
 * With no point left it lands in `fallback`, or nowhere if that is null.
 */
export function spreadRemaining(remaining, points, fallback = null) {
  const total = points.reduce((s, p) => s + p.share, 0);
  if (!(remaining > 0)) return [];
  if (total > 0) return points.map((p) => ({ key: p.key, amount: remaining * p.share / total }));
  return fallback ? [{ key: fallback, amount: remaining }] : [];
}

/**
 * Supplier payments still to come, for every season at once.
 *
 * They are worked out together because, without tags, one month's Xero total has
 * to be shared between the seasons being paid that month. It is shared in
 * proportion to what each was planned to cost, which is an estimate and is
 * labelled as one on the page.
 *
 * @param groups [{ name, season, year, total, start: "YYYY-MM", points: [{monthOffset, share}] }]
 * @param completed season names ("Fall 2026") marked complete by hand: whatever
 *   is left of the plan was saved, so nothing more is forecast for them.
 * @returns {{ planned: {key: amount}, actual: {key: amount}, status: object[], warnings: string[] }}
 *   planned: what the forecast should place in each month
 *   actual:  months not locked yet whose real Xero total is known, placed whole
 */
export function supplierSchedule(groups, data, { closedThrough = null, adjust = true, completed = [] } = {}) {
  const planned = {};
  const actual = {};
  const warnings = [];
  const add = (o, k, v) => { if (v) o[k] = (o[k] ?? 0) + v; };

  const shaped = groups.map((g) => {
    const total = g.points.reduce((s, p) => s + p.share, 0) || 1;
    return { ...g, plan: g.points.map((p) => ({ key: shiftKey(g.start, p.monthOffset), share: p.share / total })) };
  });

  const monthly = data?.monthly ?? {};
  const last = data?.last ?? null;
  const usable = adjust && last;
  const paid = Object.fromEntries(shaped.map((g) => [g.name, {}]));
  if (usable) {
    for (const [key, amount] of Object.entries(monthly)) {
      if (key > last) continue;
      if (data.paidBySeason) {
        for (const g of shaped) add(paid[g.name], key, data.paidBySeason[g.name]?.[key] ?? 0);
        continue;
      }
      const weights = shaped.map((g) => g.total * g.plan.filter((p) => p.key === key).reduce((s, p) => s + p.share, 0));
      const all = weights.reduce((s, w) => s + w, 0);
      if (all > 0) shaped.forEach((g, i) => add(paid[g.name], key, Math.max(0, amount) * weights[i] / all));
    }
  }

  const status = [];
  for (const g of shaped) {
    const first = g.plan.reduce((m, p) => (p.key < m ? p.key : m), g.plan[0].key);
    const end = g.plan.reduce((m, p) => (p.key > m ? p.key : m), g.plan[0].key);
    // Every month since this season started spending has to be known. One missing
    // month would look like a late payment and push real money forward.
    let complete = Boolean(usable) && (!closedThrough || last >= closedThrough);
    if (complete) {
      for (let k = first; k <= last; k = shiftKey(k, 1)) if (!(k in monthly)) { complete = false; break; }
    }
    const done = completed.includes(g.name);
    if (done && !complete) {
      // Months not known to be paid stay out; locked months keep the plan.
      for (const p of g.plan) if (closedThrough && p.key <= closedThrough) add(planned, p.key, g.total * p.share);
      status.push({ season: g.season, year: g.year, planned: g.total, paid: null, expected: null, remaining: 0, completed: true });
      continue;
    }
    if (!complete) {
      for (const p of g.plan) add(planned, p.key, g.total * p.share);
      status.push({ season: g.season, year: g.year, planned: g.total, paid: null, expected: null, remaining: null });
      continue;
    }
    const soFar = Object.values(paid[g.name]).reduce((s, v) => s + v, 0);
    const remaining = done ? 0 : Math.max(0, g.total - soFar);
    const next = shiftKey(last, 1);
    // Locked months keep the plan, because the page shows it beside the actual.
    for (const p of g.plan) if (closedThrough && p.key <= closedThrough) add(planned, p.key, g.total * p.share);
    // One month past the end of the curve is still "late"; after that an unpaid
    // balance is far more likely to be a season that cost less than planned.
    const placed = spreadRemaining(remaining, g.plan.filter((p) => p.key > last), next === shiftKey(end, 1) ? next : null);
    for (const s of placed) add(planned, s.key, s.amount);
    const expected = g.total * g.plan.filter((p) => p.key <= last).reduce((s, p) => s + p.share, 0);
    status.push({ season: g.season, year: g.year, planned: g.total, paid: soFar, expected,
      remaining: placed.reduce((s, p) => s + p.amount, 0), estimated: !data.paidBySeason, ...(done ? { completed: true } : {}) });
    if (!done && soFar > g.total * 1.05 && g.total > 0) {
      warnings.push(`${g.name}: suppliers have been paid about ${Math.round(soFar).toLocaleString("en-NZ")} NZD against ${Math.round(g.total).toLocaleString("en-NZ")} planned, so no more is forecast. If more bills are due, raise the costs on the Programs tab.`);
    }
  }

  // Finished months that are not locked yet: use what Xero says was paid.
  if (usable && (!closedThrough || last >= closedThrough)) {
    for (const [key, amount] of Object.entries(monthly)) {
      if (key <= last && (!closedThrough || key > closedThrough)) {
        actual[key] = amount;
        delete planned[key];
      }
    }
  }
  return { planned, actual, status, warnings };
}
