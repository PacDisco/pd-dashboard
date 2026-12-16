// apply-form/referral-editor.js — editor for the referral form (pd-apply /refer).
//
// The form is one JSON document stored in apply_forms as 'pd-referral' (see
// referral-kit.mjs for its shape). Changes autosave as a draft; visitors only
// see them after Publish. Each referral lands in the `referrals` table
// (MIGRATION-referral.sql) and creates/links two HubSpot contacts.

import { esc } from '/apply-form/form-kit.mjs';
import { lintReferral, CORE_FIELDS, DEFAULT_ASSOCIATION_LABEL } from '/apply-form/referral-kit.mjs';
import { classify } from '/apply-form/attribution-kit.mjs';
import { mergeSettings as mergeLinkSettings, fill as fillText, textVars, settingsFor, commissionText, KINDS, KIND_LABELS, NO_REWARD_KINDS, NO_DISCOUNT_KINDS } from '/apply-form/referral-links-kit.mjs';

const API = '/api/apply-forms';
const SAVE_DELAY = 1200;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const clone = (x) => JSON.parse(JSON.stringify(x));
const S = { user: null, form: null, draft: null, rev: 0, lint: [], applySite: null, tab: 'form', open: new Set(), hubspot: null,
  saveTimer: null, saving: false, dirty: false, saveError: null, refs: { q: '', type: '', list: [] },
  links: { q: '', view: 'due', data: null, form: null, kind: 'student' } };

const PAGES = [['referrer', 'About the person referring', 'Their own HubSpot contact is created or updated (with their real Original Source).'],
  ['friend', 'Who they’re referring', 'Becomes a new lead in HubSpot, linked to the referrer as “Referred by”.']];
const TYPES = [['text', 'Short text'], ['textarea', 'Long text'], ['email', 'Email'], ['phone', 'Phone'], ['date', 'Date'], ['select', 'Dropdown (pick one)'], ['radio', 'Pick one'], ['checkbox', 'Pick several']];
const CHOICE = ['radio', 'select', 'checkbox'];

async function api(method, params = {}, body) {
  const qs = new URLSearchParams({ form: 'referral', ...params }).toString();
  const res = await fetch(`${API}?${qs}`, { method, credentials: 'include', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify({ form: 'referral', ...body }) : undefined });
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
function openDialog(html) { const d = $('#dlg'); d.innerHTML = html; d.showModal(); return d; }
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
  S.dirty = true; S.lint = lintReferral(S.draft);
  setSaveState('Unsaved changes');
  clearTimeout(S.saveTimer); S.saveTimer = setTimeout(save, SAVE_DELAY);
  // Deferred: a field blurred by the re-render itself can fire `change` mid-render.
  if (rerender) queueMicrotask(render); else { updateChrome(); renderLint(); }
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
    if (err.status === 409) { notice('bad', 'Someone else changed the form. <button class="btn btn--sm" id="reload">Reload their version</button>'); $('#reload')?.addEventListener('click', () => location.reload()); }
    setSaveState(`Not saved — ${err.message}`, true);
  } finally { S.saving = false; updateChrome(); }
}
function setSaveState(t, err = false) { const el = $('#save-state'); el.textContent = t; el.classList.toggle('err', err); }
function updateChrome() {
  const f = S.form;
  $('#status-chip').innerHTML = !f ? '' : !f.publishedRev ? '<span class="chip chip--draft" title="The referral page shows nothing until you publish">Not published yet</span>'
    : (f.changes || S.dirty) ? '<span class="chip chip--changes">Unpublished changes</span>' : '<span class="chip chip--live">Live</span>';
  $('#btn-discard').classList.toggle('hidden', !(f?.publishedRev && f.changes));
  const errs = S.lint.filter((l) => l.level === 'error').length;
  const pub = $('#btn-publish');
  pub.disabled = !S.form || !S.user?.canPublish || errs > 0;
  pub.title = !S.user?.canPublish ? 'Publishing needs an admin or admissions lead.' : errs ? 'Fix the problems listed first.' : 'Make these changes live';
  if (S.applySite) { $('#open-live').href = `${S.applySite}/refer`; $('#open-preview').href = `${S.applySite}/refer?preview=1`; }
  else { $('#open-live').classList.add('hidden'); $('#open-preview').classList.add('hidden'); }
}
async function publish() {
  clearTimeout(S.saveTimer); await save();
  if (S.dirty || S.saveError) { toast('Save failed — fix that first.'); return; }
  const note = await promptDialog('Publish the referral form', 'Visitors see these changes within about 30 seconds. Add a short note (optional).', 'e.g. Added a question for partners');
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
  if (location.hash === '#links') S.tab = 'links';
  $$('.tabs [data-tab]').forEach((b) => b.addEventListener('click', () => { S.tab = b.dataset.tab; history.replaceState(null, '', S.tab === 'links' ? '#links' : location.pathname); render(); }));
  $('#btn-publish').onclick = publish; $('#btn-discard').onclick = discard; $('#btn-versions').onclick = versions;
  window.addEventListener('beforeunload', (e) => { if (S.dirty || S.saving) { e.preventDefault(); e.returnValue = ''; } });
  render();
}

function render() {
  $$('.tabs [data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === S.tab)));
  updateChrome();
  if (S.tab === 'links') return renderLinks();
  if (!S.draft && S.tab !== 'referrals') return renderInit();
  if (S.tab === 'form') return renderForm();
  if (S.tab === 'wording') return renderWording();
  if (S.tab === 'hubspot') return renderHubspot();
  return renderReferrals();
}
function renderInit() {
  $('#app').innerHTML = `<div class="page"><div class="panel"><h2 class="serif">Set up the referral form</h2>
    <p class="sub">Starts with two short pages — about the person referring (past or current student, parent, counselor/partner, or staff) and about who they're referring — plus a permission box. Edit anything before you publish; nothing is public until then.</p>
    <button class="btn btn--primary" id="init">Set up the referral form</button></div></div>`;
  $('#init').onclick = async () => {
    try {
      const seed = await (await fetch('/apply-form/referral-seed.json')).json();
      const out = await api('POST', {}, { action: 'init', schema: seed });
      load(out.form, out.lint); render();
    } catch (err) { toast(esc(err.message), 7000); }
  };
}
function renderLint() {
  const el = $('#lint'); if (!el) return;
  const errs = S.lint.filter((l) => l.level === 'error'); const warns = S.lint.filter((l) => l.level !== 'error');
  el.innerHTML = `${errs.length ? `<div class="lint lint--error"><strong>Fix before publishing</strong><ul>${errs.map((l) => `<li>${esc(l.message)}</li>`).join('')}</ul></div>` : ''}${warns.length ? `<div class="lint lint--warn"><strong>Check</strong><ul>${warns.map((l) => `<li>${esc(l.message)}</li>`).join('')}</ul></div>` : ''}`;
}

// ── form ────────────────────────────────────────────────────────────────────
const step = (k) => S.draft.steps.find((s) => s.key === k);
const section = (k) => { const st = step(k); st.sections = st.sections?.length ? st.sections : [{ key: k, fields: [] }]; return st.sections[0]; };
const typeField = () => section('referrer').fields.find((f) => f.key === 'referrerType');
const typeOptions = () => typeField()?.options || [];
const isCore = (f) => !!CORE_FIELDS[f.key];
/** Which "I am…" options a field is limited to (null = everyone). */
function shownFor(f) {
  const rules = f.showIf?.rules || [];
  if (!rules.length || !rules.every((r) => r.field === 'referrerType' && r.op === 'equals')) return null;
  return rules.map((r) => r.value);
}
function setShownFor(f, values) {
  const all = typeOptions();
  if (!values.length || values.length === all.length) delete f.showIf;
  else f.showIf = { match: 'any', rules: values.map((v) => ({ field: 'referrerType', op: 'equals', value: v })) };
}

function renderForm() {
  $('#app').innerHTML = `<div class="page"><div id="lint"></div>
    <div class="panel"><h2 class="serif">How a referral works</h2>
      <div class="flow"><div class="box"><strong>Page 1 · ${esc(PAGES[0][1])}</strong>${esc(PAGES[0][2])}</div><span>→</span><div class="box"><strong>Page 2 · ${esc(PAGES[1][1])}</strong>${esc(PAGES[1][2])}</div></div>
      <p class="sub" style="margin-top:12px">Fields marked <span class="lock">core</span> are what the referral relies on — you can reword them but not remove them. Add your own questions to either page, and limit any of them to particular kinds of referrer (e.g. only ask partners for their organisation).</p></div>
    ${PAGES.map(([k, title]) => {
      const sec = section(k);
      return `<div class="panel" data-page="${k}"><h2 class="serif">${esc(title)}</h2>
        <div class="field" style="max-width:520px"><label>Heading on this page</label><input type="text" data-sectitle value="${esc(sec.title || '')}"></div>
        ${sec.fields.map((f, i) => fieldCard(k, f, i, sec.fields.length)).join('')}
        <div class="acts"><button class="btn" type="button" data-addf>+ Add a question</button></div></div>`;
    }).join('')}</div>`;
  renderLint();
  bindForm();
}

function fieldCard(page, f, i, n) {
  const id = `${page}:${f.key}`;
  const open = S.open.has(id);
  const core = isCore(f);
  const limited = shownFor(f);
  const opts = typeOptions();
  const hsProps = S.hubspot?.contactProps || [];
  const hsVal = typeof f.hubspot?.contact === 'string' ? f.hubspot.contact : '';
  return `<div class="qcard${open ? '' : ' closed'}" data-f="${i}">
    <div class="qcard__head"><span class="n">${i + 1}</span><span class="t" data-toggle>${esc(f.label || '(no question)')}</span>
      ${core ? '<span class="lock">core</span>' : ''}${limited ? `<span class="chip chip--info" title="${esc(limited.join(', '))}">${limited.length === 1 ? esc(limited[0].split(' ').slice(0, 4).join(' ')) + '…' : `${limited.length} referrer types`}</span>` : ''}${f.required ? '<span class="reach">required</span>' : ''}
      <button class="btn btn--icon btn--sm" type="button" data-up title="Move up"${i === 0 ? ' disabled' : ''}>↑</button>
      <button class="btn btn--icon btn--sm" type="button" data-down title="Move down"${i === n - 1 ? ' disabled' : ''}>↓</button>
      <button class="btn btn--icon btn--sm btn--danger" type="button" data-del title="${core ? 'Core field — can’t be removed' : 'Delete question'}"${core ? ' disabled' : ''}>✕</button></div>
    <div class="qcard__body">
      <div class="field"><label>Question</label><input type="text" data-k="label" value="${esc(f.label)}"></div>
      <div class="row2"><div class="field"><label>Answer type</label>${core || ['fullname'].includes(f.type)
        ? `<input type="text" disabled value="${esc({ fullname: 'First + last name', radio: 'Pick one', email: 'Email', checkbox: 'Tick box' }[f.type] || f.type)}">`
        : `<select data-k="type">${TYPES.map(([v, l]) => `<option value="${v}"${f.type === v ? ' selected' : ''}>${l}</option>`).join('')}</select>`}</div>
        <div class="field"><label>Hint under the question</label><input type="text" data-k="help" value="${esc(f.help || '')}"></div></div>
      <label class="check"><input type="checkbox" data-k="required"${f.required ? ' checked' : ''}${core && f.key !== 'consent' ? ' disabled' : ''}><span>Required</span></label>
      ${CHOICE.includes(f.type) ? `<div class="field"><label>${f.key === 'consent' ? 'Text next to the tick box' : 'Answers — one per line'}</label><textarea rows="${Math.min(8, Math.max(2, (f.options || []).length + 1))}" data-opts>${esc((f.options || []).join('\n'))}</textarea>
        ${f.key === 'referrerType' ? '<span class="help">These are the kinds of referrer. Renaming one keeps the questions limited to it.</span>' : ''}</div>` : ''}
      ${!core && opts.length ? `<div class="field"><span class="lbl">Ask this when the referrer is…</span><div class="archs">${opts.map((o) => `<button type="button" data-show="${esc(o)}" aria-pressed="${!limited || limited.includes(o)}">${esc(o)}</button>`).join('')}</div><span class="help">All selected = everyone is asked.</span></div>` : ''}
      ${!core && f.type !== 'fullname' ? `<details class="adv"${hsVal ? ' open' : ''}><summary>HubSpot</summary><div class="field"><label>Also save this answer to a property on ${page === 'referrer' ? 'the referrer’s' : 'the referred person’s'} contact (optional)</label>
        <select data-k="hubspot"><option value="">— only in “PD referral details” —</option>${hsProps.map((p) => `<option value="${esc(p.name)}"${hsVal === p.name ? ' selected' : ''}>${esc(p.label)} (${esc(p.name)})</option>`).join('')}${hsVal && !hsProps.some((p) => p.name === hsVal) ? `<option selected value="${esc(hsVal)}">${esc(hsVal)}</option>` : ''}</select>
        <span class="help">Every answer is always written to the referred person's “PD referral details”.</span></div></details>` : ''}
    </div></div>`;
}

function bindForm() {
  if (!S.hubspot) api('GET', { action: 'hubspot' }).then((h) => { S.hubspot = h; if (S.tab === 'form' && S.open.size) renderForm(); }).catch(() => { S.hubspot = { contactProps: [] }; });
  $$('[data-page]').forEach((panel) => {
    const page = panel.dataset.page; const sec = section(page); const list = sec.fields;
    panel.querySelector('[data-sectitle]').addEventListener('input', (e) => { sec.title = e.target.value; const st = step(page); st.title = e.target.value || st.title; changed(); });
    panel.querySelector('[data-addf]').onclick = () => {
      const used = new Set(S.draft.steps.flatMap((s) => s.sections.flatMap((x) => x.fields.map((f) => f.key))));
      let n = 1; while (used.has(`${page}Q${n}`)) n += 1;
      const key = `${page}Q${n}`;
      list.push({ key, type: 'text', label: 'New question', required: false });
      S.open.add(`${page}:${key}`); changed({ rerender: true });
    };
    $$('[data-f]', panel).forEach((card) => {
      const i = Number(card.dataset.f); const f = list[i]; const id = `${page}:${f.key}`;
      card.querySelector('[data-toggle]').onclick = () => { S.open.has(id) ? S.open.delete(id) : S.open.add(id); card.classList.toggle('closed'); };
      card.querySelector('[data-up]').onclick = () => { if (i > 0) { [list[i - 1], list[i]] = [list[i], list[i - 1]]; changed({ rerender: true }); } };
      card.querySelector('[data-down]').onclick = () => { if (i < list.length - 1) { [list[i + 1], list[i]] = [list[i], list[i + 1]]; changed({ rerender: true }); } };
      card.querySelector('[data-del]').onclick = async () => { if (!isCore(f) && await confirmDialog('Delete this question?', f.label || '')) { list.splice(i, 1); changed({ rerender: true }); } };
      $$('[data-k]', card).forEach((el) => el.addEventListener(el.tagName === 'SELECT' || el.type === 'checkbox' ? 'change' : 'input', () => {
        const k = el.dataset.k;
        if (k === 'required') f.required = el.checked;
        else if (k === 'hubspot') { if (el.value) f.hubspot = { contact: el.value }; else delete f.hubspot; }
        else if (k === 'type') { f.type = el.value; if (CHOICE.includes(f.type)) f.options = f.options?.length ? f.options : ['Option 1', 'Option 2']; else delete f.options; changed({ rerender: true }); return; }
        else if (k === 'help') { if (el.value) f.help = el.value; else delete f.help; }
        else { f[k] = el.value; if (k === 'label') card.querySelector('[data-toggle]').textContent = el.value || '(no question)'; }
        changed();
      }));
      card.querySelector('[data-opts]')?.addEventListener('change', (e) => {
        const old = f.options || [];
        const next = [...new Set(e.target.value.split('\n').map((s) => s.trim()).filter(Boolean))];
        if (next.join('\n') === old.join('\n')) return;
        if (!next.length) { e.target.value = old.join('\n'); toast('Keep at least one answer.'); return; }
        f.options = next;
        if (f.key === 'referrerType') renameTypes(old, next);
        changed({ rerender: true });
      });
      $$('[data-show]', card).forEach((b) => b.onclick = () => {
        const cur = new Set(shownFor(f) || typeOptions());
        cur.has(b.dataset.show) ? cur.delete(b.dataset.show) : cur.add(b.dataset.show);
        if (!cur.size) { toast('Pick at least one kind of referrer.'); return; }
        setShownFor(f, typeOptions().filter((o) => cur.has(o)));
        changed({ rerender: true });
      });
    });
  });
}

/** "I am…" options changed: keep conditions pointing at the right option (same position = renamed). */
function renameTypes(old, next) {
  const map = new Map();
  if (old.length === next.length) old.forEach((o, i) => map.set(o, next[i]));
  for (const st of S.draft.steps) for (const sec of st.sections) for (const f of sec.fields) {
    const rules = f.showIf?.rules; if (!rules) continue;
    for (const r of rules) if (r.field === 'referrerType' && map.has(r.value)) r.value = map.get(r.value);
    f.showIf.rules = rules.filter((r) => r.field !== 'referrerType' || next.includes(r.value));
    if (!f.showIf.rules.length) delete f.showIf;
  }
}

// ── wording ─────────────────────────────────────────────────────────────────
function settingInput(st, k, label, help = '', ph = '', area = false) {
  return `<div class="field"><label for="st-${k}">${label}</label>${area
    ? `<textarea id="st-${k}" data-s="${k}" rows="3" placeholder="${esc(ph)}">${esc(st[k] ?? '')}</textarea>`
    : `<input type="text" id="st-${k}" data-s="${k}" value="${esc(st[k] ?? '')}" placeholder="${esc(ph)}">`}${help ? `<span class="help">${help}</span>` : ''}</div>`;
}
function bindSettings(st) {
  $$('[data-s]').forEach((el) => el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', () => {
    const v = el.value.trim(); if (v || el.dataset.s === 'leadStatus') st[el.dataset.s] = v; else delete st[el.dataset.s]; changed();
  }));
}
function renderWording() {
  const st = S.draft.settings = S.draft.settings || {};
  $('#app').innerHTML = `<div class="page"><div id="lint"></div>
    <div class="panel"><h2 class="serif">Wording</h2><div class="cols">
      <div>${settingInput(st, 'introTitle', 'Heading at the top', '', 'Know someone who’d love a gap year?')}${settingInput(st, 'introBody', 'Intro text', 'Plain text; a blank line starts a new paragraph.', '', true)}${settingInput(st, 'submitLabel', 'Submit button', '', 'Send referral')}</div>
      <div>${settingInput(st, 'thanksTitle', 'Thank-you heading', '', 'Thank you!')}${settingInput(st, 'thanksBody', 'Thank-you text', '', '', true)}${settingInput(st, 'anotherLabel', '“Refer someone else” button', 'Starts a new referral with the referrer’s details already filled in. Leave empty to hide it.', 'Refer someone else')}</div>
    </div></div>
    <div class="panel"><h2 class="serif">Sharing the form</h2><p class="sub">Link straight to it from emails and the alumni newsletter. You can prefill who's referring — handy in an email to alumni or partners:</p>
      <div class="kv"><code>${esc(S.applySite || 'https://apply.pacificdiscovery.org')}/refer?type=${encodeURIComponent(typeOptions()[0] || '')}&amp;email=alum@example.com</code></div>
      <p class="sub">Add normal UTM tags (<code>utm_source=newsletter</code> …) to see in Lead Sources where referrers came from.</p></div></div>`;
  renderLint();
  bindSettings(st);
}

// ── hubspot ─────────────────────────────────────────────────────────────────
function renderHubspot() {
  const st = S.draft.settings = S.draft.settings || {};
  const props = S.hubspot?.contactProps || [];
  if (!S.hubspot) api('GET', { action: 'hubspot' }).then((h) => { S.hubspot = h; if (S.tab === 'hubspot') renderHubspot(); }).catch(() => { S.hubspot = { contactProps: [] }; });
  $('#app').innerHTML = `<div class="page"><div id="lint"></div>
    <div class="panel"><h2 class="serif">What happens in HubSpot</h2>
      <ul style="margin:0 0 12px;padding-left:18px;font-size:13px">
        <li><strong>The referrer</strong> is submitted to the HubSpot form below with their visitor cookie, so their Original Source is the real channel. Their “PD referrer type” is set and each referral is added to “PD referrals made”.</li>
        <li><strong>The referred person</strong> is created (or updated) through the API <em>without</em> the cookie — the referrer's browsing isn't pinned on their friend. They get the lead status below, “PD referred by”, “PD referral date” and every answer in “PD referral details”. An existing lead status, owner or lifecycle stage is never overwritten.</li>
        <li>The two contacts are <strong>associated</strong> with the label “${esc(st.associationLabel || DEFAULT_ASSOCIATION_LABEL)}”, so the referrer shows on the referred person's record (and the other way round).</li></ul>
      <button class="btn btn--sm" type="button" id="hs-setup">Set up HubSpot properties &amp; association label</button> <span class="help" id="hs-setup-out"></span></div>
    <div class="panel"><h2 class="serif">Settings</h2><div class="cols"><div>
      <div class="field"><label for="st-hubspotFormGuid">HubSpot form ID (for the referrer)</label><div style="display:flex;gap:8px"><input type="text" id="st-hubspotFormGuid" data-s="hubspotFormGuid" value="${esc(st.hubspotFormGuid || '')}" placeholder="e.g. 1a2b3c4d-5e6f-…"><button class="btn btn--sm" type="button" id="mkform">Create in HubSpot</button></div><span class="help">Turn off HubSpot's own notification emails for this form if you don't want one per referral.</span></div>
      <div class="field"><label for="st-leadStatus">Lead status for the referred person</label><select id="st-leadStatus" data-s="leadStatus">${[['', '— leave as is —'], ['NEW', 'New'], ['OPEN', 'Open'], ['IN_PROGRESS', 'In progress'], ['ATTEMPTED_TO_CONTACT', 'Attempted to contact']].map(([v, l]) => `<option value="${v}"${(st.leadStatus || '') === v ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
      ${settingInput(st, 'associationLabel', 'Association label', 'Must match a contact↔contact label in HubSpot — the setup button creates it.', DEFAULT_ASSOCIATION_LABEL)}</div>
      <div><div class="field"><label for="st-howFoundProperty">Also set this property on the referred person (optional)</label><select id="st-howFoundProperty" data-s="howFoundProperty"><option value="">— none —</option>${props.map((p) => `<option value="${esc(p.name)}"${st.howFoundProperty === p.name ? ' selected' : ''}>${esc(p.label)} (${esc(p.name)})</option>`).join('')}${st.howFoundProperty && !props.some((p) => p.name === st.howFoundProperty) ? `<option selected value="${esc(st.howFoundProperty)}">${esc(st.howFoundProperty)}</option>` : ''}</select><span class="help">e.g. “How did you find us?” = Referral. Use a value that property accepts.</span></div>
      ${settingInput(st, 'howFoundValue', '…to this value', '', 'Referral')}
      ${settingInput(st, 'notifyEmails', 'Email these people about each referral (optional)', 'Comma separated, e.g. admissions@pacificdiscovery.org', '')}</div></div></div></div>`;
  renderLint();
  bindSettings(st);
  $('#mkform').onclick = async (e) => {
    if (st.hubspotFormGuid && !(await confirmDialog('Create another HubSpot form?', 'A form ID is already set. Create a new one and use it instead?', 'Create', false))) return;
    e.target.disabled = true;
    try { const out = await api('POST', {}, { action: 'hubspot-form-create' }); st.hubspotFormGuid = out.id; $('#st-hubspotFormGuid').value = out.id; changed(); toast(`Created “${esc(out.name)}” in HubSpot. Publish to start using it.`, 7000); }
    catch (err) { toast(esc(err.message), 9000); } finally { e.target.disabled = false; }
  };
  $('#hs-setup').onclick = async (e) => {
    e.target.disabled = true; $('#hs-setup-out').textContent = 'Working…';
    try {
      const out = await api('POST', {}, { action: 'referral-hubspot-setup' });
      $('#hs-setup-out').innerHTML = [out.created.length ? `Created: ${esc(out.created.join(', '))}.` : '', out.existing.length ? `Already there: ${esc(out.existing.join(', '))}.` : '', out.failed.length ? `<span style="color:var(--bad)">Failed: ${out.failed.map((f) => esc(`${f.name} (${f.error})`)).join('; ')}</span>` : ''].filter(Boolean).join(' ');
    } catch (err) { $('#hs-setup-out').textContent = err.message; } finally { e.target.disabled = false; }
  };
}

// ── referrals ───────────────────────────────────────────────────────────────
const full = (f, l) => `${f || ''} ${l || ''}`.trim() || '—';
async function renderReferrals() {
  const r = S.refs;
  const types = S.draft ? typeOptions() : [];
  $('#app').innerHTML = `<div class="page"><div class="filters"><button class="chipbtn" data-type="" aria-pressed="${!r.type}">All</button>${types.map((t) => `<button class="chipbtn" data-type="${esc(t)}" aria-pressed="${r.type === t}">${esc(t)} <span id="n-${esc(t)}"></span></button>`).join('')}
    <input class="inp" id="q" placeholder="Search either person's name or email" value="${esc(r.q)}" style="max-width:300px;margin-left:auto"></div><div id="body" class="loading">Loading…</div></div>`;
  $$('[data-type]').forEach((b) => b.onclick = () => { r.type = b.dataset.type; renderReferrals(); });
  let qt; $('#q').addEventListener('input', (e) => { clearTimeout(qt); qt = setTimeout(() => { r.q = e.target.value; renderReferrals(); }, 400); });
  let out;
  try { out = await api('GET', { action: 'referrals', q: r.q, type: r.type }); } catch (err) { $('#body').innerHTML = `<div class="notice notice--bad">${esc(err.message)}</div>`; return; }
  r.list = out.referrals;
  for (const [t, n] of Object.entries(out.counts || {})) { const el = document.getElementById(`n-${t}`); if (el) el.textContent = `· ${n}`; }
  const body = $('#body'); body.classList.remove('loading');
  if (out.warning) { body.innerHTML = `<div class="notice notice--warn">${esc(out.warning)}</div>`; return; }
  if (!r.list.length) { body.innerHTML = `<div class="panel">${r.q || r.type ? 'No referrals match.' : 'No referrals yet.'}</div>`; return; }
  const hsLink = (id) => (id ? ` <a href="https://app.hubspot.com/contacts/3855728/record/0-1/${esc(id)}" target="_blank" rel="noopener">open ↗</a>` : '');
  const chip = (x) => (x?.ok ? '<span class="chip chip--live">Synced</span>' : x ? `<span class="chip chip--bad" title="${esc(x.error || '')}">Failed</span>` : '<span class="chip chip--draft">Pending</span>');
  body.innerHTML = `<div style="overflow-x:auto"><table class="grid apps"><thead><tr><th>When</th><th>Referred</th><th>Referred by</th><th>Came from</th><th>HubSpot</th><th></th></tr></thead><tbody>
    ${r.list.map((x) => {
      const c = classify(x.attribution?.first || x.attribution || {});
      return `<tr data-id="${x.id}"><td>${new Date(x.created_at).toLocaleString()}</td>
        <td><div class="nm">${esc(full(x.referred_first_name, x.referred_last_name))}</div><div class="em">${esc(x.referred_email)}</div>${x.referred_existed ? '<span class="chip chip--info" title="This email was already in HubSpot">already a contact</span>' : ''}</td>
        <td><div class="nm">${esc(full(x.referrer_first_name, x.referrer_last_name))}</div><div class="em">${esc(x.referrer_email)}</div><div class="em">${esc(x.referrer_type || '')}</div></td>
        <td><span class="chan">${esc(c.channel)}</span><div class="em">${esc([c.source, c.campaign].filter(Boolean).join(' › '))}</div></td>
        <td><div>Referred: ${chip(x.sync?.referred)}${hsLink(x.referred_contact_id)}</div><div>Referrer: ${chip(x.sync?.referrer)}${hsLink(x.referrer_contact_id)}</div>${x.sync?.association && !x.sync.association.ok ? '<div><span class="chip chip--bad" title="The two contacts are not linked">not linked</span></div>' : ''}</td>
        <td><button class="btn btn--sm" data-view>Answers</button> <button class="btn btn--sm" data-resync>Resend</button></td></tr>`;
    }).join('')}</tbody></table></div>`;
  $$('tr[data-id]').forEach((tr) => {
    const x = r.list.find((y) => y.id === tr.dataset.id);
    tr.querySelector('[data-view]').onclick = () => showReferral(x);
    tr.querySelector('[data-resync]').onclick = async (e) => {
      e.target.disabled = true;
      try { const o = await api('POST', {}, { action: 'referral-resync', id: x.id }); toast(o.result?.error ? `HubSpot: ${esc(o.result.error)}` : 'Sent to HubSpot again.'); renderReferrals(); }
      catch (err) { toast(esc(err.message), 7000); e.target.disabled = false; }
    };
  });
}
function showReferral(x) {
  const fields = S.draft ? S.draft.steps.flatMap((st) => st.sections.flatMap((s) => s.fields.map((f) => ({ f, step: st.key })))) : [];
  const show = (v) => (v == null || v === '' ? '—' : Array.isArray(v) ? v.join(', ') : typeof v === 'object' ? (v.first != null ? `${v.first || ''} ${v.last || ''}` : [v.cc ? `+${v.cc}` : '', v.number].filter(Boolean).join(' ')) : String(v));
  const a = x.attribution || {};
  const touch = (t) => (t ? Object.entries(t).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('') : '<dt>—</dt><dd></dd>');
  const d = openDialog(`<div class="dlg-head"><h2 class="serif">${esc(full(x.referred_first_name, x.referred_last_name))}</h2><button class="btn btn--sm" data-x>Close</button></div><div class="dlg-body">
    <dl class="ans">${PAGES.map(([k, title]) => `<h3>${esc(title)}</h3>${fields.filter((y) => y.step === k).map(({ f }) => `<dt>${esc(f.label)}</dt><dd>${esc(show(x.answers?.[f.key]))}</dd>`).join('')}`).join('')}
    <h3>Referrer's first visit</h3>${touch(a.first)}<h3>Latest visit before referring</h3>${touch(a.last)}
    <h3>HubSpot</h3><dt>Sync</dt><dd>${esc(JSON.stringify(x.sync || {}, null, 1))}</dd></dl></div>`);
  d.querySelector('[data-x]').onclick = () => d.close();
}

// ── referral links (students' personal links + rewards) ─────────────────────
// Data: GET ?action=referral-links. Links are made at apply.pacificdiscovery.org/referrals;
// friends land on /r/<code>. Rewards become "due" when the friend's deposit is paid
// (pd-apply's hourly sweep); they're paid outside the dashboard and marked here.
const usd = (n) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: Number.isInteger(Number(n)) ? 0 : 2 }).format(Number(n) || 0);
const when = (d) => (d ? new Date(d).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
const STAGES = { lead: ['Interested', 'chip--draft'], applied: ['Started application', 'chip--info'], 'application complete': ['Applied', 'chip--info'], enrolled: ['Enrolled (deposit paid)', 'chip--info'], 'paid in full': ['Paid in full', 'chip--live'], withdrawn: ['Withdrawn', 'chip--draft'], duplicate: ['Referred by someone else first', 'chip--bad'] };
const REWARDS = { none: ['Not yet', 'chip--draft'], due: ['Due', 'chip--changes'], paid: ['Paid', 'chip--live'], void: ['Won’t pay', 'chip--bad'], 'n/a': ['No reward', 'chip--draft'] };
const chipFor = (map, k) => { const [l, c] = map[k] || [k || '—', 'chip--draft']; return `<span class="chip ${c}">${esc(l)}</span>`; };
const hsUrl = (id) => `https://app.hubspot.com/contacts/3855728/record/0-1/${encodeURIComponent(id)}`;
const linkUrl = (code) => `${S.links.data?.applySite || 'https://apply.pacificdiscovery.org'}/r/${code}`;
const canDecide = () => !!S.user?.canDecide;
const kindChip = (k) => (!k || k === 'student' ? '' : `<span class="chip ${k === 'agent' || k === 'advisor' ? 'chip--changes' : 'chip--info'}">${esc(KIND_LABELS[k] || k)}</span>`);
/** "10% of tuition paid (default)" / "$750 (own rate)" for a referrer row. */
function rateFor(c) {
  const conf = settingsFor(S.links.data.settings, c.referrer_kind, c);
  if (conf.noReward) return '<span class="em">No fee</span>';
  return `${commissionText(conf.commissionType, conf.commission)} <span class="em">(${conf.override ? 'own rate' : 'default'})</span>`;
}
const commissionFields = (pre, type = '', value = '') => `<div class="row2" style="grid-template-columns:1fr 1fr">
  <div class="field"><label for="${pre}-ctype">Commission override</label><select id="${pre}-ctype"><option value="">Use the type's default</option><option value="percent" ${type === 'percent' ? 'selected' : ''}>% of tuition paid</option><option value="fixed" ${type === 'fixed' ? 'selected' : ''}>Fixed amount (USD)</option></select></div>
  <div class="field"><label for="${pre}-cval">Rate / amount</label><input type="number" min="0" step="0.5" id="${pre}-cval" value="${esc(value ?? '')}" placeholder="e.g. 12 or 750"></div></div>`;

async function renderLinks({ reload = true } = {}) {
  const L = S.links;
  if (reload || !L.data) {
    if (!L.data) $('#app').innerHTML = '<div class="loading">Loading…</div>';
    try { L.data = await api('GET', { action: 'referral-links', q: L.q }); L.form = null; }
    catch (err) { $('#app').innerHTML = `<div class="page"><div class="notice notice--bad">${esc(err.message)}</div></div>`; return; }
  }
  const d = L.data; const t = d.totals || {};
  const due = d.referrals.filter((r) => r.reward_status === 'due');
  const views = [['due', `Rewards due${due.length ? ` (${due.length})` : ''}`], ['friends', 'Referred friends'], ['people', 'Referrers & links'], ['pages', `Page changes${d.pagesPending ? ` (${d.pagesPending})` : ''}`], ['activity', 'Activity'], ['materials', 'Materials'], ['emails', 'Emails'], ['settings', 'Rewards & wording']];
  $('#app').innerHTML = `<div class="page">
    ${d.warning ? `<div class="notice notice--warn" style="border-radius:10px;margin-bottom:14px">${esc(d.warning)}</div>` : ''}
    <div class="kpis">
      <div class="kpi"><b>${t.links || 0}</b><span>active links</span></div>
      <div class="kpi"><b>${t.clicks || 0}</b><span>invite page visits</span></div>
      <div class="kpi"><b>${t.referred || 0}</b><span>friends referred</span></div>
      <div class="kpi"><b>${t.applied || 0}</b><span>started an application</span></div>
      <div class="kpi"><b>${t.enrolled || 0}</b><span>enrolled</span></div>
      <div class="kpi"><b>${t.paid_full || 0}</b><span>paid in full</span></div>
      <div class="kpi${t.due ? ' kpi--due' : ''}"><b>${usd(t.due_amount || 0)}</b><span>${t.due || 0} reward${t.due === 1 ? '' : 's'} to pay</span></div>
      <div class="kpi"><b>${usd(t.paid_amount || 0)}</b><span>rewards paid</span></div>
    </div>
    <div class="filters">${views.map(([k, l]) => `<button class="chipbtn" data-view="${k}" aria-pressed="${L.view === k}">${esc(l)}</button>`).join('')}
      ${L.view !== 'settings' ? `<input class="inp" id="lq" placeholder="Search name, email or code" value="${esc(L.q)}" style="max-width:280px;margin-left:auto">` : ''}</div>
    <div id="lbody"></div></div>`;
  $$('[data-view]').forEach((b) => b.onclick = () => { L.view = b.dataset.view; renderLinks({ reload: false }); });
  let qt; $('#lq')?.addEventListener('input', (e) => { clearTimeout(qt); qt = setTimeout(() => { L.q = e.target.value; renderLinks(); }, 400); });
  if (L.view === 'settings') return linksSettings();
  if (L.view === 'materials') return linksMaterials();
  if (L.view === 'emails') return linksEmails();
  if (L.view === 'activity') return linksActivity();
  if (L.view === 'pages') return linksPages();
  if (L.view === 'people') return linksPeople();
  return linksFriends(L.view === 'due' ? due : d.referrals, L.view === 'due');
}

function linksFriends(list, dueOnly) {
  const body = $('#lbody');
  const sweep = `<button class="btn btn--sm" type="button" id="sweep" title="pd-apply checks every friend hourly. This runs the check now.">Check for new payments now</button>`;
  if (!list.length) {
    body.innerHTML = `<div class="panel">${dueOnly ? 'No rewards to pay right now. A reward shows up here when a referred friend’s tuition is paid in full.' : S.links.q ? 'No referred friends match.' : 'No one has come through a referral link yet.'}<div class="acts">${sweep}</div></div>`;
  } else {
    body.innerHTML = `<div style="overflow-x:auto"><table class="grid"><thead><tr><th>Referred</th><th>Friend</th><th>Referred by</th><th>Where they're at</th><th class="num">Friend discount</th><th>Reward</th><th></th></tr></thead><tbody>
      ${list.map((r) => `<tr data-id="${r.id}">
        <td>${when(r.created_at)}</td>
        <td><div class="nm">${esc(full(r.referred_first_name, r.referred_last_name))}</div><div class="em">${esc(r.referred_email)}${r.referred_contact_id ? ` · <a href="${hsUrl(r.referred_contact_id)}" target="_blank" rel="noopener">HubSpot ↗</a>` : ''}</div>${r.referred_existed ? '<span class="chip chip--info" title="Already in HubSpot before they used the link — check they’re really new">already a contact</span>' : ''}</td>
        <td><div class="nm">${esc(full(r.referrer_first_name, r.referrer_last_name))}</div><div class="em">${esc(r.referrer_email)}</div><span class="code">${esc(r.ref_code)}</span> ${kindChip(r.referrer_kind)}</td>
        <td>${chipFor(STAGES, r.stage)}<div class="em">${r.stage_at ? `since ${when(r.stage_at)}` : ''}</div>${r.sync?.referred && !r.sync.referred.ok ? `<div><span class="chip chip--bad" title="${esc(r.sync.referred.error || '')}">HubSpot not linked</span></div>` : ''}</td>
        <td class="num">${r.friend_discount != null ? usd(r.friend_discount) : '—'}</td>
        <td>${chipFor(REWARDS, r.reward_status)} ${r.reward_amount != null ? `<strong>${usd(r.reward_amount)}</strong>` : ''}
          ${r.reward_status === 'paid' ? `<div class="em">${when(r.reward_paid_at)}${r.reward_paid_by ? ` · ${esc(r.reward_paid_by)}` : ''}</div>` : ''}
          ${r.reward_basis ? `<div class="em">${esc(r.reward_basis)}</div>` : ''}${r.reward_note ? `<div class="em">${esc(r.reward_note)}</div>` : ''}</td>
        <td style="white-space:nowrap">${!canDecide() ? '' : r.reward_status === 'due' ? '<button class="btn btn--sm btn--primary" data-paid>Mark paid</button> <button class="btn btn--sm" data-void>Won’t pay</button>'
          : r.reward_status === 'paid' || r.reward_status === 'void' ? '<button class="btn btn--sm" data-undo>Back to due</button>' : r.reward_status !== 'n/a' && r.stage !== 'duplicate' ? '<button class="btn btn--sm" data-void>Won’t pay</button>' : ''}</td></tr>`).join('')}
      </tbody></table></div><div class="acts">${sweep}</div>`;
    $$('tr[data-id]', body).forEach((tr) => {
      const r = list.find((x) => x.id === tr.dataset.id);
      tr.querySelector('[data-paid]')?.addEventListener('click', () => rewardDialog(r, 'paid'));
      tr.querySelector('[data-void]')?.addEventListener('click', () => rewardDialog(r, 'void'));
      tr.querySelector('[data-undo]')?.addEventListener('click', () => rewardDialog(r, 'due'));
    });
  }
  $('#sweep').onclick = async (e) => {
    if (!canDecide()) return toast('This needs the admin or admissions role.');
    e.target.disabled = true; e.target.textContent = 'Checking…';
    try { const o = await api('POST', {}, { action: 'referral-links-sweep' }); const x = o.result || {}; toast(`Checked ${x.checked || 0}. ${x.due || 0} new reward${x.due === 1 ? '' : 's'} due.`); renderLinks(); }
    catch (err) { toast(esc(err.message), 7000); e.target.disabled = false; e.target.textContent = 'Check for new payments now'; }
  };
}

function rewardDialog(r, status) {
  const name = full(r.referrer_first_name, r.referrer_last_name);
  const title = status === 'paid' ? `Mark ${name}'s reward paid` : status === 'void' ? 'Don’t pay this reward' : 'Move back to due';
  const intro = status === 'paid' ? `Pay ${name} (${r.referrer_email}) first. This only records that it's been paid.`
    : status === 'void' ? `${name} won't be paid for referring ${full(r.referred_first_name, r.referred_last_name)}. Say why, so the next person knows.` : 'The reward goes back on the "to pay" list.';
  const d = openDialog(`<div class="dlg-head"><h2 class="serif">${esc(title)}</h2></div><div class="dlg-body"><p>${esc(intro)}</p>
    ${status === 'paid' ? `<div class="field"><label for="rw-amt">Amount paid (USD)</label><input type="number" id="rw-amt" min="0" step="1" value="${esc(r.reward_amount ?? '')}"></div>` : ''}
    <div class="field"><label for="rw-note">${status === 'void' ? 'Reason (required)' : status === 'paid' ? 'How it was paid (optional)' : 'Note (optional)'}</label><input type="text" id="rw-note" placeholder="${status === 'paid' ? 'e.g. Wise transfer 12 Dec, or $500 trip credit' : status === 'void' ? 'e.g. Already applying before the referral' : ''}"></div>
    <div class="acts"><button class="btn" data-x>Cancel</button><button class="btn ${status === 'void' ? 'btn--danger' : 'btn--primary'}" data-ok>${status === 'paid' ? 'Mark paid' : status === 'void' ? 'Don’t pay' : 'Move back'}</button></div></div>`);
  d.querySelector('[data-x]').onclick = () => d.close();
  d.querySelector('[data-ok]').onclick = async (e) => {
    e.target.disabled = true;
    try {
      await api('POST', {}, { action: 'referral-reward', id: r.id, status, note: $('#rw-note').value, amount: status === 'paid' ? $('#rw-amt').value : undefined });
      d.close(); toast(status === 'paid' ? 'Marked paid.' : 'Saved.'); renderLinks();
    } catch (err) { toast(esc(err.message), 7000); e.target.disabled = false; }
  };
}

function linksPeople() {
  const codes = S.links.data.codes;
  const kindOpts = (sel) => KINDS.map((k) => `<option value="${k}" ${k === sel ? 'selected' : ''}>${esc(KIND_LABELS[k])}</option>`).join('');
  $('#lbody').innerHTML = `
    <div class="panel"><h2 class="serif">Give someone a link</h2>
      <p class="sub">Students and alumni get their own link at <a href="${esc(S.links.data.applySite || 'https://apply.pacificdiscovery.org')}/referrals" target="_blank" rel="noopener">apply.pacificdiscovery.org/referrals</a> when their HubSpot deal is at Deposit Paid or later. <strong>Agents and instructors are added here</strong>, then sign in there with the same email.</p>
      <div class="row2" style="grid-template-columns:1fr 2fr 1fr 1fr;align-items:end">
        <div class="field"><label for="nc-kind">Type</label><select id="nc-kind">${kindOpts('agent')}</select></div>
        <div class="field"><label for="nc-email">Email</label><input type="email" id="nc-email" placeholder="name@example.com"></div>
        <div class="field"><label for="nc-first">First name</label><input type="text" id="nc-first"></div>
        <div class="field"><label for="nc-last">Last name</label><input type="text" id="nc-last"></div></div>
      <div id="nc-agent"><div class="field"><label for="nc-org">Agency or company</label><input type="text" id="nc-org" placeholder="e.g. Weg-Wijs"><span class="help">Shown on their invite page: “Heleen V. from Weg-Wijs recommends…”</span></div></div>
      <div id="nc-com">${commissionFields('nc')}<span class="help">Leave empty to use the default for the type (Rewards &amp; wording). Use it when an agent's agreement sets a different rate.</span>
        <div class="field"><label for="nc-notes">Notes</label><input type="text" id="nc-notes" placeholder="e.g. MoU signed Dec 2026"></div></div>
      <div class="acts" style="justify-content:flex-start"><button class="btn btn--primary" type="button" id="nc-go">Create link</button><label class="check" style="margin:0"><input type="checkbox" id="nc-send" checked><span>Email them their link</span></label></div>
      <details class="adv"><summary>Would a student's email qualify on its own?</summary><div style="display:flex;gap:8px;max-width:520px"><input class="inp" type="email" id="ck-email" placeholder="student@example.com"><button class="btn btn--sm" type="button" id="ck-go">Check</button></div><p class="help" id="ck-out"></p></details></div>
    ${codes.length ? `<div style="overflow-x:auto"><table class="grid"><thead><tr><th>Referrer</th><th>Type</th><th>Link</th><th>Commission</th><th class="num">Visits</th><th class="num">Referred</th><th class="num">Enrolled</th><th class="num">Paid</th><th>Status</th><th></th></tr></thead><tbody>
      ${codes.map((c) => `<tr data-code="${esc(c.code)}">
        <td><div class="nm">${esc(full(c.first_name, c.last_name))}</div><div class="em">${esc(c.email)}${c.org_name ? ` · ${esc(c.org_name)}` : ''}${c.hubspot_contact_id ? ` · <a href="${hsUrl(c.hubspot_contact_id)}" target="_blank" rel="noopener">HubSpot ↗</a>` : ''}</div>${c.basis ? `<div class="em" style="max-width:240px">${esc(c.basis)}</div>` : ''}</td>
        <td>${esc(KIND_LABELS[c.referrer_kind] || 'Student / alum')}</td>
        <td><span class="code">${esc(c.code)}</span> <button class="btn btn--link" data-copy>copy</button><div class="em">${c.last_login_at ? `signed in ${when(c.last_login_at)}` : 'not signed in yet'}</div></td>
        <td>${rateFor(c)}${c.notes ? `<div class="em">${esc(c.notes)}</div>` : ''}</td>
        <td class="num">${c.clicks}</td><td class="num">${c.referred}</td><td class="num">${c.enrolled}</td><td class="num">${c.paid ? usd(c.paid) : '—'}</td>
        <td>${c.active ? '<span class="chip chip--live">On</span>' : '<span class="chip chip--draft">Off</span>'}${c.email_opt_out ? ' <span class="chip chip--draft" title="Unsubscribed from referral emails">No emails</span>' : ''}</td>
        <td style="white-space:nowrap"><button class="btn btn--sm" data-activity>Activity</button> ${canDecide() ? `<button class="btn btn--sm" data-edit>Edit</button> <button class="btn btn--sm" data-send ${c.active ? '' : 'disabled'}>Email link</button> <button class="btn btn--sm${c.active ? ' btn--danger' : ''}" data-toggle>${c.active ? 'Turn off' : 'Turn on'}</button>` : ''}</td></tr>`).join('')}
      </tbody></table></div>` : `<div class="panel">${S.links.q ? 'No referrers match.' : 'No links yet.'}</div>`}`;
  const showAgent = () => {
    const k = $('#nc-kind').value;
    $('#nc-agent').classList.toggle('hidden', !['agent', 'advisor'].includes(k));
    $('#nc-com .row2').classList.toggle('hidden', NO_REWARD_KINDS.includes(k));
    $('#nc-com > .help').classList.toggle('hidden', NO_REWARD_KINDS.includes(k));
  };
  $('#nc-kind').onchange = showAgent; showAgent();
  $('#nc-go').onclick = async (e) => {
    if (!canDecide()) return toast('This needs the admin or admissions role.');
    e.target.disabled = true;
    try {
      const o = await api('POST', {}, { action: 'referral-code-create', kind: $('#nc-kind').value, email: $('#nc-email').value, first: $('#nc-first').value, last: $('#nc-last').value,
        org: ['agent', 'advisor'].includes($('#nc-kind').value) ? $('#nc-org').value : '', commissionType: $('#nc-ctype').value, commissionValue: $('#nc-cval').value, notes: $('#nc-notes').value, send: $('#nc-send').checked });
      toast(`${o.existed ? 'They already had' : 'Created'} <span class="code">${esc(o.code.code)}</span>.${o.existed ? ' Use Edit to change their type or rate.' : ''}${o.sent ? ` Email: ${esc(o.sent)}.` : ''}`, 7000); renderLinks();
    } catch (err) { toast(esc(err.message), 7000); e.target.disabled = false; }
  };
  $('#ck-go').onclick = async (e) => {
    e.target.disabled = true; $('#ck-out').textContent = 'Checking…';
    try { const o = await api('POST', {}, { action: 'referral-check', email: $('#ck-email').value }); $('#ck-out').textContent = o.ok ? `Yes: ${o.basis || 'qualifies'}.` : `No: ${o.reason || 'not found'}. Add them above if they should have a link.`; }
    catch (err) { $('#ck-out').textContent = err.message; } finally { e.target.disabled = false; }
  };
  $$('tr[data-code]').forEach((tr) => {
    const c = codes.find((x) => x.code === tr.dataset.code);
    tr.querySelector('[data-copy]').onclick = async () => { try { await navigator.clipboard.writeText(linkUrl(c.code)); toast('Link copied.'); } catch { toast(esc(linkUrl(c.code)), 8000); } };
    tr.querySelector('[data-edit]')?.addEventListener('click', () => editReferrer(c));
    tr.querySelector('[data-activity]')?.addEventListener('click', () => referrerTimeline(c.code, full(c.first_name, c.last_name)));
    tr.querySelector('[data-send]')?.addEventListener('click', async (e) => {
      e.target.disabled = true;
      try { const o = await api('POST', {}, { action: 'referral-code-send', code: c.code }); toast(`Sent to ${esc(o.to || c.email)}.`); }
      catch (err) { toast(esc(err.message), 7000); } finally { e.target.disabled = false; }
    });
    tr.querySelector('[data-toggle]')?.addEventListener('click', async (e) => {
      if (c.active && !(await confirmDialog('Turn this link off?', `${full(c.first_name, c.last_name)}'s link stops working and they're signed out. People already referred stay on the list.`, 'Turn off'))) return;
      e.target.disabled = true;
      try { await api('POST', {}, { action: 'referral-code-update', code: c.code, active: !c.active }); renderLinks(); }
      catch (err) { toast(esc(err.message), 7000); e.target.disabled = false; }
    });
  });
}

function editReferrer(c) {
  const d = openDialog(`<div class="dlg-head"><h2 class="serif">Edit ${esc(full(c.first_name, c.last_name))}</h2><p class="sub" style="margin:4px 0 0">${esc(c.email)} · <span class="code">${esc(c.code)}</span></p></div><div class="dlg-body">
    <div class="row2"><div class="field"><label for="ed-first">First name</label><input type="text" id="ed-first" value="${esc(c.first_name || '')}"></div><div class="field"><label for="ed-last">Last name</label><input type="text" id="ed-last" value="${esc(c.last_name || '')}"></div></div>
    <div class="field"><label for="ed-kind">Type</label><select id="ed-kind">${KINDS.map((k) => `<option value="${k}" ${k === (c.referrer_kind || 'student') ? 'selected' : ''}>${esc(KIND_LABELS[k])}</option>`).join('')}</select></div>
    <div class="field"><label for="ed-org">Agency</label><input type="text" id="ed-org" value="${esc(c.org_name || '')}"></div>
    ${commissionFields('ed', c.commission_type || '', c.commission_value ?? '')}
    <div class="field"><label for="ed-notes">Notes</label><input type="text" id="ed-notes" value="${esc(c.notes || '')}"></div>
    <p class="help">Changes apply to people still in progress. Rewards already due keep their amount.</p>
    <div class="acts"><button class="btn" data-x>Cancel</button><button class="btn btn--primary" data-ok>Save</button></div></div>`);
  const comRow = d.querySelector('#ed-ctype').closest('.row2');
  const showCom = () => comRow.classList.toggle('hidden', NO_REWARD_KINDS.includes(d.querySelector('#ed-kind').value));
  d.querySelector('#ed-kind').onchange = showCom; showCom();
  d.querySelector('[data-x]').onclick = () => d.close();
  d.querySelector('[data-ok]').onclick = async (e) => {
    e.target.disabled = true;
    try {
      await api('POST', {}, { action: 'referral-code-edit', code: c.code, kind: $('#ed-kind').value, org: $('#ed-org').value, first: $('#ed-first').value, last: $('#ed-last').value,
        commissionType: $('#ed-ctype').value, commissionValue: $('#ed-cval').value, notes: $('#ed-notes').value });
      d.close(); toast('Saved.'); renderLinks();
    } catch (err) { toast(esc(err.message), 7000); e.target.disabled = false; }
  };
}

function linksSettings() {
  const d = S.links.data;
  const L = S.links;
  if (!L.form) L.form = JSON.parse(JSON.stringify(d.saved || {}));
  const kind = L.kind;
  const editable = !!S.user?.canPublish;
  const isStudent = kind === 'student';
  // Student settings sit at the top level; agents and instructors under kinds.<kind>.
  const src = () => (isStudent ? L.form : ((L.form.kinds ||= {})[kind] ||= {}));
  const def = isStudent ? (d.defaults || {}) : (d.kindDefaults?.[kind] || {});
  const keyOf = (k) => (isStudent ? ({ commission: 'referrerReward' }[k] || k) : k);
  const val = (k) => (src()[keyOf(k)] ?? '');
  const ph = (k) => esc(def[keyOf(k)] ?? '');
  const text = (k, label, help = '', area = true) => `<div class="field"><label for="ls-${k}">${esc(label)}</label>${area
    ? `<textarea id="ls-${k}" data-k="${k}" placeholder="${ph(k)}">${esc(val(k))}</textarea>` : `<input type="text" id="ls-${k}" data-k="${k}" value="${esc(val(k))}" placeholder="${ph(k)}">`}${help ? `<span class="help">${help}</span>` : ''}</div>`;
  const ctype = isStudent ? 'fixed' : (val('commissionType') || def.commissionType);
  $('#lbody').innerHTML = `
    <div class="filters" style="margin-top:-4px">${KINDS.map((k) => `<button class="chipbtn" data-kind="${k}" aria-pressed="${k === kind}">${esc(KIND_LABELS[k])}</button>`).join('')}</div>
    <div class="cols" style="grid-template-columns:minmax(0,1.1fr) minmax(0,.9fr)">
    <div class="panel"><h2 class="serif">${esc(KIND_LABELS[kind])} referrals</h2><p class="sub">Shown straight away when you save. Changing an amount doesn't change rewards already due.${d.updatedAt ? ` Last saved ${when(d.updatedAt)}${d.updatedBy ? ` by ${esc(d.updatedBy)}` : ''}.` : ''}</p>
      ${isStudent ? `<label class="check"><input type="checkbox" data-g="enabled" ${d.settings.enabled ? 'checked' : ''}><span><strong>Referral links are on</strong> (all types). Off: no new sign-ins and invite pages say the link isn't active.</span></label>` : ''}
      ${NO_REWARD_KINDS.includes(kind) ? `<p class="notice" style="border-radius:10px">${esc(KIND_LABELS[kind])}s don't get a referral fee, and their students don't get a referral discount (they keep the usual discounts). Their link records that the student came from them, and they can follow the student's progress on their referral page.</p>` : `      <div class="row2">
        ${isStudent ? `<div class="field"><label for="ls-commission">Reward (USD)</label><input type="number" min="0" step="1" id="ls-commission" data-k="commission" value="${esc(val('commission'))}" placeholder="${ph('commission')}"><span class="help">A fixed amount, paid by hand once the friend's tuition is paid in full.</span></div>`
          : `<div class="field"><label for="ls-commissionType">${kind === 'agent' ? 'Commission' : kind === 'parent' ? 'Reward' : 'Bonus'}</label><select id="ls-commissionType" data-k="commissionType"><option value="percent" ${ctype === 'percent' ? 'selected' : ''}>% of tuition paid</option><option value="fixed" ${ctype === 'fixed' ? 'selected' : ''}>Fixed amount (USD)</option></select><span class="help">% is worked out from what the family actually paid, once it's paid in full.</span></div>
             <div class="field"><label for="ls-commission">${ctype === 'percent' ? 'Rate (%)' : 'Amount (USD)'}</label><input type="number" min="0" step="0.5" id="ls-commission" data-k="commission" value="${esc(val('commission'))}" placeholder="${ph('commission')}"><span class="help">${kind === 'agent' ? 'The default. Set a different rate for one agent with Edit under Referrers &amp; links.' : kind === 'parent' ? 'The default for every parent.' : 'The default for every instructor.'}</span></div>`}
      </div>
      ${NO_DISCOUNT_KINDS.includes(kind) ? `<p class="help">${esc(KIND_LABELS[kind])}s' students don't get a referral discount; they keep the usual discounts, including pay-in-full.</p>` : `<div class="field"><label for="ls-friendDiscount">Friend's tuition discount (USD)</label><input type="number" min="0" step="1" id="ls-friendDiscount" data-k="friendDiscount" value="${esc(val('friendDiscount'))}" placeholder="${ph('friendDiscount')}"><span class="help">0 = no discount, and the student keeps the pay-in-full discount. Above 0, it replaces the pay-in-full discount.</span></div>`}
      ${text('rewardLabel', 'How the reward is described', '<code>{reward}</code> is the amount or rate, e.g. <code>{reward} commission</code>.', false)}`}
      <h3 style="margin:16px 0 8px;font-size:15px">Wording</h3>
      <p class="help" style="margin:0 0 10px">Placeholders: <code>{reward}</code> <code>{discount}</code> <code>{referrer}</code> <code>{org}</code> (“ from Agency”, agents) <code>{link}</code>. Leave a box empty for the default shown in grey.</p>
      ${text('referrerIntro', 'Their page: intro')}
      ${text('shareMessage', 'Suggested message they send', 'Must include {link}.')}
      ${text('inviteHeadline', 'Invite page: headline', '', false)}
      ${text('inviteBody', 'Invite page: text')}
      ${text('inviteSmallPrint', 'Invite page: small print', 'People they refer see this. Don’t mention the reward or commission here.')}
      ${text('smallPrint', 'Their page: small print')}
      ${isStudent ? `<h3 style="margin:16px 0 8px;font-size:15px">Their own invite page (all types)</h3>
      <div class="field"><span class="lbl" style="font-weight:600;font-size:13px">Who can change their invite page</span>
        <div style="display:flex;gap:14px;flex-wrap:wrap">${KINDS.map((k) => `<label class="check" style="margin:0"><input type="checkbox" data-pk="${k}" ${(d.settings.profileKinds || []).includes(k) ? 'checked' : ''}><span>${esc(KIND_LABELS[k])}</span></label>`).join('')}</div>
        <span class="help">They can change the headline and text (in any language), add a logo or photo and their contact details. The small print stays yours.</span></div>
      <label class="check"><input type="checkbox" data-g="profileApproval" ${d.settings.profileApproval ? 'checked' : ''}><span><strong>Changes need approval</strong> (Page changes). Off: changes go live straight away; you still see them in Activity.</span></label>
      <h3 style="margin:16px 0 8px;font-size:15px">Emails (all types)</h3>
      <div class="field"><label for="ls-notifyEmails">Send referral alerts to</label><input type="text" id="ls-notifyEmails" data-g="notifyEmails" value="${esc(L.form.notifyEmails ?? '')}" placeholder="admissions@pacificdiscovery.org"><span class="help">Comma separated. Empty: the admissions alert address.</span></div>
      <label class="check"><input type="checkbox" data-g="emailReferrerOnEnrol" ${d.settings.emailReferrerOnEnrol ? 'checked' : ''}><span>Email the referrer when someone they referred has paid in full</span></label>` : ''}
      <div class="acts">${editable ? '<button class="btn btn--primary" type="button" id="ls-save">Save</button>' : '<span class="help">Only a publisher (admin or admissions lead) can change these.</span>'}<span class="help" id="ls-err" style="color:var(--bad)"></span></div></div>
    <div><div class="panel"><h2 class="serif">Preview</h2><p class="sub">${esc(KIND_LABELS[kind])}, with the settings on the left.</p><div id="ls-prev"></div>
      <p class="help">Open a real invite page from <em>Referrers &amp; links</em>; add <code>?preview=1</code> so your visit isn't counted.</p></div></div></div>`;
  $$('[data-kind]').forEach((b) => b.onclick = () => { L.kind = b.dataset.kind; linksSettings(); });
  const inputs = $$('#lbody [data-k], #lbody [data-g]');
  $$('#lbody [data-pk]').forEach((el) => {
    if (!editable) el.disabled = true;
    el.addEventListener('change', () => { L.form.profileKinds = $$('#lbody [data-pk]:checked').map((c) => c.dataset.pk); });
  });
  inputs.forEach((el) => { if (!editable) el.disabled = true; });
  const preview = () => {
    inputs.forEach((el) => {
      const v = el.type === 'checkbox' ? el.checked : el.value;
      if (el.dataset.g) L.form[el.dataset.g] = v; else src()[keyOf(el.dataset.k)] = v;
    });
    const st = mergeLinkSettings(L.form);
    const conf = settingsFor(st, kind);
    const sample = { student: ['Sam R.', ''], parent: ['Karen R.', ''], agent: ['Heleen V.', 'Weg-Wijs'], advisor: ['Holly B.', 'Interim Programs'], instructor: ['Tama N.', ''] }[kind];
    const v = textVars(conf, { referrer: sample[0], orgName: sample[1], link: `${d.applySite || 'https://apply.pacificdiscovery.org'}/r/sample-k7q2` });
    $('#ls-prev').innerHTML = `<div class="prev"><h4>Their page</h4>${esc(fillText(conf.referrerIntro, v))}</div>
      <div class="prev"><h4>Message they send</h4>${esc(fillText(conf.shareMessage, v))}</div>
      <div class="prev"><h4>Invite page</h4><strong>${esc(fillText(conf.inviteHeadline, v))}</strong><br>${esc(fillText(conf.inviteBody, v))}${conf.friendDiscount > 0 ? `<br><span class="chip chip--live" style="margin-top:6px">${esc(v.discount)} off your tuition</span>` : ''}${conf.inviteSmallPrint ? `<br><span class="em">${esc(fillText(conf.inviteSmallPrint, v))}</span>` : ''}</div>
      <div class="prev"><h4>Their page small print</h4>${esc(fillText(conf.smallPrint, v))}</div>`;
  };
  inputs.forEach((el) => el.addEventListener('input', preview));
  $('#ls-commissionType')?.addEventListener('change', () => { preview(); linksSettings(); });
  preview();
  $('#ls-save')?.addEventListener('click', async (e) => {
    e.target.disabled = true; $('#ls-err').textContent = '';
    try { const o = await api('POST', {}, { action: 'referral-links-settings', settings: L.form }); d.saved = o.saved; d.settings = o.settings; d.updatedAt = o.updatedAt; L.form = JSON.parse(JSON.stringify(o.saved || {})); toast('Saved. Referrers and friends see the new wording now.'); }
    catch (err) { $('#ls-err').textContent = err.message; } finally { e.target.disabled = false; }
  });
}

// ── materials: files, links and ready-to-send texts on each referrer's page ──
const MODE_LABEL = { file: 'File', link: 'Link', text: 'Text to copy' };
const MAX_UPLOAD = 4 * 1024 * 1024;
const fmtSize = (n) => (!n ? '' : n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const forWho = (kinds) => (!kinds?.length ? '<span class="chip chip--live">Everyone</span>' : kinds.map((k) => `<span class="chip chip--info">${esc(KIND_LABELS[k] || k)}</span>`).join(' '));

function linksMaterials() {
  const d = S.links.data;
  const list = d.materials;
  const editable = !!S.user?.canPublish;
  if (list === null) { $('#lbody').innerHTML = '<div class="notice notice--warn" style="border-radius:10px">Run the latest MIGRATION-referral-links.sql in Neon to turn on materials.</div>'; return; }
  const q = S.links.q.trim().toLowerCase();
  const shown = q ? list.filter((m) => `${m.title} ${m.description || ''} ${m.file_name || ''}`.toLowerCase().includes(q)) : list;
  $('#lbody').innerHTML = `
    <div class="panel"><h2 class="serif">Materials</h2>
      <p class="sub">Brochures, graphics, slides and ready-to-send messages. Each referrer sees the ones tagged for their type on their page at <a href="${esc(d.applySite || 'https://apply.pacificdiscovery.org')}/referrals" target="_blank" rel="noopener">/referrals</a>, next to a QR code of their own link. Texts fill in <code>{link}</code>, <code>{referrer}</code>, <code>{org}</code> and <code>{discount}</code> for each person.</p>
      ${editable ? '<div class="acts" style="justify-content:flex-start"><button class="btn btn--primary" type="button" id="mt-add">Add material</button></div>' : '<p class="help">Only a publisher (admin or admissions lead) can change materials.</p>'}</div>
    ${shown.length ? `<div style="overflow-x:auto"><table class="grid"><thead><tr><th></th><th>Material</th><th>Type</th><th>Shown to</th><th class="num">Downloads</th><th>Status</th><th></th></tr></thead><tbody>
      ${shown.map((m, i) => `<tr data-id="${esc(m.id)}">
        <td style="white-space:nowrap">${editable && !q ? `<button class="btn btn--link" data-up ${i === 0 ? 'disabled' : ''} aria-label="Move up">↑</button> <button class="btn btn--link" data-down ${i === shown.length - 1 ? 'disabled' : ''} aria-label="Move down">↓</button>` : ''}</td>
        <td><div class="nm">${esc(m.title)}</div>${m.description ? `<div class="em">${esc(m.description)}</div>` : ''}
          <div class="em">${m.mode === 'text' ? esc((m.body || '').slice(0, 90)) + ((m.body || '').length > 90 ? '…' : '') : `<a href="${esc(m.url)}" target="_blank" rel="noopener">${esc(m.file_name || m.url)}</a>${m.file_size ? ` · ${fmtSize(m.file_size)}` : ''}`}</div></td>
        <td>${esc(MODE_LABEL[m.mode] || m.mode)}</td>
        <td>${forWho(m.kinds)}</td>
        <td class="num">${m.mode === 'text' ? '—' : m.downloads}</td>
        <td>${m.active ? '<span class="chip chip--live">Shown</span>' : '<span class="chip chip--draft">Hidden</span>'}</td>
        <td style="white-space:nowrap">${editable ? `<button class="btn btn--sm" data-edit>Edit</button> <button class="btn btn--sm" data-toggle>${m.active ? 'Hide' : 'Show'}</button> <button class="btn btn--sm btn--danger" data-del>Delete</button>` : ''}</td></tr>`).join('')}
      </tbody></table></div>` : `<div class="panel">${q ? 'No materials match.' : 'No materials yet. Add a brochure, a social graphic or an email template.'}</div>`}`;
  $('#mt-add')?.addEventListener('click', () => materialDialog(null));
  const order = async (ids) => { try { await api('POST', {}, { action: 'referral-material-order', ids }); renderLinks(); } catch (err) { toast(esc(err.message), 7000); } };
  $$('#lbody tr[data-id]').forEach((tr) => {
    const m = list.find((x) => x.id === tr.dataset.id);
    const i = list.indexOf(m);
    tr.querySelector('[data-edit]')?.addEventListener('click', () => materialDialog(m));
    tr.querySelector('[data-up]')?.addEventListener('click', () => { const ids = list.map((x) => x.id); [ids[i - 1], ids[i]] = [ids[i], ids[i - 1]]; order(ids); });
    tr.querySelector('[data-down]')?.addEventListener('click', () => { const ids = list.map((x) => x.id); [ids[i + 1], ids[i]] = [ids[i], ids[i + 1]]; order(ids); });
    tr.querySelector('[data-toggle]')?.addEventListener('click', async (e) => {
      e.target.disabled = true;
      try { await api('POST', {}, { action: 'referral-material-save', ...materialPayload(m), active: !m.active }); renderLinks(); }
      catch (err) { toast(esc(err.message), 7000); e.target.disabled = false; }
    });
    tr.querySelector('[data-del]')?.addEventListener('click', async () => {
      if (!(await confirmDialog('Delete this material?', `“${m.title}” disappears from referrers' pages. ${m.mode === 'file' ? 'The file stays in HubSpot File Manager.' : ''}`, 'Delete'))) return;
      try { await api('POST', {}, { action: 'referral-material-delete', id: m.id }); toast('Deleted.'); renderLinks(); }
      catch (err) { toast(esc(err.message), 7000); }
    });
  });
}

const materialPayload = (m) => ({ id: m.id, title: m.title, description: m.description || '', kinds: m.kinds || [], mode: m.mode, url: m.url || '', body: m.body || '',
  fileName: m.file_name || '', fileSize: m.file_size || '', mime: m.mime || '', fileId: m.hubspot_file_id || '', active: m.active });

function materialDialog(m) {
  const cur = m ? materialPayload(m) : { mode: 'file', kinds: [], active: true };
  const d = openDialog(`<div class="dlg-head"><h2 class="serif">${m ? 'Edit material' : 'Add material'}</h2></div><div class="dlg-body">
    <div class="field"><label for="md-title">Title</label><input type="text" id="md-title" value="${esc(cur.title || '')}" placeholder="e.g. 2027 program brochure"></div>
    <div class="field"><label for="md-desc">Description <span class="help">(optional)</span></label><input type="text" id="md-desc" value="${esc(cur.description || '')}" placeholder="e.g. Print-ready A4, all programs"></div>
    <div class="field"><span class="lbl" style="font-weight:600;font-size:13px">Shown to</span>
      <div style="display:flex;gap:14px;flex-wrap:wrap">${KINDS.map((k) => `<label class="check" style="margin:0"><input type="checkbox" data-kind="${k}" ${cur.kinds.includes(k) ? 'checked' : ''}><span>${esc(KIND_LABELS[k])}</span></label>`).join('')}</div>
      <span class="help">Tick none to show it to everyone.</span></div>
    <div class="field"><span class="lbl" style="font-weight:600;font-size:13px">What is it?</span>
      <div style="display:flex;gap:14px;flex-wrap:wrap">${Object.entries(MODE_LABEL).map(([k, l]) => `<label class="check" style="margin:0"><input type="radio" name="md-mode" value="${k}" ${cur.mode === k ? 'checked' : ''}><span>${k === 'file' ? 'Upload a file' : k === 'link' ? 'A link (Canva, Drive, Dropbox…)' : l}</span></label>`).join('')}</div></div>
    <div data-mode="file"><div class="field"><label for="md-file">File <span class="help">(PDF, image, slides… up to 4 MB)</span></label><input type="file" id="md-file">
      <span class="help" id="md-cur">${cur.mode === 'file' && cur.url ? `Current: <a href="${esc(cur.url)}" target="_blank" rel="noopener">${esc(cur.fileName || 'file')}</a>${cur.fileSize ? ` (${fmtSize(cur.fileSize)})` : ''}. Choose a file to replace it.` : 'Bigger files: upload them to HubSpot File Manager or Google Drive and add them as a link.'}</span></div></div>
    <div data-mode="link"><div class="field"><label for="md-url">Link</label><input type="url" id="md-url" value="${esc(cur.mode === 'link' ? cur.url : '')}" placeholder="https://"><span class="help">Make sure anyone with the link can view it.</span></div></div>
    <div data-mode="text"><div class="field"><label for="md-body">Text</label><textarea id="md-body" rows="7" placeholder="Hi! I wanted to share Pacific Discovery with you… {link}">${esc(cur.mode === 'text' ? cur.body : '')}</textarea>
      <span class="help">Placeholders: <code>{link}</code> their link, <code>{referrer}</code> their first name, <code>{org}</code> “ from Agency” for agents, <code>{discount}</code> the friend discount.</span></div></div>
    <label class="check"><input type="checkbox" id="md-active" ${cur.active ? 'checked' : ''}><span>Show it on referrers' pages</span></label>
    <p class="help" id="md-err" style="color:var(--bad)"></p>
    <div class="acts"><button class="btn" data-x>Cancel</button><button class="btn btn--primary" data-ok>${m ? 'Save' : 'Add'}</button></div></div>`);
  const modeNow = () => d.querySelector('input[name=md-mode]:checked').value;
  const showMode = () => d.querySelectorAll('[data-mode]').forEach((el) => el.classList.toggle('hidden', el.dataset.mode !== modeNow()));
  d.querySelectorAll('input[name=md-mode]').forEach((r) => r.addEventListener('change', showMode)); showMode();
  d.querySelector('[data-x]').onclick = () => d.close();
  d.querySelector('[data-ok]').onclick = async (e) => {
    const err = d.querySelector('#md-err'); err.textContent = '';
    const out = { ...cur, title: d.querySelector('#md-title').value, description: d.querySelector('#md-desc').value, mode: modeNow(),
      kinds: [...d.querySelectorAll('[data-kind]:checked')].map((c) => c.dataset.kind), active: d.querySelector('#md-active').checked, action: 'referral-material-save' };
    if (out.mode === 'link') out.url = d.querySelector('#md-url').value;
    if (out.mode === 'text') out.body = d.querySelector('#md-body').value;
    const file = out.mode === 'file' ? d.querySelector('#md-file').files[0] : null;
    if (out.mode === 'file' && !file && !(cur.mode === 'file' && cur.url)) { err.textContent = 'Choose a file to upload.'; return; }
    if (file && file.size > MAX_UPLOAD) { err.textContent = `That file is ${fmtSize(file.size)}. Files over 4 MB need adding as a link (HubSpot File Manager, Google Drive or Canva).`; return; }
    e.target.disabled = true;
    try {
      if (file) {
        e.target.textContent = 'Uploading…';
        const data = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] || ''); r.onerror = () => rej(new Error('Could not read the file.')); r.readAsDataURL(file); });
        const up = await api('POST', {}, { action: 'referral-material-upload', fileName: file.name, mime: file.type, data });
        Object.assign(out, { url: up.url, fileName: up.fileName, fileSize: up.size, mime: up.mime, fileId: up.fileId });
        if (!out.title.trim()) out.title = file.name.replace(/\.[^.]+$/, '');
      }
      e.target.textContent = 'Saving…';
      await api('POST', {}, out);
      d.close(); toast(m ? 'Saved.' : 'Added. Referrers see it on their page now.'); renderLinks();
    } catch (x) { err.textContent = x.message; e.target.disabled = false; e.target.textContent = m ? 'Save' : 'Add'; }
  };
}

// ── emails to referrers (written here, sent by pd-apply from the admissions mailbox) ──
const EMAIL_PLACEHOLDERS = [['first_name', 'Their first name'], ['link', 'Their referral link'], ['page', 'One-click sign-in to their referral page (7 days)'],
  ['org', '“ from Agency” (agents)'], ['reward', 'Their reward or commission'], ['discount', 'The friend discount']];
let emailPoll = null;

function linksEmails() {
  const L = S.links;
  const d = L.data;
  L.email ||= { subject: '', body: 'Hi {first_name},\n\n\n\nYour referral link: {link}\nYour referral page (materials and who you\'ve referred): {page}\n\nThank you!\nThe Pacific Discovery team', kinds: [] };
  const em = L.email;
  const can = canDecide();
  clearTimeout(emailPoll);
  if (d.emails === null) { $('#lbody').innerHTML = '<div class="notice notice--warn" style="border-radius:10px">Run the latest MIGRATION-referral-links.sql in Neon to turn on emails.</div>'; return; }
  const counts = {}; for (const c of d.codes) if (c.active && !c.email_opt_out) counts[c.referrer_kind || 'student'] = (counts[c.referrer_kind || 'student'] || 0) + 1;
  const optedOut = d.codes.filter((c) => c.email_opt_out).length;
  $('#lbody').innerHTML = `<div class="cols" style="grid-template-columns:minmax(0,1.1fr) minmax(0,.9fr)">
    <div class="panel"><h2 class="serif">Email referrers</h2>
      <p class="sub">Sent from the admissions mailbox, one personal email each, with replies going to admissions@. Turned-off links${optedOut ? ` and the ${optedOut} who unsubscribed` : ' and anyone who unsubscribed'} are skipped. Every email has an unsubscribe link.</p>
      <div class="field"><span class="lbl" style="font-weight:600;font-size:13px">Send to</span>
        <div style="display:flex;gap:14px;flex-wrap:wrap">${KINDS.map((k) => `<label class="check" style="margin:0"><input type="checkbox" data-ekind="${k}" ${em.kinds.includes(k) ? 'checked' : ''}><span>${esc(KIND_LABELS[k])} <span class="em">(${counts[k] || 0})</span></span></label>`).join('')}</div>
        <span class="help">Tick none to send to everyone.</span></div>
      <div class="field"><label for="em-subject">Subject</label><input type="text" id="em-subject" value="${esc(em.subject)}" placeholder="e.g. New 2027 brochure for you, {first_name}"></div>
      <div class="field"><label for="em-body">Email</label><textarea id="em-body" rows="14">${esc(em.body)}</textarea>
        <span class="help">Plain text; links become clickable. Click to add: ${EMAIL_PLACEHOLDERS.map(([k, t]) => `<button type="button" class="btn btn--link" data-ph="${k}" title="${esc(t)}">{${k}}</button>`).join(' ')}</span></div>
      <p class="help" id="em-err" style="color:var(--bad)"></p>
      <div class="acts" style="justify-content:flex-start">${can ? `<button class="btn" type="button" id="em-preview">Preview</button><button class="btn" type="button" id="em-test">Send me a test</button><button class="btn btn--primary" type="button" id="em-send" disabled>Send…</button>` : '<span class="help">Sending needs the admin or admissions role.</span>'}</div></div>
    <div><div class="panel"><h2 class="serif">Preview</h2><div id="em-prev"><p class="sub">Click <strong>Preview</strong> to see who it goes to and how it looks for one of them.</p></div></div></div></div>
    <div class="panel" style="margin-top:14px"><h2 class="serif">Sent emails</h2>${d.emails.length ? `<div style="overflow-x:auto"><table class="grid"><thead><tr><th>Sent</th><th>Subject</th><th>To</th><th class="num">Delivered</th><th>Status</th><th></th></tr></thead><tbody>
      ${d.emails.map((e) => `<tr data-eid="${esc(e.id)}"><td>${when(e.created_at)}<div class="em">${esc(e.created_by || '')}</div></td>
        <td><div class="nm">${esc(e.subject)}</div></td>
        <td>${forWho(e.kinds)}</td>
        <td class="num">${e.sent}/${e.total}${e.failed ? `<div class="em" style="color:var(--bad)">${e.failed} failed</div>` : ''}${e.skipped ? `<div class="em">${e.skipped} skipped</div>` : ''}</td>
        <td>${e.status === 'sent' ? '<span class="chip chip--live">Sent</span>' : e.status === 'cancelled' ? '<span class="chip chip--draft">Cancelled</span>' : '<span class="chip chip--changes">Sending…</span>'}</td>
        <td style="white-space:nowrap"><button class="btn btn--sm" data-reuse>Reuse</button>${can && e.status === 'sending' ? ' <button class="btn btn--sm btn--danger" data-cancel>Stop</button>' : ''}</td></tr>`).join('')}
      </tbody></table></div>` : '<p class="sub">Nothing sent yet.</p>'}</div>`;
  const read = () => { em.subject = $('#em-subject').value; em.body = $('#em-body').value; em.kinds = $$('[data-ekind]:checked').map((c) => c.dataset.ekind); };
  const err = (m) => { $('#em-err').textContent = m || ''; };
  let previewed = null;
  const invalidate = () => { read(); previewed = null; const b = $('#em-send'); if (b) { b.disabled = true; b.textContent = 'Send…'; } };
  $$('#em-subject, #em-body').forEach((el) => el.addEventListener('input', invalidate));
  $$('[data-ekind]').forEach((el) => el.addEventListener('change', invalidate));
  $$('[data-ph]').forEach((b) => b.onclick = () => {
    const ta = $('#em-body'); const ins = `{${b.dataset.ph}}`;
    const [a, z] = [ta.selectionStart ?? ta.value.length, ta.selectionEnd ?? ta.value.length];
    ta.value = ta.value.slice(0, a) + ins + ta.value.slice(z); ta.focus(); ta.selectionStart = ta.selectionEnd = a + ins.length; invalidate();
  });
  $('#em-preview')?.addEventListener('click', async (e) => {
    read(); err(); e.target.disabled = true;
    try {
      const o = await api('POST', {}, { action: 'referral-email-preview', ...em });
      if (o.error) { err(o.error); $('#em-prev').innerHTML = ''; return; }
      previewed = JSON.stringify(em);
      const by = Object.entries(o.byKind || {}).map(([k, n]) => `${n} ${esc((KIND_LABELS[k] || k).toLowerCase())}`).join(', ');
      $('#em-prev').innerHTML = `<p class="sub"><strong>${o.count} ${o.count === 1 ? 'person' : 'people'}</strong>${by ? ` (${by})` : ''}.${o.tooMany ? ' That’s over the limit; send to fewer types.' : ''} Shown for ${esc(o.sample.name || o.sample.to)}:</p>
        <div class="prev"><h4>Subject</h4>${esc(o.sample.subject)}</div>
        <div class="prev" style="max-height:460px;overflow:auto;background:#fff"><iframe title="Email preview" sandbox style="width:100%;height:420px;border:0" srcdoc="${esc(o.sample.html)}"></iframe></div>`;
      const b = $('#em-send'); b.disabled = !o.count || o.tooMany; b.textContent = `Send to ${o.count}…`; b.dataset.count = o.count;
    } catch (x) { err(x.message); } finally { e.target.disabled = false; }
  });
  $('#em-test')?.addEventListener('click', async (e) => {
    read(); err(); e.target.disabled = true;
    try { const o = await api('POST', {}, { action: 'referral-email-test', ...em }); toast(`Test sent to ${esc(o.to)} (as ${esc(o.as)}).`, 6000); }
    catch (x) { err(x.message); } finally { e.target.disabled = false; }
  });
  $('#em-send')?.addEventListener('click', async (e) => {
    read();
    if (previewed !== JSON.stringify(em)) { err('Preview it again: it changed.'); return; }
    const n = e.target.dataset.count;
    if (!(await confirmDialog(`Send to ${n} ${n === '1' ? 'person' : 'people'}?`, `“${em.subject}” goes out now, one email each, from the admissions mailbox. This can't be undone, but you can stop it part-way.`, `Send to ${n}`, false))) return;
    e.target.disabled = true; e.target.textContent = 'Sending…';
    try {
      const o = await api('POST', {}, { action: 'referral-email-send', ...em });
      toast(o.mode === 'background' ? 'Sending now. Progress shows below.' : `Sent ${o.result?.sent ?? ''}.`, 6000);
      L.email = null; renderLinks();
    } catch (x) { err(x.message); e.target.disabled = false; e.target.textContent = `Send to ${n}…`; }
  });
  $$('tr[data-eid]').forEach((tr) => {
    const e = d.emails.find((x) => x.id === tr.dataset.eid);
    tr.querySelector('[data-reuse]').onclick = () => { L.email = { subject: e.subject, body: e.body, kinds: [...(e.kinds || [])] }; linksEmails(); window.scrollTo({ top: 0, behavior: 'smooth' }); };
    tr.querySelector('[data-cancel]')?.addEventListener('click', async () => {
      if (!(await confirmDialog('Stop sending?', 'People who already got it keep it; nobody else will.', 'Stop'))) return;
      try { await api('POST', {}, { action: 'referral-email-cancel', id: e.id }); renderLinks(); } catch (x) { toast(esc(x.message), 7000); }
    });
  });
  // Keep the progress fresh while something is sending.
  if (d.emails.some((e) => e.status === 'sending')) emailPoll = setTimeout(() => { if (S.tab === 'links' && L.view === 'emails') renderLinks(); }, 6000);
}

// ── activity: what referrers have been doing ─────────────────────────────────
const SHARE_LABEL = { copy_link: 'copied their link', copy_message: 'copied the share message', whatsapp: 'shared on WhatsApp', sms: 'shared by text message',
  email: 'shared by email', native: 'shared from their phone', copy_text: 'copied a ready-made text' };
const STAGE_TEXT = { applied: 'started an application', 'application complete': 'finished their application', enrolled: 'enrolled (deposit paid)',
  'paid in full': 'paid in full', withdrawn: 'withdrew', lead: 'is interested', duplicate: 'was already referred by someone else' };
const QUIET_DAYS = 60;

/** One event as a sentence (the referrer's name goes in front). */
function eventText(e) {
  const d = e.detail || {};
  switch (e.type) {
    case 'joined': return d.by && d.by !== 'self' ? `got a link (added by ${esc(d.by)})` : 'got their link';
    case 'signin': return 'signed in to their referral page';
    case 'visit': return `’s link was opened${d.from && d.from !== 'direct' ? ` from <strong>${esc(d.from)}</strong>` : ''}`;
    case 'share': return esc(SHARE_LABEL[d.channel] || 'shared their link');
    case 'download': return `${d.mode === 'link' ? 'opened' : 'downloaded'} “${esc(d.title || 'a material')}”`;
    case 'qr': return `downloaded their QR code (${esc(String(d.format || 'png').toUpperCase())})`;
    case 'referred': return `referred <strong>${esc(d.friend || 'someone')}</strong>${d.via === 'application' ? ', who started an application' : d.via === 'quiz' ? ', who took the quiz' : ''}`;
    case 'stage': return `’s referral <strong>${esc(d.friend || '')}</strong> ${esc(STAGE_TEXT[d.stage] || d.stage)}`;
    case 'reward_due': return `’s ${usd(d.amount || 0)} reward is due (${esc(d.friend || '')})`;
    case 'reward_paid': return `was paid ${usd(d.amount || 0)}${d.by ? ` <span class="em">by ${esc(d.by)}</span>` : ''}`;
    case 'email': return `was emailed “${esc(d.subject || '')}”`;
    case 'unsubscribe': return 'unsubscribed from referral emails';
    case 'page': return { submitted: 'sent invite page changes for approval', published: 'updated their invite page', approved: `’s invite page changes were approved${d.by ? ` <span class="em">by ${esc(d.by)}</span>` : ''}`,
      rejected: `’s invite page changes were sent back${d.by ? ` <span class="em">by ${esc(d.by)}</span>` : ''}`, withdrawn: 'withdrew their invite page changes', reset: `’s invite page was reset to standard${d.by ? ` <span class="em">by ${esc(d.by)}</span>` : ''}` }[d.action] || 'changed their invite page';
    default: return esc(e.type);
  }
}
const EVENT_ICON = { page: '✎', joined: '✦', signin: '→', visit: '◉', share: '↗', download: '↓', qr: '▦', referred: '★', stage: '▲', reward_due: '$', reward_paid: '✓', email: '✉', unsubscribe: '×' };
const ago = (d) => {
  if (!d) return 'never';
  const s = (Date.now() - new Date(d).getTime()) / 1000;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 45) return `${Math.round(s / 86400)} d ago`;
  return when(d);
};
const feedLine = (e, withName = true) => {
  const name = withName ? `<strong>${esc(full(e.first_name, e.last_name) || e.code)}</strong>` : '';
  const txt = eventText(e);
  const glue = txt.startsWith('’') ? '' : ' ';
  return `<li class="feed-i"><span class="feed-ic" aria-hidden="true">${EVENT_ICON[e.type] || '·'}</span><div>${withName ? name + glue : (txt.startsWith('’') ? 'Their' : '')}${withName ? txt : txt.replace(/^’s /, ' ')}${withName && e.referrer_kind && e.referrer_kind !== 'student' ? ` ${kindChip(e.referrer_kind)}` : ''}<div class="em">${ago(e.created_at)} · ${when(e.created_at)}</div></div></li>`;
};

async function linksActivity() {
  const L = S.links;
  L.act ||= { days: 30, kind: '', sort: 'active' };
  const A = L.act;
  $('#lbody').innerHTML = '<div class="loading">Loading activity…</div>';
  let d;
  try { d = await api('GET', { action: 'referral-activity', days: A.days, kind: A.kind }); }
  catch (err) { $('#lbody').innerHTML = `<div class="notice notice--bad">${esc(err.message)}</div>`; return; }
  if (d.warning) { $('#lbody').innerHTML = `<div class="notice notice--warn" style="border-radius:10px">${esc(d.warning)}</div>`; return; }
  const t = d.totals;
  const now = Date.now();
  const quiet = (p) => p.active && (!p.last_active_ever || now - new Date(p.last_active_ever).getTime() > QUIET_DAYS * 864e5);
  const people = [...d.people].filter((p) => A.sort !== 'quiet' || quiet(p)).sort((a, b) => {
    if (A.sort === 'referred') return b.referred - a.referred || b.visits - a.visits;
    if (A.sort === 'visits') return b.visits - a.visits;
    return (new Date(b.last_active_ever || 0)) - (new Date(a.last_active_ever || 0));
  });
  const sum = (arr) => arr.reduce((a, x) => a + x.n, 0);
  const bars = (arr, label) => { const max = Math.max(1, ...arr.map((x) => x.n)); return arr.length ? arr.map((x) => `<div class="bar-r"><span>${esc(label(x))}</span><div class="meter"><i style="width:${Math.round((x.n / max) * 100)}%"></i></div><b>${x.n}</b></div>`).join('') : '<p class="em">None yet.</p>'; };
  $('#lbody').innerHTML = `
    <div class="filters" style="margin-top:-4px">
      ${[[7, '7 days'], [30, '30 days'], [90, '90 days'], [365, '12 months']].map(([n, l]) => `<button class="chipbtn" data-days="${n}" aria-pressed="${A.days === n}">${l}</button>`).join('')}
      <select id="act-kind" class="inp" style="max-width:200px;margin-left:auto"><option value="">All referrer types</option>${KINDS.map((k) => `<option value="${k}" ${A.kind === k ? 'selected' : ''}>${esc(KIND_LABELS[k])}</option>`).join('')}</select></div>
    <div class="kpis">
      <div class="kpi"><b>${t.active}</b><span>active referrers (of ${t.people})</span></div>
      <div class="kpi"><b>${t.visits}</b><span>link visits</span></div>
      <div class="kpi"><b>${t.shares}</b><span>shares</span></div>
      <div class="kpi"><b>${t.downloads}</b><span>downloads</span></div>
      <div class="kpi"><b>${t.referred}</b><span>people referred</span></div>
      <div class="kpi"><b>${t.enrolled}</b><span>enrolled</span></div>
      <div class="kpi${t.neverSignedIn ? ' kpi--due' : ''}"><b>${t.neverSignedIn}</b><span>never signed in</span></div>
    </div>
    <div class="cols" style="grid-template-columns:minmax(0,1fr) minmax(0,1fr)">
      <div class="panel"><h2 class="serif">Where visits come from</h2>${bars(d.sources, (x) => x.source === 'direct' ? 'Direct / unknown' : x.source)}${sum(d.sources) ? '<p class="help">From the site the link was clicked on. Most messaging apps hide it, so they show as direct.</p>' : ''}</div>
      <div class="panel"><h2 class="serif">How they share</h2>${bars(d.shares, (x) => (SHARE_LABEL[x.channel] || x.channel).replace(/^(shared |copied )/, (m) => m[0].toUpperCase() + m.slice(1)))}</div>
    </div>
    <div class="cols" style="grid-template-columns:minmax(0,1.25fr) minmax(0,.75fr);margin-top:14px">
      <div class="panel"><h2 class="serif">Referrers</h2>
        <div class="filters" style="margin:0 0 8px">${[['active', 'Last active'], ['referred', 'Most referrals'], ['visits', 'Most visits'], ['quiet', `Quiet ${QUIET_DAYS}+ days`]].map(([k, l]) => `<button class="chipbtn" data-sort="${k}" aria-pressed="${A.sort === k}">${l}</button>`).join('')}</div>
        ${people.length ? `<div style="overflow-x:auto"><table class="grid"><thead><tr><th>Referrer</th><th>Last active</th><th class="num" title="Sign-ins">In</th><th class="num">Visits</th><th class="num">Shares</th><th class="num" title="Downloads incl. QR">Dl</th><th class="num">Referred</th><th class="num">Enrolled</th></tr></thead><tbody>
          ${people.map((p) => `<tr data-code="${esc(p.code)}" style="cursor:pointer" title="See their activity">
            <td><div class="nm">${esc(full(p.first_name, p.last_name) || p.email)} ${kindChip(p.referrer_kind)}</div><div class="em">${esc(p.org_name || p.email)}</div></td>
            <td>${p.last_active_ever ? ago(p.last_active_ever) : `<span class="em">${p.last_login_at ? 'never' : 'never signed in'}</span>`}${quiet(p) && p.last_active_ever ? ' <span class="chip chip--draft">quiet</span>' : ''}${!p.active ? ' <span class="chip chip--draft">off</span>' : ''}</td>
            <td class="num">${p.signins}</td><td class="num">${p.visits}</td><td class="num">${p.shares}</td><td class="num">${p.downloads}</td><td class="num">${p.referred}</td><td class="num">${p.enrolled}</td></tr>`).join('')}
          </tbody></table></div><p class="help">Counts are for the last ${A.days} days. “Last active” is the last time they signed in, shared or downloaded something. Click a row for their full history.</p>` : '<p class="em">No referrers match.</p>'}</div>
      <div class="panel"><h2 class="serif">Latest activity</h2>${d.events.length ? `<ul class="feed">${d.events.slice(0, 80).map((e) => feedLine(e)).join('')}</ul>` : '<p class="em">Nothing in this period.</p>'}</div>
    </div>`;
  $$('[data-days]').forEach((b) => b.onclick = () => { A.days = Number(b.dataset.days); linksActivity(); });
  $$('[data-sort]').forEach((b) => b.onclick = () => { A.sort = b.dataset.sort; linksActivity(); });
  $('#act-kind').onchange = (e) => { A.kind = e.target.value; linksActivity(); };
  $$('#lbody tr[data-code]').forEach((tr) => tr.onclick = () => { const p = d.people.find((x) => x.code === tr.dataset.code); referrerTimeline(p.code, full(p.first_name, p.last_name) || p.email); });
}

async function referrerTimeline(code, name) {
  const dlg = openDialog(`<div class="dlg-head"><h2 class="serif">${esc(name)}</h2><p class="sub" style="margin:4px 0 0"><span class="code">${esc(code)}</span> · last 12 months</p></div><div class="dlg-body"><div class="loading">Loading…</div></div>`);
  try {
    const d = await api('GET', { action: 'referral-activity', days: 365, code });
    const p = d.people[0] || {};
    dlg.querySelector('.dlg-body').innerHTML = `
      <div class="kpis" style="grid-template-columns:repeat(4,1fr)"><div class="kpi"><b>${p.visits || 0}</b><span>visits</span></div><div class="kpi"><b>${p.shares || 0}</b><span>shares</span></div>
        <div class="kpi"><b>${p.referred || 0}</b><span>referred</span></div><div class="kpi"><b>${p.enrolled || 0}</b><span>enrolled</span></div></div>
      ${d.events.length ? `<ul class="feed" style="max-height:420px;overflow:auto">${d.events.map((e) => feedLine(e)).join('')}</ul>` : '<p class="em">No activity yet.</p>'}
      <div class="acts"><button class="btn" data-x>Close</button></div>`;
    dlg.querySelector('[data-x]').onclick = () => dlg.close();
  } catch (err) { dlg.querySelector('.dlg-body').innerHTML = `<p class="notice notice--bad">${esc(err.message)}</p>`; }
}

// ── referrers' own invite pages: approve changes, reset, lock ─────────────────
const PAGE_FIELDS = [['headline', 'Headline'], ['text', 'Text'], ['imageId', 'Logo or photo'], ['email', 'Email'], ['whatsapp', 'WhatsApp'], ['phone', 'Phone'], ['website', 'Website']];

async function linksPages() {
  $('#lbody').innerHTML = '<div class="loading">Loading…</div>';
  let d;
  try { d = await api('GET', { action: 'referral-pages' }); } catch (err) { $('#lbody').innerHTML = `<div class="notice notice--bad">${esc(err.message)}</div>`; return; }
  if (d.warning) { $('#lbody').innerHTML = `<div class="notice notice--warn" style="border-radius:10px">${esc(d.warning)}</div>`; return; }
  const site = d.applySite || 'https://apply.pacificdiscovery.org';
  const img = (id) => (id ? `<img src="${esc(site)}/api/referral-link/image?id=${esc(id)}" alt="" style="width:64px;height:64px;object-fit:contain;border:1px solid var(--line);border-radius:8px;background:#fff;padding:3px">` : '<span class="em">none</span>');
  const val = (p, k) => (k === 'imageId' ? img(p?.[k]) : p?.[k] ? `<span style="white-space:pre-wrap">${esc(p[k])}</span>` : `<span class="em">${k === 'headline' || k === 'text' ? 'standard' : 'none'}</span>`);
  const can = canDecide();
  const who = (r) => `<div class="nm">${esc(full(r.first_name, r.last_name) || r.email)} ${kindChip(r.referrer_kind)}</div><div class="em">${esc(r.org_name || r.email)} · <span class="code">${esc(r.code)}</span> · <a href="${esc(site)}/r/${esc(r.code)}?preview=1" target="_blank" rel="noopener">see their page ↗</a></div>`;
  $('#lbody').innerHTML = `
    <div class="panel"><h2 class="serif">Changes to approve</h2>
      <p class="sub">Referrers who can edit their invite page (Rewards &amp; wording → Their own invite page) send changes here. Their page stays as it was until you approve. Approving or sending back emails them.</p>
      ${d.pending.length ? d.pending.map((r) => {
        const changed = PAGE_FIELDS.filter(([k]) => (r.live?.[k] || '') !== (r.pending?.[k] || ''));
        return `<div class="pg-card" data-code="${esc(r.code)}">${who(r)}<div class="em">Sent ${ago(r.submitted_at)}</div>
          <table class="grid" style="margin-top:8px"><thead><tr><th style="width:120px"></th><th>Now</th><th>Proposed</th></tr></thead><tbody>
          ${changed.map(([k, l]) => `<tr><td><strong>${esc(l)}</strong></td><td>${val(r.live, k)}</td><td style="background:#f3fbef">${val(r.pending, k)}</td></tr>`).join('')}
          </tbody></table>
          ${can ? '<div class="acts" style="justify-content:flex-start"><button class="btn btn--primary btn--sm" data-approve>Approve</button><button class="btn btn--sm" data-reject>Send back…</button></div>' : ''}</div>`;
      }).join('') : '<p class="em">Nothing waiting.</p>'}</div>
    <div class="panel" style="margin-top:14px"><h2 class="serif">Personal pages in use</h2>
      ${d.others.length ? `<div style="overflow-x:auto"><table class="grid"><thead><tr><th>Referrer</th><th>What they've changed</th><th>Status</th><th></th></tr></thead><tbody>
      ${d.others.map((r) => `<tr data-code="${esc(r.code)}"><td>${who(r)}</td>
        <td>${PAGE_FIELDS.filter(([k]) => r.live?.[k]).map(([, l]) => esc(l)).join(', ') || '<span class="em">nothing (standard page)</span>'}</td>
        <td>${r.status === 'rejected' ? `<span class="chip chip--bad" title="${esc(r.review_note || '')}">Sent back</span>` : ''}${r.locked ? ' <span class="chip chip--draft">Editing off</span>' : ''}${r.reviewed_at ? `<div class="em">${esc(r.reviewed_by || '')} ${ago(r.reviewed_at)}</div>` : ''}</td>
        <td style="white-space:nowrap">${can ? `${Object.keys(r.live || {}).length ? '<button class="btn btn--sm" data-reset>Reset to standard</button> ' : ''}<button class="btn btn--sm" data-lock>${r.locked ? 'Allow editing' : 'Stop editing'}</button>` : ''}</td></tr>`).join('')}
      </tbody></table></div>` : '<p class="em">No one has changed their page yet.</p>'}</div>`;
  const all = [...d.pending, ...d.others];
  const act = async (payload, msg) => { try { await api('POST', {}, payload); toast(msg); renderLinks(); } catch (err) { toast(esc(err.message), 7000); } };
  $$('#lbody [data-code]').forEach((el) => {
    const r = all.find((x) => x.code === el.dataset.code);
    el.querySelector('[data-approve]')?.addEventListener('click', () => act({ action: 'referral-page-review', code: r.code, decision: 'approve' }, 'Approved. Their page is live.'));
    el.querySelector('[data-reject]')?.addEventListener('click', () => {
      const dlg = openDialog(`<div class="dlg-head"><h2 class="serif">Send back to ${esc(full(r.first_name, r.last_name))}</h2></div><div class="dlg-body">
        <div class="field"><label for="pg-why">What needs changing? <span class="help">(they get this by email)</span></label><textarea id="pg-why" rows="4" placeholder="e.g. Please don't mention prices; our team confirms those."></textarea></div>
        <div class="acts"><button class="btn" data-x>Cancel</button><button class="btn btn--primary" data-ok>Send back</button></div></div>`);
      dlg.querySelector('[data-x]').onclick = () => dlg.close();
      dlg.querySelector('[data-ok]').onclick = async () => { const note = dlg.querySelector('#pg-why').value.trim(); if (!note) return toast('Say what needs changing.'); dlg.close(); act({ action: 'referral-page-review', code: r.code, decision: 'reject', note }, 'Sent back.'); };
    });
    el.querySelector('[data-reset]')?.addEventListener('click', async () => {
      if (!(await confirmDialog('Reset to the standard page?', `${full(r.first_name, r.last_name)}'s headline, text, logo and contact details are removed from their invite page.`, 'Reset'))) return;
      act({ action: 'referral-page-reset', code: r.code }, 'Reset.');
    });
    el.querySelector('[data-lock]')?.addEventListener('click', () => act({ action: 'referral-page-lock', code: r.code, locked: !r.locked }, r.locked ? 'They can edit their page again.' : 'Editing turned off for them.'));
  });
}

boot();
