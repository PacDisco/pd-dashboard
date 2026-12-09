// schedule-kit.mjs — a UE trip's payment schedule (deposit + instalments).
//
// Set per Unearthed Program on the dashboard (Trips & links → trip → Payment
// schedule), stored in Neon (ue_trip_schedules) and copied to the program
// record in HubSpot (payment_date_N / payment_amount_N), which is what the
// student and leader portals charge from. Trips with no dashboard schedule
// keep using whatever is in HubSpot.
//
// Pure — used by the dashboard API, the editor and the tests.

/** HubSpot has payment_date_1..10 / payment_amount_1..10 on the program object. */
export const MAX_ROWS = 10;

const round2 = (n) => Math.round(n * 100) / 100;
const ISO = /^\d{4}-\d{2}-\d{2}$/;

export function validDate(s) {
  if (!ISO.test(String(s || ""))) return false;
  const [y, m, d] = String(s).split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function amountOf(v) {
  if (v == null || String(v).trim() === "") return null;
  const n = parseFloat(String(v).replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) ? round2(n) : NaN;
}

/**
 * Rows from the editor → { rows: [{ date, amount }] } or { error }.
 * Completely blank rows are dropped. Row 1 is the deposit, paid on
 * application, so it has no due date (date: null — the portals don't show one
 * for the deposit either); every later payment needs one.
 */
export function cleanSchedule(input) {
  if (!Array.isArray(input)) return { error: "The schedule must be a list of payments." };
  const filled = (r) => amountOf(r?.amount) != null || String(r?.date || "").trim() !== "";
  if (!input.some(filled)) return { error: "Add at least the deposit." };
  const [first, ...rest] = input;
  const deposit = amountOf(first?.amount);
  if (deposit == null || Number.isNaN(deposit) || !(deposit > 0)) return { error: "Enter an amount for the deposit." };
  if (deposit > 1000000) return { error: "The amount for the deposit looks wrong." };
  const rows = [{ date: null, amount: deposit }];
  for (const r of rest) {
    if (!filled(r)) continue; // blank rows are dropped
    const n = rows.length + 1;
    const date = String(r.date || "").trim();
    const amount = amountOf(r.amount);
    if (amount == null || Number.isNaN(amount) || !(amount > 0)) return { error: `Enter an amount for payment ${n}.` };
    if (amount > 1000000) return { error: `The amount for payment ${n} looks wrong.` };
    if (!validDate(date)) return { error: `Enter a due date for payment ${n}.` };
    rows.push({ date, amount });
  }
  if (rows.length > MAX_ROWS) return { error: `HubSpot holds up to ${MAX_ROWS} payments per trip.` };
  for (let i = 2; i < rows.length; i++) {
    if (rows[i].date < rows[i - 1].date) return { error: `Payment ${i + 1} is due before payment ${i} — put the payments in date order.` };
  }
  return { rows };
}

export const scheduleTotal = (rows) => round2((rows || []).reduce((s, r) => s + Number(r.amount || 0), 0));

/**
 * The HubSpot PATCH properties for a schedule: every one of the 10 slots, with
 * unused ones blanked so an old, longer schedule can't leave rows behind.
 */
export function toHubSpotProps(rows) {
  const out = {};
  for (let i = 1; i <= MAX_ROWS; i++) {
    const r = rows[i - 1];
    out[`payment_date_${i}`] = r && r.date ? r.date : "";
    out[`payment_amount_${i}`] = r ? String(r.amount) : "";
  }
  return out;
}

export const HUBSPOT_SCHEDULE_PROPS = Array.from({ length: MAX_ROWS }, (_, i) => [`payment_date_${i + 1}`, `payment_amount_${i + 1}`]).flat();

/** A program record's properties → [{ date, amount }] (rows without an amount skipped). */
export function fromHubSpot(props) {
  const p = props || {};
  const rows = [];
  for (let i = 1; i <= MAX_ROWS; i++) {
    const amount = amountOf(p[`payment_amount_${i}`]);
    if (amount == null || Number.isNaN(amount) || amount <= 0) continue;
    const raw = String(p[`payment_date_${i}`] || "").trim();
    // HubSpot returns date properties as "YYYY-MM-DD" (or an ISO timestamp / epoch ms on some reads).
    let date = raw.slice(0, 10);
    if (/^\d{10,}$/.test(raw)) date = new Date(Number(raw)).toISOString().slice(0, 10);
    rows.push({ date: rows.length === 0 ? null : validDate(date) ? date : "", amount });
  }
  return rows;
}

/** Same payments? The deposit's date is ignored (it's due on application). */
export function sameSchedule(a, b) {
  if ((a || []).length !== (b || []).length) return false;
  return a.every((r, i) => (i === 0 || (r.date || "") === (b[i].date || "")) && Math.abs(Number(r.amount) - Number(b[i].amount)) < 0.005);
}

function addMonths(iso, n) {
  const [y, m, d] = iso.split("-").map(Number);
  const target = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, last));
  return target.toISOString().slice(0, 10);
}

/**
 * "Deposit, then N equal payments": the trip price is split into the deposit
 * (due on application) plus `count` instalments, `everyMonths` apart from
 * `firstDate`. Cents are
 * rounded down on each instalment and the last one takes the remainder, so
 * the schedule always adds up to the price exactly.
 */
export function generateSchedule({ price, deposit, count, firstDate, everyMonths = 1 }) {
  const P = amountOf(price), D = amountOf(deposit), N = Number(count), M = Number(everyMonths);
  if (!(P > 0)) return { error: "Enter the trip price." };
  if (!(D > 0) || D >= P) return { error: "The deposit must be more than 0 and less than the trip price." };
  if (!Number.isInteger(N) || N < 1 || N > MAX_ROWS - 1) return { error: `Instalments after the deposit: 1–${MAX_ROWS - 1}.` };
  if (!validDate(firstDate)) return { error: "Enter the first instalment date." };
  if (!Number.isInteger(M) || M < 1 || M > 12) return { error: "Months between instalments: 1–12." };
  const rest = round2(P - D);
  const each = Math.floor((rest / N) * 100) / 100;
  const rows = [{ date: null, amount: D }];
  for (let i = 0; i < N; i++) {
    const amount = i === N - 1 ? round2(rest - each * (N - 1)) : each;
    rows.push({ date: addMonths(firstDate, i * M), amount });
  }
  return { rows };
}
