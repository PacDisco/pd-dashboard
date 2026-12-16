// node test/referral-links.test.mjs — the dashboard side of referral links:
// listing, settings, adding a link by hand, turning one off, marking rewards.
// Needs TEST_PG_URL (a Postgres with MIGRATION-apply, -referral and -referral-links applied).
import assert from 'node:assert/strict';
import pg from 'pg';
import { __setSql, __setHubspotFetch, referralActivity, referralPages, referralPageLock, referralMaterialSave, referralMaterialUpload, referralMaterialDelete, referralMaterialOrder, referralLinks, referralLinksSettings, referralCodeCreate, referralCodeUpdate, referralCodeEdit, referralReward } from '../netlify/functions/apply-forms.mjs';

const url = process.env.TEST_PG_URL;
if (!url) { console.log('referral-links: skipped (set TEST_PG_URL)'); process.exit(0); }
const pool = new pg.Pool({ connectionString: url });
const toText = (strings, vals) => strings.reduce((acc, s, i) => acc + s + (i < vals.length ? `$${i + 1}` : ''), '');
const sql = async (strings, ...vals) => (await pool.query(toText(strings, vals), vals)).rows;
sql.query = async (text, params = []) => (await pool.query(text, params)).rows;
__setSql(sql);
await pool.query('TRUNCATE referral_logins, referral_codes, referrals CASCADE');
await pool.query(`DELETE FROM referral_settings`);

const admissions = { email: 'megan@pacificdiscovery.org', actor: 'Megan', roles: ['admissions'], canPublish: true };
const outreach = { email: 'doreen@pacificdiscovery.org', actor: 'Doreen', roles: ['outreach'], canPublish: false };
const body = async (res) => ({ status: res.status, ...(await res.json()) });
let n = 0; const t = async (name, fn) => { await fn(); n++; console.log('  ✓', name); };

await t('empty: defaults, no rows', async () => {
  const d = await referralLinks(new URL('https://x/?action=referral-links'));
  assert.equal(d.settings.referrerReward, 500);
  assert.deepEqual(d.codes, []);
});

await t('settings: publishers only; validated; blank = default', async () => {
  assert.equal((await body(await referralLinksSettings({ settings: { referrerReward: 300 } }, outreach))).status, 403);
  const bad = await body(await referralLinksSettings({ settings: { shareMessage: 'no link' } }, admissions));
  assert.equal(bad.status, 422); assert.match(bad.error, /\{link\}/);
  const ok = await body(await referralLinksSettings({ settings: { referrerReward: '300', friendDiscount: '', enabled: true, notifyEmails: 'megan@pacificdiscovery.org' } }, admissions));
  assert.equal(ok.status, 200);
  assert.equal(ok.settings.referrerReward, 300);
  assert.equal(ok.settings.friendDiscount, 500);
  assert.equal((await pool.query(`SELECT updated_by FROM referral_settings WHERE id = 'pd'`)).rows[0].updated_by, 'Megan');
});

let code;
await t('add a link by hand (admissions); outreach can\'t; adding again reuses it', async () => {
  assert.equal((await body(await referralCodeCreate({ email: 'alum@example.com' }, outreach))).status, 403);
  const r = await body(await referralCodeCreate({ email: 'Alum@Example.com', first: 'Ana', last: 'Ruiz' }, admissions));
  assert.equal(r.status, 200); code = r.code.code;
  assert.match(code, /^ana-[a-z2-9]{4}$/); assert.equal(r.code.email, 'alum@example.com'); assert.equal(r.code.basis, 'Added by Megan');
  const again = await body(await referralCodeCreate({ email: 'alum@example.com', first: 'Ana' }, admissions));
  assert.equal(again.existed, true); assert.equal(again.code.code, code);
  assert.equal((await body(await referralCodeCreate({ email: 'nope' }, admissions))).status, 422);
});

await t('list: counts per referrer and totals', async () => {
  await pool.query(`INSERT INTO referrals (source, ref_code, referrer_email, referred_email, referred_first_name, stage, reward_status, reward_amount)
    VALUES ('link', $1, 'alum@example.com', 'f1@example.com', 'Fay', 'enrolled', 'due', 300), ('link', $1, 'alum@example.com', 'f2@example.com', 'Gus', 'applied', 'none', NULL),
           ('link', $1, 'alum@example.com', 'f3@example.com', 'Hal', 'duplicate', 'void', NULL)`, [code]);
  const d = await referralLinks(new URL('https://x/'));
  const c = d.codes.find((x) => x.code === code);
  assert.deepEqual([c.referred, c.enrolled], [2, 1]);
  assert.equal(d.totals.due, 1); assert.equal(d.totals.due_amount, 300);
  assert.equal(d.referrals[0].reward_status, 'due', 'due first');
  const q = await referralLinks(new URL('https://x/?q=gus'));
  assert.deepEqual(q.referrals.map((r) => r.referred_first_name), ['Gus']);
});

await t('rewards: mark paid (with amount + note), void needs a reason, back to due', async () => {
  const id = (await pool.query(`SELECT id FROM referrals WHERE referred_email = 'f1@example.com'`)).rows[0].id;
  assert.equal((await body(await referralReward({ id, status: 'paid' }, outreach))).status, 403);
  const p = await body(await referralReward({ id, status: 'paid', amount: '350', note: 'Wise 12 Dec' }, admissions));
  assert.equal(p.referral.reward_status, 'paid'); assert.equal(Number(p.referral.reward_amount), 350); assert.equal(p.referral.reward_paid_by, 'Megan');
  assert.equal((await body(await referralReward({ id, status: 'void' }, admissions))).status, 422);
  const back = await body(await referralReward({ id, status: 'due' }, admissions));
  assert.equal(back.referral.reward_status, 'due'); assert.equal(back.referral.reward_paid_at, null);
  assert.equal((await body(await referralReward({ id, status: 'bogus' }, admissions))).status, 422);
});

await t('turn a link off: signs them out everywhere', async () => {
  await pool.query(`INSERT INTO referral_logins (token_hash, kind, email, code, expires_at) VALUES ('h1', 'session', 'alum@example.com', $1, now() + interval '1 day')`, [code]);
  const r = await body(await referralCodeUpdate({ code, active: false }, admissions));
  assert.equal(r.active, false);
  assert.equal((await pool.query(`SELECT count(*)::int n FROM referral_logins WHERE code = $1`, [code])).rows[0].n, 0);
  assert.equal((await body(await referralCodeUpdate({ code: 'zzz-0000', active: true }, admissions))).status, 404);
});

await t('agents + instructors: add with type, agency and own rate; edit; per-type settings', async () => {
  const bad = await body(await referralCodeCreate({ email: 'x@agency.nl', kind: 'agent', commissionType: 'percent', commissionValue: 150 }, admissions));
  assert.equal(bad.status, 422);
  const a = await body(await referralCodeCreate({ email: 'heleen@agency.nl', first: 'Heleen', last: 'Visser', kind: 'agent', org: 'Weg-Wijs', commissionType: 'percent', commissionValue: '12', notes: 'MoU Dec 2026' }, admissions));
  assert.equal(a.status, 200);
  assert.deepEqual([a.code.referrer_kind, a.code.org_name, a.code.commission_type, Number(a.code.commission_value)], ['agent', 'Weg-Wijs', 'percent', 12]);
  const e = await body(await referralCodeEdit({ code: a.code.code, kind: 'agent', org: 'Weg-Wijs', commissionType: '', commissionValue: '' }, admissions));
  assert.equal(e.code.commission_type, null, 'back to the default');
  const i = await body(await referralCodeCreate({ email: 'tama@pd.org', first: 'Tama', kind: 'instructor' }, admissions));
  assert.equal(i.code.referrer_kind, 'instructor');
  const s = await body(await referralLinksSettings({ settings: { referrerReward: 300, kinds: { agent: { commissionType: 'percent', commission: 15, friendDiscount: 0 }, instructor: { commission: 200 } } } }, admissions));
  assert.equal(s.status, 200);
  assert.equal(s.settings.kinds.agent.commission, 15); assert.equal(s.settings.kinds.instructor.commission, 200); assert.equal(s.settings.kinds.instructor.friendDiscount, 500, 'default');
  const badS = await body(await referralLinksSettings({ settings: { kinds: { agent: { commissionType: 'percent', commission: 120 } } } }, admissions));
  assert.equal(badS.status, 422);
  const d = await referralLinks(new URL('https://x/?q=weg-wijs'));
  assert.equal(d.codes[0].org_name, 'Weg-Wijs');
});

await t('advisors: added with their company; a commission sent anyway is dropped; filter by advisor', async () => {
  const a = await body(await referralCodeCreate({ email: 'holly@interimprograms.com', first: 'Holly', kind: 'advisor', org: 'Interim Programs', commissionType: 'fixed', commissionValue: 500 }, admissions));
  assert.deepEqual([a.code.referrer_kind, a.code.org_name, a.code.commission_type, a.code.commission_value], ['advisor', 'Interim Programs', null, null]);
  const e = await body(await referralCodeEdit({ code: a.code.code, kind: 'advisor', org: 'Interim Programs', commissionType: 'percent', commissionValue: 10 }, admissions));
  assert.equal(e.code.commission_type, null);
  const act = await referralActivity(new URL('https://x/?action=referral-activity&kind=advisor&days=30'));
  assert.equal(act.kind, 'advisor');
});

await t('materials: upload to HubSpot, save file/link/text, validate, order, delete', async () => {
  await pool.query('TRUNCATE referral_materials');
  process.env.HUBSPOT_TOKEN = 'tok';
  let sent;
  __setHubspotFetch(async (url, init) => {
    sent = { url, auth: init.headers.Authorization, form: init.body };
    return new Response(JSON.stringify({ id: '777', url: 'https://12345.fs1.hubspotusercontent-na1.net/hubfs/12345/referral-materials/brochure.pdf', size: 11 }), { status: 201 });
  });
  assert.equal((await body(await referralMaterialUpload({ fileName: 'x.pdf', data: 'aGk=' }, outreach))).status, 403);
  const up = await body(await referralMaterialUpload({ fileName: 'Brochure 2027!.pdf', mime: 'application/pdf', data: Buffer.from('hello brochure').toString('base64') }, admissions));
  assert.equal(up.status, 200, JSON.stringify(up));
  assert.equal(sent.url, 'https://api.hubapi.com/files/v3/files'); assert.equal(sent.auth, 'Bearer tok');
  assert.equal(sent.form.get('folderPath'), '/referral-materials');
  assert.equal(JSON.parse(sent.form.get('options')).access, 'PUBLIC_NOT_INDEXABLE');
  assert.equal(sent.form.get('file').name, 'Brochure 2027.pdf');
  const big = await body(await referralMaterialUpload({ fileName: 'big.pdf', data: Buffer.alloc(4 * 1024 * 1024 + 1).toString('base64') }, admissions));
  assert.equal(big.status, 413);
  __setHubspotFetch(async () => new Response(JSON.stringify({ message: 'missing scopes' }), { status: 403 }));
  const noScope = await body(await referralMaterialUpload({ fileName: 'a.pdf', data: 'aGk=' }, admissions));
  assert.equal(noScope.status, 502); assert.match(noScope.error, /“files” scope/);

  const f = await body(await referralMaterialSave({ title: 'Brochure', mode: 'file', url: up.url, fileName: up.fileName, fileSize: up.size, mime: 'application/pdf', fileId: up.fileId, kinds: [] }, admissions));
  assert.equal(f.status, 200); assert.deepEqual(f.material.kinds, []);
  const l = await body(await referralMaterialSave({ title: 'Canva templates', mode: 'link', url: 'https://www.canva.com/design/x', kinds: ['agent', 'bogus', 'agent'] }, admissions));
  assert.deepEqual(l.material.kinds, ['agent'], 'unknown types dropped, no duplicates');
  const tx = await body(await referralMaterialSave({ title: 'Email', mode: 'text', body: 'Hi {referrer}, {link}', kinds: ['agent', 'instructor'] }, admissions));
  assert.equal(tx.material.url, null);
  assert.equal((await body(await referralMaterialSave({ title: 'Bad', mode: 'link', url: 'javascript:alert(1)' }, admissions))).status, 422);
  assert.equal((await body(await referralMaterialSave({ title: '', mode: 'text', body: 'x' }, admissions))).status, 422);
  assert.equal((await body(await referralMaterialSave({ title: 'x', mode: 'text', body: 'x' }, outreach))).status, 403);
  const off = await body(await referralMaterialSave({ ...l.material, kinds: l.material.kinds, active: false, fileName: '', id: l.material.id }, admissions));
  assert.equal(off.material.active, false);
  let d = await referralLinks(new URL('https://x/'));
  assert.deepEqual(d.materials.map((m) => m.title), ['Brochure', 'Canva templates', 'Email']);
  await body(await referralMaterialOrder({ ids: [tx.material.id, f.material.id, l.material.id] }, admissions));
  d = await referralLinks(new URL('https://x/'));
  assert.deepEqual(d.materials.map((m) => m.title), ['Email', 'Brochure', 'Canva templates']);
  assert.equal((await body(await referralMaterialDelete({ id: l.material.id }, admissions))).status, 200);
  assert.equal((await referralLinks(new URL('https://x/'))).materials.length, 2);
});

await t('activity: totals, sources, shares, per-referrer counts, last active, one person\'s timeline', async () => {
  await pool.query('TRUNCATE referral_events');
  const codes = (await pool.query(`SELECT code, referrer_kind FROM referral_codes ORDER BY created_at`)).rows;
  const agent = codes.find((c) => c.referrer_kind === 'agent').code;
  const other = codes.find((c) => c.code !== agent).code;
  await pool.query(`INSERT INTO referral_events (code, type, detail, created_at) VALUES
    ($1, 'signin', '{}', now() - interval '2 days'),
    ($1, 'visit', '{"from":"WhatsApp"}', now() - interval '2 days'),
    ($1, 'visit', '{"from":"WhatsApp"}', now() - interval '1 day'),
    ($1, 'visit', '{"from":"direct"}', now() - interval '1 day'),
    ($1, 'share', '{"channel":"whatsapp"}', now() - interval '1 day'),
    ($1, 'download', '{"title":"Agent flyer"}', now() - interval '1 day'),
    ($1, 'referred', '{"friend":"Noa B.","via":"application"}', now() - interval '20 hours'),
    ($1, 'stage', '{"friend":"Noa B.","stage":"paid in full"}', now() - interval '10 hours'),
    ($2, 'signin', '{}', now() - interval '200 days'),
    ($2, 'visit', '{"from":"Instagram"}', now() - interval '100 days')`, [agent, other]);
  const d = await referralActivity(new URL('https://x/?days=30'));
  const a = d.people.find((p) => p.code === agent);
  assert.deepEqual([a.signins, a.visits, a.shares, a.downloads, a.referred, a.enrolled], [1, 3, 1, 1, 1, 1]);
  assert.ok(a.last_active_ever);
  assert.equal(d.people[0].code, agent, 'most recently active first');
  const o = d.people.find((p) => p.code === other);
  assert.equal(o.visits, 0, 'outside the 30 days'); assert.ok(o.last_active_ever, 'but last active ever is known (200 days ago)');
  assert.deepEqual(d.sources, [{ source: 'WhatsApp', n: 2 }, { source: 'direct', n: 1 }]);
  assert.deepEqual(d.shares, [{ channel: 'whatsapp', n: 1 }]);
  assert.equal(d.totals.active, 1); assert.equal(d.totals.visits, 3);
  assert.equal(d.events[0].type, 'stage');
  const y = await referralActivity(new URL('https://x/?days=365'));
  assert.equal(y.people.find((p) => p.code === other).visits, 1);
  const agentsOnly = await referralActivity(new URL('https://x/?days=365&kind=agent'));
  assert.ok(agentsOnly.people.every((p) => p.referrer_kind === 'agent'));
  const one = await referralActivity(new URL(`https://x/?days=365&code=${agent}`));
  assert.equal(one.people.length, 1); assert.equal(one.events.length, 8);
});

await t('invite pages: who can edit + approval in settings; changes to approve; lock', async () => {
  await pool.query('TRUNCATE referral_profiles');
  const s1 = await body(await referralLinksSettings({ settings: { profileKinds: ['agent', 'instructor', 'bogus'], profileApproval: false } }, admissions));
  assert.deepEqual(s1.settings.profileKinds, ['agent', 'instructor']); assert.equal(s1.settings.profileApproval, false);
  const s2 = await body(await referralLinksSettings({ settings: {} }, admissions));
  assert.deepEqual(s2.settings.profileKinds, ['agent', 'advisor'], 'default'); assert.equal(s2.settings.profileApproval, true, 'default');
  const [a, b] = (await pool.query(`SELECT code FROM referral_codes ORDER BY created_at LIMIT 2`)).rows.map((r) => r.code);
  await pool.query(`INSERT INTO referral_profiles (code, live, pending, status, submitted_at) VALUES ($1, '{}', '{"headline":"Hallo","whatsapp":"+31 6 1234 5678"}', 'pending', now()),
    ($2, '{"headline":"Live one"}', NULL, 'none', NULL)`, [a, b]);
  let d = await referralPages();
  assert.deepEqual(d.pending.map((r) => r.code), [a]); assert.equal(d.pending[0].pending.headline, 'Hallo');
  assert.deepEqual(d.others.map((r) => r.code), [b]);
  assert.equal((await referralLinks(new URL('https://x/'))).pagesPending, 1);
  assert.equal((await body(await referralPageLock({ code: b, locked: true }, outreach))).status, 403);
  assert.equal((await body(await referralPageLock({ code: b, locked: true }, admissions))).locked, true);
  const c3 = (await pool.query(`SELECT code FROM referral_codes ORDER BY created_at OFFSET 2 LIMIT 1`)).rows[0].code;
  assert.equal((await body(await referralPageLock({ code: c3, locked: true }, admissions))).locked, true, 'works without a page yet');
  d = await referralPages();
  assert.ok(d.others.find((r) => r.code === c3).locked);
});

await pool.end();
console.log(`referral-links (dashboard): ${n} passed`);
