// Orders: multi-farm checkout, stock, tracking, farmer management, reviews, payouts, analytics, privacy.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Client, RUN, goodListing, goodSignup, signedUp, startFakes, enableTwoFactor, lastEmailTo, sql, email } from './helpers.mjs';

let fakes;
test.before(async () => { fakes = await startFakes(); });
test.after(() => fakes && fakes.close());

const phone = () => '077' + String(Math.floor(1_000_000 + Math.random() * 8_999_999));
const money = (n) => Math.round(n * 100) / 100;

async function farm(district, mode, fee, listings) {
  const f = await signedUp({ shop: { name: `${district} Farm ${RUN}`, district, description: 'A farm.', sells: ['x'] }, listings });
  const put = await f.c.put('/api/shop', { ...f.r.data.shop, deliveryMode: mode, deliveryFee: String(fee) });
  assert.equal(put.status, 200, JSON.stringify(put.data));
  f.shopId = f.r.data.shop.id;
  f.ids = Object.fromEntries(f.r.data.listings.map((l) => [l.name, l.id]));
  return f;
}
const order = (items, extra = {}) => ({
  buyer: { name: 'Buyer One', phone: phone() }, deliveryMethod: 'pickup', paymentMethod: 'cash', acceptTerms: true,
  items: items.map(([listingId, quantity]) => ({ listingId, quantity })), ...extra,
});
const place = (body, client = new Client()) => client.post('/api/orders', body);
const stockOf = (id) => sql(`SELECT stock FROM listings WHERE id='${id}'`)[0].stock;
const admin = async () => { const a = await signedUp(); sql(`UPDATE users SET role='admin' WHERE email='${a.body.email}'`); await enableTwoFactor(a.c); return a.c; };

let A, B, C;   // A: pickup+delivery ($3), B: pickup only, C: delivery only ($5)
test.before(async () => {
  A = await farm('Bindura', 'both', 3, [
    goodListing({ name: 'Tomatoes', price: '2', qty: '10' }), goodListing({ name: 'Eggs', price: '4', qty: '5', unit: 'per tray' }),
    goodListing({ name: 'Goat', price: 'Price on request', qty: '2' }), goodListing({ name: 'Honey', price: '10', qty: 'a few jars' }),
  ]);
  B = await farm('Ruwa', 'pickup', 0, [goodListing({ name: 'Maize', price: '9', qty: '30' })]);
  C = await farm('Mazowe', 'delivery', 5, [goodListing({ name: 'Beans', price: '1.5', qty: '100' })]);
});

test('a checkout with products from two farms becomes one order with one part per farm, priced by the server', async () => {
  const body = order([[A.ids.Tomatoes, 2], [B.ids.Maize, 1]]);
  body.items[0].price = '0.01'; body.total = 0.02; body.buyer.total = 0;    // a cheating browser: all ignored
  const r = await place(body);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const o = r.data.order;
  assert.match(o.code, /^FL-[A-HJKMNP-Z2-9]{6}$/);
  assert.equal(o.total, 13, 'server worked out 2 x $2 + $9');
  assert.equal(o.parts.length, 2);
  const a = o.parts.find((p) => p.shopName.startsWith('Bindura'));
  assert.deepEqual([a.subtotal, a.deliveryFee, a.status, a.paymentStatus], [4, 0, 'new', 'unpaid']);
  assert.deepEqual(a.items[0], { name: 'Tomatoes', unit: 'per kg', price: 2, quantity: 2, lineTotal: 4 });
  const raw = JSON.stringify(r.data);
  for (const hidden of ['platformFee', 'platform_fee', 'buyerPhone', body.buyer.phone, 'payout']) assert.equal(raw.includes(hidden), false, hidden);
  assert.equal(stockOf(A.ids.Tomatoes), 8, 'stock went down');
  assert.equal(stockOf(B.ids.Maize), 29);
});

test('delivery: fees are added per farm, and farms that do not deliver (or only deliver) are respected', async () => {
  const r = await place(order([[A.ids.Eggs, 1], [C.ids.Beans, 4]], { deliveryMethod: 'delivery', address: '12 Borrowdale Rd, Harare' }));
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.order.total, money(4 + 3 + 6 + 5), 'eggs 4 + A delivery 3 + beans 6 + C delivery 5');
  assert.equal(r.data.order.deliveryAddress, '12 Borrowdale Rd, Harare');
  const noDeliver = await place(order([[B.ids.Maize, 1]], { deliveryMethod: 'delivery', address: '12 Borrowdale Rd' }));
  assert.equal(noDeliver.status, 400);
  assert.equal(noDeliver.data.field, 'deliveryMethod');
  assert.match(noDeliver.data.error, /does not deliver/);
  const onlyDeliver = await place(order([[C.ids.Beans, 1]], { deliveryMethod: 'pickup' }));
  assert.equal(onlyDeliver.status, 400);
  assert.match(onlyDeliver.data.error, /only delivers/);
  const mixed = await place(order([[A.ids.Tomatoes, 1], [B.ids.Maize, 1]], { deliveryMethod: 'delivery', address: '12 Borrowdale Rd' }));
  assert.equal(mixed.status, 400, 'one farm in the cart that does not deliver blocks delivery for the whole order');
});

test('order rules: every bad input is refused with a clear reason and the right field', async () => {
  const ok = [A.ids.Tomatoes, 1];
  const cases = [
    ['empty cart', order([]), 'items'], ['not a list', { ...order([ok]), items: 'x' }, 'items'], ['31 products', order(Array.from({ length: 31 }, () => ok)), 'items'],
    ['bad id', order([['nope', 1]]), 'items'], ['unknown product', order([[crypto.randomUUID(), 1]]), 'items'],
    ['zero', order([[A.ids.Tomatoes, 0]]), 'items'], ['negative', order([[A.ids.Tomatoes, -2]]), 'items'], ['fraction', order([[A.ids.Tomatoes, 1.5]]), 'items'], ['huge', order([[A.ids.Tomatoes, 1001]]), 'items'],
    ['no name', order([ok], { buyer: { name: '', phone: phone() } }), 'name'], ['bad phone', order([ok], { buyer: { name: 'B', phone: '12' } }), 'phone'],
    ['bad email', order([ok], { buyer: { name: 'B', phone: phone(), email: 'nope' } }), 'email'],
    ['no delivery choice', order([ok], { deliveryMethod: 'teleport' }), 'deliveryMethod'], ['no address for delivery', order([[A.ids.Tomatoes, 1]], { deliveryMethod: 'delivery' }), 'address'],
    ['no payment choice', order([ok], { paymentMethod: 'bitcoin' }), 'paymentMethod'], ['terms not accepted', order([ok], { acceptTerms: false }), 'acceptTerms'],
    ['too long a note', order([ok], { note: 'x'.repeat(301) }), 'note'],
  ];
  for (const [label, body, field] of cases) {
    const r = await place(body);
    assert.equal(r.status, 400, `${label}: ${JSON.stringify(r.data)}`);
    assert.equal(r.data.field, field, label);
  }
  const quote = await place(order([[A.ids.Goat, 1]]));
  assert.equal(quote.status, 400);
  assert.match(quote.data.error, /no fixed price/);
});

test('products from hidden or unconfirmed shops cannot be ordered', async () => {
  const hiddenFarm = await farm('Bindura', 'pickup', 0, [goodListing({ name: 'Hidden thing', qty: '5' })]);
  const ghost = await signedUp({ shop: { name: 'Unconfirmed', district: 'Bindura', description: 'x', sells: ['x'] }, listings: [goodListing({ name: 'Ghost', qty: '5' })] }, { verify: false });
  assert.equal((await place(order([[ghost.r.data.listings[0].id, 1]]))).status, 400, 'unconfirmed email');
  const a = await admin();
  await a.post(`/api/admin/shops/${hiddenFarm.shopId}/hidden`, { hidden: true });
  assert.equal((await place(order([[hiddenFarm.ids['Hidden thing'], 1]]))).status, 400, 'hidden by an admin');
});

test('stock: you cannot order more than is left, and the last one goes to one buyer only', async () => {
  const f = await farm('Bindura', 'pickup', 0, [goodListing({ name: 'Rare', price: '5', qty: '3' })]);
  const id = f.ids.Rare;
  const over = await place(order([[id, 4]]));
  assert.equal(over.status, 409);
  assert.equal(over.data.error, 'Only 3 of Rare left.');
  assert.equal((await place(order([[id, 3]]))).status, 201);
  assert.equal(stockOf(id), 0);
  const gone = await place(order([[id, 1]]));
  assert.equal(gone.status, 409);
  assert.equal(gone.data.error, 'Rare is sold out.');
  assert.equal((await new Client().get('/api/shops/' + f.shopId)).data.shop.listings[0].soldOut, true);
});

test('five buyers racing for the last two items: exactly two win, and stock never goes below zero', async () => {
  const f = await farm('Bindura', 'pickup', 0, [goodListing({ name: 'Race', price: '5', qty: '2' })]);
  const results = await Promise.all(Array.from({ length: 5 }, () => place(order([[f.ids.Race, 1]]))));
  const codes = results.map((r) => r.status).sort();
  assert.deepEqual(codes, [201, 201, 409, 409, 409], codes.join());
  assert.equal(stockOf(f.ids.Race), 0);
  const sold = sql(`SELECT COALESCE(SUM(i.quantity),0) AS n FROM order_items i WHERE i.listing_id='${f.ids.Race}'`)[0].n;
  assert.equal(sold, 2, 'exactly two were sold');
});

test('a failed order leaves nothing behind (all or nothing)', async () => {
  const f = await farm('Bindura', 'pickup', 0, [goodListing({ name: 'Limited', price: '5', qty: '1' }), goodListing({ name: 'Plenty', price: '1', qty: '50' })]);
  const before = sql('SELECT COUNT(*) AS n FROM orders')[0].n;
  const r = await place(order([[f.ids.Plenty, 5], [f.ids.Limited, 2]]));
  assert.equal(r.status, 409);
  assert.equal(stockOf(f.ids.Plenty), 50, 'the first item was not taken either');
  assert.equal(sql('SELECT COUNT(*) AS n FROM orders')[0].n, before);
});

test('products without a stock count can always be ordered', async () => {
  const r = await place(order([[A.ids.Honey, 500]]));
  assert.equal(r.status, 201);
  assert.equal(r.data.order.total, 5000);
});

test('the platform fee is taken from the farm total, shown only to the farmer, and delivery is not charged a fee', async () => {
  const f = await farm('Bindura', 'both', 2, [goodListing({ name: 'Fee test', price: '10', qty: '20' })]);
  const r = await place(order([[f.ids['Fee test'], 3]], { deliveryMethod: 'delivery', address: '1 Test Road, Harare' }));
  assert.equal(r.status, 201);
  const mine = await f.c.get('/api/my/orders');
  const part = mine.data.orders[0];
  assert.equal(part.subtotal, 30);
  assert.equal(part.platformFee, 1.5, '5% of 30');
  assert.equal(part.youReceive, money(30 - 1.5 + 2), 'products minus fee, plus the delivery fee in full');
});

// ================== tracking ==================
test('buyers track an order with the code and the phone number, in any phone format; wrong details look identical to no order', async () => {
  const p = '0771234567';
  const placed = (await place(order([[A.ids.Tomatoes, 1]], { buyer: { name: 'Track Me', phone: p } }))).data.order;
  const lookup = (code, phoneNo) => new Client().post('/api/orders/lookup', { code, phone: phoneNo });
  for (const fmt of [p, '+263 77 123 4567', '263771234567', '077-123-4567']) {
    const r = await lookup(placed.code, fmt);
    assert.equal(r.status, 200, fmt + ' ' + JSON.stringify(r.data));
    assert.equal(r.data.order.code, placed.code);
    assert.equal(r.data.order.parts[0].status, 'new');
  }
  const lower = await lookup(placed.code.toLowerCase(), p);
  assert.equal(lower.status, 200, 'the code is not case sensitive');
  const wrongPhone = await lookup(placed.code, '0779999999');
  const wrongCode = await lookup('FL-ZZZZZZ', p);
  const junk = await lookup('x', 'y');
  for (const r of [wrongPhone, wrongCode, junk]) assert.equal(r.status, 404);
  assert.equal(wrongPhone.data.error, wrongCode.data.error);
  assert.equal(wrongCode.data.error, junk.data.error, 'no way to tell which codes exist');
});

test('order tracking is rate limited per code and per connection', async () => {
  const placed = (await place(order([[A.ids.Tomatoes, 1]]))).data.order;
  const c = new Client();
  let limited;
  for (let i = 0; i < 14; i++) { const r = await c.post('/api/orders/lookup', { code: placed.code, phone: '0770000000' }); if (r.status === 429) { limited = r; break; } }
  assert.ok(limited, 'guessing phone numbers is stopped');
  assert.ok(limited.res.headers.get('retry-after'));
});

test('placing orders is rate limited per phone number', async () => {
  const same = phone();
  const results = [];
  for (let i = 0; i < 7; i++) results.push((await place(order([[A.ids.Honey, 1]], { buyer: { name: 'Spam', phone: same } }))).status);
  assert.ok(results.includes(429), results.join());
  assert.equal(results.filter((s) => s === 201).length, 5);
});

// ================== the farmer's side ==================
test('a farmer sees only their own orders, with buyer contact details; nobody else does', async () => {
  const buyerPhone = phone();
  const placed = (await place(order([[A.ids.Tomatoes, 1], [B.ids.Maize, 2]], { buyer: { name: 'Contact Person', phone: buyerPhone, email: email('buyer') }, note: 'Please call first' }))).data.order;
  const mineA = (await A.c.get('/api/my/orders')).data.orders.find((o) => o.code === placed.code);
  assert.ok(mineA);
  assert.deepEqual([mineA.buyerName, mineA.buyerPhone, mineA.note, mineA.paymentMethod], ['Contact Person', buyerPhone, 'Please call first', 'cash']);
  assert.equal(mineA.items.length, 1, 'only farm A\'s own items');
  assert.equal((await A.c.get('/api/my/orders')).data.orders.some((o) => o.items.some((i) => i.name === 'Maize')), false);
  const mineB = (await B.c.get('/api/my/orders')).data.orders.find((o) => o.code === placed.code);
  assert.equal(mineB.items[0].name, 'Maize');
  assert.equal((await new Client().get('/api/my/orders')).status, 401);
  const stranger = (await signedUp({ listings: [] })).c;
  assert.equal((await stranger.get('/api/my/orders')).data.orders.length, 0);
  const raw = JSON.stringify([(await new Client().fresh('/api/shops?limit=48')).data, (await new Client().fresh('/api/search?q=Tomatoes')).data, (await new Client().get('/api/shops/' + A.shopId)).data]);
  assert.equal(raw.includes(buyerPhone) || raw.includes('Contact Person'), false, 'buyer details never appear on public pages');
});

test('status changes follow the rules, are atomic, and only the owning farm can make them', async () => {
  const f = await farm('Bindura', 'pickup', 0, [goodListing({ name: 'Flow', price: '3', qty: '10' })]);
  const other = await farm('Ruwa', 'pickup', 0, [goodListing({ name: 'Other', qty: '10' })]);
  await place(order([[f.ids.Flow, 2]]));
  const part = (await f.c.get('/api/my/orders')).data.orders[0];
  const set = (client, status) => client.post(`/api/my/orders/${part.id}/status`, { status });
  assert.equal((await set(other.c, 'confirmed')).status, 404, 'another farm cannot touch it');
  assert.equal((await set(new Client(), 'confirmed')).status, 401);
  assert.equal((await set(f.c, 'ready')).status, 409, 'cannot skip a step');
  assert.equal((await set(f.c, 'completed')).status, 409);
  assert.equal((await set(f.c, 'nonsense')).status, 409);
  assert.equal((await set(f.c, 'confirmed')).status, 200);
  assert.equal((await set(f.c, 'confirmed')).status, 409, 'not twice');
  assert.equal((await set(f.c, 'ready')).status, 200);
  assert.equal((await set(f.c, 'completed')).status, 200);
  for (const s of ['cancelled', 'ready', 'new']) assert.equal((await set(f.c, s)).status, 409, 'finished orders are final: ' + s);
  assert.equal((await f.c.get('/api/my/orders?view=completed')).data.orders.length, 1);
  assert.equal((await f.c.get('/api/my/orders?view=open')).data.orders.length, 0);
});

test('cancelling puts the stock back exactly once, even if two devices cancel at the same time', async () => {
  const f = await farm('Bindura', 'pickup', 0, [goodListing({ name: 'Restock', price: '3', qty: '10' })]);
  await place(order([[f.ids.Restock, 4]]));
  assert.equal(stockOf(f.ids.Restock), 6);
  const part = (await f.c.get('/api/my/orders')).data.orders[0];
  const second = new Client(); second.cookie = f.c.cookie;   // the same farmer on a second device
  const results = await Promise.all([f.c.post(`/api/my/orders/${part.id}/status`, { status: 'cancelled' }), second.post(`/api/my/orders/${part.id}/status`, { status: 'cancelled' })]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal(stockOf(f.ids.Restock), 10, 'back to 10, not 14');
});

test('payment is marked by the farmer, and not for cancelled orders', async () => {
  const f = await farm('Bindura', 'pickup', 0, [goodListing({ name: 'Pay', price: '3', qty: '10' })]);
  await place(order([[f.ids.Pay, 1]], { paymentMethod: 'ecocash' }));
  await place(order([[f.ids.Pay, 1]]));
  const [p2, p1] = (await f.c.get('/api/my/orders')).data.orders;
  assert.equal(p1.paymentMethod, 'ecocash');
  assert.equal((await f.c.post(`/api/my/orders/${p1.id}/paid`, { paid: 'yes' })).status, 400);
  assert.equal((await f.c.post(`/api/my/orders/${p1.id}/paid`, { paid: true })).data.paymentStatus, 'paid');
  assert.equal((await new Client().post(`/api/my/orders/${p1.id}/paid`, { paid: true })).status, 401);
  assert.equal((await f.c.post(`/api/my/orders/${p2.id}/status`, { status: 'cancelled' })).status, 200);
  assert.equal((await f.c.post(`/api/my/orders/${p2.id}/paid`, { paid: true })).status, 409);
});

// ================== emails ==================
test('farmers and buyers are emailed about orders, and nothing in the emails is unescaped', async () => {
  const f = await farm('Bindura', 'pickup', 0, [goodListing({ name: 'Mailed', price: '3', qty: '10' })]);
  const buyerEmail = email('mailbuyer');
  const placed = (await place(order([[f.ids.Mailed, 2]], { buyer: { name: '<b>Bold</b> Buyer', phone: phone(), email: buyerEmail } }))).data.order;
  const farmerMail = await lastEmailTo(f.body.email);
  const forFarmer = [...[farmerMail]].find((m) => m.subject.includes(placed.code));
  assert.ok(forFarmer, 'the farmer was emailed');
  assert.ok(forFarmer.text.includes('2 x Mailed'));
  assert.equal(forFarmer.html.includes('<b>Bold</b>'), false, 'the buyer name is escaped');
  const buyerMail = await lastEmailTo(buyerEmail);
  assert.ok(buyerMail.subject.includes(placed.code));
  const part = (await f.c.get('/api/my/orders')).data.orders[0];
  await f.c.post(`/api/my/orders/${part.id}/status`, { status: 'confirmed' });
  await new Promise((r) => setTimeout(r, 300));
  assert.match((await lastEmailTo(buyerEmail)).text, /has confirmed your order/);
});

// ================== reviews ==================
test('reviews: only for completed orders, only with the right code and phone, once per order, shown with a first name only', async () => {
  const f = await farm('Bindura', 'pickup', 0, [goodListing({ name: 'Reviewed', price: '3', qty: '10' })]);
  const p = phone();
  const placed = (await place(order([[f.ids.Reviewed, 1]], { buyer: { name: 'Chipo Moyo', phone: p } }))).data.order;
  const partId = placed.parts[0].id;
  const review = (extra) => new Client().post('/api/reviews', { code: placed.code, phone: p, partId, rating: 5, comment: 'Fresh and on time <b>great</b>', ...extra });
  assert.equal((await review()).status, 409, 'not complete yet');
  const mine = (await f.c.get('/api/my/orders')).data.orders[0];
  for (const s of ['confirmed', 'ready', 'completed']) assert.equal((await f.c.post(`/api/my/orders/${mine.id}/status`, { status: s })).status, 200);
  assert.equal((await new Client().post('/api/reviews', { code: placed.code, phone: '0770000001', partId, rating: 5 })).status, 404, 'wrong phone');
  assert.equal((await new Client().post('/api/reviews', { code: 'FL-AAAAAA', phone: p, partId, rating: 5 })).status, 404);
  assert.equal((await review({ partId: crypto.randomUUID() })).status, 404);
  sql('DELETE FROM rate_limits');   // this test checks one order code many times; the real limit (10 tries per 15 minutes) is tested separately
  for (const rating of [0, 6, 2.5, 'five', null]) assert.equal((await review({ rating })).status, 400, String(rating));
  assert.equal((await review({ comment: 'x'.repeat(501) })).status, 400);
  sql('DELETE FROM rate_limits');
  assert.equal((await review()).status, 201);
  assert.equal((await review()).status, 409, 'once per order');

  const shop = (await new Client().get('/api/shops/' + f.shopId)).data.shop;
  assert.deepEqual(shop.rating, { average: 5, count: 1 });
  assert.equal(shop.reviews[0].name, 'Chipo', 'first name only');
  assert.equal(shop.reviews[0].comment, 'Fresh and on time <b>great</b>', 'stored as text; the page escapes it');
  const card = (await new Client().fresh('/api/shops?limit=48')).data.shops.find((s) => s.id === f.shopId);
  assert.deepEqual(card.rating, { average: 5, count: 1 });
  assert.equal(JSON.stringify(shop).includes(p) || JSON.stringify(shop).includes('Moyo'), false);
  const looked = (await new Client().post('/api/orders/lookup', { code: placed.code, phone: p })).data.order;
  assert.deepEqual([looked.parts[0].canReview, looked.parts[0].reviewed], [false, true]);

  const a = await admin();
  const list = (await a.get('/api/admin/reviews')).data.reviews.find((r) => r.shopName === f.r.data.shop.name);
  assert.ok(list);
  assert.equal((await a.post(`/api/admin/reviews/${list.id}/hidden`, { hidden: true })).status, 200);
  assert.deepEqual((await new Client().get('/api/shops/' + f.shopId)).data.shop.rating, { average: 0, count: 0 }, 'hidden reviews are not counted');
  assert.equal((await (await signedUp()).c.post(`/api/admin/reviews/${list.id}/hidden`, { hidden: false })).status, 403);
});

test('a review needs a real completed order: there is no other way to write one', async () => {
  const f = await farm('Bindura', 'pickup', 0, [goodListing({ name: 'NoFake', price: '3', qty: '10' })]);
  const attempts = [['/api/reviews', { shopId: f.shopId, rating: 5, comment: 'fake' }], ['/api/shops/' + f.shopId + '/reviews', { rating: 5 }], ['/api/shop', { rating: 5, reviews: [{ rating: 5 }] }]];
  for (const [path, body] of attempts) {
    const r = await new Client().post(path, body);
    assert.ok([400, 404, 405].includes(r.status), path + ' ' + r.status);
  }
  assert.deepEqual((await new Client().get('/api/shops/' + f.shopId)).data.shop.rating, { average: 0, count: 0 });
  const own = await f.c.put('/api/shop', { ...f.r.data.shop, rating: { average: 5, count: 999 } });
  assert.deepEqual((await new Client().get('/api/shops/' + f.shopId)).data.shop.rating, { average: 0, count: 0 }, 'a farmer cannot write their own rating');
  assert.ok(own);
});

// ================== admin: analytics and payouts ==================
test('analytics add up, and only admins can see them', async () => {
  const a = await admin();
  const before = (await a.get('/api/admin/analytics?days=30')).data;
  const f = await farm('Bindura', 'pickup', 0, [goodListing({ name: 'Counted', price: '10', qty: '50' })]);
  await place(order([[f.ids.Counted, 3]]));            // 30
  const cancelled = await place(order([[f.ids.Counted, 1]]));   // 10, then cancelled: not counted
  const parts = (await f.c.get('/api/my/orders')).data.orders;
  const cancelPart = parts.find((p) => p.code === cancelled.data.order.code);
  await f.c.post(`/api/my/orders/${cancelPart.id}/status`, { status: 'cancelled' });
  const after = (await a.get('/api/admin/analytics?days=30')).data;
  assert.equal(money(after.grossSales - before.grossSales), 30, 'only the order that was not cancelled');
  assert.equal(money(after.platformFees - before.platformFees), 1.5);
  assert.equal(after.orders - before.orders, 1);
  assert.equal(after.feePercent, 5);
  assert.ok((after.byStatus.cancelled || 0) > (before.byStatus.cancelled || 0));
  assert.ok(after.daily.length >= 1 && after.daily.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.day)));
  assert.equal((await a.get('/api/admin/analytics?days=999')).data.days, 30, 'odd ranges fall back');
  assert.equal((await (await signedUp()).c.get('/api/admin/analytics')).status, 403);
  assert.equal((await new Client().get('/api/admin/analytics')).status, 401);
});

test('payouts: only finished, paid-for orders are owed; marking one needs the exact amount; the farmer cannot change it afterwards', async () => {
  const f = await farm('Bindura', 'both', 2, [goodListing({ name: 'Owed', price: '10', qty: '50' })]);
  await f.c.put('/api/payout', { ecocash: '0775551234' });
  const a = await admin();
  const owedFor = async () => (await a.get('/api/admin/payouts')).data.payouts.find((p) => p.shopId === f.shopId);

  await place(order([[f.ids.Owed, 4]], { deliveryMethod: 'delivery', address: '1 Test Road, Harare' }));   // 40 + 2 delivery, fee 2
  const part = (await f.c.get('/api/my/orders')).data.orders[0];
  const status = (s) => f.c.post(`/api/my/orders/${part.id}/status`, { status: s });
  assert.equal(await owedFor(), undefined, 'a new order is not owed yet');
  for (const s of ['confirmed', 'ready', 'completed']) await status(s);
  assert.equal(await owedFor(), undefined, 'finished but not paid for: still not owed');
  await f.c.post(`/api/my/orders/${part.id}/paid`, { paid: true });
  const owed = await owedFor();
  assert.ok(owed);
  assert.equal(owed.owed, money(40 - 2 + 2), 'products minus the 5% fee, plus delivery');
  assert.equal(owed.ecocash, '0775551234', 'the admin sees where to send it');
  assert.equal(owed.orders, 1);

  const url = `/api/admin/payouts/${f.shopId}/paid`;
  assert.equal((await (await signedUp()).c.post(url, { expected: owed.owed })).status, 403);
  assert.equal((await a.post(url, {})).status, 400);
  const wrong = await a.post(url, { expected: owed.owed + 10 });
  assert.equal(wrong.status, 409, 'the amount must match what is owed');
  assert.equal(wrong.data.owed, owed.owed);
  assert.equal((await a.post(url, { expected: owed.owed })).status, 200);
  assert.equal(await owedFor(), undefined, 'no longer owed');
  assert.equal((await a.post(url, { expected: owed.owed })).status, 409, 'cannot be paid out twice');
  assert.equal((await f.c.post(`/api/my/orders/${part.id}/paid`, { paid: false })).status, 409, 'the farmer cannot undo a paid order');
  assert.ok((await a.get('/api/admin/log')).data.entries.some((e) => e.action === 'payout_marked' && e.target.startsWith(f.shopId)));
});

// ================== account deletion ==================
test('a farm cannot delete its account while it has open orders or unpaid earnings, and finished orders stay for the buyer', async () => {
  const f = await farm('Bindura', 'pickup', 0, [goodListing({ name: 'Keep', price: '3', qty: '10' })]);
  const p = phone();
  const placed = (await place(order([[f.ids.Keep, 1]], { buyer: { name: 'Stays', phone: p } }))).data.order;
  const del = () => f.c.del('/api/me', { confirm: 'DELETE', password: f.body.password });
  const blocked = await del();
  assert.equal(blocked.status, 409);
  assert.match(blocked.data.error, /open orders/);
  const part = (await f.c.get('/api/my/orders')).data.orders[0];
  await f.c.post(`/api/my/orders/${part.id}/status`, { status: 'cancelled' });
  assert.equal((await del()).status, 200, 'cancelled orders owe nothing');
  const looked = await new Client().post('/api/orders/lookup', { code: placed.code, phone: p });
  assert.equal(looked.status, 200, 'the buyer can still see their order');
  assert.equal(looked.data.order.parts[0].status, 'cancelled');
  assert.equal(looked.data.order.parts[0].shopName, f.r.data.shop.name, 'the farm name was copied into the order');
  assert.equal(looked.data.order.parts[0].canReview, false);
});
