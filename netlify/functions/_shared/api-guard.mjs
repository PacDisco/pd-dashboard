// netlify/functions/_shared/api-guard.mjs
//
// One login + access check for /api/* and /.netlify/functions/* endpoints.
//
// Neither path goes through auth-gate.js, so a gated dashboard page does NOT
// protect the functions it calls: before this, anyone with the URL could read
// Jotform submissions, Stripe payments and HubSpot contacts. Each endpoint now
// names the dashboards that use it; the caller must be signed in (Identity
// token, verified with GoTrue) and allowed to open at least one of them —
// the same rule as the page (admin, per-person grants, else allowedRoles).
// An endpoint with no dashboards listed is admin-only.
//
// ENDPOINT_DASHBOARDS is the audit list: endpoint → { dashboard slug: default
// allowedRoles }. Defaults mirror dashboards.json; saved permissions and
// per-person grants override them at request time.

import { verifiedUser } from "./identity.mjs";
import { loadAccessInputs, allowedSlugs } from "./api-access.mjs";
import { isAdmin } from "../../edge-functions/lib/dashboard-access.js";

export const ENDPOINT_DASHBOARDS = {
  // Jotform API proxy: application + form submissions (passports, medical, addresses).
  "jotform": {
    "weekly-check-ins": ["admin", "programs", "operations"],
    "instructor-field-reports": ["admin", "programs", "operations"],
    "student-uploads": ["admin", "admissions", "operations"],
    "sign-inbox": ["admin", "admissions", "operations"]
  },
  // Stripe read proxies: payments, customers, card last 4.
  "stripe": { "stripe": ["admin", "operations"] },
  "stripe-unearthed": { "unearthed-stripe": [] },
  // HubSpot contacts.
  "contacts": { "contacts": ["admin", "admissions", "outreach"] },
  "search-contacts": { "contacts": ["admin", "admissions", "outreach"] },
  "contact-lookup": { "student-uploads": ["admin", "admissions", "operations"] },
  // No page in this repo calls these, so admin only.
  "hubspot": {},
  "hot-leads": {},
  "sheets-update": {},
  "flag-lead": {},
  "conversion-metrics": {},

  // Batch 2: endpoints that change data or trigger actions.
  "flight-tickets": { "ue-flights": ["admin", "operations", "flights"] },
  "pipeline-sheet": { "pipeline": ["admin", "admissions", "outreach", "programs", "operations"] },
  "add-contact": {
    "pd-whatsapp": ["admin", "outreach", "admissions"],
    "unearthed-whatsapp": ["admin", "outreach", "admissions"]
  },
  "send-sign-request": { "sign-request": ["admin", "admissions", "operations"] },
  "instructors": { "instructors": ["admin", "programs", "operations"] },
  "program-schedule": { "program-schedule": ["admin", "programs", "operations"] },
  // The active-programs list stays public (student flight portal); the rest is guarded.
  "flight-programs": { "flight-programs": ["admin", "operations", "flights"] },
  "ue-applications": { "ue-applications": ["admin"] },
  "marketing-spend": { "marketing-performance": ["admin", "outreach", "operations", "admissions"] },
  "sales-funnel-data": {
    "sales-funnel": ["admin", "admissions", "outreach", "programs", "operations"],
    "marketing-performance": ["admin", "outreach", "operations", "admissions"]
  }
};

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
}

/**
 * Check a v2 (Request) call.
 * @returns {Promise<{ user } | Response>}  a Response means "stop, send this".
 */
export async function guardRequest(req, endpoint, deps = {}) {
  const dashboards = ENDPOINT_DASHBOARDS[endpoint];
  if (!dashboards) {
    // Fail closed: an endpoint that isn't on the list can't be reached.
    console.error(`[api-guard] ${endpoint} is not in ENDPOINT_DASHBOARDS`);
    return jsonResponse(403, { error: "Not allowed." });
  }
  const verify = deps.verifiedUser || verifiedUser;
  const user = await verify(req, endpoint);
  if (!user) return jsonResponse(401, { error: "Sign in required." });
  if (isAdmin(user.roles)) return { user };
  const slugs = Object.keys(dashboards);
  if (!slugs.length) return jsonResponse(403, { error: "Admins only." });
  const inputs = deps.accessInputs ? await deps.accessInputs(dashboards) : await loadAccessInputs(dashboards);
  if (allowedSlugs(user, inputs).size) return { user };
  return jsonResponse(403, { error: "You don't have access to the dashboard that uses this data." });
}

/**
 * Same check for a v1 (event) handler. Returns { user } or a v1 response object.
 */
export async function guardEvent(event, endpoint, deps = {}) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(event?.headers || {})) if (v != null) headers.set(k, String(v));
  const req = new Request("https://local.invalid/", { headers });
  const res = await guardRequest(req, endpoint, deps);
  if (!(res instanceof Response)) return res;
  return {
    statusCode: res.status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: await res.text()
  };
}
