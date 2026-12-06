// Accounts: sign-up, log-in (with one-time codes), Google, passwords, email verification, deleting an account.
import { HttpError, json, readJson, getCookie } from './http.js';
import {
  SESSION_COOKIE, randomToken, sha256Hex, hashPassword, verifyPassword, fakePasswordCheck,
  createSessionStatement, destroySession,
} from './auth.js';
import { verifyGoogleIdToken } from './google.js';
import * as v from './validate.js';
import { userOut } from './serialize.js';
import {
  limitFor, currentUser, requireUser, accountFor, sessionHeaders, clearSessionHeaders, sessionResponse,
  requireSecret, verifySecondFactor, reauthenticate, revokeOtherSessions,
} from './ctx.js';
import { generateSecret, base32Encode, otpauthUrl, encryptSecret, generateRecoveryCodes, hmacHex, normalizeRecoveryCode } from './totp.js';
import { emailConfigured, sendEmail, siteUrl, verifyMessage, resetMessage } from './email.js';
import { imageInsertStatement, r2Put, r2Delete, r2IdsOwnedBy } from './storage.js';

// ---------- small public routes ----------
export const config = async (c) => json({
  googleClientId: c.env.GOOGLE_CLIENT_ID || '',
  emailVerification: emailConfigured(c.env),
  twoFactor: !!(c.env.APP_SECRET && String(c.env.APP_SECRET).length >= 16),
});

export async function health(c) {
  const row = await c.env.DB.prepare('SELECT 1 AS ok').first();
  return json({ ok: row.ok === 1 });
}

export async function emailAvailable(c) {
  await limitFor(c, 'emailcheck', c.ip, 30, 900);
  const address = v.email(c.url.searchParams.get('email'));
  const row = await c.env.DB.prepare('SELECT 1 FROM users WHERE email = ?').bind(address).first();
  return json({ available: !row });
}

// ---------- email links (verify an address, reset a password) ----------
async function newEmailToken(c, userId, kind, ttlSeconds) {
  const token = randomToken(32);
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM email_tokens WHERE user_id = ? AND kind = ?').bind(userId, kind),
    c.env.DB.prepare('INSERT INTO email_tokens (token_hash, user_id, kind, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(await sha256Hex(token), userId, kind, c.now + ttlSeconds, c.now),
  ]);
  return token;
}
async function takeEmailToken(c, token, kind) {
  const row = await c.env.DB.prepare('DELETE FROM email_tokens WHERE token_hash = ? AND kind = ? AND expires_at > ? RETURNING user_id')
    .bind(await sha256Hex(String(token ?? '')), kind, c.now).first();
  return row ? row.user_id : null;
}
async function sendVerification(c, user) {
  const token = await newEmailToken(c, user.id, 'verify', 86400);
  return sendEmail(c.env, { to: user.email, ...verifyMessage(user.name, `${siteUrl(c.env, c.url)}/verify-email?token=${token}`) });
}

export async function verifyEmail(c) {
  await limitFor(c, 'verify', c.ip, 20, 900);
  const body = await readJson(c.request, 2_000);
  const userId = await takeEmailToken(c, body.token, 'verify');
  if (!userId) throw new HttpError(400, 'This link has expired or was already used. Log in and ask for a new one.');
  await c.env.DB.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').bind(userId).run();
  return json({ ok: true });
}

export async function resendVerification(c) {
  const user = await requireUser(c);
  if (user.email_verified) return json({ ok: true, alreadyVerified: true });
  if (!emailConfigured(c.env)) throw new HttpError(503, "Email isn't set up on this site yet.");
  await limitFor(c, 'resend', user.id, 3, 3600, 'You have asked for several emails already. Please check your inbox and spam folder, or try again in an hour.');
  const sent = await sendVerification(c, user);
  if (!sent.sent) throw new HttpError(502, "We couldn't send the email just now. Please try again in a few minutes.");
  return json({ ok: true });
}

export async function forgotPassword(c) {
  await limitFor(c, 'forgot-ip', c.ip, 5, 3600, 'Too many reset requests from this connection. Please try again in an hour.');
  const body = await readJson(c.request, 2_000);
  const address = String(body.email ?? '').trim().toLowerCase();
  if (address && emailConfigured(c.env)) {
    await limitFor(c, 'forgot-email', address, 3, 3600, 'Too many reset requests for this address. Please try again in an hour.');
    const user = await c.env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(address).first();
    if (user) {
      const token = await newEmailToken(c, user.id, 'reset', 3600);
      await sendEmail(c.env, { to: user.email, ...resetMessage(user.name, `${siteUrl(c.env, c.url)}/reset-password?token=${token}`) });
    }
  }
  // the same answer whether or not the address has an account, so this can't be used to find out who is registered
  return json({ ok: true });
}

export async function resetPassword(c) {
  await limitFor(c, 'reset', c.ip, 10, 900);
  const body = await readJson(c.request, 4_000);
  const next = v.password(body.password);
  const userId = await takeEmailToken(c, body.token, 'reset');
  if (!userId) throw new HttpError(400, 'This link has expired or was already used. Ask for a new one.');
  const hash = await hashPassword(next, c.env);
  await c.env.DB.batch([
    // clicking the emailed link proves they control the address
    c.env.DB.prepare('UPDATE users SET password_hash = ?, email_verified = 1 WHERE id = ?').bind(hash, userId),
    c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId), // everyone is logged out, including whoever knew the old password
    c.env.DB.prepare('DELETE FROM login_challenges WHERE user_id = ?').bind(userId),
  ]);
  return json({ ok: true });
}

// ---------- sign-up ----------
export async function signup(c) {
  await limitFor(c, 'signup', c.ip, 10, 3600, 'Too many sign-up attempts from this connection. Please try again in an hour.');
  const body = await readJson(c.request, 4_000_000);
  const { env, now } = c;

  if (body.acceptTerms !== true) {
    throw new HttpError(400, 'Please agree to the Terms of Service, End User Licence Agreement and Privacy Policy to create an account.', { field: 'acceptTerms' });
  }
  const name = v.text(body.name, 'Your name', { min: 1, max: 80 });
  const phone = v.phone(body.phone);
  const shopIn = v.shopFields(body.shop);
  const listingsRaw = Array.isArray(body.listings) ? body.listings : [];
  if (listingsRaw.length > 15) throw new HttpError(400, 'You can add up to 15 products when you sign up.');
  const listingsIn = listingsRaw.map(v.listingFields);

  let address, passwordHash = null, googleSub = null, picture = null, pendingHash = null;
  if (body.googleToken) {
    pendingHash = await sha256Hex(String(body.googleToken));
    const pending = await env.DB.prepare('SELECT * FROM pending_google WHERE token_hash = ? AND expires_at > ?').bind(pendingHash, now).first();
    if (!pending) throw new HttpError(400, 'Your Google sign-in expired. Please tap the Google button again.');
    address = pending.email; googleSub = pending.sub; picture = pending.picture || null;
  } else {
    address = v.email(body.email);
    passwordHash = await hashPassword(v.password(body.password), env);
  }

  const taken = await env.DB.prepare('SELECT 1 FROM users WHERE email = ? OR (google_sub IS NOT NULL AND google_sub = ?)').bind(address, googleSub).first();
  if (taken) throw new HttpError(409, 'An account with this email already exists. Log in instead.', { field: 'email' });

  const userId = crypto.randomUUID();
  const shopId = crypto.randomUUID();
  const imageStatements = [];
  const stored = [];
  let imageBytes = 0;
  const takeImage = (value) => {
    const img = v.parseImage(value, null);
    if (img.action !== 'new') return null;
    imageBytes += img.bytes;
    if (imageBytes > v.MAX_REQUEST_IMAGE_BYTES) throw new HttpError(413, 'Those photos are too large together. Try fewer or smaller photos.');
    const rec = { id: crypto.randomUUID(), ownerId: userId, contentType: img.contentType, base64: img.base64, bytes: img.bytes, now };
    imageStatements.push(imageInsertStatement(env, rec));
    stored.push(rec);
    return `/api/images/${rec.id}`;
  };
  const shopImage = takeImage(body.shop.image);
  const listingRows = listingsIn.map((l, i) => ({ id: crypto.randomUUID(), image: takeImage(listingsRaw[i].image), ...l }));

  const { token, statement: sessionStatement } = await createSessionStatement(env, userId, now);
  const statements = [
    env.DB.prepare('INSERT INTO users (id, email, name, phone, password_hash, google_sub, picture, email_verified, terms_accepted_at, terms_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(userId, address, name, phone, passwordHash, googleSub, picture, googleSub ? 1 : 0, now, v.TERMS_VERSION, now),
    ...imageStatements,
    env.DB.prepare('INSERT INTO shops (id, owner_id, name, district, description, sells, image_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(shopId, userId, shopIn.name, shopIn.district, shopIn.description, JSON.stringify(shopIn.sells), shopImage, now, now),
    ...listingRows.map((l) =>
      env.DB.prepare('INSERT INTO listings (id, shop_id, name, category, price, price_num, unit, qty, stock, harvest_date, organic, bulk, description, image_url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(l.id, shopId, l.name, l.category, l.price, v.priceNumber(l.price), l.unit, l.qty, l.stock, l.harvestDate, l.organic, l.bulk, l.description, l.image, now)),
    sessionStatement,
  ];
  if (pendingHash) statements.push(env.DB.prepare('DELETE FROM pending_google WHERE token_hash = ?').bind(pendingHash));

  try {
    for (const rec of stored) await r2Put(env, rec);   // photos go to storage first; the database batch below is all-or-nothing
    await env.DB.batch(statements);
  } catch (err) {
    await r2Delete(env, stored.map((r) => r.id)).catch(() => {});
    if (/UNIQUE/i.test(String(err && err.message))) throw new HttpError(409, 'An account with this email already exists. Log in instead.', { field: 'email' });
    throw err;
  }

  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
  let verificationSent = false;
  if (!user.email_verified && emailConfigured(env)) verificationSent = (await sendVerification(c, user)).sent;
  return json({ user: userOut(user), ...(await accountFor(c, userId)), verificationSent }, 201, sessionHeaders(c, token));
}

// ---------- log in ----------
async function startChallenge(c, userId) {
  const token = randomToken(32);
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM login_challenges WHERE user_id = ? OR expires_at < ?').bind(userId, c.now),
    c.env.DB.prepare('INSERT INTO login_challenges (token_hash, user_id, attempts, expires_at, created_at) VALUES (?, ?, 0, ?, ?)')
      .bind(await sha256Hex(token), userId, c.now + 300, c.now),
  ]);
  return token;
}

export async function login(c) {
  const body = await readJson(c.request, 5_000);
  const address = String(body.email ?? '').trim().toLowerCase();
  const pass = String(body.password ?? '');
  await limitFor(c, 'login-ip', c.ip, 30, 900);
  await limitFor(c, 'login-email', address, 10, 900, 'Too many log-in attempts for this account. Please wait 15 minutes.');
  if (!address || !pass || pass.length > 200) throw new HttpError(400, 'Enter your email and password.');

  const user = await c.env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(address).first();
  if (!user) {
    await fakePasswordCheck(pass, c.env);
    throw new HttpError(401, 'Incorrect email or password.');
  }
  if (!user.password_hash) throw new HttpError(401, 'This account was created with Google. Use the Google button to log in.');
  if (!(await verifyPassword(pass, user.password_hash))) throw new HttpError(401, 'Incorrect email or password.');

  if (user.totp_enabled) {
    requireSecret(c);
    // the password was right, but no session yet: the one-time code comes next
    return json({ twoFactor: true, challenge: await startChallenge(c, user.id) });
  }
  return sessionResponse(c, user);
}

export async function loginTwoFactor(c) {
  await limitFor(c, 'login2fa-ip', c.ip, 30, 900);
  const body = await readJson(c.request, 3_000);
  const hash = await sha256Hex(String(body.challenge ?? ''));
  // every guess uses up one of 5 attempts on this log-in, whether it is right or wrong
  const row = await c.env.DB.prepare(
    'UPDATE login_challenges SET attempts = attempts + 1 WHERE token_hash = ? AND attempts < 5 AND expires_at > ? RETURNING user_id'
  ).bind(hash, c.now).first();
  if (!row) throw new HttpError(401, 'This log-in has expired or had too many wrong codes. Please log in again.', { code: 'challenge_expired' });
  const user = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(row.user_id).first();
  if (!user) throw new HttpError(401, 'Please log in again.');
  await verifySecondFactor(c, user, body);
  await c.env.DB.prepare('DELETE FROM login_challenges WHERE token_hash = ?').bind(hash).run();
  return sessionResponse(c, user);
}

export async function googleAuth(c) {
  await limitFor(c, 'google', c.ip, 30, 900);
  const body = await readJson(c.request, 8_000);
  let claims;
  try {
    claims = await verifyGoogleIdToken(c.env, body.credential);
  } catch (err) {
    throw new HttpError(400, err.message || 'Google sign-in failed.');
  }

  let user = await c.env.DB.prepare('SELECT * FROM users WHERE google_sub = ? OR email = ?').bind(claims.sub, claims.email).first();
  if (user) {
    if (!user.google_sub || !user.email_verified) {
      // Same email, verified by Google: link the accounts, and the email counts as verified.
      await c.env.DB.prepare('UPDATE users SET google_sub = COALESCE(google_sub, ?), picture = COALESCE(picture, ?), email_verified = 1 WHERE id = ?')
        .bind(claims.sub, claims.picture || null, user.id).run();
      user = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
    }
    if (user.totp_enabled) {
      requireSecret(c);
      return json({ status: 'two_factor', twoFactor: true, challenge: await startChallenge(c, user.id) });
    }
    return sessionResponse(c, user, 200, { status: 'logged_in' });
  }

  const token = randomToken(32);
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM pending_google WHERE expires_at < ?').bind(c.now),
    c.env.DB.prepare('INSERT INTO pending_google (token_hash, sub, email, name, picture, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(await sha256Hex(token), claims.sub, claims.email, claims.name, claims.picture, c.now + 3600),
  ]);
  return json({ status: 'new', googleToken: token, profile: { name: claims.name, email: claims.email, picture: claims.picture } });
}

export async function logout(c) {
  await destroySession(c.env, getCookie(c.request, SESSION_COOKIE));
  return json({ ok: true }, 200, clearSessionHeaders(c));
}

export async function me(c) {
  const user = await currentUser(c);
  if (!user) return json({ user: null, shop: null, listings: [] });
  return json({ user: userOut(user), ...(await accountFor(c, user.id)) });
}

// ---------- password, two-step verification, deleting the account ----------
export async function changePassword(c) {
  const user = await requireUser(c);
  const body = await readJson(c.request, 3_000);
  await limitFor(c, 'pw-change-ip', c.ip, 20, 900);
  if (!user.password_hash) throw new HttpError(400, 'This account signs in with Google and has no password. Use "Forgot your password?" on the log-in page to add one.');
  const next = v.password(body.next);
  await reauthenticate(c, user, { ...body, password: body.current });
  if (body.next === body.current) throw new HttpError(400, 'Choose a different password from your current one.', { field: 'next' });
  await c.env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(await hashPassword(next, c.env), user.id).run();
  await revokeOtherSessions(c, user.id);
  return json({ ok: true });
}

export async function twoFactorSetup(c) {
  const user = await requireUser(c);
  const secret = requireSecret(c);
  await limitFor(c, '2fa-setup', user.id, 10, 3600);
  if (user.totp_enabled) throw new HttpError(400, 'Two-step verification is already turned on.');
  const raw = generateSecret();
  await c.env.DB.prepare('UPDATE users SET totp_secret = ?, totp_enabled = 0, totp_last_step = 0 WHERE id = ?')
    .bind(await encryptSecret(secret, raw), user.id).run();
  const secretBase32 = base32Encode(raw);
  return json({ secret: secretBase32, otpauthUrl: otpauthUrl({ secretBase32, account: user.email, issuer: 'FarmLink' }) });
}

export async function twoFactorEnable(c) {
  const user = await requireUser(c);
  const body = await readJson(c.request, 2_000);
  await limitFor(c, '2fa-enable', user.id, 10, 900, 'Too many wrong codes. Please wait 15 minutes and try again.');
  if (user.totp_enabled) throw new HttpError(400, 'Two-step verification is already turned on.');
  if (!user.totp_secret) throw new HttpError(400, 'Start the set-up first.');
  await verifySecondFactor(c, user, { code: body.code });
  const codes = generateRecoveryCodes(10);
  const secret = requireSecret(c);
  const db = c.env.DB;
  await db.batch([
    db.prepare('UPDATE users SET totp_enabled = 1 WHERE id = ?').bind(user.id),
    db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').bind(user.id),
    ...(await Promise.all(codes.map(async (code) =>
      db.prepare('INSERT INTO recovery_codes (user_id, code_hash) VALUES (?, ?)').bind(user.id, await hmacHex(secret, normalizeRecoveryCode(code)))))),
  ]);
  await revokeOtherSessions(c, user.id);
  return json({ ok: true, recoveryCodes: codes });
}

export async function twoFactorDisable(c) {
  const user = await requireUser(c);
  const body = await readJson(c.request, 3_000);
  if (!user.totp_enabled) throw new HttpError(400, 'Two-step verification is not turned on.');
  await reauthenticate(c, user, body);
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE users SET totp_enabled = 0, totp_secret = NULL, totp_last_step = 0 WHERE id = ?').bind(user.id),
    c.env.DB.prepare('DELETE FROM recovery_codes WHERE user_id = ?').bind(user.id),
  ]);
  await revokeOtherSessions(c, user.id);
  return json({ ok: true });
}

export async function newRecoveryCodes(c) {
  const user = await requireUser(c);
  const body = await readJson(c.request, 3_000);
  if (!user.totp_enabled) throw new HttpError(400, 'Turn on two-step verification first.');
  await reauthenticate(c, user, body);
  const secret = requireSecret(c);
  const codes = generateRecoveryCodes(10);
  const db = c.env.DB;
  await db.batch([
    db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').bind(user.id),
    ...(await Promise.all(codes.map(async (code) =>
      db.prepare('INSERT INTO recovery_codes (user_id, code_hash) VALUES (?, ?)').bind(user.id, await hmacHex(secret, normalizeRecoveryCode(code)))))),
  ]);
  return json({ recoveryCodes: codes });
}

export async function deleteMe(c) {
  const user = await requireUser(c);
  const body = await readJson(c.request, 3_000);
  if (body.confirm !== 'DELETE') throw new HttpError(400, 'Type DELETE to confirm.');
  await reauthenticate(c, user, body);   // a stolen log-in cookie alone can't wipe an account
  const owing = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM order_parts p JOIN shops s ON s.id = p.shop_id WHERE s.owner_id = ?
     AND (p.status IN ('new','confirmed','ready') OR (p.status = 'completed' AND p.payment_status = 'paid' AND p.payout_status = 'pending'))`
  ).bind(user.id).first();
  if (owing.n > 0) {
    throw new HttpError(409, 'You still have open orders, or earnings that have not been paid out yet. Finish or cancel your open orders and wait for your payout before deleting your account.');
  }
  const photos = await r2IdsOwnedBy(c.env, user.id);
  const db = c.env.DB;
  await db.batch([
    db.prepare('DELETE FROM posts WHERE shop_id IN (SELECT id FROM shops WHERE owner_id = ?)').bind(user.id),
    db.prepare('DELETE FROM follows WHERE shop_id IN (SELECT id FROM shops WHERE owner_id = ?)').bind(user.id),
    db.prepare('DELETE FROM listings WHERE shop_id IN (SELECT id FROM shops WHERE owner_id = ?)').bind(user.id),
    db.prepare('DELETE FROM shops WHERE owner_id = ?').bind(user.id),
    db.prepare('DELETE FROM images WHERE owner_id = ?').bind(user.id),
    db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
    db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').bind(user.id),
    db.prepare('DELETE FROM login_challenges WHERE user_id = ?').bind(user.id),
    db.prepare('DELETE FROM email_tokens WHERE user_id = ?').bind(user.id),
    db.prepare('DELETE FROM users WHERE id = ?').bind(user.id),
  ]);
  await r2Delete(c.env, photos).catch(() => {});
  return json({ ok: true }, 200, clearSessionHeaders(c));
}
