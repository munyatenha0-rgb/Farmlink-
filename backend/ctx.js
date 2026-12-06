// Helpers shared by every route: who is asking, rate limits, sessions, and "prove it's really you" checks.
import { HttpError, json, getCookie, cookieHeader } from './http.js';
import {
  SESSION_COOKIE, SESSION_SECONDS, sha256Hex, verifyPassword, createSessionStatement, userFromSession, rateLimit,
} from './auth.js';
import { decryptSecret, verifyTotp, hmacHex, normalizeRecoveryCode } from './totp.js';
import { userOut, ownerShopOut, listingOut } from './serialize.js';
import { emailConfigured } from './email.js';

export async function limitFor(c, name, identity, limit, seconds, message) {
  const r = await rateLimit(c.env, name, identity, limit, seconds, c.now);
  if (!r.allowed) {
    throw new HttpError(429, message || `Too many attempts. Please wait ${Math.ceil(r.retryAfter / 60)} minute(s) and try again.`, { retryAfter: r.retryAfter });
  }
}

export async function currentUser(c) {
  if (c._user === undefined) c._user = await userFromSession(c.env, getCookie(c.request, SESSION_COOKIE), c.now);
  return c._user;
}
export async function requireUser(c) {
  const user = await currentUser(c);
  if (!user) throw new HttpError(401, 'Please log in first.');
  return user;
}
export async function currentSessionHash(c) {
  const token = getCookie(c.request, SESSION_COOKIE);
  return token ? sha256Hex(token) : null;
}
/** Log out every other device (after a password change, or turning two-step verification on or off). */
export async function revokeOtherSessions(c, userId) {
  const mine = await currentSessionHash(c);
  await c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').bind(userId, mine || '').run();
}

/** Whether a shop must belong to a verified email to be public. Only once email sending is actually set up. */
export const needVerified = (env) => (emailConfigured(env) ? 1 : 0);

export async function accountFor(c, userId) {
  const shop = await c.env.DB.prepare('SELECT * FROM shops WHERE owner_id = ?').bind(userId).first();
  if (!shop) return { shop: null, listings: [] };
  const { results } = await c.env.DB.prepare('SELECT * FROM listings WHERE shop_id = ? ORDER BY created_at ASC, rowid ASC').bind(shop.id).all();
  return { shop: ownerShopOut(shop), listings: results.map(listingOut) };
}

export const sessionHeaders = (c, token) => ({
  'set-cookie': cookieHeader(SESSION_COOKIE, token, { secure: c.secure, maxAge: SESSION_SECONDS }),
});
export const clearSessionHeaders = (c) => ({
  'set-cookie': cookieHeader(SESSION_COOKIE, '', { secure: c.secure, maxAge: 0 }),
});

export async function sessionResponse(c, user, status = 200, extra = {}) {
  const { token, statement } = await createSessionStatement(c.env, user.id, c.now);
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND expires_at < ?').bind(user.id, c.now),
    statement,
  ]);
  const fresh = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
  return json({ user: userOut(fresh), ...(await accountFor(c, user.id)), ...extra }, status, sessionHeaders(c, token));
}

export function requireSecret(c) {
  if (!c.env.APP_SECRET || String(c.env.APP_SECRET).length < 16) {
    throw new HttpError(503, "Two-step verification isn't set up on this server yet. The site owner needs to set APP_SECRET.");
  }
  return c.env.APP_SECRET;
}

/**
 * Checks the second factor from a request body: a 6-digit code from the authenticator app, or a one-time recovery code.
 * Wrong or reused codes are refused. Throws unless it is valid.
 */
export async function verifySecondFactor(c, user, body) {
  const secret = requireSecret(c);
  if (body.recoveryCode) {
    const hash = await hmacHex(secret, normalizeRecoveryCode(body.recoveryCode));
    const used = await c.env.DB.prepare('DELETE FROM recovery_codes WHERE user_id = ? AND code_hash = ?').bind(user.id, hash).run();
    if (used.meta.changes === 1) return 'recovery';
    throw new HttpError(401, 'That recovery code is not right, or has already been used.', { field: 'code' });
  }
  if (!user.totp_secret) throw new HttpError(400, 'Two-step verification is not turned on for this account.');
  const step = await verifyTotp(await decryptSecret(secret, user.totp_secret), body.code, c.now, user.totp_last_step);
  if (step === null) throw new HttpError(401, 'That code is not right. Codes change every 30 seconds, so try the newest one.', { field: 'code' });
  // claim the step atomically so two requests can't both use the same code
  const claimed = await c.env.DB.prepare('UPDATE users SET totp_last_step = ? WHERE id = ? AND totp_last_step < ?').bind(step, user.id, step).run();
  if (claimed.meta.changes !== 1) throw new HttpError(401, 'That code was just used. Wait for the next one.', { field: 'code' });
  return 'totp';
}

/** For sensitive actions: the password (if the account has one) and the one-time code (if turned on), freshly. */
export async function reauthenticate(c, user, body) {
  await limitFor(c, 'reauth', user.id, 10, 900, 'Too many attempts. Please wait 15 minutes and try again.');
  if (user.password_hash) {
    if (!(await verifyPassword(String(body.password ?? ''), user.password_hash))) {
      throw new HttpError(401, 'Your password is not right.', { field: 'password' });
    }
  }
  if (user.totp_enabled) await verifySecondFactor(c, user, body);
}
