// node test/referral-links.smoke.mjs — Referral Form → Referral links tab in Chromium:
// rewards due, mark paid, referrers, add a link, settings + live preview.
// Needs TEST_PG_URL (MIGRATION-apply, -referral, -referral-links). SHOTS=dir saves screenshots.
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, extname } from 'node:path';
import pg from 'pg';
import { chromium } from 'playwright';
import handler, { __setSql, __setHubspotFetch } from '../netlify/functions/apply-forms.mjs';

const pool = new pg.Pool({ connectionString: process.env.TEST_PG_URL || 'postgres://postgres@127.0.0.1:55432/apply' });
const toText = (strings, vals) => strings.reduce((acc, s, i) => acc + s + (i < vals.length ? `$${i + 1}` : ''), '');
const sql = async (strings, ...vals) => (await pool.query(toText(strings, vals), vals)).rows;
sql.query = async (text, params = []) => (await pool.query(text, params)).rows;
__setSql(sql);
process.env.HUBSPOT_TOKEN = 'tok';
__setHubspotFetch(async () => new Response(JSON.stringify({ id: '9', url: 'https://cdn.example/hubfs/referral-materials/flyer.pdf', size: 20 }), { status: 201 }));
await pool.query('TRUNCATE referral_materials').catch(() => {});
await pool.query('TRUNCATE referral_logins, referral_codes, referrals CASCADE');
await pool.query(`DELETE FROM referral_settings`);
await pool.query(`INSERT INTO referral_codes (code, email, first_name, last_name, basis, clicks, last_login_at) VALUES
  ('sam-k7q2', 'sam@example.com', 'Sam', 'Rivera', 'South America Semester · Deposit Paid/Customer', 14, now()),
  ('ana-p3x9', 'ana@example.com', 'Ana', 'Ruiz', 'Added by Megan', 3, NULL)`);
await pool.query(`INSERT INTO referrals (source, ref_code, referrer_email, referrer_first_name, referrer_last_name, referred_email, referred_first_name, referred_last_name, stage, stage_at, reward_status, reward_amount, friend_discount, reward_due_at, referred_contact_id) VALUES
  ('link', 'sam-k7q2', 'sam@example.com', 'Sam', 'Rivera', 'mia@example.com', 'Mia', 'Chen', 'enrolled', now(), 'due', 500, 500, now(), '1201'),
  ('link', 'sam-k7q2', 'sam@example.com', 'Sam', 'Rivera', 'leo@example.com', 'Leo', 'Park', 'applied', now(), 'none', NULL, 500, NULL, '1202'),
  ('link', 'ana-p3x9', 'ana@example.com', 'Ana', 'Ruiz', 'kai@example.com', 'Kai', 'Lee', 'lead', now(), 'none', NULL, 500, NULL, NULL)`);

const deps = { verifiedUser: async () => ({ email: 'jake@x.org', name: 'Jake', roles: ['admin'] }), accessInputs: async () => ({ grants: null, dashboard: { slug: 'apply-form', allowedRoles: ['admin'] } }) };
const root = new URL('..', import.meta.url).pathname;
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost:8896');
  if (url.pathname === '/api/apply-forms') {
    const chunks = []; for await (const c of req) chunks.push(c);
    const out = await handler(new Request(url, { method: req.method, headers: req.headers, body: req.method === 'POST' ? Buffer.concat(chunks) : undefined }), {}, deps);
    res.writeHead(out.status, Object.fromEntries(out.headers)); res.end(Buffer.from(await out.arrayBuffer())); return;
  }
  const p = join(root, url.pathname.endsWith('/') ? `${url.pathname}index.html` : url.pathname);
  if (!existsSync(p)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': types[extname(p)] || 'application/octet-stream' }); res.end(readFileSync(p));
});
await new Promise((r) => server.listen(8896, r));
const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM || undefined });
const SHOTS = process.env.SHOTS;
let n = 0; const t = async (name, fn) => { await fn(); n++; console.log('  ✓', name); };
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => { errors.push(e.message); console.log('PAGEERROR', e.message); });
  page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE', m.text()); });
  await page.route('https://fonts.googleapis.com/**', (r) => r.fulfill({ body: '', contentType: 'text/css' }));
  await t('opens on #links with totals and the reward to pay', async () => {
    await page.goto('http://localhost:8896/apply-form/referral.html#links');
    await page.waitForSelector('.kpis');
    assert.match(await page.locator('.kpi--due').textContent(), /\$500.*1 reward to pay/);
    assert.equal(await page.locator('#lbody tbody tr').count(), 1);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/links-1-due.png`, fullPage: true });
  });
  await t('mark paid', async () => {
    await page.click('[data-paid]');
    await page.fill('#rw-note', 'Wise 12 Dec');
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/links-2-paid-dialog.png` });
    await page.click('dialog [data-ok]');
    await page.waitForSelector('#lbody .panel');
    const r = (await pool.query(`SELECT reward_status, reward_paid_by, reward_note FROM referrals WHERE referred_email = 'mia@example.com'`)).rows[0];
    assert.deepEqual([r.reward_status, r.reward_paid_by, r.reward_note], ['paid', 'Jake', 'Wise 12 Dec']);
  });
  await t('all friends + referrers', async () => {
    await page.click('[data-view=friends]');
    await page.waitForSelector('#lbody tbody tr');
    assert.equal(await page.locator('#lbody tbody tr').count(), 3);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/links-3-friends.png`, fullPage: true });
    await page.click('[data-view=people]');
    await page.waitForSelector('tr[data-code=sam-k7q2]');
    assert.match(await page.locator('tr[data-code=sam-k7q2]').textContent(), /14.*2.*1/);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/links-4-people.png`, fullPage: true });
  });
  await t('add an agent by hand with agency + own rate (no email)', async () => {
    await page.selectOption('#nc-kind', 'agent');
    await page.fill('#nc-email', 'heleen@agency.nl'); await page.fill('#nc-first', 'Heleen'); await page.fill('#nc-last', 'Visser');
    await page.fill('#nc-org', 'Weg-Wijs');
    await page.selectOption('#nc-ctype', 'percent'); await page.fill('#nc-cval', '12'); await page.fill('#nc-notes', 'MoU Dec 2026');
    await page.uncheck('#nc-send');
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/links-4a-add-agent.png`, fullPage: true });
    await page.click('#nc-go');
    await page.waitForSelector('tr[data-code^=heleen-]');
    assert.match(await page.locator('tr[data-code^=heleen-]').textContent(), /Agent[\s\S]*12% of tuition paid[\s\S]*own rate/);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/links-4b-people-agent.png`, fullPage: true });
  });
  await t('edit: switch Ana to instructor', async () => {
    await page.click('tr[data-code=ana-p3x9] [data-edit]');
    await page.selectOption('#ed-kind', 'instructor');
    await page.click('dialog [data-ok]');
    await page.waitForFunction(() => /Instructor/.test(document.querySelector('tr[data-code=ana-p3x9]')?.textContent || ''));
    const k = (await pool.query(`SELECT referrer_kind FROM referral_codes WHERE code = 'ana-p3x9'`)).rows[0].referrer_kind;
    assert.equal(k, 'instructor');
  });
  await t('settings: live preview, save', async () => {
    await page.click('[data-view=settings]');
    await page.fill('#ls-commission', '250');
    await page.fill('#ls-rewardLabel', '{reward} trip credit');
    assert.match(await page.locator('#ls-prev').textContent(), /\$250 trip credit/);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/links-5-settings.png`, fullPage: true });
    await page.click('#ls-save');
    await page.waitForSelector('.toast');
    const s = (await pool.query(`SELECT settings FROM referral_settings WHERE id = 'pd'`)).rows[0].settings;
    assert.equal(s.referrerReward, 250); assert.equal(s.rewardLabel, '{reward} trip credit');
  });
  await t('agent settings: % commission, no discount, preview with agency', async () => {
    await page.click('[data-kind=agent]');
    await page.fill('#ls-commission', '15');
    assert.match(await page.locator('#ls-prev').textContent(), /Heleen V\. from Weg-Wijs recommends/);
    assert.match(await page.locator('#ls-prev').textContent(), /commission of 15% of tuition paid/);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/links-6-agent-settings.png`, fullPage: true });
    await page.click('#ls-save');
    await page.waitForFunction(() => document.querySelectorAll('.toast').length > 0);
    await page.waitForTimeout(300);
    const s = (await pool.query(`SELECT settings FROM referral_settings WHERE id = 'pd'`)).rows[0].settings;
    assert.equal(s.kinds.agent.commission, 15);
    assert.equal(s.referrerReward, 250, 'student settings kept');
  });
  await t('materials: upload a file, add a link and a text, tagged by type', async () => {
    await page.click('[data-view=materials]');
    await page.click('#mt-add');
    await page.setInputFiles('#md-file', { name: 'Agent flyer.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 test') });
    await page.check('[data-kind=agent]');
    await page.fill('#md-desc', 'Print-ready A4');
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/mat-1-dialog.png` });
    await page.click('dialog [data-ok]');
    await page.waitForSelector('#lbody tr[data-id]');
    await page.click('#mt-add');
    await page.check('input[name=md-mode][value=link]');
    await page.fill('#md-title', 'Social media graphics (Canva)'); await page.fill('#md-url', 'https://www.canva.com/design/abc');
    await page.click('dialog [data-ok]');
    await page.waitForFunction(() => document.querySelectorAll('#lbody tr[data-id]').length === 2);
    await page.click('#mt-add');
    await page.check('input[name=md-mode][value=text]');
    await page.fill('#md-title', 'Email to families'); await page.fill('#md-body', 'Hi! Have a look at Pacific Discovery for a gap year: {link}');
    await page.check('[data-kind=agent]'); await page.check('[data-kind=instructor]');
    await page.click('dialog [data-ok]');
    await page.waitForFunction(() => document.querySelectorAll('#lbody tr[data-id]').length === 3);
    const rows = (await pool.query(`SELECT title, mode, kinds, url FROM referral_materials ORDER BY sort`)).rows;
    assert.deepEqual(rows.map((r) => [r.title, r.mode, r.kinds]), [['Agent flyer', 'file', ['agent']], ['Social media graphics (Canva)', 'link', []], ['Email to families', 'text', ['agent', 'instructor']]]);
    assert.equal(rows[0].url, 'https://cdn.example/hubfs/referral-materials/flyer.pdf');
    await page.click('#lbody tr[data-id]:nth-child(3) [data-up]');
    await page.waitForFunction(() => /Email to families/.test(document.querySelector('#lbody tr[data-id]:nth-child(2)')?.textContent || ''));
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/mat-2-list.png`, fullPage: true });
  });
  assert.deepEqual(errors, []);
} finally { await browser.close(); server.close(); await pool.end(); }
console.log(`referral links tab: ${n} passed`);
