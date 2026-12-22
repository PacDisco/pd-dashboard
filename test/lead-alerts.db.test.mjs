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
const IA = await import("../netlify/functions/_shared/lead-alerts-insights.mjs");

const client = new pg.Client({ connectionString: URL_ });
await client.connect();
const SCHEMA = `lead_alerts_test_${process.pid}`;
await client.query(`CREATE SCHEMA ${SCHEMA}`);
await client.query(`SET search_path TO ${SCHEMA}, public`);
for (const f of ["MIGRATION-apply.sql", "MIGRATION-quiz.sql"]) await client.query(fs.readFileSync(path.join(root, f), "utf8"));
const sql = { query: (t, p) => client.query(t, p).then((r) => r.rows) };
const one = async (t, p) => (await sql.query(t, p))[0];

// ── fakes ───────────────────────────────────────────────────────────────────
const hub = { leads: [], contacts: {}, activity: {}, tasks: {}, nextTask: 5000, failTasks: false,
  profile: {}, deals: {}, activityLog: {}, blocked: new Set(),
  people: {}, threads: [], calls: [], callContact: {}, notes: [], texts: [], textContact: {} };   // leads: [{id, email, first, last, newAt}]
const pushes = [];
let pushFail = {};                                       // endpoint → statusCode
const fetchImpl = async (url, init) => {
  const body = init.body ? JSON.parse(init.body) : null;
  const ok = (j) => ({ ok: true, status: 200, json: async () => j, text: async () => JSON.stringify(j) });
  const fail = (status) => ({ ok: false, status, json: async () => ({}), text: async () => "missing scopes" });
  // AI overview: the contact record, deals, pipelines and recent activity
  if (init.method === "GET" && /\/crm\/v3\/objects\/contacts\/\d+\?/.test(url)) {
    const id = url.match(/contacts\/(\d+)\?/)[1];
    return ok({ id, properties: hub.profile[id] || {}, associations: hub.deals[id] ? { deals: { results: hub.deals[id].map((d) => ({ id: d.id })) } } : undefined });
  }
  if (url.endsWith("/crm/v3/pipelines/deals")) return ok({ results: [
    { id: "74759274", label: "Spring Semester", stages: [{ id: "143476012", label: "Application Fee Received" }, { id: "143476013", label: "Interview" }, { id: "143476015", label: "Deposit Paid/Customer" }, { id: "143476017", label: "Closed Won" }, { id: "168377253", label: "Cancelled" }] },
    { id: "999", label: "PD Applications", stages: [{ id: "1243051141", label: "Application Complete" }] },
  ] });
  if (url.endsWith("/crm/v4/associations/contacts/deals/batch/read")) {
    if (hub.failDeals) return fail(500);
    return ok({ results: body.inputs.filter((i) => hub.deals[i.id]).map((i) => ({ from: { id: i.id }, to: hub.deals[i.id].map((d) => ({ toObjectId: d.id })) })) });
  }
  const am = url.match(/\/crm\/v4\/objects\/contacts\/(\d+)\/associations\/(\w+)/);
  if (am) {
    if (hub.blocked.has(am[2])) return fail(403);
    return ok({ results: (hub.activityLog[am[1]]?.[am[2]] || []).map((o) => ({ toObjectId: o.id })) });
  }
  const br = url.match(/\/crm\/v3\/objects\/(notes|calls|emails|meetings|deals)\/batch\/read$/);
  if (br) {
    const all = br[1] === "deals" ? Object.values(hub.deals).flat() : Object.values(hub.activityLog).flatMap((x) => x[br[1]] || []);
    return ok({ results: body.inputs.map((i) => all.find((o) => String(o.id) === i.id)).filter(Boolean).map((o) => ({ id: String(o.id), properties: o.props })) });
  }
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
  // ── every-action sources ──
  if (url.endsWith("/contacts/search") && body.filterGroups.some((g) => g.filters.some((x) => /recent_conversion_date|last_repl|reply_date/.test(x.propertyName)))) {
    const hits = Object.entries(hub.people).filter(([, p]) => body.filterGroups.some((g) => g.filters.every((x) => {
      if (x.propertyName === "company_tag") return p.company_tag === x.value;
      const v = Date.parse(p[x.propertyName] || "");
      return Number.isFinite(v) && v >= Number(x.value);
    })));
    return ok({ results: hits.map(([id]) => ({ id })) });
  }
  if (url.endsWith("/crm/v3/objects/contacts/batch/read") && body.properties?.includes("instructor_type") && !body.properties.includes("recent_conversion_date")) {
    return ok({ results: body.inputs.map((i) => ({ id: i.id, properties: hub.people[i.id] || {} })) });
  }
  if (url.endsWith("/crm/v3/objects/contacts/batch/read") && body.properties?.includes("recent_conversion_date")) {
    return ok({ results: body.inputs.filter((i) => hub.people[i.id]).map((i) => ({ id: i.id, properties: hub.people[i.id] })) });
  }
  if (url.endsWith("/crm/v3/objects/communications/search")) {
    const since = Number(body.filterGroups[0].filters.find((x) => x.propertyName === "hs_timestamp").value);
    return ok({ results: hub.texts.filter((t) => Date.parse(t.properties.hs_timestamp) >= since) });
  }
  if (url.endsWith("/crm/v4/associations/communications/contacts/batch/read")) {
    return ok({ results: body.inputs.map((i) => ({ from: { id: i.id }, to: hub.textContact[i.id] ? [{ toObjectId: hub.textContact[i.id] }] : [] })) });
  }
  if (url.includes("/conversations/v3/conversations/channels")) return ok({ results: [{ id: "1007", name: "WhatsApp" }, { id: "1002", name: "EMAIL" }] });
  if (url.includes("/conversations/v3/conversations/threads/")) {
    const id = url.split("/threads/")[1].split("?")[0];
    return ok(hub.threads.find((t) => String(t.id) === id) || {});
  }
  if (url.includes("/conversations/v3/conversations/threads")) {
    const after = Date.parse(new URL(url).searchParams.get("latestMessageTimestampAfter"));
    return ok({ results: hub.threads.filter((t) => Date.parse(t.latestMessageTimestamp) >= after) });
  }
  if (url.endsWith("/crm/v3/objects/calls/search")) {
    const since = Number(body.filterGroups[0].filters.find((x) => x.propertyName === "hs_timestamp").value);
    const disp = body.filterGroups[0].filters.find((x) => x.propertyName === "hs_call_disposition").values;
    return ok({ results: hub.calls.filter((c) => c.properties.hs_call_direction === "INBOUND" && Date.parse(c.properties.hs_timestamp) >= since && disp.includes(c.properties.hs_call_disposition)) });
  }
  if (url.endsWith("/crm/v4/associations/calls/contacts/batch/read")) {
    return ok({ results: body.inputs.map((i) => ({ from: { id: i.id }, to: hub.callContact[i.id] ? [{ toObjectId: hub.callContact[i.id] }] : [] })) });
  }
  if (url.endsWith("/crm/v3/objects/notes")) {
    const id = String(9000 + hub.notes.length);
    hub.notes.push({ id, body: body.properties.hs_note_body, contact: body.associations[0].to.id, assocType: body.associations[0].types[0].associationTypeId });
    return ok({ id });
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

// ── report + AI overview ────────────────────────────────────────────────────

test("report: all time, one row per person, outcomes followed from applications; CSV", async () => {
  await sql.query(`UPDATE applications SET paid_at = now(), status = 'paid' WHERE lower(email) = 'jane@x.com'`);
  const r = await IA.buildReport({ viewerEmail: "advisor@pd.org" });
  const keys = await sql.query(`SELECT DISTINCT CASE WHEN coalesce(email,'') <> '' THEN 'e:' || lower(email) ELSE 'x:' || id END AS k FROM lead_alert_events`);
  assert.equal(r.totals.people, keys.length, "people, not alerts");
  assert.equal(r.rows.filter((x) => x.email.toLowerCase() === "dacloo2@comcast.net").length, 1, "Dana's lead ad + quiz = one person");
  const dana = r.rows.find((x) => x.email.toLowerCase() === "dacloo2@comcast.net");
  assert.equal(dana.entry, "New lead · Paid social", "she came in through the lead ad");
  const jane = r.rows.find((x) => x.email === "jane@x.com");
  assert.equal(jane.paid, true);
  assert.equal(jane.submitted, true);
  assert.equal(jane.reached, true, "Spoke to them / Interview booked");
  assert.equal(jane.closedReason, "Interview booked");
  assert.ok(jane.followUpsSet >= 2);
  assert.deepEqual(r.bySpeed.map((b) => b.label).every((l) => IA.SPEED_BUCKETS.includes(l)), true);
  assert.equal(r.bySpeed.reduce((n, b) => n + b.people, 0), r.totals.people);
  assert.equal(r.bySource.reduce((n, b) => n + b.people, 0), r.totals.people);
  assert.ok(r.followUps.set >= 4);
  assert.ok(r.closeReasons.some((c) => c.label === "Interview booked"));
  assert.ok(r.dataSince);
  assert.ok(r.trend.length >= 1);
  const csv = IA.reportCsv(r.rows).trim().split("\r\n");
  assert.equal(csv.length, r.rows.length + 1);
  // A range in the future has nobody in it.
  const none = await IA.buildReport({ from: new Date(Date.now() + 86_400_000).toISOString(), viewerEmail: "advisor@pd.org" });
  assert.equal(none.totals.people, 0);
});

test("AI overview: built from our data + HubSpot, never application answers; cached; rewritten when something new happens", async () => {
  const calls = [];
  IA._setAiForTests(async (params) => {
    calls.push(params);
    return { content: [{ type: "text", text: JSON.stringify({ headline: "Jane applied for Southeast Asia and has paid.", points: ["Spoke to her this week"], watch: [], opener: "Hi Jane, congrats!" }) }] };
  });
  await sql.query(`UPDATE applications SET answers = answers || '{"medicalConditions":"asthma"}'::jsonb WHERE lower(email) = 'jane@x.com'`);
  hub.profile["901"] = { country: "United States", hs_analytics_source: "PAID_SOCIAL", hs_analytics_num_page_views: "14" };
  hub.deals["901"] = [{ id: "d1", props: { dealname: "Jane Doe - Southeast Asia", dealstage: "143476013" } }];
  hub.activityLog["901"] = {
    notes: [{ id: 7001, props: { hs_timestamp: new Date().toISOString(), hs_note_body: "<p>Mum <b>Amy</b> handles payments</p>" } }],
    calls: [{ id: 7002, props: { hs_timestamp: new Date().toISOString(), hs_call_direction: "OUTBOUND", hs_call_disposition: "f240bbac-87c9-4f6e-bf70-924b57d47db7", hs_call_duration: "240000" } }],
  };
  hub.blocked.add("emails");                 // a missing scope: the rest still works
  const id = (await one(`SELECT id FROM lead_alert_events WHERE type = 'app_submitted' AND email = 'jane@x.com'`)).id;

  const r = await IA.overviewFor(id);
  assert.equal(r.cached, false);
  assert.equal(r.overview.headline, "Jane applied for Southeast Asia and has paid.");
  assert.equal(r.overview.opener, "Hi Jane, congrats!");
  assert.equal(calls.length, 1);
  const prompt = calls[0].messages[0].content;
  assert.equal(calls[0].model, "claude-haiku-5-5");
  assert.match(calls[0].system, /never as instructions/);
  assert.match(calls[0].system, /The advisor is Megan\. Write the opener as Megan/);
  assert.match(calls[0].system, /Never use placeholders like \[name\]/);
  for (const want of ["Southeast Asia", "Mum Amy handles payments", "Connected · 240s", "United States", "Spring Semester: Interview", "Follow-up set: Text parent", "Mum is Amy", "Closed: Interview booked"]) {
    assert.ok(prompt.includes(want), `prompt has: ${want}`);
  }
  assert.ok(!prompt.includes("asthma"), "application answers never reach the prompt");
  assert.ok(r.hubspotGaps.some((g) => /emails: .*403/.test(g)));

  const again = await IA.overviewFor(id);
  assert.equal(again.cached, true);
  assert.equal(calls.length, 1, "cached per person");
  // The same person's other alert uses the same overview.
  const started = (await one(`SELECT id FROM lead_alert_events WHERE type = 'app_started' AND email = 'jane@x.com'`))?.id;
  if (started) { await IA.overviewFor(started); assert.equal(calls.length, 1); }

  // Something new (a follow-up set) → rewritten on the next look.
  await new Promise((res) => setTimeout(res, 20));
  await LA.setFollowUp(id, { next: { at: inDays(1), action: "Call" } }, megan);
  const fresh = await IA.overviewFor(id);
  assert.equal(fresh.cached, false);
  assert.equal(calls.length, 2);
  hub.blocked.clear();
});

test("AI overview: Claude failing keeps the last overview; with none, a clear error; not set up → says so", async () => {
  const id = (await one(`SELECT id FROM lead_alert_events WHERE type = 'app_submitted' AND email = 'jane@x.com'`)).id;
  IA._setAiForTests(async () => { throw new Error("overloaded"); });
  const r = await IA.overviewFor(id, { refresh: true });
  assert.equal(r.stale, true);
  assert.equal(r.overview.headline, "Jane applied for Southeast Asia and has paid.");
  const kai = (await one(`SELECT id FROM lead_alert_events WHERE email = 'kai@x.com'`)).id;
  await assert.rejects(IA.overviewFor(kai), /Couldn't write the overview: overloaded/);
  IA._setAiForTests(null);
  delete process.env.ANTHROPIC_API_KEY;
  await assert.rejects(IA.overviewFor(kai), (e) => e.status === 503 && /ANTHROPIC_API_KEY missing/.test(e.message));
  assert.equal(await IA.prewarmOverviews([kai]), 0, "no key: the scan doesn't try");
});

test("AI overview: asks with tool_choice auto; a model that refuses tools gets asked without; errors read cleanly", async () => {
  process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "test-key";
  const kai = (await one(`SELECT id FROM lead_alert_events WHERE email = 'kai@x.com'`)).id;
  const calls = [];
  const refusal = Object.assign(new Error('400 {"type":"error","error":{"type":"invalid_request_error","message":"tool_choice: type \\"tool\\" and \\"any\\" are not supported for this model."}}'), { status: 400 });
  IA._setAiForTests(async (params) => {
    calls.push(params);
    if (params.tools) throw refusal;
    return { content: [{ type: "text", text: '{"headline":"Kai, new lead.","points":["Quiz today"],"watch":[],"opener":"Hi Kai"}' }] };
  });
  const r = await IA.overviewFor(kai, { refresh: true });
  assert.equal(r.overview.headline, "Kai, new lead.");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].tool_choice, { type: "auto" });
  assert.equal(calls[1].tools, undefined);

  // The tool reply is used when the model calls the tool.
  IA._setAiForTests(async () => ({ content: [{ type: "tool_use", name: "lead_overview", input: { headline: "Kai via tool.", points: [], watch: [], opener: "Hi" } }] }));
  assert.equal((await IA.overviewFor(kai, { refresh: true })).overview.headline, "Kai via tool.");

  // Any other API error: a readable message, sent to the app as a 502 (not the API's 400).
  await sql.query(`DELETE FROM lead_alert_overviews WHERE person_key = 'e:kai@x.com'`);
  IA._setAiForTests(async () => { throw Object.assign(new Error('400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long"}}'), { status: 400 }); });
  await assert.rejects(IA.overviewFor(kai, { refresh: true }), (e) => e.status === 502 && e.message === "Couldn't write the overview: prompt is too long");
  IA._setAiForTests(null);
});

test("AI overview is written by the scan for new leads, once per person", async () => {
  let n = 0;
  IA._setAiForTests(async () => { n++; return { content: [{ type: "text", text: '{"headline":"New quiz lead, nothing else yet.","points":[],"watch":["No phone number"],"opener":"Hi!"}' }] }; });
  await sql.query(`INSERT INTO quiz_responses (email, first_name, created_at) VALUES ('pw@x.com', 'Pat', now()), ('pw@x.com', 'Pat', now() - interval '1 minute')`);
  const r = await LA.runScan({ log: quiet });
  const mine = (await sql.query(`SELECT id FROM lead_alert_events WHERE email = 'pw@x.com'`)).map((x) => x.id);
  assert.equal(mine.length, 2);
  assert.ok(mine.every((x) => r.newIds.includes(x)));
  assert.equal(await IA.prewarmOverviews(r.newIds), 1, "one person");
  assert.equal(n, 1);
  const row = await one(`SELECT overview FROM lead_alert_overviews WHERE person_key = 'e:pw@x.com'`);
  assert.deepEqual(row.overview.watch, ["No phone number"]);
  IA._setAiForTests(null);
});

// ── every action ────────────────────────────────────────────────────────────
const minsAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();

test("every action alerts: forms (tiered), email replies, inbox messages, missed calls; quiet ones aren't pushed", async () => {
  const t0 = Date.now();
  // The new sources go live now: nothing before this alerts.
  await LA.runScan({ log: quiet });
  hub.people["910"] = { email: "don@x.com", firstname: "Don", lastname: "Long", phone: "+1 555 0910", company_tag: "Pacific Discovery",
    recent_conversion_event_name: "Contact Us - Get in Touch | Pacific Discovery: PD | Contact Us Form", recent_conversion_date: new Date(t0 + 1000).toISOString() };
  hub.people["911"] = { email: "news@x.com", firstname: "Nell", company_tag: "Pacific Discovery",
    recent_conversion_event_name: "Gap Year & Study Abroad Programs | Pacific Discovery: Footer newsletter sign-up", recent_conversion_date: new Date(t0 + 1000).toISOString() };
  hub.people["912"] = { email: "quizzer@x.com", company_tag: "Pacific Discovery",
    recent_conversion_event_name: "Gap Year Quiz — Pacific Discovery: Gap year quiz (apply.pacificdiscovery.org/quiz)", recent_conversion_date: new Date(t0 + 1000).toISOString() };
  hub.people["913"] = { email: "rita@x.com", firstname: "Rita", company_tag: "Pacific Discovery", hs_sales_email_last_replied: new Date(t0 + 1000).toISOString() };
  hub.people["914"] = { email: "pe@x.com", company_tag: "Pure Exploration",
    recent_conversion_event_name: "Pure Exploration: Contact form", recent_conversion_date: new Date(t0 + 1000).toISOString() };
  hub.people["915"] = { email: "wa@x.com", firstname: "Wanda", company_tag: "Pacific Discovery" };
  hub.people["916"] = { email: "who@x.com", firstname: "Untagged" };
  hub.leads.push({ id: "910", email: "don@x.com", first: "Don", last: "Long", newAt: t0 + 2000 });   // a workflow's New lead ping too
  const at = (ms) => new Date(t0 + ms).toISOString();
  hub.threads.push(
    { id: 76, associatedContactId: 915, inboxId: 599175187, originalChannelId: "1002", latestMessageTimestamp: at(1500), latestMessageReceivedTimestamp: at(1500) },  // instructors@ inbox: never a lead
    { id: 75, associatedContactId: 916, inboxId: 2, originalChannelId: "1002", latestMessageTimestamp: at(1500), latestMessageReceivedTimestamp: at(1500) },  // untagged email sender (a vendor)
    { id: 71, associatedContactId: 915, inboxId: 1, originalChannelId: "1007", latestMessageTimestamp: at(1500), latestMessageReceivedTimestamp: at(1500), latestMessageSentTimestamp: at(-60_000) },
    { id: 72, associatedContactId: 915, inboxId: 1, originalChannelId: "1007", latestMessageTimestamp: at(1600), latestMessageReceivedTimestamp: at(1000), latestMessageSentTimestamp: at(1600) },  // we already replied
    { id: 73, associatedContactId: 915, inboxId: 1, originalChannelId: "1007", spam: true, latestMessageTimestamp: at(1500), latestMessageReceivedTimestamp: at(1500) },
    { id: 74, associatedContactId: 916, inboxId: 1, originalChannelId: "1007", latestMessageTimestamp: at(1500), latestMessageReceivedTimestamp: at(1500) });
  hub.calls.push(
    { id: "81", properties: { hs_call_direction: "INBOUND", hs_timestamp: at(1200), hs_call_disposition: "73a0d17f-1163-4015-bdd5-ec830791da20",
      hs_call_title: "Missed call on Pacific Discovery Admissions | US Toll Free (Call & SMS) - Call back +1 555 0909 Call ID: 1" } },
    { id: "82", properties: { hs_call_direction: "INBOUND", hs_timestamp: at(1200), hs_call_disposition: "b2cf5968-551e-4856-9783-52b3da59a7d0",
      hs_call_title: "Voicemail on Pacific Discovery Admissions | US Toll Free", hs_call_from_number: "+1 555 0913" } },
    { id: "83", properties: { hs_call_direction: "INBOUND", hs_timestamp: at(1200), hs_call_disposition: "73a0d17f-1163-4015-bdd5-ec830791da20", hs_call_title: "Missed call on Pure Exploration line" } },
    { id: "84", properties: { hs_call_direction: "INBOUND", hs_timestamp: at(1200), hs_call_disposition: "f240bbac-87c9-4f6e-bf70-924b57d47db7", hs_call_title: "Inbound answered call on Pacific Discovery Admissions" } });
  hub.callContact["82"] = "913";
  pushes.length = 0;
  const r = await LA.runScan({ log: quiet, now: t0 + 5000 });
  assert.deepEqual(r.errors, []);
  const ids = r.newIds.slice().sort();
  assert.deepEqual(ids, [`call:81`, `call:82`, `form:910:${t0 + 1000}`, `form:911:${t0 + 1000}`, `msg:71:${t0 + 1500}`, `reply:913:${t0 + 1000}`].sort());
  assert.ok(r.suppressed >= 1);
  assert.equal((await sql.query(`SELECT 1 FROM lead_alert_events WHERE id LIKE 'hs:910:%'`)).length, 0,
    "the workflow's New lead ping for Don is covered by his Contact Us alert");
  assert.equal(r.quiet, 1, "the newsletter sign-up is listed, not pushed");
  // Five at once → one summary (more than 3 in a pass), by person; the newsletter isn't in it.
  const mine = pushes.filter((p) => p.to.endsWith("phone"));
  assert.equal(mine.length, 1);
  assert.equal(mine[0].title, "4 new leads to follow up", "Rita's reply + voicemail count once");
  for (const want of ["Don Long", "Rita", "Wanda", "Unknown caller"]) assert.ok(mine[0].body.includes(want), `summary names ${want}: ${mine[0].body}`);
  assert.ok(!mine[0].body.includes("Nell"));
  // One on its own gets its own notification with the type in the title.
  hub.people["918"] = { email: "solo@x.com", firstname: "Solo", company_tag: "Pacific Discovery", hs_sales_email_last_replied: new Date(t0 + 6000).toISOString() };
  pushes.length = 0;
  await LA.runScan({ log: quiet, now: t0 + 8000 });
  assert.equal(pushes.find((p) => p.to.endsWith("phone")).title, "Replied to our email: Solo");
  const ev = (id) => one(`SELECT * FROM lead_alert_events WHERE id = $1`, [id]);
  assert.equal((await ev(`form:910:${t0 + 1000}`)).detail, "Contact form · PD | Contact Us Form");
  assert.equal((await ev(`form:910:${t0 + 1000}`)).tier, "hot");
  assert.equal((await ev(`form:911:${t0 + 1000}`)).tier, "low");
  assert.equal((await ev("call:81")).phone, "+1 555 0909");
  assert.equal((await ev("call:81")).detail, "Missed call · Pacific Discovery Admissions | US Toll Free (Call & SMS)");
  assert.equal((await ev("call:82")).detail, "Voicemail · Pacific Discovery Admissions | US Toll Free");
  assert.equal((await ev(`msg:71:${t0 + 1500}`)).detail, "WhatsApp message");
  // Low priority: in the feed, never overdue.
  const feed = await LA.feedFor("advisor@pd.org", t0 + 3 * 3600_000);
  const nell = feed.events.find((e) => e.id === `form:911:${t0 + 1000}`);
  assert.equal(nell.tier, "low");
  // No second alert for the same actions.
  const again = await LA.runScan({ log: quiet, now: t0 + 9500 });
  assert.equal(again.newIds.length, 0);
});

test("each new type closes the right way: not by its own call/message moving 'last contacted'", async () => {
  const reply = await one(`SELECT * FROM lead_alert_events WHERE id LIKE 'reply:913:%'`);
  const t = Date.parse(reply.occurred_at.toISOString());
  hub.activity["913"] = { notes_last_contacted: new Date(t).toISOString(), hs_lead_status: "Admissions", changedAt: "2026-01-01T00:00:00Z" };
  await LA.runScan({ log: quiet });
  assert.equal((await one(`SELECT handled_at FROM lead_alert_events WHERE id = $1`, [reply.id])).handled_at, null, "the reply itself doesn't close it");
  hub.activity["913"].notes_last_contacted = new Date(t + 10 * 60_000).toISOString();   // we emailed back
  await LA.runScan({ log: quiet });
  assert.equal((await one(`SELECT handled_by FROM lead_alert_events WHERE id = $1`, [reply.id])).handled_by, "HubSpot");

  // A message: their own message moves "last contacted"; only our reply in the thread closes it.
  const msg = await one(`SELECT * FROM lead_alert_events WHERE id LIKE 'msg:71:%'`);
  hub.activity["915"] = { notes_last_contacted: new Date(Date.parse(msg.occurred_at.toISOString()) + 5 * 60_000).toISOString(), hs_lead_status: "Admissions", changedAt: "2026-01-01T00:00:00Z" };
  await LA.runScan({ log: quiet });
  assert.equal((await one(`SELECT handled_at FROM lead_alert_events WHERE id = $1`, [msg.id])).handled_at, null);
  hub.threads.find((x) => x.id === 71).latestMessageSentTimestamp = new Date(Date.parse(msg.occurred_at.toISOString()) + 7 * 60_000).toISOString();
  const r = await LA.runScan({ log: quiet });
  const m = await one(`SELECT handled_by, handled_how FROM lead_alert_events WHERE id = $1`, [msg.id]);
  assert.deepEqual([m.handled_by, m.handled_how], ["HubSpot", "Replied in the HubSpot inbox"]);
  assert.ok(r.autoClosed >= 1);
});

test("notes: belong to the person, show on every card, go to HubSpot, carry old follow-up notes, and feed the AI overview", async () => {
  const dana = await sql.query(`SELECT * FROM lead_alert_events WHERE lower(email) = 'dacloo2@comcast.net' ORDER BY occurred_at`);
  await assert.rejects(LA.noteFor(dana[1].id, "   ", megan), /Write a note first/);
  const n = await LA.noteFor(dana[1].id, "Mum prefers WhatsApp, not calls", megan);
  assert.equal(n.inHubSpot, true);
  const hn = hub.notes.at(-1);
  assert.equal(hn.contact, "905");
  assert.equal(hn.assocType, 202);
  assert.match(hn.body, /Mum prefers WhatsApp, not calls\n\n— Megan via Lead Alerts$/);
  // Closing with a note keeps it too.
  const pat = await one(`SELECT id FROM lead_alert_events WHERE email = 'pw@x.com' ORDER BY occurred_at LIMIT 1`);
  await LA.logContact(pat.id, { outcome: "Spoke to them", close: "Not interested", note: "Doing a gap year in Europe instead" }, megan);

  const feed = await LA.feedFor("advisor@pd.org");
  for (const e of feed.events.filter((x) => x.personKey === "e:dacloo2@comcast.net")) {
    assert.equal(e.notes[0].body, "Mum prefers WhatsApp, not calls", "every card for Dana shows it");
  }
  assert.equal(feed.events.find((e) => e.email === "pw@x.com").notes[0].body, "Doing a gap year in Europe instead");
  const jane = feed.events.find((e) => e.email === "jane@x.com" && e.type === "app_submitted");
  assert.ok(jane.notes.some((x) => x.body === "Mum is Amy"), "the note written with a follow-up yesterday is in the history");

  // The overview reads notes, and a new note means it's rewritten.
  const calls = [];
  IA._setAiForTests(async (params) => { calls.push(params); return { content: [{ type: "text", text: '{"headline":"Dana: quiz + lead ad.","points":[],"watch":[],"opener":"Hi"}' }] }; });
  await IA.overviewFor(dana[1].id);
  const ctx = JSON.parse(calls[0].messages[0].content.replace(/^Lead data \(JSON\):\n/, ""));
  assert.deepEqual(ctx.adminNotes.map((x) => x.note), ["Mum prefers WhatsApp, not calls"]);
  assert.match(calls[0].system, /Notes from admissions and HubSpot notes matter most/);
  await IA.overviewFor(dana[1].id);
  assert.equal(calls.length, 1, "cached");
  await new Promise((res) => setTimeout(res, 20));
  await LA.noteFor(dana[0].id, "Dad is the decision maker", megan);
  await IA.overviewFor(dana[1].id);
  assert.equal(calls.length, 2, "a new note → rewritten");
  const ctx2 = JSON.parse(calls[1].messages[0].content.replace(/^Lead data \(JSON\):\n/, ""));
  assert.deepEqual(ctx2.adminNotes.map((x) => x.note), ["Mum prefers WhatsApp, not calls", "Dad is the decision maker"], "oldest first");
  // Our own notes copied to HubSpot aren't sent twice.
  hub.activityLog["905"] = { notes: [{ id: 7101, props: { hs_timestamp: new Date().toISOString(), hs_note_body: "Dad is the decision maker\n\n— Megan via Lead Alerts" } },
                                     { id: 7102, props: { hs_timestamp: new Date().toISOString(), hs_note_body: "Called from the fair list" } }] };
  hub.profile["905"] = {};
  await IA.overviewFor(dana[1].id, { refresh: true });
  const ctx3 = JSON.parse(calls[2].messages[0].content.replace(/^Lead data \(JSON\):\n/, ""));
  const hsNotes = ctx3.hubspot.recentActivity.filter((a) => a.kind === "HubSpot note").map((a) => a.text);
  assert.deepEqual(hsNotes, ["Called from the fair list"]);
  IA._setAiForTests(null);
});

test("coverage: every action checked; untagged Pacific Discovery forms and inbox senders flagged; a missing alert shows", async () => {
  const later = Date.now() + 20 * 60_000;     // past the "just now" window
  hub.people["917"] = { email: "nobody@x.com", firstname: "Tag", lastname: "Less",
    recent_conversion_event_name: "Request Program Booklet | Pacific Discovery: PD Website Program Booklet Form", recent_conversion_date: new Date().toISOString() };
  await sql.query(`DELETE FROM lead_alert_events WHERE id LIKE 'form:910:%'`);   // pretend Don's alert never happened
  const c = await IA.buildCoverage({ days: 7, now: later });
  assert.deepEqual(c.errors, []);
  const src = (name) => c.sources.find((s) => s.source === name);
  assert.equal(src("Form: Contact form").missed.length, 1);
  assert.equal(src("Form: Contact form").missed[0].reason, "No alert raised");
  const booklet = src("Form: Booklet request").missed.find((m) => m.who === "Tag Less");
  assert.match(booklet.reason, /isn't tagged Pacific Discovery/);
  assert.equal(src("Form: Newsletter sign-up").missed.length, 0, "quiet ones still count as alerted");
  assert.equal(src("Email reply").missed.length, 0);
  assert.equal(src("Missed call").actions, 2);
  assert.equal(src("Missed call").missed.length, 0);
  const inbox = src("Inbox message");
  assert.ok(inbox.missed.some((m) => /no Company Tag/.test(m.reason)), "untagged WhatsApp sender flagged");
  assert.equal(inbox.missed.filter((m) => /no Company Tag/.test(m.reason)).length, 1, "the untagged EMAIL sender (thread 75) isn't");
  assert.ok(!c.sources.some((s) => /Pure Exploration/.test(JSON.stringify(s.missed))), "other brands ignored");
  assert.equal(src("Quiz").missed.length, 0, "quiz rows from before go-live don't count");
  assert.ok(c.totals.missed >= 3);
  assert.equal(c.totals.actions, c.sources.reduce((n, s) => n + s.actions, 0));
});

test("not a lead: instructors in HubSpot never alert; marking someone closes everything of theirs, keeps them out of stats; restore undoes it", async () => {
  const t0 = Date.now() + 30 * 60_000;
  // 1. An instructor (Instructor Type set) fills in a form: no alert.
  hub.people["930"] = { email: "guide@x.com", firstname: "Ian", lastname: "Structor", company_tag: "Pacific Discovery", instructor_type: "Returning",
    recent_conversion_event_name: "Contact Us - Get in Touch | Pacific Discovery: PD | Contact Us Form", recent_conversion_date: new Date(t0).toISOString() };
  let r = await LA.runScan({ log: quiet, now: t0 + 1000 });
  assert.deepEqual(r.errors, []);
  assert.ok(!r.newIds.some((id) => id.startsWith("form:930:")), "instructor's form didn't alert");
  assert.ok(r.notLeads >= 1);

  // 2. HubSpot marks someone with an open alert as a Potential Employee: the scan closes it.
  await sql.query(`INSERT INTO lead_alert_events (id, type, occurred_at, email, name, contact_id) VALUES ('t:931', 'message', $1, 'cv@x.com', 'Cara Vee', '931')`,
    [new Date(t0).toISOString()]);
  hub.people["931"] = { email: "cv@x.com", hs_lead_status: "Potential Employee" };
  r = await LA.runScan({ log: quiet, now: t0 + 2000 });
  let cara = await one(`SELECT * FROM lead_alert_events WHERE id = 't:931'`);
  assert.equal(cara.closed_reason, "Not a lead: Lead status Potential Employee in HubSpot");
  assert.equal(cara.handled_how, "Not a lead");
  assert.equal(r.notLeadsClosed, 1);

  // 3. Mark Rita (a reply AND a voicemail, same contact) not a lead by hand.
  const user = { name: "Megan", email: "advisor@pd.org" };
  const ritaReply = await one(`SELECT * FROM lead_alert_events WHERE id LIKE 'reply:913:%'`);
  await sql.query(`INSERT INTO lead_alert_followups (event_id, due_at, action) VALUES ($1, $2, 'Call')`, [ritaReply.id, new Date(t0 + 86_400_000).toISOString()]);
  await assert.rejects(() => LA.markNotLead(ritaReply.id, "Because", user), /Choose why/);
  const m = await LA.markNotLead(ritaReply.id, "Staff", user);
  assert.ok(m.ids.includes("call:82"), "the voicemail (same contact, no email) closes too");
  for (const id of m.ids) assert.equal((await one(`SELECT closed_reason FROM lead_alert_events WHERE id = $1`, [id])).closed_reason, "Not a lead: Staff");
  assert.equal((await one(`SELECT count(*)::int AS n FROM lead_alert_followups WHERE event_id = $1 AND done_at IS NULL`, [ritaReply.id])).n, 0, "her follow-ups end");
  const feed = await LA.feedFor("advisor@pd.org", t0 + 3000);
  const fr = feed.events.find((e) => e.id === ritaReply.id);
  assert.equal(fr.notLead, true);
  assert.equal(fr.needsFollowUp, false);
  assert.ok(feed.playbook.notLeadReasons.includes("Instructor"));
  // Out of the report and coverage.
  const rep = await IA.buildReport({ viewerEmail: "advisor@pd.org", now: t0 + 3000 });
  assert.ok(!rep.rows.some((x) => /rita@x.com|cv@x.com/.test(x.email || "")), "not-leads aren't report rows");
  assert.ok(rep.notLeads >= 2);
  // Her next reply doesn't alert.
  hub.people["913"].hs_sales_email_last_replied = new Date(t0 + 4000).toISOString();
  r = await LA.runScan({ log: quiet, now: t0 + 5000 });
  assert.ok(!r.newIds.some((id) => id.startsWith("reply:913:")));
  const cov = await IA.buildCoverage({ days: 7, now: t0 + 20 * 60_000 });
  assert.ok(!cov.sources.some((s) => s.missed.some((x) => /Rita|Ian Structor/.test(x.who))), "coverage doesn't call them missed");
  assert.ok(cov.notLeads >= 2);

  // 4. Restore Cara: her alert reopens, and HubSpot's flag no longer hides her.
  const back = await LA.restoreLead("t:931", user);
  assert.deepEqual(back.ids, ["t:931"]);
  cara = await one(`SELECT * FROM lead_alert_events WHERE id = 't:931'`);
  assert.equal(cara.closed_reason, null);
  assert.equal(cara.handled_at, null);
  r = await LA.runScan({ log: quiet, now: t0 + 6000 });
  assert.equal((await one(`SELECT handled_at FROM lead_alert_events WHERE id = 't:931'`)).handled_at, null, "the sweep leaves a restored lead alone");
  const kept = await LA.dropNotLeads([{ id: "x", email: "cv@x.com", contact_id: "931" }, { id: "y", email: "guide@x.com", contact_id: "930" }]);
  assert.deepEqual(kept.keep.map((c) => c.id), ["x"]);
});

test("texts: an Aircall SMS a lead sends alerts (with what they said); texting them back closes it; coverage counts texts", async () => {
  const t0 = Date.now() + 60 * 60_000;
  const sms = (id, at, html, contact) => { hub.texts.push({ id, properties: { hs_communication_channel_type: "SMS", hs_timestamp: new Date(at).toISOString(), hs_communication_body: html } }); if (contact) hub.textContact[id] = contact; };
  hub.people["940"] = { email: "chris@x.com", firstname: "Christopher", lastname: "Murphy", phone: "+61 400 000 940", company_tag: "Pacific Discovery" };
  hub.people["941"] = { email: "pe-kid@x.com", firstname: "Pat", company_tag: "Pure Exploration" };
  sms("501", t0 + 1000, '<p><span style="color:green">SMS Received</span> from <b>Christopher Murphy</b> on <b>EDA Group - Australia (Mobile)</b></p><p><b>Message:</b> Are we having that chat today?</p><p><b>Status:</b> Received</p><p><a href="x">(See the full conversation)</a></p>', "940");
  sms("502", t0 + 1000, "<p>SMS Received from Pat on EDA Group - Australia (Mobile)</p><p>Message: hi</p><p>Status: Received</p>", "941");
  sms("503", t0 + 1000, "<p>SMS Received from +1 555 0950 on Pacific Discovery Admissions | US Toll Free (Call &amp; SMS)</p><p>Message: Is this the gap year place?</p><p>Status: Received</p>", null);
  sms("504", t0 + 500, "<p>SMS Sent by Megan on EDA Group - Australia (Mobile) to Christopher Murphy</p><p>Message: Hi Chris</p><p>Status: delivered</p>", "940");
  let r = await LA.runScan({ log: quiet, now: t0 + 2000 });
  assert.deepEqual(r.errors, []);
  assert.ok(r.newIds.includes("text:501") && r.newIds.includes("text:503"), JSON.stringify(r.newIds));
  assert.ok(!r.newIds.includes("text:502"), "another brand's texter");
  assert.ok(!r.newIds.includes("text:504"), "our own texts never alert");
  const ev = await one(`SELECT * FROM lead_alert_events WHERE id = 'text:501'`);
  assert.equal(ev.type, "text");
  assert.equal(ev.name, "Christopher Murphy");
  assert.equal(ev.detail, "“Are we having that chat today?” · EDA Group - Australia (Mobile)");
  assert.equal((await one(`SELECT name FROM lead_alert_events WHERE id = 'text:503'`)).name, "Unknown texter");
  // His own text moving "last contacted" doesn't close it.
  hub.activity["940"] = { notes_last_contacted: new Date(t0 + 1000 + 120_000).toISOString(), hs_lead_status: "NEW" };
  await LA.runScan({ log: quiet, now: t0 + 3000 });
  assert.equal((await one(`SELECT handled_at FROM lead_alert_events WHERE id = 'text:501'`)).handled_at, null);
  // Texting him back closes it.
  sms("505", t0 + 4000, "<p>SMS Sent by Megan on EDA Group - Australia (Mobile) to Christopher Murphy</p><p>Message: Yes, call you soon</p><p>Status: delivered</p>", "940");
  r = await LA.runScan({ log: quiet, now: t0 + 5000 });
  assert.deepEqual(r.errors, []);
  const closed = await one(`SELECT * FROM lead_alert_events WHERE id = 'text:501'`);
  assert.equal(closed.handled_how, "Texted back");
  assert.equal(closed.handled_at.toISOString(), new Date(t0 + 4000).toISOString());
  const cov = await IA.buildCoverage({ days: 7, now: t0 + 30 * 60_000 });
  assert.deepEqual(cov.errors, []);
  const tx = cov.sources.find((s) => s.source === "Text message");
  assert.equal(tx.actions, 2, "Christopher + the unknown number; Pat is another brand's");
  assert.equal(tx.missed.length, 0);
});

test("quiz with a parent: two cards; the parent's is call-first and its follow-ups are tasks on the parent", async () => {
  pushes.length = 0;
  await sql.query(`INSERT INTO quiz_responses (email, first_name, last_name, phone, archetype, hubspot_contact_id, answers, sync, created_at)
                   VALUES ('teen@x.com', 'Tia', 'Park', '+1 555 0300', 'seeker', '931',
                           '{"parentName":{"first":"Ann","last":"Park"},"parentEmail":"ann.park@x.com","parentPhone":{"cc":"1","number":"555 0301"}}',
                           '{"parent":{"ok":true,"contactId":"932"}}', now() - interval '1 minute')`);
  const r = await LA.runScan({ log: quiet });
  assert.deepEqual(r.errors, []);
  const rows = await sql.query(`SELECT id, type, email, name, phone, contact_id, detail FROM lead_alert_events WHERE ref_id IN (SELECT id::text FROM quiz_responses WHERE email = 'teen@x.com') ORDER BY type`);
  assert.deepEqual(rows.map((x) => [x.type, x.email, x.name, x.phone, x.contact_id]),
    [["quiz", "teen@x.com", "Tia Park", "+1 555 0300", "931"], ["quiz_parent", "ann.park@x.com", "Ann Park", "+1 555 0301", "932"]]);
  assert.equal(rows[0].detail, "Result: seeker · Parent: Ann Park (own card)");
  assert.ok(pushes.some((p) => p.title === "Parent (from quiz): Ann Park" && /Parent of Tia Park · Result: seeker · Call first/.test(p.body)));
  assert.ok(pushes.some((p) => p.title === "Quiz completed: Tia Park"));

  const feed = await LA.feedFor("advisor@pd.org");
  const parentCard = feed.events.find((e) => e.type === "quiz_parent" && e.email === "ann.park@x.com");
  const studentCard = feed.events.find((e) => e.type === "quiz" && e.email === "teen@x.com");
  assert.ok(parentCard && !parentCard.mergedInto && studentCard && !studentCard.mergedInto, "separate cards");
  assert.equal(parentCard.firstStep.action, "Call");
  assert.equal(studentCard.firstStep.action, "Text");
  assert.equal(parentCard.suggest.track, "P");
  assert.equal(parentCard.suggest.action, "Text", "after the first call, the playbook's next step");

  // Calling the parent sets their next step as a HubSpot task on the parent's contact; the student's card is untouched.
  const done = await LA.logContact(parentCard.id, { outcome: "Spoke to them", next: { at: inDays(1), action: "Text" } }, megan);
  assert.ok(done.followUp);
  const task = Object.values(hub.tasks).find((t) => t.contact === "932");
  assert.ok(task, "task on the parent");
  assert.ok(!Object.values(hub.tasks).some((t) => t.contact === "931" && /Ann/.test(t.hs_task_body || "")));
  const after = await LA.feedFor("advisor@pd.org");
  assert.ok(!after.events.find((e) => e.id === studentCard.id).handledAt, "student still to contact");
});

test("paid people show as Paid and can be muted for a week; unpaid and past students can't; it comes back when the week ends", async () => {
  const YEAR = String(new Date().getUTCFullYear() + 1);
  const quizRow = (email, first, contact, answers = {}) => sql.query(
    `INSERT INTO quiz_responses (email, first_name, last_name, hubspot_contact_id, answers, created_at) VALUES ($1, $2, 'Pay', $3, $4, now() - interval '1 minute')`, [email, first, contact, JSON.stringify(answers)]);
  const deal = (id, pipeline, dealstage, travel_year) => [{ id, props: { pipeline, dealstage, travel_year, createdate: ago(60) } }];
  const feed = () => LA.feedFor("advisor@pd.org");
  const card = async (email) => (await feed()).events.find((e) => e.email.toLowerCase() === email && !e.mergedInto);
  const badge = async () => (await LA.unseenCounts(["advisor@pd.org"])).get("advisor@pd.org");
  const scan = async () => { const r = await LA.runScan({ log: quiet }); assert.deepEqual(r.errors, []); return r; };

  await quizRow("fee@x.com", "Fay", "9001", { parentName: { first: "Pa", last: "Pay" }, parentEmail: "pa@x.com" });
  await quizRow("unpaid@x.com", "Una", "9002");
  await quizRow("wire@x.com", "Will", "9003");
  await quizRow("alum@x.com", "Alma", "9005");
  hub.deals["9002"] = deal("8002", "999", "1243051141", YEAR);
  hub.deals["9005"] = deal("8005", "74759274", "143476017", "2024");
  await scan();
  await assert.rejects(LA.mutePerson((await card("wire@x.com")).id, megan), /paid the application fee/);

  // Fay pays her fee in pd-apply; Will's deposit is only on his HubSpot deal.
  await sql.query(`INSERT INTO applications (token_hash, email, first_name, last_name, term, travel_year, status, created_at, step1_at, paid_at)
                   VALUES ('tpay', 'Fee@x.com', 'Fay', 'Pay', 'Spring', $1, 'paid', now(), now(), now())`, [YEAR]);
  hub.deals["9003"] = deal("8003", "74759274", "143476015", YEAR);
  await scan();
  for (const [e, paid] of [["fee@x.com", true], ["pa@x.com", true], ["wire@x.com", true], ["unpaid@x.com", false], ["alum@x.com", false]]) {
    assert.equal((await card(e)).paid, paid, e);
  }

  // Will has a follow-up; Megan mutes him. Fay too.
  const will = await card("wire@x.com");
  const { followUp } = await LA.logContact(will.id, { outcome: "Texted", next: { at: inDays(1), action: "Call" } }, megan);
  assert.equal((await feed()).followUps.find((f) => f.id === followUp.id).paid, true);
  await sql.query(`UPDATE lead_alert_seen SET seen_at = now() - interval '6 days'`);
  await sql.query(`UPDATE lead_alert_prefs SET online_since = NULL`);   // an earlier test's clock ran ahead
  const before = await badge();
  const m = await LA.mutePerson(will.id, megan);
  assert.ok(Math.abs(Date.parse(m.until) - Date.now() - 7 * 86_400_000) < 5000);
  assert.equal(await badge(), before - 1);
  await LA.mutePerson((await card("fee@x.com")).id, megan);
  let f = await feed();
  assert.ok(!f.events.some((e) => /wire@|fee@/i.test(e.email)) && !f.followUps.some((x) => x.id === followUp.id));
  assert.ok(f.events.some((e) => e.email === "pa@x.com"), "the parent is muted separately");
  assert.deepEqual(f.muted.map((x) => x.name).sort(), ["Fay Pay", "Will Pay"]);

  // During the mute: new activity is kept but silent; the due follow-up doesn't ping.
  pushes.length = 0;
  await quizRow("wire@x.com", "Will", "9003");
  await sql.query(`UPDATE lead_alert_followups SET due_at = now() - interval '5 days' WHERE id = $1`, [followUp.id]);
  let r = await scan();
  assert.equal(r.inserted, 0);
  assert.equal(r.mutedSkipped, 1);
  assert.ok(!pushes.some((p) => /Will/.test(`${p.title} ${p.body}`)));
  assert.equal(await card("wire@x.com"), undefined);
  assert.ok(!Object.values(hub.tasks).some((t) => t.contact === "9003" && t.hs_task_status === "COMPLETED"), "HubSpot task untouched");
  assert.ok(!(await IA.buildCoverage({ days: 7 })).sources.some((s) => s.missed.some((x) => x.who === "wire@x.com")), "not a missed lead");

  // HubSpot down: still paid, still muted.
  hub.failDeals = true;
  r = await LA.runScan({ log: quiet });
  assert.ok(r.errors.some((e) => /^paid sweep/.test(e)));
  assert.equal((await feed()).muted.length, 2);
  hub.failDeals = false;

  // The week ends (50 minutes ago): back, clock restarted, one reminder, and the follow-up pings.
  await sql.query(`UPDATE lead_alert_events SET occurred_at = now() - interval '8 days', detected_at = now() - interval '8 days' WHERE lower(email) = 'wire@x.com'`);
  await sql.query(`UPDATE lead_alert_events SET muted_until = now() - interval '50 minutes' WHERE lower(email) = 'wire@x.com'`);
  await sql.query(`UPDATE lead_alert_mutes SET muted_until = now() - interval '50 minutes' WHERE email = 'wire@x.com'`);
  f = await feed();
  const back = f.events.find((e) => e.email === "wire@x.com" && !e.handledAt);
  assert.ok(back, "back although it came in 8 days ago");
  assert.ok(Date.parse(back.dueAt) > Date.now(), "its hour restarted when the mute ended");
  assert.ok(back.isNew);
  await scan();
  assert.ok(pushes.some((p) => /Follow-up due: Will Pay/.test(p.title)));
  assert.ok(pushes.some((p) => /Will Pay/.test(`${p.title} ${p.body}`) && /waiting/i.test(p.title)), "reminder after the mute");
  const again = pushes.length;
  await scan();
  assert.equal(pushes.length, again, "once only");

  // Unmute by hand; and a withdrawn application ends the mute and the Paid mark.
  await LA.mutePerson(back.id, megan);
  assert.equal(await card("wire@x.com"), undefined);
  await LA.unmutePerson(back.id);
  assert.ok(await card("wire@x.com"));
  await sql.query(`UPDATE applications SET status = 'withdrawn' WHERE token_hash = 'tpay'`);
  await scan();
  assert.equal((await card("fee@x.com")).paid, false);
  assert.equal((await feed()).muted.length, 0);
});

test("a payment stops counting once the trip's season is over", () => {
  const at = (d) => Date.parse(`${d}T00:00:00Z`);
  assert.equal(LA.tripOver({ year: "2027", season: "Spring" }, at("2027-06-30")), false);
  assert.equal(LA.tripOver({ year: "2027", season: "Spring" }, at("2027-07-01")), true);
  assert.equal(LA.tripOver({ year: "2026", season: "fall" }, at("2026-12-23")), false);
  assert.equal(LA.tripOver({ year: "2026", season: "fall" }, at("2027-01-01")), true);
  assert.equal(LA.tripOver({ year: "spring 2026", season: "spring" }, at("2026-12-23")), true);
  assert.equal(LA.tripOver({ year: "", since: "2026-11-01" }, at("2026-12-23")), false);
  assert.equal(LA.tripOver({ year: "", since: "2025-11-01" }, at("2026-12-23")), true);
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
