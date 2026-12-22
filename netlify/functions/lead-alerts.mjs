// netlify/functions/lead-alerts.mjs
//
// API for the Lead Alerts phone app (/lead-alerts/). See LEAD-ALERTS.md.
//
//   GET  /api/lead-alerts               feed (last 7 days), unseen count, stats
//   POST /api/lead-alerts/seen          "I've opened the app" — clears the bubble
//   POST /api/lead-alerts/handled       { id, outcome, next | close }  "Contacted": what happened +
//                                       the next follow-up { at, action, note } or why there isn't one
//                                       { id, undo: true } reopens it (and drops the follow-up it set)
//   POST /api/lead-alerts/followup      { eventId, next | close }  set the next follow-up for a lead
//                                       that has none (e.g. HubSpot closed it from a logged call)
//   POST /api/lead-alerts/followup-done { id, outcome, next | close }  a follow-up is done → set the next
//   POST /api/lead-alerts/not-lead      { id, reason } not a lead (instructor, staff…): closes all their alerts,
//                                       no more alerts for them, left out of stats · { id, undo: true } restores
//   POST /api/lead-alerts/note          { eventId, body }  a note on the person (also saved to HubSpot)
//   POST /api/lead-alerts/coverage      { days? }  every HubSpot/our action vs. the alerts raised (default 7 days)
//   POST /api/lead-alerts/report        { from?, to?, format? }  efficacy report (all time when no from);
//                                       format "csv" → { csv } one row per person
//   POST /api/lead-alerts/overview      { id, refresh? }  AI overview of the person behind an alert
//   POST /api/lead-alerts/subscribe     { subscription } register this phone
//   POST /api/lead-alerts/unsubscribe   { endpoint }
//   POST /api/lead-alerts/prefs         { tz, schedule } my available hours (schedule null = 24/7)
//   POST /api/lead-alerts/test          send a test notification to my phones
//   POST /api/lead-alerts/scan          run a scan now (admin only)
//
// Every call needs a verified Identity session (Bearer from the PWA, or the
// nf_jwt cookie from the dashboard) AND access to the lead-alerts dashboard.

import { verifiedUser, actorName } from "./_shared/identity.mjs";
import {
  accessChecker, feedFor, markSeen, setHandled, saveSubscription, removeSubscription,
  subscriptionsFor, testPush, savePrefs, runScan, vapidPublicKey, FOLLOW_UP_MIN, REMIND_AFTER_MIN,
  logContact, setFollowUp, completeFollowUp, noteFor, markNotLead, restoreLead, mutePerson, unmutePerson,
} from "./_shared/lead-alerts.mjs";
import { buildReport, reportCsv, overviewFor, buildCoverage } from "./_shared/lead-alerts-insights.mjs";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

const who = (user) => ({ name: actorName(user), email: user.email });

export default async (req) => {
  const user = await verifiedUser(req, "lead-alerts");
  if (!user || !user.email) return json({ error: "Not signed in" }, 401);

  const may = await accessChecker();
  if (!may(user.email, user.roles)) return json({ error: "You haven't been given access to Lead Alerts." }, 403);

  const action = new URL(req.url).pathname.replace(/\/+$/, "").split("/").pop();
  let body = {};
  if (req.method === "POST") { try { body = await req.json(); } catch {} }

  try {
    if (req.method === "GET" && (action === "lead-alerts" || action === "feed")) {
      const [feed, devices] = await Promise.all([feedFor(user.email), subscriptionsFor(user.email)]);
      return json({
        ...feed,
        me: { email: user.email, name: user.name, isAdmin: user.roles.includes("admin") },
        devices: devices.length,
        vapidPublicKey: vapidPublicKey(),
        followUpMinutes: FOLLOW_UP_MIN,
        remindAfterMinutes: REMIND_AFTER_MIN,
        generatedAt: new Date().toISOString(),
      });
    }

    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

    switch (action) {
      case "seen":
        await markSeen(user.email);
        return json({ ok: true });

      case "handled": {
        const id = String(body.id || "");
        if (!id) return json({ error: "id required" }, 400);
        if (body.undo) {
          const event = await setHandled(id, actorName(user), true);
          if (!event) return json({ error: "Not found" }, 404);
          return json({ ok: true, event });
        }
        // Every contact sets the next follow-up or says why there isn't one.
        const r = await logContact(id, { outcome: body.outcome, next: body.next, close: body.close, note: body.note }, who(user));
        return json({ ok: true, ...r });
      }

      case "followup": {
        const id = String(body.eventId || "");
        if (!id) return json({ error: "eventId required" }, 400);
        return json({ ok: true, ...(await setFollowUp(id, { next: body.next, close: body.close, note: body.note }, who(user))) });
      }

      case "report": {
        const r = await buildReport({ from: body.from || null, to: body.to || null, viewerEmail: user.email });
        if (body.format === "csv") return json({ ok: true, csv: reportCsv(r.rows), count: r.rows.length });
        const { rows, ...rest } = r;
        return json({ ok: true, ...rest, recent: rows.slice(0, 25) });
      }

      case "coverage": {
        const days = Math.min(31, Math.max(1, Number(body.days) || 7));
        return json({ ok: true, ...(await buildCoverage({ days })) });
      }

      case "overview": {
        const id = String(body.id || "");
        if (!id) return json({ error: "id required" }, 400);
        return json({ ok: true, ...(await overviewFor(id, { refresh: !!body.refresh })) });
      }

      case "followup-done": {
        const id = String(body.id || "");
        if (!id) return json({ error: "id required" }, 400);
        return json({ ok: true, ...(await completeFollowUp(id, { outcome: body.outcome, next: body.next, close: body.close, note: body.note }, who(user))) });
      }

      case "not-lead": {
        const id = String(body.id || "");
        if (!id) return json({ error: "id required" }, 400);
        return json({ ok: true, ...(body.undo ? await restoreLead(id, who(user)) : await markNotLead(id, body.reason, who(user))) });
      }

      case "mute": {
        const id = String(body.id || "");
        if (!id) return json({ error: "id required" }, 400);
        return json({ ok: true, ...(body.undo ? await unmutePerson(id) : await mutePerson(id, who(user))) });
      }

      case "note": {
        const id = String(body.eventId || "");
        if (!id) return json({ error: "eventId required" }, 400);
        return json({ ok: true, note: await noteFor(id, body.body, who(user)) });
      }

      case "subscribe":
        await saveSubscription(user.email, user.roles, body.subscription, req.headers.get("user-agent"));
        return json({ ok: true });

      case "unsubscribe":
        await removeSubscription(user.email, body.endpoint);
        return json({ ok: true });

      case "prefs":
        return json({ ok: true, prefs: await savePrefs(user.email, { tz: body.tz, schedule: body.schedule }) });

      case "test":
        return json({ ok: true, ...(await testPush(user.email)) });

      case "scan":
        if (!user.roles.includes("admin")) return json({ error: "Admins only" }, 403);
        return json({ ok: true, report: await runScan() });

      default:
        return json({ error: "Unknown action" }, 404);
    }
  } catch (e) {
    console.error("[lead-alerts]", action, e);
    return json({ error: e.status ? e.message : "Something went wrong" }, e.status || 500);
  }
};

export const config = { path: ["/api/lead-alerts", "/api/lead-alerts/*"] };
