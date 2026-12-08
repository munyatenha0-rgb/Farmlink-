// The preview (demo) search and the real server search must give the same answers. Run on a freshly seeded database.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Client } from './helpers.mjs';

const core = new Function(fs.readFileSync(new URL('../../frontend/farmlink-core.js', import.meta.url), 'utf8') + '\nreturn FarmLinkCore;')();
const SHOPS = ['a1111111-1111-4111-8111-111111111111', 'a2222222-2222-4222-8222-222222222222'];

let shops;
test.before(async () => {
  const c = new Client();
  shops = [];
  let seq = 0;
  for (const id of SHOPS) {
    const r = await c.get('/api/shops/' + id);
    assert.equal(r.status, 200, 'this test needs the demo farms: run it on a freshly seeded database');
    const s = r.data.shop;
    s.listings = s.listings.map((l) => ({ ...l, seq: ++seq }));     // same order the seed was created in
    shops.push(s);
  }
});

const CASES = [
  {}, { q: 'tomato' }, { q: 'cows' }, { q: 'chicken' }, { q: 'maize meal' }, { q: 'fruit' }, { q: 'eggs' }, { q: 'nothing-like-this' }, { q: 'goromonzi' },
  { category: 'vegetables' }, { category: 'cattle' }, { q: 'tomato', category: 'vegetables' },
  { sort: 'price_asc' }, { sort: 'price_desc' }, { sort: 'name' }, { sort: 'newest' },
  { minPrice: 5 }, { maxPrice: 5 }, { minPrice: 4, maxPrice: 8, sort: 'price_desc' },
  { lat: -17.30, lng: 31.33 }, { lat: -17.55, lng: 31.05, sort: 'price_asc' }, { lat: -17.30, lng: 31.33, maxKm: 60 }, { lat: -17.30, lng: 31.33, maxKm: 10 },
  { sort: 'name', limit: 5, page: 1 }, { sort: 'name', limit: 5, page: 2 }, { sort: 'name', limit: 5, page: 3 }, { lat: -17.30, lng: 31.33, limit: 4, page: 2 },
  { organic: 1 }, { bulk: 1 }, { verified: 1 }, { q: 'veg' }, { q: 'MAIZE' }, { q: 'a b c' },
];

for (const params of CASES) {
  test('demo and server search agree for ' + JSON.stringify(params), async () => {
    const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
    const server = (await new Client().fresh('/api/search?' + qs)).data;
    const demo = core.searchLocal(shops, params);
    assert.deepEqual(demo.results.map((r) => r.listing.id), server.results.map((r) => r.listing.id), 'same products in the same order');
    assert.deepEqual([demo.total, demo.hasMore, demo.sort], [server.total, server.hasMore, server.sort]);
    assert.deepEqual(demo.results.map((r) => r.distanceKm), server.results.map((r) => r.distanceKm), 'same distances');
    assert.deepEqual(demo.farms.map((f) => f.id), server.farms.map((f) => f.id), 'same farms listed separately');
  });
}
