// test/lead-alerts.test.mjs — pure logic for the Lead Alerts phone app.
// Run: npm run test:lead-alerts   (the database-backed scan test is
// test/lead-alerts.db.test.mjs)

import assert from "node:assert/strict";
import {
  appDetail, autoCloseReason, buildDigest, buildPush, buildReminder, newLeadSetAt, stats, suppressDuplicateLeads, hubspotUrl,
  suggestNext, validateContact, buildFollowUpPush, TRACKS, personKey, collapseByPerson, formTier, parseAircallText,
  quizCandidates, firstStep, TRACK_FOR,
} from "../netlify/functions/_shared/lead-alerts.mjs";

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const T = (s) => Date.parse(s);

test("newLeadSetAt: newest time the status was set to NEW", () => {
  assert.equal(newLeadSetAt([
    { value: "OPEN", timestamp: "2026-10-29T10:00:00Z" },
    { value: "NEW", timestamp: "2026-10-29T09:00:00Z" },
    { value: "NEW", timestamp: "2026-10-20T09:00:00Z" },
  ]), T("2026-10-29T09:00:00Z"));
  assert.equal(newLeadSetAt([{ value: "OPEN", timestamp: "2026-10-29T10:00:00Z" }]), null);
  assert.equal(newLeadSetAt(undefined), null);
});

test("suppressDuplicateLeads: an application/quiz within 3h swallows the HubSpot ping", () => {
  const leads = [
    { email: "A@x.com", at: T("2026-10-29T10:00:00Z") },
    { email: "b@x.com", at: T("2026-10-29T10:00:00Z") },
    { email: "c@x.com", at: T("2026-10-29T10:00:00Z") },
  ];
  const others = [
    { email: "a@x.com", at: T("2026-10-29T09:58:00Z") },   // same person, 2 min apart → drop
    { email: "c@x.com", at: T("2026-10-29T05:00:00Z") },   // 5h apart → keep
  ];
  assert.deepEqual(suppressDuplicateLeads(leads, others).map((l) => l.email), ["b@x.com", "c@x.com"]);
});

test("autoCloseReason: a logged contact after the alert closes it", () => {
  const ev = { occurred_at: "2026-10-29T10:00:00Z" };
  assert.equal(autoCloseReason(ev, { notes_last_contacted: "2026-10-29T10:20:00Z", hs_lead_status: "NEW" }).why, "Contact logged in HubSpot");
  assert.equal(autoCloseReason(ev, { notes_last_contacted: "2026-10-29T10:20:00Z" }, T("2026-10-29T11:00:00Z")).at, "2026-10-29T10:20:00.000Z");
  assert.equal(autoCloseReason(ev, { notes_last_contacted: "2026-10-28T10:20:00Z", hs_lead_status: "NEW" }), null);
});

test("autoCloseReason: lead status moved off NEW after the alert closes it; before doesn't", () => {
  const ev = { occurred_at: "2026-10-29T10:00:00Z" };
  const r = autoCloseReason(ev, { hs_lead_status: "ATTEMPTED_TO_CONTACT", hs_lead_status_changed_at: "2026-10-29T10:30:00Z" });
  assert.equal(r.why, "Lead status → attempted to contact");
  assert.equal(autoCloseReason(ev, { hs_lead_status: "OPEN", hs_lead_status_changed_at: "2026-10-29T09:00:00Z" }), null);
  assert.equal(autoCloseReason(ev, null), null);
});

test("buildPush: one alert names the person and the deadline", () => {
  const p = buildPush([{ id: "app1:1", type: "app_started", occurred_at: "2026-10-29T17:00:00Z", name: "Jane Doe", detail: "Fall 2027 · Semester" }], 3);
  assert.equal(p.title, "Application started: Jane Doe");
  assert.match(p.body, /Fall 2027 · Semester — follow up by \d{1,2}:\d{2}/);
  assert.equal(p.badge, 3);
  assert.equal(p.tag, "app1:1");
  assert.equal(p.url, "/lead-alerts/#app1%3A1");
});

test("buildPush: several alerts become one summary", () => {
  const evs = ["A", "B", "C", "D", "E", "F"].map((n, i) => ({ id: String(i), type: "quiz", occurred_at: "2026-10-29T17:00:00Z", name: n }));
  const p = buildPush(evs, 6);
  assert.equal(p.title, "6 new leads to follow up");
  assert.equal(p.body, "A, B, C, D +2 more");
});

test("buildReminder: says how long is left", () => {
  const now = T("2026-10-29T17:45:00Z");
  const r = buildReminder({ id: "q", type: "quiz", occurred_at: "2026-10-29T17:00:00Z", name: "Sam" }, 1, now);
  assert.equal(r.title, "Still waiting: Sam");
  assert.match(r.body, /Quiz completed 45 min ago — 15 min left in the hour/);
});

test("buildDigest: counts by kind, names the first few", () => {
  const e = (type, name) => ({ id: name, type, name, occurred_at: "2026-10-29T08:00:00Z" });
  const d = buildDigest([e("quiz", "A"), e("quiz", "B"), e("app_submitted", "C"), e("new_lead", "D")], 4);
  assert.equal(d.title, "While you were off: 4 leads waiting");
  assert.equal(d.body, "1 application, 2 quizzes, 1 new lead — A, B, C…");
  assert.equal(buildDigest([e("app_started", "Ana")], 1).title, "While you were off: Ana");
});

test("buildReminder: an off-hours lead counts from when her hours started", () => {
  const r = buildReminder({ id: "q", type: "quiz", occurred_at: "2026-10-29T03:00:00Z", name: "Nora" }, 1,
    T("2026-10-29T16:45:00Z"), T("2026-10-29T16:00:00Z"));
  assert.match(r.body, /your hours started 45 min ago — 15 min left/);
});

test("stats: an off-hours lead's hour starts with her hours", () => {
  const s = stats([{ occurredAt: "2026-10-29T03:00:00Z", clockStartAt: "2026-10-29T16:00:00Z", handledAt: "2026-10-29T16:20:00Z" }], T("2026-10-29T17:00:00Z"));
  assert.equal(s.medianMinutes, 20);
  assert.equal(s.withinHourPct, 100);
});

test("stats: open, overdue, median and within-the-hour", () => {
  const now = T("2026-10-29T12:00:00Z");
  const s = stats([
    { occurredAt: "2026-10-29T11:30:00Z" },                                         // open, not overdue
    { occurredAt: "2026-10-29T10:00:00Z" },                                         // open, overdue
    { occurredAt: "2026-10-29T09:00:00Z", handledAt: "2026-10-29T09:20:00Z" },      // 20 min
    { occurredAt: "2026-10-29T08:00:00Z", handledAt: "2026-10-29T09:30:00Z" },      // 90 min
    { occurredAt: "2026-10-29T07:00:00Z", handledAt: "2026-10-29T07:10:00Z" },      // 10 min
  ], now);
  assert.deepEqual(s, { open: 2, overdue: 1, medianMinutes: 20, withinHourPct: 67, handled: 3 });
});

test("appDetail + hubspotUrl", () => {
  assert.equal(appDetail({ program: "Southeast Asia Semester", term: "Fall", travel_year: "2027" }), "Southeast Asia Semester · Fall 2027");
  assert.equal(appDetail({ program: "", season: "Spring", travel_year: "" }), "Spring");
  assert.equal(hubspotUrl(null), null);
  assert.match(hubspotUrl("123"), /\/record\/0-1\/123$/);
});

test("suggestNext: follows the playbook track for each alert type", () => {
  const at = T("2026-12-01T18:00:00Z");
  const h = 3600_000, d = 24 * h;
  // New lead / quiz → track A. Contacted within the hour → day 1 call + text.
  assert.deepEqual(
    (({ track, day, action }) => ({ track, day, action }))(suggestNext("quiz", at, at + h)),
    { track: "A", day: 1, action: "Call + text" });
  assert.equal(suggestNext("new_lead", at, at + 1 * d + h).day, 3);
  assert.equal(suggestNext("new_lead", at, at + 10 * d + h).action, "Close");
  assert.equal(suggestNext("new_lead", at, at + 15 * d), null, "track over");
  // Application started → B; submitted, fee unpaid → C (day 1 is the parent).
  assert.equal(suggestNext("app_started", at, at + h).track, "B");
  const c = suggestNext("app_submitted", at, at + h);
  assert.equal(c.track, "C");
  assert.equal(c.action, "Text parent");
  assert.equal(c.label, "Day 1 · Text parent — Text or call the parent");
  assert.equal(suggestNext("app_submitted", at, at + 7 * d + h).day, 12);
  // Every track ends with a decision on day 14.
  for (const t of Object.values(TRACKS)) assert.deepEqual(t.steps.at(-1).day, 14);
});

test("validateContact: next follow-up or a reason, never neither", () => {
  const now = T("2026-12-01T18:00:00Z");
  const next = { at: "2026-12-02T18:00:00Z", action: "Call", note: "  ask about dates " };
  assert.deepEqual(validateContact({ outcome: "Texted", next }, { now }),
    { outcome: "Texted", close: null, next: { at: "2026-12-02T18:00:00.000Z", action: "Call", note: "ask about dates" } });
  assert.deepEqual(validateContact({ outcome: "Spoke to them", close: "Interview booked" }, { now }),
    { outcome: "Spoke to them", close: "Interview booked", next: null });
  assert.throws(() => validateContact({ outcome: "Texted" }, { now }), /Set the next follow-up/);
  assert.throws(() => validateContact({ next }, { now }), /what happened/);
  assert.throws(() => validateContact({ outcome: "Texted", next, close: "Applied" }, { now }), /not both/);
  assert.throws(() => validateContact({ outcome: "Texted", next: { ...next, at: "2026-11-30T18:00:00Z" } }, { now }), /in the past/);
  assert.throws(() => validateContact({ outcome: "Texted", next: { ...next, action: "Fax" } }, { now }), /what the next follow-up is/);
  assert.throws(() => validateContact({ outcome: "Texted", close: "Bored" }, { now }), /Unknown reason/);
  // "Set follow-up" on an already-contacted lead needs no outcome.
  assert.equal(validateContact({ next }, { now, needOutcome: false }).next.action, "Call");
});

test("buildFollowUpPush: one names the person and the action; several summarise", () => {
  const one = buildFollowUpPush([{ id: "7", name: "Jane Doe", action: "Call", note: "Ask about dates" }], 2);
  assert.deepEqual(one, { title: "Follow-up due: Jane Doe", body: "Call — Ask about dates", tag: "fu-7", url: "/lead-alerts/#fu-7", badge: 2, renotify: true });
  const many = buildFollowUpPush(["A", "B", "C", "D", "E"].map((n, i) => ({ id: String(i), name: n, action: "Text" })), 0);
  assert.equal(many.title, "5 follow-ups due");
  assert.equal(many.body, "A, B, C, D +1 more");
  assert.equal(many.url, "/lead-alerts/#followups");
});

test("personKey: same email = same person (any case); else the HubSpot contact", () => {
  assert.equal(personKey({ id: "a", email: "Dacloo2@Comcast.net " }), "e:dacloo2@comcast.net");
  assert.equal(personKey({ id: "a", email: "", contact_id: "55" }), "c:55");
  assert.equal(personKey({ id: "a", email: "", contactId: "55" }), "c:55");
  assert.equal(personKey({ id: "a" }), "id:a");
});

test("collapseByPerson: a lead ad then a quiz from the same person is one card, led by the quiz", () => {
  const ad = { id: "hs:1", type: "new_lead", email: "dacloo2@comcast.net", occurred_at: "2026-12-07T15:21:00Z" };
  const quiz = { id: "quiz:1", type: "quiz", email: "DACLOO2@comcast.net", occurred_at: "2026-12-07T15:25:00Z" };
  const other = { id: "quiz:2", type: "quiz", email: "sam@x.com", occurred_at: "2026-12-07T15:30:00Z" };
  const g = collapseByPerson([ad, quiz, other]);
  assert.equal(g.length, 2);
  assert.equal(g[0].primary, quiz, "the quiz outranks the lead ad");
  assert.deepEqual(g[0].others, [ad]);
  assert.equal(g[1].primary, other);
  // An application beats everything; on a tie the newest leads.
  const app = { id: "app2:1", type: "app_submitted", email: "dacloo2@comcast.net", occurred_at: "2026-12-07T09:00:00Z" };
  assert.equal(collapseByPerson([ad, quiz, app])[0].primary, app);
  const q2 = { ...quiz, id: "quiz:3", occurred_at: "2026-12-07T16:00:00Z" };
  assert.equal(collapseByPerson([quiz, q2])[0].primary, q2);
});

test("buildPush: a second alert for the same person replaces the first on the lock screen", () => {
  const a = buildPush([{ id: "hs:1", type: "new_lead", email: "Dana@x.com", occurred_at: "2026-12-07T15:21:00Z", name: "Dana" }], 1);
  const b = buildPush([{ id: "quiz:1", type: "quiz", email: "dana@x.com", occurred_at: "2026-12-07T15:25:00Z", name: "Dana" }], 2);
  assert.equal(a.tag, "p:dana@x.com");
  assert.equal(b.tag, a.tag);
  assert.equal(b.url, "/lead-alerts/#quiz%3A1");
});

test("formTier: what each HubSpot form means", () => {
  assert.deepEqual(formTier("Contact Us - Get in Touch | Pacific Discovery: PD | Contact Us Form"), { tier: "hot", label: "Contact form" });
  assert.deepEqual(formTier("Facebook Lead Ads: Tier 1 DMA's"), { tier: "warm", label: "Lead ad" });
  assert.deepEqual(formTier("Request Program Booklet | Pacific Discovery: PD Website Program Booklet Form"), { tier: "warm", label: "Booklet request" });
  assert.deepEqual(formTier("Request Gap Year Guide | Pacific Discovery: Gap Year Guide Request"), { tier: "warm", label: "Guide request" });
  assert.deepEqual(formTier("Gap Year & Study Abroad Programs | Pacific Discovery: Footer newsletter sign-up"), { tier: "low", label: "Newsletter sign-up" });
  assert.deepEqual(formTier("Meetings Link: megan-mckelvey"), { tier: "low", label: "Meeting booked" });
  assert.deepEqual(formTier("Gap Year Quiz — Pacific Discovery: Gap year quiz (apply.pacificdiscovery.org/quiz)"), { skip: true });
  assert.deepEqual(formTier("Apply — Pacific Discovery: Application step 1 (apply.pacificdiscovery.org)"), { skip: true });
  assert.deepEqual(formTier("Some new popup"), { tier: "warm", label: "Form" });
  // Quiet list is configurable; a contact form is never quiet.
  process.env.LEAD_ALERTS_QUIET_FORMS = "popup,contact us";
  assert.equal(formTier("Some new popup").tier, "low");
  assert.equal(formTier("Contact Us form").tier, "hot");
  assert.equal(formTier("Footer newsletter sign-up").tier, "warm");
  delete process.env.LEAD_ALERTS_QUIET_FORMS;
});

test("autoCloseReason: a missed call or reply doesn't close itself; messages close only from the inbox", () => {
  const at = "2026-12-08T01:00:00.000Z";
  const t = Date.parse(at);
  // The logged inbound call / reply moves "last contacted" to (about) the alert itself: stays open.
  assert.equal(autoCloseReason({ type: "call", occurred_at: at }, { notes_last_contacted: new Date(t + 30_000).toISOString() }), null);
  assert.equal(autoCloseReason({ type: "reply", occurred_at: at }, { notes_last_contacted: new Date(t + 5 * 60_000).toISOString() })?.why, "Contact logged in HubSpot");
  assert.equal(autoCloseReason({ type: "message", occurred_at: at }, { notes_last_contacted: new Date(t + 60 * 60_000).toISOString(), hs_lead_status: "Admissions", hs_lead_status_changed_at: new Date(t + 60_000).toISOString() }), null);
});

test("Aircall texts logged in HubSpot: in or out, the line, and what they said", () => {
  assert.deepEqual(parseAircallText('<p><span>SMS Received</span> from <b>Christopher Murphy</b> on <b>EDA Group - Australia (Mobile)</b></p><p><b>Message:</b> Are we having that chat today?</p><p><b>Status:</b> Received</p><p><a>(See the full conversation)</a></p>'),
    { inbound: true, kind: "SMS", line: "EDA Group - Australia (Mobile)", message: "Are we having that chat today?" });
  assert.deepEqual(parseAircallText("SMS Sent by Jake Weinheimer on EDA Group - Australia (Mobile) to Christopher Murphy\n\nMessage: Yes, call you soon\n\nStatus: delivered\n\n(See the full conversation)"),
    { inbound: false, kind: "SMS", line: "EDA Group - Australia (Mobile)", message: "Yes, call you soon" });
  assert.equal(parseAircallText("SMS Received from +1 555 on Pacific Discovery Admissions | US Toll Free (Call &amp; SMS) Message: Hi there<br>second line Status: Received").message, "Hi there second line");
  assert.equal(parseAircallText("<p>WhatsApp message Received from Ana on PD WhatsApp</p><p>Message: hola</p>").kind, "WhatsApp");
  assert.equal(parseAircallText("Called them back"), null);
  assert.equal(autoCloseReason({ type: "text", occurred_at: "2026-12-08T01:00:00Z" }, { notes_last_contacted: "2026-12-08T03:00:00Z" }), null, "texts close when we text back");
});

test("quizCandidates: a parent on the quiz gets their own card, track P, call first", () => {
  const r = { id: "u1", email: "Sam@x.org", first_name: "Sam", last_name: "Lee", phone: "+1 555 0100", archetype: "seeker", hubspot_contact_id: "11",
    parent_name: { first: "Ann", last: "Lee" }, parent_email: " ANN@x.org ", parent_phone: { cc: "1", number: "555 0101" }, parent_contact_id: "22" };
  const [s, p, extra] = quizCandidates(r, 1000);
  assert.equal(extra, undefined);
  assert.deepEqual([s.id, s.type, s.contact_id, s.detail], ["quiz:u1", "quiz", "11", "Result: seeker · Parent: Ann Lee (own card)"]);
  assert.deepEqual([p.id, p.type, p.email, p.name, p.phone, p.contact_id, p.at, p.ref_id], ["quizp:u1", "quiz_parent", "ann@x.org", "Ann Lee", "+1 555 0101", "22", 1000, "u1"]);
  assert.match(p.detail, /^Parent of Sam Lee · Result: seeker · Call first$/);
  assert.notEqual(personKey(s), personKey(p), "two people, two cards");
  assert.equal(collapseByPerson([{ ...s, occurred_at: "2026-01-01" }, { ...p, occurred_at: "2026-01-01" }]).length, 2);
  // The parent's track starts with a call; the student's stays on track A (text first).
  assert.equal(TRACK_FOR.quiz_parent, "P");
  assert.equal(firstStep("quiz_parent").action, "Call");
  assert.equal(firstStep("quiz").action, "Text");
  assert.equal(suggestNext("quiz_parent", T("2026-03-02T09:00:00Z"), T("2026-03-02T12:00:00Z")).action, "Text", "after the first call: day 1 text");
  assert.equal(suggestNext("quiz_parent", T("2026-03-02T09:00:00Z"), T("2026-03-04T12:00:00Z")).action, "Call", "day 3 call");
  assert.ok(TRACKS.P.steps.every((st) => st.action === "Close" || ["Call", "Text", "Email"].includes(st.action)));
});

test("quizCandidates: no parent email, a bad one, or the student's own → only the student", () => {
  const base = { id: "u2", email: "jo@x.org", first_name: "Jo", archetype: "" };
  for (const extra of [{}, { parent_name: { first: "X" } }, { parent_email: "nope" }, { parent_email: "JO@x.org" }]) {
    const out = quizCandidates({ ...base, ...extra }, 5);
    assert.equal(out.length, 1); assert.equal(out[0].detail, "");
  }
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.error(`  ✗ ${name}\n    ${e.stack || e.message}`); }
}
console.log(failed ? `\n${failed} failed` : `\nall ${tests.length} passed`);
process.exit(failed ? 1 : 0);
