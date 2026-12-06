// One-time passwords (TOTP, RFC 6238: the 6-digit codes in Google Authenticator, Microsoft Authenticator, Authy...),
// recovery codes, and encryption for secrets stored in the database.
import { b64encode, b64decode } from './auth.js';

const enc = new TextEncoder();
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes) {
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out);
}

async function hmac(hash, keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, dataBytes));
}

export async function hotp(secretBytes, counter, digits = 6) {
  const msg = new Uint8Array(8);
  new DataView(msg.buffer).setBigUint64(0, BigInt(counter));
  const sig = await hmac('SHA-1', secretBytes, msg);
  const o = sig[sig.length - 1] & 0xf;
  const bin = ((sig[o] & 0x7f) << 24) | (sig[o + 1] << 16) | (sig[o + 2] << 8) | sig[o + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

export const STEP_SECONDS = 30;
export const stepAt = (unixSeconds) => Math.floor(unixSeconds / STEP_SECONDS);
export const totp = (secretBytes, unixSeconds, digits = 6) => hotp(secretBytes, stepAt(unixSeconds), digits);

function sameText(a, b) {
  const x = enc.encode(a), y = enc.encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/**
 * Checks a 6-digit code against the current 30-second step and one step either side (for clock drift).
 * A code is only accepted for a step AFTER the last one used, so the same code can never be replayed.
 * Returns the matched step, or null.
 */
export async function verifyTotp(secretBytes, code, nowSeconds, lastStep = 0) {
  const given = String(code ?? '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(given)) return null;
  const current = stepAt(nowSeconds);
  let matched = null;
  for (const step of [current - 1, current, current + 1]) {
    const expected = await hotp(secretBytes, step);
    if (sameText(given, expected) && step > lastStep) matched = step; // no early exit: same time whichever matches
  }
  return matched;
}

export function generateSecret() { return crypto.getRandomValues(new Uint8Array(20)); }

export function otpauthUrl({ secretBase32, account, issuer }) {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secretBase32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

// ---------- encryption of the stored secret (AES-GCM, key derived from the APP_SECRET you set on the server) ----------
async function aesKey(appSecret) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode('farmlink-totp|' + appSecret));
  return crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
export async function encryptSecret(appSecret, plainBytes) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(appSecret), plainBytes));
  return `v1.${b64encode(iv)}.${b64encode(ct)}`;
}
export async function decryptSecret(appSecret, stored) {
  const [v, iv, ct] = String(stored || '').split('.');
  if (v !== 'v1' || !iv || !ct) throw new Error('Unreadable secret');
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64decode(iv) }, await aesKey(appSecret), b64decode(ct)));
}

/** Keyed hash: recovery codes in a stolen database can't be guessed offline without the APP_SECRET. */
export async function hmacHex(appSecret, text) {
  const sig = await hmac('SHA-256', enc.encode('farmlink-recovery|' + appSecret), enc.encode(text));
  return [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------- recovery codes ----------
const RC = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alike letters (i l o 0 1)
export function generateRecoveryCodes(count = 10) {
  const codes = [];
  for (let i = 0; i < count; i++) {
    const raw = crypto.getRandomValues(new Uint8Array(10));
    let s = '';
    for (const b of raw) s += RC[b % RC.length];
    codes.push(`${s.slice(0, 5)}-${s.slice(5)}`);
  }
  return codes;
}
export const normalizeRecoveryCode = (input) => String(input ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
