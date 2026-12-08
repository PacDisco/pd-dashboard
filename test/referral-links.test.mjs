// node test/referral-links.test.mjs — the dashboard side of referral links:
// listing, settings, adding a link by hand, turning one off, marking rewards.
// Needs TEST_PG_URL (a Postgres with MIGRATION-apply, -referral and -referral-links applied).
import assert from 'node:assert/strict';
import pg from 'pg';
import { __setSql, referralLinks, referralLinksSettings, referralCodeCreate, referralCodeUpdate, referralCodeEdit, referralReward } from '../netlify/functions/apply-forms.mjs';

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

await pool.end();
console.log(`referral-links (dashboard): ${n} passed`);
