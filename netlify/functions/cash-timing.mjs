// netlify/functions/cash-timing.mjs
//
//   GET /api/cash-timing             student payments by season, cached 30 min
//   GET /api/cash-timing?refresh=1   read HubSpot again now
//
// Separate from cash-forecast because HubSpot is slow and the page should not
// wait for it. The page loads with the cached figures, then swaps these in.

import { requireCashRole, json } from "./_shared/cash-access.mjs";
import { cachedStudents, refreshStudents, STUDENTS_FRESH_MS } from "./_shared/cash-timing-data.mjs";

export default async (req) => {
  const user = await requireCashRole(req, "read", "cash-timing");
  if (user instanceof Response) return user;

  const cached = await cachedStudents().catch(() => null);
  const age = cached ? Date.now() - Date.parse(cached.fetchedAt) : Infinity;
  if (age < STUDENTS_FRESH_MS && !new URL(req.url).searchParams.get("refresh")) return json({ students: cached });

  try {
    if (!process.env.HUBSPOT_TOKEN) throw new Error("HUBSPOT_TOKEN is not set");
    return json({ students: await refreshStudents(process.env.HUBSPOT_TOKEN) });
  } catch (err) {
    console.error(`[cash-timing] ${err.message}`);
    // Old figures with their date beat none: without any, everything students
    // have already paid would be forecast to arrive again.
    if (cached) return json({ students: cached, stale: err.message });
    return json({ error: `Student payments could not be read (${err.message})` }, 502);
  }
};
