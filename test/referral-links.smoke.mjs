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
// A stand-in for pd-apply's /api/referral-link/email-* (the dashboard only relays to it).
const applyCalls = [];
const fakeApply = http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
  const route = new URL(req.url, 'http://x').pathname.split('/').pop();
  applyCalls.push({ route, body, key: req.headers['x-apply-key'] });
  const out = route === 'email-preview'
    ? { count: 2, byKind: { agent: 2 }, sample: { to: 'heleen@agency.nl', name: 'Heleen Visser', subject: body.subject.replace('{first_name}', 'Heleen'), html: '<p>Hi Heleen,</p><p>Your link: https://apply.pacificdiscovery.org/r/heleen-4acf</p>' } }
    : route === 'email-test' ? { ok: true, to: body.to, as: 'heleen@agency.nl' }
    : route === 'email-send' ? { ok: true, mode: 'background', email: { id: '00000000-0000-0000-0000-000000000001' } } : { ok: true };
  if (route === 'page-review') {
    if (body.decision === 'approve') await pool.query(`UPDATE referral_profiles SET live = pending, pending = NULL, status = 'none', reviewed_by = $2, reviewed_at = now() WHERE code = $1`, [body.code, body.by]);
    else await pool.query(`UPDATE referral_profiles SET status = 'rejected', review_note = $2, reviewed_by = $3, reviewed_at = now() WHERE code = $1`, [body.code, body.note, body.by]);
  }
  if (route === 'email-send') await pool.query(`INSERT INTO referral_emails (subject, body, kinds, status, total, sent, created_by) VALUES ($1, $2, $3, 'sending', 2, 1, 'Jake')`, [body.subject, body.body, body.kinds]);
  res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out));
});
await new Promise((r) => fakeApply.listen(8898, r));
process.env.APPLY_SITE_URL = 'http://localhost:8898'; process.env.APPLY_SERVICE_KEY = 'svc';
await pool.query('TRUNCATE referral_emails CASCADE').catch(() => {});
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
  await t('advisors: no fee or discount fields; add one with their company; no fee shown', async () => {
    assert.equal(await page.locator('#ls-friendDiscount').count(), 0, 'agents: no discount field');
    await page.click('[data-kind=advisor]');
    assert.equal(await page.locator('#ls-commission').count(), 0); assert.equal(await page.locator('#ls-friendDiscount').count(), 0);
    assert.match(await page.locator('#lbody .notice').textContent(), /Advisors don't get a referral fee/);
    assert.match(await page.locator('#ls-prev').textContent(), /Holly B\. from Interim Programs recommends/);
    assert.doesNotMatch(await page.locator('#ls-prev').textContent(), /\$/);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/links-6b-advisor-settings.png`, fullPage: true });
    await page.click('[data-view=people]');
    await page.waitForSelector('#nc-kind');
    await page.selectOption('#nc-kind', 'advisor');
    assert.ok(await page.locator('#nc-org').isVisible(), 'company field');
    assert.ok(!(await page.locator('#nc-ctype').isVisible()), 'no commission override');
    await page.fill('#nc-email', 'holly@interimprograms.com'); await page.fill('#nc-first', 'Holly'); await page.fill('#nc-last', 'Bull');
    await page.fill('#nc-org', 'Interim Programs'); await page.uncheck('#nc-send');
    await page.click('#nc-go');
    await page.waitForSelector('tr[data-code^=holly-]');
    assert.match(await page.locator('tr[data-code^=holly-]').textContent(), /Advisor[\s\S]*No fee/);
    const c = (await pool.query(`SELECT referrer_kind, org_name, commission_type FROM referral_codes WHERE email = 'holly@interimprograms.com'`)).rows[0];
    assert.deepEqual([c.referrer_kind, c.org_name, c.commission_type], ['advisor', 'Interim Programs', null]);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/links-6c-advisor-people.png`, fullPage: true });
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
  await t('emails: pick types, placeholders, preview, test, send (confirm), progress + reuse', async () => {
    await page.click('[data-view=emails]');
    await page.check('[data-ekind=agent]');
    await page.fill('#em-subject', 'New materials for you, {first_name}');
    await page.click('#em-body'); await page.keyboard.press('Control+Home');
    await page.click('[data-ph=first_name]');
    assert.equal(await page.isDisabled('#em-send'), true, 'send needs a preview first');
    await page.click('#em-preview');
    await page.waitForSelector('#em-prev iframe');
    assert.match(await page.locator('#em-prev').textContent(), /2 people \(2 agent\)/);
    assert.equal(await page.locator('#em-send').textContent(), 'Send to 2…');
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/em-1-compose.png`, fullPage: true });
    await page.click('#em-test');
    await page.waitForFunction(() => /Test sent to/.test(document.body.textContent));
    assert.equal(applyCalls.find((c) => c.route === 'email-test').body.to, 'jake@x.org');
    // Editing after the preview means previewing again.
    await page.fill('#em-subject', 'Changed {first_name}');
    assert.equal(await page.isDisabled('#em-send'), true);
    await page.click('#em-preview'); await page.waitForFunction(() => !document.querySelector('#em-send').disabled);
    await page.click('#em-send');
    await page.click('dialog [data-ok]');
    await page.waitForSelector('tr[data-eid]');
    const sent = applyCalls.find((c) => c.route === 'email-send');
    assert.deepEqual(sent.body.kinds, ['agent']); assert.equal(sent.body.by, 'Jake'); assert.equal(sent.key, 'svc');
    assert.ok(sent.body.body.startsWith('{first_name}'), sent.body.body.slice(0, 30));
    assert.match(await page.locator('tr[data-eid]').first().textContent(), /Changed \{first_name\}[\s\S]*1\/2[\s\S]*Sending/);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/em-2-history.png`, fullPage: true });
    await page.click('tr[data-eid] [data-reuse]');
    assert.equal(await page.inputValue('#em-subject'), 'Changed {first_name}');
  });
  await t('activity: totals, sources, referrers sorted by last active, feed, timeline', async () => {
    await pool.query('TRUNCATE referral_events');
    await pool.query(`INSERT INTO referral_events (code, type, detail, created_at) VALUES
      ('sam-k7q2', 'signin', '{}', now() - interval '3 days'),
      ('sam-k7q2', 'share', '{"channel":"whatsapp"}', now() - interval '3 days'),
      ('sam-k7q2', 'visit', '{"from":"WhatsApp"}', now() - interval '2 days'),
      ('sam-k7q2', 'visit', '{"from":"Instagram"}', now() - interval '2 days'),
      ('sam-k7q2', 'referred', '{"friend":"Leo P.","via":"application"}', now() - interval '1 day'),
      ('sam-k7q2', 'download', '{"title":"Agent flyer"}', now() - interval '5 hours'),
      ('ana-p3x9', 'email', '{"subject":"New 2027 brochure"}', now() - interval '4 hours'),
      ('sam-k7q2', 'stage', '{"friend":"Mia C.","stage":"paid in full"}', now() - interval '2 hours'),
      ('sam-k7q2', 'reward_due', '{"friend":"Mia C.","amount":500}', now() - interval '2 hours')`);
    await page.click('[data-view=activity]');
    await page.waitForSelector('#lbody .feed');
    assert.match(await page.locator('#lbody .kpis').textContent(), /1active referrers/);
    const feed = await page.locator('#lbody .feed').textContent();
    assert.match(feed, /Sam Rivera’s \$500 reward is due \(Mia C\.\)/);
    assert.match(feed, /Sam Rivera’s link was opened from WhatsApp/);
    assert.match(feed, /Sam Rivera shared on WhatsApp/);
    assert.match(feed, /Ana Ruiz was emailed “New 2027 brochure”/);
    const first = await page.locator('#lbody tr[data-code]').first().getAttribute('data-code');
    assert.equal(first, 'sam-k7q2');
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/act-1.png`, fullPage: true });
    await page.click('#lbody tr[data-code=sam-k7q2]');
    await page.waitForSelector('dialog .feed');
    assert.equal(await page.locator('dialog .feed-i').count(), 8);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/act-2-timeline.png` });
    await page.click('dialog [data-x]');
    await page.click('[data-sort=quiet]');
    await page.waitForSelector('#lbody .feed');
    assert.equal(await page.locator('#lbody tr[data-code=sam-k7q2]').count(), 0, 'Sam is not quiet');
  });
  await t('page changes: compare now vs proposed, approve, send back, stop editing', async () => {
    await pool.query('TRUNCATE referral_profiles');
    const heleen = (await pool.query(`SELECT code FROM referral_codes WHERE email = 'heleen@agency.nl'`)).rows[0].code;
    await pool.query(`INSERT INTO referral_profiles (code, live, pending, status, submitted_at) VALUES
      ($1, '{"headline":"Heleen recommends Pacific Discovery"}', '{"headline":"Heleen van Weg-Wijs raadt Pacific Discovery aan","text":"Hallo! Wij begeleiden al jaren Nederlandse studenten.","whatsapp":"+31 6 1234 5678"}', 'pending', now() - interval '20 minutes'),
      ('sam-k7q2', '{}', '{"text":"Ask me anything about Patagonia!"}', 'pending', now() - interval '1 hour')`, [heleen]);
    await page.reload(); // fresh counts
    await page.waitForSelector('[data-view=pages]');
    assert.match(await page.locator('[data-view=pages]').textContent(), /Page changes \(2\)/);
    await page.click('[data-view=pages]');
    await page.waitForSelector('.pg-card');
    const card = page.locator(`.pg-card[data-code="${heleen}"]`);
    assert.match(await card.textContent(), /HeadlineHeleen recommends Pacific DiscoveryHeleen van Weg-Wijs raadt/);
    assert.match(await card.textContent(), /WhatsAppnone\+31 6 1234 5678/);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/pages-1-approve.png`, fullPage: true });
    await card.locator('[data-approve]').click();
    await page.waitForFunction((c) => !document.querySelector(`.pg-card[data-code="${c}"]`) && document.querySelector('#lbody'), heleen);
    assert.equal((await pool.query(`SELECT live->>'headline' h FROM referral_profiles WHERE code = $1`, [heleen])).rows[0].h, 'Heleen van Weg-Wijs raadt Pacific Discovery aan');
    await page.waitForSelector('.pg-card[data-code="sam-k7q2"] [data-reject]');
    await page.click('.pg-card[data-code="sam-k7q2"] [data-reject]');
    await page.fill('#pg-why', 'Please add a sentence about the program.');
    await page.click('dialog [data-ok]');
    await page.waitForFunction(() => /Sent back/.test(document.querySelector('#lbody')?.textContent || ''));
    assert.equal(applyCalls.filter((c) => c.route === 'page-review').at(-1).body.note, 'Please add a sentence about the program.');
    await page.click(`tr[data-code="${heleen}"] [data-lock]`);
    await page.waitForFunction((c) => /Editing off/.test(document.querySelector(`tr[data-code="${c}"]`)?.textContent || ''), heleen);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/pages-2-in-use.png`, fullPage: true });
  });
  assert.deepEqual(errors, []);
} finally { await browser.close(); server.close(); fakeApply.close(); await pool.end(); }
console.log(`referral links tab: ${n} passed`);
