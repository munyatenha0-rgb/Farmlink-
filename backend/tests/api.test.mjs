// Core API tests. Start the dev server first (`npm run dev`, with .dev.vars copied from backend/scripts/dev.vars.example),
// then run `npm test`.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  Client, BASE, RUN, email, goodListing, goodSignup, signedUp, startFakes, idToken, CLIENT_ID, b64u,
  lastEmailTo, linkToken, sql,
} from './helpers.mjs';
import { JPEG, JPEG2, PNG, WEBP, FAKE_JPEG, SVG, HUGE_JPEG } from './fixtures.mjs';

let fakes;
test.before(async () => { fakes = await startFakes(); });
test.after(() => fakes && fakes.close());

// ================== basics ==================
test('health, config, routing, error shape and headers', async () => {
  const c = new Client();
  assert.equal((await c.get('/api/health')).data.ok, true);
  const cfg = (await c.get('/api/config')).data;
  assert.equal(cfg.googleClientId, CLIENT_ID, 'start the dev server with .dev.vars copied from backend/scripts/dev.vars.example');
  assert.equal(cfg.emailVerification, true);
  assert.equal(cfg.twoFactor, true);

  const missing = await c.get('/api/nope');
  assert.equal(missing.status, 404);
  assert.deepEqual(Object.keys(missing.data).sort(), ['error', 'path', 'requestId', 'statusCode']);
  assert.equal(missing.data.statusCode, 404);
  assert.equal(missing.data.path, '/api/nope');
  assert.match(missing.data.requestId, /^[0-9a-f]{8}$/);
  assert.equal((await c.post('/api/me', {})).status, 405);

  const page = await fetch(BASE + '/for-buyers.html');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Find fresh produce/);
  const gone = await fetch(BASE + '/this-page-does-not-exist');
  assert.equal(gone.status, 404);
  assert.match(await gone.text(), /Page not found/);

  const h = (await c.get('/api/health')).res.headers;
  assert.equal(h.get('x-content-type-options'), 'nosniff');
  assert.equal(h.get('cache-control'), 'no-store');
});

test('cross-site and non-JSON requests are refused', async () => {
  const c = new Client();
  assert.equal((await c.post('/api/login', { email: 'a@b.co', password: 'x' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await c.post('/api/login', { email: 'a@b.co', password: 'x' }, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await c.post('/api/login', 'email=a&password=b', { 'content-type': 'application/x-www-form-urlencoded' })).status, 415);
  assert.equal((await c.post('/api/login', '{not json')).status, 400);
  assert.equal((await c.post('/api/login', '[1,2]')).status, 400);
  assert.equal((await c.post('/api/login', { email: 'a@b.co', password: 'x' }, { origin: BASE })).status, 401, 'same-origin requests pass');
});

// ================== signup ==================
test('signup creates account, shop and products in one go, logs in, and asks for email verification', async () => {
  const body = goodSignup({ listings: [goodListing(), goodListing({ name: 'Goats', category: 'cattle', price: 'Price on request', unit: 'per head', qty: '' })] });
  const c = new Client();
  const r = await c.post('/api/signup', body);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.user.email, body.email);
  assert.equal(r.data.user.hasPassword, true);
  assert.equal(r.data.user.emailVerified, false);
  assert.equal(r.data.verificationSent, true);
  assert.equal(r.data.shop.name, 'Moyo Farm');
  assert.deepEqual(r.data.shop.sells, ['Tomatoes', 'Goats']);
  assert.equal(r.data.listings[1].price, 'Price on request');
  assert.match(r.setCookie, /fl_session=/);
  assert.match(r.setCookie, /HttpOnly/);
  assert.match(r.setCookie, /SameSite=Lax/);
  const raw = JSON.stringify(r.data);
  assert.equal(raw.includes('pbkdf2'), false, 'password hash never leaves the server');
  assert.equal(raw.includes(r.setCookie.split(';')[0].split('=')[1]), false, 'the session token is never in a response body');
  const me = await c.get('/api/me');
  assert.equal(me.data.user.email, body.email);
  assert.equal(me.data.listings.length, 2);
  assert.equal(me.res.headers.get('cache-control'), 'no-store');
  assert.ok(await lastEmailTo(body.email), 'the verification email was sent');
});

test('agreeing to the terms is required and recorded with a date and version', async () => {
  const body = goodSignup();
  const r = await new Client().post('/api/signup', body);
  assert.equal(r.status, 201);
  const row = sql(`SELECT terms_accepted_at, terms_version FROM users WHERE email='${body.email}'`)[0];
  assert.ok(row.terms_accepted_at > 1_700_000_000);
  assert.match(row.terms_version, /^\d{4}-\d{2}-\d{2}$/);
});

test('nobody can make themselves an admin or verified through the sign-up form', async () => {
  const c = new Client();
  const body = goodSignup({ role: 'admin', email_verified: 1, emailVerified: true, totp_enabled: 1 });
  body.shop.role = 'admin';
  const r = await c.post('/api/signup', body);
  assert.equal(r.status, 201);
  assert.equal(r.data.user.emailVerified, false, 'still unverified');
  const row = sql(`SELECT role, email_verified, totp_enabled FROM users WHERE email='${body.email}'`)[0];
  assert.deepEqual(row, { role: 'user', email_verified: 0, totp_enabled: 0 });
  const edit = await c.put('/api/shop', { ...r.data.shop, role: 'admin', hidden: 0 });
  assert.equal(edit.status, 200);
  assert.equal(sql(`SELECT role FROM users WHERE email='${body.email}'`)[0].role, 'user');
});

test('signup rules: duplicates, passwords, phone, prices, products', async () => {
  const { body } = await signedUp();
  const dup = await new Client().post('/api/signup', { ...goodSignup(), email: body.email.toUpperCase() });
  assert.equal(dup.status, 409);
  assert.equal(dup.data.field, 'email');
  const cases = [
    ['short password', { password: 'short' }, 'password'], ['bad email', { email: 'nope' }, 'email'], ['bad phone', { phone: '12' }, 'phone'],
    ['no name', { name: '   ' }, null], ['no shop name', { shop: { ...goodSignup().shop, name: '' } }, null],
    ['no products', { shop: { ...goodSignup().shop, sells: [] } }, 'sells'],
    ['zero price', { listings: [goodListing({ price: '0' })] }, 'price'], ['text price', { listings: [goodListing({ price: 'free' })] }, 'price'],
    ['negative price', { listings: [goodListing({ price: '-3' })] }, 'price'],
    ['too many products', { listings: Array.from({ length: 16 }, () => goodListing()) }, null],
    ['terms not accepted', { acceptTerms: false }, 'acceptTerms'], ['terms missing', { acceptTerms: undefined }, 'acceptTerms'], ['terms as text', { acceptTerms: 'yes' }, 'acceptTerms'],
  ];
  for (const [label, patch, field] of cases) {
    const r = await new Client().post('/api/signup', goodSignup(patch));
    assert.equal(r.status, 400, `${label}: ${JSON.stringify(r.data)}`);
    if (field) assert.equal(r.data.field, field, label);
  }
});

test('a bad second product means no account at all (all-or-nothing)', async () => {
  const body = goodSignup({ listings: [goodListing(), goodListing({ price: 'abc' })] });
  assert.equal((await new Client().post('/api/signup', body)).status, 400);
  assert.equal((await new Client().post('/api/login', { email: body.email, password: body.password })).status, 401);
});

test('two sign-ups with the same email at once: exactly one wins, nobody gets a 500', async () => {
  const body = goodSignup();
  const codes = (await Promise.all([new Client().post('/api/signup', body), new Client().post('/api/signup', body), new Client().post('/api/signup', body)])).map((r) => r.status).sort();
  assert.equal(codes.filter((s) => s === 201).length, 1, codes.join());
  assert.ok(codes.every((s) => s === 201 || s === 409), codes.join());
});

test('typed text is stored as text, not run as code', async () => {
  const xss = '<img src=x onerror=alert(1)>';
  const { c } = await signedUp({ shop: { ...goodSignup().shop, name: xss, sells: [xss, 'Eggs'] } });
  assert.equal((await c.get('/api/me')).data.shop.name, xss, 'stored exactly as typed (the pages escape it when showing it)');
});

test('email availability check works and is not case sensitive', async () => {
  const { body } = await signedUp();
  const c = new Client();
  assert.equal((await c.get('/api/email-available?email=' + encodeURIComponent(body.email.toUpperCase()))).data.available, false);
  assert.equal((await c.get('/api/email-available?email=' + encodeURIComponent(email('free')))).data.available, true);
  assert.equal((await c.get('/api/email-available?email=junk')).status, 400);
});

// ================== login / logout / rate limits ==================
test('login, wrong password, logout', async () => {
  const { body } = await signedUp();
  const c = new Client();
  const wrong = await c.post('/api/login', { email: body.email, password: 'wrong-password' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.data.error, 'Incorrect email or password.');
  const nobody = await c.post('/api/login', { email: email('ghost'), password: 'wrong-password' });
  assert.equal(nobody.data.error, wrong.data.error, 'same message whether or not the account exists');
  const ok = await c.post('/api/login', { email: body.email.toUpperCase(), password: body.password });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.shop.name, 'Moyo Farm');
  assert.equal(ok.data.user.emailVerified, true);
  assert.equal((await c.post('/api/logout', {})).status, 200);
  assert.equal((await c.get('/api/me')).data.user, null);
});

test('a copied session cookie stops working after logout', async () => {
  const { c } = await signedUp();
  const thief = new Client(); thief.cookie = c.cookie;
  assert.ok((await thief.get('/api/me')).data.user);
  await c.post('/api/logout', {});
  assert.equal((await thief.get('/api/me')).data.user, null);
});

test('repeated wrong passwords get rate limited, with a Retry-After', async () => {
  const { body } = await signedUp();
  const c = new Client();
  let last;
  for (let i = 0; i < 13; i++) { const r = await c.post('/api/login', { email: body.email, password: 'nope-' + i }); if (r.status === 429) last = r; }
  assert.ok(last, 'expected some 429s');
  assert.ok(Number(last.res.headers.get('retry-after')) > 0, 'Retry-After header');
  assert.ok(last.data.retryAfter > 0);
  assert.equal(last.data.statusCode, 429);
  assert.equal((await c.post('/api/login', { email: body.email, password: body.password })).status, 429, 'even the right password waits while locked');
});

test('protected routes need a login', async () => {
  const c = new Client();
  for (const [m, p, b] of [['PUT', '/api/shop', {}], ['POST', '/api/listings', {}], ['DELETE', '/api/me', { confirm: 'DELETE' }], ['POST', '/api/password', {}],
    ['POST', '/api/2fa/setup', {}], ['POST', '/api/2fa/enable', {}], ['POST', '/api/2fa/disable', {}], ['POST', '/api/email/resend', {}],
    ['DELETE', '/api/listings/' + crypto.randomUUID(), undefined]]) {
    assert.equal((await c.call(m, p, b)).status, 401, `${m} ${p}`);
  }
});

// ================== photos ==================
test('photos: stored, served with safe headers, and checked properly', async () => {
  const { r } = await signedUp({ shop: { ...goodSignup().shop, image: JPEG }, listings: [goodListing({ image: PNG }), goodListing({ name: 'Eggs', image: WEBP })] });
  const urls = [r.data.shop.image, ...r.data.listings.map((l) => l.image)];
  for (const u of urls) assert.match(u, /^\/api\/images\/[0-9a-f-]{36}$/);
  const img = await fetch(BASE + urls[0]);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/jpeg');
  assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
  assert.match(img.headers.get('content-security-policy'), /sandbox/);
  assert.equal((await fetch(BASE + urls[1])).headers.get('content-type'), 'image/png');
  assert.equal((await fetch(BASE + '/api/images/' + crypto.randomUUID())).status, 404);
  assert.equal((await fetch(BASE + '/api/images/not-a-uuid')).status, 404);
  const bads = [['script pretending to be a jpeg', FAKE_JPEG, 400], ['svg (can hold scripts)', SVG, 400], ['an outside website', 'https://evil.example/x.jpg', 400],
    ['somebody elses photo path', '/api/images/' + crypto.randomUUID(), 400], ['a huge photo', HUGE_JPEG, 413]];
  for (const [label, image, status] of bads) {
    const res = await new Client().post('/api/signup', goodSignup({ shop: { ...goodSignup().shop, image } }));
    assert.equal(res.status, status, label + ': ' + JSON.stringify(res.data));
  }
});

test('many small photos are fine, an oversized request is refused', async () => {
  const ok = await new Client().post('/api/signup', goodSignup({ listings: Array.from({ length: 15 }, (_, i) => goodListing({ name: 'P' + i, image: JPEG })) }));
  assert.equal(ok.status, 201);
  assert.equal((await new Client().post('/api/signup', '{"x":"' + 'a'.repeat(4_100_000) + '"}')).status, 413);
});

// ================== shop & listings ==================
test('shop editing: change details, replace and remove the photo', async () => {
  const { c, r } = await signedUp({ shop: { ...goodSignup().shop, image: JPEG } });
  const first = r.data.shop.image;
  const keep = await c.put('/api/shop', { ...r.data.shop, name: 'Renamed', sells: ['Maize'] });
  assert.equal(keep.data.shop.name, 'Renamed');
  assert.equal(keep.data.shop.image, first, 'photo is kept when the field is not sent');
  const replace = await c.put('/api/shop', { name: 'Renamed', district: 'Ruwa', description: 'x', sells: 'Maize, Beans', image: JPEG2 });
  assert.notEqual(replace.data.shop.image, first);
  assert.deepEqual(replace.data.shop.sells, ['Maize', 'Beans']);
  assert.equal((await fetch(BASE + first)).status, 404, 'the old photo is deleted');
  assert.equal((await fetch(BASE + replace.data.shop.image)).status, 200);
  const same = await c.put('/api/shop', { name: 'Renamed', district: 'Ruwa', description: 'x', sells: ['Maize'], image: replace.data.shop.image });
  assert.equal(same.data.shop.image, replace.data.shop.image);
  const gone = await c.put('/api/shop', { name: 'Renamed', district: 'Ruwa', description: 'x', sells: ['Maize'], image: null });
  assert.equal(gone.data.shop.image, '');
  assert.equal((await fetch(BASE + replace.data.shop.image)).status, 404);
  assert.equal((await c.put('/api/shop', { name: '', district: 'x', description: 'x', sells: ['a'] })).status, 400);
});

test('listings: add, edit, delete, with photos, and nobody can touch anyone elses', async () => {
  const a = await signedUp();
  const b = await signedUp();
  const add = await a.c.post('/api/listings', goodListing({ name: 'Maize meal', category: 'grain', price: '9.5', image: JPEG }));
  assert.equal(add.status, 201);
  const id = add.data.listing.id;
  assert.equal(add.data.listing.price, '9.5');
  assert.equal(sql(`SELECT price_num FROM listings WHERE id='${id}'`)[0].price_num, 9.5, 'the numeric price is stored for sorting');
  assert.equal((await b.c.put('/api/listings/' + id, goodListing())).status, 404);
  assert.equal((await b.c.del('/api/listings/' + id)).status, 404);
  assert.equal((await new Client().del('/api/listings/' + id)).status, 401);
  const edit = await a.c.put('/api/listings/' + id, goodListing({ name: 'Maize meal', price: 'Price on request', unit: 'per bag' }));
  assert.equal(edit.data.listing.price, 'Price on request');
  assert.equal(sql(`SELECT price_num FROM listings WHERE id='${id}'`)[0].price_num, null);
  assert.equal(edit.data.listing.image, add.data.listing.image);
  assert.equal((await a.c.del('/api/listings/' + id)).status, 200);
  assert.equal((await fetch(BASE + add.data.listing.image)).status, 404, 'its photo is deleted too');
  assert.equal((await a.c.post('/api/listings', goodListing({ price: '0' }))).status, 400);
  assert.equal((await a.c.post('/api/listings', goodListing({ image: FAKE_JPEG }))).status, 400);
});

test('adding products is rate limited, and a shop is capped at 100 products', async () => {
  const { c, r } = await signedUp({ listings: [] });
  let limited;
  for (let i = 0; i < 62; i++) { const x = await c.post('/api/listings', goodListing({ name: 'Item ' + i })); if (x.status === 429) { limited = x; break; } }
  assert.ok(limited, 'rate limited after 60 quick additions');
  assert.ok(limited.res.headers.get('retry-after'));
  sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 100)
       INSERT INTO listings (id, shop_id, name, category, price, price_num, unit, qty, description, created_at)
       SELECT lower(hex(randomblob(4))) || '-0000-4000-8000-' || printf('%012d', i), '${r.data.shop.id}', 'Bulk ' || i, 'produce', '1', 1, 'each', '', '', 1700000000
       FROM n WHERE i <= 100 - (SELECT COUNT(*) FROM listings WHERE shop_id = '${r.data.shop.id}')`);
  sql(`DELETE FROM rate_limits`);
  const over = await c.post('/api/listings', goodListing({ name: 'One too many' }));
  assert.equal(over.status, 400, JSON.stringify(over.data));
  assert.match(over.data.error, /100 products/);
});

// ================== public pages ==================
test('the public directory shows verified shops, one page at a time, and never leaks private details', async () => {
  const { r, body } = await signedUp({ shop: { ...goodSignup().shop, name: 'Public Farm ' + RUN } });
  const c = new Client();
  const page = await c.fresh('/api/shops?limit=48');
  assert.equal(page.status, 200);
  assert.ok(page.data.total >= 1);
  const mine = page.data.shops.find((s) => s.id === r.data.shop.id);
  assert.ok(mine);
  assert.equal(mine.listingCount, 1);
  assert.deepEqual(mine.categories, ['vegetables']);
  assert.equal('listings' in mine, false, 'the directory sends no product lists');
  const raw = JSON.stringify(page.data);
  for (const secret of [body.email, '077 123 4567', 'pbkdf2', 'owner', 'password']) assert.equal(raw.includes(secret), false, secret);
  const one = await c.get('/api/shops/' + r.data.shop.id);
  assert.equal(one.data.shop.name, 'Public Farm ' + RUN);
  assert.equal(one.data.shop.listings.length, 1);
  assert.equal((await c.get('/api/shops/' + crypto.randomUUID())).status, 404);
  const first = await c.fresh('/api/shops?limit=1&page=1'); const second = await c.fresh('/api/shops?limit=1&page=2');
  assert.equal(first.data.shops.length, 1); assert.notEqual(first.data.shops[0].id, second.data.shops[0].id);
  assert.equal(first.data.hasMore, true);
});

// ================== inquiries ==================
test('inquiries are saved, validated and rate limited', async () => {
  const c = new Client();
  assert.equal((await c.post('/api/inquiries', { name: 'Buyer', phone: '0771234567', message: 'Do you deliver to Avondale?' })).status, 201);
  assert.equal((await c.post('/api/inquiries', { name: '', phone: '0771234567', message: 'x' })).status, 400);
  assert.equal((await c.post('/api/inquiries', { name: 'B', phone: '1', message: 'x' })).status, 400);
  assert.equal((await c.post('/api/inquiries', { name: 'B', phone: '0771234567', message: 'x'.repeat(1001) })).status, 400);
  let limited = 0;
  for (let i = 0; i < 6; i++) if ((await c.post('/api/inquiries', { name: 'B', phone: '0771234567', message: 'hi' })).status === 429) limited++;
  assert.ok(limited >= 1);
});

// ================== Google ==================
test('Google: a new person is verified, then finishes sign-up with no password and a verified email', async () => {
  const c = new Client();
  const claims = { email: email('newg') };
  const first = await c.post('/api/auth/google', { credential: idToken(claims) });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.status, 'new');
  assert.equal(first.data.profile.name, 'Tendai Mukúrú');
  assert.equal(c.cookie, '', 'not logged in yet: they still have to finish the steps');
  const done = await c.post('/api/signup', { name: 'Tendai Mukúrú', phone: '0771234567', googleToken: first.data.googleToken, acceptTerms: true, shop: goodSignup().shop, listings: [goodListing()], email: 'attacker@example.com' });
  assert.equal(done.status, 201, JSON.stringify(done.data));
  assert.equal(done.data.user.email, claims.email, 'the verified Google email wins over anything typed');
  assert.equal(done.data.user.google, true);
  assert.equal(done.data.user.hasPassword, false);
  assert.equal(done.data.user.emailVerified, true, 'Google already checked the email');
  assert.equal((await new Client().post('/api/signup', { name: 'X', phone: '0771234567', googleToken: first.data.googleToken, acceptTerms: true, shop: goodSignup().shop, listings: [] })).status, 400, 'single use');
  const again = new Client();
  const back = await again.post('/api/auth/google', { credential: idToken({ email: claims.email, sub: 'g-different' }) });
  assert.equal(back.data.status, 'logged_in');
  const pw = await new Client().post('/api/login', { email: claims.email, password: 'anything-at-all' });
  assert.equal(pw.status, 401);
  assert.match(pw.data.error, /Google/);
});

test('Google: forged, expired, wrong-site and unverified tokens are rejected', async () => {
  const c = new Client();
  const bad = async (label, credential) => {
    const r = await c.post('/api/auth/google', { credential });
    assert.equal(r.status, 400, `${label}: ${JSON.stringify(r.data)}`);
    assert.equal(c.cookie, '', label);
  };
  await bad('signed with someone elses key', idToken({}, { forged: true }));
  await bad('wrong site (aud)', idToken({ aud: 'someone-else.apps.googleusercontent.com' }));
  await bad('expired', idToken({ exp: Math.floor(Date.now() / 1000) - 600 }));
  await bad('wrong issuer', idToken({ iss: 'https://evil.example' }));
  await bad('email not verified', idToken({ email_verified: false }));
  await bad('unknown key id', idToken({}, { kid: 'nope' }));
  await bad('garbage', 'not.a.jwt');
  await bad('empty', '');
  const tampered = idToken({ email: email('t') }).split('.');
  tampered[1] = b64u(JSON.stringify({ iss: 'https://accounts.google.com', aud: CLIENT_ID, sub: 'x', email: 'admin@example.com', email_verified: true, exp: Math.floor(Date.now() / 1000) + 3600 }));
  await bad('payload edited after signing', tampered.join('.'));
  const none = idToken({}).split('.');
  none[0] = b64u(JSON.stringify({ alg: 'none', kid: 'test-key-1' })); none[2] = '';
  await bad('alg none trick', none.join('.'));
});

test('Google: the same email as a password account links them and counts as verified', async () => {
  const { body } = await signedUp({}, { verify: false });
  const c = new Client();
  const r = await c.post('/api/auth/google', { credential: idToken({ email: body.email }) });
  assert.equal(r.data.status, 'logged_in');
  assert.equal(r.data.user.google, true);
  assert.equal(r.data.user.hasPassword, true);
  assert.equal(r.data.user.emailVerified, true);
  assert.equal((await new Client().post('/api/login', { email: body.email, password: body.password })).status, 200);
});

// ================== deleting an account ==================
test('deleting an account needs the password, then removes the shop, products, photos and log-ins', async () => {
  const { c, r, body } = await signedUp({ shop: { ...goodSignup().shop, image: JPEG }, listings: [goodListing({ image: PNG })] });
  const urls = [r.data.shop.image, r.data.listings[0].image];
  const cookie = c.cookie;
  assert.equal((await c.del('/api/me', { confirm: 'nope', password: body.password })).status, 400);
  const noPw = await c.del('/api/me', { confirm: 'DELETE' });
  assert.equal(noPw.status, 401, 'a stolen cookie alone cannot delete an account');
  assert.equal(noPw.data.field, 'password');
  assert.equal((await c.del('/api/me', { confirm: 'DELETE', password: 'wrong-password' })).status, 401);
  assert.equal((await c.get('/api/me')).data.user.email, body.email, 'still there after failed attempts');
  assert.equal((await c.del('/api/me', { confirm: 'DELETE', password: body.password })).status, 200);
  assert.equal((await c.get('/api/me')).data.user, null);
  const reuse = new Client(); reuse.cookie = cookie;
  assert.equal((await reuse.get('/api/me')).data.user, null, 'old session is dead');
  assert.equal((await new Client().get('/api/shops/' + r.data.shop.id)).status, 404);
  for (const u of urls) assert.equal((await fetch(BASE + u)).status, 404, u);
  assert.equal(sql(`SELECT COUNT(*) AS n FROM users WHERE email='${body.email}'`)[0].n, 0);
});
