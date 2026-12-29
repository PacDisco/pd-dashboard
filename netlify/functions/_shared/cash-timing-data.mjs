// netlify/functions/_shared/cash-timing-data.mjs
//
// The I/O half of season timing. The arithmetic is in cash-forecast/timing.mjs.
//
//   Suppliers  read from the Xero months the hourly sync already stores. No
//              Xero call is made here.
//   Students   read from HubSpot deals: amount and date of each payment. Slow
//              enough (several pages) to be cached in a blob, which the forecast
//              reads and /api/cash-timing refreshes.
//
// Only season totals leave this module. No names, deal ids or references.

import { getStore } from "@netlify/blobs";
import { summariseStudents, summariseSuppliers } from "../../../cash-forecast/timing.mjs";
import { parseSlot, SLOT_PROPS } from "./deal-payments.mjs";
import { parseSeasonOption } from "./cash-cost-curve.mjs";
import { fiscalMonthKeys } from "./cash-xero.mjs";

const HUBSPOT = "https://api.hubapi.com";
const STORE = "cash-timing";
const KEY = "students";
/** How long a HubSpot read is reused before the page asks for a new one. */
export const STUDENTS_FRESH_MS = 30 * 60 * 1000;

// Same pipelines as the enrollment dashboard.
export const PIPELINES = {
  "694619955": { season: "Summer", mini: false },
  "74958084": { season: "Fall", mini: false },
  "74759274": { season: "Spring", mini: false },
  "74958085": { season: "Fall", mini: true },
  "74755425": { season: "Spring", mini: true },
};

const store = () => getStore({ name: STORE, consistency: "strong" });

/**
 * One payment slot. Two formats are in use:
 *   "2250, pi_3TP4…, 2026-04-23"                 amount, reference, date
 *   "Payment Reference - …\n…\nAmount - USD $…"   older, and never dated
 */
export function readSlot(n, raw) {
  const slot = parseSlot(n, raw);
  if (slot.amount != null) return { amount: slot.amount, date: slot.date };
  const m = /\bAmount\s*-\s*USD\s*\$?\s*([\d,]+(?:\.\d+)?)/i.exec(slot.raw)
    ?? /\bTotal\s*-\s*USD\s*\$?\s*([\d,]+(?:\.\d+)?)/i.exec(slot.raw);
  return { amount: m ? Number(m[1].replace(/,/g, "")) : 0, date: null };
}

/** HubSpot deals → the plain rows summariseStudents takes. Pure. */
export function dealRows(deals, excludedStages = new Set()) {
  const rows = [];
  for (const { properties: p = {} } of deals) {
    const line = PIPELINES[p.pipeline];
    const year = Number(String(p.travel_year ?? "").trim().split(" ").pop());
    const program = String(p.pd_program ?? "").toLowerCase();
    // The same exclusions the enrollment dashboard makes, so the two agree.
    if (!line || !Number.isInteger(year) || excludedStages.has(p.dealstage)) continue;
    if (!program || program === "dropped" || program.includes("college credit")) continue;
    const payments = SLOT_PROPS.map((prop, i) => (p[prop] ? readSlot(i + 1, p[prop]) : null))
      .filter((x) => x && x.amount > 0);
    const logged = Number.parseFloat(p.total_amount_paid);
    const totalPaid = logged > 0 ? logged : payments.reduce((s, x) => s + x.amount, 0);
    if (!(totalPaid > 0)) continue;
    rows.push({ season: line.season, year, mini: line.mini || program.includes("mini"), totalPaid, payments });
  }
  return rows;
}

async function hubspot(token, path, body) {
  const res = await fetch(`${HUBSPOT}${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  });
  // Thrown, never skipped. Half the deals would read as half the money paid.
  if (!res.ok) throw new Error(`HubSpot returned ${res.status}`);
  return res.json();
}

async function lostStages(token) {
  const out = new Set();
  for (const pipeline of (await hubspot(token, "/crm/v3/pipelines/deals")).results ?? []) {
    if (!PIPELINES[pipeline.id]) continue;
    for (const s of pipeline.stages ?? []) {
      const lost = String(s.metadata?.isClosed) === "true" && Number.parseFloat(s.metadata?.probability) === 0;
      if (lost || /closed lost|cancell?ed/i.test(s.label ?? "")) out.add(s.id);
    }
  }
  return out;
}

/** Read HubSpot now and cache the result. */
export async function refreshStudents(token, today = new Date()) {
  const excluded = await lostStages(token);
  const deals = [];
  let after;
  do {
    const page = await hubspot(token, "/crm/v3/objects/deals/search", {
      // From last year on: last year supplies the shape. The enrollment
      // endpoint starts at this year, so it could never have supplied one.
      filterGroups: [{ filters: [{ propertyName: "travel_year", operator: "GTE", value: String(today.getUTCFullYear() - 1) }] }],
      properties: ["pipeline", "travel_year", "pd_program", "dealstage", "total_amount_paid", ...SLOT_PROPS],
      limit: 200,
      ...(after ? { after } : {}),
    });
    deals.push(...(page.results ?? []));
    after = page.paging?.next?.after;
  } while (after);

  const record = { ...summariseStudents(dealRows(deals, excluded), today.toISOString().slice(0, 7)), fetchedAt: today.toISOString() };
  record.collected.asOf = record.fetchedAt;
  await store().setJSON(KEY, record);
  return record;
}

export async function cachedStudents() {
  return store().get(KEY, { type: "json" });
}

/** Stored Xero months → supplier timing. Pure. */
export function supplierInputs(opexByMonth, costsByMonth) {
  const monthly = {};
  const tagged = {};
  for (const [key, rec] of Object.entries(opexByMonth)) {
    if (Number.isFinite(rec?.programCostCash)) monthly[key] = rec.programCostCash;
  }
  for (const [key, costs] of Object.entries(costsByMonth)) {
    const category = Object.keys(costs?.byCategory ?? {}).find((c) => /season/i.test(c));
    for (const [option, amount] of Object.entries(costs?.byCategory?.[category] ?? {})) {
      const season = parseSeasonOption(option);
      if (!season?.year) continue;
      (tagged[key] ??= {})[`${season.season} ${season.year}`] = (tagged[key][`${season.season} ${season.year}`] ?? 0) + amount;
    }
  }
  return { monthly, tagged };
}

/** Suppliers from the stored Xero months: this fiscal year and the last. */
export async function loadSuppliers(today = new Date()) {
  const latest = await getStore({ name: "cash-xero" }).get("latest", { type: "json" });
  const tenantId = latest?.orgs?.[0]?.tenantId;
  if (!tenantId) return null;
  const fy = today.getUTCMonth() >= 3 ? today.getUTCFullYear() : today.getUTCFullYear() - 1;
  const now = today.toISOString().slice(0, 7);
  const keys = [fy - 1, fy].flatMap((y) => fiscalMonthKeys(y, new Date(`${y + 1}-03-31T00:00:00Z`))).filter((k) => k < now);
  const opexStore = getStore({ name: "cash-xero-opex" });
  const txStore = getStore({ name: "cash-xero-tx" });
  const [opex, tx] = await Promise.all([
    Promise.all(keys.map((k) => opexStore.get(`${tenantId}/${k}`, { type: "json" }))),
    Promise.all(keys.map((k) => txStore.get(`${tenantId}/${k}`, { type: "json" }))),
  ]);
  const { monthly, tagged } = supplierInputs(
    Object.fromEntries(keys.map((k, i) => [k, opex[i]])),
    Object.fromEntries(keys.map((k, i) => [k, tx[i]?.costs])));
  return summariseSuppliers(monthly, tagged);
}

/** Both halves, each allowed to be missing. */
export async function loadTimingData() {
  const safe = (p, what) => p.catch((err) => {
    console.warn(`[cash-timing] ${what} read failed: ${err.message}`);
    return null;
  });
  const [students, suppliers] = await Promise.all([safe(cachedStudents(), "student"), safe(loadSuppliers(), "supplier")]);
  return { students, suppliers };
}
