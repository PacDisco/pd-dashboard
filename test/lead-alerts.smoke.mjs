// npm run test:lead-alerts-ui
// Drives the real Lead Alerts phone app (/lead-alerts/) in headless Chromium
// at phone size against an in-memory /api/lead-alerts. Netlify Identity and
// the browser push service are stubbed. Skips cleanly without Playwright.
//
//   PW_CHROMIUM=/path/to/chrome  use a specific Chromium build
//   SHOTS=dir                    save screenshots there
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

let chromium, devices;
try { ({ chromium, devices } = await import("playwright")); } catch { console.log("SKIP: playwright not installed"); process.exit(0); }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const SHOTS = process.env.SHOTS;

const min = (m) => new Date(Date.now() - m * 60_000).toISOString();
const db = {
  seenAt: min(30),
  events: [
    { id: "app2:a", type: "app_submitted", label: "Application submitted", occurredAt: min(4), detectedAt: min(3), name: "Jane Doe", email: "jane@example.com", phone: "+1 555 0100", detail: "Southeast Asia Semester · Fall 2027", source: "", hubspotUrl: "https://app.hubspot.com/contacts/1/record/0-1/9" },
    { id: "quiz:b", type: "quiz", label: "Quiz completed", occurredAt: min(22), detectedAt: min(21), name: "Sam Lee", email: "sam@example.com", phone: "", detail: "Result: The Explorer", source: "", hubspotUrl: null },
    { id: "hs:c", type: "new_lead", label: "New lead", occurredAt: min(75), detectedAt: min(74), name: "Kai Moana", email: "kai@example.com", phone: "+1 555 0300", detail: "Booklet download", source: "Paid social", hubspotUrl: "https://app.hubspot.com/x" },
    { id: "app1:d", type: "app_started", label: "Application started", occurredAt: min(200), detectedAt: min(199), name: "Ana Ruiz", email: "ana@example.com", phone: "", detail: "Fall 2027", source: "", hubspotUrl: null, handledAt: min(180), handledBy: "Megan", handledHow: "Marked contacted" },
  ],
  calls: [],
  followUps: [],
  notes: {},          // personKey → [{ id, body, at, by }]
  prefs: { tz: null, schedule: null, always: true, availableNow: true, nextChangeAt: null },
};
// One that came in overnight while she was off: its hour starts at 9am tomorrow-ish.
const later = new Date(Date.now() + 5 * 3600_000).toISOString();
// Contacted earlier through Aircall: HubSpot closed it, but no next follow-up was set.
db.events.push({ id: "hs:auto", type: "new_lead", label: "New lead", occurredAt: min(300), detectedAt: min(299), name: "Ari Auto", email: "ari@example.com", phone: "+1 555 0500", detail: "", source: "", hubspotUrl: null,
  handledAt: min(280), handledBy: "HubSpot", handledHow: "Contact logged in HubSpot", needs: true });
db.events.push({ id: "quiz:night", type: "quiz", label: "Quiz completed", occurredAt: min(10), detectedAt: min(31), name: "Nora Night", email: "nora@example.com", phone: "", detail: "", source: "", hubspotUrl: null,
  offHours: true, clockStartAt: later, dueAt: new Date(Date.parse(later) + 3600_000).toISOString() });
const suggest = (type) => type === "app_submitted"
  ? { track: "C", trackName: "Application done, fee not paid", day: 1, action: "Text parent", note: "Text or call the parent", label: "Day 1 · Text parent — Text or call the parent" }
  : { track: "A", trackName: "New lead", day: 1, action: "Call + text", note: "", label: "Day 1 · Call + text" };
function feed() {
  const seen = Date.parse(db.seenAt);
  const events = db.events.filter((e) => !e.muted).map((e) => {
    const open = db.followUps.filter((f) => f.eventId === e.id && !f.doneAt);
    return { handledAt: null, handledBy: "", handledHow: "", closedReason: "", ...e, notes: db.notes[e.email] || [], isNew: Date.parse(e.detectedAt) > seen,
      nextFollowUp: open[0] ? { id: open[0].id, dueAt: open[0].dueAt, action: open[0].action } : null,
      needsFollowUp: !!e.handledAt && !e.closedReason && !open.length && (!!e.needs || db.followUps.some((f) => f.eventId === e.id)),
      suggest: suggest(e.type) };
  });
  const open = events.filter((e) => !e.handledAt);
  const followUps = db.followUps.filter((f) => !f.doneAt).sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt))
    .map((f) => { const e = db.events.find((x) => x.id === f.eventId); return { ...f, name: e.name, email: e.email, phone: e.phone, type: e.type, label: e.label, detail: e.detail, hubspotUrl: e.hubspotUrl, occurredAt: e.occurredAt, suggest: suggest(e.type) }; });
  const muted = db.events.filter((e) => e.muted).map((e) => ({ eventId: e.id, name: e.name, until: new Date(Date.now() + 7 * 86400_000).toISOString(), by: "Megan" }));
  return { events, followUps, muted, seenAt: db.seenAt, newCount: events.filter((e) => e.isNew).length,
    playbook: { outcomes: ["Texted", "Called, no answer", "Left voicemail", "Spoke to them", "They replied", "Emailed"],
      actions: ["Call", "Text", "Call + text", "Call parent", "Text parent", "Email"],
      closeReasons: ["Interview booked", "Applied", "Paid", "Not interested", "Unresponsive (day 14)", "Out of market", "Wrong number"] },
    stats: { open: open.length, overdue: open.filter((e) => Date.now() - Date.parse(e.occurredAt) > 3600_000).length, medianMinutes: 20, withinHourPct: 100, handled: 1 },
    prefs: db.prefs, me: { email: "advisor@pacificdiscovery.org", isAdmin: true }, devices: db.calls.filter((c) => c.path.endsWith("/subscribe")).length ? 1 : 0,
    vapidPublicKey: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U",
    followUpMinutes: 60, remindAfterMinutes: 45, generatedAt: new Date().toISOString() };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname.startsWith("/api/")) {
    let body = "";
    for await (const c of req) body += c;
    const json = body ? JSON.parse(body) : undefined;
    db.calls.push({ path: url.pathname, method: req.method, body: json, auth: req.headers.authorization });
    const send = (status, j) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
    if (req.headers.authorization !== "Bearer test-jwt") return send(401, { error: "Not signed in" });
    if (url.pathname === "/api/lead-alerts" && req.method === "GET") return send(200, feed());
    if (url.pathname === "/api/lead-alerts/seen") { db.seenAt = new Date().toISOString(); return send(200, { ok: true }); }
    const addFu = (eventId, next, parent = null) => {
      const f = { id: String(db.followUps.length + 1), eventId, parent, dueAt: next.at, action: next.action, note: next.note || "", doneAt: null, hubspotTask: true, hubspotError: "" };
      db.followUps.push(f); return f;
    };
    if (url.pathname === "/api/lead-alerts/handled") {
      const e = db.events.find((x) => x.id === json.id);
      if (json.undo) {
        Object.assign(e, { handledAt: null, handledBy: "", handledHow: "", closedReason: "" });
        db.followUps = db.followUps.filter((f) => f.eventId !== e.id);
        return send(200, { ok: true, event: e });
      }
      if (!json.outcome) return send(400, { error: "Choose what happened." });
      if (json.note) (db.notes[e.email] ||= []).unshift({ id: String(Math.random()), body: json.note, at: new Date().toISOString(), by: "Advisor" });
      if (!json.next && !json.close) return send(400, { error: "Set the next follow-up, or say why there isn't one." });
      Object.assign(e, { handledAt: e.handledAt || new Date().toISOString(), handledBy: e.handledBy || "Advisor", handledHow: json.outcome, closedReason: json.close || "" });
      const f = json.next ? addFu(e.id, json.next) : null;
      return send(200, { ok: true, event: e, followUp: f });
    }
    if (url.pathname === "/api/lead-alerts/not-lead") {
      const e = db.events.find((x) => x.id === json.id);
      if (json.undo) { Object.assign(e, { handledAt: null, handledBy: "", handledHow: "", closedReason: "", notLead: false }); return send(200, { ok: true, ids: [e.id] }); }
      if (!json.reason) return send(400, { error: "Choose why they're not a lead." });
      Object.assign(e, { handledAt: new Date().toISOString(), handledBy: "Advisor", handledHow: "Not a lead", closedReason: `Not a lead: ${json.reason}`, notLead: true });
      return send(200, { ok: true, ids: [e.id] });
    }
    if (url.pathname === "/api/lead-alerts/mute") {
      const e = db.events.find((x) => x.id === json.id);
      e.muted = !json.undo;
      return send(200, json.undo ? { ok: true } : { ok: true, until: new Date(Date.now() + 7 * 86400_000).toISOString() });
    }
    if (url.pathname === "/api/lead-alerts/followup") {
      const e = db.events.find((x) => x.id === json.eventId);
      e.needs = false;
      if (json.close) { e.closedReason = json.close; return send(200, { ok: true, followUp: null }); }
      return send(200, { ok: true, followUp: addFu(e.id, json.next) });
    }
    if (url.pathname === "/api/lead-alerts/note") {
      const e = db.events.find((x) => x.id === json.eventId);
      if (!json.body?.trim()) return send(400, { error: "Write a note first." });
      const n = { id: String(Math.random()), body: json.body, at: new Date().toISOString(), by: "Advisor", inHubSpot: true };
      (db.notes[e.email] ||= []).unshift(n);
      return send(200, { ok: true, note: n });
    }
    if (url.pathname === "/api/lead-alerts/coverage") {
      return send(200, { ok: true, days: 7, totals: { actions: 40, alerted: 38, pending: 0, missed: 2 },
        sources: [
          { source: "Form: Contact form", actions: 2, alerted: 1, pending: 0, missed: [{ at: new Date().toISOString(), who: "Don Long", what: "PD | Contact Us Form", reason: "No alert raised", hubspotUrl: "https://app.hubspot.com/x" }] },
          { source: "Inbox message", actions: 5, alerted: 4, pending: 0, missed: [{ at: new Date().toISOString(), who: "Unknown sender", what: "WhatsApp message", reason: "Sender has no Company Tag (set LEAD_ALERTS_INBOX_IDS to cover this inbox)", hubspotUrl: null }] },
          { source: "Quiz", actions: 33, alerted: 33, pending: 0, missed: [] }], errors: [] });
    }
    if (url.pathname === "/api/lead-alerts/overview") {
      db.overviewCalls = (db.overviewCalls || 0) + 1;
      if (json.id === "app2:a") return send(502, { error: "Couldn't write the overview: overloaded" });
      return send(200, { ok: true, cached: !json.refresh, createdAt: new Date().toISOString(), overview: {
        headline: `Overview for ${json.id}${json.refresh ? " (refreshed)" : ""}`, points: ["Did the quiz 20 minutes ago", "First found us through a Facebook ad"],
        watch: ["No phone number"], opener: "Hi! Saw you took our gap year quiz — spring or fall?" } });
    }
    if (url.pathname === "/api/lead-alerts/report") {
      if (json.format === "csv") return send(200, { ok: true, csv: "First alert,Name\r\n2026-12-01,Dana\r\n", count: 1 });
      const row = (label, people, extra = {}) => ({ label, people, contacted: people, contactedPct: 90, medianMinutes: 42, withinHourPct: 61, reachedPct: 40, startedPct: 30, submitted: 2, submittedPct: 18, interviewPct: 12, paid: 1, paidPct: 7, ...extra });
      db.reportFrom = json.from;
      return send(200, { ok: true, dataSince: "2026-10-28T00:00:00Z", range: { from: json.from, to: new Date().toISOString(), unit: "week" },
        totals: row("all", 142),
        bySpeed: [row("Within 1 hour", 80, { reachedPct: 52, submittedPct: 24 }), row("Over 24 hours", 20, { reachedPct: 15, submittedPct: 5 })],
        bySource: [row("Quiz completed", 60), row("New lead · Paid social", 50)],
        byFirstContact: [row("Texted", 70), row("Called, no answer", 30)],
        closeReasons: [{ label: "Interview booked", people: 9 }, { label: "Out of market", people: 21 }],
        followUps: { set: 120, done: 95, onTimePct: 81, overdueNow: 3, completedInHubSpot: 12 },
        trend: [row("2026-11-23", 30), row("2026-11-30", 41)], recent: [] });
    }
    if (url.pathname === "/api/lead-alerts/followup-done") {
      const f = db.followUps.find((x) => x.id === json.id);
      f.doneAt = new Date().toISOString(); f.doneHow = json.outcome;
      const e = db.events.find((x) => x.id === f.eventId);
      if (json.close) { e.closedReason = json.close; return send(200, { ok: true, followUp: null }); }
      return send(200, { ok: true, followUp: addFu(e.id, json.next, f.id) });
    }
    if (url.pathname === "/api/lead-alerts/subscribe") return send(200, { ok: true });
    if (url.pathname === "/api/lead-alerts/prefs") {
      db.prefs = json.schedule
        ? { tz: json.tz, schedule: json.schedule, always: false, availableNow: false, nextChangeAt: new Date(Date.now() + 3600_000).toISOString() }
        : { tz: json.tz, schedule: null, always: true, availableNow: true, nextChangeAt: null };
      return send(200, { ok: true, prefs: db.prefs });
    }
    if (url.pathname === "/api/tile-badges") return send(200, { ok: true });
    return send(404, { error: "unhandled" });
  }
  let file = path.join(ROOT, decodeURIComponent(url.pathname));
  if (file.endsWith("/")) file += "index.html";
  if (!file.startsWith(ROOT) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const ORIGIN = `http://localhost:${server.address().port}`;

// Netlify Identity widget stub: signed in unless window.__signedOut.
const IDENTITY_STUB = `
  window.netlifyIdentity = (() => {
    const h = {}; let user = window.__signedOut ? null : { email: "advisor@pacificdiscovery.org", user_metadata: { full_name: "Advisor" }, jwt: async () => "test-jwt" };
    return { on: (e, f) => { (h[e] = h[e] || []).push(f); }, init: () => setTimeout(() => (h.init || []).forEach((f) => f(user)), 0),
             currentUser: () => user, open: () => {}, close: () => {}, logout: () => { user = null; (h.logout || []).forEach((f) => f()); } };
  })();`;
// The headless browser has no push service; fake a subscription.
const PUSH_STUB = `
  if (window.PushManager) {
    let sub = null;
    PushManager.prototype.getSubscription = async () => sub;
    PushManager.prototype.subscribe = async () => (sub = { endpoint: "https://push.example/1", toJSON: () => ({ endpoint: "https://push.example/1", keys: { p256dh: "p", auth: "a" } }), unsubscribe: async () => { sub = null; return true; } });
  }`;

const browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
const errors = [];
async function phone({ ios = false, signedOut = false } = {}) {
  const base = ios ? devices["iPhone 14"] : devices["Pixel 7"];
  const ctx = await browser.newContext({ ...base, permissions: ["notifications", "clipboard-read", "clipboard-write"], defaultBrowserType: undefined, timezoneId: "America/Los_Angeles" });
  await ctx.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
  await ctx.route(/identity\.netlify\.com/, (r) => r.fulfill({ contentType: "text/javascript", body: IDENTITY_STUB }));
  // The keep-alive signs out this stubbed user (no real session); it has its own tests.
  await ctx.route(/session-keepalive\.js/, (r) => r.fulfill({ contentType: "text/javascript", body: "" }));
  await ctx.addInitScript(`window.__signedOut = ${signedOut}; window.__nav = []; window.__laNavigate = (u) => window.__nav.push(u); ${PUSH_STUB}`);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  return { ctx, page };
}

const tests = [];
const CSS_ESC = (s) => s.replace(/[^a-zA-Z0-9_-]/g, (c) => "\\" + c);
const test = (name, fn) => tests.push([name, fn]);

test("signed out → sign-in screen", async () => {
  const { ctx, page } = await phone({ signedOut: true });
  await page.goto(`${ORIGIN}/lead-alerts/`);
  await page.waitForSelector("#gate:not([hidden])");
  assert.equal(await page.isVisible("#app"), false);
  await ctx.close();
});

test("feed: red bubble counts what's new since last open; overdue is flagged; oldest open first", async () => {
  const { ctx, page } = await phone();
  await page.goto(`${ORIGIN}/lead-alerts/`);
  await page.waitForSelector(".card");
  assert.equal(await page.textContent("#bubble"), "2");
  assert.equal(await page.isVisible("#bubble"), true);
  const names = await page.$$eval(".card .name", (els) => els.map((e) => e.textContent));
  assert.deepEqual(names, ["Kai Moana", "Sam Lee", "Jane Doe", "Nora Night", "Ari Auto"], "soonest due first; the off-hours one, then leads still needing a next follow-up");
  assert.match(await page.textContent("#ev-quiz\\:night .clock"), /Came in off-hours · due/);
  assert.equal(await page.isVisible("#ev-quiz\\:night .chip.off"), true);
  assert.equal(await page.$$eval(".card.overdue", (els) => els.length), 2, "the overdue alert + the lead with no next follow-up");
  assert.match(await page.textContent("#ev-hs\\:auto"), /No next follow-up set/);
  assert.equal(await page.textContent("#ev-hs\\:auto [data-setfu]"), "Set follow-up");
  assert.match(await page.textContent("#ev-hs\\:c .clock"), /Overdue by/);
  assert.match(await page.textContent("#ev-app2\\:a .clock"), /min left · follow up by/);
  assert.equal(await page.$$eval(".newdot", (els) => els.length), 2);
  assert.equal(await page.getAttribute("#ev-app2\\:a [data-copy]", "aria-disabled"), null);
  assert.equal(await page.getAttribute("#ev-quiz\\:b [data-copy]", "aria-disabled"), "true", "no phone → nothing to copy");
  assert.equal(await page.getAttribute("#ev-app2\\:a a.act", "href"), "https://app.hubspot.com/contacts/1/record/0-1/9");
  assert.equal(await page.getAttribute("#ev-quiz\\:b a.act", "aria-disabled"), "true", "not in HubSpot yet → no HubSpot button");
  // Opening the app marks everything seen, and clears the landing-page tile bubble too.
  await page.waitForTimeout(200);
  assert.ok(db.calls.some((c) => c.path === "/api/lead-alerts/seen"));
  assert.ok(db.calls.some((c) => c.path === "/api/tile-badges" && c.body.slug === "lead-alerts"));
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "lead-alerts-feed.png"), fullPage: true });
  await ctx.close();
});

test("reopening after seen: no bubble", async () => {
  const { ctx, page } = await phone();
  await page.goto(`${ORIGIN}/lead-alerts/`);
  await page.waitForSelector(".card");
  assert.equal(await page.isVisible("#bubble"), false);
  await ctx.close();
});

test("Copy number and Open Aircall (Android launches the Aircall app by package)", async () => {
  const { ctx, page } = await phone();
  await page.goto(`${ORIGIN}/lead-alerts/`);
  await page.waitForSelector(".card");
  const labels = await page.$$eval("#ev-app2\\:a .act span", (els) => els.map((e) => e.textContent));
  assert.deepEqual(labels, ["Copy number", "Open Aircall", "HubSpot", "Contacted"]);
  await page.click("#ev-app2\\:a [data-copy]");
  await page.waitForFunction(() => /Number copied/.test(document.querySelector("#toast").textContent));
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "+1 555 0100");
  await page.evaluate(() => navigator.clipboard.writeText(""));
  await page.click("#ev-app2\\:a [data-aircall]");
  await page.waitForFunction(() => window.__nav.length > 0);
  assert.match(await page.evaluate(() => window.__nav.pop()), /^intent:#Intent;.*package=com\.aircall;end$/);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "+1 555 0100", "Open Aircall copies the number first");
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "lead-alerts-buttons.png") });
  await ctx.close();
});

test("Contacted asks what happened and the next follow-up (playbook pre-filled); Undo brings it back", async () => {
  const { ctx, page } = await phone();
  await page.goto(`${ORIGIN}/lead-alerts/`);
  await page.waitForSelector(".card");
  await page.click("#ev-app2\\:a [data-done]");
  await page.waitForSelector("#fuBg:not([hidden])");
  assert.equal(await page.textContent("#fuTitle"), "What happened?");
  assert.match(await page.textContent("#fuPlaybook"), /Application done, fee not paid\): Day 1 · Text parent/);
  assert.equal(await page.textContent("#fuActions .pick.on"), "Text parent", "playbook action pre-selected");
  assert.match(await page.textContent("#fuWhens .pick.on"), /^Playbook/);
  assert.match(await page.inputValue("#fuAt"), /^\d{4}-\d{2}-\d{2}T10:00$/, "day-based follow-ups land at 10am");
  // Can't save without saying what happened.
  await page.click("#fuSave");
  assert.equal(await page.textContent("#fuErr"), "Choose what happened.");
  await page.click('[data-outcome="Called, no answer"]');
  await page.fill("#fuNote", "Mum is Amy");
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "lead-alerts-followup-sheet.png"), fullPage: true });
  await page.click("#fuSave");
  await page.waitForSelector("#fuBg", { state: "hidden" });
  const call = db.calls.filter((c) => c.path === "/api/lead-alerts/handled").pop();
  assert.equal(call.body.id, "app2:a");
  assert.equal(call.body.outcome, "Called, no answer");
  assert.equal(call.body.next.action, "Text parent");
  assert.equal(call.body.next.note, "Mum is Amy");
  assert.ok(Date.parse(call.body.next.at) > Date.now());
  await page.waitForFunction(() => /Saved · next: Text parent/.test(document.querySelector("#toast").textContent));
  await page.waitForFunction(() => !document.querySelector("#ev-app2\\:a"));
  assert.equal(await page.textContent("#nFu"), "", "not due yet");
  await page.click('.tab[data-tab="done"]');
  await page.waitForSelector("#ev-app2\\:a .next");
  assert.match(await page.textContent("#ev-app2\\:a .next"), /Next: Text parent ·/);
  await page.click("#ev-app2\\:a [data-undo]");
  await page.waitForFunction(() => !document.querySelector("#ev-app2\\:a"));
  assert.equal(db.events.find((e) => e.id === "app2:a").handledAt, null);
  assert.equal(db.followUps.length, 0, "undo drops the follow-up");
  await ctx.close();
});

test("Follow-ups tab: due ones first; Done logs it and closing ends the chain", async () => {
  db.followUps.push({ id: "50", eventId: "hs:c", parent: null, dueAt: min(30), action: "Call", note: "Ask about spring", doneAt: null, hubspotTask: true, hubspotError: "" });
  db.followUps.push({ id: "51", eventId: "quiz:b", parent: null, dueAt: new Date(Date.now() + 3 * 86400000).toISOString(), action: "Text", note: "", doneAt: null, hubspotTask: false, hubspotError: "No HubSpot contact for this lead yet" });
  const { ctx, page } = await phone();
  await page.goto(`${ORIGIN}/lead-alerts/#fu-50`);
  await page.waitForSelector("#ev-fu-50");
  assert.equal(await page.$eval('.tab[data-tab="followups"]', (t) => t.classList.contains("on")), true, "a follow-up notification opens the Follow-ups tab");
  assert.equal(await page.textContent("#nFu"), "1");
  const heads = await page.$$eval(".group-h", (els) => els.map((e) => e.textContent));
  assert.deepEqual(heads, ["Due now · 1", "Coming up · 1"]);
  assert.match(await page.textContent("#ev-fu-50"), /Ask about spring/);
  assert.match(await page.textContent("#ev-fu-51"), /Not in HubSpot tasks: No HubSpot contact/);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "lead-alerts-followups.png"), fullPage: true });
  await page.click("#ev-fu-50 [data-fudone]");
  await page.waitForSelector("#fuBg:not([hidden])");
  await page.click('[data-outcome="Spoke to them"]');
  await page.click("#fuNoNext");
  await page.click("#fuSave");
  assert.equal(await page.textContent("#fuErr"), "Choose why there's no next follow-up.");
  await page.click('[data-reason="Interview booked"]');
  await page.click("#fuSave");
  await page.waitForSelector("#fuBg", { state: "hidden" });
  const call = db.calls.filter((c) => c.path === "/api/lead-alerts/followup-done").pop();
  assert.deepEqual(call.body, { close: "Interview booked", outcome: "Spoke to them", id: "50" });
  await page.waitForFunction(() => !document.querySelector("#ev-fu-50"));
  db.followUps = [];
  await ctx.close();
});

test("a lead HubSpot closed from a logged call: Set follow-up (no 'what happened' step)", async () => {
  const { ctx, page } = await phone();
  await page.goto(`${ORIGIN}/lead-alerts/`);
  await page.waitForSelector("#ev-hs\\:auto [data-setfu]");
  await page.click("#ev-hs\\:auto [data-setfu]");
  await page.waitForSelector("#fuBg:not([hidden])");
  assert.equal(await page.textContent("#fuTitle"), "Set the next follow-up");
  assert.equal(await page.isVisible("#fuOutcomeSec"), false);
  await page.click('[data-when="3"]');
  await page.click('[data-action="Call"]');
  await page.click("#fuSave");
  await page.waitForSelector("#fuBg", { state: "hidden" });
  const call = db.calls.filter((c) => c.path === "/api/lead-alerts/followup").pop();
  assert.equal(call.body.eventId, "hs:auto");
  assert.equal(call.body.next.action, "Call");
  assert.equal(call.body.outcome, undefined);
  await page.waitForFunction(() => !document.querySelector("#ev-hs\\:auto"));
  await ctx.close();
});

test("Turn on notifications registers this phone with the server", async () => {
  const { ctx, page } = await phone();
  await page.goto(`${ORIGIN}/lead-alerts/`);
  await page.waitForSelector("#enableBtn");
  await page.click("#enableBtn");
  await page.waitForFunction(() => !document.querySelector("#enableBtn"));
  const call = db.calls.find((c) => c.path === "/api/lead-alerts/subscribe");
  assert.equal(call.body.subscription.endpoint, "https://push.example/1");
  assert.equal(await page.isVisible("#testBtn"), true);
  await ctx.close();
});

test("available hours: defaults to 24/7; set weekdays 9–5; held state is shown", async () => {
  const { ctx, page } = await phone();
  await page.goto(`${ORIGIN}/lead-alerts/`);
  await page.waitForSelector("#duty:not([hidden])");
  assert.match(await page.textContent("#duty"), /On 24\/7/);
  await page.click("#duty");
  await page.waitForSelector("#hoursBg:not([hidden])");
  assert.equal(await page.isChecked("#hAlways"), true);
  assert.equal(await page.isVisible("#hDays"), false);
  await page.click("#hAlways");
  await page.click('[data-preset="weekdays"]');
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "lead-alerts-hours.png") });
  await page.click("#hSave");
  await page.waitForSelector("#hoursBg", { state: "hidden" });
  const call = db.calls.filter((c) => c.path === "/api/lead-alerts/prefs").pop();
  assert.equal(call.body.tz, "America/Los_Angeles");
  assert.equal(call.body.schedule.days.length, 7);
  assert.deepEqual(call.body.schedule.days[0], []);
  assert.deepEqual(call.body.schedule.days[1], [{ s: "09:00", e: "17:00" }]);
  await page.waitForFunction(() => /alerts are being held/.test(document.querySelector("#duty").textContent));
  assert.equal(await page.$eval("#duty", (el) => el.classList.contains("off")), true);
  // Back to 24/7.
  await page.click("#duty");
  await page.click("#hAlways");
  await page.click("#hSave");
  await page.waitForFunction(() => /On 24\/7/.test(document.querySelector("#duty").textContent));
  assert.equal(db.calls.filter((c) => c.path === "/api/lead-alerts/prefs").pop().body.schedule, null);
  await ctx.close();
});

test("iPhone: Open Aircall goes to aircall://", async () => {
  const { ctx, page } = await phone({ ios: true });
  await page.goto(`${ORIGIN}/lead-alerts/`);
  await page.waitForSelector(".card");
  assert.equal(await page.isVisible("#openAcBtn"), true);
  await page.click("#ev-app2\\:a [data-aircall]");
  await page.waitForFunction(() => window.__nav.length > 0);
  assert.equal(await page.evaluate(() => window.__nav.pop()), "aircall://");
  await ctx.close();
});

test("iPhone in Safari (not installed) is told to add it to the Home Screen", async () => {
  const { ctx, page } = await phone({ ios: true });
  await page.goto(`${ORIGIN}/lead-alerts/`);
  await page.waitForSelector(".card");
  assert.match(await page.textContent("#setup"), /Add this to your Home Screen first/);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "lead-alerts-ios-install.png") });
  await ctx.close();
});

test("duplicates: a lead ad + quiz from one person show as one card; a push for the folded alert opens it", async () => {
  const dana = { email: "dacloo2@comcast.net", phone: "+14155177303", name: "Dana Dacus-Hare", hubspotUrl: "https://app.hubspot.com/x", source: "" };
  db.events.push(
    { id: "hs:dana", type: "new_lead", label: "New lead", occurredAt: min(9), detectedAt: min(9), ...dana, detail: "Facebook Lead Ads: Tier 1 DMA's", source: "Paid social", mergedInto: "quiz:dana" },
    { id: "quiz:dana", type: "quiz", label: "Quiz completed", occurredAt: min(5), detectedAt: min(5), ...dana, detail: "Result: adventurer",
      also: [{ id: "hs:dana", type: "new_lead", label: "New lead", detail: "Facebook Lead Ads: Tier 1 DMA's", source: "Paid social", occurredAt: min(9) }] });
  try {
    const { ctx, page } = await phone();
    await page.goto(`${ORIGIN}/lead-alerts/#hs%3Adana`);
    await page.waitForSelector("#ev-quiz\\:dana");
    assert.equal(await page.$$eval(".card .name", (els) => els.filter((e) => e.textContent === "Dana Dacus-Hare").length), 1, "one card for Dana");
    assert.equal(await page.$("#ev-hs\\:dana"), null);
    assert.match(await page.textContent("#ev-quiz\\:dana .also"), /Also: New lead · Facebook Lead Ads: Tier 1 DMA's/);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "lead-alerts-duplicate.png") });
    await page.click('.tab[data-tab="all"]');
    await page.waitForSelector("#ev-hs\\:dana");
    await ctx.close();
  } finally {
    db.events = db.events.filter((e) => !e.id.endsWith(":dana"));
  }
});

test("AI overview: shows by itself on new leads; a button on done ones; Copy opener; errors say so", async () => {
  db.overviewCalls = 0;
  const { ctx, page } = await phone();
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(`${ORIGIN}/lead-alerts/`);
  await page.waitForSelector("#ev-quiz\\:b .ai .h");
  assert.equal(await page.textContent("#ev-quiz\\:b .ai .h"), "Overview for quiz:b");
  assert.match(await page.textContent("#ev-quiz\\:b .ai .watch"), /No phone number/);
  assert.match(await page.textContent("#ev-quiz\\:b .ai .tag"), /AI overview · check before relying on it/);
  await page.waitForSelector("#ev-app2\\:a .ai");
  await page.waitForFunction(() => /overloaded/.test(document.querySelector("#ev-app2\\:a .ai").textContent));
  assert.ok(await page.$("#ev-app2\\:a [data-aiload]"), "Try again");
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "lead-alerts-ai-overview.png") });
  await page.click("#ev-quiz\\:b [data-copytext]");
  await page.waitForFunction(() => /Opener copied/.test(document.querySelector("#toast").textContent));
  await page.click("#ev-quiz\\:b [data-airefresh]");
  await page.waitForFunction(() => /refreshed/.test(document.querySelector("#ev-quiz\\:b .ai .h")?.textContent || ""));
  // Not loaded for contacted leads until asked.
  await page.click('.tab[data-tab="done"]');
  await page.waitForSelector("#ev-app1\\:d [data-aiload]");
  const before = db.overviewCalls;
  await page.click("#ev-app1\\:d [data-aiload]");
  await page.waitForSelector("#ev-app1\\:d .ai .h");
  assert.equal(db.overviewCalls, before + 1);
  await ctx.close();
});

test("Report: all time by default, range chips, tables, CSV download", async () => {
  const { ctx, page } = await phone();
  await page.goto(`${ORIGIN}/lead-alerts/`);
  await page.waitForSelector(".card");
  await page.click("#reportBtn");
  await page.waitForSelector("#report .rp-tiles");
  assert.equal(await page.isVisible("#list"), false);
  assert.equal(await page.textContent('#report .pick.on'), "All time");
  assert.equal(db.reportFrom, null, "all time = no start date");
  const tiles = await page.$eval("#report .rp-tiles", (el) => [...el.querySelectorAll(".stat")].map((e) => e.innerText.trim().replace(/\s+/g, " ")));
  assert.deepEqual(tiles.slice(0, 4), ["142 PEOPLE", "90% CONTACTED", "42m MEDIAN REPLY", "61% IN 1 HR"]);
  assert.match(await page.textContent("#report"), /Does speed matter\?/);
  assert.match(await page.textContent("#report"), /New lead · Paid social/);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "lead-alerts-report.png"), fullPage: true });
  await page.click('#report [data-range="30"]');
  await page.waitForFunction(() => document.querySelector('#report .pick.on')?.textContent === "30 days");
  assert.ok(Math.abs(Date.parse(db.reportFrom) - (Date.now() - 30 * 86400000)) < 120000);
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#rpCsv")]);
  assert.match(dl.suggestedFilename(), /^lead-alerts-30-\d{4}-\d{2}-\d{2}\.csv$/);
  await page.click("#rpBack");
  await page.waitForSelector("#list .card");
  await ctx.close();
});

test("notes: Add note on a card; the whole history shows on every card for that person; a note goes with Contacted", async () => {
  db.notes = {};
  const quiet = { id: "hs:news", type: "form", label: "Form submitted", tier: "low", occurredAt: min(400), detectedAt: min(400), name: "Nell News", email: "nell@example.com", phone: "", detail: "Newsletter sign-up · Footer newsletter sign-up", source: "", hubspotUrl: null };
  db.events.push(quiet);
  try {
    const { ctx, page } = await phone();
    await page.goto(`${ORIGIN}/lead-alerts/`);
    await page.waitForSelector("#ev-quiz\\:b [data-addnote]");
    // Low priority: labelled, never overdue, no AI overview until asked.
    assert.match(await page.textContent("#ev-hs\\:news"), /Low priority · no push/);
    assert.equal(await page.$eval("#ev-hs\\:news", (el) => el.classList.contains("overdue")), false);
    assert.ok(await page.$("#ev-hs\\:news [data-aiload]"));
    // Add a note.
    await page.click("#ev-quiz\\:b [data-addnote]");
    await page.waitForSelector("#fuBg:not([hidden])");
    assert.equal(await page.textContent("#fuTitle"), "Add a note");
    assert.equal(await page.isVisible("#fuOutcomeSec"), false);
    assert.equal(await page.isVisible("#fuNextSec"), false);
    await page.click("#fuSave");
    assert.equal(await page.textContent("#fuErr"), "Write a note first.");
    await page.fill("#fuNote", "Mum prefers WhatsApp");
    await page.click("#fuSave");
    await page.waitForSelector("#ev-quiz\\:b .notes .n");
    const call = db.calls.filter((c) => c.path === "/api/lead-alerts/note").pop();
    assert.deepEqual(call.body, { eventId: "quiz:b", body: "Mum prefers WhatsApp" });
    assert.match(await page.textContent("#ev-quiz\\:b .notes"), /Mum prefers WhatsApp/);
    // A second note → "All 2 notes"; the form shows the history.
    await page.click("#ev-quiz\\:b [data-addnote]");
    await page.waitForSelector("#fuNotes:not([hidden])");
    assert.match(await page.textContent("#fuNotes"), /Mum prefers WhatsApp/);
    await page.fill("#fuNote", "Dad decides");
    await page.click("#fuSave");
    await page.waitForSelector("#ev-quiz\\:b [data-notestoggle]");
    assert.equal(await page.textContent("#ev-quiz\\:b [data-notestoggle]"), "All 2 notes");
    await page.click("#ev-quiz\\:b [data-notestoggle]");
    await page.waitForFunction(() => document.querySelectorAll("#ev-quiz\\:b .notes .n").length === 2);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "lead-alerts-notes.png") });
    // A note written while logging a contact goes with it.
    await page.click("#ev-quiz\\:b [data-done]");
    await page.waitForSelector("#fuBg:not([hidden])");
    await page.click('[data-outcome="Spoke to them"]');
    await page.fill("#fuNote", "Wants spring, worried about cost");
    await page.click("#fuSave");
    await page.waitForSelector("#fuBg", { state: "hidden" });
    const c2 = db.calls.filter((c) => c.path === "/api/lead-alerts/handled").pop();
    assert.equal(c2.body.note, "Wants spring, worried about cost");
    assert.equal(c2.body.next.note, "Wants spring, worried about cost", "and onto the HubSpot task");
    await ctx.close();
  } finally {
    db.events = db.events.filter((e) => e.id !== "hs:news");
    const b = db.events.find((e) => e.id === "quiz:b"); Object.assign(b, { handledAt: null, handledBy: "", handledHow: "" });
    db.followUps = []; db.notes = {};
  }
});

test("Report: coverage of the last 7 days lists what got no alert, and why", async () => {
  const { ctx, page } = await phone();
  await page.goto(`${ORIGIN}/lead-alerts/`);
  await page.waitForSelector(".card");
  await page.click("#reportBtn");
  await page.waitForFunction(() => /2 actions got no alert/.test(document.querySelector("#report").textContent));
  const txt = await page.textContent("#report");
  assert.match(txt, /Coverage · last 7 days/);
  assert.match(txt, /Don Long · Form: Contact form: PD \| Contact Us Form/);
  assert.match(txt, /Sender has no Company Tag/);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "lead-alerts-coverage.png"), fullPage: true });
  await ctx.close();
});

test("Not a lead: pick who they are, the card leaves To do, and Restore brings it back", async () => {
  const { ctx, page } = await phone();
  await page.goto(`${ORIGIN}/lead-alerts/`);
  await page.waitForSelector(".card");
  const id = await page.$eval("[data-notlead]", (b) => b.dataset.notlead);
  await page.click(`[data-notlead="${id}"]`);
  await page.waitForSelector("#nlBg:not([hidden])");
  assert.match(await page.textContent("#nlLead"), /no more alerts come in for them/);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "lead-alerts-notlead.png") });
  await page.click('[data-nlreason="Instructor"]');
  await page.waitForSelector("#nlBg[hidden]", { state: "attached" });
  await page.waitForFunction((i) => !document.getElementById("ev-" + i), id);
  const call = db.calls.filter((c) => c.path === "/api/lead-alerts/not-lead").pop();
  assert.deepEqual(call.body, { id, reason: "Instructor" });
  await page.click('.tab[data-tab="done"]');
  await page.waitForSelector(`#ev-${CSS_ESC(id)} .chip.notlead`);
  const txt = await page.textContent(`#ev-${CSS_ESC(id)}`);
  assert.match(txt, /Not a lead: Instructor/);
  assert.ok(!(await page.$(`#ev-${CSS_ESC(id)} [data-ai]`)), "no AI overview for a not-lead");
  await page.click(`#ev-${CSS_ESC(id)} .act[data-restore]`);
  await page.click('.tab[data-tab="open"]');
  await page.waitForSelector(`#ev-${CSS_ESC(id)} [data-done]`);
  assert.equal(db.calls.filter((c) => c.path === "/api/lead-alerts/not-lead").pop().body.undo, true);
  await ctx.close();
});

test("Mute for 1 week: only on people who've paid; leaves To do, listed as muted, Unmute brings it back", async () => {
  const e = db.events.find((x) => x.id === "hs:c");
  Object.assign(e, { paid: true, handledAt: null, closedReason: "", notLead: false });
  const { ctx, page } = await phone();
  await page.goto(`${ORIGIN}/lead-alerts/`);
  await page.waitForSelector("#ev-hs\\:c .chip.paid");
  assert.equal(await page.$$eval("[data-mute]", (b) => b.length), 1);
  if (SHOTS) await (await page.$("#ev-hs\\:c")).screenshot({ path: path.join(SHOTS, "lead-alerts-paid.png") });
  await page.click('[data-mute="hs:c"]');
  await page.waitForSelector('[data-unmute="hs:c"]');
  assert.ok(!(await page.$("#ev-hs\\:c")));
  assert.match(await page.textContent(".muted-row"), /Kai Moana.*Back .*muted by Megan/);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "lead-alerts-muted.png"), fullPage: true });
  await page.click('[data-unmute="hs:c"]');
  await page.waitForSelector("#ev-hs\\:c");
  assert.deepEqual(db.calls.filter((c) => c.path === "/api/lead-alerts/mute").map((c) => c.body), [{ id: "hs:c" }, { id: "hs:c", undo: true }]);
  e.paid = false;
  await ctx.close();
});

test("manifest + service worker are valid", async () => {
  const m = JSON.parse(fs.readFileSync(path.join(ROOT, "lead-alerts/manifest.webmanifest"), "utf8"));
  assert.equal(m.display, "standalone");
  for (const i of m.icons) assert.ok(fs.existsSync(path.join(ROOT, i.src)), i.src);
  const { ctx, page } = await phone();
  await page.goto(`${ORIGIN}/lead-alerts/`);
  const scope = await page.evaluate(async () => (await navigator.serviceWorker.ready).scope);
  assert.equal(new URL(scope).pathname, "/lead-alerts/");
  await ctx.close();
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.error(`  ✗ ${name}\n    ${e.stack || e.message}`); }
}
if (errors.length) { failed++; console.error("page errors:\n  " + errors.join("\n  ")); }
await browser.close();
server.close();
console.log(failed ? `\n${failed} failed` : `\nall ${tests.length} passed`);
process.exit(failed ? 1 : 0);
