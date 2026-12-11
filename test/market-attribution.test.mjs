// npm run test:market
// Shared real-source / market / platform rules (Marketing Performance + Lead
// Sources), and the Applications step of the funnel. No network.
import test from "node:test";
import assert from "node:assert/strict";
import { realChannel, platformOf, marketOf, normalizeCountry } from "../netlify/functions/_shared/market-attribution.mjs";
import { applicationsByMonth, recoverOffline } from "../netlify/functions/sales-funnel-data.mjs";
import { buildLeads } from "../netlify/functions/lead-sources.mjs";

test("real source: HubSpot first, then the site's first touch, then Offline recovery", () => {
  assert.equal(realChannel({ hs_analytics_source: "PAID_SEARCH" }), "Paid Search");
  // Quiz lead created through the API: Offline in HubSpot, Paid Social on the site.
  assert.equal(realChannel({ hs_analytics_source: "OFFLINE", pd_first_channel: "Paid Social" }, recoverOffline), "Paid Social");
  assert.equal(realChannel({ hs_analytics_source: "OFFLINE" }, recoverOffline), "Unknown (offline)");
});

test("platform from the most specific source text", () => {
  assert.equal(platformOf({ pd_first_source: "facebook" }), "Meta");
  assert.equal(platformOf({ pd_first_source: "ig" }), "Meta");
  assert.equal(platformOf({ hs_analytics_source_data_1: "TikTok" }), "TikTok");
  assert.equal(platformOf({ original_source_drill_down_3: "adwords" }), "Google Ads");
  assert.equal(platformOf({ pd_first_campaign: "Performance Max - Europe" }), "Google Ads");
  assert.equal(platformOf({ pd_first_source: "goabroad.com" }), "Other");
});

test("market: stated country, then browsing country, normalised; else Unknown", () => {
  assert.equal(marketOf({ country: "USA", ip_country: "canada" }), "United States");
  assert.equal(marketOf({ ip_country: "netherlands" }), "Netherlands");
  assert.equal(marketOf({ country: "Holland" }), "Netherlands");
  assert.equal(marketOf({ country: "brasil" }), "Brazil");
  assert.equal(marketOf({}), "Unknown");
  assert.equal(normalizeCountry("trinidad and tobago"), "Trinidad and Tobago");
});

test("applications: one per person per month, earliest submission, inside the range only", () => {
  const rows = applicationsByMonth([
    { email: "a@x", at: "2026-11-03 10:00:00" },
    { email: "a@x", at: "2026-11-20 10:00:00" },   // same person, same month → once
    { email: "a@x", at: "2026-12-01 09:00:00" },   // next month counts again
    { email: "b@x", at: "2026-10-30 23:00:00" },   // outside range
    { email: "", at: "2026-11-05 10:00:00" },
    { email: "c@x", at: "not a date" }
  ], ["2026-11", "2026-12"]);
  assert.deepEqual(rows.map((r) => `${r.email} ${r.ym}`).sort(), ["a@x 2026-11", "a@x 2026-12"]);
});

test("Lead Sources rows carry market and, for paid leads, platform", () => {
  const leads = buildLeads([
    { id: "1", properties: { email: "p@x", createdate: "2026-12-01T00:00:00Z", hs_analytics_source: "OFFLINE", pd_first_channel: "Paid Social", pd_first_source: "tiktok", ip_country: "united states" } },
    { id: "2", properties: { email: "o@x", createdate: "2026-12-01T00:00:00Z", hs_analytics_source: "ORGANIC_SEARCH", country: "Netherlands" } }
  ], {}, { start: 0, end: Date.parse("2027-01-01") });
  const p = leads.find((l) => l.email === "p@x");
  const o = leads.find((l) => l.email === "o@x");
  assert.equal(p.real.channel, "Paid Social");
  assert.equal(p.platform, "TikTok");
  assert.equal(p.market, "United States");
  assert.equal(o.platform, "");
  assert.equal(o.market, "Netherlands");
});
