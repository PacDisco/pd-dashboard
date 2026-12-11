// netlify/functions/_shared/market-attribution.mjs
//
// One set of rules for "where did this lead come from, and where are they",
// shared by Marketing Performance (sales-funnel-data.mjs) and Lead Sources
// (lead-sources.mjs) so the two dashboards can't disagree.
//
//   realChannel(contact)   the real source channel — realSource() from the
//                          Lead Sources attribution kit: HubSpot's Original
//                          Source, then pd-apply's first-party first touch
//                          (pd_first_* contact properties), then the Offline
//                          drill-down recovery. Same labels as HubSpot.
//   platformOf(contact)    for paid channels: Meta · TikTok · Google Ads ·
//                          Microsoft Ads · LinkedIn · Other
//   marketOf(contact)      country: what they told us (`country`), else where
//                          they browsed from (`ip_country`), else "Unknown"
//
// Pure functions; no network.

import { realSource } from "../../../lead-sources/attribution-kit.mjs";

// Extra contact properties these need (on top of hs_analytics_source and the
// three Original Source drill-downs, which both callers already read).
export const MARKET_ATTRIBUTION_PROPS = [
  "hs_analytics_source_data_1", "hs_analytics_source_data_2",
  "pd_first_channel", "pd_first_source", "pd_first_campaign",
  "country", "ip_country"
];

export const UNKNOWN_MARKET = "Unknown";

/**
 * @param contact  HubSpot contact properties (raw names)
 * @param recover  recoverOffline(dd3, dd4, dd5) from sales-funnel-data.mjs
 */
export function realChannel(contact = {}, recover = null) {
  return realSource({ contact, siteFirst: null, recover }).channel;
}

// ── Platform ───────────────────────────────────────────────────────────
const PLATFORM_RULES = [
  [/(^|\b)(facebook|fb|instagram|ig|meta|messenger|threads)(\b|$)/i, "Meta"],
  [/tiktok/i, "TikTok"],
  [/(^|\b)(google|adwords|googleads|google_ads|google-ads|youtube|pmax|performance max|gclid)(\b|$)/i, "Google Ads"],
  [/(^|\b)(bing|microsoft|msclkid)(\b|$)/i, "Microsoft Ads"],
  [/linkedin|lnkd/i, "LinkedIn"],
  [/snapchat/i, "Snapchat"],
  [/pinterest/i, "Pinterest"],
  [/reddit/i, "Reddit"]
];

/** Which ad platform a lead came through, from the most specific source text we have. */
export function platformOf(contact = {}) {
  const text = [
    contact.pd_first_source, contact.hs_analytics_source_data_1, contact.hs_analytics_source_data_2,
    contact.original_source_drill_down_3, contact.pd_first_campaign, contact.original_source_drill_down_5
  ].filter(Boolean).join(" ");
  for (const [re, name] of PLATFORM_RULES) if (re.test(text)) return name;
  return "Other";
}

// ── Market ─────────────────────────────────────────────────────────────
const COUNTRY_ALIASES = {
  "us": "United States", "usa": "United States", "u.s.": "United States", "u.s.a.": "United States",
  "united states of america": "United States", "america": "United States",
  "uk": "United Kingdom", "u.k.": "United Kingdom", "great britain": "United Kingdom", "england": "United Kingdom",
  "scotland": "United Kingdom", "wales": "United Kingdom",
  "holland": "Netherlands", "the netherlands": "Netherlands", "nederland": "Netherlands",
  "nz": "New Zealand", "aotearoa": "New Zealand", "brasil": "Brazil", "deutschland": "Germany",
  "uae": "United Arab Emirates", "korea, republic of": "South Korea", "republic of korea": "South Korea"
};

function titleCase(s) {
  return s.toLowerCase().replace(/(^|[\s-])([a-z])/g, (m, a, b) => a + b.toUpperCase())
    .replace(/\b(And|Of|The)\b/g, (w) => w.toLowerCase()).replace(/^the /, "The ");
}

export function normalizeCountry(raw) {
  const s = String(raw || "").trim().replace(/\s+/g, " ");
  if (!s) return "";
  const k = s.toLowerCase();
  if (COUNTRY_ALIASES[k]) return COUNTRY_ALIASES[k];
  return titleCase(s);
}

/** Country for a lead: stated first, then browsing location, else Unknown. */
export function marketOf(contact = {}) {
  return normalizeCountry(contact.country) || normalizeCountry(contact.ip_country) || UNKNOWN_MARKET;
}
