/**
 * Database-backed test for the Lead Alerts scan: real PostgreSQL, fake HubSpot,
 * fake push. Covers go-live baseline, each alert type, the HubSpot de-dupe,
 * idempotency (a second scan never re-pings), the red-bubble count, reminders,
 * auto-closing from HubSpot activity, dead and revoked subscriptions, and the
 * summary notification.
 *
 * NOT part of `npm test` — it needs a database and the `pg` package:
 *
 *   initdb -D /tmp/pgd -U postgres --auth=trust
 *   pg_ctl -D /tmp/pgd -o "-k /tmp/pgrun -p 5433" start
 *   DATABASE_URL="postgres://postgres@localhost:5433/postgres?host=/tmp/pgrun" \
 *     node test/lead-alerts.db.test.mjs
 *
 * Runs in a throwaway schema that is dropped on the way out.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const URL_ = process.env.DATABASE_URL;
if (!URL_) { console.log("SKIP lead-alerts.db — set DATABASE_URL to a scratch PostgreSQL."); process.exit(0); }
let pg;
try { pg = require(process.env.PG_MODULE || "pg"); } catch { console.log("SKIP lead-alerts.db — `npm i pg` (not a site dependency)."); process.exit(0); }

process.env.HUBSPOT_TOKEN = "test-token";
const LA = await import("../netlify/functions/_shared/lead-alerts.mjs");

const client = new pg.Client({ connectionString: URL_ });
await client.connect();
const SCHEMA = `lead_alerts_test_${process.pid}`;
await client.query(`CREATE SCHEMA ${SCHEMA}`);
await client.query(`SET search_path TO ${SCHEMA}, public`);
for (const f of ["MIGRATION-apply.sql", "MIGRATION-quiz.sql"]) await client.query(fs.readFileSync(path.join(root, f), "utf8"));
const sql = { query: (t, p) => client.query(t, p).then((r) => r.rows) };
const one = async (t, p) => (await sql.query(t, p))[0];

// ── fakes ───────────────────────────────────────────────────────────────────
const hub = { leads: [], contacts: {}, activity: {}, tasks: {}, nextTask: 5000, failTasks: false };   // leads: [{id, email, first, last, newAt}]
const pushes = [];
let pushFail = {};                                       // endpoint → statusCode
const fetchImpl = async (url, init) => {
  const body = init.body ? JSON.parse(init.body) : null;
  const ok = (j) => ({ ok: true, status: 200, json: async () => j, text: async () => JSON.stringify(j) });
  const fail = (status) => ({ ok: false, status, json: async () => ({}), text: async () => "missing scopes" });
  // Follow-up tasks + owners
  if (url.includes("/crm/v3/owners/")) {
    const email = new URL(url).searchParams.get("email");
    return ok({ results: email === "advisor@pd.org" ? [{ id: "77", email }] : [] });
  }
  if (url.endsWith("/crm/v3/objects/tasks")) {
    if (hub.failTasks) return fail(403);
    const id = String(hub.nextTask++);
    hub.tasks[id] = { ...body.properties, contact: body.associations[0].to.id, assocType: body.associations[0].types[0].associationTypeId };
    return ok({ id });
  }
  if (url.endsWith("/crm/v3/objects/tasks/batch/read")) {
    return ok({ results: body.inputs.filter((i) => hub.tasks[i.id]).map((i) => ({ id: i.id, properties: { hs_task_status: hub.tasks[i.id].hs_task_status } })) });
  }
  const tm = url.match(/\/crm\/v3\/objects\/tasks\/(\d+)$/);
  if (tm) {
    if (init.method === "DELETE") { delete hub.tasks[tm[1]]; return { ok: true, status: 204, json: async () => null, text: async () => "" }; }
    Object.assign(hub.tasks[tm[1]], body.properties);
    return ok({ id: tm[1] });
  }
  if (url.endsWith("/contacts/search")) {
    const f = body.filterGroups[0].filters;
    const emailIn = f.find((x) => x.propertyName === "email");
    if (emailIn) {
      return ok({ results: Object.entries(hub.contacts).filter(([, c]) => emailIn.values.includes(c.email))
        .map(([id, c]) => ({ id, properties: { email: c.email, phone: c.phone || "" } })) });
    }
    const since = Number(f.find((x) => x.propertyName === "lastmodifieddate").value);
    return ok({ results: hub.leads.filter((l) => l.newAt >= since).map((l) => ({ id: l.id })) });
  }
  if (url.endsWith("/contacts/batch/read")) {
    const ids = body.inputs.map((i) => i.id);
    if (body.properties.includes("notes_last_contacted")) {
      return ok({ results: ids.map((id) => ({ id, properties: hub.activity[id] || { hs_lead_status: "NEW" },
        propertiesWithHistory: { hs_lead_status: [{ value: (hub.activity[id] || {}).hs_lead_status || "NEW", timestamp: (hub.activity[id] || {}).changedAt || "2000-01-01T00:00:00Z" }] } })) });
    }
    return ok({ results: ids.map((id) => {
      const l = hub.leads.find((x) => x.id === id);
      return { id, properties: { email: l.email, firstname: l.first, lastname: l.last, recent_conversion_event_name: "Booklet download", hs_analytics_source: "PAID_SOCIAL" },
        propertiesWithHistory: { hs_lead_status: [{ value: "NEW", timestamp: new Date(l.newAt).toISOString() }] } };
    }) });
  }
  throw new Error("unexpected fetch " + url);
};
const push = async (sub, payload) => {
  if (pushFail[sub.endpoint]) throw Object.assign(new Error("push failed"), { statusCode: pushFail[sub.endpoint] });
  pushes.push({ to: sub.endpoint, ...JSON.parse(payload) });
};
const access = (email) => email !== "revoked@pd.org";
LA._setDepsForTests({ sql, fetchImpl, push, access });

const sub = (n) => ({ endpoint: `https://push.example/${n}`, keys: { p256dh: "p", auth: "a" } });
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
const quiet = { warn() {}, log() {} };

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ── scenario ────────────────────────────────────────────────────────────────
test("first scan sets the go-live baseline and alerts nothing that came before", async () => {
  await sql.query(`INSERT INTO applications (token_hash, email, first_name, created_at, step1_at) VALUES ('t0', 'old@x.com', 'Old', now() - interval '10 minutes', now() - interval '10 minutes')`);
  const r = await LA.runScan({ log: quiet });
  assert.equal(r.inserted, 0);
  assert.ok(await one(`SELECT value FROM lead_alert_state WHERE key = 'since'`));
  // Pretend we went live an hour ago so the rest of the scenario has room.
  await sql.query(`UPDATE lead_alert_state SET value = jsonb_build_object('at', (now() - interval '60 minutes')::text) WHERE key = 'since'`);
  await sql.query(`DELETE FROM applications`);
});

test("subscriptions are stored per phone", async () => {
  await LA.saveSubscription("Advisor@pd.org", ["admissions"], sub("phone"), "iPhone");
  await LA.saveSubscription("advisor@pd.org", ["admissions"], sub("laptop"), "Chrome");
  await LA.saveSubscription("revoked@pd.org", ["admissions"], sub("revoked"), "iPhone");
  await assert.rejects(LA.saveSubscription("a@pd.org", [], { endpoint: "http://insecure" }), /Invalid push subscription/);
  assert.equal((await LA.subscriptionsFor("advisor@pd.org")).length, 2);
});

test("application, quiz and HubSpot lead each alert once; the app's own HubSpot ping is folded in", async () => {
  await sql.query(`INSERT INTO applications (token_hash, email, first_name, last_name, program, term, travel_year, answers, created_at, step1_at)
                   VALUES ('t1', 'jane@x.com', 'Jane', 'Doe', 'Southeast Asia Semester', 'Fall', '2027', '{"phone":"+1 555 0100"}', now() - interval '5 minutes', now() - interval '5 minutes')`);
  await sql.query(`INSERT INTO quiz_responses (email, first_name, last_name, phone, archetype, created_at) VALUES ('sam@x.com', 'Sam', 'Lee', '+1 555 0200', 'The Explorer', now() - interval '3 minutes')`);
  hub.contacts["901"] = { email: "jane@x.com", phone: "" };
  hub.leads.push({ id: "901", email: "jane@x.com", first: "Jane", last: "Doe", newAt: Date.now() - 4 * 60_000 });   // pd-apply's reset → suppressed
  hub.leads.push({ id: "902", email: "kai@x.com", first: "Kai", last: "Moana", newAt: Date.now() - 2 * 60_000 });   // booklet download → alert
  hub.leads.push({ id: "903", email: "stale@x.com", first: "S", last: "T", newAt: Date.now() - 90 * 60_000 });      // before go-live → ignored

  const r = await LA.runScan({ log: quiet });
  assert.deepEqual(r.errors, []);
  assert.equal(r.inserted, 3);
  assert.equal(r.suppressed, 1);
  const rows = await sql.query(`SELECT id, type, name, phone, contact_id, detail FROM lead_alert_events ORDER BY occurred_at`);
  assert.deepEqual(rows.map((x) => x.type), ["app_started", "quiz", "new_lead"]);
  assert.equal(rows[0].contact_id, "901", "HubSpot id filled in by email");
  assert.equal(rows[0].phone, "+1 555 0100");
  assert.equal(rows[0].detail, "Southeast Asia Semester · Fall 2027");
  assert.equal(rows[1].detail, "Result: The Explorer");

  // 3 alerts → 3 separate notifications to each of the advisor's 2 devices; none to the revoked user.
  assert.equal(pushes.length, 6);
  assert.ok(pushes.every((p) => !p.to.endsWith("revoked")));
  assert.equal(await one(`SELECT count(*)::int AS n FROM lead_alert_subs WHERE email = 'revoked@pd.org'`).then((x) => x.n), 0, "revoked access → subscription removed");
  assert.deepEqual(pushes.filter((p) => p.to.endsWith("phone")).map((p) => p.badge), [3, 3, 3], "badge = unseen alerts");
  assert.ok(pushes.some((p) => p.title === "New lead: Kai Moana"));
});

test("a second scan is idempotent — nothing re-pings", async () => {
  pushes.length = 0;
  const r = await LA.runScan({ log: quiet });
  assert.equal(r.inserted, 0);
  assert.equal(pushes.length, 0);
});

test("opening the app clears the bubble; submitting the full application alerts again", async () => {
  await LA.markSeen("ADVISOR@pd.org");
  let feed = await LA.feedFor("advisor@pd.org");
  assert.equal(feed.newCount, 0);
  assert.equal(feed.events.length, 3);

  await sql.query(`UPDATE applications SET step2_at = now(), status = 'step2' WHERE token_hash = 't1'`);
  pushes.length = 0;
  await LA.runScan({ log: quiet });
  const p = pushes.find((x) => x.to.endsWith("phone"));
  assert.equal(p.title, "Application submitted: Jane Doe");
  assert.equal(p.badge, 1);
  feed = await LA.feedFor("advisor@pd.org");
  assert.equal(feed.newCount, 1);
  assert.equal(feed.events.find((e) => e.isNew).type, "app_submitted");
});

test("marking contacted closes it, undo reopens it", async () => {
  const id = (await one(`SELECT id FROM lead_alert_events WHERE type = 'quiz'`)).id;
  const done = await LA.setHandled(id, "Megan");
  assert.equal(done.handledBy, "Megan");
  assert.ok(done.handledAt);
  const again = await LA.setHandled(id, "Someone else");
  assert.equal(again.handledBy, "Megan", "first close wins");
  const undone = await LA.setHandled(id, "Megan", true);
  assert.equal(undone.handledAt, null);
  await LA.setHandled(id, "Megan");
});

test("HubSpot activity after the alert closes it automatically", async () => {
  hub.activity["902"] = { notes_last_contacted: new Date().toISOString(), hs_lead_status: "NEW" };
  const r = await LA.runScan({ log: quiet });
  assert.equal(r.autoClosed, 1);
  const row = await one(`SELECT handled_by, handled_how FROM lead_alert_events WHERE contact_id = '902'`);
  assert.deepEqual(row, { handled_by: "HubSpot", handled_how: "Contact logged in HubSpot" });
});

test("one reminder for an alert still open after 45 minutes", async () => {
  await sql.query(`INSERT INTO quiz_responses (email, first_name, created_at) VALUES ('slow@x.com', 'Slow', now() - interval '10 minutes')`);
  await LA.runScan({ log: quiet });
  // Time passes: it's now 50 minutes old and nobody has followed up.
  await sql.query(`UPDATE lead_alert_events SET occurred_at = now() - interval '50 minutes', detected_at = now() - interval '48 minutes' WHERE email = 'slow@x.com'`);
  pushes.length = 0;
  const r1 = await LA.runScan({ log: quiet });
  assert.equal(r1.reminders, 1);
  assert.ok(pushes.some((p) => p.title === "Still waiting: Slow"));
  pushes.length = 0;
  const r2 = await LA.runScan({ log: quiet });
  assert.equal(r2.reminders, 0);
  assert.equal(pushes.length, 0);
});

test("something first spotted late gets one ping, not a ping plus a reminder", async () => {
  await sql.query(`INSERT INTO quiz_responses (email, first_name, created_at) VALUES ('late@x.com', 'Late', now() - interval '55 minutes')`);
  pushes.length = 0;
  const r = await LA.runScan({ log: quiet });
  assert.equal(r.inserted, 1);
  assert.equal(r.reminders, 0);
  assert.equal(pushes.filter((p) => p.to.endsWith("phone")).length, 1);
});

test("a dead subscription (410) is removed", async () => {
  pushFail[sub("laptop").endpoint] = 410;
  const r = await LA.testPush("advisor@pd.org");
  assert.equal(r.sent, 1);
  assert.equal((await LA.subscriptionsFor("advisor@pd.org")).length, 1);
  pushFail = {};
});

test("more than three at once → one summary notification", async () => {
  for (let i = 0; i < 5; i++) {
    await sql.query(`INSERT INTO quiz_responses (email, first_name, created_at) VALUES ($1, $2, now() - interval '1 minute')`, [`b${i}@x.com`, `B${i}`]);
  }
  pushes.length = 0;
  await LA.runScan({ log: quiet });
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].title, "5 new leads to follow up");
});

test("stats + tile-badge times", async () => {
  const feed = await LA.feedFor("advisor@pd.org");
  assert.equal(feed.stats.handled, 2);
  assert.ok(feed.stats.open >= 6);
  const times = await LA.recentAlertTimes();
  assert.equal(times.length, feed.events.length);
});

test("outside her hours: nothing pushed; when they start, one digest; reminder 45 min into her day", async () => {
  // A zone where it's not 23:xx right now, and hours that start at the top of the next hour.
  const utcH = new Date().getUTCHours();
  const n = [0, 3, 6, 9, 12].find((k) => (utcH + k) % 24 <= 21);
  const tz = n === 0 ? "UTC" : `Etc/GMT-${n}`;
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", hour: "2-digit", weekday: "short" }).formatToParts(new Date());
  const h = Number(parts.find((x) => x.type === "hour").value);
  const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.find((x) => x.type === "weekday").value);
  const start = `${String(h + 1).padStart(2, "0")}:00`;
  const days = Array.from({ length: 7 }, (_, d) => (d === dow ? [{ s: start, e: "24:00" }] : [{ s: "00:00", e: "24:00" }]));
  const tOn = Math.ceil((Date.now() + 1) / 3600_000) * 3600_000 + 60_000;   // 1 min after the next hour

  const prefs = await LA.savePrefs("advisor@pd.org", { tz, schedule: { days } });
  assert.equal(prefs.availableNow, false);
  assert.equal(prefs.nextChangeAt, new Date(tOn - 60_000).toISOString());
  await assert.rejects(LA.savePrefs("advisor@pd.org", { tz: "Mars/Olympus", schedule: null }), /time zone/);

  await sql.query(`INSERT INTO quiz_responses (email, first_name, last_name, created_at) VALUES ('night@x.com', 'Nora', 'Night', now())`);
  pushes.length = 0;
  const r1 = await LA.runScan({ log: quiet });
  assert.equal(r1.inserted, 1);
  assert.equal(pushes.filter((p) => p.to.endsWith("phone")).length, 0, "held while she's off");
  assert.equal(r1.pushed.held, 1);

  // Feed: its hour starts when her hours do.
  const feed = await LA.feedFor("advisor@pd.org");
  const ev = feed.events.find((e) => e.email === "night@x.com");
  assert.equal(ev.offHours, true);
  assert.equal(ev.dueAt, new Date(tOn - 60_000 + 3600_000).toISOString());

  pushes.length = 0;
  const r2 = await LA.runScan({ log: quiet, now: tOn });
  assert.equal(r2.digests, 1);
  const digest = pushes.filter((p) => p.to.endsWith("phone"));
  assert.equal(digest.length, 1);
  // Only what arrived while she was off — not the older open alerts she already had.
  assert.equal(digest[0].title, "While you were off: Nora Night");
  assert.match(digest[0].body, /^Quiz completed — still waiting for a follow-up$/);

  pushes.length = 0;
  const r3 = await LA.runScan({ log: quiet, now: tOn + 10 * 60_000 });
  assert.equal(r3.digests, 0, "digest only once");
  assert.equal(r3.reminders, 0);

  pushes.length = 0;
  const r4 = await LA.runScan({ log: quiet, now: tOn + 46 * 60_000 });
  assert.ok(r4.reminders >= 1);
  assert.ok(pushes.some((p) => p.to.endsWith("phone") && /still waiting/i.test(p.title)));

  const back = await LA.savePrefs("advisor@pd.org", { tz, schedule: null });
  assert.equal(back.always, true);
  assert.equal(back.availableNow, true);
});

// ── follow-ups ──────────────────────────────────────────────────────────────
const megan = { name: "Megan", email: "advisor@pd.org" };
const inDays = (d) => new Date(Date.now() + d * 86_400_000).toISOString();
const fuRow = (id) => one(`SELECT * FROM lead_alert_followups WHERE id = $1`, [id]);

test("Contacted needs the next follow-up; it becomes a HubSpot task on the contact, owned by the advisor", async () => {
  const id = (await one(`SELECT id FROM lead_alert_events WHERE type = 'app_submitted' AND email = 'jane@x.com'`)).id;
  await assert.rejects(LA.logContact(id, { outcome: "Texted" }, megan), /Set the next follow-up/);
  assert.equal((await one(`SELECT handled_at FROM lead_alert_events WHERE id = $1`, [id])).handled_at, null, "a refused save changes nothing");

  const r = await LA.logContact(id, { outcome: "Called, no answer", next: { at: inDays(1), action: "Text parent", note: "Mum is Amy" } }, megan);
  assert.equal(r.event.handledHow, "Called, no answer");
  assert.equal(r.event.handledBy, "Megan");
  assert.equal(r.followUp.action, "Text parent");
  assert.equal(r.followUp.hubspotTask, true);
  const task = Object.values(hub.tasks).at(-1);
  assert.equal(task.hs_task_subject, "Text parent: Jane Doe");
  assert.equal(task.hs_task_type, "TODO");
  assert.equal(task.hs_task_status, "NOT_STARTED");
  assert.equal(task.hubspot_owner_id, "77");
  assert.equal(task.contact, "901");
  assert.equal(task.assocType, 204);
  assert.match(task.hs_task_body, /Mum is Amy/);
  assert.match(task.hs_task_body, /Last contact: Called, no answer\./);
  assert.match(task.hs_task_body, /Playbook: Day 1 · Text parent/);

  const feed = await LA.feedFor("advisor@pd.org");
  const ev = feed.events.find((e) => e.id === id);
  assert.equal(ev.nextFollowUp.action, "Text parent");
  assert.equal(ev.needsFollowUp, false);
  assert.equal(feed.followUps.filter((f) => f.eventId === id).length, 1);
  assert.equal(feed.followUps.find((f) => f.eventId === id).name, "Jane Doe");
  assert.deepEqual(feed.playbook.closeReasons.slice(0, 2), ["Interview booked", "Applied"]);
});

test("a follow-up pings once when it comes due, to whoever set it", async () => {
  const f = await one(`SELECT f.* FROM lead_alert_followups f JOIN lead_alert_events e ON e.id = f.event_id WHERE e.email = 'jane@x.com' AND f.done_at IS NULL`);
  const due = Date.parse(f.due_at.toISOString()) + 60_000;
  pushes.length = 0;
  const r1 = await LA.runScan({ log: quiet, now: due });
  assert.equal(r1.followUpsDue, 1);
  const p = pushes.find((x) => x.title === "Follow-up due: Jane Doe");
  assert.ok(p, "pushed");
  assert.equal(p.body, "Text parent — Mum is Amy");
  assert.equal(p.url, `/lead-alerts/#fu-${f.id}`);
  pushes.length = 0;
  const r2 = await LA.runScan({ log: quiet, now: due + 5 * 60_000 });
  assert.equal(r2.followUpsDue || 0, 0);
  assert.ok(!pushes.some((x) => x.title.startsWith("Follow-up due")), "only once");
  const feed = await LA.feedFor("advisor@pd.org", due);
  assert.ok(feed.stats.followUpsDue >= 1);
});

test("Done on a follow-up completes its HubSpot task and sets the next; closing ends the chain", async () => {
  const f = await one(`SELECT f.* FROM lead_alert_followups f JOIN lead_alert_events e ON e.id = f.event_id WHERE e.email = 'jane@x.com' AND f.done_at IS NULL`);
  const r = await LA.completeFollowUp(f.id, { outcome: "Spoke to them", next: { at: inDays(3), action: "Call", note: "" } }, megan);
  assert.equal(hub.tasks[f.hubspot_task_id].hs_task_status, "COMPLETED");
  assert.equal(r.followUp.action, "Call");
  assert.equal((await fuRow(r.followUp.id)).parent_id, f.id);
  await assert.rejects(LA.completeFollowUp(f.id, { outcome: "Texted", close: "Applied" }, megan), /already done/);

  await LA.completeFollowUp(r.followUp.id, { outcome: "Spoke to them", close: "Interview booked" }, megan);
  const feed = await LA.feedFor("advisor@pd.org");
  const ev = feed.events.find((e) => e.email === "jane@x.com" && e.type === "app_submitted");
  assert.equal(ev.closedReason, "Interview booked");
  assert.equal(ev.nextFollowUp, null);
  assert.equal(ev.needsFollowUp, false);
  assert.equal(ev.followUpCount, 2);
});

test("a lead HubSpot closed from a logged call asks for its next follow-up; Set follow-up clears it", async () => {
  // Kai's alert was closed earlier by a contact HubSpot logged (Aircall).
  let feed = await LA.feedFor("advisor@pd.org");
  const kai = feed.events.find((e) => e.email === "kai@x.com");
  assert.equal(kai.handledBy, "HubSpot");
  assert.equal(kai.needsFollowUp, true);
  assert.ok(feed.stats.needsFollowUp >= 1);
  assert.equal(kai.suggest.track, "A");

  const r = await LA.setFollowUp(kai.id, { next: { at: inDays(2), action: "Text" } }, megan);
  assert.equal(r.followUp.action, "Text");
  await assert.rejects(LA.setFollowUp(kai.id, { next: { at: inDays(2), action: "Text" } }, megan), /already has a follow-up/);
  feed = await LA.feedFor("advisor@pd.org");
  assert.equal(feed.events.find((e) => e.id === kai.id).needsFollowUp, false);
});

test("a task ticked off in HubSpot is done here too, and the lead asks for its next follow-up", async () => {
  const f = await one(`SELECT f.* FROM lead_alert_followups f JOIN lead_alert_events e ON e.id = f.event_id WHERE e.email = 'kai@x.com' AND f.done_at IS NULL`);
  hub.tasks[f.hubspot_task_id].hs_task_status = "COMPLETED";
  const r = await LA.runScan({ log: quiet });
  assert.equal(r.tasksCompleted, 1);
  assert.equal((await fuRow(f.id)).done_how, "Task completed in HubSpot");
  const feed = await LA.feedFor("advisor@pd.org");
  assert.equal(feed.events.find((e) => e.email === "kai@x.com").needsFollowUp, true);
});

test("Undo drops the follow-up Contacted set, and its HubSpot task", async () => {
  await sql.query(`INSERT INTO quiz_responses (email, first_name, created_at) VALUES ('undo@x.com', 'Uma', now())`);
  await LA.runScan({ log: quiet });
  // No HubSpot contact yet: the follow-up is still saved, flagged, no task.
  const id0 = (await one(`SELECT id FROM lead_alert_events WHERE email = 'undo@x.com'`)).id;
  const r0 = await LA.logContact(id0, { outcome: "Texted", next: { at: inDays(1), action: "Call" } }, megan);
  assert.match(r0.followUp.hubspotError, /No HubSpot contact/);
  await LA.setHandled(id0, "Megan", true);
  hub.contacts["904"] = { email: "undo@x.com", phone: "+1 555 0400" };   // pd-apply has synced it now
  const id = (await one(`SELECT id FROM lead_alert_events WHERE email = 'undo@x.com'`)).id;
  const r = await LA.logContact(id, { outcome: "Texted", next: { at: inDays(1), action: "Call + text" } }, megan);
  const taskId = (await fuRow(r.followUp.id)).hubspot_task_id;
  assert.ok(hub.tasks[taskId]);
  const ev = await LA.setHandled(id, "Megan", true);
  assert.equal(ev.handledAt, null);
  assert.equal((await fuRow(r.followUp.id)).done_how, "Cancelled (undo)");
  assert.equal(hub.tasks[taskId], undefined, "HubSpot task deleted");
  const feed = await LA.feedFor("advisor@pd.org");
  assert.ok(!feed.followUps.some((f) => f.eventId === id));
});

test("HubSpot refusing the task never loses the follow-up", async () => {
  const id = (await one(`SELECT id FROM lead_alert_events WHERE email = 'undo@x.com'`)).id;
  hub.failTasks = true;
  const r = await LA.logContact(id, { outcome: "Left voicemail", next: { at: inDays(1), action: "Call" } }, megan);
  hub.failTasks = false;
  assert.equal(r.followUp.hubspotTask, false);
  assert.match(r.followUp.hubspotError, /HTTP 403/);
  const feed = await LA.feedFor("advisor@pd.org");
  assert.ok(feed.followUps.some((f) => f.eventId === id && f.hubspotError));
});

test("duplicates: a lead ad then the quiz 4 minutes later is one card; one contact covers both", async () => {
  // Dana's Facebook lead ad lands first and is alerted…
  hub.leads.push({ id: "905", email: "dacloo2@comcast.net", first: "Dana", last: "Dacus-Hare", newAt: Date.now() - 6 * 60_000 });
  hub.contacts["905"] = { email: "dacloo2@comcast.net", phone: "+14155177303" };
  pushes.length = 0;
  await LA.runScan({ log: quiet });
  // …then she does the quiz (typing her email differently).
  await sql.query(`INSERT INTO quiz_responses (email, first_name, last_name, phone, archetype, created_at)
                   VALUES ('Dacloo2@Comcast.net', 'Dana', 'Dacus-Hare', '+1 14155177303', 'adventurer', now() - interval '2 minutes')`);
  await LA.runScan({ log: quiet });
  const dana = pushes.filter((p) => p.to.endsWith("phone") && /Dana/.test(p.title));
  assert.equal(dana.length, 2, "both still notify…");
  assert.equal(dana[0].tag, dana[1].tag, "…but the second replaces the first on the lock screen");

  let feed = await LA.feedFor("advisor@pd.org");
  const mine = feed.events.filter((e) => e.personKey === "e:dacloo2@comcast.net");
  assert.equal(mine.length, 2);
  const card = mine.find((e) => !e.mergedInto);
  const folded = mine.find((e) => e.mergedInto);
  assert.equal(card.type, "quiz", "the quiz leads the card");
  assert.equal(folded.mergedInto, card.id);
  assert.deepEqual(card.also.map((a) => a.type), ["new_lead"]);
  assert.equal(card.dueAt, folded.dueAt, "her hour runs from the first alert");

  // One contact closes both, and only one follow-up runs for Dana.
  const r = await LA.logContact(card.id, { outcome: "Texted", next: { at: inDays(1), action: "Call + text" } }, megan);
  assert.ok(r.followUp);
  const rows = await sql.query(`SELECT id, handled_how, merged_into FROM lead_alert_events WHERE lower(email) = 'dacloo2@comcast.net' ORDER BY occurred_at`);
  assert.deepEqual(rows.map((x) => [x.handled_how, x.merged_into]), [["Texted", card.id], ["Texted", null]]);
  feed = await LA.feedFor("advisor@pd.org");
  assert.equal(feed.followUps.filter((f) => /Dana/.test(f.name)).length, 1);
  assert.equal(feed.events.filter((e) => e.personKey === "e:dacloo2@comcast.net" && e.needsFollowUp).length, 0);
  await assert.rejects(LA.setFollowUp(folded.id, { next: { at: inDays(2), action: "Text" } }, megan), /already has a follow-up/,
    "the folded alert can't start a second chain");

  // Undo reopens both.
  await LA.setHandled(card.id, "Megan", true);
  const back = await sql.query(`SELECT handled_at, merged_into FROM lead_alert_events WHERE lower(email) = 'dacloo2@comcast.net'`);
  assert.ok(back.every((x) => x.handled_at === null && x.merged_into === null));
});

test("duplicates: when HubSpot closes both from one logged call, only one card asks for a follow-up", async () => {
  hub.activity["905"] = { notes_last_contacted: new Date().toISOString(), hs_lead_status: "NEW" };
  // The quiz row has no contact id until the scan fills it in; give it the same contact.
  await sql.query(`UPDATE lead_alert_events SET contact_id = '905' WHERE lower(email) = 'dacloo2@comcast.net'`);
  const r = await LA.runScan({ log: quiet });
  assert.ok(r.autoClosed >= 2);
  const feed = await LA.feedFor("advisor@pd.org");
  const needing = feed.events.filter((e) => e.personKey === "e:dacloo2@comcast.net" && e.needsFollowUp);
  assert.equal(needing.length, 1);
  assert.equal(needing[0].type, "quiz");
});

let failed = 0;
try {
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`  ✓ ${name}`); }
    catch (e) { failed++; console.error(`  ✗ ${name}\n    ${e.stack || e.message}`); }
  }
} finally {
  await client.query(`DROP SCHEMA ${SCHEMA} CASCADE`);
  await client.end();
}
console.log(failed ? `\n${failed} failed` : `\nall ${tests.length} passed`);
process.exit(failed ? 1 : 0);
