// Tests that need no server: the one-time-password maths, encryption, and that the browser and server place lists match.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { webcrypto as crypto } from 'node:crypto';
import {
  hotp, totp, verifyTotp, base32Encode, base32Decode, encryptSecret, decryptSecret, hmacHex,
  generateRecoveryCodes, normalizeRecoveryCode, otpauthUrl, stepAt,
} from '../totp.js';
import { PLACES } from '../places.js';
import { coordsFor, distanceKm } from '../search.js';
import { hashPassword, verifyPassword } from '../auth.js';

const ascii = (s) => new TextEncoder().encode(s);

test('one-time codes match the official RFC 6238 test values', async () => {
  const secret = ascii('12345678901234567890');             // the RFC's example secret
  const vectors = [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037']];
  for (const [time, expected] of vectors) {
    assert.equal(await totp(secret, time, 8), expected, `8 digits at ${time}`);
    assert.equal(await totp(secret, time, 6), expected.slice(2), `6 digits at ${time}`);
  }
});

test('HOTP matches the RFC 4226 test values', async () => {
  const secret = ascii('12345678901234567890');
  const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
  for (let i = 0; i < expected.length; i++) assert.equal(await hotp(secret, i), expected[i]);
});

test('a code is accepted once, for a nearby time, and never replayed', async () => {
  const secret = ascii('12345678901234567890');
  const now = 1_700_000_000;
  const code = await totp(secret, now);
  assert.equal(await verifyTotp(secret, code, now), stepAt(now));
  assert.equal(await verifyTotp(secret, code, now + 29), stepAt(now), 'still fine a few seconds later');
  assert.equal(await verifyTotp(secret, code, now + 30), stepAt(now), 'one step of clock drift is allowed');
  assert.equal(await verifyTotp(secret, code, now + 90), null, 'but not minutes later');
  assert.equal(await verifyTotp(secret, code, now, stepAt(now)), null, 'a code already used cannot be used again');
  for (const bad of ['', '12345', '1234567', 'abcdef', null, undefined, '12 34 5']) assert.equal(await verifyTotp(secret, bad, now), null, String(bad));
  assert.equal(await verifyTotp(secret, ` ${code.slice(0, 3)} ${code.slice(3)} `, now), stepAt(now), 'spaces in the middle are fine');
});

test('base32 round trips and matches the standard', () => {
  assert.equal(base32Encode(ascii('12345678901234567890')), 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  for (let n = 0; n < 40; n++) {
    const bytes = crypto.getRandomValues(new Uint8Array(n));
    assert.deepEqual(base32Decode(base32Encode(bytes)), bytes);
  }
  assert.deepEqual(base32Decode('gezd gnbv-gy3t'), base32Decode('GEZDGNBVGY3T'), 'lower case, spaces and dashes are ignored');
});

test('secrets are encrypted, tamper-proof and need the right key', async () => {
  const secret = ascii('super secret bytes!!');
  const stored = await encryptSecret('server-secret-number-one', secret);
  assert.match(stored, /^v1\./);
  assert.equal(stored.includes(Buffer.from(secret).toString('base64')), false);
  assert.deepEqual(await decryptSecret('server-secret-number-one', stored), secret);
  await assert.rejects(decryptSecret('a-different-server-secret', stored));
  const parts = stored.split('.'); parts[2] = parts[2].slice(0, -4) + 'AAAA';
  await assert.rejects(decryptSecret('server-secret-number-one', parts.join('.')), 'edited data is refused');
  assert.notEqual(await encryptSecret('server-secret-number-one', secret), stored, 'a new random IV every time');
});

test('recovery codes: unique, readable, hashed with a key', async () => {
  const codes = generateRecoveryCodes(10);
  assert.equal(new Set(codes).size, 10);
  for (const c of codes) assert.match(c, /^[a-z2-9]{5}-[a-z2-9]{5}$/);
  assert.equal(normalizeRecoveryCode(' ABCDE-fghij '), 'abcdefghij');
  const h = await hmacHex('server-secret-number-one', 'abcdefghij');
  assert.equal(h.length, 64);
  assert.notEqual(h, await hmacHex('another-secret-entirely-1', 'abcdefghij'));
});

test('the authenticator link has everything an app needs', () => {
  const url = otpauthUrl({ secretBase32: 'ABCDEFGH', account: 'a@b.co', issuer: 'FarmLink' });
  assert.match(url, /^otpauth:\/\/totp\/FarmLink%3Aa%40b\.co\?secret=ABCDEFGH&issuer=FarmLink&algorithm=SHA1&digits=6&period=30$/);
});

test('password hashes verify, and a wrong password or damaged hash does not', async () => {
  const stored = await hashPassword('correct-horse-9', { PBKDF2_ITERATIONS: '100000' });
  assert.equal(await verifyPassword('correct-horse-9', stored), true);
  assert.equal(await verifyPassword('wrong', stored), false);
  assert.equal(await verifyPassword('correct-horse-9', stored.replace('pbkdf2$', 'md5$')), false);
  assert.equal(await verifyPassword('correct-horse-9', 'nonsense'), false);
  assert.notEqual(stored, await hashPassword('correct-horse-9', {}), 'a different salt every time');
});

test('the server place list is identical to the one in the browser', () => {
  const core = fs.readFileSync(new URL('../../frontend/farmlink-core.js', import.meta.url), 'utf8');
  const fromBrowser = [...core.matchAll(/\{ name: '([^']+)', lat: ([^,]+), lng: ([^,]+), group: '([^']+)' \}/g)]
    .map((m) => ({ name: m[1], lat: Number(m[2]), lng: Number(m[3]), group: m[4] }));
  assert.ok(fromBrowser.length >= 30);
  assert.deepEqual(PLACES, fromBrowser);
});

test('distances are sensible', () => {
  const cbd = coordsFor('Harare CBD');
  assert.ok(Math.abs(distanceKm(cbd, coordsFor('Chitungwiza')) - 20.6) < 1);
  assert.ok(Math.abs(distanceKm(cbd, coordsFor('Bulawayo')) - 366) < 5);
  assert.deepEqual(coordsFor('Harare'), cbd);
  assert.deepEqual(coordsFor('Goromonzi District'), coordsFor('Goromonzi'));
  assert.equal(coordsFor('Nowhereville'), null);
});
