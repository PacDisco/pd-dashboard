// netlify/functions/apply-forms.mjs
//
// API behind /apply-form/ — the editor for the online application served by
// the separate pd-apply site (apply.pacificdiscovery.org), plus the
// applications it collects. Both sites share this Neon database
// (MIGRATION-apply.sql): this function writes `apply_forms`; pd-apply reads
// the PUBLISHED copy and writes `applications`.
//
// Every route needs a verified Identity session with access to the Apply Form
// dashboard (see _shared/apply-form-access.mjs). Publishing needs a
// publishing role.
//
// Routes (GET ?action=…, POST JSON { action, … }):
//   GET  get                          → { form, user, lint }    (form = null until initialised)
//   POST init      { schema }         seed the form (only when none exists)
//   POST save      { rev, draft }     → { rev, lint } | 409 { conflict }
//   POST publish   { rev, note? }     → { publishedRev }
//   POST discard                      draft ← published
//   GET  versions                     → { versions }
//   POST restore   { versionId }      draft ← that version
//   GET  hubspot                      → { pdPrograms, contactProps, dealProps }
//   GET  referrals ?q=&type=          → { referrals, counts }   (?form=referral is the editor)
//   POST referral-resync { id }        re-run the HubSpot sync via pd-apply
//   POST referral-hubspot-setup        create the pd_referral* properties + "Referred by" association
//   GET  referral-links                → { settings, defaults, codes, referrals, totals }  (personal referral links)
//   GET  referral-activity ?days=30&kind=&code=  → { totals, sources, people, events }  what referrers have been doing
//   GET  referral-pages                → { pending, custom }  referrers' own invite pages (changes to approve, pages in use)
//   POST referral-page-review { code, decision: approve|reject, note }  via pd-apply (emails the referrer)
//   POST referral-page-reset  { code }     back to the standard page, via pd-apply
//   POST referral-page-lock   { code, locked }  stop / allow one person editing their page
//   POST referral-links-settings { settings }          reward amounts + wording (publish role)
//   POST referral-code-create { email, first, last, kind, org, commissionType, commissionValue, notes, send }  give someone a link by hand
//   POST referral-code-update { code, active }         turn a link off / on (admin/admissions)
//   POST referral-code-edit   { code, kind, org, first, last, commissionType, commissionValue, notes }  type, agency, commission override
//   POST referral-code-send   { code }                 email them their link via pd-apply (admin/admissions)
//   POST referral-reward      { id, status, note }     mark a reward paid / due / void (admin/admissions)
//   POST referral-links-sweep                          check every referred friend now, via pd-apply
//   POST referral-check       { email }                would this email qualify for a link? via pd-apply
//   POST referral-material-save   { id?, title, description, kinds[], mode, url, body, active }  add/edit a material (publish role)
//   POST referral-material-upload { fileName, mime, data (base64) }  → HubSpot File Manager → { url, size, fileId }
//   POST referral-material-delete { id }      remove from the list (the HubSpot file stays)
//   POST referral-material-order  { ids[] }   new order
//   POST referral-email-preview | -test | -send { subject, body, kinds[] }  emails to referrers, sent by pd-apply (admin/admissions)
//   POST referral-email-cancel | -run { id }
//   GET  quiz-programs                → { programs: [{ slug, name, status, url }] }  (program pages for the quiz result picker)
//   POST jotform-add { step, field }  create the question in the Jotform form → { qid, name }
//   GET  applications ?status=&q=&limit=
//   GET  application  ?id=            → full record (answers, sync)
//   POST resync    { id }             re-run Jotform/HubSpot sync via pd-apply
//   POST withdraw  { id, withdrawn }  hide/unhide an application from the portals
//   POST decide    { id, outcome, message?, refund? }  accept / decline via pd-apply (APPLY_DECISION_ROLES)
//   POST reminders { id, stop }       stop (true) or resume (false) fee reminders; resume also re-opens a closed one
//   GET  file      ?id=               stream an uploaded file from pd-apply
//   GET  terms                        → { draft, title, updatedAt, live, versions }
//   GET  terms-version ?v=            → { version, title, body, publishedAt, publishedBy, note }
//   POST terms-save    { body, title } save the draft
//   POST terms-publish { note? }       draft → new live version (publish role)
//   POST terms-import  { url? }        fetch the website terms page → draft text (not saved)
//
// Env: NETLIFY_DATABASE_URL, HUBSPOT_TOKEN, JOTFORM_API_KEY,
//      APPLY_SITE_URL (https://apply.pacificdiscovery.org), APPLY_SERVICE_KEY,
//      APPLY_FORM_PUBLISH_ROLES (optional)

import { neon } from "@neondatabase/serverless";
import { requireEditor, json } from "./_shared/apply-form-access.mjs";
import { lintSchema, allFields, FIELD_TYPES } from "../../apply-form/form-kit.mjs";
import { lintQuiz, QUIZ_FORM_ID } from "../../apply-form/quiz-kit.mjs";
import { checkResultPrograms, programUrl } from "../../apply-form/quiz-programs.mjs";
import { htmlToTerms, TERMS_DOC_ID } from "../../apply-form/terms-kit.mjs";
import { lintReferral, REFERRAL_FORM_ID, REFERRAL_PROPERTIES, DEFAULT_ASSOCIATION_LABEL } from "../../apply-form/referral-kit.mjs";
import { DEFAULT_SETTINGS as LINK_DEFAULTS, KIND_DEFAULTS as LINK_KIND_DEFAULTS, mergeSettings as mergeLinkSettings, cleanSettings as cleanLinkSettings, newCode, cleanCode, cleanKind, cleanCommission, NO_REWARD_KINDS } from "../../apply-form/referral-links-kit.mjs";

export const FORM_ID = "pd-application";
// ?form=quiz / ?form=referral (GET) or { form: "quiz" | "referral" } (POST)
// edits the gap-year quiz or the referral form instead of the application.
const formIdOf = (v) => (v === "quiz" ? QUIZ_FORM_ID : v === "referral" ? REFERRAL_FORM_ID : FORM_ID);
export const MAX_SCHEMA_BYTES = 768 * 1024;

let _sql;
function db() {
  if (!_sql) {
    const url = process.env.NETLIFY_DATABASE_URL;
    if (!url) throw new Error("NETLIFY_DATABASE_URL not configured");
    _sql = neon(url);
  }
  return _sql;
}
export function __setSql(fn) { _sql = fn; }

// ── validation (pure) ──────────────────────────────────────────────────────

export function checkSchema(s) {
  if (!s || typeof s !== "object" || Array.isArray(s)) return "The form must be an object.";
  const size = Buffer.byteLength(JSON.stringify(s), "utf8");
  if (size > MAX_SCHEMA_BYTES) return `The form is too large (${Math.round(size / 1024)} KB).`;
  if (!Array.isArray(s.steps) || !s.steps.find((x) => x.key === "step1") || !s.steps.find((x) => x.key === "step2")) return "The form needs both steps.";
  if (!Array.isArray(s.programs) || !Array.isArray(s.terms)) return "Programs and travel dates are missing.";
  for (const { field } of allFields(s)) {
    if (!FIELD_TYPES[field.type]) return `Unknown field type "${field.type}".`;
    for (const k of ["html", "help", "label"]) {
      if (/<\s*script|javascript:/i.test(String(field[k] || ""))) return `"${field.label || field.key}" contains a script — remove it.`;
    }
  }
  const fee = Number(s.settings?.appFee);
  const rate = Number(s.settings?.cardFeeRate);
  if (!(fee > 0 && fee < 10000)) return "The application fee must be between $1 and $9,999.";
  if (!(rate >= 0 && rate < 0.2)) return "The card fee must be between 0% and 20%.";
  if (s.settings?.meetingUrl && !/^https:\/\/([a-z0-9-]+\.)*hubspot\.com\//i.test(s.settings.meetingUrl)) return "The interview link must be a HubSpot meetings link (https://meetings.hubspot.com/…).";
  if (s.settings?.advisor?.url && !/^https:\/\/[^\s]+$/i.test(s.settings.advisor.url)) return "The advisor booking link must start with https://.";
  return null;
}

export function checkQuiz(s) {
  if (!s || typeof s !== "object" || Array.isArray(s) || s.kind !== "quiz") return "The quiz must be an object with kind \"quiz\".";
  const size = Buffer.byteLength(JSON.stringify(s), "utf8");
  if (size > MAX_SCHEMA_BYTES) return `The quiz is too large (${Math.round(size / 1024)} KB).`;
  if (!Array.isArray(s.steps) || !s.steps.find((x) => x.key === "quiz") || !s.steps.find((x) => x.key === "contact")) return "The quiz needs its questions and details pages.";
  if (!Array.isArray(s.archetypes)) return "The quiz results are missing.";
  for (const { field } of allFields(s)) {
    if (!FIELD_TYPES[field.type]) return `Unknown field type "${field.type}".`;
    for (const k of ["html", "help", "label"]) if (/<\s*script|javascript:/i.test(String(field[k] || ""))) return `"${field.label || field.key}" contains a script — remove it.`;
  }
  for (const a of s.archetypes) if (/<\s*script|javascript:/i.test(String(a.html || ""))) return `"${a.name}" contains a script — remove it.`;
  const progErr = checkResultPrograms(s.archetypes);
  if (progErr) return progErr;
  if (s.settings?.hubspotFormGuid && !/^[0-9a-f-]{36}$/i.test(s.settings.hubspotFormGuid)) return "The HubSpot form ID should look like 1a2b3c4d-…-… (36 characters).";
  return null;
}

export function checkReferral(s) {
  if (!s || typeof s !== "object" || Array.isArray(s) || s.kind !== "referral") return "The referral form must be an object with kind \"referral\".";
  const size = Buffer.byteLength(JSON.stringify(s), "utf8");
  if (size > MAX_SCHEMA_BYTES) return `The form is too large (${Math.round(size / 1024)} KB).`;
  if (!Array.isArray(s.steps) || !s.steps.find((x) => x.key === "referrer") || !s.steps.find((x) => x.key === "friend")) return "The referral form needs both of its pages.";
  for (const { field } of allFields(s)) {
    if (!FIELD_TYPES[field.type]) return `Unknown field type "${field.type}".`;
    for (const k of ["html", "help", "label"]) if (/<\s*script|javascript:/i.test(String(field[k] || ""))) return `"${field.label || field.key}" contains a script — remove it.`;
  }
  for (const k of ["introBody", "thanksBody"]) if (/<\s*script|javascript:/i.test(String(s.settings?.[k] || ""))) return "The intro or thank-you text contains a script — remove it.";
  if (s.settings?.hubspotFormGuid && !/^[0-9a-f-]{36}$/i.test(s.settings.hubspotFormGuid)) return "The HubSpot form ID should look like 1a2b3c4d-…-… (36 characters).";
  return null;
}

const lintFor = (id, s) => (id === QUIZ_FORM_ID ? lintQuiz(s) : id === REFERRAL_FORM_ID ? lintReferral(s) : lintSchema(s));
const checkFor = (id, s) => {
  if (id === QUIZ_FORM_ID) return checkQuiz(s);
  if (id === REFERRAL_FORM_ID) return checkReferral(s);
  const err = checkSchema(s);
  if (err) return err;
  if (s.settings?.hubspotFormGuid && !/^[0-9a-f-]{36}$/i.test(s.settings.hubspotFormGuid)) return "The HubSpot form ID should look like 1a2b3c4d-…-… (36 characters).";
  return null;
};
const errorsOf = (id, s) => lintFor(id, s).filter((x) => x.level === "error");

function shape(row) {
  if (!row) return null;
  return {
    draft: row.draft,
    draftRev: row.draft_rev,
    published: row.published ? true : false,
    publishedRev: row.published_rev,
    publishedAt: row.published_at,
    publishedBy: row.published_by,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
    changes: !row.published_rev || row.draft_rev > row.published_rev,
  };
}

async function loadRow(id = FORM_ID) {
  const rows = await db()`SELECT * FROM apply_forms WHERE id = ${id}`;
  return rows[0] || null;
}

// ── handler ────────────────────────────────────────────────────────────────

export default async (req, context, deps = {}) => {
  const user = await requireEditor(req, deps);
  if (user instanceof Response) return user;
  const url = new URL(req.url);
  try {
    if (req.method === "GET") {
      const action = url.searchParams.get("action") || "get";
      const fid = formIdOf(url.searchParams.get("form"));
      if (action === "get") {
        const row = await loadRow(fid);
        return json({ form: shape(row), user: { email: user.email, name: user.name, canPublish: user.canPublish, canDecide: canDecide(user) }, lint: row ? lintFor(fid, row.draft) : [], applySite: applySite() });
      }
      if (action === "versions") {
        const rows = await db()`SELECT id, kind, rev, note, created_at, created_by FROM apply_form_versions WHERE form_id = ${fid} ORDER BY created_at DESC LIMIT 50`;
        return json({ versions: rows });
      }
      if (action === "hubspot") return json(await hubspotMeta());
      if (action === "applications") return json(await listApplications(url));
      if (action === "application") return json(await getApplication(url.searchParams.get("id")));
      if (action === "file") return await proxyFile(url.searchParams.get("id"));
      if (action === "quiz-responses") return json(await listQuizResponses(url));
      if (action === "quiz-programs") return json(await listQuizPrograms());
      if (action === "referrals") return json(await listReferrals(url));
      if (action === "referral-links") return json(await referralLinks(url));
      if (action === "referral-activity") return json(await referralActivity(url));
      if (action === "referral-pages") return json(await referralPages());
      if (action === "email-metrics") return await applyGet("email-metrics", { since: url.searchParams.get("since") || "", until: url.searchParams.get("until") || "" });
      if (action === "email-history") return await applyGet("email-history", { id: url.searchParams.get("id") || "" });
      if (action === "terms") return json(await termsGet());
      if (action === "terms-version") return json(await termsVersion(url.searchParams.get("v")));
      return json({ error: "Unknown action" }, 400);
    }
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    let body;
    try { body = await req.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
    const fid = formIdOf(body.form);
    switch (body.action) {
      case "init": return await init(body, user, fid);
      case "save": return await save(body, user, fid);
      case "publish": return await publish(body, user, fid);
      case "discard": return await discard(user, fid);
      case "restore": return await restore(body, user, fid);
      case "quiz-resync": return await quizResync(body);
      case "quiz-email-test": return await quizEmail("email-test", { schema: body.draft, archetype: body.archetype, to: user.email, firstName: String(user.name || "").split(/\s+/)[0] || "", audience: body.audience === "parent" ? "parent" : "student" });
      case "quiz-email-resend": return await quizEmail("email-send", { id: body.id, audience: body.audience === "parent" ? "parent" : "student" });
      case "referral-resync": return await referralResync(body);
      case "referral-hubspot-setup": return await referralHubspotSetup(user);
      case "referral-links-settings": return await referralLinksSettings(body, user);
      case "referral-code-create": return await referralCodeCreate(body, user);
      case "referral-code-update": return await referralCodeUpdate(body, user);
      case "referral-code-edit": return await referralCodeEdit(body, user);
      case "referral-material-save": return await referralMaterialSave(body, user);
      case "referral-material-upload": return await referralMaterialUpload(body, user);
      case "referral-material-delete": return await referralMaterialDelete(body, user);
      case "referral-material-order": return await referralMaterialOrder(body, user);
      case "referral-page-review": return await referralLinkService("page-review", { code: body.code, decision: body.decision, note: body.note || "", by: user.actor || user.email }, user);
      case "referral-page-reset": return await referralLinkService("page-reset", { code: body.code, by: user.actor || user.email }, user);
      case "referral-page-lock": return await referralPageLock(body, user);
      case "referral-email-preview": return await referralLinkService("email-preview", emailDraft(body), user);
      case "referral-email-test": return await referralLinkService("email-test", { ...emailDraft(body), to: user.email }, user);
      case "referral-email-send": return await referralLinkService("email-send", { ...emailDraft(body), by: user.actor || user.email }, user);
      case "referral-email-cancel": return await referralLinkService("email-cancel", { id: body.id }, user);
      case "referral-email-run": return await referralLinkService("email-run", { id: body.id }, user);
      case "referral-code-send": return await referralLinkService("send-link", { code: body.code }, user);
      case "referral-reward": return await referralReward(body, user);
      case "referral-links-sweep": return await referralLinkService("sweep", {}, user);
      case "referral-check": return await referralLinkService("check", { email: body.email }, user);
      case "hubspot-form-create": return await hubspotFormCreate(body);
      case "jotform-add": return await jotformAdd(body);
      case "resync": return await resync(body);
      case "withdraw": return await withdraw(body, user);
      case "payment-retry": return await applyService("payment-retry", { id: body.id, item: body.item }, user);
      case "payments-pause": return await applyService("payments-pause", { id: body.id, paused: !!body.paused }, user);
      case "extend-discounts": return await applyService("extend-discounts", { id: body.id, days: body.days }, user);
      case "scholarship": return await applyService("scholarship", { id: body.id, on: !!body.on }, user);
      case "hubspot-lookup": return await applyService("hubspot-lookup", { email: body.email }, user);
      case "import": return await applyService("import", { email: body.email, dealId: body.dealId }, user);
      case "deposit-mark-paid": return await applyService("deposit-mark-paid", { id: body.id, amount: body.amount, reference: body.reference }, user);
      case "resend-acceptance": return await applyService("resend-acceptance", { id: body.id }, user);
      case "payment-mark-paid": return await applyService("payment-mark-paid", { id: body.id, item: body.item, reference: body.reference }, user);
      case "reminders": return await setReminders(body, user);
      case "decide": return await decideApplication(body, user);
      case "extend-hold": return await extendHold(body, user);
      case "terms-save": return await termsSave(body, user);
      case "terms-publish": return await termsPublish(body, user);
      case "terms-import": return await termsImport(body);
      default: return json({ error: "Unknown action" }, 400);
    }
  } catch (err) {
    console.error("[apply-forms]", err);
    return json({ error: err.publicMessage || err.message || "Server error" }, err.status || 500);
  }
};

async function init(body, user, fid = FORM_ID) {
  const err = checkFor(fid, body.schema);
  if (err) return json({ error: err }, 400);
  const rows = await db()`INSERT INTO apply_forms (id, draft, draft_rev, updated_by) VALUES (${fid}, ${JSON.stringify(body.schema)}, 1, ${user.actor})
    ON CONFLICT (id) DO NOTHING RETURNING *`;
  if (!rows[0]) return json({ error: "The form already exists — reload the page." }, 409);
  return json({ form: shape(rows[0]), lint: lintFor(fid, rows[0].draft) });
}

async function save(body, user, fid = FORM_ID) {
  const err = checkFor(fid, body.draft);
  if (err) return json({ error: err }, 400);
  const rev = Number(body.rev);
  const rows = await db()`UPDATE apply_forms SET draft = ${JSON.stringify(body.draft)}, draft_rev = draft_rev + 1,
      updated_at = now(), updated_by = ${user.actor}
    WHERE id = ${fid} AND draft_rev = ${rev} RETURNING draft_rev`;
  if (!rows[0]) {
    const cur = await loadRow(fid);
    return json({ error: "Someone else changed the form.", conflict: { rev: cur?.draft_rev, by: cur?.updated_by, at: cur?.updated_at } }, 409);
  }
  return json({ rev: rows[0].draft_rev, lint: lintFor(fid, body.draft) });
}

async function publish(body, user, fid = FORM_ID) {
  if (!user.canPublish) return json({ error: "You can edit the form but not publish it. Ask an admin or admissions lead." }, 403);
  const row = await loadRow(fid);
  if (!row) return json({ error: "Nothing to publish." }, 404);
  if (Number(body.rev) !== row.draft_rev) return json({ error: "The form changed since you loaded it — reload and try again.", conflict: { rev: row.draft_rev } }, 409);
  const errs = errorsOf(fid, row.draft);
  if (errs.length) return json({ error: `Fix these first: ${errs.map((e) => e.message).join(" ")}`, lint: errs }, 422);
  const note = String(body.note || "").slice(0, 300) || null;
  await db()`UPDATE apply_forms SET published = draft, published_rev = draft_rev, published_at = now(), published_by = ${user.actor} WHERE id = ${fid}`;
  await db()`INSERT INTO apply_form_versions (form_id, kind, rev, data, note, created_by) VALUES (${fid}, 'publish', ${row.draft_rev}, ${JSON.stringify(row.draft)}, ${note}, ${user.actor})`;
  return json({ publishedRev: row.draft_rev, note: "Live within about 30 seconds." });
}

async function discard(user, fid = FORM_ID) {
  const rows = await db()`UPDATE apply_forms SET draft = published, draft_rev = draft_rev + 1, updated_at = now(), updated_by = ${user.actor}
    WHERE id = ${fid} AND published IS NOT NULL RETURNING *`;
  if (!rows[0]) return json({ error: "There is no published version to go back to." }, 409);
  return json({ form: shape(rows[0]), lint: lintFor(fid, rows[0].draft) });
}

async function restore(body, user, fid = FORM_ID) {
  const v = (await db()`SELECT data, rev FROM apply_form_versions WHERE id = ${Number(body.versionId)} AND form_id = ${fid}`)[0];
  if (!v) return json({ error: "Version not found." }, 404);
  const rows = await db()`UPDATE apply_forms SET draft = ${JSON.stringify(v.data)}, draft_rev = draft_rev + 1, updated_at = now(), updated_by = ${user.actor}
    WHERE id = ${fid} RETURNING *`;
  await db()`INSERT INTO apply_form_versions (form_id, kind, rev, data, note, created_by) VALUES (${fid}, 'restore', ${rows[0].draft_rev}, ${JSON.stringify(v.data)}, ${`Restored version from rev ${v.rev}`}, ${user.actor})`;
  return json({ form: shape(rows[0]), lint: lintFor(fid, rows[0].draft) });
}

// ── HubSpot metadata (for the Programs table and field mapping) ────────────

let _hsMeta = null;
async function hubspotMeta() {
  if (_hsMeta && Date.now() - _hsMeta.at < 10 * 60 * 1000) return _hsMeta.data;
  const token = process.env.HUBSPOT_TOKEN;
  if (!token) return { pdPrograms: [], contactProps: [], dealProps: [], warning: "HUBSPOT_TOKEN is not set" };
  const get = async (p) => {
    const r = await fetch(`https://api.hubapi.com${p}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) throw new Error(`HubSpot ${p} → ${r.status}`);
    return r.json();
  };
  const [pd, contacts, deals] = await Promise.allSettled([
    get("/crm/v3/properties/deals/pd_program"),
    get("/crm/v3/properties/contacts"),
    get("/crm/v3/properties/deals"),
  ]);
  const writable = (r) => (r.status === "fulfilled" ? r.value.results || [] : [])
    .filter((p) => !p.modificationMetadata?.readOnlyValue && !p.calculated && !p.hidden)
    .map((p) => ({ name: p.name, label: p.label, type: p.type }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const data = {
    pdPrograms: pd.status === "fulfilled" ? (pd.value.options || []).filter((o) => !o.hidden).map((o) => ({ value: o.value, label: o.label })) : [],
    contactProps: writable(contacts),
    dealProps: writable(deals),
  };
  _hsMeta = { at: Date.now(), data };
  return data;
}

// ── Jotform: create a matching question while the mirror is on ─────────────

async function jotformAdd(body) {
  const key = process.env.JOTFORM_API_KEY;
  if (!key) return json({ error: "JOTFORM_API_KEY is not set" }, 500);
  const row = await loadRow();
  const formId = row?.draft?.settings?.jotform?.[body.step === "step1" ? "step1" : "step2"];
  if (!formId) return json({ error: "No Jotform form is set for that step." }, 400);
  const f = body.field || {};
  const type = FIELD_TYPES[f.type]?.jf;
  if (!type || f.type === "html") return json({ error: "That field type can't be created in Jotform." }, 400);
  const params = new URLSearchParams();
  params.append("question[type]", type);
  params.append("question[text]", String(f.label || f.key).slice(0, 500));
  params.append("question[name]", String(f.key).replace(/[^A-Za-z0-9]/g, "").slice(0, 40) || "field");
  params.append("question[required]", f.required ? "Yes" : "No");
  params.append("question[hidden]", "Yes"); // the field lives on pd-apply; in Jotform it only stores the answer
  if (Array.isArray(f.options) && f.options.length) params.append("question[options]", f.options.join("|"));
  const base = (process.env.JOTFORM_BASE_URL || "https://api.jotform.com").replace(/\/+$/, "");
  const r = await fetch(`${base}/form/${encodeURIComponent(formId)}/questions?apiKey=${encodeURIComponent(key)}`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: params.toString() });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data?.content?.qid) return json({ error: `Jotform said: ${data?.message || r.status}` }, 502);
  return json({ qid: String(data.content.qid), name: data.content.name || f.key, type });
}

// ── applications ───────────────────────────────────────────────────────────

// `reminders` is read through to_jsonb so the list still works before
// MIGRATION-reminders.sql has been run (it is simply null then).
const LIST_COLS = `id, email, first_name, last_name, program, term, status, step1_at, step2_at, interview_at, interview, paid_at,
  payment, hubspot_contact_id, hubspot_deal_id, jotform_step1_id, jotform_step2_id, sync, created_at, updated_at,
  to_jsonb(applications)->'reminders' AS reminders, to_jsonb(applications)->'decision' AS decision,
  to_jsonb(applications)->'enrolment' AS enrolment`;
const OUTCOME_SQL = `(to_jsonb(applications)->'decision'->>'outcome')`;
const DEPOSIT_SQL = `(to_jsonb(applications)->'enrolment'->'deposit'->>'status')`;
const CLOSED_SQL = `(paid_at IS NULL AND status <> 'withdrawn' AND COALESCE(to_jsonb(applications)->'reminders', '{}'::jsonb) ? 'closedAt')`;

async function listApplications(url) {
  const status = url.searchParams.get("status") || "";
  const q = String(url.searchParams.get("q") || "").trim().toLowerCase();
  const limit = Math.min(500, Math.max(1, parseInt(url.searchParams.get("limit") || "200", 10)));
  const like = `%${q.replace(/[%_]/g, "")}%`;
  const rows = await db().query(
    `SELECT ${LIST_COLS} FROM applications
      WHERE ($1 = '' OR status = $1
             OR ($1 = 'needs_interview' AND interview->>'fallback' = 'true' AND interview_at IS NULL AND status <> 'withdrawn')
             OR ($1 = 'closed' AND ${CLOSED_SQL})
             OR ($1 IN ('accepted', 'declined') AND ${OUTCOME_SQL} = $1)
             OR ($1 = 'deposit_paid' AND ${DEPOSIT_SQL} IN ('paid', 'processing')))
        -- withdrawn applications only show under the Withdrawn filter
        AND ($1 = 'withdrawn' OR status <> 'withdrawn')
        AND ($2 = '%%' OR lower(email) LIKE $2 OR lower(first_name || ' ' || last_name) LIKE $2 OR lower(program) LIKE $2)
      ORDER BY created_at DESC LIMIT $3`, [status, like, limit]);
  const counts = await db()`SELECT status, count(*)::int AS n FROM applications GROUP BY status`;
  const need = await db()`SELECT count(*)::int AS n FROM applications WHERE interview->>'fallback' = 'true' AND interview_at IS NULL AND status <> 'withdrawn'`;
  const closed = await db().query(`SELECT count(*)::int AS n FROM applications WHERE ${CLOSED_SQL}`);
  const decided = await db().query(`SELECT ${OUTCOME_SQL} AS o, count(*)::int AS n FROM applications WHERE ${OUTCOME_SQL} IS NOT NULL AND status <> 'withdrawn' GROUP BY 1`);
  const deposits = await db().query(`SELECT count(*)::int AS n FROM applications WHERE ${DEPOSIT_SQL} IN ('paid', 'processing') AND status <> 'withdrawn'`);
  return { applications: rows.map(summary), counts: { ...Object.fromEntries(counts.map((c) => [c.status, c.n])), needs_interview: need[0]?.n || 0, closed: closed[0]?.n || 0, ...Object.fromEntries(decided.map((d) => [d.o, d.n])), deposit_paid: deposits[0]?.n || 0 } };
}

export function syncHealth(sync) {
  const s = sync || {};
  const problems = Object.entries(s).filter(([, v]) => v && v.ok === false).map(([k, v]) => `${k}: ${v.error}`);
  return { ok: problems.length === 0, problems };
}

function summary(r) {
  return {
    id: r.id, email: r.email, name: `${r.first_name || ""} ${r.last_name || ""}`.trim(), program: r.program, term: r.term,
    status: r.status, createdAt: r.created_at, step2At: r.step2_at, interviewAt: r.interview_at, interview: r.interview,
    paidAt: r.paid_at, payment: r.payment, hubspotDealId: r.hubspot_deal_id, hubspotContactId: r.hubspot_contact_id,
    jotformStep1Id: r.jotform_step1_id, jotformStep2Id: r.jotform_step2_id, sync: syncHealth(r.sync), syncRaw: r.sync,
    reminders: reminderSummary(r.reminders),
    decision: r.decision && r.decision.outcome ? r.decision : null,
    enrolment: enrolmentSummary(r.enrolment),
  };
}

/** What the dashboard shows about the deposit and payment plan. Pure (tested). */
export function enrolmentSummary(e) {
  if (!e || typeof e !== "object" || (!e.offer && !e.deposit && !e.scholarship)) return null;
  return {
    // marked as a scholarship student: no plan discounts
    scholarship: e.scholarship || null,
    offer: e.offer || null,
    plan: e.choice?.plan || e.pending?.plan || null,
    method: e.choice?.method || null,
    termsVersion: e.choice?.termsVersion || null,
    deposit: e.deposit || null,
    schedule: Array.isArray(e.schedule) ? e.schedule : [],
    // chose on the acceptance page but hasn't finished paying at Stripe
    started: !e.deposit && e.pending ? { plan: e.pending.plan, method: e.pending.method, at: e.pending.at } : null,
    emails: e.emails || {},
    hubspot: e.hubspot || null,
    paused: e.paused || null,
    prepaid: e.prepaid || null,
    withdrawn: e.withdrawn || null,
    holdExpired: e.holdExpired || null,
    // the HubSpot deal's price changed after the deposit (remaining payments followed it)
    priceChanges: Array.isArray(e.priceChanges) ? e.priceChanges : [],
    // said they'd pay by bank transfer (wire) on the acceptance page
    wire: e.wire ? { plan: e.wire.plan, amount: e.wire.amount, reference: e.wire.reference, at: e.wire.at, emailed: !!e.wire.email?.to } : null,
  };
}

/** What the dashboard shows about application-fee reminders. Pure (tested). */
export function reminderSummary(rem) {
  if (!rem || typeof rem !== "object") return { sent: [], count: 0 };
  const sent = Object.entries(rem.sent || {})
    .filter(([, v]) => v && !v.pending)
    .map(([stage, v]) => ({ stage: Number(stage), at: v.at, to: v.to || [], hubspot: v.hubspot || null }))
    .sort((a, b) => a.stage - b.stage);
  return {
    sent, count: sent.length,
    skipped: rem.skipped || [],
    stopped: rem.stopped || null,
    closedAt: rem.closedAt || null,
    lastError: rem.lastError || null,
    start: startReminderSummary(rem.start),
  };
}

/** "Finish your application" emails (started, full application not sent). Pure (tested). */
export function startReminderSummary(s) {
  if (!s || typeof s !== "object") return { sent: [], count: 0 };
  const sent = Object.entries(s.sent || {})
    .filter(([, v]) => v && !v.pending)
    .map(([stage, v]) => ({ stage: Number(stage), at: v.at, to: v.to || [], hubspot: v.hubspot || null }))
    .sort((a, b) => a.stage - b.stage);
  return { sent, count: sent.length, closedAt: s.closedAt || null, lastError: s.lastError || null };
}

async function getApplication(id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ""))) throw Object.assign(new Error("Not found"), { status: 404 });
  const [row] = await db().query(`SELECT ${LIST_COLS}, answers, attribution FROM applications WHERE id = $1`, [id]);
  if (!row) throw Object.assign(new Error("Not found"), { status: 404 });
  const files = await db()`SELECT id, field_key, filename, content_type, size FROM apply_files WHERE application_id = ${id}`;
  return { application: { ...summary(row), answers: row.answers, attribution: row.attribution, files } };
}

function applySite() {
  return (process.env.APPLY_SITE_URL || "").replace(/\/+$/, "") || null;
}

/** Read-only GET from pd-apply's service API (email metrics, an applicant's emails). */
async function applyGet(route, params) {
  const site = applySite();
  if (!site || !process.env.APPLY_SERVICE_KEY) return json({ error: "Set APPLY_SITE_URL and APPLY_SERVICE_KEY on the dashboard site." }, 500);
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v));
  const r = await fetch(`${site}/api/service/${route}${qs.toString() ? `?${qs}` : ""}`, { headers: { "x-apply-key": process.env.APPLY_SERVICE_KEY } });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) return json({ error: data.error || `pd-apply returned ${r.status}` }, 502);
  return json(data);
}

async function resync({ id }) {
  const site = applySite();
  if (!site || !process.env.APPLY_SERVICE_KEY) return json({ error: "Set APPLY_SITE_URL and APPLY_SERVICE_KEY on the dashboard site." }, 500);
  const r = await fetch(`${site}/api/service/resync`, { method: "POST", headers: { "Content-Type": "application/json", "x-apply-key": process.env.APPLY_SERVICE_KEY }, body: JSON.stringify({ id }) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) return json({ error: data.error || `pd-apply returned ${r.status}` }, 502);
  return json({ ok: true, result: data.result, fromDeal: data.fromDeal || null, application: data.app ? summary(data.app) : null });
}

/** Who may accept / decline. Default: admins and admissions. */
export function canDecide(user) {
  const allowed = (process.env.APPLY_DECISION_ROLES || "admin,admissions").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  return (user?.roles || []).some((r) => allowed.includes(String(r).toLowerCase()));
}

async function decideApplication({ id, outcome, message, refund }, user) {
  if (!canDecide(user)) return json({ error: "Accepting or declining needs the admin or admissions role." }, 403);
  const site = applySite();
  if (!site || !process.env.APPLY_SERVICE_KEY) return json({ error: "Set APPLY_SITE_URL and APPLY_SERVICE_KEY on the dashboard site." }, 500);
  const r = await fetch(`${site}/api/service/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-apply-key": process.env.APPLY_SERVICE_KEY },
    body: JSON.stringify({ id, outcome, message, refund, by: user.actor || user.name || user.email }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) return json({ error: data.error || `pd-apply returned ${r.status}` }, r.status === 409 ? 409 : 502);
  return json({ ok: true, decision: data.decision });
}

/** Proxy an admissions action to pd-apply's service API (it holds Stripe + HubSpot). */
async function applyService(route, payload, user) {
  if (!canDecide(user)) return json({ error: "This needs the admin or admissions role." }, 403);
  const site = applySite();
  if (!site || !process.env.APPLY_SERVICE_KEY) return json({ error: "Set APPLY_SITE_URL and APPLY_SERVICE_KEY on the dashboard site." }, 500);
  const r = await fetch(`${site}/api/service/${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-apply-key": process.env.APPLY_SERVICE_KEY },
    body: JSON.stringify({ ...payload, by: user.actor || user.name || user.email }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) return json({ error: data.error || `pd-apply returned ${r.status}` }, r.status === 409 ? 409 : 502);
  return json({ ok: true, ...data });
}

async function extendHold({ id, days }, user) {
  if (!canDecide(user)) return json({ error: "Extending a hold needs the admin or admissions role." }, 403);
  const site = applySite();
  if (!site || !process.env.APPLY_SERVICE_KEY) return json({ error: "Set APPLY_SITE_URL and APPLY_SERVICE_KEY on the dashboard site." }, 500);
  const r = await fetch(`${site}/api/service/extend-hold`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-apply-key": process.env.APPLY_SERVICE_KEY },
    body: JSON.stringify({ id, days, by: user.actor || user.name || user.email }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) return json({ error: data.error || `pd-apply returned ${r.status}` }, r.status === 409 ? 409 : 502);
  return json({ ok: true, decision: data.decision });
}

async function withdraw({ id, withdrawn, reason }, user) {
  // After the deposit, withdrawing cancels the payment plan and the deal in
  // HubSpot — that's done by pd-apply.
  if (withdrawn) {
    const [row] = await db().query(`SELECT to_jsonb(applications)->'enrolment'->'deposit'->>'status' AS dep FROM applications WHERE id = $1`, [id]);
    if (["paid", "processing"].includes(row?.dep)) {
      const out = await applyService("withdraw", { id, reason }, user);
      if (out.status !== 200) return out;
      const rows = await db().query(`SELECT ${LIST_COLS} FROM applications WHERE id = $1`, [id]);
      return json({ application: summary(rows[0]), withdraw: (await out.json()) });
    }
  }
  // Restoring forgets the "deal closed" record so withdrawing again closes it again.
  // (The deal itself stays closed in HubSpot — move it back there if needed.)
  const rows = await db().query(
    `UPDATE applications SET status = CASE WHEN $2 THEN 'withdrawn'
        WHEN paid_at IS NOT NULL THEN 'paid' WHEN interview_at IS NOT NULL THEN 'interview' WHEN step2_at IS NOT NULL THEN 'step2' ELSE 'step1' END,
      sync = CASE WHEN $2 THEN sync ELSE COALESCE(sync, '{}'::jsonb) - 'hsLost' END,
      updated_at = now() WHERE id = $1 RETURNING ${LIST_COLS}`, [id, !!withdrawn]);
  if (!rows[0]) return json({ error: "Not found" }, 404);
  // Close the HubSpot deal (Closed Lost) now rather than at pd-apply's next hourly run.
  // Best effort: if this fails, the hourly run does it.
  if (withdrawn && applySite() && process.env.APPLY_SERVICE_KEY) {
    try {
      const r = await fetch(`${applySite()}/api/service/close-withdrawn`, {
        method: "POST", headers: { "Content-Type": "application/json", "x-apply-key": process.env.APPLY_SERVICE_KEY }, body: JSON.stringify({ id }),
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok) {
        const [fresh] = await db().query(`SELECT ${LIST_COLS} FROM applications WHERE id = $1`, [id]);
        return json({ application: summary(fresh || rows[0]), deal: data.result || null });
      }
    } catch { /* hourly run will close it */ }
  }
  return json({ application: summary(rows[0]) });
}

// Stop / resume application-fee reminders for one application. Resuming also
// re-opens an application that was marked closed.
async function setReminders({ id, stop }, user) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ""))) return json({ error: "Not found" }, 404);
  let rows;
  try {
    rows = stop
      ? await db().query(`UPDATE applications SET reminders = reminders || jsonb_build_object('stopped', jsonb_build_object('at', now(), 'by', $2::text)), updated_at = now() WHERE id = $1 RETURNING ${LIST_COLS}`, [id, user.actor || user.email || "dashboard"])
      : await db().query(`UPDATE applications SET reminders = reminders - 'stopped' - 'closedAt', updated_at = now() WHERE id = $1 RETURNING ${LIST_COLS}`, [id]);
  } catch (err) {
    if (/reminders/.test(err.message)) return json({ error: "Run MIGRATION-reminders.sql in the Neon SQL editor first." }, 500);
    throw err;
  }
  if (!rows[0]) return json({ error: "Not found" }, 404);
  return json({ application: summary(rows[0]) });
}

async function proxyFile(id) {
  const site = applySite();
  if (!site || !process.env.APPLY_SERVICE_KEY) return json({ error: "Set APPLY_SITE_URL and APPLY_SERVICE_KEY." }, 500);
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ""))) return json({ error: "Not found" }, 404);
  const r = await fetch(`${site}/api/file/${id}`, { headers: { "x-apply-key": process.env.APPLY_SERVICE_KEY } });
  if (!r.ok) return json({ error: `File unavailable (${r.status})` }, r.status);
  return new Response(r.body, { headers: { "Content-Type": r.headers.get("content-type") || "application/octet-stream", "Content-Disposition": r.headers.get("content-disposition") || "inline", "Cache-Control": "private, max-age=300" } });
}

// ── programs for quiz results ──────────────────────────────────────────────
// The program pages (program-pages.mjs, same Neon DB) the quiz editor offers
// in each result's program picker. Read-only, names + slugs + status only, so
// Apply Form editors don't need access to the Program Pages dashboard.

export async function listQuizPrograms() {
  let rows;
  try {
    rows = await db()`SELECT slug, name, draft_rev, published_rev, archived_at FROM program_pages WHERE archived_at IS NULL ORDER BY name`;
  } catch (err) {
    if (/program_pages/.test(err.message)) return { programs: [], warning: "Program Pages isn't set up yet (no program_pages table)." };
    throw err;
  }
  return {
    programs: rows.map((r) => ({
      slug: r.slug,
      name: r.name,
      status: !r.published_rev ? "draft" : r.draft_rev > r.published_rev ? "changes" : "live",
      url: programUrl(r.slug),
    })),
  };
}

// ── quiz responses ─────────────────────────────────────────────────────────

async function listQuizResponses(url) {
  const q = String(url.searchParams.get("q") || "").trim().toLowerCase();
  const like = `%${q.replace(/[%_]/g, "")}%`;
  const limit = Math.min(500, Math.max(1, parseInt(url.searchParams.get("limit") || "200", 10)));
  let rows;
  try {
    rows = await db().query(
      `SELECT id, email, first_name, last_name, phone, archetype, scores, answers, attribution, hubspot_contact_id, sync, created_at
         FROM quiz_responses
        WHERE ($1 = '%%' OR lower(email) LIKE $1 OR lower(coalesce(first_name,'') || ' ' || coalesce(last_name,'')) LIKE $1)
        ORDER BY created_at DESC LIMIT $2`, [like, limit]);
  } catch (err) {
    if (/quiz_responses/.test(err.message)) return { responses: [], warning: "Run MIGRATION-quiz.sql in Neon to create the quiz_responses table." };
    throw err;
  }
  const counts = await db()`SELECT archetype, count(*)::int AS n FROM quiz_responses GROUP BY archetype`;
  return { responses: rows, counts: Object.fromEntries(counts.map((c) => [c.archetype, c.n])) };
}

/** Result email actions, carried out by pd-apply (it holds the mailbox): a test copy of the draft, or "send again". */
async function quizEmail(route, payload) {
  const site = applySite();
  if (!site || !process.env.APPLY_SERVICE_KEY) return json({ error: "Set APPLY_SITE_URL and APPLY_SERVICE_KEY on the dashboard site." }, 500);
  if (route === "email-test" && (!payload.schema || payload.schema.kind !== "quiz")) return json({ error: "Send the quiz draft." }, 400);
  if (route === "email-send" && !/^[0-9a-f-]{36}$/i.test(String(payload.id || ""))) return json({ error: "Unknown response." }, 400);
  const r = await fetch(`${site}/api/quiz/${route}`, { method: "POST", headers: { "Content-Type": "application/json", "x-apply-key": process.env.APPLY_SERVICE_KEY }, body: JSON.stringify(payload) });
  const data = await r.json().catch(() => ({}));
  if (r.status === 404) return json({ error: "The apply site doesn't have the result email yet — upload the pd-application-flow changes first." }, 502);
  if (!r.ok) return json({ error: data.error || `pd-apply returned ${r.status}` }, r.status === 422 || r.status === 409 ? r.status : 502);
  if (route === "email-send") {
    const [row] = await db().query(`SELECT sync FROM quiz_responses WHERE id = $1`, [payload.id]);
    return json({ ok: true, ...data, sync: row?.sync || null });
  }
  return json({ ok: true, ...data });
}

async function quizResync({ id }) {
  const site = applySite();
  if (!site || !process.env.APPLY_SERVICE_KEY) return json({ error: "Set APPLY_SITE_URL and APPLY_SERVICE_KEY on the dashboard site." }, 500);
  const r = await fetch(`${site}/api/quiz/resync`, { method: "POST", headers: { "Content-Type": "application/json", "x-apply-key": process.env.APPLY_SERVICE_KEY }, body: JSON.stringify({ id, force: true }) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) return json({ error: data.error || `pd-apply returned ${r.status}` }, 502);
  const [row] = await db().query(`SELECT id, email, first_name, last_name, archetype, hubspot_contact_id, sync, created_at FROM quiz_responses WHERE id = $1`, [id]);
  return json({ ok: true, result: data.result, response: row || null });
}

// ── referrals ──────────────────────────────────────────────────────────────

export async function listReferrals(url) {
  const q = String(url.searchParams.get("q") || "").trim().toLowerCase();
  const like = `%${q.replace(/[%_]/g, "")}%`;
  const type = String(url.searchParams.get("type") || "");
  const limit = Math.min(500, Math.max(1, parseInt(url.searchParams.get("limit") || "200", 10)));
  let rows;
  try {
    rows = await db().query(
      `SELECT id, referrer_type, referrer_email, referrer_first_name, referrer_last_name,
              referred_email, referred_first_name, referred_last_name, answers, attribution,
              referrer_contact_id, referred_contact_id, referred_existed, sync, created_at
         FROM referrals
        WHERE ($1 = '%%' OR lower(referrer_email) LIKE $1 OR lower(referred_email) LIKE $1
               OR lower(coalesce(referrer_first_name,'') || ' ' || coalesce(referrer_last_name,'')) LIKE $1
               OR lower(coalesce(referred_first_name,'') || ' ' || coalesce(referred_last_name,'')) LIKE $1)
          AND ($2 = '' OR referrer_type = $2)
        ORDER BY created_at DESC LIMIT $3`, [like, type, limit]);
  } catch (err) {
    if (/referrals/.test(err.message)) return { referrals: [], counts: {}, warning: "Run MIGRATION-referral.sql in Neon to create the referrals table." };
    throw err;
  }
  const counts = await db()`SELECT coalesce(referrer_type, '') AS t, count(*)::int AS n FROM referrals GROUP BY 1`;
  return { referrals: rows, counts: Object.fromEntries(counts.map((c) => [c.t, c.n])) };
}

async function referralResync({ id }) {
  const site = applySite();
  if (!site || !process.env.APPLY_SERVICE_KEY) return json({ error: "Set APPLY_SITE_URL and APPLY_SERVICE_KEY on the dashboard site." }, 500);
  const r = await fetch(`${site}/api/referral/resync`, { method: "POST", headers: { "Content-Type": "application/json", "x-apply-key": process.env.APPLY_SERVICE_KEY }, body: JSON.stringify({ id, force: true }) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) return json({ error: data.error || `pd-apply returned ${r.status}` }, 502);
  const [row] = await db().query(`SELECT id, referrer_contact_id, referred_contact_id, sync FROM referrals WHERE id = $1`, [id]);
  return json({ ok: true, result: data.result, referral: row || null });
}

// ── personal referral links (MIGRATION-referral-links.sql; pd-apply /referrals, /r/<code>) ──

const MIGRATION_HINT = "Run MIGRATION-referral-links.sql in Neon to set up referral links.";
const missingTable = (err) => /referral_codes|referral_settings|referral_logins|column .* does not exist/.test(String(err?.message || ""));

/** Everything the "Referral links" tab shows. */
export async function referralLinks(url) {
  const q = String(url?.searchParams?.get("q") || "").trim().toLowerCase();
  const like = `%${q.replace(/[%_]/g, "")}%`;
  let saved; let codes; let referrals;
  try {
    saved = (await db()`SELECT settings, updated_at, updated_by FROM referral_settings WHERE id = 'pd'`)[0] || null;
    codes = await db().query(
      `SELECT c.code, c.email, c.first_name, c.last_name, c.hubspot_contact_id, c.basis, c.created_by, c.active, c.clicks,
              c.referrer_kind, c.org_name, c.commission_type, c.commission_value, c.notes, c.email_opt_out,
              c.last_click_at, c.last_login_at, c.created_at,
              count(r.id) FILTER (WHERE r.stage IS DISTINCT FROM 'duplicate')::int AS referred,
              count(r.id) FILTER (WHERE r.stage IN ('enrolled', 'paid in full'))::int AS enrolled,
              coalesce(sum(r.reward_amount) FILTER (WHERE r.reward_status = 'paid'), 0)::float AS paid
         FROM referral_codes c LEFT JOIN referrals r ON r.source = 'link' AND r.ref_code = c.code
        WHERE ($1 = '%%' OR lower(c.email) LIKE $1 OR c.code LIKE $1 OR lower(coalesce(c.org_name,'')) LIKE $1 OR lower(coalesce(c.first_name,'') || ' ' || coalesce(c.last_name,'')) LIKE $1)
        GROUP BY c.code ORDER BY max(r.created_at) DESC NULLS LAST, c.created_at DESC LIMIT 500`, [like]);
    referrals = await db().query(
      `SELECT id, ref_code, referrer_email, referrer_first_name, referrer_last_name, referred_email, referred_first_name, referred_last_name,
              referred_contact_id, referrer_contact_id, referred_existed, application_id, quiz_response_id, stage, stage_at,
              reward_status, reward_amount, friend_discount, reward_due_at, reward_paid_at, reward_paid_by, reward_note, sync, created_at,
              referrer_kind, reward_basis
         FROM referrals WHERE source = 'link'
          AND ($1 = '%%' OR lower(referred_email) LIKE $1 OR lower(referrer_email) LIKE $1 OR ref_code LIKE $1
               OR lower(coalesce(referred_first_name,'') || ' ' || coalesce(referred_last_name,'')) LIKE $1)
        ORDER BY (reward_status = 'due') DESC, created_at DESC LIMIT 500`, [like]);
  } catch (err) {
    if (missingTable(err)) return { warning: MIGRATION_HINT, settings: mergeLinkSettings({}), defaults: LINK_DEFAULTS, kindDefaults: LINK_KIND_DEFAULTS, codes: [], referrals: [], totals: {} };
    throw err;
  }
  const totals = (await db().query(
    `SELECT (SELECT count(*)::int FROM referral_codes WHERE active) AS links,
            (SELECT coalesce(sum(clicks), 0)::int FROM referral_codes) AS clicks,
            count(*) FILTER (WHERE stage IS DISTINCT FROM 'duplicate')::int AS referred,
            count(*) FILTER (WHERE stage IN ('applied', 'application complete', 'enrolled', 'paid in full'))::int AS applied,
            count(*) FILTER (WHERE stage IN ('enrolled', 'paid in full'))::int AS enrolled,
            count(*) FILTER (WHERE stage = 'paid in full')::int AS paid_full,
            count(*) FILTER (WHERE reward_status = 'due')::int AS due,
            coalesce(sum(reward_amount) FILTER (WHERE reward_status = 'due'), 0)::float AS due_amount,
            coalesce(sum(reward_amount) FILTER (WHERE reward_status = 'paid'), 0)::float AS paid_amount
       FROM referrals WHERE source = 'link'`))[0];
  return { settings: mergeLinkSettings(saved?.settings || {}), saved: saved?.settings || {}, updatedAt: saved?.updated_at || null, updatedBy: saved?.updated_by || null,
    defaults: LINK_DEFAULTS, kindDefaults: LINK_KIND_DEFAULTS, codes, referrals, totals, applySite: applySite(), materials: await listMaterials(), emails: await listEmails(), pagesPending: await pagesPending() };
}

export async function referralLinksSettings(body, user) {
  if (!user?.canPublish) return json({ error: "Only a publisher (admin or admissions lead) can change the referral rewards." }, 403);
  const { settings, errors } = cleanLinkSettings(body.settings || {});
  if (Object.keys(errors).length) return json({ error: Object.values(errors)[0], errors }, 422);
  try {
    const rows = await db().query(
      `INSERT INTO referral_settings (id, settings, updated_at, updated_by) VALUES ('pd', $1, now(), $2)
       ON CONFLICT (id) DO UPDATE SET settings = $1, updated_at = now(), updated_by = $2 RETURNING settings, updated_at`,
      [JSON.stringify(settings), user.actor || user.email]);
    return json({ ok: true, settings: mergeLinkSettings(rows[0].settings), saved: rows[0].settings, updatedAt: rows[0].updated_at });
  } catch (err) { if (missingTable(err)) return json({ error: MIGRATION_HINT }, 500); throw err; }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** Give someone a link by hand (an alum under another email, a student the check can't see). */
export async function referralCodeCreate(body, user) {
  if (!canDecide(user)) return json({ error: "Adding referral links needs the admin or admissions role." }, 403);
  const email = String(body.email || "").trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return json({ error: "Enter a valid email address." }, 422);
  const first = String(body.first || "").trim().slice(0, 80);
  const last = String(body.last || "").trim().slice(0, 80);
  const kind = cleanKind(body.kind);
  const org = String(body.org || "").trim().slice(0, 120) || null;
  const notes = String(body.notes || "").trim().slice(0, 500) || null;
  const com = NO_REWARD_KINDS.includes(kind) ? { type: null, value: null } : cleanCommission(body.commissionType, body.commissionValue);
  if (com.error) return json({ error: com.error }, 422);
  const have = (await db().query(`SELECT * FROM referral_codes WHERE lower(email) = $1`, [email]))[0];
  let row = have;
  if (have && !have.active) row = (await db().query(`UPDATE referral_codes SET active = true WHERE code = $1 RETURNING *`, [have.code]))[0];
  for (let i = 0; !row && i < 6; i++) {
    row = (await db().query(
      `INSERT INTO referral_codes (code, email, first_name, last_name, basis, created_by, referrer_kind, org_name, commission_type, commission_value, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT DO NOTHING RETURNING *`,
      [newCode(first || org), email, first || null, last || null, `Added by ${user.actor || user.email}`, user.actor || user.email, kind, org, com.type, com.value, notes]))[0];
    if (!row) row = (await db().query(`SELECT * FROM referral_codes WHERE lower(email) = $1`, [email]))[0];
  }
  if (!row) return json({ error: "Couldn't create a code. Try again." }, 500);
  let sent = null;
  if (body.send) {
    const r = await referralLinkService("send-link", { code: row.code }, user);
    sent = r.status === 200 ? "sent" : (await r.json().catch(() => ({}))).error || "not sent";
  }
  return json({ ok: true, code: row, existed: !!have, sent });
}

/** Change a referrer's type, agency, name or commission override. */
export async function referralCodeEdit(body, user) {
  if (!canDecide(user)) return json({ error: "This needs the admin or admissions role." }, 403);
  const code = cleanCode(body.code);
  const com = NO_REWARD_KINDS.includes(cleanKind(body.kind)) ? { type: null, value: null } : cleanCommission(body.commissionType, body.commissionValue);
  if (com.error) return json({ error: com.error }, 422);
  const rows = await db().query(
    `UPDATE referral_codes SET referrer_kind = $2, org_name = $3, first_name = COALESCE($4, first_name), last_name = COALESCE($5, last_name),
        commission_type = $6, commission_value = $7, notes = $8 WHERE code = $1 RETURNING *`,
    [code, cleanKind(body.kind), String(body.org || "").trim().slice(0, 120) || null, String(body.first || "").trim() || null,
      String(body.last || "").trim() || null, com.type, com.value, String(body.notes || "").trim().slice(0, 500) || null]);
  if (!rows[0]) return json({ error: "Unknown code." }, 404);
  // Friends still in progress pick up the type (rewards already due keep their amount).
  await db().query(`UPDATE referrals SET referrer_kind = $2 WHERE source = 'link' AND ref_code = $1 AND reward_status = 'none'`, [code, rows[0].referrer_kind]);
  return json({ ok: true, code: rows[0] });
}

export async function referralCodeUpdate(body, user) {
  if (!canDecide(user)) return json({ error: "This needs the admin or admissions role." }, 403);
  const code = cleanCode(body.code);
  const rows = await db().query(`UPDATE referral_codes SET active = $2 WHERE code = $1 RETURNING code, active`, [code, !!body.active]);
  if (!rows[0]) return json({ error: "Unknown code." }, 404);
  if (!body.active) await db().query(`DELETE FROM referral_logins WHERE code = $1`, [code]); // signs them out everywhere
  return json({ ok: true, ...rows[0] });
}

const REWARD_STATUSES = ["none", "due", "paid", "void"];
/** Mark a reward paid (or back to due, or void with a reason). Payment itself happens outside the dashboard. */
export async function referralReward(body, user) {
  if (!canDecide(user)) return json({ error: "Marking rewards needs the admin or admissions role." }, 403);
  const status = String(body.status || "");
  if (!REWARD_STATUSES.includes(status)) return json({ error: "Unknown reward status." }, 422);
  const note = String(body.note || "").trim().slice(0, 500);
  if (status === "void" && !note) return json({ error: "Say why the reward won't be paid." }, 422);
  const amount = body.amount === undefined || body.amount === "" ? null : Number(body.amount);
  if (amount !== null && (!Number.isFinite(amount) || amount < 0 || amount > 20000)) return json({ error: "Enter an amount between 0 and 20,000." }, 422);
  const by = user.actor || user.email;
  const rows = await db().query(
    `UPDATE referrals SET reward_status = $2,
        reward_paid_at = CASE WHEN $2 = 'paid' THEN now() ELSE NULL END,
        reward_paid_by = CASE WHEN $2 = 'paid' THEN $3 ELSE NULL END,
        reward_due_at  = CASE WHEN $2 = 'due' THEN COALESCE(reward_due_at, now()) ELSE reward_due_at END,
        reward_amount  = COALESCE($5::numeric, reward_amount),
        reward_note    = CASE WHEN $4 <> '' THEN $4 ELSE reward_note END
      WHERE id = $1 AND source = 'link' RETURNING id, reward_status, reward_amount, reward_paid_at, reward_paid_by, reward_note`,
    [body.id, status, by, note, amount]);
  if (!rows[0]) return json({ error: "Referral not found." }, 404);
  if (status === "paid") {
    await db().query(`INSERT INTO referral_events (code, type, detail) SELECT ref_code, 'reward_paid', jsonb_build_object('amount', reward_amount, 'by', $2::text) FROM referrals WHERE id = $1`, [body.id, by]).catch(() => {});
  }
  return json({ ok: true, referral: rows[0] });
}

async function referralLinkService(route, payload, user) {
  if (!canDecide(user)) return json({ error: "This needs the admin or admissions role." }, 403);
  const site = applySite();
  if (!site || !process.env.APPLY_SERVICE_KEY) return json({ error: "Set APPLY_SITE_URL and APPLY_SERVICE_KEY on the dashboard site." }, 500);
  const r = await fetch(`${site}/api/referral-link/${route}`, {
    method: "POST", headers: { "Content-Type": "application/json", "x-apply-key": process.env.APPLY_SERVICE_KEY }, body: JSON.stringify(payload),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) return json({ error: data.error || `pd-apply returned ${r.status}` }, r.status === 404 || r.status === 409 ? r.status : 502);
  return json({ ok: true, ...data });
}

// ── referral materials (shown on each referrer's /referrals page, by type) ──

export const MATERIAL_MAX_BYTES = 4 * 1024 * 1024; // Netlify function payloads cap at ~6 MB (base64 adds a third)
export const MATERIAL_FOLDER = "/referral-materials";
const MATERIAL_MODES = ["file", "link", "text"];

// ── activity: what referrers have been doing (referral_events, written by pd-apply) ──
export const SELF_EVENTS = ["signin", "share", "download", "qr"]; // things the referrer did themselves

export async function referralActivity(url) {
  const days = Math.min(730, Math.max(1, parseInt(url?.searchParams?.get("days") || "30", 10) || 30));
  const kind = String(url?.searchParams?.get("kind") || "");
  const kindF = KINDS_OK.includes(kind) ? kind : null;
  const code = cleanCode(url?.searchParams?.get("code") || "") || null;
  try {
    const params = [days, kindF, code];
    const where = `e.created_at > now() - ($1 || ' days')::interval AND ($2::text IS NULL OR c.referrer_kind = $2) AND ($3::text IS NULL OR e.code = $3)`;
    const events = await db().query(
      `SELECT e.id, e.code, e.type, e.detail, e.created_at, c.first_name, c.last_name, c.referrer_kind, c.org_name, c.email
         FROM referral_events e LEFT JOIN referral_codes c ON c.code = e.code WHERE ${where} ORDER BY e.created_at DESC, e.id DESC LIMIT ${code ? 500 : 300}`, params);
    const people = await db().query(
      `SELECT c.code, c.first_name, c.last_name, c.email, c.referrer_kind, c.org_name, c.active, c.email_opt_out, c.created_at, c.last_login_at,
              max(e.created_at) FILTER (WHERE e.type = ANY($4::text[])) AS last_active,
              count(*) FILTER (WHERE e.type = 'signin')::int AS signins,
              count(*) FILTER (WHERE e.type = 'visit')::int AS visits,
              count(*) FILTER (WHERE e.type = 'share')::int AS shares,
              count(*) FILTER (WHERE e.type IN ('download', 'qr'))::int AS downloads,
              count(*) FILTER (WHERE e.type = 'referred')::int AS referred,
              count(*) FILTER (WHERE e.type = 'stage' AND e.detail->>'stage' IN ('enrolled', 'paid in full'))::int AS enrolled,
              count(*) FILTER (WHERE e.type = 'email')::int AS emails,
              (SELECT max(created_at) FROM referral_events x WHERE x.code = c.code AND x.type = ANY($4::text[])) AS last_active_ever
         FROM referral_codes c
         LEFT JOIN referral_events e ON e.code = c.code AND e.created_at > now() - ($1 || ' days')::interval
        WHERE ($2::text IS NULL OR c.referrer_kind = $2) AND ($3::text IS NULL OR c.code = $3)
        GROUP BY c.code ORDER BY last_active_ever DESC NULLS LAST, c.created_at DESC LIMIT 1000`, [...params, SELF_EVENTS]);
    const sources = await db().query(
      `SELECT coalesce(e.detail->>'from', 'direct') AS source, count(*)::int AS n FROM referral_events e LEFT JOIN referral_codes c ON c.code = e.code
        WHERE ${where} AND e.type = 'visit' GROUP BY 1 ORDER BY 2 DESC LIMIT 12`, params);
    const shares = await db().query(
      `SELECT e.detail->>'channel' AS channel, count(*)::int AS n FROM referral_events e LEFT JOIN referral_codes c ON c.code = e.code
        WHERE ${where} AND e.type = 'share' GROUP BY 1 ORDER BY 2 DESC`, params);
    const totals = {
      active: people.filter((p) => p.last_active && Date.now() - new Date(p.last_active).getTime() < days * 864e5).length,
      people: people.filter((p) => p.active).length,
      visits: people.reduce((a, p) => a + p.visits, 0), shares: people.reduce((a, p) => a + p.shares, 0),
      downloads: people.reduce((a, p) => a + p.downloads, 0), referred: people.reduce((a, p) => a + p.referred, 0),
      enrolled: people.reduce((a, p) => a + p.enrolled, 0),
      neverSignedIn: people.filter((p) => p.active && !p.last_login_at).length,
    };
    return { days, kind: kindF, code, totals, sources, shares, people, events };
  } catch (err) {
    if (/referral_events|referral_codes|column .* does not exist/.test(err.message)) return { warning: "Run the latest MIGRATION-referral-links.sql in Neon to turn on activity.", days, totals: {}, sources: [], shares: [], people: [], events: [] };
    throw err;
  }
}
const KINDS_OK = ["student", "parent", "agent", "advisor", "instructor"];

// ── referrers' own invite pages (referral_profiles, edited on pd-apply /referrals) ──

async function pagesPending() {
  try { return (await db().query(`SELECT count(*)::int AS n FROM referral_profiles WHERE status = 'pending'`))[0].n; }
  catch { return 0; }
}

export async function referralPages() {
  try {
    const rows = await db().query(
      `SELECT p.code, p.live, p.pending, p.status, p.submitted_at, p.review_note, p.reviewed_by, p.reviewed_at, p.locked, p.updated_at,
              c.first_name, c.last_name, c.email, c.referrer_kind, c.org_name, c.active
         FROM referral_profiles p JOIN referral_codes c ON c.code = p.code
        WHERE p.status <> 'none' OR p.live <> '{}'::jsonb OR p.locked
        ORDER BY (p.status = 'pending') DESC, p.submitted_at DESC NULLS LAST, p.updated_at DESC LIMIT 500`);
    return { pending: rows.filter((r) => r.status === "pending"), others: rows.filter((r) => r.status !== "pending"), applySite: applySite() };
  } catch (err) {
    if (/referral_profiles/.test(err.message)) return { warning: "Run the latest MIGRATION-referral-links.sql in Neon to turn on personal invite pages.", pending: [], others: [] };
    throw err;
  }
}

export async function referralPageLock(body, user) {
  if (!canDecide(user)) return json({ error: "This needs the admin or admissions role." }, 403);
  const code = cleanCode(body.code);
  const rows = await db().query(
    `INSERT INTO referral_profiles (code, locked, updated_at) SELECT code, $2, now() FROM referral_codes WHERE code = $1
     ON CONFLICT (code) DO UPDATE SET locked = $2, updated_at = now() RETURNING code, locked`, [code, !!body.locked]);
  return rows[0] ? json({ ok: true, ...rows[0] }) : json({ error: "Unknown code." }, 404);
}

const emailDraft = (b) => ({ subject: String(b.subject || ""), body: String(b.body || ""), kinds: Array.isArray(b.kinds) ? b.kinds.map(String) : [] });

async function listEmails() {
  try {
    return await db().query(`SELECT id, subject, body, kinds, status, total, sent, failed, skipped, created_by, created_at, started_at, finished_at
      FROM referral_emails ORDER BY created_at DESC LIMIT 30`);
  } catch (err) { if (/referral_email/.test(err.message)) return null; throw err; }
}

async function listMaterials() {
  try {
    return await db().query(`SELECT * FROM referral_materials ORDER BY sort, created_at`);
  } catch (err) { if (/referral_materials/.test(err.message)) return null; throw err; } // null → table missing
}

/** Add or edit one material. */
export async function referralMaterialSave(body, user) {
  if (!user?.canPublish) return json({ error: "Only a publisher (admin or admissions lead) can change materials." }, 403);
  const title = String(body.title || "").trim().slice(0, 160);
  if (!title) return json({ error: "Give it a title." }, 422);
  const mode = MATERIAL_MODES.includes(body.mode) ? body.mode : null;
  if (!mode) return json({ error: "Choose file, link or text." }, 422);
  const kinds = [...new Set((Array.isArray(body.kinds) ? body.kinds : []).filter((k) => cleanKind(k) === k))];
  const url = String(body.url || "").trim();
  const text = String(body.body || "").trim().slice(0, 5000);
  if (mode !== "text" && !/^https:\/\/[^\s]+$/i.test(url)) return json({ error: mode === "file" ? "Upload the file first." : "Enter a link starting with https://" }, 422);
  if (mode === "text" && !text) return json({ error: "Write the text." }, 422);
  const vals = [title, String(body.description || "").trim().slice(0, 400) || null, kinds, mode, mode === "text" ? null : url,
    mode === "file" ? String(body.fileName || "").slice(0, 200) || null : null, mode === "file" && Number(body.fileSize) > 0 ? Math.round(Number(body.fileSize)) : null,
    mode === "file" ? String(body.mime || "").slice(0, 100) || null : null, mode === "file" ? String(body.fileId || "") || null : null,
    mode === "text" ? text : null, body.active !== false];
  try {
    let row;
    if (body.id) {
      row = (await db().query(
        `UPDATE referral_materials SET title = $2, description = $3, kinds = $4, mode = $5, url = $6, file_name = $7, file_size = $8, mime = $9,
            hubspot_file_id = COALESCE($10, hubspot_file_id), body = $11, active = $12, updated_at = now() WHERE id = $1 RETURNING *`, [body.id, ...vals]))[0];
      if (!row) return json({ error: "Material not found." }, 404);
    } else {
      row = (await db().query(
        `INSERT INTO referral_materials (title, description, kinds, mode, url, file_name, file_size, mime, hubspot_file_id, body, active, created_by, sort)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, (SELECT coalesce(max(sort), 0) + 1 FROM referral_materials)) RETURNING *`,
        [...vals, user.actor || user.email]))[0];
    }
    return json({ ok: true, material: row });
  } catch (err) { if (/referral_materials/.test(err.message)) return json({ error: MIGRATION_HINT }, 500); throw err; }
}

/** Upload a file to HubSpot's File Manager (public but not indexed) → its CDN url. */
export async function referralMaterialUpload(body, user) {
  if (!user?.canPublish) return json({ error: "Only a publisher (admin or admissions lead) can upload materials." }, 403);
  const token = process.env.HUBSPOT_TOKEN || process.env.HUBSPOT_PRIVATE_APP_TOKEN;
  if (!token) return json({ error: "HUBSPOT_TOKEN is not set" }, 500);
  const name = String(body.fileName || "").replace(/[^\w.\- ]+/g, "").trim().slice(0, 120);
  if (!name) return json({ error: "The file needs a name." }, 422);
  const bytes = Buffer.from(String(body.data || ""), "base64");
  if (!bytes.length) return json({ error: "The file is empty." }, 422);
  if (bytes.length > MATERIAL_MAX_BYTES) return json({ error: "Files over 4 MB can't be uploaded here. Put it in HubSpot File Manager, Google Drive or Canva and add it as a link." }, 413);
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: String(body.mime || "application/octet-stream") }), name);
  form.append("folderPath", MATERIAL_FOLDER);
  form.append("options", JSON.stringify({ access: "PUBLIC_NOT_INDEXABLE", overwrite: false, duplicateValidationStrategy: "NONE" }));
  const r = await _hsFetch("https://api.hubapi.com/files/v3/files", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.url) {
    const scope = r.status === 403 ? " The HubSpot private app needs the “files” scope." : "";
    return json({ error: `HubSpot didn't accept the file (${r.status}).${scope} ${data.message || ""}`.trim() }, 502);
  }
  return json({ ok: true, url: data.url, fileId: String(data.id || ""), size: Number(data.size) || bytes.length, fileName: name, mime: String(body.mime || "") });
}

export async function referralMaterialDelete(body, user) {
  if (!user?.canPublish) return json({ error: "Only a publisher (admin or admissions lead) can change materials." }, 403);
  const rows = await db().query(`DELETE FROM referral_materials WHERE id = $1 RETURNING id`, [body.id]);
  return rows[0] ? json({ ok: true }) : json({ error: "Material not found." }, 404);
}

export async function referralMaterialOrder(body, user) {
  if (!user?.canPublish) return json({ error: "Only a publisher (admin or admissions lead) can change materials." }, 403);
  const ids = Array.isArray(body.ids) ? body.ids.slice(0, 500) : [];
  await db().query(`UPDATE referral_materials m SET sort = o.n FROM unnest($1::uuid[]) WITH ORDINALITY AS o(id, n) WHERE m.id = o.id`, [ids]);
  return json({ ok: true });
}

let _hsFetch = (...a) => fetch(...a);
export function __setHubspotFetch(fn) { _hsFetch = fn; }

/** Creates the pd_referral* contact properties and the contact↔contact "Referred by" label. */
export async function referralHubspotSetup(user, label = DEFAULT_ASSOCIATION_LABEL) {
  if (!user?.canPublish) return json({ error: "Only a publisher (admin or admissions lead) can change HubSpot settings." }, 403);
  const token = process.env.HUBSPOT_TOKEN || process.env.HUBSPOT_PRIVATE_APP_TOKEN;
  if (!token) return json({ error: "HUBSPOT_TOKEN is not set" }, 500);
  const hs = async (path, method = "GET", body) => {
    const r = await _hsFetch(`https://api.hubapi.com${path}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(`HubSpot ${path} → ${r.status}: ${data.message || ""}`), { status: r.status });
    return data;
  };
  const created = []; const existing = []; const failed = [];
  try { await hs("/crm/v3/properties/contacts/groups", "POST", { name: "pd_referrals", label: "Pacific Discovery referrals", displayOrder: -1 }); }
  catch (err) { if (err.status !== 409) failed.push({ name: "pd_referrals (group)", error: err.message }); }
  let have = new Set();
  try { have = new Set(((await hs("/crm/v3/properties/contacts")).results || []).map((p) => p.name)); } catch { /* try anyway */ }
  for (const p of REFERRAL_PROPERTIES) {
    if (have.has(p.name)) { existing.push(p.name); continue; }
    const type = p.type || "string";
    try {
      await hs("/crm/v3/properties/contacts", "POST", { name: p.name, label: p.label, groupName: "pd_referrals", type, fieldType: p.fieldType || "text", description: "Written by the referral form on apply.pacificdiscovery.org/refer." });
      created.push(p.name);
    } catch (err) { if (err.status === 409) existing.push(p.name); else failed.push({ name: p.name, error: err.message }); }
  }
  try {
    const labels = (await hs("/crm/v4/associations/contact/contact/labels")).results || [];
    if (labels.some((l) => l.label === label)) existing.push(`association “${label}”`);
    else { await hs("/crm/v4/associations/contact/contact/labels", "POST", { label, inverseLabel: "Referred", name: label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") }); created.push(`association “${label}”`); }
  } catch (err) { failed.push({ name: `association “${label}”`, error: err.message }); }
  return json({ created, existing, failed });
}

// ── HubSpot: create the form a page submits to (for Original Source) ───────
// Needs the `forms` scope on HUBSPOT_TOKEN. The form only needs the fields the
// site sends with the submission; everything else is written via the CRM API.

export function hubspotFormPayload(name) {
  const field = (n, label, fieldType, required, extra = {}) => ({ objectTypeId: "0-1", name: n, label, required, hidden: false, fieldType, ...extra });
  // HubSpot's forms API requires a `validation` block on email fields. Phone is
  // left off: this form is only submitted by pd-apply (never shown), and the
  // phone number goes onto the contact through the CRM afterwards.
  // HubSpot's forms API also requires createdAt (and accepts updatedAt) on create.
  const now = new Date().toISOString();
  return {
    name,
    formType: "hubspot",
    createdAt: now,
    updatedAt: now,
    archived: false,
    fieldGroups: [
      { groupType: "default_group", richTextType: "text", fields: [field("email", "Email", "email", true, { validation: { blockedEmailDomains: [], useDefaultBlockList: false } })] },
      { groupType: "default_group", richTextType: "text", fields: [field("firstname", "First name", "single_line_text", false), field("lastname", "Last name", "single_line_text", false)] },
    ],
    configuration: {
      language: "en", cloneable: true, editable: true, archivable: true, recaptchaEnabled: false,
      notifyContactOwner: false, notifyRecipients: [], createNewContactForNewEmail: false,
      prePopulateKnownValues: false, allowLinkToResetKnownValues: false, lifecycleStages: [],
      postSubmitAction: { type: "thank_you", value: "Thanks!" },
    },
    displayOptions: { renderRawHtml: false, theme: "default_style", submitButtonText: "Submit", style: {} },
    legalConsentOptions: { type: "none" },
  };
}

async function hubspotFormCreate(body) {
  const token = process.env.HUBSPOT_TOKEN || process.env.HUBSPOT_PRIVATE_APP_TOKEN;
  if (!token) return json({ error: "HUBSPOT_TOKEN is not set" }, 500);
  const name = String(body.name || (body.form === "quiz" ? "Gap year quiz (apply.pacificdiscovery.org/quiz)" : body.form === "referral" ? "Referral — the referrer (apply.pacificdiscovery.org/refer)" : "Application step 1 (apply.pacificdiscovery.org)")).slice(0, 120);
  const r = await fetch("https://api.hubapi.com/marketing/v3/forms/", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(hubspotFormPayload(name)) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.id) {
    const scope = r.status === 403 ? " The HubSpot private app needs the “forms” scope — or create the form by hand (Marketing → Forms) with an Email field and paste its ID here." : "";
    return json({ error: `HubSpot said: ${data.message || r.status}.${scope}` }, 502);
  }
  return json({ id: data.id, name, editUrl: `https://app.hubspot.com/forms/${process.env.HUBSPOT_PORTAL_ID || "3855728"}/editor/${data.id}/edit/form` });
}

// ── Program Terms & Conditions (MIGRATION-terms.sql) ───────────────────────
// One document, versioned on publish. pd-apply serves the highest version to
// the website (/terms-embed.js), the applicant emails and the payment pages,
// and records the version on each payment.

export const TERMS_MAX_BYTES = 200 * 1024;
export const DEFAULT_TERMS_URL = "https://www.pacificdiscovery.org/apply/program-terms-and-conditions";

async function termsGet() {
  await db()`INSERT INTO apply_terms (id) VALUES (${TERMS_DOC_ID}) ON CONFLICT (id) DO NOTHING`;
  const rows = await db()`SELECT title, draft, updated_at, updated_by FROM apply_terms WHERE id = ${TERMS_DOC_ID}`;
  const versions = await db()`SELECT version, title, note, published_at, published_by, length(body) AS chars
    FROM apply_terms_versions WHERE doc_id = ${TERMS_DOC_ID} ORDER BY version DESC LIMIT 100`;
  const liveRow = versions[0]
    ? (await db()`SELECT body FROM apply_terms_versions WHERE doc_id = ${TERMS_DOC_ID} AND version = ${versions[0].version}`)[0]
    : null;
  const r = rows[0] || {};
  return {
    title: r.title || "Program Terms & Conditions",
    draft: r.draft || "",
    updatedAt: r.updated_at || null,
    updatedBy: r.updated_by || null,
    live: versions[0] ? { version: versions[0].version, title: versions[0].title, body: liveRow?.body || "", publishedAt: versions[0].published_at } : null,
    versions,
    applySite: applySite(),
  };
}

async function termsVersion(v) {
  if (!/^\d{1,6}$/.test(String(v || ""))) throw Object.assign(new Error("Bad version"), { status: 400 });
  const rows = await db()`SELECT version, title, body, note, published_at, published_by FROM apply_terms_versions
    WHERE doc_id = ${TERMS_DOC_ID} AND version = ${Number(v)}`;
  if (!rows[0]) throw Object.assign(new Error("No such version"), { status: 404 });
  const r = rows[0];
  return { version: r.version, title: r.title, body: r.body, note: r.note, publishedAt: r.published_at, publishedBy: r.published_by };
}

async function termsSave(body, user) {
  const text = String(body.body ?? "");
  const title = String(body.title ?? "").trim().slice(0, 200) || "Program Terms & Conditions";
  if (Buffer.byteLength(text) > TERMS_MAX_BYTES) return json({ error: "The terms are too long (200 KB limit)." }, 413);
  await db()`INSERT INTO apply_terms (id, title, draft, updated_at, updated_by) VALUES (${TERMS_DOC_ID}, ${title}, ${text}, now(), ${user.actor})
    ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, draft = EXCLUDED.draft, updated_at = now(), updated_by = EXCLUDED.updated_by`;
  return json({ ok: true, savedAt: new Date().toISOString() });
}

async function termsPublish(body, user) {
  if (!user.canPublish) return json({ error: "Publishing the terms needs an admin or admissions lead." }, 403);
  const rows = await db()`SELECT title, draft FROM apply_terms WHERE id = ${TERMS_DOC_ID}`;
  const draft = String(rows[0]?.draft || "").trim();
  if (draft.length < 200) return json({ error: "The terms look empty or too short to publish." }, 400);
  const last = await db()`SELECT version, body, title FROM apply_terms_versions WHERE doc_id = ${TERMS_DOC_ID} ORDER BY version DESC LIMIT 1`;
  if (last[0] && last[0].body.trim() === draft && last[0].title === rows[0].title) {
    return json({ error: `Nothing has changed since version ${last[0].version}.` }, 409);
  }
  const version = (last[0]?.version || 0) + 1;
  const note = String(body.note || "").trim().slice(0, 500) || null;
  // The primary key (doc_id, version) makes two simultaneous publishes fail
  // loudly instead of both claiming the same number.
  await db()`INSERT INTO apply_terms_versions (doc_id, version, title, body, note, published_by)
    VALUES (${TERMS_DOC_ID}, ${version}, ${rows[0].title}, ${draft}, ${note}, ${user.actor})`;
  return json({ ok: true, version });
}

async function termsImport(body) {
  const url = String(body.url || DEFAULT_TERMS_URL).trim();
  if (!/^https:\/\/(www\.)?pacificdiscovery\.org\//i.test(url)) return json({ error: "Only pages on pacificdiscovery.org can be imported." }, 400);
  const res = await fetch(url, { headers: { "User-Agent": "pd-dashboard terms import" } });
  if (!res.ok) return json({ error: `The page returned ${res.status}.` }, 502);
  const html = await res.text();
  // Prefer the main content area when the page has one.
  const main = /<main\b[\s\S]*?<\/main>/i.exec(html)?.[0] || /<body\b[\s\S]*<\/body>/i.exec(html)?.[0] || html;
  const text = htmlToTerms(main);
  return json({ body: text, source: url, chars: text.length });
}
