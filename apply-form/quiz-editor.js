// apply-form/quiz-editor.js — editor for the gap-year quiz (pd-apply /quiz).
//
// The quiz is one JSON document stored in apply_forms as 'pd-quiz' (see
// quiz-kit.mjs for its shape). Changes autosave as a draft; visitors only see
// them after Publish. Until the first publish, pd-apply serves the quiz that
// ships with it (the same one "Set up the quiz" starts from).

import { esc, safeHtml, valueText } from '/apply-form/form-kit.mjs';
import { lintQuiz, scoreQuiz, QUIZ_PARENT_FIELDS, renderResultEmail, resultEmailSettings, DEFAULT_RESULT_EMAIL, DEFAULT_PARENT_EMAIL, RESULT_EMAIL_PLACEHOLDERS } from '/apply-form/quiz-kit.mjs';
import { classify } from '/apply-form/attribution-kit.mjs';
import { stripProgramsBlock, composeResultHtml, convertLegacyPrograms, hasLegacyPrograms, lintResultPrograms, programUrl, DEFAULT_PROGRAMS_HEADING } from '/apply-form/quiz-programs.mjs';

const API = '/api/apply-forms';
const SAVE_DELAY = 1200;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const clone = (x) => JSON.parse(JSON.stringify(x));
const S = { user: null, form: null, draft: null, rev: 0, lint: [], applySite: null, tab: 'questions', open: new Set(), hubspot: null,
  saveTimer: null, saving: false, dirty: false, saveError: null, resp: { q: '', list: [] },
  programs: null, programsWarning: null, programsLoading: null, legacyNote: null, pv: null, emailKey: null, emailTimer: null };

async function api(method, params = {}, body) {
  const qs = new URLSearchParams({ form: 'quiz', ...params }).toString();
  const res = await fetch(`${API}?${qs}`, { method, credentials: 'include', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify({ form: 'quiz', ...body }) : undefined });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (res.status === 401) notice('bad', 'Your sign-in has expired. <a href="/" target="_blank" rel="noopener">Sign in again in a new tab</a>, then come back — your changes are kept here.');
  if (!res.ok) { const e = new Error(data?.error || `HTTP ${res.status}`); e.status = res.status; e.body = data; throw e; }
  return data;
}
function toast(html, ms = 4000) {
  const el = document.createElement('div'); el.className = 'toast'; el.setAttribute('role', 'status'); el.innerHTML = html;
  document.body.appendChild(el); setTimeout(() => el.remove(), ms);
}
function notice(kind, html) { $('#notices').innerHTML = html ? `<div class="notice notice--${kind}">${html}</div>` : ''; }
function openDialog(html) { const d = $('#dlg'); d.innerHTML = html; if (!d.open) d.showModal(); return d; }
function confirmDialog(title, body, okLabel = 'Yes, continue', danger = true) {
  return new Promise((resolve) => {
    const d = openDialog(`<div class="dlg-head"><h2 class="serif">${esc(title)}</h2></div><div class="dlg-body"><p>${esc(body)}</p><div class="acts"><button class="btn" data-x>Cancel</button><button class="btn ${danger ? 'btn--danger' : 'btn--primary'}" data-ok>${esc(okLabel)}</button></div></div>`);
    d.querySelector('[data-x]').onclick = () => { d.close(); resolve(false); };
    d.querySelector('[data-ok]').onclick = () => { d.close(); resolve(true); };
    d.onclose = () => resolve(false);
  });
}
function promptDialog(title, body, placeholder) {
  return new Promise((resolve) => {
    const d = openDialog(`<div class="dlg-head"><h2 class="serif">${esc(title)}</h2></div><div class="dlg-body"><p>${esc(body)}</p><div class="field"><input type="text" id="pd-in" placeholder="${esc(placeholder || '')}"></div><div class="acts"><button class="btn" data-x>Cancel</button><button class="btn btn--primary" data-ok>Publish</button></div></div>`);
    let done = false;
    d.querySelector('[data-x]').onclick = () => { done = true; d.close(); resolve(null); };
    d.querySelector('[data-ok]').onclick = () => { done = true; const v = $('#pd-in').value; d.close(); resolve(v); };
    d.onclose = () => { if (!done) resolve(null); };
  });
}

// ── save / publish ──────────────────────────────────────────────────────────
function changed({ rerender = false } = {}) {
  S.dirty = true; S.lint = lintQuiz(S.draft);
  setSaveState('Unsaved changes');
  clearTimeout(S.saveTimer); S.saveTimer = setTimeout(save, SAVE_DELAY);
  if (rerender) render(); else { updateChrome(); renderLint(); }
}
async function save() {
  if (S.saving) { S.saveTimer = setTimeout(save, 400); return; }
  if (!S.dirty) return;
  S.saving = true; S.dirty = false; setSaveState('Saving…');
  try {
    const out = await api('POST', {}, { action: 'save', rev: S.rev, draft: S.draft });
    S.rev = out.rev; S.form.changes = true; S.saveError = null; setSaveState('Saved');
  } catch (err) {
    S.dirty = true; S.saveError = err.message;
    if (err.status === 409) { notice('bad', 'Someone else changed the quiz. <button class="btn btn--sm" id="reload">Reload their version</button>'); $('#reload')?.addEventListener('click', () => location.reload()); }
    setSaveState(`Not saved — ${err.message}`, true);
  } finally { S.saving = false; updateChrome(); }
}
function setSaveState(t, err = false) { const el = $('#save-state'); el.textContent = t; el.classList.toggle('err', err); }
function updateChrome() {
  const f = S.form;
  $('#status-chip').innerHTML = !f?.publishedRev ? '<span class="chip chip--draft" title="Visitors see the quiz that ships with pd-apply until you publish">Not published yet</span>'
    : (f.changes || S.dirty) ? '<span class="chip chip--changes">Unpublished changes</span>' : '<span class="chip chip--live">Live</span>';
  $('#btn-discard').classList.toggle('hidden', !(f?.publishedRev && f.changes));
  const errs = S.lint.filter((l) => l.level === 'error').length;
  const pub = $('#btn-publish');
  pub.disabled = !S.form || !S.user?.canPublish || errs > 0;
  pub.title = !S.user?.canPublish ? 'Publishing needs an admin or admissions lead.' : errs ? 'Fix the problems listed first.' : 'Make these changes live';
  if (S.applySite) { $('#open-live').href = `${S.applySite}/quiz`; $('#open-preview').href = `${S.applySite}/quiz?preview=1`; }
  else { $('#open-live').classList.add('hidden'); $('#open-preview').classList.add('hidden'); }
}
async function publish() {
  clearTimeout(S.saveTimer); await save();
  if (S.dirty || S.saveError) { toast('Save failed — fix that first.'); return; }
  const note = await promptDialog('Publish the quiz', 'Visitors see these changes within about 30 seconds. Add a short note (optional).', 'e.g. Pasted new result texts');
  if (note === null) return;
  try { await api('POST', {}, { action: 'publish', rev: S.rev, note }); S.form.publishedRev = S.rev; S.form.changes = false; updateChrome(); toast('Published — live within about 30 seconds.'); }
  catch (err) { toast(esc(err.message), 7000); }
}
async function discard() {
  if (!(await confirmDialog('Discard changes?', 'The draft goes back to what visitors currently see.'))) return;
  try { const out = await api('POST', {}, { action: 'discard' }); load(out.form, out.lint); render(); toast('Changes discarded.'); } catch (err) { toast(esc(err.message)); }
}
async function versions() {
  const out = await api('GET', { action: 'versions' });
  const d = openDialog(`<div class="dlg-head"><h2 class="serif">Versions</h2><button class="btn btn--sm" data-x>Close</button></div><div class="dlg-body">${out.versions.length ? `<table class="grid"><thead><tr><th>When</th><th>What</th><th>Who</th><th></th></tr></thead><tbody>${out.versions.map((v) => `<tr><td>${new Date(v.created_at).toLocaleString()}</td><td>${esc(v.kind)} ${v.note ? `— ${esc(v.note)}` : ''}</td><td>${esc(v.created_by || '')}</td><td><button class="btn btn--sm" data-v="${v.id}">Restore</button></td></tr>`).join('')}</tbody></table>` : '<p>Nothing published yet.</p>'}</div>`);
  d.querySelector('[data-x]').onclick = () => d.close();
  $$('[data-v]', d).forEach((b) => b.onclick = async () => {
    try { const r = await api('POST', {}, { action: 'restore', versionId: b.dataset.v }); d.close(); load(r.form, r.lint); render(); toast('Restored into the draft — publish to make it live.'); } catch (err) { toast(esc(err.message)); }
  });
}

// ── load ────────────────────────────────────────────────────────────────────
function load(form, lint) { S.form = form; S.draft = form ? clone(form.draft) : null; S.rev = form?.draftRev || 0; S.lint = lint || []; }
async function boot() {
  try {
    const out = await api('GET', { action: 'get' });
    S.user = out.user; S.applySite = out.applySite; load(out.form, out.lint);
  } catch (err) { $('#app').innerHTML = `<div class="page"><div class="notice notice--bad">${esc(err.message)}</div></div>`; return; }
  $$('.tabs [data-tab]').forEach((b) => b.addEventListener('click', () => { S.tab = b.dataset.tab; render(); }));
  $('#btn-publish').onclick = publish; $('#btn-discard').onclick = discard; $('#btn-versions').onclick = versions;
  window.addEventListener('beforeunload', (e) => { if (S.dirty || S.saving) { e.preventDefault(); e.returnValue = ''; } });
  render();
}

function render() {
  $$('.tabs [data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === S.tab)));
  updateChrome();
  if (!S.draft && S.tab !== 'responses') return renderInit();
  if (S.tab === 'questions') return renderQuestions();
  if (S.tab === 'results') return renderResults();
  if (S.tab === 'email') return renderEmail();
  if (S.tab === 'settings') return renderSettings();
  return renderResponses();
}
function renderInit() {
  $('#app').innerHTML = `<div class="page"><div class="panel"><h2 class="serif">Set up the quiz</h2><p class="sub">Starts from the 15-question quiz copied from Jotform (same answers, same scoring for the five results). Visitors keep seeing that same quiz until you publish.</p><button class="btn btn--primary" id="init">Set up the quiz</button></div></div>`;
  $('#init').onclick = async () => {
    try {
      const seed = await (await fetch('/apply-form/quiz-seed.json')).json();
      const out = await api('POST', {}, { action: 'init', schema: seed });
      load(out.form, out.lint); render();
    } catch (err) { toast(esc(err.message), 7000); }
  };
}
function renderLint() {
  const el = $('#lint'); if (!el) return;
  const errs = S.lint.filter((l) => l.level === 'error'); const warns = S.lint.filter((l) => l.level !== 'error');
  if (S.draft) warns.push(...lintResultPrograms(S.draft.archetypes, S.programs));
  el.innerHTML = `${errs.length ? `<div class="lint lint--error"><strong>Fix before publishing</strong><ul>${errs.map((l) => `<li>${esc(l.message)}</li>`).join('')}</ul></div>` : ''}${warns.length ? `<div class="lint lint--warn"><strong>Check</strong><ul>${warns.map((l) => `<li>${esc(l.message)}</li>`).join('')}</ul></div>` : ''}`;
}

// ── questions ───────────────────────────────────────────────────────────────
const quizSections = () => S.draft.steps.find((s) => s.key === 'quiz').sections;
const archs = () => S.draft.archetypes || [];

function maxPoints() {
  const out = Object.fromEntries(archs().map((a) => [a.key, 0]));
  for (const sec of quizSections()) for (const f of sec.fields) {
    const per = new Set();
    for (const ks of Object.values(f.scores || {})) for (const k of ks) per.add(k);
    for (const k of per) if (k in out) out[k] += 1;
  }
  return out;
}

function renderQuestions() {
  const secs = quizSections();
  const mp = maxPoints();
  $('#app').innerHTML = `<div class="page">
    <div id="lint"></div>
    <div class="panel"><h2 class="serif">How scoring works</h2><p class="sub">Each answer can give a point to one or more results — click the result names next to an answer. The result with the most points wins; ties go to the result listed first on the Results tab. On a “pick several” question a result scores at most one point, however many of its answers are ticked.</p>
      <div class="legend">${archs().map((a) => `<span class="chan">${esc(a.name)} · up to ${mp[a.key]} pts</span>`).join('')}</div></div>
    <div id="qs">${secs.map((sec, i) => questionCard(sec, i)).join('')}</div>
    <div class="acts"><button class="btn" id="addq">+ Add a question</button></div>
    ${detailsPanel()}
  </div>`;
  renderLint();
  bindQuestions();
}

function questionCard(sec, i) {
  const f = sec.fields[0];
  const open = S.open.has(sec.key);
  const choice = ['radio', 'select', 'checkbox'].includes(f.type);
  return `<div class="qcard${open ? '' : ' closed'}" data-sec="${i}">
    <div class="qcard__head"><span class="n">${i + 1}</span><span class="t" data-toggle>${esc(f.label || '(no question)')}</span>
      <span class="reach">${Object.keys(f.scores || {}).length ? 'scored' : 'not scored'}</span>
      <button class="btn btn--icon btn--sm" data-up title="Move up"${i === 0 ? ' disabled' : ''}>↑</button>
      <button class="btn btn--icon btn--sm" data-down title="Move down">↓</button>
      <button class="btn btn--icon btn--sm btn--danger" data-del title="Delete question">✕</button></div>
    <div class="qcard__body">
      <div class="field"><label>Question</label><input type="text" data-k="label" value="${esc(f.label)}"></div>
      <div class="row2"><div class="field"><label>Answer type</label><select data-k="type">${[['radio', 'Pick one'], ['checkbox', 'Pick several'], ['select', 'Dropdown (pick one)'], ['text', 'Short text'], ['textarea', 'Long text']].map(([v, l]) => `<option value="${v}"${f.type === v ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
        <div class="field"><label>Hint under the question</label><input type="text" data-k="help" value="${esc(f.help || '')}"></div></div>
      <div class="row2"><label class="check"><input type="checkbox" data-k="required"${f.required ? ' checked' : ''}><span>Required</span></label>
        ${f.type === 'checkbox' ? `<div class="field"><label>Most answers they can pick</label><input type="number" min="0" max="20" data-k="maxChoices" value="${esc(f.maxChoices || '')}" placeholder="no limit"></div>` : '<span></span>'}</div>
      ${choice ? `<div class="lbl" style="font-size:12px;font-weight:600;color:var(--ink);margin:6px 0">Answers — and which results they score for</div>
        ${(f.options || []).map((o, k) => `<div class="optrow" data-opt="${k}"><input class="inp" type="text" data-o value="${esc(o)}"><div class="archs">${archs().map((a) => `<button type="button" data-a="${esc(a.key)}" aria-pressed="${(f.scores?.[o] || []).includes(a.key)}">${esc(a.name.replace(/^The /, ''))}</button>`).join('')}</div><button class="btn btn--icon btn--sm btn--danger" data-odel title="Remove answer">✕</button></div>`).join('')}
        <div class="acts"><button class="btn btn--sm" data-oadd>+ Add answer</button></div>` : ''}
      <details class="adv"><summary>HubSpot</summary><div class="field"><label>Also save this answer to a contact property (optional)</label>
        <select data-k="hubspot"><option value="">— only in “PD quiz answers” —</option>${(S.hubspot?.contactProps || []).map((p) => `<option value="${esc(p.name)}"${f.hubspot?.contact === p.name ? ' selected' : ''}>${esc(p.label)} (${esc(p.name)})</option>`).join('')}${f.hubspot?.contact && !(S.hubspot?.contactProps || []).some((p) => p.name === f.hubspot.contact) ? `<option selected value="${esc(f.hubspot.contact)}">${esc(f.hubspot.contact)}</option>` : ''}</select>
        <span class="help">Every answer is always written to the contact's “PD quiz answers” property.</span></div></details>
    </div></div>`;
}

function bindQuestions() {
  const secs = quizSections();
  if (!S.hubspot) api('GET', { action: 'hubspot' }).then((h) => { S.hubspot = h; if (S.tab === 'questions' && S.open.size) renderQuestions(); }).catch(() => { S.hubspot = { contactProps: [] }; });
  $$('#qs .qcard').forEach((card) => {
    const i = Number(card.dataset.sec); const sec = secs[i]; const f = sec.fields[0];
    card.querySelector('[data-toggle]').onclick = () => { S.open.has(sec.key) ? S.open.delete(sec.key) : S.open.add(sec.key); card.classList.toggle('closed'); };
    card.querySelector('[data-up]').onclick = () => { if (i > 0) { [secs[i - 1], secs[i]] = [secs[i], secs[i - 1]]; changed({ rerender: true }); } };
    card.querySelector('[data-down]').onclick = () => { if (i < secs.length - 1) { [secs[i + 1], secs[i]] = [secs[i], secs[i + 1]]; changed({ rerender: true }); } };
    card.querySelector('[data-del]').onclick = async () => { if (await confirmDialog('Delete this question?', f.label || '')) { secs.splice(i, 1); changed({ rerender: true }); } };
    $$('[data-k]', card).forEach((el) => el.addEventListener(el.tagName === 'SELECT' || el.type === 'checkbox' ? 'change' : 'input', () => {
      const k = el.dataset.k;
      if (k === 'required') f.required = el.checked;
      else if (k === 'maxChoices') { const n = Number(el.value); if (n > 0) f.maxChoices = n; else delete f.maxChoices; }
      else if (k === 'hubspot') { if (el.value) f.hubspot = { contact: el.value }; else delete f.hubspot; }
      else if (k === 'type') { f.type = el.value; if (!['radio', 'select', 'checkbox'].includes(f.type)) { delete f.options; delete f.scores; } else f.options = f.options || ['Option 1', 'Option 2']; if (f.type !== 'checkbox') delete f.maxChoices; changed({ rerender: true }); return; }
      else if (k === 'help') { if (el.value) f.help = el.value; else delete f.help; }
      else { f[k] = el.value; if (k === 'label') card.querySelector('[data-toggle]').textContent = el.value || '(no question)'; }
      changed();
    }));
    $$('[data-opt]', card).forEach((row) => {
      const k = Number(row.dataset.opt);
      row.querySelector('[data-o]').addEventListener('change', (e) => {
        const old = f.options[k]; const v = e.target.value.trim();
        if (!v || f.options.some((o, j) => j !== k && o === v)) { e.target.value = old; toast('Answers must be filled in and different.'); return; }
        f.options[k] = v;
        if (f.scores?.[old]) { f.scores[v] = f.scores[old]; delete f.scores[old]; }
        changed({ rerender: true });
      });
      $$('[data-a]', row).forEach((b) => b.onclick = () => {
        const o = f.options[k]; f.scores = f.scores || {};
        const list = new Set(f.scores[o] || []);
        list.has(b.dataset.a) ? list.delete(b.dataset.a) : list.add(b.dataset.a);
        if (list.size) f.scores[o] = [...list]; else delete f.scores[o];
        if (!Object.keys(f.scores).length) delete f.scores;
        b.setAttribute('aria-pressed', String(list.has(b.dataset.a)));
        changed();
      });
      row.querySelector('[data-odel]').onclick = () => { const o = f.options[k]; f.options.splice(k, 1); if (f.scores) delete f.scores[o]; changed({ rerender: true }); };
    });
    card.querySelector('[data-oadd]')?.addEventListener('click', () => { let n = f.options.length + 1; while (f.options.includes(`Option ${n}`)) n += 1; f.options.push(`Option ${n}`); changed({ rerender: true }); });
  });
  $('#addq').onclick = () => {
    let n = secs.length + 1; const used = new Set(secs.map((s) => s.fields[0].key));
    while (used.has(`q${n}`)) n += 1;
    secs.push({ key: `q_q${n}`, fields: [{ key: `q${n}`, type: 'radio', label: 'New question', required: true, options: ['Option 1', 'Option 2'] }] });
    S.open.add(`q_q${n}`); changed({ rerender: true });
  };
  bindDetails();
}

// ── details page (the last slide: who they are) ───────────────────────────────
// Fields on the contact step. Three are built in and keep their type, because
// pd-apply relies on them: "email" (required, the contact's key), "name"
// (first/last name, the email greeting) and "mobile" (phone + WhatsApp).
// Everything else is free: add, remove, reorder, map to a HubSpot property.
const BUILT_IN = { email: 'Email — always asked; identifies the HubSpot contact', name: 'Name — goes to First name / Last name', mobile: 'Phone — goes to Phone number and WhatsApp number',
  parentName: 'Parent name — on the parent’s own contact', parentEmail: 'Parent email — creates the parent’s contact, linked to the student', parentPhone: 'Parent phone — on the parent’s own contact' };
const STUDENT_KEYS = ['name', 'email', 'mobile'];
const PARENT_DEFAULTS = [
  { key: 'parentName', type: 'fullname', label: 'Parent or guardian’s name', required: false },
  { key: 'parentEmail', type: 'email', label: 'Parent or guardian’s email', required: false },
  { key: 'parentPhone', type: 'phone', label: 'Parent or guardian’s phone', required: false },
];
const DETAIL_TYPES = [['text', 'Short text'], ['textarea', 'Long text'], ['radio', 'Pick one'], ['checkbox', 'Pick several'], ['select', 'Dropdown (pick one)'], ['date', 'Date'], ['number', 'Number'], ['phone', 'Phone'], ['email', 'Email']];
const CHOICE = ['radio', 'select', 'checkbox'];
const contactSection = () => S.draft.steps.find((s) => s.key === 'contact').sections[0];

function detailsPanel() {
  const sec = contactSection();
  const st = S.draft.settings || {};
  return `<div class="panel" id="details"><h2 class="serif">Details page</h2><p class="sub">The last slide, after the questions and before the result. Add, remove or reorder what you ask. Every answer here is saved with the response and written to the contact's “PD quiz answers” property; pick a HubSpot property to also fill that field on the contact.</p>
    <div class="field"><label for="ctitle">Page heading</label><input type="text" id="ctitle" value="${esc(sec.title || '')}" placeholder="Where should we send your results?"></div>
    <div class="row2"><div class="field"><label for="d-intro">Text under the heading</label><input type="text" id="d-intro" data-ds="contactIntro" value="${esc(st.contactIntro || '')}" placeholder="We’ll show your result on the next screen and email you a copy with programs that match."></div>
      <div class="field"><label for="d-submit">Button</label><input type="text" id="d-submit" data-ds="submitLabel" value="${esc(st.submitLabel || '')}" placeholder="See my result"></div></div>
    <div id="dfields">${sec.fields.map((f, i) => detailCard(f, i, sec.fields.length)).join('')}</div>
    <div class="acts"><button class="btn" id="addd">+ Add a field</button>${sec.fields.some((f) => f.key === 'parentEmail') ? '' : '<button class="btn" id="addparent">+ Add parent / guardian details</button>'}</div>
    ${sec.fields.some((f) => f.key in QUIZ_PARENT_FIELDS) ? '<p class="help" style="margin-top:8px">When a parent email is given, the parent gets their own HubSpot contact (name, email, phone), associated to the student’s contact with the “Parent” label — the same as applications. Their details are also listed in the student’s “PD quiz answers”.</p>' : ''}</div>`;
}

function hubspotSelect(f) {
  const cur = typeof f.hubspot?.contact === 'string' ? f.hubspot.contact : '';
  const props = S.hubspot?.contactProps || [];
  return `<select data-dk="hubspot"><option value="">— only in “PD quiz answers” —</option>${props.map((p) => `<option value="${esc(p.name)}"${cur === p.name ? ' selected' : ''}>${esc(p.label)} (${esc(p.name)})</option>`).join('')}${cur && !props.some((p) => p.name === cur) ? `<option selected value="${esc(cur)}">${esc(cur)}</option>` : ''}</select>`;
}

function detailCard(f, i, n) {
  const key = `d:${f.key}`;
  const open = S.open.has(key);
  const fixed = BUILT_IN[f.key];
  const choice = CHOICE.includes(f.type);
  return `<div class="qcard${open ? '' : ' closed'}" data-dfield="${i}">
    <div class="qcard__head"><span class="n">${i + 1}</span><span class="t" data-toggle>${esc(f.label || '(no label)')}</span>
      <span class="reach">${f.required ? 'required' : 'optional'}</span>
      <button class="btn btn--icon btn--sm" data-up title="Move up"${i === 0 ? ' disabled' : ''}>↑</button>
      <button class="btn btn--icon btn--sm" data-down title="Move down"${i === n - 1 ? ' disabled' : ''}>↓</button>
      <button class="btn btn--icon btn--sm btn--danger" data-del title="${f.key === 'email' ? 'Email is always asked' : 'Remove field'}"${f.key === 'email' ? ' disabled' : ''}>✕</button></div>
    <div class="qcard__body">
      <div class="field"><label>Label</label><input type="text" data-dk="label" value="${esc(f.label || '')}"></div>
      <div class="row2">${fixed ? `<div class="field"><label>Type</label><input type="text" value="${esc(fixed)}" disabled></div>`
        : `<div class="field"><label>Answer type</label><select data-dk="type">${DETAIL_TYPES.map(([v, l]) => `<option value="${v}"${f.type === v ? ' selected' : ''}>${l}</option>`).join('')}</select></div>`}
        <div class="field"><label>Hint under the field</label><input type="text" data-dk="help" value="${esc(f.help || '')}"></div></div>
      <div class="row2"><label class="check"><input type="checkbox" data-dk="required"${f.required ? ' checked' : ''}${f.key === 'email' ? ' disabled' : ''}><span>Required</span></label>
        ${!fixed && ['text', 'textarea', 'number', 'email'].includes(f.type) ? `<div class="field"><label>Placeholder</label><input type="text" data-dk="placeholder" value="${esc(f.placeholder || '')}"></div>` : '<span></span>'}</div>
      ${choice ? `<div class="lbl" style="font-size:12px;font-weight:600;color:var(--ink);margin:6px 0">Answers</div>
        ${(f.options || []).map((o, k) => `<div class="optrow" style="grid-template-columns:minmax(0,1fr) 30px" data-opt="${k}"><input class="inp" type="text" data-o value="${esc(o)}"><button class="btn btn--icon btn--sm btn--danger" data-odel title="Remove answer">✕</button></div>`).join('')}
        <div class="acts"><button class="btn btn--sm" data-oadd>+ Add answer</button></div>` : ''}
      ${fixed ? '' : `<details class="adv"${f.hubspot?.contact ? ' open' : ''}><summary>HubSpot</summary><div class="field"><label>Also save this to a contact property (optional)</label>${hubspotSelect(f)}
        <span class="help">For a dropdown or pick-one property in HubSpot, the answers here must match its options exactly.</span></div></details>`}
    </div></div>`;
}

function bindDetails() {
  const sec = contactSection();
  const fields = sec.fields;
  $('#ctitle').addEventListener('input', (e) => { sec.title = e.target.value; changed(); });
  $$('[data-ds]').forEach((el) => el.addEventListener('input', () => {
    S.draft.settings = S.draft.settings || {};
    if (el.value.trim()) S.draft.settings[el.dataset.ds] = el.value; else delete S.draft.settings[el.dataset.ds];
    changed();
  }));
  $$('[data-dfield]').forEach((card) => {
    const i = Number(card.dataset.dfield); const f = fields[i];
    const key = `d:${f.key}`;
    card.querySelector('[data-toggle]').onclick = () => { S.open.has(key) ? S.open.delete(key) : S.open.add(key); card.classList.toggle('closed'); };
    card.querySelector('[data-up]').onclick = () => { if (i > 0) { [fields[i - 1], fields[i]] = [fields[i], fields[i - 1]]; changed({ rerender: true }); } };
    card.querySelector('[data-down]').onclick = () => { if (i < fields.length - 1) { [fields[i + 1], fields[i]] = [fields[i], fields[i + 1]]; changed({ rerender: true }); } };
    card.querySelector('[data-del]').onclick = async () => {
      if (f.key === 'email') return;
      const note = f.key === 'parentEmail' ? 'Without a parent email, no parent contact is created in HubSpot.' : f.key === 'name' ? 'Without a name, the result email greets people as “there” and HubSpot contacts have no name.' : f.key === 'mobile' ? 'Phone numbers will stop going to HubSpot.' : 'Answers already collected stay on past responses.';
      if (await confirmDialog(`Remove “${f.label || f.key}”?`, note)) { fields.splice(i, 1); S.open.delete(key); changed({ rerender: true }); }
    };
    $$('[data-dk]', card).forEach((el) => el.addEventListener(el.tagName === 'SELECT' || el.type === 'checkbox' ? 'change' : 'input', () => {
      const k = el.dataset.dk;
      if (k === 'required') f.required = el.checked;
      else if (k === 'hubspot') { if (el.value) f.hubspot = { contact: el.value }; else delete f.hubspot; }
      else if (k === 'type') {
        f.type = el.value;
        if (CHOICE.includes(f.type)) f.options = f.options?.length ? f.options : ['Option 1', 'Option 2']; else delete f.options;
        if (!['text', 'textarea', 'number', 'email'].includes(f.type)) delete f.placeholder;
        changed({ rerender: true }); return;
      } else if (k === 'help' || k === 'placeholder') { if (el.value) f[k] = el.value; else delete f[k]; }
      else { f[k] = el.value; if (k === 'label') card.querySelector('[data-toggle]').textContent = el.value || '(no label)'; }
      changed();
    }));
    $$('[data-opt]', card).forEach((row) => {
      const k = Number(row.dataset.opt);
      row.querySelector('[data-o]').addEventListener('change', (e) => {
        const v = e.target.value.trim();
        if (!v || f.options.some((o, j) => j !== k && o === v)) { e.target.value = f.options[k]; toast('Answers must be filled in and different.'); return; }
        f.options[k] = v; changed();
      });
      row.querySelector('[data-odel]').onclick = () => { if (f.options.length <= 1) { toast('Keep at least one answer.'); return; } f.options.splice(k, 1); changed({ rerender: true }); };
    });
    card.querySelector('[data-oadd]')?.addEventListener('click', () => { let m = f.options.length + 1; while (f.options.includes(`Option ${m}`)) m += 1; f.options.push(`Option ${m}`); changed({ rerender: true }); });
  });
  const ap = $('#addparent');
  if (ap) ap.onclick = () => {
    for (const d of PARENT_DEFAULTS) if (!fields.some((f) => f.key === d.key)) fields.push(clone(d));
    S.open.add('d:parentEmail'); changed({ rerender: true });
  };
  $('#addd').onclick = () => {
    const used = new Set(S.draft.steps.flatMap((st) => st.sections.flatMap((x) => x.fields.map((y) => y.key))));
    let m = 1; while (used.has(`detail${m}`)) m += 1;
    fields.push({ key: `detail${m}`, type: 'text', label: 'New field', required: false });
    S.open.add(`d:detail${m}`); changed({ rerender: true });
  };
}

// ── results ─────────────────────────────────────────────────────────────────
const textToHtml = (t) => (/<[a-z][\s\S]*>/i.test(t) ? t : t.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join(''));
const programsHeading = () => S.draft.settings?.programsHeading ?? DEFAULT_PROGRAMS_HEADING;
/** Rewrite a result's html from its text + picked programs. */
function syncResultHtml(a, body = stripProgramsBlock(a.html)) {
  if (!a.programs?.length) delete a.programs;
  a.html = composeResultHtml(body, a.programs, programsHeading());
}
const STATUS_LABEL = { live: 'Live', changes: 'Live', draft: 'Not published yet', none: 'No program page yet' };

// ── result page preview ─────────────────────────────────────────────────────
// Shows a result exactly as visitors see it at the end of the quiz, built from
// the DRAFT (so unpublished edits show). The CSS is the result-page subset of
// pd-apply's public/quiz.html — keep it in step if that page is restyled.
// "Open live page" goes to pd-apply's /quiz?preview=1&result=<key>, which
// shows the PUBLISHED version and sends nothing.
const LIVE_RESULT_CSS = `
:root{--topaz:#55bbd2;--teal:#288195;--teal-dk:#1f6b7c;--green:#81c243;--green-dk:#4f7f22;--ink:#212121;--body:#4a4a4a;--muted:#5f666b;--line:#e1e6e8;--bg:#f4f6f7;--card:#fff;--soft:#eef6f8;--ok:#3c6b14;--ok-bg:#e9f5dd}
*{box-sizing:border-box}html,body{margin:0}
body{font-family:Poppins,system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--body);background:var(--bg);font-size:16px;line-height:1.55;-webkit-font-smoothing:antialiased}
a{color:var(--teal)}h1,h2,h3{color:var(--ink);margin:0}
.serif{font-family:'DM Serif Display',Georgia,serif;font-weight:400}
.top{background:var(--teal);color:#fff}
.top__in{max-width:880px;margin:0 auto;padding:18px 16px;display:flex;align-items:center;justify-content:space-between;gap:12px}
.top img{height:34px;width:auto;display:block}.top a,.top span{color:#fff;font-size:14px;text-decoration:none;opacity:.9}
.wrap{max-width:880px;margin:0 auto;padding:22px 16px 64px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:28px 28px 24px;box-shadow:0 1px 2px rgba(0,0,0,.03)}
@media (max-width:600px){.card{padding:20px 16px;border-radius:12px}}
.card h1{font-size:34px;line-height:1.15;margin-bottom:8px}
@media (max-width:600px){.card h1{font-size:28px}}
.actions{display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap;margin-top:8px;padding-top:20px;border-top:1px solid var(--line)}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:50px;padding:0 26px;border-radius:999px;border:1px solid var(--line);background:#fff;color:var(--ink);font:inherit;font-weight:600;cursor:pointer;text-decoration:none}
.btn--primary{background:var(--teal);border-color:var(--teal);color:#fff}
.link{background:none;border:0;padding:0;color:var(--teal);font:inherit;font-size:14px;text-decoration:underline}
.result-badge{display:inline-flex;padding:5px 14px;border-radius:999px;background:var(--ok-bg);color:var(--ok);font-weight:600;font-size:13px;margin:0 0 10px}
.result h1{font-size:38px}.result .body{font-size:17px}.result .body p{margin:0 0 14px}
.foot{max-width:880px;margin:0 auto;padding:0 16px 40px;font-size:13px;color:var(--muted);text-align:center}`;

const liveResultUrl = (key) => (S.applySite ? `${S.applySite}/quiz?preview=1&result=${encodeURIComponent(key)}` : null);

/** The full result page for one result, as an iframe srcdoc. */
function resultPageDoc(a) {
  const st = S.draft.settings || {};
  const site = S.applySite || '';
  const cta = a.ctaUrl || '/';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<base href="${esc(site ? `${site}/` : '')}" target="_blank">
<link href="https://fonts.googleapis.com/css2?family=DM+Serif+Display&family=Poppins:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>${LIVE_RESULT_CSS}</style></head><body>
<header class="top"><div class="top__in">${site ? `<img src="${esc(site)}/pacific-discovery-logo.png" alt="Pacific Discovery" width="142" height="34">` : '<strong>Pacific Discovery</strong>'}<span>Questions? info@pacificdiscovery.org</span></div></header>
<main class="wrap"><section class="card"><div class="result">
  <span class="result-badge">Alex, your result</span>
  <h1 class="serif">${esc(a.headline || a.name || 'Thanks!')}</h1>
  <div class="body">${safeHtml(a.html || '') || '<p style="color:#9aa1a5"><em>No result text yet.</em></p>'}</div>
  <div class="actions"><span class="link">Retake the quiz</span>
    <span style="display:flex;gap:10px;flex-wrap:wrap">
      ${st.secondaryCtaUrl ? `<a class="btn" href="${esc(st.secondaryCtaUrl)}">${esc(st.secondaryCtaLabel || 'Talk to an advisor')}</a>` : ''}
      <a class="btn btn--primary" href="${esc(cta)}">${esc(a.ctaLabel || 'Start your application')} →</a>
    </span></div>
</div></section></main>
<p class="foot">Pacific Discovery · We use your answers to recommend programs and to follow up about your gap year.</p>
</body></html>`;
}

/** Open the result page preview at result i (arrows / tabs switch results). */
function previewResult(i, width = 'desktop') {
  const list = archs();
  if (!list.length) return;
  i = Math.max(0, Math.min(list.length - 1, i));
  const a = list[i];
  const live = liveResultUrl(a.key);
  const unpublished = !S.form?.publishedRev || S.form?.changes || S.dirty;
  const d = openDialog(`<div class="dlg-head"><div style="min-width:0"><h2 class="serif">Result page — ${esc(a.name)}</h2>
      <div class="pv-tabs" role="tablist">${list.map((x, k) => `<button type="button" role="tab" data-pv="${k}" aria-selected="${k === i}">${esc(x.name || x.key)}</button>`).join('')}</div></div>
    <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;justify-content:flex-end">
      <div class="seg" role="group" aria-label="Width"><button type="button" data-w="desktop" aria-pressed="${width === 'desktop'}">Desktop</button><button type="button" data-w="phone" aria-pressed="${width === 'phone'}">Phone</button></div>
      <button class="btn btn--icon btn--sm" type="button" data-prev title="Previous result"${i === 0 ? ' disabled' : ''}>←</button><button class="btn btn--icon btn--sm" type="button" data-next title="Next result"${i === list.length - 1 ? ' disabled' : ''}>→</button>
      ${live ? `<a class="btn btn--sm" href="${esc(live)}" target="_blank" rel="noopener" title="The published version on the live site — nothing is saved or sent">Open live page ↗</a>` : ''}
      <button class="btn btn--sm" type="button" data-x>Close</button></div></div>
    <div class="pv-note">Showing this draft, with a sample name. ${unpublished ? '<strong>You have unpublished changes</strong> — the live page shows them after you publish.' : 'Same as the live page.'}</div>
    <div class="pv-stage"><iframe class="pv-frame pv-frame--${width}" title="Result page preview: ${esc(a.name)}" sandbox="allow-popups allow-popups-to-escape-sandbox"></iframe></div>`);
  d.classList.add('dlg--wide');
  d.querySelector('iframe').srcdoc = resultPageDoc(a);
  d.querySelector('[data-x]').onclick = () => d.close();
  d.querySelector('[data-prev]').onclick = () => previewResult(i - 1, width);
  d.querySelector('[data-next]').onclick = () => previewResult(i + 1, width);
  $$('[data-pv]', d).forEach((b) => { b.onclick = () => previewResult(Number(b.dataset.pv), width); });
  $$('[data-w]', d).forEach((b) => { b.onclick = () => previewResult(i, b.dataset.w); });
  S.pv = { i, width };
  d.addEventListener('close', () => { d.classList.remove('dlg--wide'); S.pv = null; }, { once: true });
}
// ← / → switch results while the preview is open.
document.addEventListener('keydown', (e) => {
  if (!S.pv || !$('#dlg').open || e.target.closest?.('input,textarea,select')) return;
  if (e.key === 'ArrowLeft' && S.pv.i > 0) { e.preventDefault(); previewResult(S.pv.i - 1, S.pv.width); }
  if (e.key === 'ArrowRight' && S.pv.i < archs().length - 1) { e.preventDefault(); previewResult(S.pv.i + 1, S.pv.width); }
});

// Program pages offered in the picker: everything in Program Pages, plus the
// starter list for programs nobody has built a page for yet.
async function loadPrograms() {
  if (S.programs || S.programsLoading) return S.programsLoading;
  S.programsLoading = (async () => {
    let list = []; let warning = null;
    try { const out = await api('GET', { action: 'quiz-programs' }); list = out.programs || []; warning = out.warning || null; }
    catch (err) { warning = `Couldn't load program pages: ${err.message}`; }
    try {
      const r = await fetch('/program-pages/starters/index.json', { credentials: 'include' });
      if (r.ok) {
        const starters = await r.json();
        const have = new Set(list.map((p) => p.slug));
        for (const st of Array.isArray(starters) ? starters : []) if (st?.slug && !have.has(st.slug)) list.push({ slug: st.slug, name: st.name, status: 'none', url: programUrl(st.slug) });
      }
    } catch { /* starters are optional */ }
    list.sort((a, b) => a.name.localeCompare(b.name));
    S.programs = list; S.programsWarning = warning; S.programsLoading = null;
    if (S.tab === 'results') renderResults(); else renderLint();
  })();
  return S.programsLoading;
}

function programPicker(a) {
  const picked = a.programs || [];
  const cat = S.programs;
  const byslug = new Map((cat || []).map((p) => [p.slug, p]));
  const left = (cat || []).filter((p) => !picked.some((x) => x.slug === p.slug));
  const opt = (p) => `<option value="${esc(p.slug)}">${esc(p.name)}</option>`;
  const groups = [['Live on the website', left.filter((p) => p.status === 'live' || p.status === 'changes')], ['Not published yet', left.filter((p) => p.status === 'draft')], ['No program page yet', left.filter((p) => p.status === 'none')]].filter(([, l]) => l.length);
  return `<div class="field"><span class="lbl">Programs shown with this result</span>
    <div class="picks">${picked.length ? picked.map((p, k) => {
      const c = byslug.get(p.slug); const st = c ? c.status : cat ? 'gone' : null;
      return `<div class="pick" data-pk="${k}"><span class="pick__n">${k + 1}</span><a href="${esc(programUrl(p.slug))}" target="_blank" rel="noopener" title="Open the program page">${esc(c?.name || p.name)} ↗</a>
        ${st && st !== 'live' && st !== 'changes' ? `<span class="chip ${st === 'gone' ? 'chip--bad' : 'chip--changes'}">${st === 'gone' ? 'Page removed' : esc(STATUS_LABEL[st] || st)}</span>` : ''}
        <span class="spacer"></span><button class="btn btn--icon btn--sm" type="button" data-pup title="Move up"${k === 0 ? ' disabled' : ''}>↑</button><button class="btn btn--icon btn--sm" type="button" data-pdown title="Move down"${k === picked.length - 1 ? ' disabled' : ''}>↓</button><button class="btn btn--icon btn--sm btn--danger" type="button" data-prm title="Remove">✕</button></div>`;
    }).join('') : '<div class="picks__empty">No programs picked — only the result text is shown.</div>'}</div>
    ${cat ? `<select class="inp" data-padd style="max-width:420px"${left.length ? '' : ' disabled'}><option value="">${left.length ? '+ Add a program…' : 'Every program is already picked'}</option>${groups.map(([g, l]) => `<optgroup label="${esc(g)}">${l.map(opt).join('')}</optgroup>`).join('')}</select>` : '<span class="help">Loading program pages…</span>'}
    <span class="help">Shown under the result text, in this order, each linking to its page on pacificdiscovery.org/programs/.</span></div>`;
}

function renderResults() {
  const mp = maxPoints();
  if (!S.programs) loadPrograms();
  const legacy = S.programs && archs().some((a) => hasLegacyPrograms(a.html));
  $('#app').innerHTML = `<div class="page"><div id="lint"></div>
    <div class="panel"><h2 class="serif">Results</h2><p class="sub">What visitors see after the quiz. Paste each result's text into its box — plain text is fine (a blank line starts a new paragraph); simple HTML like &lt;strong&gt; and links also work. Then pick the programs to recommend — they're listed under the text as links to their program pages. <strong>Order matters:</strong> when two results tie, the one higher in this list wins.</p>
      ${S.programsWarning ? `<div class="lint lint--warn">${esc(S.programsWarning)}</div>` : ''}
      ${legacy ? `<div class="lint lint--warn" style="display:flex;gap:12px;align-items:center;flex-wrap:wrap"><span style="flex:1;min-width:240px">Some results still name their programs in a “Programs to look at:” sentence. Turn those into picked programs with links?</span><button class="btn btn--sm btn--primary" type="button" id="convert-legacy">Link those programs</button></div>` : ''}
      ${S.legacyNote ? `<div class="lint lint--warn">${S.legacyNote}</div>` : ''}
      ${archs().length ? `<div class="pv-list"><span class="lbl">View the result pages</span>${archs().map((a, i) => `<button class="btn btn--sm" type="button" data-pvopen="${i}">${esc(a.name || a.key)}</button>`).join('')}${S.applySite ? `<span class="help">Previews show your draft. Each preview also links to the live page.</span>` : ''}</div>` : ''}</div>
    ${archs().map((a, i) => `<div class="qcard" data-ai="${i}"><div class="qcard__head"><span class="n">${i + 1}</span><span class="t">${esc(a.name)}</span><span class="reach">up to ${mp[a.key] || 0} pts · key <code>${esc(a.key)}</code></span>
      <button class="btn btn--sm" type="button" data-preview title="See this result page as visitors see it">View page</button>
      <button class="btn btn--sm" type="button" data-email title="Edit what this result's email says">Email</button>
      <button class="btn btn--icon btn--sm" data-up${i === 0 ? ' disabled' : ''}>↑</button><button class="btn btn--icon btn--sm" data-down>↓</button><button class="btn btn--icon btn--sm btn--danger" data-del>✕</button></div>
      <div class="qcard__body"><div class="row2"><div class="field"><label>Name</label><input type="text" data-k="name" value="${esc(a.name)}"></div><div class="field"><label>Heading on the result page</label><input type="text" data-k="headline" value="${esc(a.headline || '')}"></div></div>
      <div class="field"><label>Result text</label><textarea rows="7" data-k="html">${esc(stripProgramsBlock(a.html))}</textarea></div>
      ${programPicker(a)}
      <div class="row2"><div class="field"><label>Button label</label><input type="text" data-k="ctaLabel" value="${esc(a.ctaLabel || '')}" placeholder="Start your application"></div><div class="field"><label>Button link</label><input type="text" data-k="ctaUrl" value="${esc(a.ctaUrl || '/')}"><span class="help"><code>/</code> = the application, prefilled with their name, email and phone.</span></div></div>
      <div class="field" style="max-width:360px"><label>Value saved to HubSpot (“PD quiz result”)</label><input type="text" data-k="hubspotValue" value="${esc(a.hubspotValue || a.name)}"></div></div></div>`).join('')}
    <div class="acts"><button class="btn" id="adda">+ Add a result</button></div></div>`;
  renderLint();
  $$('[data-pvopen]').forEach((b) => { b.onclick = () => previewResult(Number(b.dataset.pvopen)); });
  $$('[data-ai]').forEach((card) => {
    const i = Number(card.dataset.ai); const list = S.draft.archetypes; const a = list[i];
    card.querySelector('[data-preview]').onclick = () => previewResult(i);
    card.querySelector('[data-email]').onclick = () => { S.emailKey = a.key; S.tab = 'email'; render(); };
    $$('[data-k]', card).forEach((el) => el.addEventListener('input', () => {
      if (el.dataset.k === 'html') syncResultHtml(a, el.value);
      else a[el.dataset.k] = el.value;
      if (el.dataset.k === 'name') card.querySelector('.t').textContent = el.value;
      changed();
    }));
    card.querySelector('[data-k=html]').addEventListener('blur', (e) => {
      const body = textToHtml(e.target.value); const before = a.html;
      syncResultHtml(a, body);
      if (a.html !== before) { e.target.value = stripProgramsBlock(a.html); changed(); }
    });
    // program picker
    const progs = () => (a.programs = a.programs || []);
    card.querySelector('[data-padd]')?.addEventListener('change', (e) => {
      const p = S.programs.find((x) => x.slug === e.target.value); if (!p) return;
      progs().push({ slug: p.slug, name: p.name, url: programUrl(p.slug) });
      syncResultHtml(a); changed({ rerender: true });
    });
    $$('[data-pk]', card).forEach((row) => {
      const k = Number(row.dataset.pk);
      row.querySelector('[data-prm]').onclick = () => { progs().splice(k, 1); syncResultHtml(a); changed({ rerender: true }); };
      row.querySelector('[data-pup]').onclick = () => { const l = progs(); if (k > 0) { [l[k - 1], l[k]] = [l[k], l[k - 1]]; syncResultHtml(a); changed({ rerender: true }); } };
      row.querySelector('[data-pdown]').onclick = () => { const l = progs(); if (k < l.length - 1) { [l[k + 1], l[k]] = [l[k], l[k + 1]]; syncResultHtml(a); changed({ rerender: true }); } };
    });
    card.querySelector('[data-up]').onclick = () => { if (i > 0) { [list[i - 1], list[i]] = [list[i], list[i - 1]]; changed({ rerender: true }); } };
    card.querySelector('[data-down]').onclick = () => { if (i < list.length - 1) { [list[i + 1], list[i]] = [list[i], list[i + 1]]; changed({ rerender: true }); } };
    card.querySelector('[data-del]').onclick = async () => {
      if (!(await confirmDialog(`Delete “${a.name}”?`, 'Its scoring on every answer is removed too.'))) return;
      list.splice(i, 1);
      for (const sec of quizSections()) for (const f of sec.fields) for (const [o, ks] of Object.entries(f.scores || {})) { const left = ks.filter((k) => k !== a.key); if (left.length) f.scores[o] = left; else delete f.scores[o]; }
      changed({ rerender: true });
    };
  });
  $('#convert-legacy')?.addEventListener('click', () => {
    const missed = [];
    for (const a of archs()) {
      const r = convertLegacyPrograms(stripProgramsBlock(a.html), S.programs);
      if (!r.found) continue;
      const l = a.programs = a.programs || [];
      for (const p of r.matched) if (!l.some((x) => x.slug === p.slug)) l.push({ slug: p.slug, name: p.name, url: programUrl(p.slug) });
      if (r.unmatched.length) missed.push(`<strong>${esc(a.name)}</strong>: ${r.unmatched.map(esc).join(', ')}`);
      syncResultHtml(a, r.html);
    }
    S.legacyNote = missed.length ? `These programs didn't match a program page, so they weren't added — pick them by hand if they exist:<br>${missed.join('<br>')}` : null;
    changed({ rerender: true });
    toast(missed.length ? 'Programs linked — a few names need picking by hand.' : 'Programs linked.');
  });
  $('#adda').onclick = () => {
    let n = archs().length + 1; while (archs().some((a) => a.key === `result${n}`)) n += 1;
    S.draft.archetypes.push({ key: `result${n}`, name: 'New result', headline: '', html: '', ctaLabel: 'Start your application', ctaUrl: '/', hubspotValue: 'New result' });
    changed({ rerender: true });
  };
}

// ── result email ────────────────────────────────────────────────────────────
// One shared email (subject + body with placeholders) and, per result, its own
// subject and text. Rendered by quiz-kit renderResultEmail — the same code the
// apply site sends with — so the preview on the right is what people get.
const PH_HELP = {
  first_name: 'their first name (the parent\'s, in the parent email)', student_name: "the student's first name", result: 'result name', headline: 'result page heading',
  result_text: "this result's email text (or its page text)", programs: 'the programs picked for the result', button: "the result's button", link: "the button's address",
};
// Two emails share this tab: the student's own (settings.resultEmail, a.email)
// and the parent's (settings.parentEmail, a.parentEmail). S.emailAudience picks.
const isParent = () => S.emailAudience === 'parent';
const ownKey = () => (isParent() ? 'parentEmail' : 'email');
function emailConf() {
  const st = S.draft.settings = S.draft.settings || {};
  const k = isParent() ? 'parentEmail' : 'resultEmail';
  if (!st[k]) st[k] = { ...resultEmailSettings(S.draft, isParent() ? 'parent' : 'student') };
  return st[k];
}
const asksParent = () => (S.draft.steps || []).some((st) => (st.sections || []).some((sec) => (sec.fields || []).some((f) => f.key === 'parentEmail')));
/** Result page text as plain text (a starting point for a result's email). */
function pageText(a) {
  const d = document.createElement('div');
  d.innerHTML = safeHtml(stripProgramsBlock(a.html)).replace(/<\/(p|li|h3|h4)>/gi, '$&\n\n').replace(/<br\s*\/?>/gi, '\n');
  return d.textContent.replace(/\n{3,}/g, '\n\n').trim();
}
function insertAtCursor(el, text) {
  const a = el.selectionStart ?? el.value.length; const b = el.selectionEnd ?? a;
  el.value = el.value.slice(0, a) + text + el.value.slice(b);
  el.focus(); el.selectionStart = el.selectionEnd = a + text.length;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
function renderEmail() {
  const list = archs();
  if (!list.some((a) => a.key === S.emailKey)) S.emailKey = list[0]?.key || null;
  const parent = isParent();
  const aud = parent ? 'parent' : 'student';
  const e = resultEmailSettings(S.draft, aud);
  const own = (a) => a[ownKey()];
  const tag = (a) => `${String(own(a)?.text || '').trim() ? 'Own wording' : parent ? (String(a.email?.text || '').trim() ? "Uses the student's wording" : 'Uses the result page text') : 'Uses the result page text'}${own(a)?.subject ? ' · own subject' : ''}`;
  const phs = RESULT_EMAIL_PLACEHOLDERS.filter((k) => parent || k !== 'student_name');
  const chips = (only) => `<div class="em-chips" role="group" aria-label="Insert a placeholder">${phs.filter((k) => !only || only.includes(k)).map((k) => `<button type="button" data-ph="${k}" title="${esc(PH_HELP[k] || '')}">{${k}}</button>`).join('')}</div>`;
  const onText = parent ? (e.on ? 'On — parents given on the details page get their student\'s result' : 'Off — parents aren\'t emailed') : (e.on ? 'On — every quiz taker gets their result by email' : 'Off — no email is sent');
  const other = resultEmailSettings(S.draft, parent ? 'student' : 'parent').on;
  $('#app').innerHTML = `<div class="page"><div id="lint"></div>
    <div class="pv-tabs" role="tablist" aria-label="Which email" style="margin:0 0 14px">
      <button type="button" role="tab" data-aud="student" aria-selected="${!parent}">Student email <span class="help" style="display:inline">${parent ? (other ? '· on' : '· off') : (e.on ? '· on' : '· off')}</span></button>
      <button type="button" role="tab" data-aud="parent" aria-selected="${parent}">Parent email <span class="help" style="display:inline">${parent ? (e.on ? '· on' : '· off') : (other ? '· on' : '· off')}</span></button></div>
    <div class="em-grid"><div>
    <div class="panel"><h2 class="serif">${parent ? 'Parent email' : 'Result email'}</h2><p class="sub">${parent
      ? 'Sent to the parent or guardian given on the details page, straight after the student finishes, from admissions@pacificdiscovery.org (replies go there too). <code>{first_name}</code> is the parent, <code>{student_name}</code> the student. It\'s logged on the parent\'s own HubSpot contact, and opens and clicks are tracked. Changes go live when you <strong>Publish</strong>.'
      : 'Sent to each person straight after they finish the quiz, from admissions@pacificdiscovery.org (replies go there too). The wording changes with their result. It\'s logged on their HubSpot contact, and opens and clicks are tracked. Changes go live when you <strong>Publish</strong>.'}</p>
      ${parent && !asksParent() ? '<div class="notice notice--warn" style="margin-bottom:12px">The details page doesn\'t ask for a parent email yet, so this never sends. Add it under <strong>Questions &amp; scoring → Details page → + Add parent / guardian details</strong>.</div>' : ''}
      <label class="em-switch${e.on ? ' on' : ''}" id="em-switch"><input type="checkbox" id="em-on"${e.on ? ' checked' : ''}><span><strong>${onText}</strong><span class="help">At most 3 a day to the same address. Each response is emailed once.${parent ? ' Not sent if the parent email is the student\'s own.' : ''}</span></span></label>
      <div class="field"><label for="em-subject">Subject</label><input type="text" id="em-subject" data-em="subject" value="${esc(e.subject)}">${chips(parent ? ['first_name', 'student_name', 'result', 'headline'] : ['first_name', 'result', 'headline'])}<span class="help">A result can have its own subject below.</span></div>
      <div class="field"><label for="em-body">Email</label><textarea id="em-body" data-em="body" rows="16" style="font-size:13px">${esc(e.body)}</textarea>${chips()}
        <span class="help">Plain text. Press Enter for a new line, leave a blank line for a new paragraph, and add more blank lines for extra space. Web addresses become links. Put <code>{result_text}</code>, <code>{programs}</code> and <code>{button}</code> each on a line of their own: that's where the result-specific part, the recommended programs and the button go.</span></div>
      <button class="btn btn--sm" type="button" id="em-reset">Reset to the suggested wording</button></div>
    <div class="panel"><h2 class="serif">${parent ? 'Parent wording for each result' : 'Wording for each result'}</h2><p class="sub">This is what <code>{result_text}</code> becomes${parent ? ' in the parent email. Leave a result blank to use its student wording (or, failing that, its result page text) — fine if that reads well to a parent, but it\'s written to the student.' : '. Leave a result blank to use its result page text.'}</p>
      ${list.map((a) => `<details class="em-res${a.key === S.emailKey ? ' sel' : ''}" data-ek="${esc(a.key)}"${a.key === S.emailKey ? ' open' : ''}><summary>${esc(a.name || a.key)}<span class="tag">${tag(a)}</span></summary><div class="inner">
        <div class="field"><label>Subject for this result <span class="help" style="display:inline">(optional)</span></label><input type="text" data-ef="subject" value="${esc(own(a)?.subject || '')}" placeholder="${esc(e.subject)}"></div>
        <div class="field"><label>${parent ? 'Parent email text for this result' : 'Email text for this result'}</label><textarea data-ef="text" rows="7" placeholder="${parent ? "Leave blank to use this result's student wording. Blank lines make paragraphs." : 'Leave blank to use the result page text. Blank lines make paragraphs; extra blank lines add space.'}">${esc(own(a)?.text || '')}</textarea>${chips(parent ? ['first_name', 'student_name', 'result', 'headline', 'link'] : ['first_name', 'result', 'headline', 'link'])}</div>
        <button class="btn btn--sm" type="button" data-copy${String(own(a)?.text || '').trim() ? ' hidden' : ''}>${parent ? "Start from the student's wording" : 'Start from the result page text'}</button>
      </div></details>`).join('')}</div>
  </div>
  <div class="em-preview"><div class="panel">
    <div class="pv-tabs" role="tablist" style="padding:12px 16px 0;margin:0">${list.map((a) => `<button type="button" role="tab" data-epv="${esc(a.key)}" aria-selected="${a.key === S.emailKey}">${esc(a.name || a.key)}</button>`).join('')}</div>
    <div class="em-meta"><div><b>To:</b> ${parent ? 'jordan.sample@example.com <span class="help" style="display:inline">(sample parent “Jordan”, student “Alex”)</span>' : 'alex.sample@example.com <span class="help" style="display:inline">(sample — first name “Alex”)</span>'}</div><div><b>Subject:</b> <span id="em-subj-out"></span></div></div>
    <iframe id="em-frame" title="Email preview" sandbox="allow-popups allow-popups-to-escape-sandbox"></iframe>
    <div class="em-acts"><button class="btn btn--sm btn--primary" type="button" id="em-test">Send me a test</button><button class="btn btn--sm" type="button" id="em-page">View the result page</button><span class="help" id="em-test-note">Sends this result's draft ${parent ? 'parent ' : ''}email to ${esc(S.user?.email || 'you')}${parent ? ', as the parent of a sample student “Alex”' : ''}.</span></div>
  </div></div></div></div>`;
  renderLint();
  refreshEmailPreview();

  $$('[data-aud]').forEach((b) => { b.onclick = () => { if (S.emailAudience !== b.dataset.aud) { S.emailAudience = b.dataset.aud; renderEmail(); } }; });
  // Each row of placeholder buttons inserts into the box it sits under, at the cursor.
  $$('[data-ph]').forEach((b) => {
    b.addEventListener('mousedown', (ev) => ev.preventDefault()); // keep the cursor where it was
    b.onclick = () => insertAtCursor(b.closest('.field').querySelector('input,textarea'), `{${b.dataset.ph}}`);
  });
  $('#em-on').addEventListener('change', (ev) => { emailConf().on = ev.target.checked; changed({ rerender: true }); });
  $$('[data-em]').forEach((el) => el.addEventListener('input', () => { emailConf()[el.dataset.em] = el.value; changed(); refreshEmailPreview(); }));
  $('#em-reset').onclick = async () => {
    if (!(await confirmDialog(`Reset the shared ${parent ? 'parent ' : ''}email?`, 'The subject and email go back to the suggested wording. Each result\'s own wording is kept.', 'Reset', false))) return;
    const d = parent ? DEFAULT_PARENT_EMAIL : DEFAULT_RESULT_EMAIL;
    Object.assign(emailConf(), { subject: d.subject, body: d.body });
    changed({ rerender: true });
  };
  $$('[data-ek]').forEach((det) => {
    const a = list.find((x) => x.key === det.dataset.ek);
    det.addEventListener('toggle', () => { if (det.open && S.emailKey !== a.key) { S.emailKey = a.key; markEmailSelection(); refreshEmailPreview(); } });
    $$('[data-ef]', det).forEach((el) => el.addEventListener('input', () => {
      const k = ownKey();
      a[k] = { ...(a[k] || {}), [el.dataset.ef]: el.value };
      if (!String(a[k].subject || '').trim()) delete a[k].subject;
      if (!String(a[k].text || '').trim()) delete a[k].text;
      if (!Object.keys(a[k]).length) delete a[k];
      det.querySelector('.tag').textContent = tag(a);
      const copy = det.querySelector('[data-copy]'); if (copy) copy.hidden = !!String(a[k]?.text || '').trim();
      if (S.emailKey !== a.key) { S.emailKey = a.key; markEmailSelection(); }
      changed(); refreshEmailPreview();
    }));
    det.querySelector('[data-copy]')?.addEventListener('click', () => {
      const ta = det.querySelector('[data-ef=text]'); ta.value = parent ? (String(a.email?.text || '').trim() || pageText(a)) : pageText(a); ta.dispatchEvent(new Event('input')); ta.focus();
    });
  });
  $$('[data-epv]').forEach((b) => { b.onclick = () => { S.emailKey = b.dataset.epv; markEmailSelection(); refreshEmailPreview(); }; });
  $('#em-page').onclick = () => previewResult(Math.max(0, list.findIndex((a) => a.key === S.emailKey)));
  $('#em-test').onclick = async (ev) => {
    const errs = lintQuiz(S.draft).filter((l) => l.level === 'error' && /email/i.test(l.message));
    if (errs.length) { toast(esc(errs[0].message), 7000); return; }
    ev.target.disabled = true; const note = $('#em-test-note'); note.textContent = 'Sending…';
    try {
      const out = await api('POST', {}, { action: 'quiz-email-test', draft: S.draft, archetype: S.emailKey, audience: aud });
      note.textContent = `Sent to ${out.to} — check your inbox.`;
    } catch (err) { note.textContent = ''; toast(esc(err.message), 9000); }
    finally { ev.target.disabled = false; }
  };
}
function markEmailSelection() {
  $$('[data-epv]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.epv === S.emailKey)));
  $$('[data-ek]').forEach((d) => d.classList.toggle('sel', d.dataset.ek === S.emailKey));
}
function refreshEmailPreview() {
  clearTimeout(S.emailTimer);
  S.emailTimer = setTimeout(() => {
    const frame = $('#em-frame'); if (!frame || !S.emailKey) return;
    const out = renderResultEmail(S.draft, S.emailKey, isParent()
      ? { audience: 'parent', firstName: 'Jordan', studentName: 'Alex', site: S.applySite || 'https://apply.pacificdiscovery.org' }
      : { firstName: 'Alex', site: S.applySite || 'https://apply.pacificdiscovery.org' });
    if (!out) return;
    $('#em-subj-out').textContent = out.subject;
    frame.srcdoc = out.html.replace('<html><body', '<html><head><base target="_blank"></head><body');
  }, 120);
}

// ── settings ────────────────────────────────────────────────────────────────
function renderSettings() {
  const st = S.draft.settings = S.draft.settings || {};
  const inp = (k, label, help = '', ph = '') => `<div class="field"><label for="st-${k}">${label}</label><input type="text" id="st-${k}" data-s="${k}" value="${esc(st[k] ?? '')}" placeholder="${esc(ph)}">${help ? `<span class="help">${help}</span>` : ''}</div>`;
  $('#app').innerHTML = `<div class="page"><div id="lint"></div>
    <div class="panel"><h2 class="serif">Wording</h2><div class="cols"><div>${inp('introTitle', 'Intro heading')}<div class="field"><label for="st-introBody">Intro text</label><textarea id="st-introBody" data-s="introBody" rows="3">${esc(st.introBody || '')}</textarea></div>${inp('startLabel', 'Start button', '', 'Start the quiz')}</div>
      <div>${inp('contactIntro', 'Text on the details page', '', 'We’ll show your result on the next screen…')}${inp('submitLabel', 'Submit button', '', 'See my result')}${inp('secondaryCtaLabel', 'Second button on the result', '', 'Talk to an advisor')}${inp('secondaryCtaUrl', 'Second button link', 'Leave empty to hide it.')}${inp('programsHeading', 'Heading above the recommended programs', `Shown on every result that has programs picked. Empty = “${DEFAULT_PROGRAMS_HEADING}”.`, DEFAULT_PROGRAMS_HEADING)}
      <label class="check"><input type="checkbox" id="st-scores"${st.showScores ? ' checked' : ''}><span>Show the points for every result under the result</span></label></div></div></div>
    <div class="panel"><h2 class="serif">HubSpot</h2><p class="sub">The quiz is submitted to this HubSpot form with the visitor's HubSpot cookie first, so HubSpot's Original Source is the real channel (not “Offline Sources”). Then the result, every answer, and the source details (UTMs, ad click, landing page, referring site) are written to the contact.</p>
      <div class="field" style="max-width:560px"><label for="st-hubspotFormGuid">HubSpot form ID</label><div style="display:flex;gap:8px"><input type="text" id="st-hubspotFormGuid" data-s="hubspotFormGuid" value="${esc(st.hubspotFormGuid || '')}" placeholder="e.g. 1a2b3c4d-5e6f-…"><button class="btn btn--sm" type="button" id="mkform">Create in HubSpot</button></div><span class="help">Turn off HubSpot's own notification emails for this form if you don't want one per quiz.</span></div>
      <div class="cols"><div class="field"><label for="st-leadStatus">Lead status for new contacts</label><select id="st-leadStatus" data-s="leadStatus">${[['', '— leave as is —'], ['NEW', 'New'], ['OPEN', 'Open'], ['IN_PROGRESS', 'In progress'], ['ATTEMPTED_TO_CONTACT', 'Attempted to contact']].map(([v, l]) => `<option value="${v}"${(st.leadStatus || '') === v ? ' selected' : ''}>${l}</option>`).join('')}</select><span class="help">Never overwrites a lead status someone already set.</span></div>
        ${inp('archetypeProperty', 'Contact property for the result', '', 'pd_quiz_archetype')}${inp('answersProperty', 'Contact property for all answers', '', 'pd_quiz_answers')}</div>
      <p class="sub">Create these properties (and the source ones) with <a href="/lead-sources/">Lead Sources → Set up HubSpot properties</a>.</p></div>
  </div>`;
  renderLint();
  $$('[data-s]').forEach((el) => el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', () => {
    const v = el.value.trim();
    if (el.dataset.s === 'programsHeading') { if (v) st.programsHeading = v; else delete st.programsHeading; for (const a of archs()) if (a.programs?.length) syncResultHtml(a); changed(); return; }
    if (v || el.dataset.s === 'leadStatus') st[el.dataset.s] = v; else delete st[el.dataset.s]; changed();
  }));
  $('#st-scores').addEventListener('change', (e) => { st.showScores = e.target.checked; changed(); });
  $('#mkform').onclick = async (e) => {
    if (st.hubspotFormGuid && !(await confirmDialog('Create another HubSpot form?', 'A form ID is already set. Create a new one and use it instead?', 'Create', false))) return;
    e.target.disabled = true;
    try { const out = await api('POST', {}, { action: 'hubspot-form-create' }); st.hubspotFormGuid = out.id; $('#st-hubspotFormGuid').value = out.id; changed(); toast(`Created “${esc(out.name)}” in HubSpot. Publish to start using it.`, 7000); }
    catch (err) { toast(esc(err.message), 9000); } finally { e.target.disabled = false; }
  };
}

// ── responses ───────────────────────────────────────────────────────────────
async function renderResponses() {
  const r = S.resp;
  $('#app').innerHTML = `<div class="page"><div class="filters"><span id="counts"></span><input class="inp" id="q" placeholder="Search name or email" value="${esc(r.q)}" style="max-width:280px;margin-left:auto"></div><div id="body" class="loading">Loading…</div></div>`;
  let out;
  try { out = await api('GET', { action: 'quiz-responses', q: r.q }); } catch (err) { $('#body').innerHTML = `<div class="notice notice--bad">${esc(err.message)}</div>`; return; }
  r.list = out.responses;
  const nameOf = (k) => S.draft?.archetypes?.find((a) => a.key === k)?.name || k || '—';
  $('#counts').innerHTML = Object.entries(out.counts || {}).map(([k, n]) => `<span class="chan">${esc(nameOf(k))} · ${n}</span>`).join(' ');
  let qt; $('#q').addEventListener('input', (e) => { clearTimeout(qt); qt = setTimeout(() => { r.q = e.target.value; renderResponses(); }, 400); });
  const body = $('#body'); body.classList.remove('loading');
  if (out.warning) { body.innerHTML = `<div class="notice notice--warn">${esc(out.warning)}</div>`; return; }
  if (!r.list.length) { body.innerHTML = '<div class="panel">No quiz responses yet.</div>'; return; }
  body.innerHTML = `<div style="overflow-x:auto"><table class="grid apps"><thead><tr><th>Taken</th><th>Person</th><th>Result</th><th>Came from</th><th>HubSpot</th><th>Result email</th><th></th></tr></thead><tbody>
    ${r.list.map((x) => {
      const c = classify(x.attribution?.first || x.attribution || {});
      const hs = x.sync?.hubspot;
      return `<tr data-id="${x.id}"><td>${new Date(x.created_at).toLocaleString()}</td><td><div class="nm">${esc(`${x.first_name || ''} ${x.last_name || ''}`.trim() || '—')}</div><div class="em">${esc(x.email)}</div></td>
        <td>${S.draft?.archetypes?.some((a) => a.key === x.archetype) ? `<button class="btn--link" type="button" data-pvres title="View this result page">${esc(nameOf(x.archetype))}</button>` : esc(nameOf(x.archetype))}</td><td><span class="chan">${esc(c.channel)}</span><div class="em">${esc([c.source, c.campaign].filter(Boolean).join(' › '))}</div></td>
        <td>${hs?.ok ? `<span class="chip chip--live">Synced</span>${x.sync?.form?.ok ? '' : ' <span class="chip chip--changes" title="Not submitted to the HubSpot form — Original Source may say Offline">no form</span>'}` : hs ? `<span class="chip chip--bad" title="${esc(hs.error || '')}">Failed</span>` : '<span class="chip chip--draft">Pending</span>'}
          ${x.hubspot_contact_id ? ` <a href="https://app.hubspot.com/contacts/3855728/record/0-1/${esc(x.hubspot_contact_id)}" target="_blank" rel="noopener">open ↗</a>` : ''}</td>
        <td>${emailChip(x.sync?.email)}${x.sync?.parentEmail ? `<div class="em" style="margin-top:4px">Parent: ${emailChip(x.sync.parentEmail)}</div>` : ''}</td>
        <td><button class="btn btn--sm" data-view>Answers</button> <button class="btn btn--sm" data-resync title="Send to HubSpot again">Resend</button>${x.sync?.email ? ` <button class="btn btn--sm" data-reemail title="Email them their result again">Email again</button>` : ''}${x.sync?.parentEmail ? ` <button class="btn btn--sm" data-reparent title="Email the parent again">Email parent again</button>` : ''}</td></tr>`;
    }).join('')}</tbody></table></div>`;
  $$('tr[data-id]').forEach((tr) => {
    const x = r.list.find((y) => y.id === tr.dataset.id);
    tr.querySelector('[data-view]').onclick = () => showResponse(x);
    tr.querySelector('[data-pvres]')?.addEventListener('click', () => previewResult(archs().findIndex((a) => a.key === x.archetype)));
    tr.querySelector('[data-reemail]')?.addEventListener('click', async (e) => {
      if (!(await confirmDialog(`Email ${x.first_name || x.email} their result again?`, `Sends the published result email for “${nameOf(x.archetype)}” to ${x.email}.`, 'Send', false))) return;
      e.target.disabled = true;
      try { await api('POST', {}, { action: 'quiz-email-resend', id: x.id }); toast(`Sent to ${esc(x.email)}.`); renderResponses(); }
      catch (err) { toast(esc(err.message), 8000); e.target.disabled = false; }
    });
    tr.querySelector('[data-reparent]')?.addEventListener('click', async (e) => {
      const to = x.sync.parentEmail.to || 'the parent';
      if (!(await confirmDialog(`Email ${esc(to)} again?`, `Sends the published parent email for “${nameOf(x.archetype)}” to ${to}.`, 'Send', false))) return;
      e.target.disabled = true;
      try { await api('POST', {}, { action: 'quiz-email-resend', id: x.id, audience: 'parent' }); toast(`Sent to ${esc(to)}.`); renderResponses(); }
      catch (err) { toast(esc(err.message), 8000); e.target.disabled = false; }
    });
    tr.querySelector('[data-resync]').onclick = async (e) => {
      e.target.disabled = true;
      try { const o = await api('POST', {}, { action: 'quiz-resync', id: x.id }); toast(o.result?.error ? `HubSpot: ${esc(o.result.error)}` : 'Sent to HubSpot again.'); renderResponses(); }
      catch (err) { toast(esc(err.message), 7000); e.target.disabled = false; }
    };
  });
}
function emailChip(m) {
  if (!m) return '<span class="em" title="Sent only while the result email is on">—</span>';
  const when = m.at ? new Date(m.at).toLocaleString() : '';
  if (m.status === 'sent') return `<span class="chip chip--live" title="${esc(`${m.subject || ''} · ${when}`)}">Sent</span>${m.hubspot?.error ? ' <span class="chip chip--changes" title="' + esc(m.hubspot.error) + '">not on HubSpot</span>' : ''}`;
  if (m.status === 'failed') return `<span class="chip chip--bad" title="${esc(m.error || '')}">Failed</span>`;
  if (m.status === 'skipped') return `<span class="chip chip--draft" title="${esc(m.error || '')}">Not sent</span>`;
  return '<span class="chip chip--draft">Sending…</span>';
}
/** Extra details-page answers (beyond name / email / phone) for the response dialog. */
function detailRows(x) {
  const extra = (S.draft ? contactSection().fields : []).filter((f) => !STUDENT_KEYS.includes(f.key));
  const phone = x.phone ? `<dt>Phone</dt><dd>${esc(x.phone)}</dd>` : '';
  const p = x.sync?.parent;
  const parent = p ? `<dt>Parent contact</dt><dd>${p.ok ? (p.contactId ? `<a href="https://app.hubspot.com/contacts/3855728/record/0-1/${esc(p.contactId)}" target="_blank" rel="noopener">open ↗</a> ${p.created ? '(new)' : '(existing)'}${p.label ? ` · “${esc(p.label)}” label` : ' · no Parent label found'}` : esc(p.skipped || '—')) : `<span class="chip chip--bad">${esc(p.error || 'failed')}</span>`}</dd>` : '';
  if (!extra.length && !phone && !parent) return '';
  return `<h3>Details</h3>${phone}${extra.map((f) => { const v = x.answers?.[f.key]; const t = v == null || v === '' ? '—' : valueText(f, v); return `<dt>${esc(f.label)}</dt><dd>${esc(t || '—')}</dd>`; }).join('')}${parent}`;
}
function showResponse(x) {
  const qs = S.draft ? S.draft.steps.find((s) => s.key === 'quiz').sections.map((s) => s.fields[0]) : [];
  const a = x.attribution || {};
  const touch = (t) => (t ? Object.entries(t).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('') : '<dt>—</dt><dd></dd>');
  const scored = S.draft ? scoreQuiz(S.draft, x.answers || {}) : null;
  const d = openDialog(`<div class="dlg-head"><h2 class="serif">${esc(`${x.first_name || ''} ${x.last_name || ''}`)}</h2><button class="btn btn--sm" data-x>Close</button></div><div class="dlg-body">
    <dl class="ans">${detailRows(x)}<h3>Answers</h3>${qs.map((f) => `<dt>${esc(f.label)}</dt><dd>${esc(Array.isArray(x.answers?.[f.key]) ? x.answers[f.key].join(', ') : x.answers?.[f.key] ?? '—')}</dd>`).join('')}
    <h3>Points</h3>${Object.entries(x.scores || {}).map(([k, n]) => `<dt>${esc(S.draft?.archetypes?.find((y) => y.key === k)?.name || k)}</dt><dd>${n}</dd>`).join('')}
    ${scored && scored.archetype !== x.archetype ? `<dt>With today's scoring</dt><dd>${esc(S.draft.archetypes.find((y) => y.key === scored.archetype)?.name || scored.archetype)}</dd>` : ''}
    <h3>First visit</h3>${touch(a.first)}<h3>Latest visit before the quiz</h3>${touch(a.last)}
    <h3>HubSpot</h3><dt>Visitor cookie sent</dt><dd>${a.hutk ? 'Yes' : 'No (blocked or first page view)'}</dd><dt>Sync</dt><dd>${esc(JSON.stringify(x.sync || {}, null, 1))}</dd></dl></div>`);
  d.querySelector('[data-x]').onclick = () => d.close();
}

boot();
