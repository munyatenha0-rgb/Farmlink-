// Security tests: one-time codes, recovery codes, password changes and resets, email verification, admin checks,
// and that nothing sensitive ends up where scripts can reach it.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  Client, RUN, email, goodListing, goodSignup, signedUp, startFakes, idToken, lastEmailTo, linkToken, codeFor, enableTwoFactor, sql,
} from './helpers.mjs';

let fakes;
test.before(async () => { fakes = await startFakes(); });
test.after(() => fakes && fakes.close());

const login = (body) => new Client().post('/api/login', { email: body.email, password: body.password });

// ================== two-step verification ==================
test('turning on two-step verification: wrong code refused, right code gives recovery codes, other devices logged out', async () => {
  const { c, body } = await signedUp();
  const otherDevice = new Client();
  assert.equal((await otherDevice.post('/api/login', { email: body.email, password: body.password })).status, 200);
  assert.ok((await otherDevice.get('/api/me')).data.user);

  const setup = await c.post('/api/2fa/setup', {});
  assert.equal(setup.status, 200);
  assert.match(setup.data.secret, /^[A-Z2-7]{32}$/);
  assert.match(setup.data.otpauthUrl, /^otpauth:\/\/totp\/FarmLink%3A/);
  assert.equal((await c.get('/api/me')).data.user.twoFactorEnabled, false, 'not on until a code is proven');

  const wrong = await c.post('/api/2fa/enable', { code: '000000' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.data.field, 'code');
  assert.equal((await c.post('/api/2fa/enable', { code: 'abcdef' })).status, 401);

  const on = await c.post('/api/2fa/enable', { code: await codeFor(setup.data.secret) });
  assert.equal(on.status, 200, JSON.stringify(on.data));
  assert.equal(on.data.recoveryCodes.length, 10);
  assert.equal(new Set(on.data.recoveryCodes).size, 10);
  assert.equal((await c.get('/api/me')).data.user.twoFactorEnabled, true);
  assert.equal((await otherDevice.get('/api/me')).data.user, null, 'other devices are signed out when security changes');
  assert.ok((await c.get('/api/me')).data.user, 'but this device stays signed in');

  const row = sql(`SELECT totp_secret FROM users WHERE email='${body.email}'`)[0];
  assert.match(row.totp_secret, /^v1\./);
  assert.equal(row.totp_secret.includes(setup.data.secret), false, 'the secret is encrypted in the database');
  const hashes = sql(`SELECT code_hash FROM recovery_codes WHERE user_id=(SELECT id FROM users WHERE email='${body.email}')`);
  assert.equal(hashes.length, 10);
  for (const code of on.data.recoveryCodes) assert.equal(hashes.some((h) => h.code_hash.includes(code.replace('-', ''))), false, 'recovery codes are stored hashed');
  assert.equal((await c.post('/api/2fa/setup', {})).status, 400, 'already on');
});

test('logging in with two-step verification: password alone gets no session; the code is needed', async () => {
  const { c, body } = await signedUp();
  const { secret } = await enableTwoFactor(c);

  const d = new Client();
  const step1 = await d.post('/api/login', { email: body.email, password: body.password });
  assert.equal(step1.status, 200);
  assert.equal(step1.data.twoFactor, true);
  assert.ok(step1.data.challenge.length >= 32);
  assert.equal(step1.setCookie, null, 'no session cookie yet');
  assert.equal(JSON.stringify(step1.data).includes('"user"'), false, 'no account details either');
  assert.equal((await d.get('/api/me')).data.user, null);
  assert.equal((await d.get('/api/shops')).status, 200, 'public pages still work');
  assert.equal((await d.put('/api/shop', {})).status, 401, 'nothing private works');

  assert.equal((await d.post('/api/login/2fa', { challenge: step1.data.challenge, code: '123456' })).status, 401);
  assert.equal((await d.post('/api/login/2fa', { challenge: 'x'.repeat(43), code: await codeFor(secret) })).status, 401, 'unknown challenge');
  const code = await codeFor(secret);
  const step2 = await d.post('/api/login/2fa', { challenge: step1.data.challenge, code });
  assert.equal(step2.status, 200, JSON.stringify(step2.data));
  assert.equal(step2.data.user.email, body.email);
  assert.match(step2.setCookie, /HttpOnly/);
  assert.equal(JSON.stringify(step2.data).includes(step2.setCookie.split(';')[0].split('=')[1]), false);
  assert.ok((await d.get('/api/me')).data.user);

  const e = new Client();
  const again = await e.post('/api/login', { email: body.email, password: body.password });
  const replay = await e.post('/api/login/2fa', { challenge: again.data.challenge, code });
  assert.equal(replay.status, 401, 'the same code cannot be used twice');
  assert.equal((await e.get('/api/me')).data.user, null);
  const next = await e.post('/api/login/2fa', { challenge: again.data.challenge, code: await codeFor(secret, 1) });
  assert.equal(next.status, 200, 'the next code works (one step of clock drift is allowed)');
});

test('a log-in challenge allows 5 guesses, then dies, and expires after 5 minutes', async () => {
  const { c, body } = await signedUp();
  const { secret } = await enableTwoFactor(c);
  const d = new Client();
  const { challenge } = (await d.post('/api/login', { email: body.email, password: body.password })).data;
  for (let i = 0; i < 5; i++) assert.equal((await d.post('/api/login/2fa', { challenge, code: '000001' })).status, 401);
  const dead = await d.post('/api/login/2fa', { challenge, code: await codeFor(secret) });
  assert.equal(dead.status, 401, 'even the right code is refused once the guesses are used up');
  assert.equal(dead.data.code, 'challenge_expired');

  const fresh = (await d.post('/api/login', { email: body.email, password: body.password })).data.challenge;
  sql(`UPDATE login_challenges SET expires_at = 1 WHERE user_id=(SELECT id FROM users WHERE email='${body.email}')`);
  assert.equal((await d.post('/api/login/2fa', { challenge: fresh, code: await codeFor(secret) })).status, 401, 'expired');
});

test('recovery codes work once each, and are not case or dash sensitive', async () => {
  const { c, body } = await signedUp();
  const { recoveryCodes } = await enableTwoFactor(c);
  const use = async (code) => {
    const d = new Client();
    const { challenge } = (await d.post('/api/login', { email: body.email, password: body.password })).data;
    return d.post('/api/login/2fa', { challenge, recoveryCode: code });
  };
  assert.equal((await use(recoveryCodes[0])).status, 200);
  assert.equal((await use(recoveryCodes[0])).status, 401, 'used already');
  assert.equal((await use(recoveryCodes[1].toUpperCase().replace('-', ' '))).status, 200, 'forgiving about format');
  assert.equal((await use('aaaaa-bbbbb')).status, 401);
  assert.equal(sql(`SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id=(SELECT id FROM users WHERE email='${body.email}')`)[0].n, 8);
});

test('wrong one-time codes while turning it on are rate limited', async () => {
  const { c } = await signedUp();
  await c.post('/api/2fa/setup', {});
  let limited;
  for (let i = 0; i < 12; i++) { const r = await c.post('/api/2fa/enable', { code: '111111' }); if (r.status === 429) { limited = r; break; } }
  assert.ok(limited, 'rate limited');
  assert.ok(limited.res.headers.get('retry-after'));
});

test('turning it off needs the password AND a code; new recovery codes need them too', async () => {
  const { c, body } = await signedUp();
  const { secret, recoveryCodes } = await enableTwoFactor(c);
  assert.equal((await c.post('/api/2fa/disable', { password: body.password })).status, 401, 'password alone is not enough');
  assert.equal((await c.post('/api/2fa/disable', { code: await codeFor(secret) })).status, 401, 'a code alone is not enough');
  assert.equal((await c.get('/api/me')).data.user.twoFactorEnabled, true);

  const regen = await c.post('/api/2fa/recovery-codes', { password: body.password, code: await codeFor(secret, 1) });
  assert.equal(regen.status, 200, JSON.stringify(regen.data));
  assert.equal(regen.data.recoveryCodes.length, 10);
  const d = new Client();
  const ch = (await d.post('/api/login', { email: body.email, password: body.password })).data.challenge;
  assert.equal((await d.post('/api/login/2fa', { challenge: ch, recoveryCode: recoveryCodes[0] })).status, 401, 'old recovery codes stop working');

  const off = await c.post('/api/2fa/disable', { password: body.password, recoveryCode: regen.data.recoveryCodes[0] });
  assert.equal(off.status, 200, JSON.stringify(off.data));
  assert.equal((await c.get('/api/me')).data.user.twoFactorEnabled, false);
  assert.equal((await login(body)).data.twoFactor, undefined, 'plain log-in again');
  assert.equal(sql(`SELECT totp_secret FROM users WHERE email='${body.email}'`)[0].totp_secret, null);
});

test('Google log-in also asks for the one-time code when it is turned on', async () => {
  const claims = { email: email('g2fa') };
  const c = new Client();
  const first = await c.post('/api/auth/google', { credential: idToken(claims) });
  const done = await c.post('/api/signup', { name: 'G', phone: '0771234567', googleToken: first.data.googleToken, acceptTerms: true, shop: goodSignup().shop, listings: [] });
  assert.equal(done.status, 201);
  const { secret } = await enableTwoFactor(c);

  const d = new Client();
  const g = await d.post('/api/auth/google', { credential: idToken({ email: claims.email }) });
  assert.equal(g.status, 200);
  assert.equal(g.data.status, 'two_factor');
  assert.equal(g.setCookie, null, 'Google alone does not skip the second step');
  assert.equal((await d.get('/api/me')).data.user, null);
  assert.equal((await d.post('/api/login/2fa', { challenge: g.data.challenge, code: await codeFor(secret) })).status, 200);
});

// ================== password changes ==================
test('changing your password: needs the current one, logs out other devices, is rate limited', async () => {
  const { c, body } = await signedUp();
  const other = new Client(); await other.post('/api/login', { email: body.email, password: body.password });
  assert.equal((await c.post('/api/password', { current: 'wrong-password', next: 'brand-new-pass-1' })).status, 401);
  assert.equal((await c.post('/api/password', { current: body.password, next: 'short' })).status, 400);
  assert.equal((await c.post('/api/password', { current: body.password, next: body.password })).status, 400, 'must be different');
  const ok = await c.post('/api/password', { current: body.password, next: 'brand-new-pass-1' });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal((await login(body)).status, 401, 'old password no longer works');
  assert.equal((await new Client().post('/api/login', { email: body.email, password: 'brand-new-pass-1' })).status, 200);
  assert.equal((await other.get('/api/me')).data.user, null, 'other devices are signed out');
  assert.ok((await c.get('/api/me')).data.user, 'this one stays');

  let limited;
  for (let i = 0; i < 12; i++) { const r = await c.post('/api/password', { current: 'wrong-' + i, next: 'another-pass-99' }); if (r.status === 429) { limited = r; break; } }
  assert.ok(limited, 'wrong guesses at the current password are rate limited');
  assert.ok(limited.res.headers.get('retry-after'));
});

test('with two-step verification on, changing the password also needs a code', async () => {
  const { c, body } = await signedUp();
  const { secret } = await enableTwoFactor(c);
  assert.equal((await c.post('/api/password', { current: body.password, next: 'brand-new-pass-1' })).status, 401);
  const ok = await c.post('/api/password', { current: body.password, next: 'brand-new-pass-1', code: await codeFor(secret, 1) });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
});

test('a Google-only account has no password to change', async () => {
  const c = new Client();
  const first = await c.post('/api/auth/google', { credential: idToken({ email: email('gpw') }) });
  await c.post('/api/signup', { name: 'G', phone: '0771234567', googleToken: first.data.googleToken, acceptTerms: true, shop: goodSignup().shop, listings: [] });
  const r = await c.post('/api/password', { current: 'x', next: 'brand-new-pass-1' });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /Google/);
});

test('deleting an account with two-step verification on needs the code too', async () => {
  const { c, body } = await signedUp();
  const { secret } = await enableTwoFactor(c);
  assert.equal((await c.del('/api/me', { confirm: 'DELETE', password: body.password })).status, 401);
  assert.equal((await c.del('/api/me', { confirm: 'DELETE', password: body.password, code: await codeFor(secret, 1) })).status, 200);
});

// ================== email verification ==================
test('until the email is verified the shop is hidden from buyers, but the owner can still see it', async () => {
  const { c, body, r } = await signedUp({ shop: { ...goodSignup().shop, name: 'Unverified ' + RUN } }, { verify: false });
  const buyer = new Client();
  assert.equal((await buyer.fresh('/api/shops/' + r.data.shop.id)).status, 404);
  assert.equal((await buyer.fresh('/api/shops?limit=48')).data.shops.some((s) => s.id === r.data.shop.id), false);
  assert.equal((await buyer.fresh('/api/search?q=' + encodeURIComponent('Unverified') + '&limit=48')).data.farms.some((f) => f.id === r.data.shop.id), false);
  assert.equal((await c.get('/api/shops/' + r.data.shop.id)).status, 200, 'the owner can see their own shop');

  const mail = await lastEmailTo(body.email);
  assert.ok(mail);
  assert.equal(mail.auth, 'Bearer test-key');
  assert.match(mail.subject, /Confirm your email/);
  assert.match(mail.text, /^Hi Tendai Moyo,/);
  const link = mail.text.match(/https?:\/\/\S+/)[0];
  assert.match(link, /^http:\/\/localhost:8787\/verify-email\?token=[A-Za-z0-9_-]{43}$/, 'built from SITE_URL');
  assert.equal(mail.from, 'FarmLink <noreply@example.com>');

  const token = linkToken(mail);
  assert.equal((await buyer.post('/api/email/verify', { token: 'nonsense' })).status, 400);
  assert.equal((await buyer.post('/api/email/verify', { token })).status, 200);
  assert.equal((await buyer.post('/api/email/verify', { token })).status, 400, 'the link works only once');
  assert.equal((await c.get('/api/me')).data.user.emailVerified, true);
  assert.equal((await buyer.fresh('/api/shops/' + r.data.shop.id)).status, 200, 'public after verifying');
  assert.equal((await c.post('/api/email/resend', {})).data.alreadyVerified, true);
});

test('verification links expire, can be re-sent, and re-sending is limited', async () => {
  const { c, body } = await signedUp({}, { verify: false });
  const first = linkToken(await lastEmailTo(body.email));
  sql(`UPDATE email_tokens SET expires_at = 1 WHERE kind='verify' AND user_id=(SELECT id FROM users WHERE email='${body.email}')`);
  assert.equal((await new Client().post('/api/email/verify', { token: first })).status, 400, 'expired');
  const before = Date.now();
  assert.equal((await c.post('/api/email/resend', {})).status, 200);
  const second = linkToken(await lastEmailTo(body.email));
  assert.notEqual(second, first);
  const r2 = await c.post('/api/email/resend', {}); const r3 = await c.post('/api/email/resend', {}); const r4 = await c.post('/api/email/resend', {});
  assert.deepEqual([r2.status, r3.status, r4.status], [200, 200, 429], 'three re-sends an hour are allowed; the fourth is refused');
  assert.ok(r4.res.headers.get('retry-after'));
  assert.equal((await new Client().post('/api/email/verify', { token: second })).status, 400, 'asking for a new link cancels the older one');
  const newest = linkToken(await lastEmailTo(body.email));
  assert.equal((await new Client().post('/api/email/verify', { token: newest })).status, 200);
});

test('names in emails are escaped', async () => {
  const body = goodSignup({ name: '<script>alert(1)</script>' });
  assert.equal((await new Client().post('/api/signup', body)).status, 201);
  const mail = await lastEmailTo(body.email);
  assert.equal(mail.html.includes('<script>'), false);
  assert.ok(mail.html.includes('&lt;script&gt;'));
});

// ================== forgot / reset password ==================
test('forgot password: same answer for everyone, an email only for real accounts', async () => {
  const { body } = await signedUp();
  const ghost = email('ghost');
  const a = await new Client().post('/api/password/forgot', { email: ghost });
  const b = await new Client().post('/api/password/forgot', { email: body.email });
  assert.deepEqual(a.data, b.data);
  assert.equal(a.status, 200);
  assert.equal(await lastEmailTo(ghost, 4), null, 'nothing is sent to an address with no account');
  const mail = await lastEmailTo(body.email);
  assert.match(mail.subject, /Reset your FarmLink password/);
  assert.match(mail.text.match(/https?:\/\/\S+/)[0], /^http:\/\/localhost:8787\/reset-password\?token=/);
});

test('resetting a password: single-use, expires, logs everyone out, and two-step verification still applies', async () => {
  const { c, body } = await signedUp();
  const { secret } = await enableTwoFactor(c);
  const phoneSession = new Client();
  const ch = (await phoneSession.post('/api/login', { email: body.email, password: body.password })).data.challenge;
  await phoneSession.post('/api/login/2fa', { challenge: ch, code: await codeFor(secret, 1) });
  assert.ok((await phoneSession.get('/api/me')).data.user);

  await new Client().post('/api/password/forgot', { email: body.email });
  const token = linkToken(await lastEmailTo(body.email));
  assert.equal((await new Client().post('/api/password/reset', { token, password: 'short' })).status, 400);
  const x = await new Client().post('/api/password/reset', { token, password: 'a-brand-new-pass-7' });
  assert.equal(x.status, 200, JSON.stringify(x.data));
  assert.equal((await new Client().post('/api/password/reset', { token, password: 'another-one-here-8' })).status, 400, 'single use');
  assert.equal((await login(body)).status, 401, 'old password dead');
  assert.equal((await phoneSession.get('/api/me')).data.user, null, 'every device is signed out');
  assert.equal((await c.get('/api/me')).data.user, null);
  const after = await new Client().post('/api/login', { email: body.email, password: 'a-brand-new-pass-7' });
  assert.equal(after.data.twoFactor, true, 'a reset does not switch off two-step verification');
});

test('reset links expire and reset requests are rate limited', async () => {
  const { body } = await signedUp({}, { verify: false });
  const c = new Client();
  await c.post('/api/password/forgot', { email: body.email });
  const token = linkToken(await lastEmailTo(body.email));
  sql(`UPDATE email_tokens SET expires_at = 1 WHERE kind='reset' AND user_id=(SELECT id FROM users WHERE email='${body.email}')`);
  assert.equal((await new Client().post('/api/password/reset', { token, password: 'a-brand-new-pass-7' })).status, 400);
  const ip = new Client();
  let limited;
  for (let i = 0; i < 7; i++) { const r = await ip.post('/api/password/forgot', { email: email('n' + i) }); if (r.status === 429) { limited = r; break; } }
  assert.ok(limited, 'rate limited per connection');
  assert.ok(limited.res.headers.get('retry-after'));
  const target = email('victim');
  await signedUp({ email: target });
  const results = [];
  for (let i = 0; i < 5; i++) results.push((await new Client().post('/api/password/forgot', { email: target })).status);
  assert.ok(results.includes(429), 'and per address: ' + results);
});

test('a reset link also proves the email, so the shop goes public', async () => {
  const { body, r } = await signedUp({}, { verify: false });
  await new Client().post('/api/password/forgot', { email: body.email });
  assert.equal((await new Client().post('/api/password/reset', { token: linkToken(await lastEmailTo(body.email)), password: 'a-brand-new-pass-7' })).status, 200);
  assert.equal((await new Client().fresh('/api/shops/' + r.data.shop.id)).status, 200);
});

// ================== admin: every check is on the server ==================
const ADMIN_GETS = ['/api/admin/summary', '/api/admin/shops', '/api/admin/inquiries', '/api/admin/log'];
const makeAdmin = (address) => sql(`UPDATE users SET role='admin' WHERE email='${address}'`);

test('admin routes: logged-out gets 401, an ordinary user gets 403, a role in the request changes nothing', async () => {
  const { c } = await signedUp();
  for (const p of ADMIN_GETS) {
    assert.equal((await new Client().get(p)).status, 401, p);
    const r = await c.get(p);
    assert.equal(r.status, 403, p);
    assert.equal(r.data.error, 'You are not allowed to do that.');
  }
  assert.equal((await c.post('/api/admin/shops/' + crypto.randomUUID() + '/hidden', { hidden: true })).status, 403);
  assert.equal((await c.del('/api/admin/inquiries/' + crypto.randomUUID())).status, 403);
  for (const headers of [{ 'x-role': 'admin' }, { 'x-admin': 'true' }]) assert.equal((await c.get('/api/admin/summary', headers)).status, 403, 'headers cannot grant it');
  assert.equal((await c.get('/api/admin/summary?role=admin&admin=1')).status, 403, 'neither can the address');
  const me = (await c.get('/api/me')).data;
  assert.equal(JSON.stringify(me).includes('role'), false, 'the browser is never even told about roles');
});

test('an admin must have two-step verification on; then the tools work and everything is logged', async () => {
  const { c, body } = await signedUp();
  makeAdmin(body.email);
  const blocked = await c.get('/api/admin/summary');
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.code, '2fa_required');
  await enableTwoFactor(c);

  const sum = await c.get('/api/admin/summary');
  assert.equal(sum.status, 200, JSON.stringify(sum.data));
  for (const k of ['users', 'shops', 'listings', 'inquiries', 'emailConfigured', 'photoStorage']) assert.ok(k in sum.data, k);
  assert.equal(sum.data.emailConfigured, true);
  assert.equal(sum.data.photoStorage, 'D1');

  const victim = await signedUp({ shop: { ...goodSignup().shop, name: 'Moderated ' + RUN } });
  const list = await c.get('/api/admin/shops?page=1');
  assert.equal(list.status, 200);
  const row = list.data.shops.find((s) => s.id === victim.r.data.shop.id);
  assert.ok(row, 'admin sees every shop');
  assert.equal(row.ownerEmail, victim.body.email, 'admins can see owner contact details');
  assert.equal(row.hidden, false);

  assert.equal((await c.post(`/api/admin/shops/${row.id}/hidden`, { hidden: 'yes' })).status, 400);
  assert.equal((await c.post(`/api/admin/shops/${crypto.randomUUID()}/hidden`, { hidden: true })).status, 404);
  assert.equal((await c.post(`/api/admin/shops/${row.id}/hidden`, { hidden: true })).status, 200);
  const buyer = new Client();
  assert.equal((await buyer.fresh('/api/shops/' + row.id)).status, 404, 'hidden from buyers');
  assert.equal((await buyer.fresh('/api/shops?limit=48')).data.shops.some((s) => s.id === row.id), false);
  assert.equal((await victim.c.get('/api/shops/' + row.id)).status, 200, 'the owner still sees their shop');
  assert.equal((await c.post(`/api/admin/shops/${row.id}/hidden`, { hidden: false })).status, 200);
  assert.equal((await buyer.fresh('/api/shops/' + row.id)).status, 200, 'and it can be shown again');

  const log = await c.get('/api/admin/log');
  const actions = log.data.entries.filter((e) => e.target === row.id).map((e) => e.action);
  assert.deepEqual(actions.sort(), ['hide_shop', 'show_shop']);
  assert.equal(log.data.entries[0].adminEmail, body.email);
});

test('admin: inquiries can be read and deleted', async () => {
  const { c, body } = await signedUp();
  makeAdmin(body.email); await enableTwoFactor(c);
  const msg = 'Admin test message ' + RUN + Math.random();
  assert.equal((await new Client().post('/api/inquiries', { name: 'Buyer', phone: '0771234567', message: msg })).status, 201);
  const list = await c.get('/api/admin/inquiries');
  const found = list.data.inquiries.find((i) => i.message === msg);
  assert.ok(found);
  assert.equal((await c.del('/api/admin/inquiries/' + found.id)).status, 200);
  assert.equal((await c.del('/api/admin/inquiries/' + found.id)).status, 404);
  assert.equal((await c.get('/api/admin/inquiries')).data.inquiries.some((i) => i.id === found.id), false);
});

test('admin power is checked against the database on every request, so removing it takes effect at once', async () => {
  const { c, body } = await signedUp();
  makeAdmin(body.email); await enableTwoFactor(c);
  assert.equal((await c.get('/api/admin/summary')).status, 200);
  sql(`UPDATE users SET role='user' WHERE email='${body.email}'`);
  assert.equal((await c.get('/api/admin/summary')).status, 403, 'same session, no longer an admin');
  makeAdmin(body.email);
  assert.equal((await c.get('/api/admin/summary')).status, 200, 'and it comes back the moment the role is restored');
});

test('the admin seed recipe produces a password the server accepts, and the account can then use admin tools after two-step', async () => {
  const address = email('seedadmin'), password = 'seed-test-' + crypto.randomBytes(5).toString('hex');
  const salt = crypto.randomBytes(16);
  const stored = `pbkdf2$100000$${salt.toString('base64')}$${crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256').toString('base64')}`;
  sql(`INSERT INTO users (id, email, name, password_hash, role, email_verified, created_at) VALUES ('${crypto.randomUUID()}', '${address}', 'Seed Admin', '${stored}', 'admin', 1, 1700000000) ON CONFLICT(email) DO UPDATE SET role='admin'`);
  const c = new Client();
  const r = await c.post('/api/login', { email: address, password });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.shop, null, 'no shop is needed');
  assert.equal((await c.get('/api/admin/summary')).status, 403, 'locked until two-step is on');
  await enableTwoFactor(c);
  assert.equal((await c.get('/api/admin/summary')).status, 200);
  assert.equal((await new Client().post('/api/login', { email: address, password: 'wrong' })).status, 401);
});

// ================== nothing sensitive within reach of page scripts ==================
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const siteFiles = walk(path.resolve('frontend')).filter((f) => /\.(js|html)$/.test(f));

test('the website never keeps tokens or passwords in browser storage or readable cookies', () => {
  assert.ok(siteFiles.length > 10);
  // Every key the site may keep in the browser. None of these is a log-in token or a secret:
  // the area choice, the cookie-banner answer, the shopping cart (a list of products), the buyer's own just-placed order (removed once shown),
  // and the ids of posts this visitor saved in the community (a private bookmark list that never leaves the device).
  const allowedStorageKeys = ['farmlink_buyer_loc', 'farmlink-consent', 'farmlink_cart', 'farmlink_last_order', 'farmlink-saved-posts'];
  const constants = {};
  for (const file of siteFiles) {
    const text = fs.readFileSync(file, 'utf8');
    for (const c of text.matchAll(/\b(?:var|let|const)\s+(KEY|STORE_KEY|ORDER_KEY)\s*=\s*'([^']+)'/g)) constants[c[1]] = c[2];
    for (const m of text.matchAll(/(localStorage|sessionStorage)\.(getItem|setItem|removeItem)\(\s*([^,)]+)/g)) {
      let key = m[3].trim().replace(/^['"]|['"]$/g, '');
      if (constants[key]) key = constants[key];     // a named constant: check what it is set to
      assert.ok(allowedStorageKeys.includes(key), `${path.basename(file)} uses ${m[1]} for ${key}`);
    }
    assert.equal(/document\.cookie/.test(text), false, `${path.basename(file)} touches document.cookie`);
    assert.equal(/localStorage\[|sessionStorage\[|Object\.keys\(localStorage/.test(text), false, `${path.basename(file)} loops over storage`);
    assert.equal(/Authorization|Bearer /i.test(text), false, `${path.basename(file)} handles a bearer token`);
  }
});

test('the website makes no admin decisions: no role checks anywhere in the page code', () => {
  for (const file of siteFiles) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(/isAdmin|is_admin|\.role\b|role\s*===|role\s*==|\['role'\]/.test(text), false, `${path.basename(file)} contains a role check`);
  }
});

test('login responses never contain the session token or a password', async () => {
  const { body } = await signedUp();
  const r = await new Client().post('/api/login', { email: body.email, password: body.password });
  const token = r.setCookie.split(';')[0].split('=')[1];
  const raw = JSON.stringify(r.data);
  assert.equal(raw.includes(token), false);
  assert.equal(raw.includes(body.password), false);
  assert.equal(raw.includes('pbkdf2'), false);
  const stored = sql(`SELECT token_hash FROM sessions WHERE user_id=(SELECT id FROM users WHERE email='${body.email}')`);
  assert.equal(stored.some((s) => s.token_hash === token), false, 'only a hash of the token is stored');
});
