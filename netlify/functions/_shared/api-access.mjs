// netlify/functions/_shared/api-access.mjs
//
// "May this signed-in person use dashboard X?" for /api/* functions.
//
// /api/* is outside auth-gate.js, so a gated page does NOT protect the
// functions it calls. This applies the page's own rule (imported from
// edge-functions/lib/dashboard-access.js so the two can't disagree): admin,
// or the person's dashboard grants, or — no grants record yet — the
// dashboard's allowedRoles (from the saved permissions, else the defaults
// passed in, which should match dashboards.json).

import { getStore } from "@netlify/blobs";
import { canAccess, normalizeGrants } from "../../edge-functions/lib/dashboard-access.js";

function store() {
  try {
    return getStore({ name: "dashboards", consistency: "strong" });
  } catch {
    const siteID = process.env.NETLIFY_SITE_ID || process.env.SITE_ID;
    const token = process.env.NETLIFY_BLOBS_TOKEN || process.env.NETLIFY_API_TOKEN;
    return siteID && token ? getStore({ name: "dashboards", consistency: "strong", siteID, token }) : null;
  }
}

/**
 * Read grants + the manifest entries for the given dashboards.
 * @param {Record<string, string[]>} defaults  slug → default allowedRoles
 * @returns {Promise<{ grants: object|null, dashboards: Record<string, object> }>}
 */
export async function loadAccessInputs(defaults) {
  const dashboards = {};
  for (const [slug, allowedRoles] of Object.entries(defaults)) dashboards[slug] = { slug, allowedRoles };
  let grants = null;
  const s = store();
  if (s) {
    try {
      const raw = await s.get("grants", { type: "json" });
      grants = raw ? normalizeGrants(raw) : null;
    } catch (e) {
      // A failed read must not widen access: null = legacy role rule, which is stricter.
      console.warn("[api-access] grants read failed:", e.message);
    }
    try {
      const perms = await s.get("permissions", { type: "json" });
      for (const entry of perms?.dashboards || []) {
        if (entry && dashboards[entry.slug]) dashboards[entry.slug] = entry;
      }
    } catch { /* defaults */ }
  }
  return { grants, dashboards };
}

/** Which of these dashboards may this user open? → Set of slugs. */
export function allowedSlugs(user, { grants, dashboards }) {
  const out = new Set();
  for (const [slug, dashboard] of Object.entries(dashboards)) {
    if (canAccess({ email: user.email, roles: user.roles, slug, dashboard, grants })) out.add(slug);
  }
  return out;
}
