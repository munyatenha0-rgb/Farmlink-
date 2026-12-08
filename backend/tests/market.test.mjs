// Marketplace features: listing attributes, delivery settings, private payout number, verified farms, search filters.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Client, RUN, goodListing, goodSignup, signedUp, startFakes, enableTwoFactor, sql } from './helpers.mjs';

let fakes;
test.before(async () => { fakes = await startFakes(); });
test.after(() => fakes && fakes.close());

const T = 'mk' + RUN;
const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const admin = async () => { const a = await signedUp(); sql(`UPDATE users SET role='admin' WHERE email='${a.body.email}'`); await enableTwoFactor(a.c); return a.c; };

test('listings carry a harvest date, organic and bulk flags, and a stock count', async () => {
  const { c } = await signedUp({ listings: [] });
  const ok = await c.post('/api/listings', goodListing({ name: `Kale ${T}`, qty: '12', harvestDate: daysAgo(1), organic: true, bulk: true }));
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  assert.deepEqual([ok.data.listing.stock, ok.data.listing.harvestDate, ok.data.listing.organic, ok.data.listing.bulk, ok.data.listing.soldOut], [12, daysAgo(1), true, true, false]);
  const text = await c.post('/api/listings', goodListing({ name: `Beans ${T}`, qty: 'a few crates' }));
  assert.equal(text.data.listing.stock, null, 'text is not counted');
  assert.equal(text.data.listing.organic, false);
  assert.equal(text.data.listing.harvestDate, '');
  const zero = await c.post('/api/listings', goodListing({ name: `Gone ${T}`, qty: '0' }));
  assert.equal(zero.data.listing.soldOut, true);
  const edit = await c.put('/api/listings/' + ok.data.listing.id, goodListing({ name: `Kale ${T}`, qty: '7', organic: false }));
  assert.deepEqual([edit.data.listing.stock, edit.data.listing.organic, edit.data.listing.bulk], [7, false, false], 'unticked means off');
  assert.equal(sql(`SELECT stock FROM listings WHERE id='${ok.data.listing.id}'`)[0].stock, 7);
});

test('harvest dates must be real, recent, and not in the future', async () => {
  const { c } = await signedUp({ listings: [] });
  for (const [label, harvestDate] of [['wrong format', '12/11/2026'], ['not a real day', '2026-02-30'], ['text', 'yesterday'], ['future', new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10)], ['years ago', '2019-01-01']]) {
    const r = await c.post('/api/listings', goodListing({ harvestDate }));
    assert.equal(r.status, 400, label);
    assert.equal(r.data.field, 'harvestDate', label);
  }
  assert.equal((await c.post('/api/listings', goodListing({ harvestDate: today() }))).status, 201, 'today is fine');
  assert.equal((await c.post('/api/listings', goodListing({ harvestDate: '' }))).status, 201, 'blank is fine');
});

test('stock can never go below zero in the database itself', async () => {
  const { c } = await signedUp({ listings: [] });
  const l = (await c.post('/api/listings', goodListing({ qty: '3' }))).data.listing;
  assert.throws(() => sql(`UPDATE listings SET stock = -1 WHERE id='${l.id}'`));
  assert.equal(sql(`SELECT stock FROM listings WHERE id='${l.id}'`)[0].stock, 3);
});

test('search filters: organic, bulk, verified farms, and how far away', async () => {
  const U = 'fl' + T;   // its own search word, so the other tests' products never match
  const near = await signedUp({ shop: { name: 'Near Farm', district: 'Bindura', description: 'x', sells: ['x'] }, listings: [
    goodListing({ name: `Plain ${U}`, price: '2' }), goodListing({ name: `Organic ${U}`, price: '3', organic: true }), goodListing({ name: `Bulk ${U}`, price: '4', bulk: true }),
  ] });
  const far = await signedUp({ shop: { name: 'Far Farm', district: 'Bulawayo', description: 'x', sells: ['x'] }, listings: [goodListing({ name: `Far ${U}`, price: '5', organic: true })] });
  const find = (extra) => new Client().fresh(`/api/search?q=${U}${extra}`);
  const names = (r) => r.data.results.map((x) => x.listing.name).sort();

  assert.equal((await find('')).data.total, 4);
  assert.deepEqual(names(await find('&organic=1')), [`Far ${U}`, `Organic ${U}`]);
  assert.deepEqual(names(await find('&bulk=1')), [`Bulk ${U}`]);
  assert.deepEqual(names(await find('&organic=1&bulk=1')), [], 'both filters together');
  assert.equal((await find('&verified=1')).data.total, 0, 'nobody is verified yet');

  const a = await admin();
  assert.equal((await a.post(`/api/admin/shops/${near.r.data.shop.id}/verified`, { verified: true })).status, 200);
  const verified = await find('&verified=1');
  assert.deepEqual(names(verified), [`Bulk ${U}`, `Organic ${U}`, `Plain ${U}`]);
  assert.equal(verified.data.results[0].shop.farmVerified, true);
  assert.equal((await find('')).data.results.find((x) => x.shop.name === 'Far Farm').shop.farmVerified, false);

  const here = '&lat=-17.30&lng=31.33';
  assert.equal((await find(here + '&maxKm=100')).data.total, 3, 'only the Bindura farm is within 100 km');
  assert.equal((await find(here + '&maxKm=5000')).data.total, 4, 'distances above 2000 km are ignored, so everything shows');
  assert.equal((await find('&maxKm=100')).data.total, 4, 'a distance limit needs a location; without one it is ignored');
  const sorted = await find(here + '&maxKm=1000&sort=price_desc&limit=2&page=1');
  assert.deepEqual(sorted.data.results.map((x) => x.listing.price), ['5', '4'], 'distance filter works with other sorts and with pages');
  assert.equal(sorted.data.total, 4);
  assert.equal((await find(here + '&maxKm=1000&organic=1')).data.total, 2);
  assert.equal((await find(here + '&maxKm=0')).data.total, 4, 'zero is ignored');
});

test('only an admin can give the Verified farm badge, and it is logged', async () => {
  const farm = await signedUp();
  const url = `/api/admin/shops/${farm.r.data.shop.id}/verified`;
  assert.equal((await new Client().post(url, { verified: true })).status, 401);
  assert.equal((await farm.c.post(url, { verified: true })).status, 403, 'a farmer cannot verify their own farm');
  assert.equal((await farm.c.put('/api/shop', { ...farm.r.data.shop, farmVerified: true, farm_verified: 1 })).status, 200);
  assert.equal(sql(`SELECT farm_verified FROM shops WHERE id='${farm.r.data.shop.id}'`)[0].farm_verified, 0, 'sending the flag does nothing');
  const a = await admin();
  assert.equal((await a.post(url, { verified: 'yes' })).status, 400);
  assert.equal((await a.post(`/api/admin/shops/${crypto.randomUUID()}/verified`, { verified: true })).status, 404);
  assert.equal((await a.post(url, { verified: true })).status, 200);
  assert.equal((await new Client().get('/api/shops/' + farm.r.data.shop.id)).data.shop.farmVerified, true);
  assert.equal((await a.post(url, { verified: false })).status, 200);
  assert.equal((await new Client().get('/api/shops/' + farm.r.data.shop.id)).data.shop.farmVerified, false);
  const log = (await a.get('/api/admin/log')).data.entries.filter((e) => e.target === farm.r.data.shop.id).map((e) => e.action).sort();
  assert.deepEqual(log, ['unverify_farm', 'verify_farm']);
});

test('delivery settings are saved, checked, and kept when not sent', async () => {
  const { c, r } = await signedUp();
  assert.deepEqual([r.data.shop.deliveryMode, r.data.shop.deliveryFee, r.data.shop.deliveryAreas], ['pickup', 0, '']);
  const base = { name: r.data.shop.name, district: r.data.shop.district, description: r.data.shop.description, sells: r.data.shop.sells };
  const set = await c.put('/api/shop', { ...base, deliveryMode: 'both', deliveryFee: '3.5', deliveryAreas: 'Avondale, Borrowdale' });
  assert.equal(set.status, 200, JSON.stringify(set.data));
  assert.deepEqual([set.data.shop.deliveryMode, set.data.shop.deliveryFee, set.data.shop.deliveryAreas], ['both', 3.5, 'Avondale, Borrowdale']);
  const kept = await c.put('/api/shop', { ...base, name: 'Renamed' });
  assert.deepEqual([kept.data.shop.deliveryMode, kept.data.shop.deliveryFee], ['both', 3.5], 'not sending them leaves them alone');
  for (const bad of [{ deliveryMode: 'teleport' }, { deliveryFee: '-1' }, { deliveryFee: 'free' }, { deliveryFee: '5000' }, { deliveryFee: '1.234' }, { deliveryAreas: 'x'.repeat(201) }]) {
    assert.equal((await c.put('/api/shop', { ...base, ...bad })).status, 400, JSON.stringify(bad));
  }
  const pub = (await new Client().get('/api/shops/' + r.data.shop.id)).data.shop;
  assert.deepEqual([pub.deliveryMode, pub.deliveryFee, pub.deliveryAreas], ['both', 3.5, 'Avondale, Borrowdale'], 'buyers can see the delivery options');
});

test('the payout number is private: the farmer can set it, nobody else can ever read it', async () => {
  const { c, r } = await signedUp();
  const number = '0771 998 877';
  assert.equal((await new Client().put('/api/payout', { ecocash: number })).status, 401);
  assert.equal((await c.put('/api/payout', { ecocash: '12' })).status, 400);
  const set = await c.put('/api/payout', { ecocash: number });
  assert.equal(set.status, 200, JSON.stringify(set.data));
  assert.equal((await c.get('/api/me')).data.shop.payoutEcocash, set.data.payoutEcocash);
  const digits = set.data.payoutEcocash.replace(/\D/g, '');
  const stranger = new Client();
  for (const p of ['/api/shops/' + r.data.shop.id, '/api/shops?limit=48', `/api/search?q=${r.data.shop.name}`, '/api/config']) {
    const body = JSON.stringify((await stranger.fresh(p)).data);
    assert.equal(body.includes(digits) || body.includes('payout'), false, p);
  }
  assert.equal(JSON.stringify((await c.put('/api/shop', { ...r.data.shop, name: 'Again' })).data).includes('payout'), true, 'the owner sees it in their own shop');
  const a = await admin();
  assert.equal((await c.put('/api/payout', { ecocash: '' })).data.payoutEcocash, '', 'it can be cleared');
  assert.equal(sql(`SELECT payout_ecocash FROM shops WHERE id='${r.data.shop.id}'`)[0].payout_ecocash, null);
  assert.ok(a);
});
