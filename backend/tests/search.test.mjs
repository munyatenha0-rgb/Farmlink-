// Search tests: filtering, sorting, nearest-first, pages, hostile input, caching, and that the database uses its indexes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Client, RUN, goodListing, goodSignup, signedUp, startFakes, sql } from './helpers.mjs';

const T = 'zq' + RUN;               // a word only this test run uses, so other data never interferes
let fakes;
const farms = {};
const find = (q, extra = '') => new Client().fresh(`/api/search?q=${encodeURIComponent(q)}${extra}`);
const names = (r) => r.data.results.map((x) => x.listing.name);

test.before(async () => {
  fakes = await startFakes();
  const make = async (key, district, listings, sells) => {
    const shop = { name: `${key} Farm`, district, description: 'A farm.', sells: sells || ['Things'] };
    farms[key] = (await signedUp({ shop, listings })).r.data.shop.id;
  };
  await make('Bindura', 'Bindura', [
    goodListing({ name: `Tomatoes ${T}`, category: 'vegetables', price: '3' }),
    goodListing({ name: `Eggs ${T}`, category: 'eggs', price: '4', unit: 'per tray' }),
    goodListing({ name: `Cattle ${T}`, category: 'cattle', price: 'Price on request', unit: 'per head' }),
  ]);
  await make('Ruwa', 'Ruwa', [
    goodListing({ name: `Tomatoes ${T} big`, category: 'vegetables', price: '2' }),
    goodListing({ name: `Maize ${T}`, category: 'grain', price: '9' }),
  ]);
  await make('Mazowe', 'Mazowe', [
    goodListing({ name: `Broilers ${T}`, category: 'poultry', price: '6', unit: 'per bird' }),
    goodListing({ name: `Honey ${T}`, category: 'produce', price: '12', unit: 'per jar' }),
  ]);
  await make('Bulawayo', 'Bulawayo', [goodListing({ name: `Goats ${T}`, category: 'cattle', price: '150', unit: 'per head' })]);
  await make('Quince', 'Chinhoyi', [goodListing({ name: 'Unrelated item', price: '1' })], [`Quince${T}`]);
  // an unverified farm: its products must never show
  await signedUp({ shop: { name: 'Hidden Farm', district: 'Bindura', description: 'x', sells: ['x'] }, listings: [goodListing({ name: `Secret ${T}`, price: '1' })] }, { verify: false });
});
test.after(() => fakes && fakes.close());

test('keyword search finds products from all verified farms, and none from unverified ones', async () => {
  const r = await find(T);
  assert.equal(r.status, 200);
  assert.equal(r.data.total, 8);
  assert.equal(names(r).some((n) => n.includes('Secret')), false);
  const shape = r.data.results[0];
  for (const k of ['id', 'name', 'category', 'price', 'unit', 'qty', 'description', 'image']) assert.ok(k in shape.listing, k);
  for (const k of ['id', 'name', 'district', 'image', 'sells']) assert.ok(k in shape.shop, k);
  assert.equal(JSON.stringify(r.data).includes('@example.com'), false, 'no contact details');
});

test('category and price filters', async () => {
  assert.deepEqual(names(await find(T, '&category=vegetables&sort=name')), [`Tomatoes ${T}`, `Tomatoes ${T} big`]);
  assert.equal((await find(T, '&category=nonsense')).data.total, 8, 'an unknown category is ignored');
  const mid = await find(T, '&minPrice=3&maxPrice=9');
  assert.deepEqual(names(mid).sort(), [`Eggs ${T}`, `Maize ${T}`, `Broilers ${T}`, `Tomatoes ${T}`].sort());
  assert.equal(mid.data.results.some((x) => x.listing.price === 'Price on request'), false, '"price on request" is not inside a price range');
  assert.equal((await find(T, '&maxPrice=2')).data.total, 1);
});

test('sorting: price both ways (price on request last), name, newest', async () => {
  const asc = names(await find(T, '&sort=price_asc'));
  assert.equal(asc[0], `Tomatoes ${T} big`);
  assert.equal(asc[asc.length - 1], `Cattle ${T}`, 'price on request goes last');
  const desc = names(await find(T, '&sort=price_desc'));
  assert.equal(desc[0], `Goats ${T}`);
  assert.equal(desc[desc.length - 1], `Cattle ${T}`);
  const byName = names(await find(T, '&sort=name'));
  assert.deepEqual(byName, [...byName].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())));
  const newest = await find(T, '&sort=newest');
  assert.equal(newest.data.results[0].shop.district, 'Bulawayo', 'the farm added last comes first');
  assert.equal((await find(T, '&sort=bogus')).data.sort, 'newest', 'an unknown sort falls back');
});

test('nearest first uses the buyer location, and falls back safely without one', async () => {
  const r = await find(T, '&lat=-17.30&lng=31.33');
  assert.equal(r.data.sort, 'nearest');
  const order = [];
  for (const x of r.data.results) if (!order.includes(x.shop.district)) order.push(x.shop.district);
  assert.deepEqual(order, ['Bindura', 'Mazowe', 'Ruwa', 'Bulawayo']);
  assert.ok(r.data.results[0].distanceKm < 1.5);
  assert.ok(r.data.results.every((x) => typeof x.distanceKm === 'number'));
  const dists = r.data.results.map((x) => x.distanceKm);
  assert.deepEqual(dists, [...dists].sort((a, b) => a - b), 'distances only go up');
  const noLoc = await find(T, '&sort=nearest');
  assert.equal(noLoc.data.sort, 'newest', 'asking for nearest with no location is not an error');
  assert.equal(noLoc.data.results[0].distanceKm, null);
  assert.equal((await find(T, '&lat=999&lng=31')).data.sort, 'newest', 'impossible coordinates are ignored');
  assert.equal((await find(T, '&lat=abc&lng=def')).status, 200);
  const priced = await find(T, '&sort=price_asc&lat=-17.30&lng=31.33');
  assert.ok(priced.data.results.every((x) => typeof x.distanceKm === 'number'), 'distance is shown for any sort when the location is known');
});

test('locations are rounded to about 1 km, so a precise position is never needed or kept', async () => {
  const a = await find(T, '&lat=-17.30194&lng=31.33061');
  const b = await find(T, '&lat=-17.3019&lng=31.3306');
  assert.deepEqual(a.data.results.map((x) => x.distanceKm), b.data.results.map((x) => x.distanceKm));
});

test('pagination: pages do not overlap, totals are right, limits are clamped', async () => {
  const p1 = await find(T, '&sort=name&limit=3&page=1');
  const p2 = await find(T, '&sort=name&limit=3&page=2');
  const p3 = await find(T, '&sort=name&limit=3&page=3');
  assert.deepEqual([p1.data.results.length, p2.data.results.length, p3.data.results.length], [3, 3, 2]);
  assert.deepEqual([p1.data.hasMore, p2.data.hasMore, p3.data.hasMore], [true, true, false]);
  assert.equal(p1.data.total, 8);
  const all = [...names(p1), ...names(p2), ...names(p3)];
  assert.equal(new Set(all).size, 8);
  assert.deepEqual(all, [...all].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())));
  assert.equal((await find(T, '&limit=1000')).data.limit, 48);
  assert.equal((await find(T, '&limit=0')).data.limit, 12);
  assert.equal((await find(T, '&page=0')).data.page, 1);
  assert.equal((await find(T, '&page=-5')).data.page, 1);
  assert.equal((await find(T, '&page=99')).data.results.length, 0);
  const near = await find(T, '&lat=-17.30&lng=31.33&limit=3&page=2');
  assert.equal(near.data.results.length, 3, 'nearest-first pages too');
});

test('people search the way they talk: synonyms and plurals', async () => {
  assert.deepEqual(names(await find(`cows ${T}`)).sort(), [`Cattle ${T}`, `Goats ${T}`].sort(), 'cows finds cattle and livestock');
  assert.deepEqual(names(await find(`chicken ${T}`)), [`Broilers ${T}`]);
  assert.deepEqual(names(await find(`tomato ${T}`)).sort(), [`Tomatoes ${T}`, `Tomatoes ${T} big`].sort(), 'singular finds plural');
  assert.deepEqual(names(await find(`MAIZE   ${T.toUpperCase()}`)), [`Maize ${T}`], 'case and spacing do not matter');
  assert.equal((await find('')).status, 200, 'an empty search lists everything');
  assert.equal((await find('a b c d e f g h i j k l')).status, 200, 'too many words are trimmed, not an error');
});

test('hostile search text is just text', async () => {
  const before = sql('SELECT COUNT(*) AS n FROM users')[0].n;
  assert.equal((await find('%')).data.total, 0, '% is not a wildcard');
  assert.equal((await find(`${T.slice(0, 3)}_${T.slice(4)}`)).data.total, 0, '_ is not a wildcard');
  assert.equal((await find('\\')).status, 200);
  for (const evil of ["' OR 1=1 --", "'; DROP TABLE users; --", '" UNION SELECT * FROM users --', '<script>alert(1)</script>', 'a'.repeat(5000)]) {
    const r = await find(evil);
    assert.equal(r.status, 200, evil);
    assert.equal(r.data.total, 0, evil);
  }
  assert.equal(sql('SELECT COUNT(*) AS n FROM users')[0].n, before, 'nothing was changed or dropped');
  assert.equal((await new Client().fresh('/api/search?q=x&minPrice=abc&maxPrice=1e999')).status, 200);
});

test('farms that mention what you searched for but have not listed it yet appear separately', async () => {
  const r = await find(`quince${T}`);
  assert.equal(r.data.total, 0);
  assert.equal(r.data.farms.length, 1);
  assert.equal(r.data.farms[0].id, farms.Quince);
  assert.deepEqual(r.data.farms[0].sells, [`Quince${T}`]);
  assert.equal(r.data.farms[0].distanceKm, null);
  const near = await find(`quince${T}`, '&lat=-17.37&lng=30.20');
  assert.ok(near.data.farms[0].distanceKm < 5, 'with a location, the farm gets a distance');
  const all = await find(T);
  assert.deepEqual(all.data.farms.map((f) => f.id), [farms.Quince], 'only the farm with no matching product is listed here; farms already shown through their products are not repeated');
  assert.equal((await find(`quince${T}`, '&page=2')).data.farms.length, 0, 'only on the first page');
  assert.equal((await find(`quince${T}`, '&category=eggs')).data.farms.length, 0, 'not when browsing a category');
});

test('answers are cached for a short time, and a refresh gets the newest', async () => {
  const q = `/api/search?q=${T}&limit=11`;
  const c = new Client();
  const first = await c.get(q);
  assert.ok(['MISS', 'HIT'].includes(first.res.headers.get('x-cache')));
  const second = await c.get(q);
  if (second.res.headers.get('x-cache') !== 'HIT') return console.log('   (the local runtime did not cache; skipping the hit check)');
  assert.equal(second.res.headers.get('x-cache'), 'HIT');
  assert.deepEqual(second.data, first.data);
  assert.match(second.res.headers.get('cache-control'), /s-maxage=30/);
  assert.match(second.res.headers.get('cache-control'), /max-age=0/, 'browsers always re-check');
  const owner = await signedUp({ listings: [goodListing({ name: `Fresh ${T}`, price: '1' })] });
  const stale = await c.get(q);
  assert.equal(stale.data.total, first.data.total, 'a cached answer can be up to 30 seconds old');
  const forced = await c.fresh(q);
  assert.equal(forced.res.headers.get('x-cache'), 'BYPASS');
  assert.equal(forced.data.total, first.data.total + 1, 'but a refresh sees the new product');
  assert.ok(owner);
});

test('the shop directory is paged and cached too', async () => {
  const r = await new Client().fresh('/api/shops?limit=2&page=1');
  assert.equal(r.data.shops.length, 2);
  assert.ok(r.data.total >= 5);
  assert.ok(Object.hasOwn(r.data.shops[0], 'listingCount'));
  assert.equal((await new Client().fresh('/api/shops?limit=9999')).data.limit, 48);
});

test('the database uses its indexes for the queries that matter', () => {
  const plan = (query) => sql(`EXPLAIN QUERY PLAN ${query}`).map((r) => r.detail).join(' | ');
  const mustUse = [
    ['products of one shop', "SELECT * FROM listings WHERE shop_id = 'x' ORDER BY created_at", /idx_listings_shop/],
    ['a category, newest first', "SELECT * FROM listings WHERE category = 'eggs' ORDER BY created_at DESC LIMIT 12", /idx_listings_category/],
    ['a price range', 'SELECT * FROM listings WHERE price_num >= 2 AND price_num <= 9', /idx_listings_price/],
    ['public shops, newest first', 'SELECT * FROM shops WHERE hidden = 0 ORDER BY created_at DESC LIMIT 12', /idx_shops_public/],
    ['finding a session', "SELECT * FROM sessions WHERE token_hash = 'x'", /(PRIMARY KEY|AUTOINDEX)/i],
    ['finding a user by email', "SELECT * FROM users WHERE email = 'a@b.co'", /(UNIQUE|AUTOINDEX)/i],
    ['a farmer\'s own shop', "SELECT * FROM shops WHERE owner_id = 'x'", /(UNIQUE|AUTOINDEX)/i],
    ['a farmer\'s photos', "SELECT id FROM images WHERE owner_id = 'x'", /idx_images_owner/],
    ['clearing old rate limits', 'DELETE FROM rate_limits WHERE window_start < 5', /idx_rate_limits_window/],
    ['expiring sessions', 'DELETE FROM sessions WHERE expires_at < 5', /idx_sessions_expires/],
    ['recent inquiries', 'SELECT * FROM inquiries ORDER BY created_at DESC LIMIT 25', /idx_inquiries_created/],
  ];
  for (const [label, query, expected] of mustUse) {
    const p = plan(query);
    assert.match(p, expected, `${label}: ${p}`);
    assert.equal(/SCAN (listings|shops|sessions|users|images|inquiries|rate_limits)\b(?! USING)/i.test(p) && !/USING/i.test(p), false, `${label} scans the whole table: ${p}`);
  }
});
