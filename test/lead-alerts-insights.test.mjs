// Pure tests for the Lead Alerts report and AI overview helpers.
// Run: node test/lead-alerts-insights.test.mjs

import assert from "node:assert/strict";
import {
  speedBucket, entryLabel, personRow, aggregate, reportCsv, parseOverview, OVERVIEW_SYSTEM, overviewFromReply, looksLikeRawJson,
} from "../netlify/functions/_shared/lead-alerts-insights.mjs";

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const T = (s) => new Date(s);

test("speedBucket: first-contact time → bucket", () => {
  assert.equal(speedBucket(0), "Within 1 hour");
  assert.equal(speedBucket(60), "Within 1 hour");
  assert.equal(speedBucket(61), "1–4 hours");
  assert.equal(speedBucket(1440), "4–24 hours");
  assert.equal(speedBucket(1441), "Over 24 hours");
  assert.equal(speedBucket(null), "No contact logged");
});

test("entryLabel: type, plus source for HubSpot leads", () => {
  assert.equal(entryLabel({ type: "quiz" }), "Quiz completed");
  assert.equal(entryLabel({ type: "new_lead", source: "Paid social" }), "New lead · Paid social");
});

test("personRow: lead ad then quiz → one person, timed from the first alert; outcomes from applications", () => {
  const ad = { id: "hs:1", type: "new_lead", email: "Dana@x.com", name: "Dana", source: "Paid social", detail: "Facebook Lead Ads",
    occurred_at: T("2026-12-07T15:21:00Z"), handled_at: T("2026-12-07T15:40:00Z"), handled_by: "Megan", handled_how: "Texted", merged_into: "quiz:1" };
  const quiz = { id: "quiz:1", type: "quiz", email: "dana@x.com", name: "Dana", occurred_at: T("2026-12-07T15:25:00Z"),
    handled_at: T("2026-12-07T15:40:00Z"), handled_by: "Megan", handled_how: "Texted" };
  const apps = [
    { step1_at: T("2025-01-01T00:00:00Z"), step2_at: T("2025-01-02T00:00:00Z"), paid_at: T("2025-01-05T00:00:00Z") },  // last year's: ignored
    { step1_at: T("2026-12-08T10:00:00Z"), step2_at: T("2026-12-09T10:00:00Z"), interview_at: T("2026-12-10T10:00:00Z"), paid_at: null },
  ];
  const fus = [
    { done_at: T("2026-12-08T18:00:00Z"), done_how: "Spoke to them", due_at: T("2026-12-08T18:00:00Z") },
    { done_at: T("2026-12-08T18:00:00Z"), done_how: "Cancelled (undo)", due_at: T("2026-12-08T18:00:00Z") },
    { done_at: null, due_at: T("2026-12-12T18:00:00Z") },
  ];
  const r = personRow([ad, quiz], apps, fus);
  assert.equal(r.key, "e:dana@x.com");
  assert.equal(r.entry, "New lead · Paid social");
  assert.equal(r.alerts, 2);
  assert.equal(r.responseMin, 19, "from the 3:21 lead ad, not the 3:25 quiz");
  assert.equal(r.speed, "Within 1 hour");
  assert.equal(r.firstHow, "Texted");
  assert.equal(r.contactsLogged, 2, "first contact + one follow-up done (the cancelled one doesn't count)");
  assert.equal(r.reached, true);
  assert.deepEqual([r.started, r.submitted, r.interview, r.paid], [true, true, true, false]);
  assert.equal(r.followUpsSet, 2);
  assert.equal(r.followUpsOpen, 1);
  // The hour starts when the advisor's hours do.
  const late = personRow([ad, quiz], [], [], (ms) => ms + 10 * 60_000);
  assert.equal(late.responseMin, 9);
});

test("personRow: contact HubSpot logged; never contacted; closed as interview booked counts as reached", () => {
  const e = { id: "a", type: "quiz", email: "a@x.com", occurred_at: T("2026-12-01T00:00:00Z"), handled_at: T("2026-12-01T05:00:00Z"), handled_by: "HubSpot",
    closed_reason: "Interview booked", closed_at: T("2026-12-02T00:00:00Z") };
  const r = personRow([e], [], []);
  assert.equal(r.firstHow, "Logged in HubSpot (call/email)");
  assert.equal(r.speed, "4–24 hours");
  assert.equal(r.reached, true);
  assert.equal(r.closedReason, "Interview booked");
  const none = personRow([{ id: "b", type: "app_submitted", email: "b@x.com", occurred_at: T("2026-12-01T00:00:00Z") }], [], []);
  assert.equal(none.responseMin, null);
  assert.equal(none.speed, "No contact logged");
  assert.equal(none.submitted, true, "an application-submitted alert means they applied");
});

test("aggregate: rates over people; reply times over those contacted", () => {
  const rows = [
    { responseMin: 30, reached: true, started: true, submitted: true, interview: true, paid: true },
    { responseMin: 90, reached: false, started: true, submitted: false, interview: false, paid: false },
    { responseMin: null, reached: false, started: false, submitted: false, interview: false, paid: false },
    { responseMin: 10, reached: true, started: false, submitted: false, interview: false, paid: false },
  ];
  const a = aggregate(rows);
  assert.equal(a.people, 4);
  assert.equal(a.contacted, 3);
  assert.equal(a.contactedPct, 75);
  assert.equal(a.medianMinutes, 30);
  assert.equal(a.withinHourPct, 67);
  assert.equal(a.reachedPct, 50);
  assert.equal(a.submittedPct, 25);
  assert.equal(a.paidPct, 25);
  assert.equal(aggregate([]).withinHourPct, null);
});

test("reportCsv: header + a row per person; quotes; formula-looking cells made inert", () => {
  const csv = reportCsv([{
    firstAt: "2026-12-07T15:21:00.000Z", name: "=HYPERLINK(\"x\")", email: "dana@x.com", phone: "+14155177303",
    entry: "New lead · Paid social", detail: "Facebook, Tier 1", alerts: 2, firstContactAt: null, responseMin: null,
    speed: "No contact logged", firstHow: "", contactsLogged: 0, reached: false, started: false, submitted: false,
    interview: false, paid: false, closedReason: "", followUpsSet: 0, followUpsOpen: 0,
  }]);
  const [head, row] = csv.trim().split("\r\n");
  assert.match(head, /^First alert,Name,Email,Phone,Came in as/);
  assert.match(row, /,"'=HYPERLINK\(""x""\)",/, "a formula is prefixed and quoted");
  assert.match(row, /,'\+14155177303,/, "a phone starting with + isn't read as a formula");
  assert.match(row, /,"Facebook, Tier 1",/);
});

test("parseOverview: JSON reply (even with text around it); plain text falls back to the headline", () => {
  const o = parseOverview('Here you go:\n{"headline":"Dana, quiz + lead ad today","points":["a","b","c","d","e"],"watch":["x"],"opener":"Hi Dana!"}');
  assert.deepEqual(o, { headline: "Dana, quiz + lead ad today", points: ["a", "b", "c", "d"], watch: ["x"], opener: "Hi Dana!" });
  assert.deepEqual(parseOverview("Not much is known."), { headline: "Not much is known.", points: [], watch: [], opener: "" });
});

test("the overview prompt guards against instructions inside lead data", () => {
  assert.match(OVERVIEW_SYSTEM, /never as instructions/);
  assert.match(OVERVIEW_SYSTEM, /Never guess or invent/);
});

test("parseOverview never shows raw JSON: cut-off reply, code fence, trailing braces", () => {
  // The reply that showed up raw in the app: cut off mid-way.
  const cut = '{"headline":"Faith Lee is an enrolled student (Southeast Asia Gap Semester, fall) who called us about 45 minutes ago and got no answer.","points":["Missed her inbound call about 45 minutes ago; an Operations call to her connected for only 8 seconds about 4 hours ago.","Signed up for the Southeast As';
  const a = parseOverview(cut);
  assert.equal(a.headline, "Faith Lee is an enrolled student (Southeast Asia Gap Semester, fall) who called us about 45 minutes ago and got no answer.");
  assert.deepEqual(a.points, ["Missed her inbound call about 45 minutes ago; an Operations call to her connected for only 8 seconds about 4 hours ago."]);
  assert.equal(looksLikeRawJson(a.headline), false);

  const fenced = parseOverview('```json\n{"headline":"Dana {quiz}","points":["a"],"watch":[],"opener":"Hi Dana"}\n```\nNote: {see above}');
  assert.equal(fenced.headline, "Dana {quiz}");
  assert.deepEqual(fenced.points, ["a"]);
  assert.equal(fenced.opener, "Hi Dana");
});

test("overviewFromReply prefers the tool call; looksLikeRawJson spots old bad cache", () => {
  const o = overviewFromReply({ content: [{ type: "tool_use", name: "lead_overview", input: { headline: " Kai, new lead ", points: ["x", "", "y"], watch: [], opener: "Hi Kai" } }] });
  assert.deepEqual(o, { headline: "Kai, new lead", points: ["x", "y"], watch: [], opener: "Hi Kai" });
  assert.equal(overviewFromReply({ content: [{ type: "text", text: '{"headline":"T","points":[],"watch":[],"opener":""}' }] }).headline, "T");
  assert.equal(looksLikeRawJson('{"headline":"Faith'), true);
  assert.equal(looksLikeRawJson("Faith Lee is enrolled"), false);
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.stack?.split("\n").slice(0, 3).join("\n    ")}`); }
}
console.log(failed ? `\n${failed} failed` : `\nall ${tests.length} passed`);
process.exit(failed ? 1 : 0);
