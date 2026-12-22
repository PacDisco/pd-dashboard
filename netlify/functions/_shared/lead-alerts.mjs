// netlify/functions/_shared/lead-alerts.mjs
//
// Lead Alerts — the phone app that pings admissions the moment a Pacific
// Discovery lead does something worth a same-hour follow-up. See LEAD-ALERTS.md.
//
// WHAT RAISES AN ALERT
//   app_started    a row appears in Neon `applications` (pd-apply, step 1 done)
//   app_submitted  `applications.step2_at` is set (full application submitted)
//   quiz           a row appears in Neon `quiz_responses`
//   new_lead       a Pacific Discovery contact's hs_lead_status becomes NEW in
//                  HubSpot (booklet download, popup, Zapier, manual, …)
//
//   A new_lead alert is dropped when the same email already has an
//   application/quiz alert within ±3 hours — pd-apply resets the lead status
//   to NEW itself, so without this every application would ping twice.
//
// "FOLLOWED UP"
//   An alert is closed when the advisor taps "Contacted", or automatically when
//   HubSpot shows a logged call/email/meeting after the alert
//   (notes_last_contacted) or the lead status moves off NEW.
//
// PAID, AND MUTING
//   Anyone who has paid the application fee or more for an upcoming trip is
//   marked Paid (paid_at on their alerts) and can be muted for a week: hidden
//   and not pinged until muted_until, then back in To do.
//
// AVAILABLE HOURS
//   Each person sets when they want alerts (default 24/7). Outside those hours
//   nothing is pushed to their phones; the moment their hours start, one
//   "while you were off" notification lists every alert that came in and is
//   still open. Their 60-minute clock for those starts when their hours do.
//
// STORAGE (Neon, NETLIFY_DATABASE_URL — tables auto-created, see
// MIGRATION-lead-alerts.sql)
//   lead_alert_events   one row per alert (id is deterministic → idempotent)
//   lead_alert_subs     Web Push subscriptions, one per phone/browser
//   lead_alert_seen     per person: when they last opened the app
//   lead_alert_prefs    per person: time zone + available hours, on/off state
//   lead_alert_reminders  which "still waiting" reminders went to whom
//   lead_alert_state    key/value (the go-live baseline)

import { neon } from "@neondatabase/serverless";
import webpush from "web-push";
import fs from "node:fs/promises";
import path from "node:path";
import { getStore } from "@netlify/blobs";
import { canAccess, normalizeGrants } from "../../edge-functions/lib/dashboard-access.js";
import { isAvailable, nextAvailableAt, nextChangeAt, normalizeSchedule, validTz } from "./lead-alerts-hours.mjs";

export const SLUG = "lead-alerts";
// rank: which alert leads a person's card (lower = more important).
export const TYPES = {
  app_submitted: { label: "Application submitted", short: "Application", rank: 0, digest: ["application", "applications"] },
  reply:         { label: "Replied to our email",  short: "Reply",       rank: 1, digest: ["reply", "replies"] },
  message:       { label: "New message",           short: "Message",     rank: 1, digest: ["message", "messages"] },
  text:          { label: "Texted us",             short: "Text",        rank: 1, digest: ["text", "texts"] },
  call:          { label: "Missed call",           short: "Missed call", rank: 1, digest: ["missed call", "missed calls"] },
  app_started:   { label: "Application started",   short: "Started app", rank: 2, digest: ["started application", "started applications"] },
  quiz:          { label: "Quiz completed",        short: "Quiz",        rank: 3, digest: ["quiz", "quizzes"] },
  quiz_parent:   { label: "Parent (from quiz)",    short: "Parent",      rank: 3, digest: ["parent", "parents"] },
  form:          { label: "Form submitted",        short: "Form",        rank: 4, digest: ["form", "forms"] },
  new_lead:      { label: "New lead",              short: "New lead",    rank: 5, digest: ["new lead", "new leads"] },
};

// ── what each HubSpot form means ────────────────────────────────────────────
// tier: hot = push now, someone is waiting on us · warm = push now, playbook
// lead · low = listed in the app, no push (FYI). skip = already alerted from
// our own database (quiz, application).
const QUIET_FORMS = () => (process.env.LEAD_ALERTS_QUIET_FORMS || "newsletter,meetings link")
  .split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
export function formTier(eventName) {
  const n = clean(eventName).toLowerCase();
  if (!n) return { tier: "warm", label: "Form" };
  if (/apply\.pacificdiscovery\.org|gap year quiz|application step/.test(n)) return { skip: true };
  let r;
  if (/contact us|get in touch/.test(n)) r = { tier: "hot", label: "Contact form" };
  else if (/meetings link/.test(n)) r = { tier: "warm", label: "Meeting booked" };
  else if (/newsletter/.test(n)) r = { tier: "warm", label: "Newsletter sign-up" };
  else if (/lead ads?\b/.test(n)) r = { tier: "warm", label: "Lead ad" };
  else if (/booklet/.test(n)) r = { tier: "warm", label: "Booklet request" };
  else if (/guide/.test(n)) r = { tier: "warm", label: "Guide request" };
  else if (/refer/.test(n)) r = { tier: "warm", label: "Referral" };
  else r = { tier: "warm", label: "Form" };
  if (r.tier !== "hot" && QUIET_FORMS().some((q) => n.includes(q))) r.tier = "low";
  return r;
}

// ── follow-ups (the admissions playbook) ────────────────────────────────────
// Every contact ends by setting the next follow-up, or by saying why there
// isn't one. Tapping "Contacted" asks what happened and when to follow up next;
// the follow-up is stored here, mirrored as a HubSpot task, and pushed to the
// advisor when it comes due (inside their hours).

export const OUTCOMES = ["Texted", "Called, no answer", "Left voicemail", "Spoke to them", "They replied", "Emailed"];
export const NEXT_ACTIONS = ["Call", "Text", "Call + text", "Call parent", "Text parent", "Email"];
// "Not a lead": instructors, staff, suppliers… Marking someone hides every
// alert of theirs for good and keeps them out of the stats. HubSpot contacts
// with an Instructor Type, or a lead status in LEAD_ALERTS_NOT_LEAD_STATUSES
// (default "Potential Employee"), are skipped by themselves.
export const NOT_LEAD_REASONS = ["Instructor", "Staff", "Supplier or agent", "Other brand", "Spam or test", "Other"];
export const NOT_LEAD = "Not a lead";
export const isNotLeadReason = (r) => clean(r).startsWith(NOT_LEAD);
const NOT_LEAD_STATUSES = () => (process.env.LEAD_ALERTS_NOT_LEAD_STATUSES ?? "Potential Employee")
  .split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
/** Why HubSpot says this contact isn't a lead (instructor, potential employee), or null. */
export function hubspotNotLead(p) {
  if (!p) return null;
  if (clean(p.instructor_type)) return `Instructor (${clean(p.instructor_type)} in HubSpot)`;
  const st = clean(p.hs_lead_status);
  if (st && NOT_LEAD_STATUSES().includes(st.toLowerCase())) return `Lead status ${st} in HubSpot`;
  return null;
}

export const CLOSE_REASONS = ["Interview booked", "Applied", "Paid", "Not interested", "Unresponsive (day 14)", "Out of market", "Wrong number"];

// The tracks in the "Lead follow-up playbook" doc. `day` counts from when the
// alert came in. Track A: new lead, quiz. B: application started, not finished.
// C: application done, fee not paid. P: a parent named on the quiz — their own
// card and HubSpot contact, starting with a phone call.
export const TRACKS = {
  A: { name: "New lead", steps: [
    { day: 0, action: "Text" }, { day: 1, action: "Call + text" }, { day: 3, action: "Text" },
    { day: 7, action: "Call" }, { day: 10, action: "Text", note: "Closing text" }, { day: 14, action: "Close", note: "No reply: mark Unresponsive" },
  ] },
  B: { name: "Application started", steps: [
    { day: 0, action: "Text" }, { day: 1, action: "Call", note: "Offer to help finish it" }, { day: 3, action: "Text" },
    { day: 7, action: "Call" }, { day: 10, action: "Text", note: "Closing text" }, { day: 14, action: "Close", note: "No reply: mark Unresponsive" },
  ] },
  P: { name: "Parent (from quiz)", steps: [
    { day: 0, action: "Call", note: "Call first — introduce Pacific Discovery and their student's quiz result" },
    { day: 1, action: "Text", note: "Missed them? Text and offer a time to talk" }, { day: 3, action: "Call" },
    { day: 7, action: "Email", note: "Program info and costs" }, { day: 10, action: "Call", note: "Last try by phone" },
    { day: 14, action: "Close", note: "No reply: mark Unresponsive" },
  ] },
  C: { name: "Application done, fee not paid", steps: [
    { day: 0, action: "Call + text" }, { day: 1, action: "Text parent", note: "Text or call the parent" },
    { day: 3, action: "Call", note: "Ask what's in the way" }, { day: 7, action: "Call parent", note: "Call the student and the parent" },
    { day: 12, action: "Text", note: "Keep it open?" }, { day: 14, action: "Close", note: "Keep open with a date, or withdraw with a reason" },
  ] },
};
export const TRACK_FOR = { new_lead: "A", quiz: "A", form: "A", reply: "A", message: "A", text: "A", call: "A", app_started: "B", app_submitted: "C", quiz_parent: "P" };

/** The playbook's first step (day 0) for an alert type: what the card starts with. */
export function firstStep(type) {
  const step = TRACKS[TRACK_FOR[type] || "A"].steps[0];
  return { action: step.action, note: step.note || "" };
}

/**
 * The playbook's next step for an alert of `type` that came in at
 * `occurredMs`, done at `nowMs`: the first step on a later day than today
 * (day 0 = the day it came in). Returns { track, day, action, note, label }
 * or null once the track is over.
 */
export function suggestNext(type, occurredMs, nowMs = Date.now()) {
  const key = TRACK_FOR[type] || "A";
  const elapsed = Math.max(0, Math.floor((nowMs - occurredMs) / 86_400_000));
  const step = TRACKS[key].steps.find((s) => s.day > elapsed);
  if (!step) return null;
  const label = `Day ${step.day} · ${step.action === "Close" ? "Decide" : step.action}${step.note ? ` — ${step.note}` : ""}`;
  return { track: key, trackName: TRACKS[key].name, day: step.day, action: step.action, note: step.note || "", label };
}

/**
 * Check what the app sends when someone logs a contact. Exactly one of
 * `next` ({ at, action, note }) or `close` (a reason) is required.
 */
export function validateContact({ outcome, next, close } = {}, { now = Date.now(), needOutcome = true } = {}) {
  const bad = (m) => Object.assign(new Error(m), { status: 400 });
  const o = clean(outcome);
  if (needOutcome && !OUTCOMES.includes(o)) throw bad("Choose what happened.");
  const c = clean(close);
  if (c && next) throw bad("Set a next follow-up or close it, not both.");
  if (c) {
    if (!CLOSE_REASONS.includes(c)) throw bad("Unknown reason.");
    return { outcome: o, close: c, next: null };
  }
  if (!next) throw bad("Set the next follow-up, or say why there isn't one.");
  const at = Date.parse(next.at);
  if (!Number.isFinite(at)) throw bad("Pick a date and time for the next follow-up.");
  if (at < now - 10 * 60_000) throw bad("The next follow-up is in the past.");
  if (at > now + 120 * 86_400_000) throw bad("The next follow-up is more than 4 months away.");
  const action = clean(next.action);
  if (!NEXT_ACTIONS.includes(action)) throw bad("Choose what the next follow-up is.");
  return { outcome: o, close: null, next: { at: new Date(at).toISOString(), action, note: clean(next.note).slice(0, 1000) } };
}

export const FOLLOW_UP_MIN = 60;                                   // the promise
export const REMIND_AFTER_MIN = num(process.env.LEAD_ALERTS_REMIND_MIN, 45); // 0 = off
export const LOOKBACK_HOURS = 24;     // how far back each scan looks (covers outages)
export const SUPPRESS_HOURS = 3;      // new_lead vs app/quiz for the same email
export const FEED_DAYS = 7;
const AUTO_CLOSE_HOURS = 72;          // only check HubSpot activity for alerts this recent
const PORTAL_ID = process.env.HUBSPOT_PORTAL_ID || "3855728";

function num(v, d) { const n = Number(v); return Number.isFinite(n) && v !== "" && v != null ? n : d; }

// ── dependencies (swappable in tests) ───────────────────────────────────────

let _sql = null;
let _fetch = (...a) => fetch(...a);
let _push = null;           // (subscription, payloadString) => Promise
let _access = null;         // async (email, roles) => boolean

export function _setDepsForTests({ sql, fetchImpl, push, access } = {}) {
  if (sql !== undefined) _sql = sql;
  if (fetchImpl) _fetch = fetchImpl;
  if (push !== undefined) _push = push;
  if (access !== undefined) _access = access;
  _schemaReady = null;
  _paidStages = null;
}

export const MUTE_DAYS = 7;
// SQL: not muted right now; and when an alert (re)started — when it came in, or
// when its mute ended if it was still waiting then.
const UNMUTED = (a) => `(${a}.muted_until IS NULL OR ${a}.muted_until <= now())`;
const STARTED = (a) => `greatest(${a}.detected_at, CASE WHEN ${a}.handled_at IS NULL THEN ${a}.muted_until END)`;

export function db() {
  if (_sql) return _sql;
  const url = process.env.NETLIFY_DATABASE_URL;
  if (!url) throw new Error("NETLIFY_DATABASE_URL not configured");
  _sql = neon(url);
  return _sql;
}

const q = (text, params = []) => db().query(text, params).then((r) => (Array.isArray(r) ? r : r?.rows || []));
export { q as query };

// ── schema ──────────────────────────────────────────────────────────────────

export const SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS lead_alert_events (
     id            TEXT PRIMARY KEY,
     type          TEXT NOT NULL,
     occurred_at   TIMESTAMPTZ NOT NULL,
     detected_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
     email         TEXT,
     name          TEXT,
     phone         TEXT,
     contact_id    TEXT,
     detail        TEXT,
     source        TEXT,
     ref_id        TEXT,
     pushed_at     TIMESTAMPTZ,
     reminded_at   TIMESTAMPTZ,
     handled_at    TIMESTAMPTZ,
     handled_by    TEXT,
     handled_how   TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS lead_alert_events_detected_idx ON lead_alert_events (detected_at DESC)`,
  `CREATE INDEX IF NOT EXISTS lead_alert_events_email_idx ON lead_alert_events (lower(email), occurred_at)`,
  `CREATE TABLE IF NOT EXISTS lead_alert_subs (
     endpoint      TEXT PRIMARY KEY,
     email         TEXT NOT NULL,
     roles         JSONB NOT NULL DEFAULT '[]'::jsonb,
     subscription  JSONB NOT NULL,
     user_agent    TEXT,
     created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
     last_ok_at    TIMESTAMPTZ,
     fail_count    INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS lead_alert_seen (
     email    TEXT PRIMARY KEY,
     seen_at  TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS lead_alert_prefs (
     email          TEXT PRIMARY KEY,
     tz             TEXT,
     schedule       JSONB,
     online         BOOLEAN NOT NULL DEFAULT true,
     online_since   TIMESTAMPTZ,
     offline_since  TIMESTAMPTZ,
     updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS lead_alert_reminders (
     event_id  TEXT NOT NULL,
     email     TEXT NOT NULL,
     sent_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (event_id, email)
   )`,
  `CREATE TABLE IF NOT EXISTS lead_alert_state (
     key         TEXT PRIMARY KEY,
     value       JSONB,
     updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `ALTER TABLE lead_alert_events ADD COLUMN IF NOT EXISTS closed_reason TEXT`,
  `ALTER TABLE lead_alert_events ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ`,
  `ALTER TABLE lead_alert_events ADD COLUMN IF NOT EXISTS merged_into TEXT`,
  `ALTER TABLE lead_alert_events ADD COLUMN IF NOT EXISTS tier TEXT`,
  // paid_at: the person has paid (app fee or more), so they can be muted.
  // muted_until: hidden until then (copied from lead_alert_mutes).
  `ALTER TABLE lead_alert_events ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ`,
  `ALTER TABLE lead_alert_events ADD COLUMN IF NOT EXISTS muted_until TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS lead_alert_followups (
     id               BIGSERIAL PRIMARY KEY,
     event_id         TEXT NOT NULL,
     parent_id        BIGINT,
     due_at           TIMESTAMPTZ NOT NULL,
     action           TEXT NOT NULL,
     note             TEXT,
     created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
     created_by       TEXT,
     created_email    TEXT,
     notified_at      TIMESTAMPTZ,
     done_at          TIMESTAMPTZ,
     done_by          TEXT,
     done_how         TEXT,
     hubspot_task_id  TEXT,
     hubspot_error    TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS lead_alert_followups_open_idx ON lead_alert_followups (due_at) WHERE done_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS lead_alert_followups_event_idx ON lead_alert_followups (event_id)`,
  `CREATE TABLE IF NOT EXISTS lead_alert_notes (
     id               BIGSERIAL PRIMARY KEY,
     person_key       TEXT NOT NULL,
     event_id         TEXT,
     followup_id      BIGINT,
     body             TEXT NOT NULL,
     created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
     created_by       TEXT,
     created_email    TEXT,
     hubspot_note_id  TEXT,
     hubspot_error    TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS lead_alert_notes_person_idx ON lead_alert_notes (person_key, created_at DESC)`,
  // allowed = "this IS a lead" (restored): beats HubSpot's instructor flags.
  `CREATE TABLE IF NOT EXISTS lead_alert_not_leads (
     person_key     TEXT PRIMARY KEY,
     email          TEXT,
     contact_id     TEXT,
     reason         TEXT,
     allowed        BOOLEAN NOT NULL DEFAULT false,
     created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
     created_by     TEXT,
     created_email  TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS lead_alert_mutes (
     person_key   TEXT PRIMARY KEY,
     event_id     TEXT NOT NULL,
     email        TEXT,
     contact_id   TEXT,
     name         TEXT,
     muted_until  TIMESTAMPTZ NOT NULL,
     created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
     created_by   TEXT
   )`,
];

let _schemaReady = null;
export function ensureSchema() {
  if (!_schemaReady) {
    _schemaReady = (async () => { for (const s of SCHEMA_SQL) await q(s); })()
      .catch((e) => { _schemaReady = null; throw e; });
  }
  return _schemaReady;
}

// ── pure helpers ────────────────────────────────────────────────────────────

export const clean = (s) => (s == null ? "" : String(s).trim());
export const fullName = (f, l) => [clean(f), clean(l)].filter(Boolean).join(" ");
export const iso = (t) => (t instanceof Date ? t.toISOString() : t ? new Date(t).toISOString() : null);

export function hubspotUrl(contactId) {
  return contactId ? `https://app.hubspot.com/contacts/${PORTAL_ID}/record/0-1/${contactId}` : null;
}

/** "Fall 2027 · Semester" style detail for an application row. */
export function appDetail(r) {
  const when = [clean(r.term) || clean(r.season), clean(r.travel_year)].filter(Boolean).join(" ");
  return [clean(r.program), when].filter(Boolean).join(" · ");
}

/** The newest time hs_lead_status was set to NEW, from propertiesWithHistory. */
export function newLeadSetAt(history) {
  const list = Array.isArray(history) ? history : [];
  let best = null;
  for (const h of list) {
    if (String(h?.value || "").toUpperCase() !== "NEW" || !h.timestamp) continue;
    const t = Date.parse(h.timestamp);
    if (Number.isFinite(t) && (best == null || t > best)) best = t;
  }
  return best;
}

/**
 * Drop new_lead candidates whose email already has (or is about to get) an
 * application/quiz alert within SUPPRESS_HOURS. `others` are {email, at(ms)}.
 */
export function suppressDuplicateLeads(leads, others, hours = SUPPRESS_HOURS) {
  const win = hours * 3600_000;
  const byEmail = new Map();
  for (const o of others) {
    const k = clean(o.email).toLowerCase();
    if (!k) continue;
    if (!byEmail.has(k)) byEmail.set(k, []);
    byEmail.get(k).push(o.at);
  }
  return leads.filter((l) => {
    const ts = byEmail.get(clean(l.email).toLowerCase());
    return !ts || !ts.some((t) => Math.abs(t - l.at) <= win);
  });
}

/**
 * One person = one card. Alerts are the same person when they share an email
 * (else the HubSpot contact). Phones aren't trusted for this: the same lead
 * types them differently on different forms.
 */
export function personKey(e) {
  const email = clean(e.email).toLowerCase();
  if (email) return `e:${email}`;
  const cid = clean(e.contact_id ?? e.contactId);
  return cid ? `c:${cid}` : `id:${e.id}`;
}

/**
 * Group open alerts by person. The most important one leads (application
 * submitted > started > quiz > new lead; the newest on a tie); the rest are
 * folded into it. Returns [{ primary, others }], primaries in input order.
 */
export function collapseByPerson(events) {
  const groups = new Map();
  for (const e of events) {
    const k = personKey(e);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e);
  }
  const rank = (e) => (TYPES[e.type] || { rank: 9 }).rank;
  const when = (e) => Date.parse(e.occurred_at || e.occurredAt) || 0;
  const out = [];
  for (const list of groups.values()) {
    const primary = list.slice().sort((a, b) => rank(a) - rank(b) || when(b) - when(a))[0];
    out.push({ primary, others: list.filter((x) => x !== primary) });
  }
  const order = new Map(events.map((e, i) => [e, i]));
  return out.sort((a, b) => order.get(a.primary) - order.get(b.primary));
}

/**
 * Should this open alert be closed, given the contact's current HubSpot props?
 * Returns { why, at } (at = when the follow-up happened, ISO) or null.
 */
export function autoCloseReason(event, props, now = Date.now()) {
  if (!props) return null;
  // An inbox message is answered when we reply in the inbox (threadClosePass):
  // their own message moves "last contacted" too, so it proves nothing here.
  if (event.type === "message" || event.type === "text") return null;   // text: textClosePass
  const at = Date.parse(event.occurred_at);
  const contacted = Date.parse(props.notes_last_contacted || "");
  // A minute's grace: a logged missed call or an email reply moves "last
  // contacted" to the moment of the alert itself.
  if (Number.isFinite(contacted) && contacted > at + 60_000) {
    return { why: "Contact logged in HubSpot", at: new Date(Math.min(contacted, now)).toISOString() };
  }
  const status = clean(props.hs_lead_status);
  if (status && status.toUpperCase() !== "NEW") {
    // Only trust a status change that happened after the alert.
    const changed = Date.parse(props.hs_lead_status_changed_at || "");
    if (Number.isFinite(changed) && changed <= at) return null;
    const when = Number.isFinite(changed) ? Math.min(changed, now) : now;
    return { why: `Lead status → ${status.replace(/_/g, " ").toLowerCase()}`, at: new Date(when).toISOString() };
  }
  return null;
}

/** Notification text for one subscriber's batch of new alerts. */
export function buildPush(events, badge, { now = Date.now(), tz } = {}) {
  const url = "/lead-alerts/";
  // Count people, not alerts: Rita's email reply and her voicemail are one lead.
  const people = events.length > 1 ? collapseByPerson(events).map((g) => g.primary) : events;
  if (people.length === 1) {
    const e = people[0];
    const t = TYPES[e.type] || { label: "Lead" };
    const due = new Date(Date.parse(e.occurred_at) + FOLLOW_UP_MIN * 60_000);
    const bits = [e.detail, e.source].filter(Boolean).join(" · ");
    return {
      title: `${t.label}: ${e.name || e.email || "someone"}`,
      body: `${bits ? bits + " — " : ""}follow up by ${fmtTime(due, tz)}`,
      tag: e.email ? `p:${clean(e.email).toLowerCase()}` : e.id, url: `${url}#${encodeURIComponent(e.id)}`, badge,
    };
  }
  const names = people.slice(0, 4).map((e) => e.name || e.email).filter(Boolean);
  const more = people.length - names.length;
  return {
    title: `${people.length} new leads to follow up`,
    body: names.join(", ") + (more > 0 ? ` +${more} more` : ""),
    tag: `batch-${now}`, url, badge,
  };
}

export function buildReminder(events, badge, now = Date.now(), startMs = null) {
  const list = Array.isArray(events) ? events : [events];
  if (list.length > 1) {
    return {
      title: `${list.length} leads still waiting`,
      body: list.slice(0, 4).map((e) => e.name || e.email).filter(Boolean).join(", ") + (list.length > 4 ? ` +${list.length - 4} more` : ""),
      tag: `remind-${now}`, url: "/lead-alerts/", badge, renotify: true,
    };
  }
  const e = list[0];
  const occurred = Date.parse(e.occurred_at);
  const muteEnd = e.muted_until ? Date.parse(iso(e.muted_until)) : 0;
  const base = Math.max(occurred, startMs || 0, muteEnd);
  const mins = Math.round((now - base) / 60_000);
  const left = FOLLOW_UP_MIN - mins;
  const since = muteEnd && base === muteEnd && base > occurred ? `is back: the mute ended ${mins} min ago` : base > occurred ? `came in while you were off; your hours started ${mins} min ago` : `${mins} min ago`;
  return {
    title: `Still waiting: ${e.name || e.email || "a lead"}`,
    body: `${(TYPES[e.type] || {}).label || "Lead"} ${since} — ${left > 0 ? `${left} min left in the hour` : "past the hour"}`,
    tag: e.id, url: `/lead-alerts/#${encodeURIComponent(e.id)}`, badge, renotify: true,
  };
}

/** The "while you were off" notification sent when someone's hours start. */
export function buildDigest(events, badge, { now = Date.now() } = {}) {
  if (events.length === 1) {
    const e = events[0];
    const t = TYPES[e.type] || { label: "Lead" };
    return {
      title: `While you were off: ${e.name || e.email || "1 lead"}`,
      body: `${t.label}${e.detail ? " · " + e.detail : ""} — still waiting for a follow-up`,
      tag: `digest-${now}`, url: `/lead-alerts/#${encodeURIComponent(e.id)}`, badge,
    };
  }
  const counts = {};
  for (const e of events) counts[e.type] = (counts[e.type] || 0) + 1;
  const parts = Object.keys(TYPES).filter((k) => counts[k]).map((k) => `${counts[k]} ${TYPES[k].digest[counts[k] > 1 ? 1 : 0]}`);
  const names = events.slice(0, 3).map((e) => e.name || e.email).filter(Boolean);
  return {
    title: `While you were off: ${events.length} leads waiting`,
    body: `${parts.join(", ")} — ${names.join(", ")}${events.length > names.length ? "…" : ""}`,
    tag: `digest-${now}`, url: "/lead-alerts/", badge,
  };
}

// Times in notifications are written in the advisor's zone. Admissions follows
// US families, so default to US Pacific; override with LEAD_ALERTS_TZ.
export function fmtTime(d, tz = process.env.LEAD_ALERTS_TZ || "America/Los_Angeles") {
  try {
    return new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: tz }).format(d);
  } catch {
    return new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(d);
  }
}

// ── HubSpot ─────────────────────────────────────────────────────────────────

export function hsToken() {
  return process.env.HUBSPOT_TOKEN || process.env.HUBSPOT_PRIVATE_APP_TOKEN || "";
}

async function hs(pathname, body) {
  const token = hsToken();
  if (!token) throw new Error("HUBSPOT_TOKEN not set");
  const res = await _fetch(`https://api.hubapi.com${pathname}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(9000),
  });
  if (!res.ok) throw new Error(`HubSpot ${pathname}: HTTP ${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`);
  return res.json();
}

export async function hsReq(method, pathname, body) {
  const token = hsToken();
  if (!token) throw new Error("HUBSPOT_TOKEN not set");
  const res = await _fetch(`https://api.hubapi.com${pathname}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(7000),
  });
  if (res.status === 204) return null;
  if (!res.ok) throw new Error(`HubSpot ${method} ${pathname}: HTTP ${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`);
  return res.json().catch(() => null);
}

// HubSpot owner id for a dashboard user's email (cached per instance).
const _owners = new Map();
export async function hubspotOwnerId(email) {
  const key = clean(email).toLowerCase();
  if (!key) return null;
  if (_owners.has(key)) return _owners.get(key);
  let id = null;
  try {
    const r = await hsReq("GET", `/crm/v3/owners/?email=${encodeURIComponent(key)}&limit=1`);
    id = r?.results?.[0]?.id ? String(r.results[0].id) : null;
  } catch (e) { console.warn("[lead-alerts] owner lookup:", e.message); }
  _owners.set(key, id);
  return id;
}

const TASK_TYPE = { Call: "CALL", "Call + text": "CALL", "Call parent": "CALL", Email: "EMAIL" };

/** Create the HubSpot task for a follow-up, on the contact, owned by the advisor. Returns the task id. */
export async function createHubspotTask({ contactId, name, dueAt, action, note, outcome, label, ownerEmail }) {
  const ownerId = await hubspotOwnerId(ownerEmail);
  const body = [note, outcome ? `Last contact: ${outcome}.` : "", label ? `Playbook: ${label}.` : "", "Set in Lead Alerts."]
    .filter(Boolean).join("\n");
  const r = await hsReq("POST", "/crm/v3/objects/tasks", {
    properties: {
      hs_timestamp: dueAt,
      hs_task_subject: `${action}: ${name || "lead"}`,
      hs_task_body: body,
      hs_task_status: "NOT_STARTED",
      hs_task_type: TASK_TYPE[action] || "TODO",
      hs_task_priority: "HIGH",
      ...(ownerId ? { hubspot_owner_id: ownerId } : {}),
    },
    associations: [{ to: { id: String(contactId) }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 204 }] }],
  });
  return r?.id ? String(r.id) : null;
}

export async function completeHubspotTask(taskId) {
  return hsReq("PATCH", `/crm/v3/objects/tasks/${encodeURIComponent(taskId)}`, { properties: { hs_task_status: "COMPLETED" } });
}

export async function deleteHubspotTask(taskId) {
  return hsReq("DELETE", `/crm/v3/objects/tasks/${encodeURIComponent(taskId)}`);
}

/** taskId → hs_task_status, for tasks that still exist. */
export async function hubspotTaskStatuses(ids) {
  const list = [...new Set(ids.filter(Boolean))].slice(0, 100);
  if (!list.length) return new Map();
  const r = await hsReq("POST", "/crm/v3/objects/tasks/batch/read", { inputs: list.map((id) => ({ id })), properties: ["hs_task_status"] });
  return new Map((r?.results || []).map((t) => [String(t.id), clean(t.properties?.hs_task_status)]));
}

const LEAD_PROPS = ["email", "firstname", "lastname", "phone", "mobilephone", "recent_conversion_event_name", "hs_analytics_source"];

/** Pacific Discovery contacts whose lead status was set to NEW after `sinceMs`. */
export async function hubspotNewLeads(sinceMs) {
  const search = await hs("/crm/v3/objects/contacts/search", {
    filterGroups: [{ filters: [
      { propertyName: "company_tag", operator: "EQ", value: "Pacific Discovery" },
      { propertyName: "hs_lead_status", operator: "EQ", value: "NEW" },
      { propertyName: "lastmodifieddate", operator: "GTE", value: String(sinceMs) },
    ] }],
    properties: ["hs_object_id"],
    sorts: [{ propertyName: "lastmodifieddate", direction: "DESCENDING" }],
    limit: 100,
  });
  const ids = (search.results || []).map((r) => String(r.id));
  if (!ids.length) return [];
  const read = await hs("/crm/v3/objects/contacts/batch/read", {
    inputs: ids.map((id) => ({ id })),
    properties: LEAD_PROPS,
    propertiesWithHistory: ["hs_lead_status"],
  });
  const out = [];
  for (const r of read.results || []) {
    const at = newLeadSetAt(r.propertiesWithHistory?.hs_lead_status);
    if (at == null || at <= sinceMs) continue;
    const p = r.properties || {};
    out.push({
      id: `hs:${r.id}:${at}`,
      type: "new_lead",
      at,
      email: clean(p.email),
      name: fullName(p.firstname, p.lastname),
      phone: clean(p.mobilephone) || clean(p.phone),
      contact_id: String(r.id),
      detail: clean(p.recent_conversion_event_name),
      source: prettySource(p.hs_analytics_source),
      ref_id: String(r.id),
    });
  }
  return out;
}

// ── every action, not just "New lead" ────────────────────────────────────────
// Forms, email replies, inbox messages and missed calls are read straight
// from HubSpot, so nothing depends on a workflow remembering to set Lead
// Status. A contact's latest form and latest reply are properties on the
// contact; messages come from the inbox; missed calls from Aircall's logs.

const ACTION_PROPS = ["email", "firstname", "lastname", "phone", "mobilephone", "company_tag", "hs_analytics_source",
  "recent_conversion_event_name", "recent_conversion_date", "hs_sales_email_last_replied", "hs_email_last_reply_date",
  "instructor_type", "hs_lead_status"];

export async function searchContactIds(filterGroups, sortProp) {
  const ids = [];
  let after;
  for (let page = 0; page < 3; page++) {
    const r = await hs("/crm/v3/objects/contacts/search", {
      filterGroups, properties: ["hs_object_id"], sorts: [{ propertyName: sortProp, direction: "DESCENDING" }], limit: 100,
      ...(after ? { after } : {}),
    });
    ids.push(...(r.results || []).map((x) => String(x.id)));
    after = r.paging?.next?.after;
    if (!after) break;
  }
  return ids;
}

export async function readContacts(ids, props = ACTION_PROPS) {
  const out = new Map();
  const list = [...new Set(ids.filter(Boolean).map(String))];
  for (let i = 0; i < list.length; i += 100) {
    const r = await hs("/crm/v3/objects/contacts/batch/read", { inputs: list.slice(i, i + 100).map((id) => ({ id })), properties: props });
    for (const c of r.results || []) out.set(String(c.id), c.properties || {});
  }
  return out;
}

const person = (id, p) => ({
  email: clean(p.email), name: fullName(p.firstname, p.lastname), phone: clean(p.mobilephone) || clean(p.phone),
  contact_id: String(id), source: prettySource(p.hs_analytics_source),
});

/** Form submissions and email replies by Pacific Discovery contacts since `sinceMs`. */
export async function hubspotFormsAndReplies(sinceMs) {
  const tag = { propertyName: "company_tag", operator: "EQ", value: "Pacific Discovery" };
  const gte = (p) => ({ propertyName: p, operator: "GTE", value: String(sinceMs) });
  const [formIds, replyIds] = await Promise.all([
    searchContactIds([{ filters: [tag, gte("recent_conversion_date")] }], "recent_conversion_date"),
    searchContactIds([{ filters: [tag, gte("hs_sales_email_last_replied")] }, { filters: [tag, gte("hs_email_last_reply_date")] }], "lastmodifieddate"),
  ]);
  const props = await readContacts([...formIds, ...replyIds]);
  const out = [];
  for (const id of formIds) {
    const p = props.get(id); if (!p) continue;
    const at = Date.parse(p.recent_conversion_date || "");
    if (!Number.isFinite(at) || at <= sinceMs) continue;
    const f = formTier(p.recent_conversion_event_name);
    if (f.skip) continue;
    out.push({ id: `form:${id}:${at}`, type: "form", at, tier: f.tier, ...person(id, p),
      detail: `${f.label}${p.recent_conversion_event_name ? " · " + clean(p.recent_conversion_event_name).replace(/^.*?:\s*/, "") : ""}`.slice(0, 200), ref_id: id });
  }
  for (const id of replyIds) {
    const p = props.get(id); if (!p) continue;
    for (const [prop, what] of [["hs_sales_email_last_replied", "Replied to a sales email"], ["hs_email_last_reply_date", "Replied to a marketing email"]]) {
      const at = Date.parse(p[prop] || "");
      if (!Number.isFinite(at) || at <= sinceMs) continue;
      out.push({ id: `reply:${id}:${at}`, type: "reply", at, tier: "hot", ...person(id, p), detail: what, ref_id: id });
    }
  }
  return out;
}

let _channels = null;
export async function channelNames() {
  if (_channels) return _channels;
  const m = new Map();
  try {
    const r = await hsReq("GET", "/conversations/v3/conversations/channels?limit=100");
    for (const c of r?.results || []) m.set(String(c.id), clean(c.name));
  } catch { /* names are a nicety */ }
  return (_channels = m);
}
const inboxIds = () => (process.env.LEAD_ALERTS_INBOX_IDS || "").split(",").map((x) => x.trim()).filter(Boolean);

/**
 * Inbox threads (WhatsApp, Instagram, chat, Messenger, email) whose latest
 * message is from them and arrived since `sinceMs`: someone waiting on us.
 * Only Pacific Discovery contacts, or any thread in LEAD_ALERTS_INBOX_IDS.
 */
// Shared inboxes that aren't admissions: mail there is from instructors,
// enrolled families and suppliers, never a lead waiting on Megan.
// Default: Pacific Discovery Instructors, Pacific Discovery Operations Email.
export const skipInboxIds = () => (process.env.LEAD_ALERTS_SKIP_INBOX_IDS ?? "599175187,543610648")
  .split(",").map((x) => x.trim()).filter(Boolean);

export async function hubspotInboxMessages(sinceMs) {
  const r = await hsReq("GET", `/conversations/v3/conversations/threads?sort=latestMessageTimestamp&latestMessageTimestampAfter=${encodeURIComponent(new Date(sinceMs).toISOString())}&limit=100`);
  const threads = (r?.results || []).filter((t) => {
    if (t.spam || t.archived) return false;
    const got = Date.parse(t.latestMessageReceivedTimestamp || "");
    const sent = Date.parse(t.latestMessageSentTimestamp || "");
    return Number.isFinite(got) && got > sinceMs && !(Number.isFinite(sent) && sent >= got);
  });
  if (!threads.length) return [];
  const [props, names] = await Promise.all([readContacts(threads.map((t) => t.associatedContactId)), channelNames()]);
  const inboxes = inboxIds();
  const out = [];
  for (const t of threads) {
    const cid = t.associatedContactId ? String(t.associatedContactId) : null;
    const p = (cid && props.get(cid)) || {};
    if (skipInboxIds().includes(String(t.inboxId))) continue;   // instructors@, operations@: not admissions
    const ours = clean(p.company_tag) === "Pacific Discovery" || inboxes.includes(String(t.inboxId));
    if (!ours) continue;
    const at = Date.parse(t.latestMessageReceivedTimestamp);
    const channel = names.get(String(t.originalChannelId)) || "Inbox";
    out.push({ id: `msg:${t.id}:${at}`, type: "message", at, tier: "hot",
      ...(cid ? person(cid, p) : { email: "", name: "Unknown sender", phone: "", contact_id: null, source: "" }),
      detail: `${channel} message`, ref_id: String(t.id) });
  }
  return out;
}

// HubSpot's default call outcomes that mean nobody picked up.
const MISSED = {
  "73a0d17f-1163-4015-bdd5-ec830791da20": "Missed call", "9d9162e7-6cf3-4944-bf63-4dff82258764": "Missed call",
  "b2cf5968-551e-4856-9783-52b3da59a7d0": "Voicemail", "17b47fee-58de-441e-a44c-c6300d46f273": "Voicemail",
};
const callLines = () => (process.env.LEAD_ALERTS_CALL_LINES || "Pacific Discovery").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);

/** Inbound calls nobody answered (Aircall logs), on our lines or from our contacts, since `sinceMs`. */
export async function hubspotMissedCalls(sinceMs) {
  const r = await hs("/crm/v3/objects/calls/search", {
    filterGroups: [{ filters: [
      { propertyName: "hs_call_direction", operator: "EQ", value: "INBOUND" },
      { propertyName: "hs_timestamp", operator: "GTE", value: String(sinceMs) },
      { propertyName: "hs_call_disposition", operator: "IN", values: Object.keys(MISSED) },
    ] }],
    properties: ["hs_call_title", "hs_call_disposition", "hs_timestamp", "hs_call_from_number"],
    sorts: [{ propertyName: "hs_timestamp", direction: "DESCENDING" }], limit: 100,
  });
  const calls = r.results || [];
  if (!calls.length) return [];
  const assoc = await hs("/crm/v4/associations/calls/contacts/batch/read", { inputs: calls.map((c) => ({ id: String(c.id) })) });
  const contactOf = new Map((assoc.results || []).map((a) => [String(a.from?.id), a.to?.[0]?.toObjectId ? String(a.to[0].toObjectId) : null]));
  const props = await readContacts([...contactOf.values()]);
  const lines = callLines();
  const out = [];
  for (const c of calls) {
    const x = c.properties || {};
    const at = Date.parse(x.hs_timestamp || "");
    if (!Number.isFinite(at) || at <= sinceMs) continue;
    const cid = contactOf.get(String(c.id)) || null;
    const p = (cid && props.get(cid)) || {};
    const title = clean(x.hs_call_title);
    const onLine = lines.some((l) => title.toLowerCase().includes(l));
    if (!onLine && clean(p.company_tag) !== "Pacific Discovery") continue;
    const line = (title.match(/ on (.+?)(?: - |$)/) || [])[1] || "";
    const from = clean(x.hs_call_from_number) || (title.match(/\+\d[\d ()-]{6,}/) || [""])[0].trim();
    const who = cid ? person(cid, p) : { email: "", name: "Unknown caller", phone: from, contact_id: null, source: "" };
    if (!who.phone) who.phone = from;
    out.push({ id: `call:${c.id}`, type: "call", at, tier: "hot", ...who,
      detail: [MISSED[clean(x.hs_call_disposition)] || "Missed call", line].filter(Boolean).join(" · "), ref_id: String(c.id) });
  }
  return out;
}

// ── texts (Aircall SMS / WhatsApp logged to HubSpot) ────────────────────────
// Aircall logs every text as a HubSpot "communication" on the contact:
// "SMS Received from <name> on <line>" or "SMS Sent by <user> on <line> to …",
// then "Message: …" and "Status: …".

const TEXT_CHANNELS = ["SMS", "WHATS_APP"];

/** Parse an Aircall-logged text: { inbound, line, message } (null if it isn't one). */
export function parseAircallText(body) {
  const t = clean(String(body || "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li)>/gi, "\n").replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/[ \t]+/g, " "));
  const head = t.match(/\b(SMS|MMS|WhatsApp)(?: message)? (Received|Sent)\b/i);
  if (!head) return null;
  const inbound = /received/i.test(head[2]);
  const line = (t.match(/ on (.+?\))(?: to |\s*$|\s*\n)/) || t.match(/ on ([^\n]+?)(?: to |\n|$)/) || [])[1] || "";
  const message = clean((t.match(/Message:\s*([\s\S]*?)(?:\s+Status:|\(See the full conversation\)|$)/i) || [])[1] || "").replace(/\s+/g, " ");
  return { inbound, kind: head[1].toUpperCase() === "WHATSAPP" ? "WhatsApp" : head[1].toUpperCase(), line: clean(line), message };
}

/** Logged texts since `sinceMs`, with their contact: [{ id, at, inbound, line, message, contactId }]. */
export async function hubspotTextLog(sinceMs, { inboundOnly = true } = {}) {
  const r = await hs("/crm/v3/objects/communications/search", {
    filterGroups: [{ filters: [
      { propertyName: "hs_communication_channel_type", operator: "IN", values: TEXT_CHANNELS },
      { propertyName: "hs_timestamp", operator: "GTE", value: String(sinceMs) },
    ] }],
    properties: ["hs_communication_body", "hs_communication_channel_type", "hs_timestamp"],
    sorts: [{ propertyName: "hs_timestamp", direction: "DESCENDING" }], limit: 100,
  });
  const rows = [];
  for (const c of r.results || []) {
    const x = c.properties || {};
    const at = Date.parse(x.hs_timestamp || "");
    const parsed = parseAircallText(x.hs_communication_body);
    if (!Number.isFinite(at) || at <= sinceMs || !parsed) continue;
    if (inboundOnly && !parsed.inbound) continue;
    rows.push({ id: String(c.id), at, ...parsed });
  }
  if (!rows.length) return [];
  const assoc = await hs("/crm/v4/associations/communications/contacts/batch/read", { inputs: rows.map((x) => ({ id: x.id })) });
  const contactOf = new Map((assoc.results || []).map((a) => [String(a.from?.id), a.to?.[0]?.toObjectId ? String(a.to[0].toObjectId) : null]));
  for (const x of rows) x.contactId = contactOf.get(x.id) || null;
  return rows;
}

/** Texts a lead sent us, on our lines or from our contacts, since `sinceMs`. */
export async function hubspotTexts(sinceMs) {
  const rows = await hubspotTextLog(sinceMs);
  if (!rows.length) return [];
  const props = await readContacts(rows.map((x) => x.contactId));
  const lines = callLines();
  const out = [];
  for (const x of rows) {
    const p = (x.contactId && props.get(x.contactId)) || {};
    const onLine = lines.some((l) => x.line.toLowerCase().includes(l));
    if (!onLine && clean(p.company_tag) !== "Pacific Discovery") continue;
    const who = x.contactId ? person(x.contactId, p) : { email: "", name: "Unknown texter", phone: "", contact_id: null, source: "" };
    const msg = x.message.length > 140 ? x.message.slice(0, 137) + "…" : x.message;
    out.push({ id: `text:${x.id}`, type: "text", at: x.at, tier: "hot", ...who,
      detail: [msg ? `“${msg}”` : `${x.kind} message`, x.line].filter(Boolean).join(" · "), ref_id: x.id });
  }
  return out;
}

/** A text alert is answered when we text (or WhatsApp) them back after it. */
async function textClosePass(now, report) {
  const open = await q(`SELECT id, contact_id, occurred_at FROM lead_alert_events
                         WHERE type = 'text' AND handled_at IS NULL AND contact_id IS NOT NULL AND occurred_at > $1
                         ORDER BY occurred_at LIMIT 100`, [new Date(now - AUTO_CLOSE_HOURS * 3600_000).toISOString()]);
  if (!open.length) return;
  const from = Math.min(...open.map((o) => Date.parse(iso(o.occurred_at))));
  const sent = (await hubspotTextLog(from, { inboundOnly: false })).filter((x) => !x.inbound && x.contactId);
  for (const o of open) {
    const at = Date.parse(iso(o.occurred_at));
    const reply = sent.filter((x) => x.contactId === String(o.contact_id) && x.at > at).sort((a, b) => a.at - b.at)[0];
    if (!reply) continue;
    await q(`UPDATE lead_alert_events SET handled_at = $2, handled_by = 'HubSpot', handled_how = 'Texted back'
              WHERE id = $1 AND handled_at IS NULL`, [o.id, new Date(Math.min(reply.at, now)).toISOString()]);
    report.autoClosed++;
  }
}

/** Message alerts are answered when the inbox thread has a reply from us after them. */
async function threadClosePass(now, report) {
  const open = await q(`SELECT id, ref_id, occurred_at FROM lead_alert_events
                         WHERE type = 'message' AND handled_at IS NULL AND occurred_at > $1 ORDER BY occurred_at DESC LIMIT 30`,
    [new Date(now - AUTO_CLOSE_HOURS * 3600_000).toISOString()]);
  for (const o of open) {
    try {
      const t = await hsReq("GET", `/conversations/v3/conversations/threads/${encodeURIComponent(o.ref_id)}`);
      const sent = Date.parse(t?.latestMessageSentTimestamp || "");
      if (!Number.isFinite(sent) || sent <= Date.parse(iso(o.occurred_at))) continue;
      await q(`UPDATE lead_alert_events SET handled_at = $2, handled_by = 'HubSpot', handled_how = 'Replied in the HubSpot inbox'
                WHERE id = $1 AND handled_at IS NULL`, [o.id, new Date(Math.min(sent, now)).toISOString()]);
      report.autoClosed++;
    } catch (e) { report.errors.push(`thread ${o.ref_id}: ${e.message.slice(0, 80)}`); }
  }
}

function prettySource(s) {
  const v = clean(s);
  if (!v) return "";
  return v.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
}

/** email(lower) → { id, phone } for contacts we don't have an id for yet. */
export async function hubspotByEmail(emails) {
  const list = [...new Set(emails.map((e) => clean(e).toLowerCase()).filter(Boolean))].slice(0, 100);
  if (!list.length) return new Map();
  const res = await hs("/crm/v3/objects/contacts/search", {
    filterGroups: [{ filters: [{ propertyName: "email", operator: "IN", values: list }] }],
    properties: ["email", "phone", "mobilephone"],
    limit: 100,
  });
  const map = new Map();
  for (const r of res.results || []) {
    const p = r.properties || {};
    map.set(clean(p.email).toLowerCase(), { id: String(r.id), phone: clean(p.mobilephone) || clean(p.phone) });
  }
  return map;
}

/** id → { notes_last_contacted, hs_lead_status, hs_lead_status_changed_at } */
export async function hubspotActivity(ids) {
  const list = [...new Set(ids.filter(Boolean))].slice(0, 100);
  if (!list.length) return new Map();
  const res = await hs("/crm/v3/objects/contacts/batch/read", {
    inputs: list.map((id) => ({ id })),
    properties: ["notes_last_contacted", "hs_lead_status"],
    propertiesWithHistory: ["hs_lead_status"],
  });
  const map = new Map();
  for (const r of res.results || []) {
    const hist = r.propertiesWithHistory?.hs_lead_status || [];
    const latest = hist.map((h) => Date.parse(h.timestamp)).filter(Number.isFinite).sort((a, b) => b - a)[0];
    map.set(String(r.id), {
      ...(r.properties || {}),
      hs_lead_status_changed_at: latest ? new Date(latest).toISOString() : null,
    });
  }
  return map;
}

// ── Neon sources ────────────────────────────────────────────────────────────

const PHONE_SQL = `coalesce(nullif(answers->>'phone',''), nullif(answers->>'mobilephone',''), nullif(answers->>'homePhone',''))`;

export async function neonCandidates(sinceIso) {
  const [started, submitted, quizzes] = await Promise.all([
    q(`SELECT id, email, first_name, last_name, program, term, season, travel_year,
              hubspot_contact_id, ${PHONE_SQL} AS phone,
              coalesce(step1_at, created_at) AS t
         FROM applications
        WHERE coalesce(step1_at, created_at) > $1 AND status <> 'withdrawn'
        ORDER BY 1 LIMIT 200`, [sinceIso]),
    q(`SELECT id, email, first_name, last_name, program, term, season, travel_year,
              hubspot_contact_id, ${PHONE_SQL} AS phone, step2_at AS t
         FROM applications
        WHERE step2_at > $1 AND status <> 'withdrawn'
        ORDER BY 1 LIMIT 200`, [sinceIso]),
    q(`SELECT id, email, first_name, last_name, phone, archetype, hubspot_contact_id, created_at AS t,
              answers->'parentName' AS parent_name, answers->>'parentEmail' AS parent_email,
              answers->'parentPhone' AS parent_phone, sync->'parent'->>'contactId' AS parent_contact_id
         FROM quiz_responses
        WHERE created_at > $1
        ORDER BY 1 LIMIT 200`, [sinceIso]),
  ]);
  const ms = (t) => (t instanceof Date ? t.getTime() : Date.parse(t));
  return [
    ...started.map((r) => ({ id: `app1:${r.id}`, type: "app_started", at: ms(r.t), email: clean(r.email),
      name: fullName(r.first_name, r.last_name), phone: clean(r.phone), contact_id: clean(r.hubspot_contact_id) || null,
      detail: appDetail(r), source: "", ref_id: String(r.id) })),
    ...submitted.map((r) => ({ id: `app2:${r.id}`, type: "app_submitted", at: ms(r.t), email: clean(r.email),
      name: fullName(r.first_name, r.last_name), phone: clean(r.phone), contact_id: clean(r.hubspot_contact_id) || null,
      detail: appDetail(r), source: "", ref_id: String(r.id) })),
    ...quizzes.flatMap((r) => quizCandidates(r, ms(r.t))),
  ].filter((c) => Number.isFinite(c.at));
}

const phoneText = (p) => {
  if (!p) return "";
  if (typeof p === "string") return clean(p);
  const n = clean(p.number);
  return n ? [p.cc ? `+${String(p.cc).replace(/\D/g, "")}` : "", n].filter(Boolean).join(" ") : "";
};

/**
 * A quiz response → its alert, plus a separate "Parent (from quiz)" alert when
 * a parent email was given on the details page (not the student's own). The
 * parent is their own person: own card, own HubSpot contact (pd-apply creates
 * it and links it to the student), own follow-up chain on track P — call first.
 * Pure (tested).
 */
export function quizCandidates(r, at) {
  const student = fullName(r.first_name, r.last_name);
  const studentEmail = clean(r.email);
  const pEmail = clean(r.parent_email).toLowerCase();
  const hasParent = !!pEmail && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(pEmail) && pEmail !== studentEmail.toLowerCase();
  const pn = r.parent_name && typeof r.parent_name === "object" ? r.parent_name : {};
  const parent = fullName(pn.first, pn.last);
  const result = clean(r.archetype) ? `Result: ${clean(r.archetype)}` : "";
  const out = [{ id: `quiz:${r.id}`, type: "quiz", at, email: studentEmail,
    name: student, phone: clean(r.phone), contact_id: clean(r.hubspot_contact_id) || null,
    detail: [result, hasParent ? `Parent: ${parent || pEmail} (own card)` : ""].filter(Boolean).join(" · "), source: "", ref_id: String(r.id) }];
  if (hasParent) {
    out.push({ id: `quizp:${r.id}`, type: "quiz_parent", at, email: pEmail,
      name: parent, phone: phoneText(r.parent_phone), contact_id: clean(r.parent_contact_id) || null,
      detail: [`Parent of ${student || studentEmail}`, result, "Call first"].filter(Boolean).join(" · "), source: "", ref_id: String(r.id) });
  }
  return out;
}

// ── access ──────────────────────────────────────────────────────────────────

function dashboardsStore() {
  try {
    return getStore({ name: "dashboards", consistency: "strong" });
  } catch {
    const siteID = process.env.NETLIFY_SITE_ID || process.env.SITE_ID;
    const token = process.env.NETLIFY_BLOBS_TOKEN || process.env.NETLIFY_API_TOKEN;
    if (siteID && token) return getStore({ name: "dashboards", consistency: "strong", siteID, token });
    return null;
  }
}

async function loadManifest() {
  for (const root of [process.cwd(), "/var/task", "/opt/build/repo"]) {
    try {
      const data = JSON.parse(await fs.readFile(path.join(root, "dashboards.discovery.json"), "utf8"));
      if (Array.isArray(data?.dashboards)) return data.dashboards;
    } catch {}
  }
  return [];
}

/**
 * Returns (email, roles) => may this person use Lead Alerts? Same rule as the
 * edge gate (per-person grants, admin always, legacy role fallback). Loaded
 * once per call site so a batch of pushes reads the grants blob once.
 */
export async function accessChecker() {
  if (_access) return _access;
  const store = dashboardsStore();
  const [manifest, overrides, grantsRaw] = await Promise.all([
    loadManifest(),
    store ? store.get("permissions", { type: "json" }).catch(() => null) : null,
    store ? store.get("grants", { type: "json" }).catch(() => null) : null,
  ]);
  const grants = grantsRaw ? normalizeGrants(grantsRaw) : null;
  let dashboard = manifest.find((d) => String(d.slug).toLowerCase() === SLUG);
  const o = (overrides?.dashboards || []).find((d) => d.slug === SLUG);
  if (dashboard && o && Array.isArray(o.allowedRoles)) dashboard = { ...dashboard, allowedRoles: o.allowedRoles };
  return (email, roles) => {
    const r = Array.isArray(roles) ? roles : [];
    if (r.includes("admin")) return true;
    if (!dashboard) return false;
    return canAccess({ email, roles: r, slug: SLUG, dashboard, grants });
  };
}

// ── push ────────────────────────────────────────────────────────────────────

export function vapidPublicKey() {
  return clean(process.env.VAPID_PUBLIC_KEY);
}

let _vapidSet = false;
async function sendPush(subscription, payload) {
  if (_push) return _push(subscription, payload);
  if (!_vapidSet) {
    const pub = vapidPublicKey(), priv = clean(process.env.VAPID_PRIVATE_KEY);
    if (!pub || !priv) throw Object.assign(new Error("VAPID keys not configured"), { fatal: true });
    webpush.setVapidDetails(clean(process.env.VAPID_SUBJECT) || "mailto:admissions@pacificdiscovery.org", pub, priv);
    _vapidSet = true;
  }
  // Urgency high so phones in doze still get it promptly; TTL 1h because a
  // lead alert that arrives later than that has missed its point.
  return webpush.sendNotification(subscription, payload, { TTL: 3600, urgency: "high" });
}

/** How many alerts each email hasn't seen yet (the red bubble). */
export async function unseenCounts(emails) {
  const list = [...new Set(emails.map((e) => clean(e).toLowerCase()))];
  if (!list.length) return new Map();
  const rows = await q(
    `SELECT u.email,
            (SELECT count(*) FROM lead_alert_events e
              WHERE ${UNMUTED("e")} AND ${STARTED("e")} > coalesce(s.seen_at, now() - interval '${FEED_DAYS} days'))::int AS n
       FROM unnest($1::text[]) AS u(email)
       LEFT JOIN lead_alert_seen s ON s.email = u.email`, [list]);
  return new Map(rows.map((r) => [r.email, Number(r.n) || 0]));
}

/** email(lower) → prefs row (missing = 24/7 defaults). */
export async function loadPrefs(emails) {
  const list = [...new Set(emails.map((e) => clean(e).toLowerCase()))];
  if (!list.length) return new Map();
  const rows = await q(`SELECT * FROM lead_alert_prefs WHERE email = ANY($1::text[])`, [list]);
  return new Map(rows.map((r) => [r.email, r]));
}

/**
 * Deliver one notification per subscriber. `makePayload(email, badge, prefs)`
 * returns the payload object (or null to skip). Dead subscriptions are removed.
 *   onlyEmail     deliver to this person's devices only
 *   respectHours  hold back from people outside their available hours (default)
 */
export async function pushToAll(makePayload, { onlyEmail = null, respectHours = true, now = Date.now() } = {}) {
  const subs = await q(`SELECT endpoint, email, roles, subscription FROM lead_alert_subs`);
  if (!subs.length) return { sent: 0, failed: 0, removed: 0, held: 0 };
  const may = await accessChecker();
  const allowed = subs.filter((s) => may(s.email, s.roles));
  const only = onlyEmail ? clean(onlyEmail).toLowerCase() : null;
  const targets = allowed.filter((s) => !only || s.email === only);
  const [counts, prefs] = await Promise.all([
    unseenCounts(targets.map((s) => s.email)),
    loadPrefs(targets.map((s) => s.email)),
  ]);
  let sent = 0, failed = 0, removed = 0, held = 0;
  await Promise.all(targets.map(async (s) => {
    const pref = prefs.get(s.email);
    if (respectHours && pref && !isAvailable(pref.schedule, pref.tz, now)) { held++; return; }
    const payload = makePayload(s.email, counts.get(s.email.toLowerCase()) || 0, pref);
    if (!payload) return;
    try {
      await sendPush(s.subscription, JSON.stringify(payload));
      sent++;
      await q(`UPDATE lead_alert_subs SET last_ok_at = now(), fail_count = 0 WHERE endpoint = $1`, [s.endpoint]);
    } catch (e) {
      if (e.fatal) throw e;
      failed++;
      const gone = e.statusCode === 404 || e.statusCode === 410;
      if (gone) {
        removed++;
        await q(`DELETE FROM lead_alert_subs WHERE endpoint = $1`, [s.endpoint]);
      } else {
        console.warn(`[lead-alerts] push to ${s.email} failed: ${e.statusCode || ""} ${e.message}`);
        await q(`UPDATE lead_alert_subs SET fail_count = fail_count + 1 WHERE endpoint = $1`, [s.endpoint]);
      }
    }
  }));
  // Subscriptions belonging to people who lost access are removed, so a
  // revoked advisor stops receiving lead names on their lock screen.
  const revoked = subs.filter((s) => !allowed.includes(s));
  for (const s of revoked) await q(`DELETE FROM lead_alert_subs WHERE endpoint = $1`, [s.endpoint]);
  return { sent, failed, removed: removed + revoked.length, held };
}

// ── available hours ─────────────────────────────────────────────────────────

/**
 * Track each person going off/on. When their hours start, send them ONE
 * notification listing every alert that arrived while they were off and is
 * still open. Runs at the top of every scan (every 2 min), so the digest lands
 * within ~2 minutes of their hours starting.
 */
export async function availabilityPass(now = Date.now(), report = {}) {
  const rows = await q(`SELECT * FROM lead_alert_prefs WHERE schedule IS NOT NULL OR online = false`);
  for (const p of rows) {
    const onNow = isAvailable(p.schedule, p.tz, now);
    if (p.online && !onNow) {
      await q(`UPDATE lead_alert_prefs SET online = false, offline_since = $2 WHERE email = $1 AND online = true`,
        [p.email, new Date(now).toISOString()]);
    } else if (!p.online && onNow) {
      if (await availabilityFor(p, now)) report.digests = (report.digests || 0) + 1;
    }
  }
}

/**
 * Per person, only while they're on: one "still waiting" nudge per open alert,
 * REMIND_AFTER_MIN after they were first told about it — the later of when it
 * was spotted and when their hours started (so a 2am lead is reminded about
 * 45 minutes into their morning, not at 2:45am).
 */
async function reminderPass(now, report) {
  if (!(REMIND_AFTER_MIN > 0)) return;
  const subs = await q(`SELECT DISTINCT email FROM lead_alert_subs`);
  if (!subs.length) return;
  const prefs = await loadPrefs(subs.map((s) => s.email));
  const cutoff = new Date(now - REMIND_AFTER_MIN * 60_000).toISOString();
  const floor = new Date(now - FOLLOW_UP_MIN * 2 * 60_000).toISOString();
  for (const { email } of subs) {
    const p = prefs.get(email);
    if (p && !isAvailable(p.schedule, p.tz, now)) continue;
    const start = p?.online_since ? iso(p.online_since) : "1970-01-01T00:00:00.000Z";
    const due = await q(
      `SELECT e.* FROM lead_alert_events e
        WHERE e.handled_at IS NULL AND ${UNMUTED("e")} AND e.tier IS DISTINCT FROM 'low'
          AND greatest(${STARTED("e")}, $2::timestamptz) <= $3
          AND greatest(${STARTED("e")}, $2::timestamptz) > $4
          AND NOT EXISTS (SELECT 1 FROM lead_alert_reminders r WHERE r.event_id = e.id AND r.email = $1)
        ORDER BY e.occurred_at`, [email, start, cutoff, floor]);
    if (!due.length) continue;
    const claimed = await q(
      `INSERT INTO lead_alert_reminders (event_id, email)
       SELECT unnest($1::text[]), $2 ON CONFLICT DO NOTHING RETURNING event_id`, [due.map((e) => e.id), email]);
    const ids = new Set(claimed.map((r) => r.event_id));
    const list = collapseByPerson(due.filter((e) => ids.has(e.id)).map((e) => ({ ...e, occurred_at: iso(e.occurred_at) }))).map((g) => g.primary);
    if (!list.length) continue;
    const startMs = p?.online_since ? Date.parse(iso(p.online_since)) : null;
    await pushToAll((em, badge) => buildReminder(list.length === 1 ? list[0] : list, badge, now, startMs), { onlyEmail: email, now });
    report.reminders = (report.reminders || 0) + list.length;
  }
}

/**
 * Save someone's hours (schedule null = 24/7). Records whether they're on
 * right now; if saving switches them on, they get the "while you were off"
 * digest straight away.
 */
export async function savePrefs(email, { tz, schedule }, now = Date.now()) {
  await ensureSchema();
  if (!validTz(tz)) throw Object.assign(new Error("Unknown time zone"), { status: 400 });
  let sched;
  try { sched = normalizeSchedule(schedule); }
  catch (e) { throw Object.assign(new Error(e.message), { status: 400 }); }
  const key = clean(email).toLowerCase();
  const prev = (await q(`SELECT * FROM lead_alert_prefs WHERE email = $1`, [key]))[0];
  const wasOn = prev ? prev.online : true;
  const onNow = isAvailable(sched, tz, now);
  const nowIso = new Date(now).toISOString();
  // Write the new hours but keep the old on/off state; the availability pass
  // then does the transition (and the digest) exactly as a scan would.
  await q(`INSERT INTO lead_alert_prefs (email, tz, schedule, online, online_since, offline_since, updated_at)
           VALUES ($1, $2, $3::jsonb, $4, $5, $6, now())
           ON CONFLICT (email) DO UPDATE SET tz = EXCLUDED.tz, schedule = EXCLUDED.schedule, updated_at = now()`,
    [key, tz, sched ? JSON.stringify(sched) : null, wasOn, iso(prev?.online_since) || (wasOn ? nowIso : null), iso(prev?.offline_since)]);
  if (onNow !== wasOn) {
    // Only this person: run the transition for their row.
    const rows = await q(`SELECT * FROM lead_alert_prefs WHERE email = $1`, [key]);
    if (onNow) {
      await q(`UPDATE lead_alert_prefs SET online = false WHERE email = $1`, [key]);   // ensure the guarded flip runs
      await availabilityFor(rows[0], now);
    } else {
      await q(`UPDATE lead_alert_prefs SET online = false, offline_since = $2 WHERE email = $1`, [key, nowIso]);
    }
  }
  return prefsFor(key, now);
}

async function availabilityFor(row, now) {
  // Same as availabilityPass, scoped to one row (used when saving hours).
  const flipped = await q(`UPDATE lead_alert_prefs SET online = true, online_since = $2
                            WHERE email = $1 AND online = false RETURNING offline_since`,
    [row.email, new Date(now).toISOString()]);
  if (!flipped.length) return false;
  const offSince = flipped[0].offline_since ? iso(flipped[0].offline_since) : new Date(now - 24 * 3600_000).toISOString();
  const waiting = await q(
    `SELECT * FROM lead_alert_events e WHERE handled_at IS NULL AND ${UNMUTED("e")} AND ${STARTED("e")} >= $1 AND tier IS DISTINCT FROM 'low'
       AND greatest(occurred_at, muted_until) > now() - interval '${FEED_DAYS} days' ORDER BY occurred_at DESC LIMIT 100`, [offSince]);
  if (!waiting.length) return false;
  const list = collapseByPerson(waiting.map((e) => ({ ...e, occurred_at: iso(e.occurred_at) }))).map((g) => g.primary);
  await pushToAll((email, badge) => buildDigest(list, badge, { now }), { onlyEmail: row.email, now });
  return true;
}

export async function prefsFor(email, now = Date.now()) {
  await ensureSchema();
  const p = (await loadPrefs([email])).get(clean(email).toLowerCase());
  const schedule = p?.schedule || null;
  const tz = p?.tz || null;
  const change = nextChangeAt(schedule, tz, now);
  return {
    tz, schedule, always: !schedule,
    availableNow: isAvailable(schedule, tz, now),
    nextChangeAt: change ? new Date(change).toISOString() : null,
  };
}

// ── the scan ────────────────────────────────────────────────────────────────

// When a source went live. First run ever: start from now, so going live
// doesn't fire a day of alerts. 'since' = Lead Alerts itself; 'actions_since'
// = forms, replies, inbox messages and missed calls (added later).
export async function baseline(key = "since") {
  const rows = await q(`SELECT value FROM lead_alert_state WHERE key = $1`, [key]);
  if (rows[0]?.value?.at) return Date.parse(rows[0].value.at);
  const at = new Date().toISOString();
  await q(`INSERT INTO lead_alert_state (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO NOTHING`,
    [key, JSON.stringify({ at })]);
  const again = await q(`SELECT value FROM lead_alert_state WHERE key = $1`, [key]);
  return Date.parse(again[0]?.value?.at || at);
}

async function insertEvents(cands) {
  if (!cands.length) return [];
  const rows = await q(
    `INSERT INTO lead_alert_events (id, type, occurred_at, email, name, phone, contact_id, detail, source, ref_id, tier, paid_at, muted_until)
     SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(
       id text, type text, occurred_at timestamptz, email text, name text, phone text,
       contact_id text, detail text, source text, ref_id text, tier text, paid_at timestamptz, muted_until timestamptz)
     ON CONFLICT (id) DO NOTHING
     RETURNING *`,
    [JSON.stringify(cands.map((c) => ({
      id: c.id, type: c.type, occurred_at: new Date(c.at).toISOString(), email: c.email || null,
      name: c.name || null, phone: c.phone || null, contact_id: c.contact_id || null,
      detail: c.detail || null, source: c.source || null, ref_id: c.ref_id || null, tier: c.tier || null,
      paid_at: c.paid ? new Date().toISOString() : null, muted_until: c.muted_until || null,
    })))]);
  return rows;
}

/**
 * One pass: find new activity, store it, push it, send reminders, and close
 * alerts HubSpot shows were followed up. Safe to run concurrently/repeatedly
 * — event ids are deterministic and inserts are ON CONFLICT DO NOTHING, and a
 * push only goes out for rows this pass actually inserted.
 */
export async function runScan({ now = Date.now(), log = console } = {}) {
  await ensureSchema();
  const since = await baseline();
  const from = Math.max(since, now - LOOKBACK_HOURS * 3600_000);
  const report = { from: new Date(from).toISOString(), inserted: 0, suppressed: 0, pushed: null, reminders: 0, digests: 0, autoClosed: 0, errors: [] };

  // 0. Anyone whose hours just started gets one "while you were off" digest
  //    (before this pass's new alerts, which go out to them individually).
  try { await availabilityPass(now, report); }
  catch (e) { report.errors.push(`hours: ${e.message}`); }

  // 1. Applications + quiz (Neon). These are the primary signal.
  let neonC = [];
  try { neonC = await neonCandidates(new Date(from).toISOString()); }
  catch (e) { report.errors.push(`neon: ${e.message}`); }

  // 2. HubSpot "New lead". Look back a little further than `from` on
  //    lastmodifieddate (search indexing lags) but only keep NEW-sets after `from`.
  let leads = [];
  if (hsToken()) {
    try { leads = await hubspotNewLeads(from); }
    catch (e) { report.errors.push(`hubspot: ${e.message}`); }
  }

  // 2b. Every other action: forms, email replies, inbox messages, missed calls.
  let actions = [];
  if (hsToken()) {
    const actionsFrom = Math.max(await baseline("actions_since"), now - LOOKBACK_HOURS * 3600_000);
    for (const [name, fn] of [["forms/replies", hubspotFormsAndReplies], ["inbox", hubspotInboxMessages], ["calls", hubspotMissedCalls], ["texts", hubspotTexts]]) {
      try { actions = actions.concat(await fn(actionsFrom)); }
      catch (e) { report.errors.push(`${name}: ${e.message}`); }
    }
  }

  // 3. Suppress HubSpot "New lead" pings already covered by another alert
  //    (an app, quiz, form, reply… — stored or new) for the same email.
  if (leads.length) {
    const emails = [...new Set(leads.map((l) => l.email.toLowerCase()).filter(Boolean))];
    const stored = emails.length ? await q(
      `SELECT lower(email) AS email, occurred_at FROM lead_alert_events
        WHERE type <> 'new_lead' AND lower(email) = ANY($1::text[])
          AND occurred_at > $2`, [emails, new Date(from - SUPPRESS_HOURS * 3600_000).toISOString()]) : [];
    const others = [
      ...neonC.map((c) => ({ email: c.email, at: c.at })),
      ...actions.map((c) => ({ email: c.email, at: c.at })),
      ...stored.map((r) => ({ email: r.email, at: Date.parse(r.occurred_at) })),
    ];
    const kept = suppressDuplicateLeads(leads, others);
    report.suppressed = leads.length - kept.length;
    leads = kept;
  }

  // 4. Fill in HubSpot ids/phones for app/quiz rows pd-apply hasn't synced yet.
  const needIds = neonC.filter((c) => !c.contact_id || !c.phone);
  if (needIds.length && hsToken()) {
    try {
      const found = await hubspotByEmail(needIds.map((c) => c.email));
      for (const c of needIds) {
        const f = found.get(c.email.toLowerCase());
        if (!f) continue;
        c.contact_id = c.contact_id || f.id;
        c.phone = c.phone || f.phone;
      }
    } catch (e) { report.errors.push(`hubspot lookup: ${e.message}`); }
  }

  // 4b. Not leads (instructors, staff, people marked "Not a lead") never alert.
  let cands = [...neonC, ...actions, ...leads];
  try {
    const { keep, skipped } = await dropNotLeads(cands);
    cands = keep;
    report.notLeads = skipped;
  } catch (e) { report.errors.push(`not-leads: ${e.message}`); }

  // 4c. Mark people who've paid. New activity from someone muted is stored but
  //     stays hidden, and isn't pushed, until the mute ends.
  try {
    const paid = await paidLookup(cands, now);
    const mutes = await activeMutes();
    for (const c of cands) {
      c.paid = paid.get(c.id) === true;
      if (paid.get(c.id) !== false) c.muted_until = mutes.find((m) => samePerson(m, c))?.muted_until || null;
    }
    if (paid.error) report.errors.push(`paid: ${paid.error}`);
  } catch (e) { report.errors.push(`paid: ${e.message}`); }

  // 5. Store. Only rows inserted by THIS pass get pushed.
  const stored = await insertEvents(cands);
  const fresh = stored.filter((e) => !e.muted_until);
  report.inserted = fresh.length;
  report.mutedSkipped = stored.length - fresh.length;

  // 5b. Keep the Paid mark current for everyone in the app.
  try { await paidSweep(now, report); }
  catch (e) { report.errors.push(`paid sweep: ${e.message}`); }

  report.newIds = fresh.map((e) => e.id);

  // 6. Push the new ones: one notification each for up to 3, else a summary.
  //    Low-priority ones (newsletter sign-ups…) are listed in the app, not pushed.
  const loud = fresh.filter((e) => e.tier !== "low");
  report.quiet = fresh.length - loud.length;
  if (loud.length) {
    loud.sort((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at));
    const asClient = loud.map((e) => ({ ...e, occurred_at: iso(e.occurred_at) }));
    const batches = asClient.length <= 3 ? asClient.map((e) => [e]) : [asClient.slice().reverse()];
    try {
      report.pushed = { sent: 0, failed: 0, removed: 0, held: 0 };
      for (const b of batches) {
        const r = await pushToAll((email, badge, pref) => buildPush(b, badge, { now, tz: pref?.tz || undefined }), { now });
        for (const k of Object.keys(report.pushed)) report.pushed[k] += r[k] || 0;
      }
      await q(`UPDATE lead_alert_events SET pushed_at = now() WHERE id = ANY($1::text[])`, [loud.map((e) => e.id)]);
    } catch (e) { report.errors.push(`push: ${e.message}`); }
  }

  // 7. Close alerts HubSpot shows were followed up.
  try {
    const open = await q(
      `SELECT id, type, occurred_at, contact_id FROM lead_alert_events
        WHERE handled_at IS NULL AND contact_id IS NOT NULL
          AND occurred_at > $1
        ORDER BY occurred_at DESC LIMIT 100`, [new Date(now - AUTO_CLOSE_HOURS * 3600_000).toISOString()]);
    if (open.length && hsToken()) {
      const act = await hubspotActivity(open.map((o) => o.contact_id));
      for (const o of open) {
        const done = autoCloseReason({ type: o.type, occurred_at: iso(o.occurred_at) }, act.get(String(o.contact_id)), now);
        if (!done) continue;
        await q(`UPDATE lead_alert_events SET handled_at = $3, handled_by = 'HubSpot', handled_how = $2
                  WHERE id = $1 AND handled_at IS NULL`, [o.id, done.why, done.at]);
        report.autoClosed++;
      }
    }
  } catch (e) { report.errors.push(`auto-close: ${e.message}`); }

  // 7a. Open alerts for people HubSpot now marks as instructors: close them.
  if (hsToken()) {
    try { await notLeadSweep(now, report); }
    catch (e) { report.errors.push(`not-lead sweep: ${e.message}`); }
  }

  // 7b. Inbox messages: closed when we've replied in the thread. Texts: when we've texted back.
  if (hsToken()) {
    try { await threadClosePass(now, report); }
    catch (e) { report.errors.push(`threads: ${e.message}`); }
    try { await textClosePass(now, report); }
    catch (e) { report.errors.push(`text replies: ${e.message}`); }
  }

  // 8. "Still waiting" reminders, per person, only while they're on.
  try { await reminderPass(now, report); }
  catch (e) { report.errors.push(`reminders: ${e.message}`); }

  // 9. Follow-ups: tasks ticked off in HubSpot are done here too, then ping
  //    the ones that just came due.
  try { await taskSyncPass(report); }
  catch (e) { report.errors.push(`task sync: ${e.message}`); }
  try { await followUpPass(now, report); }
  catch (e) { report.errors.push(`follow-ups: ${e.message}`); }

  if (report.errors.length) log.warn?.("[lead-alerts] scan errors:", report.errors.join(" | "));
  return report;
}

// ── paid, and muting ────────────────────────────────────────────────────────

// The five season pipelines. A deal only gets into one once the application fee
// is paid (its first stage is "Application Fee Received"), so every stage counts
// as paid except Closed Lost / Cancelled. Unpaid applicants live elsewhere.
const PAID_PIPELINES = new Map([
  ["694619955", "summer"], ["74958084", "fall"], ["74759274", "spring"], ["74958085", "fall"], ["74755425", "spring"],
]);
const UNPAID_STAGE = /lost|cancel|declin|withdr|refund/i;
const SEASON_END_MONTH = { spring: 6, summer: 9, fall: 12 };

/**
 * Has this trip finished? A past student asking about a new trip is a lead
 * again. No travel year: over once the payment/deal is a year old. Pure (tested).
 */
export function tripOver({ year, season, since } = {}, now = Date.now()) {
  const y = Number((clean(year).match(/20\d\d/) || [])[0]);
  if (!y) {
    const t = Date.parse(since instanceof Date ? since.toISOString() : since || "");
    return Number.isFinite(t) && now - t > 365 * 86_400_000;
  }
  const key = (clean(season).toLowerCase().match(/spring|summer|fall/) || [])[0];
  return now >= Date.UTC(y, SEASON_END_MONTH[key] || 12, 1);   // the month after it ends
}

let _paidStages = null;   // stage ids that mean paid
async function paidStages() {
  if (_paidStages) return _paidStages;
  const r = await hsReq("GET", "/crm/v3/pipelines/deals");
  const set = new Set();
  for (const p of r?.results || []) {
    if (!PAID_PIPELINES.has(String(p.id))) continue;
    for (const st of p.stages || []) if (!UNPAID_STAGE.test(st.label || "")) set.add(String(st.id));
  }
  if (set.size) _paidStages = set;
  return set;
}

/** Of these contacts, the ones on a paid deal for a trip that isn't over (students, and parents on the deal). */
async function paidContacts(contactIds, now) {
  const ids = [...new Set(contactIds.map(clean).filter(Boolean))];
  if (!ids.length) return new Set();
  const dealsOf = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const r = await hs("/crm/v4/associations/contacts/deals/batch/read", { inputs: ids.slice(i, i + 100).map((id) => ({ id })) });
    for (const row of r.results || []) if (row.from?.id) dealsOf.set(String(row.from.id), (row.to || []).map((t) => String(t.toObjectId)));
  }
  const dealIds = [...new Set([...dealsOf.values()].flat())];
  if (!dealIds.length) return new Set();
  const stages = await paidStages();
  const paidDeals = new Set();
  for (let i = 0; i < dealIds.length; i += 100) {
    const r = await hs("/crm/v3/objects/deals/batch/read", { inputs: dealIds.slice(i, i + 100).map((id) => ({ id })), properties: ["pipeline", "dealstage", "travel_year", "createdate"] });
    for (const d of r.results || []) {
      const p = d.properties || {};
      const season = PAID_PIPELINES.get(clean(p.pipeline));
      if (season && stages.has(clean(p.dealstage)) && !tripOver({ year: p.travel_year, season, since: p.createdate }, now)) paidDeals.add(String(d.id));
    }
  }
  return new Set([...dealsOf].filter(([, list]) => list.some((id) => paidDeals.has(id))).map(([id]) => id));
}

/**
 * Who has paid the application fee or deposit: event id → true, false, or null
 * when HubSpot couldn't be reached to say. From their pd-apply application
 * (fee paid, or deposit paid/processing) or their HubSpot deal, which also
 * covers fees and deposits paid another way. A parent named on a quiz counts as
 * paid when their student has. `.error` is set if HubSpot failed.
 */
export async function paidLookup(events, now = Date.now()) {
  const out = new Map();
  if (!events.length) return out;
  const apps = await q(
    `SELECT lower(email) AS email, hubspot_contact_id, term, season, travel_year, coalesce(paid_at, updated_at) AS since
       FROM applications
      WHERE status <> 'withdrawn'
        AND (paid_at IS NOT NULL OR to_jsonb(applications)->'enrolment'->'deposit'->>'status' IN ('paid', 'processing'))`);
  const emails = new Set(), contacts = new Set();
  for (const a of apps) {
    if (tripOver({ year: a.travel_year, season: `${clean(a.season)} ${clean(a.term)}`, since: a.since }, now)) continue;
    if (clean(a.email)) emails.add(clean(a.email));
    if (clean(a.hubspot_contact_id)) contacts.add(clean(a.hubspot_contact_id));
  }
  // Parent (from quiz) → their student.
  const refs = [...new Set(events.filter((e) => e.type === "quiz_parent" && e.ref_id).map((e) => String(e.ref_id)))];
  const students = new Map((refs.length ? await q(
    `SELECT id::text AS id, lower(email) AS email, hubspot_contact_id FROM quiz_responses WHERE id::text = ANY($1::text[])`, [refs]) : [])
    .map((r) => [r.id, r]));
  const people = (e) => {
    const st = e.type === "quiz_parent" ? students.get(String(e.ref_id)) : null;
    return { emails: [clean(e.email).toLowerCase(), clean(st?.email)].filter(Boolean), contacts: [clean(e.contact_id), clean(st?.hubspot_contact_id)].filter(Boolean) };
  };
  const rest = [];
  for (const e of events) {
    const p = people(e);
    if (p.emails.some((x) => emails.has(x)) || p.contacts.some((x) => contacts.has(x))) out.set(e.id, true);
    else rest.push([e.id, p.contacts]);
  }
  let deals = new Set();
  if (hsToken()) {
    try { deals = await paidContacts(rest.flatMap(([, c]) => c), now); }
    catch (e) { deals = null; out.error = e.message; }
  }
  for (const [id, c] of rest) out.set(id, deals ? c.some((x) => deals.has(x)) : null);
  return out;
}

/**
 * Mark everyone in the app who has paid. If they stop counting as paid (deal
 * cancelled, application withdrawn) the mark goes, and any mute with it. If
 * HubSpot can't be reached, nobody already marked changes.
 */
async function paidSweep(now, report) {
  const rows = await q(
    `SELECT id, type, email, contact_id, ref_id, paid_at FROM lead_alert_events e
      WHERE greatest(e.occurred_at, e.muted_until) > $1 OR EXISTS (SELECT 1 FROM lead_alert_followups f WHERE f.event_id = e.id
              AND (f.done_at IS NULL OR f.done_at > $1))`, [new Date(now - FEED_DAYS * 86_400_000).toISOString()]);
  const paid = await paidLookup(rows, now);
  const mark = rows.filter((r) => !r.paid_at && paid.get(r.id) === true).map((r) => r.id);
  const gone = rows.filter((r) => r.paid_at && paid.get(r.id) === false);
  if (mark.length) await q(`UPDATE lead_alert_events SET paid_at = now() WHERE id = ANY($1::text[])`, [mark]);
  if (gone.length) {
    await q(`UPDATE lead_alert_events SET paid_at = NULL WHERE id = ANY($1::text[])`, [gone.map((r) => r.id)]);
    for (const m of await activeMutes()) if (gone.some((r) => samePerson(m, r))) await endMute(m);
  }
  report.paidMarked = mark.length;
  report.paidCleared = gone.length;
  if (paid.error) report.errors.push(`paid sweep: ${paid.error}`);
}

const activeMutes = () => q(`SELECT * FROM lead_alert_mutes WHERE muted_until > now() ORDER BY muted_until`);
const samePerson = (a, b) => (!!clean(a.email) && clean(a.email).toLowerCase() === clean(b.email).toLowerCase())
  || (!!clean(a.contact_id) && clean(a.contact_id) === clean(b.contact_id));

// Their alerts come back as of now, so the hour restarts instead of showing days overdue.
async function endMute(m) {
  await q(`UPDATE lead_alert_events SET muted_until = now() WHERE muted_until > now() AND id = ANY($1::text[])`,
    [await personAllIds({ id: m.event_id, email: m.email, contact_id: m.contact_id })]);
  await q(`DELETE FROM lead_alert_mutes WHERE person_key = $1`, [m.person_key]);
}

/**
 * Mute someone who has paid for a week, for everyone using the app: their
 * alerts and follow-ups are hidden and nothing pings. Handled state, follow-ups
 * and HubSpot tasks don't change.
 */
export async function mutePerson(eventId, user, now = Date.now()) {
  await ensureSchema();
  const ev = (await q(`SELECT * FROM lead_alert_events WHERE id = $1`, [eventId]))[0];
  if (!ev) throw notFound();
  const ids = await personAllIds(ev);
  const paid = await q(`SELECT 1 FROM lead_alert_events WHERE id = ANY($1::text[]) AND paid_at IS NOT NULL LIMIT 1`, [ids]);
  if (!paid.length) throw Object.assign(new Error("Only people who've paid the application fee or more can be muted."), { status: 409 });
  const until = new Date(now + MUTE_DAYS * 86_400_000).toISOString();
  await q(`INSERT INTO lead_alert_mutes (person_key, event_id, email, contact_id, name, muted_until, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (person_key) DO UPDATE SET event_id = $2, contact_id = coalesce($4, lead_alert_mutes.contact_id),
             name = $5, muted_until = $6, created_at = now(), created_by = $7`,
    [personKey(ev), ev.id, clean(ev.email).toLowerCase() || null, clean(ev.contact_id) || null, clean(ev.name) || null, until, user.name || user.email]);
  await q(`UPDATE lead_alert_events SET muted_until = $2 WHERE id = ANY($1::text[])`, [ids, until]);
  // They get a fresh "still waiting" reminder once the mute ends.
  await q(`DELETE FROM lead_alert_reminders WHERE event_id IN (SELECT id FROM lead_alert_events WHERE id = ANY($1::text[]) AND handled_at IS NULL)`, [ids]);
  return { ids, until };
}

/** Unmute early. */
export async function unmutePerson(eventId) {
  await ensureSchema();
  const ev = (await q(`SELECT * FROM lead_alert_events WHERE id = $1`, [eventId]))[0];
  if (!ev) throw notFound();
  for (const m of await activeMutes()) if (samePerson(m, ev) || m.event_id === ev.id) await endMute(m);
  return { ok: true };
}

// ── not a lead ──────────────────────────────────────────────────────────────

/** The "Not a lead" list: { byEmail, byContact } → row. */
export async function notLeadIndex() {
  await ensureSchema();
  const rows = await q(`SELECT * FROM lead_alert_not_leads`);
  const byEmail = new Map(), byContact = new Map();
  for (const r of rows) {
    if (r.email) byEmail.set(clean(r.email).toLowerCase(), r);
    if (r.contact_id) byContact.set(String(r.contact_id), r);
  }
  return { byEmail, byContact, find: (e) => byEmail.get(clean(e.email).toLowerCase()) || byContact.get(clean(e.contact_id ?? e.contactId)) || null };
}

/** Drop candidates who aren't leads: marked in the app, or flagged in HubSpot. */
export async function dropNotLeads(cands) {
  if (!cands.length) return { keep: [], skipped: 0 };
  const idx = await notLeadIndex();
  const ids = [...new Set(cands.map((c) => clean(c.contact_id)).filter(Boolean))];
  const props = ids.length && hsToken() ? await readContacts(ids, ["instructor_type", "hs_lead_status"]) : new Map();
  const keep = cands.filter((c) => {
    const row = idx.find(c);
    if (row) return row.allowed;
    return !hubspotNotLead(props.get(clean(c.contact_id)));
  });
  return { keep, skipped: cands.length - keep.length };
}

async function closeAsNotLead(ids, reason, by) {
  if (!ids.length) return [];
  const rows = await q(
    `UPDATE lead_alert_events
        SET handled_how = CASE WHEN handled_at IS NULL THEN $3 ELSE handled_how END,
            handled_by  = CASE WHEN handled_at IS NULL THEN $4 ELSE handled_by END,
            handled_at  = coalesce(handled_at, now()),
            closed_reason = $2, closed_at = now()
      WHERE id = ANY($1::text[]) RETURNING id`, [ids, `${NOT_LEAD}: ${reason}`, NOT_LEAD, by]);
  await completeOpenFollowUps(ids, NOT_LEAD, by);
  return rows.map((r) => r.id);
}

// Every alert for this person: same email, or same HubSpot contact.
async function personAllIds(ev) {
  const rows = await q(`SELECT id FROM lead_alert_events
                         WHERE id = $1 OR ($2 <> '' AND lower(email) = $2) OR ($3 <> '' AND contact_id = $3)`,
    [ev.id, clean(ev.email).toLowerCase(), clean(ev.contact_id)]);
  return rows.map((r) => r.id);
}

/** "Not a lead" on a card: hide this person for good (and their follow-ups). */
export async function markNotLead(eventId, reason, user) {
  await ensureSchema();
  const r = clean(reason);
  if (!NOT_LEAD_REASONS.includes(r)) throw Object.assign(new Error("Choose why they're not a lead."), { status: 400 });
  const ev = (await q(`SELECT * FROM lead_alert_events WHERE id = $1`, [eventId]))[0];
  if (!ev) throw notFound();
  const by = user.name || user.email;
  await q(`INSERT INTO lead_alert_not_leads (person_key, email, contact_id, reason, allowed, created_by, created_email)
           VALUES ($1, $2, $3, $4, false, $5, $6)
           ON CONFLICT (person_key) DO UPDATE SET reason = $4, allowed = false, email = coalesce($2, lead_alert_not_leads.email),
             contact_id = coalesce($3, lead_alert_not_leads.contact_id), created_at = now(), created_by = $5, created_email = $6`,
    [personKey(ev), clean(ev.email).toLowerCase() || null, clean(ev.contact_id) || null, r, by, clean(user.email).toLowerCase() || null]);
  const ids = await closeAsNotLead(await personAllIds(ev), r, by);
  return { ids };
}

/** Undo "Not a lead": reopen their alerts and let future ones through (even if HubSpot says instructor). */
export async function restoreLead(eventId, user) {
  await ensureSchema();
  const ev = (await q(`SELECT * FROM lead_alert_events WHERE id = $1`, [eventId]))[0];
  if (!ev) throw notFound();
  const by = user.name || user.email;
  await q(`INSERT INTO lead_alert_not_leads (person_key, email, contact_id, reason, allowed, created_by, created_email)
           VALUES ($1, $2, $3, NULL, true, $4, $5)
           ON CONFLICT (person_key) DO UPDATE SET reason = NULL, allowed = true, created_at = now(), created_by = $4, created_email = $5`,
    [personKey(ev), clean(ev.email).toLowerCase() || null, clean(ev.contact_id) || null, by, clean(user.email).toLowerCase() || null]);
  // Other rows for the same person (matched by contact id) are allowed too.
  await q(`UPDATE lead_alert_not_leads SET allowed = true, reason = NULL
            WHERE ($1 <> '' AND lower(email) = $1) OR ($2 <> '' AND contact_id = $2)`,
    [clean(ev.email).toLowerCase(), clean(ev.contact_id)]);
  const rows = await q(
    `UPDATE lead_alert_events
        SET handled_at  = CASE WHEN handled_how = $2 THEN NULL ELSE handled_at END,
            handled_by  = CASE WHEN handled_how = $2 THEN NULL ELSE handled_by END,
            handled_how = CASE WHEN handled_how = $2 THEN NULL ELSE handled_how END,
            closed_reason = NULL, closed_at = NULL
      WHERE id = ANY($1::text[]) AND closed_reason LIKE $3 RETURNING id`, [await personAllIds(ev), NOT_LEAD, `${NOT_LEAD}%`]);
  return { ids: rows.map((x) => x.id) };
}

/** Close open alerts (last 7 days) for contacts HubSpot now flags as instructors. */
async function notLeadSweep(now, report) {
  const open = await q(`SELECT id, email, contact_id FROM lead_alert_events
                         WHERE handled_at IS NULL AND contact_id IS NOT NULL AND occurred_at > $1 LIMIT 200`,
    [new Date(now - FEED_DAYS * 86_400_000).toISOString()]);
  if (!open.length) return;
  const idx = await notLeadIndex();
  const props = await readContacts(open.map((o) => o.contact_id), ["instructor_type", "hs_lead_status"]);
  for (const o of open) {
    if (idx.find(o)?.allowed) continue;
    const why = hubspotNotLead(props.get(String(o.contact_id)));
    if (!why) continue;
    await closeAsNotLead([o.id], why, "HubSpot");
    report.notLeadsClosed = (report.notLeadsClosed || 0) + 1;
  }
}

// ── feed ────────────────────────────────────────────────────────────────────

export function toClient(r) {
  return {
    id: r.id,
    type: r.type,
    label: (TYPES[r.type] || {}).label || r.type,
    occurredAt: iso(r.occurred_at),
    detectedAt: iso(r.detected_at),
    email: r.email || "",
    name: r.name || "",
    phone: r.phone || "",
    detail: r.detail || "",
    source: r.source || "",
    hubspotUrl: hubspotUrl(r.contact_id),
    handledAt: iso(r.handled_at),
    handledBy: r.handled_by || "",
    handledHow: r.handled_how || "",
    closedReason: r.closed_reason || "",
    notLead: isNotLeadReason(r.closed_reason),
    mergedInto: r.merged_into || null,
    tier: r.tier || "",
    personKey: personKey(r),
  };
}

export async function feedFor(email, now = Date.now()) {
  await ensureSchema();
  const key = clean(email).toLowerCase();
  // Last 7 days, plus older alerts whose follow-ups are still running.
  const [rows, seenRows, prefs, since, mutes] = await Promise.all([
    q(`SELECT * FROM lead_alert_events e
        WHERE greatest(e.occurred_at, e.muted_until) > now() - interval '${FEED_DAYS} days'
           OR (e.closed_reason IS NULL AND EXISTS (
                SELECT 1 FROM lead_alert_followups f WHERE f.event_id = e.id
                   AND (f.done_at IS NULL OR f.done_at > now() - interval '${FEED_DAYS} days')))
        ORDER BY e.occurred_at DESC LIMIT 300`),
    q(`SELECT seen_at FROM lead_alert_seen WHERE email = $1`, [key]),
    prefsFor(key, now),
    followUpsSince(),
    activeMutes(),
  ]);
  const fus = rows.length ? await q(
    `SELECT * FROM lead_alert_followups WHERE event_id = ANY($1::text[]) AND done_how IS DISTINCT FROM '${CANCELLED}'
      ORDER BY due_at`, [rows.map((r) => r.id)]) : [];
  const seenAt = seenRows[0]?.seen_at ? iso(seenRows[0].seen_at) : null;
  const everyone = rows.map(toClient);
  const rowById = new Map(rows.map((r) => [r.id, r]));
  const seenMs = seenAt ? Date.parse(seenAt) : -Infinity;
  const followUps = [];
  // Muted people are left out of everything below except response times.
  const mutedIds = new Set(rows.filter((r) => r.muted_until && Date.parse(iso(r.muted_until)) > now).map((r) => r.id));
  const events = everyone.filter((e) => !mutedIds.has(e.id));
  const paidPeople = new Set(rows.filter((r) => r.paid_at).map(personKey));
  for (const e of everyone) {
    e.paid = paidPeople.has(e.personKey);
    // Still waiting when a mute ended: it starts again from there.
    const muteEnd = Date.parse(iso(rowById.get(e.id).muted_until) || "");
    const back = muteEnd <= now && !(e.handledAt && Date.parse(e.handledAt) <= muteEnd) ? muteEnd : -Infinity;
    e._from = Math.max(Date.parse(e.occurredAt), back);
    e.isNew = Math.max(Date.parse(e.detectedAt), e.handledAt ? -Infinity : back) > seenMs;
    // The hour starts when this person's hours do: something that came in at
    // 2am is due an hour after they start, not an hour after 2am.
    const occurred = Date.parse(e.occurredAt);
    const start = nextAvailableAt(prefs.schedule, prefs.tz, e._from) ?? e._from;
    e.clockStartAt = new Date(start).toISOString();
    e.dueAt = new Date(start + FOLLOW_UP_MIN * 60_000).toISOString();
    e.offHours = start > occurred + 60_000;
    // Follow-ups on this alert: the next one and how many steps so far.
    const mine = fus.filter((f) => f.event_id === e.id);
    const open = mine.filter((f) => !f.done_at);
    if (!mutedIds.has(e.id)) for (const f of open) followUps.push({ ...followUpToClient(f, rowById.get(e.id)), paid: e.paid });
    e.nextFollowUp = open[0] ? { id: String(open[0].id), dueAt: iso(open[0].due_at), action: open[0].action } : null;
    e.followUpCount = mine.length;
    e._lastDone = Math.max(Date.parse(e.handledAt || 0) || 0, ...mine.filter((f) => f.done_at).map((f) => Date.parse(iso(f.done_at))));
    e._openFus = open.length;
    e.suggest = suggestNext(e.type, occurred, now);
    e.firstStep = firstStep(e.type);
    e.also = [];
  }

  // One person = one card. Open alerts for the same person fold into the most
  // important one; its hour runs from the earliest of them.
  const openEvents = events.filter((e) => !e.handledAt);
  for (const { primary, others } of collapseByPerson(openEvents)) {
    if (!others.length) continue;
    for (const o of others) o.mergedInto = primary.id;
    primary.also = others.map((o) => ({ id: o.id, type: o.type, label: o.label, detail: o.detail, source: o.source, occurredAt: o.occurredAt }))
      .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt));
    const earliest = [primary, ...others].reduce((m, x) => (Date.parse(x.clockStartAt) < Date.parse(m.clockStartAt) ? x : m));
    primary.clockStartAt = earliest.clockStartAt;
    primary.dueAt = earliest.dueAt;
    primary.offHours = earliest.offHours;
  }

  // "No next follow-up set": a person contacted (e.g. a call HubSpot logged)
  // with no follow-up running and not closed — flagged once per person, on
  // their most important alert, and only when nothing of theirs is still open.
  const byPerson = new Map();
  for (const e of events) {
    if (!byPerson.has(e.personKey)) byPerson.set(e.personKey, []);
    byPerson.get(e.personKey).push(e);
  }
  for (const list of byPerson.values()) {
    for (const e of list) e.needsFollowUp = false;
    if (list.some((e) => !e.handledAt) || list.some((e) => e._openFus)) continue;
    const cands = list.filter((e) => !e.closedReason && !e.mergedInto && e._lastDone >= since);
    if (!cands.length) continue;
    cands.sort((a, b) => (TYPES[a.type]?.rank ?? 9) - (TYPES[b.type]?.rank ?? 9) || Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
    cands[0].needsFollowUp = true;
  }
  for (const e of events) { delete e._lastDone; delete e._openFus; }
  followUps.sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
  // Notes: the person's whole history on every card for them.
  const notes = await notesFor([...new Set(events.map((e) => e.personKey))], events.map((e) => e.id));
  for (const e of events) e.notes = (notes.get(e.personKey) || []).slice(0, 30);
  for (const f of followUps) {
    const ev = events.find((e) => e.id === f.eventId);
    f.notes = ev?.notes || [];
  }
  for (const f of followUps) {
    const ev = events.find((e) => e.id === f.eventId);
    f.suggest = ev?.suggest || null;
  }
  // Stats count people, not alerts: folded duplicates don't count twice.
  // Someone followed up and then muted still counts towards response time.
  const recent = everyone.filter((e) => (!mutedIds.has(e.id) || e.handledAt) && !e.mergedInto && !e.notLead && e._from > now - FEED_DAYS * 86_400_000);
  for (const e of everyone) delete e._from;
  const st = stats(recent, now);
  st.followUpsDue = followUps.filter((f) => Date.parse(f.dueAt) <= now).length;
  st.needsFollowUp = events.filter((e) => e.needsFollowUp).length;
  return {
    events, followUps, seenAt, newCount: events.filter((e) => e.isNew).length, stats: st, prefs, muteDays: MUTE_DAYS,
    muted: mutes.map((m) => ({ eventId: m.event_id, name: m.name || m.email || "Unknown", until: iso(m.muted_until), by: m.created_by || "" })),
    playbook: { outcomes: OUTCOMES, actions: NEXT_ACTIONS, closeReasons: CLOSE_REASONS, notLeadReasons: NOT_LEAD_REASONS },
  };
}

export function stats(events, now = Date.now()) {
  const startOf = (e) => Date.parse(e.clockStartAt || e.occurredAt);
  const open = events.filter((e) => !e.handledAt);
  const overdue = open.filter((e) => e.tier !== "low" && now - startOf(e) > FOLLOW_UP_MIN * 60_000);
  const mins = events.filter((e) => e.handledAt)
    .map((e) => Math.max(0, (Date.parse(e.handledAt) - startOf(e)) / 60_000))
    .filter((m) => Number.isFinite(m))
    .sort((a, b) => a - b);
  const median = mins.length ? mins[Math.floor((mins.length - 1) / 2)] : null;
  const withinHour = mins.length ? mins.filter((m) => m <= FOLLOW_UP_MIN).length / mins.length : null;
  return { open: open.length, overdue: overdue.length, medianMinutes: median == null ? null : Math.round(median), withinHourPct: withinHour == null ? null : Math.round(withinHour * 100), handled: mins.length };
}

export async function markSeen(email) {
  await ensureSchema();
  await q(`INSERT INTO lead_alert_seen (email, seen_at) VALUES ($1, now())
           ON CONFLICT (email) DO UPDATE SET seen_at = now()`, [clean(email).toLowerCase()]);
}

export async function setHandled(id, by, undo = false) {
  await ensureSchema();
  if (undo) await cancelFirstFollowUps(id);
  const rows = undo
    ? await q(`UPDATE lead_alert_events SET handled_at = NULL, handled_by = NULL, handled_how = NULL, closed_reason = NULL, closed_at = NULL
                WHERE id = $1 RETURNING *`, [id])
    : await q(`UPDATE lead_alert_events SET handled_at = now(), handled_by = $2, handled_how = 'Marked contacted'
                WHERE id = $1 AND handled_at IS NULL RETURNING *`, [id, by]);
  if (rows[0]) return toClient(rows[0]);
  const cur = await q(`SELECT * FROM lead_alert_events WHERE id = $1`, [id]);
  return cur[0] ? toClient(cur[0]) : null;
}

// ── follow-ups ──────────────────────────────────────────────────────────────

const CANCELLED = "Cancelled (undo)";
const notFound = () => Object.assign(new Error("Not found"), { status: 404 });

// The HubSpot contact for an alert; looks it up by email (and remembers it)
// when pd-apply hadn't synced the contact yet.
async function contactIdFor(ev) {
  if (ev.contact_id) return String(ev.contact_id);
  if (!ev.email || !hsToken()) return null;
  try {
    const f = (await hubspotByEmail([ev.email])).get(clean(ev.email).toLowerCase());
    if (!f) return null;
    await q(`UPDATE lead_alert_events SET contact_id = $2, phone = coalesce(nullif(phone, ''), $3) WHERE id = $1`, [ev.id, f.id, f.phone || null]);
    ev.contact_id = f.id;
    return f.id;
  } catch { return null; }
}

async function addFollowUp(ev, next, { outcome, user, parentId = null, now = Date.now() }) {
  const row = (await q(
    `INSERT INTO lead_alert_followups (event_id, parent_id, due_at, action, note, created_by, created_email)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [ev.id, parentId, next.at, next.action, next.note || null, user.name || null, clean(user.email).toLowerCase() || null]))[0];
  // Mirror it as a HubSpot task on the contact, owned by the advisor. A
  // HubSpot failure never loses the follow-up: it still lives (and pings) here.
  if (hsToken()) {
    try {
      const contactId = await contactIdFor(ev);
      if (!contactId) throw new Error("No HubSpot contact for this lead yet");
      const s = suggestNext(ev.type, Date.parse(iso(ev.occurred_at)), now);
      const taskId = await createHubspotTask({
        contactId, name: ev.name || ev.email, dueAt: next.at, action: next.action, note: next.note,
        outcome, label: s && s.action === next.action ? s.label : "", ownerEmail: user.email,
      });
      await q(`UPDATE lead_alert_followups SET hubspot_task_id = $2 WHERE id = $1`, [row.id, taskId]);
      row.hubspot_task_id = taskId;
    } catch (e) {
      console.warn("[lead-alerts] HubSpot task:", e.message);
      await q(`UPDATE lead_alert_followups SET hubspot_error = $2 WHERE id = $1`, [row.id, String(e.message).slice(0, 300)]);
      row.hubspot_error = e.message;
    }
  }
  return row;
}

// Every alert for the same person (same email; else just this one).
async function personEventIds(ev) {
  const email = clean(ev.email).toLowerCase();
  if (!email) return [ev.id];
  const rows = await q(`SELECT id FROM lead_alert_events WHERE lower(email) = $1 OR id = $2`, [email, ev.id]);
  return rows.map((r) => r.id);
}

// Closing a lead closes it for the person, not just the one alert.
async function closeEvent(id, reason) {
  const ev = (await q(`SELECT id, email FROM lead_alert_events WHERE id = $1`, [id]))[0];
  const ids = ev ? await personEventIds(ev) : [id];
  await q(`UPDATE lead_alert_events SET closed_reason = $2, closed_at = now() WHERE id = ANY($1::text[]) AND closed_reason IS NULL`, [ids, reason]);
}

async function finishTask(taskId) {
  if (!taskId || !hsToken()) return;
  try { await completeHubspotTask(taskId); } catch (e) { console.warn("[lead-alerts] complete task:", e.message); }
}

/** Mark open follow-ups for this person done (the contact just logged covers them). */
async function completeOpenFollowUps(eventIds, how, by) {
  const done = await q(`UPDATE lead_alert_followups SET done_at = now(), done_by = $3, done_how = $2
                         WHERE event_id = ANY($1::text[]) AND done_at IS NULL RETURNING hubspot_task_id`, [eventIds, how, by]);
  for (const d of done) await finishTask(d.hubspot_task_id);
}

/** Undo of "Contacted": drop the follow-up it created (and its HubSpot task), and unfold the alerts it closed with it. */
async function cancelFirstFollowUps(eventId) {
  await q(`UPDATE lead_alert_events SET handled_at = NULL, handled_by = NULL, handled_how = NULL, merged_into = NULL
            WHERE merged_into = $1`, [eventId]);
  const gone = await q(`UPDATE lead_alert_followups SET done_at = now(), done_how = $2
                         WHERE event_id = $1 AND parent_id IS NULL AND done_at IS NULL RETURNING hubspot_task_id`, [eventId, CANCELLED]);
  for (const g of gone) {
    if (!g.hubspot_task_id || !hsToken()) continue;
    try { await deleteHubspotTask(g.hubspot_task_id); } catch (e) { console.warn("[lead-alerts] delete task:", e.message); }
  }
}

/**
 * "Contacted" on an alert: what happened, plus the next follow-up or why
 * there isn't one. Works on an open alert and on one HubSpot already closed
 * (a logged Aircall call) that still needs its next follow-up.
 */
export async function logContact(eventId, input, user, now = Date.now()) {
  await ensureSchema();
  const v = validateContact(input, { now });
  const ev = (await q(`SELECT * FROM lead_alert_events WHERE id = $1`, [eventId]))[0];
  if (!ev) throw notFound();
  const by = user.name || user.email;
  const ids = await personEventIds(ev);
  await q(`UPDATE lead_alert_events SET handled_at = now(), handled_by = $2, handled_how = $3 WHERE id = $1 AND handled_at IS NULL`,
    [eventId, by, v.outcome]);
  // The same person's other open alerts (a lead ad, then the quiz 4 minutes
  // later) are covered by this one contact: close them into this alert.
  await q(`UPDATE lead_alert_events SET handled_at = now(), handled_by = $2, handled_how = $3, merged_into = $1
            WHERE id = ANY($4::text[]) AND id <> $1 AND handled_at IS NULL`, [eventId, by, v.outcome, ids]);
  await completeOpenFollowUps(ids, v.outcome, by);
  if (v.close) await closeEvent(eventId, v.close);
  else await q(`UPDATE lead_alert_events SET closed_reason = NULL, closed_at = NULL WHERE id = ANY($1::text[])`, [ids]);
  const fu = v.next ? await addFollowUp(ev, v.next, { outcome: v.outcome, user, now }) : null;
  const note = clean(input.note) || v.next?.note;
  if (note) await addNote(ev, note, user, { followupId: fu?.id || null });
  return { event: toClient((await q(`SELECT * FROM lead_alert_events WHERE id = $1`, [eventId]))[0]), followUp: fu ? followUpToClient(fu, ev) : null };
}

// ── notes ───────────────────────────────────────────────────────────────────
// Notes belong to the PERSON, not one alert: every card for them shows the
// whole history, and the AI overview reads it. Each is also written to the
// HubSpot contact as a note, so it lives on in the CRM.

export async function addNote(ev, body, user, { followupId = null } = {}) {
  await ensureSchema();
  const text = clean(body).slice(0, 4000);
  if (!text) throw Object.assign(new Error("Write a note first."), { status: 400 });
  const row = (await q(
    `INSERT INTO lead_alert_notes (person_key, event_id, followup_id, body, created_by, created_email)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [personKey(ev), ev.id, followupId, text, user.name || user.email || null, clean(user.email).toLowerCase() || null]))[0];
  if (hsToken()) {
    try {
      const contactId = await contactIdFor(ev);
      if (!contactId) throw new Error("No HubSpot contact for this lead yet");
      const r = await hsReq("POST", "/crm/v3/objects/notes", {
        properties: { hs_timestamp: new Date().toISOString(), hs_note_body: `${text}\n\n— ${user.name || user.email} via Lead Alerts` },
        associations: [{ to: { id: String(contactId) }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 202 }] }],
      });
      await q(`UPDATE lead_alert_notes SET hubspot_note_id = $2 WHERE id = $1`, [row.id, r?.id ? String(r.id) : null]);
      row.hubspot_note_id = r?.id || null;
    } catch (e) {
      console.warn("[lead-alerts] HubSpot note:", e.message);
      await q(`UPDATE lead_alert_notes SET hubspot_error = $2 WHERE id = $1`, [row.id, String(e.message).slice(0, 300)]);
      row.hubspot_error = e.message;
    }
  }
  return noteToClient(row);
}

export function noteToClient(n) {
  return { id: String(n.id), body: n.body, at: iso(n.created_at), by: n.created_by || "", inHubSpot: !!n.hubspot_note_id, hubspotError: n.hubspot_error || "" };
}

/** A note on its own ("Add note" on a card). */
export async function noteFor(eventId, body, user) {
  await ensureSchema();
  const ev = (await q(`SELECT * FROM lead_alert_events WHERE id = $1`, [eventId]))[0];
  if (!ev) throw notFound();
  return addNote(ev, body, user);
}

/** Every note for these people, newest first — including notes written on follow-ups before notes existed. */
export async function notesFor(keys, eventIds = []) {
  if (!keys.length) return new Map();
  const rows = await q(`SELECT * FROM lead_alert_notes WHERE person_key = ANY($1::text[]) ORDER BY created_at DESC`, [keys]);
  const legacy = eventIds.length ? await q(
    `SELECT f.id, f.note, f.created_at, f.created_by, e.email, e.contact_id, e.id AS eid FROM lead_alert_followups f
       JOIN lead_alert_events e ON e.id = f.event_id
      WHERE f.event_id = ANY($1::text[]) AND coalesce(f.note, '') <> '' AND f.done_how IS DISTINCT FROM 'Cancelled (undo)'
        AND NOT EXISTS (SELECT 1 FROM lead_alert_notes n WHERE n.followup_id = f.id)`, [eventIds]) : [];
  const m = new Map(keys.map((k) => [k, []]));
  for (const n of rows) m.get(n.person_key)?.push(noteToClient(n));
  for (const f of legacy) {
    const k = personKey({ id: f.eid, email: f.email, contact_id: f.contact_id });
    m.get(k)?.push({ id: `f${f.id}`, body: f.note, at: iso(f.created_at), by: f.created_by || "", inHubSpot: false, hubspotError: "" });
  }
  for (const list of m.values()) list.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return m;
}

/** A follow-up is done: what happened, then the next one (or close). */
export async function completeFollowUp(id, input, user, now = Date.now()) {
  await ensureSchema();
  const v = validateContact(input, { now });
  const by = user.name || user.email;
  const fu = (await q(`UPDATE lead_alert_followups SET done_at = now(), done_by = $2, done_how = $3
                        WHERE id = $1 AND done_at IS NULL RETURNING *`, [Number(id) || 0, by, v.outcome]))[0];
  if (!fu) {
    const cur = (await q(`SELECT done_at FROM lead_alert_followups WHERE id = $1`, [Number(id) || 0]))[0];
    if (!cur) throw notFound();
    throw Object.assign(new Error("That follow-up is already done."), { status: 409 });
  }
  await finishTask(fu.hubspot_task_id);
  const ev = (await q(`SELECT * FROM lead_alert_events WHERE id = $1`, [fu.event_id]))[0];
  if (v.close) await closeEvent(fu.event_id, v.close);
  const next = v.next ? await addFollowUp(ev, v.next, { outcome: v.outcome, user, parentId: fu.id, now }) : null;
  const note = clean(input.note) || v.next?.note;
  if (note) await addNote(ev, note, user, { followupId: next?.id || fu.id });
  return { followUp: next ? followUpToClient(next, ev) : null };
}

/**
 * Set the next follow-up (or close) for an alert that has none — e.g. HubSpot
 * closed it from a logged call, or its last follow-up was ticked off in HubSpot.
 */
export async function setFollowUp(eventId, input, user, now = Date.now()) {
  await ensureSchema();
  const v = validateContact(input, { now, needOutcome: false });
  const ev = (await q(`SELECT * FROM lead_alert_events WHERE id = $1`, [eventId]))[0];
  if (!ev) throw notFound();
  const ids = await personEventIds(ev);
  const open = await q(`SELECT 1 FROM lead_alert_followups WHERE event_id = ANY($1::text[]) AND done_at IS NULL`, [ids]);
  if (open.length) throw Object.assign(new Error("This lead already has a follow-up set."), { status: 409 });
  if (!ev.handled_at) {
    await q(`UPDATE lead_alert_events SET handled_at = now(), handled_by = $2, handled_how = 'Marked contacted' WHERE id = $1 AND handled_at IS NULL`,
      [eventId, user.name || user.email]);
  }
  const note = clean(input.note) || v.next?.note;
  if (v.close) {
    await closeEvent(eventId, v.close);
    if (note) await addNote(ev, note, user);
    return { followUp: null };
  }
  const fu = await addFollowUp(ev, v.next, { outcome: "", user, now });
  if (note) await addNote(ev, note, user, { followupId: fu.id });
  return { followUp: followUpToClient(fu, ev) };
}

export function followUpToClient(f, ev = {}) {
  return {
    id: String(f.id),
    eventId: f.event_id,
    dueAt: iso(f.due_at),
    action: f.action,
    note: f.note || "",
    createdAt: iso(f.created_at),
    createdBy: f.created_by || "",
    doneAt: iso(f.done_at),
    doneBy: f.done_by || "",
    doneHow: f.done_how || "",
    hubspotTask: !!f.hubspot_task_id,
    hubspotError: f.hubspot_error || "",
    name: ev.name || "",
    email: ev.email || "",
    phone: ev.phone || "",
    type: ev.type || "",
    label: (TYPES[ev.type] || {}).label || "",
    detail: ev.detail || "",
    hubspotUrl: hubspotUrl(ev.contact_id),
    occurredAt: iso(ev.occurred_at),
  };
}

/** Notification for follow-ups that just came due. */
export function buildFollowUpPush(list, badge) {
  if (list.length === 1) {
    const f = list[0];
    return {
      title: `Follow-up due: ${f.name || f.email || "a lead"}`,
      body: `${f.action}${f.note ? " — " + f.note : ""}`,
      tag: `fu-${f.id}`, url: `/lead-alerts/#fu-${f.id}`, badge, renotify: true,
    };
  }
  const names = list.slice(0, 4).map((f) => f.name || f.email).filter(Boolean);
  return {
    title: `${list.length} follow-ups due`,
    body: names.join(", ") + (list.length > names.length ? ` +${list.length - names.length} more` : ""),
    tag: `fu-batch-${Date.now()}`, url: "/lead-alerts/#followups", badge, renotify: true,
  };
}

/**
 * Push each follow-up once when it comes due, to the person who set it, only
 * inside their hours (one that came due overnight pings when they start).
 */
async function followUpPass(now, report) {
  const due = await q(
    `SELECT f.*, e.name, e.email FROM lead_alert_followups f JOIN lead_alert_events e ON e.id = f.event_id
      WHERE f.done_at IS NULL AND f.notified_at IS NULL AND ${UNMUTED("e")} AND f.due_at <= $1 AND greatest(f.due_at, e.muted_until) > $2
      ORDER BY f.due_at`, [new Date(now).toISOString(), new Date(now - 3 * 86_400_000).toISOString()]);
  if (!due.length) return;
  const byOwner = new Map();
  for (const f of due) {
    const k = clean(f.created_email).toLowerCase();
    if (!byOwner.has(k)) byOwner.set(k, []);
    byOwner.get(k).push(f);
  }
  const prefs = await loadPrefs([...byOwner.keys()].filter(Boolean));
  for (const [email, list] of byOwner) {
    const p = prefs.get(email);
    if (p && !isAvailable(p.schedule, p.tz, now)) continue;
    const claimed = await q(`UPDATE lead_alert_followups SET notified_at = now() WHERE id = ANY($1::bigint[]) AND notified_at IS NULL RETURNING id`,
      [list.map((f) => f.id)]);
    const ids = new Set(claimed.map((r) => String(r.id)));
    const mine = list.filter((f) => ids.has(String(f.id)));
    if (!mine.length) continue;
    await pushToAll((em, badge) => buildFollowUpPush(mine, badge), { onlyEmail: email || null, now });
    report.followUpsDue = (report.followUpsDue || 0) + mine.length;
  }
}

/** A follow-up whose HubSpot task was completed in HubSpot is done here too. */
async function taskSyncPass(report) {
  if (!hsToken()) return;
  const open = await q(`SELECT id, hubspot_task_id FROM lead_alert_followups
                         WHERE done_at IS NULL AND hubspot_task_id IS NOT NULL ORDER BY due_at LIMIT 100`);
  if (!open.length) return;
  const st = await hubspotTaskStatuses(open.map((o) => o.hubspot_task_id));
  for (const o of open) {
    if (st.get(String(o.hubspot_task_id)) !== "COMPLETED") continue;
    await q(`UPDATE lead_alert_followups SET done_at = now(), done_by = 'HubSpot', done_how = 'Task completed in HubSpot'
              WHERE id = $1 AND done_at IS NULL`, [o.id]);
    report.tasksCompleted = (report.tasksCompleted || 0) + 1;
  }
}

// Alerts handled before follow-ups existed don't ask for one.
async function followUpsSince() {
  const rows = await q(`SELECT value FROM lead_alert_state WHERE key = 'followups_since'`);
  if (rows[0]?.value?.at) return Date.parse(rows[0].value.at);
  const at = new Date().toISOString();
  await q(`INSERT INTO lead_alert_state (key, value) VALUES ('followups_since', $1::jsonb) ON CONFLICT (key) DO NOTHING`, [JSON.stringify({ at })]);
  const again = await q(`SELECT value FROM lead_alert_state WHERE key = 'followups_since'`);
  return Date.parse(again[0]?.value?.at || at);
}

export async function saveSubscription(email, roles, sub, ua) {
  await ensureSchema();
  if (!sub || typeof sub.endpoint !== "string" || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) {
    throw Object.assign(new Error("Invalid push subscription"), { status: 400 });
  }
  await q(`INSERT INTO lead_alert_subs (endpoint, email, roles, subscription, user_agent)
           VALUES ($1, $2, $3::jsonb, $4::jsonb, $5)
           ON CONFLICT (endpoint) DO UPDATE SET email = EXCLUDED.email, roles = EXCLUDED.roles,
             subscription = EXCLUDED.subscription, user_agent = EXCLUDED.user_agent, fail_count = 0`,
    [sub.endpoint, clean(email).toLowerCase(), JSON.stringify(roles || []), JSON.stringify(sub), clean(ua).slice(0, 300)]);
}

export async function removeSubscription(email, endpoint) {
  await ensureSchema();
  await q(`DELETE FROM lead_alert_subs WHERE endpoint = $1 AND email = $2`, [clean(endpoint), clean(email).toLowerCase()]);
}

export async function subscriptionsFor(email) {
  await ensureSchema();
  return q(`SELECT endpoint, user_agent, created_at, last_ok_at, fail_count FROM lead_alert_subs WHERE email = $1 ORDER BY created_at DESC`,
    [clean(email).toLowerCase()]);
}

export async function testPush(email) {
  await ensureSchema();
  const key = clean(email).toLowerCase();
  const subs = await q(`SELECT endpoint, subscription FROM lead_alert_subs WHERE email = $1`, [key]);
  const counts = await unseenCounts([key]);
  let sent = 0; const errors = [];
  for (const s of subs) {
    try {
      await sendPush(s.subscription, JSON.stringify({
        title: "Lead Alerts is working",
        body: "You'll get a notification like this for every new lead, application and quiz.",
        tag: "test", url: "/lead-alerts/", badge: counts.get(key) || 0,
      }));
      sent++;
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) await q(`DELETE FROM lead_alert_subs WHERE endpoint = $1`, [s.endpoint]);
      errors.push(e.statusCode ? `HTTP ${e.statusCode}` : e.message);
    }
  }
  return { sent, devices: subs.length, errors };
}

/** Times (epoch ms) of recent alerts, for the landing-page tile bubble. */
export async function recentAlertTimes(limit = 100, days = 45) {
  await ensureSchema();
  const rows = await q(`SELECT (extract(epoch FROM detected_at) * 1000)::bigint AS t FROM lead_alert_events e
                         WHERE ${UNMUTED("e")} AND detected_at > now() - interval '${Number(days)} days'
                         ORDER BY detected_at DESC LIMIT ${Number(limit)}`);
  return rows.map((r) => Number(r.t)).filter(Number.isFinite);
}

