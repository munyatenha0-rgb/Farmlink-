// The copyright / complaint process: anyone can report, only admins can read, and an admin can take a shop down.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Client, RUN, email, goodSignup, signedUp, startFakes, enableTwoFactor, sql } from './helpers.mjs';

let fakes;
test.before(async () => { fakes = await startFakes(); });
test.after(() => fakes && fakes.close());

const notice = (extra = {}) => ({
  kind: 'copyright', name: 'Rudo Photographer', email: email('claim'), url: 'https://farmlink.example/shop?shop=' + crypto.randomUUID(),
  details: 'This photo of my tomatoes was copied from my website without permission.', work: 'Photo "Tomatoes at dawn", https://example.com/tomatoes',
  signature: 'Rudo Photographer', statements: true, ...extra,
});
const admin = async () => {
  const a = await signedUp(); sql(`UPDATE users SET role='admin' WHERE email='${a.body.email}'`); await enableTwoFactor(a.c); return a.c;
};

test('anyone can send a complete copyright notice and gets a reference number', async () => {
  const r = await new Client().post('/api/reports', notice());
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.match(r.data.reference, /^[0-9a-f]{8}$/);
});

test('a copyright notice needs every legal part; other reports need less', async () => {
  const bad = [
    ['no signature', { signature: '' }, 'signature'], ['statements not ticked', { statements: false }, 'statements'],
    ['statements as text', { statements: 'yes' }, 'statements'], ['no original work named', { work: '' }, 'work'],
    ['no page address', { url: '' }, 'url'], ['an address that is not a web address', { url: 'javascript:alert(1)' }, 'url'],
    ['an address with spaces', { url: 'https://a.example/x y' }, 'url'], ['bad email', { email: 'nope' }, 'email'],
    ['details too short', { details: 'bad' }, 'details'], ['unknown kind', { kind: 'spam' }, 'kind'], ['no kind', { kind: undefined }, 'kind'],
  ];
  for (const [label, patch, field] of bad) {
    const r = await new Client().post('/api/reports', notice(patch));
    assert.equal(r.status, 400, `${label}: ${JSON.stringify(r.data)}`);
    if (field) assert.equal(r.data.field, field, label);
  }
  const other = await new Client().post('/api/reports', { kind: 'other', name: 'Buyer', email: email('b'), url: 'https://farmlink.example/shop', details: 'This farm sells things that look unsafe.' });
  assert.equal(other.status, 201, JSON.stringify(other.data));
});

test('reports are rate limited so the form cannot be used to flood us', async () => {
  const c = new Client();
  let limited;
  for (let i = 0; i < 7; i++) { const r = await c.post('/api/reports', notice()); if (r.status === 429) { limited = r; break; } }
  assert.ok(limited);
  assert.ok(limited.res.headers.get('retry-after'));
  const same = email('same'); const results = [];
  for (let i = 0; i < 5; i++) results.push((await new Client().post('/api/reports', notice({ email: same }))).status);
  assert.ok(results.includes(429), 'and per email address: ' + results);
});

test('only admins can read reports; an admin can list, close them, and everything is logged', async () => {
  const marker = 'Report marker ' + RUN + Math.random().toString(36).slice(2, 6);
  const submitted = await new Client().post('/api/reports', notice({ details: marker + ' <script>alert(1)</script>' }));
  assert.equal(submitted.status, 201);
  const ordinary = (await signedUp()).c;
  assert.equal((await ordinary.get('/api/admin/reports')).status, 403);
  assert.equal((await new Client().get('/api/admin/reports')).status, 401);
  assert.equal((await new Client().post('/api/admin/reports/' + crypto.randomUUID() + '/status', { status: 'actioned' })).status, 401);

  const a = await admin();
  const list = await a.get('/api/admin/reports');
  assert.equal(list.status, 200);
  const found = list.data.reports.find((r) => r.reference === submitted.data.reference);
  assert.ok(found, 'the admin sees it');
  assert.equal(found.kind, 'copyright');
  assert.ok(found.details.includes('<script>alert(1)</script>'), 'sent back as plain text; the admin page escapes it when showing it');
  assert.equal(found.statements, true);
  assert.equal(found.status, 'open');
  assert.ok((await a.get('/api/admin/summary')).data.openReports >= 1);

  assert.equal((await a.post(`/api/admin/reports/${found.id}/status`, { status: 'bogus' })).status, 400);
  assert.equal((await a.post(`/api/admin/reports/${crypto.randomUUID()}/status`, { status: 'actioned' })).status, 404);
  assert.equal((await a.post(`/api/admin/reports/${found.id}/status`, { status: 'actioned' })).status, 200);
  assert.equal((await a.get('/api/admin/reports')).data.reports.some((r) => r.id === found.id), false, 'no longer in the open list');
  assert.equal((await a.get('/api/admin/reports?status=actioned')).data.reports.some((r) => r.id === found.id), true);
  const log = (await a.get('/api/admin/log')).data.entries;
  assert.ok(log.some((e) => e.action === 'report_actioned' && e.target === found.id));
});

test('the whole takedown: a copyright notice arrives, the admin hides the shop, buyers no longer see it, the owner still can', async () => {
  const farm = await signedUp({ shop: { ...goodSignup().shop, name: 'Copied Photo Farm ' + RUN } });
  const url = `https://farmlink.example/shop?shop=${farm.r.data.shop.id}`;
  const r = await new Client().post('/api/reports', notice({ url }));
  assert.equal(r.status, 201);
  const a = await admin();
  const report = (await a.get('/api/admin/reports')).data.reports.find((x) => x.url === url);
  assert.ok(report);
  assert.equal((await a.post(`/api/admin/shops/${farm.r.data.shop.id}/hidden`, { hidden: true })).status, 200);
  assert.equal((await new Client().fresh('/api/shops/' + farm.r.data.shop.id)).status, 404);
  assert.equal((await farm.c.get('/api/shops/' + farm.r.data.shop.id)).status, 200, 'the owner can still see it, to fix it');
  assert.equal((await a.post(`/api/admin/reports/${report.id}/status`, { status: 'actioned' })).status, 200);
});
