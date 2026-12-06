// Passwords, sessions and rate limiting.

const enc = new TextEncoder();

export const SESSION_COOKIE = 'fl_session';
export const SESSION_SECONDS = 60 * 60 * 24 * 30; // 30 days

export function b64encode(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
export function b64decode(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function b64urlToBytes(str) {
  let s = str.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return b64decode(s);
}

export function randomToken(bytes = 32) {
  const raw = new Uint8Array(bytes);
  crypto.getRandomValues(raw);
  return b64encode(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function derive(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return new Uint8Array(bits);
}

function iterationsFrom(env) {
  const n = parseInt(env.PBKDF2_ITERATIONS || '100000', 10);
  return Number.isFinite(n) && n >= 1000 ? Math.min(n, 100000) : 100000; // 100,000 is the most Workers allow
}

/** Stored as "pbkdf2$<iterations>$<salt>$<hash>" so the cost can change later without breaking old accounts. */
export async function hashPassword(password, env) {
  const iterations = iterationsFrom(env);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derive(password, salt, iterations);
  return `pbkdf2$${iterations}$${b64encode(salt)}$${b64encode(hash)}`;
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = parseInt(parts[1], 10);
  if (!Number.isFinite(iterations) || iterations < 1000 || iterations > 100000) return false;
  const expected = b64decode(parts[3]);
  const actual = await derive(password, b64decode(parts[2]), iterations);
  return timingSafeEqual(actual, expected);
}

/** Burn the same time as a real check, so "no such account" and "wrong password" take equally long. */
export async function fakePasswordCheck(password, env) {
  await derive(password, new Uint8Array(16), iterationsFrom(env));
}

export async function createSessionStatement(env, userId, now) {
  const token = randomToken(32);
  const statement = env.DB.prepare(
    'INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)'
  ).bind(await sha256Hex(token), userId, now + SESSION_SECONDS, now);
  return { token, statement };
}

export async function userFromSession(env, token, now) {
  if (!token) return null;
  const hash = await sha256Hex(token);
  return env.DB.prepare(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`
  ).bind(hash, now).first();
}

export async function destroySession(env, token) {
  if (!token) return;
  await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256Hex(token)).run();
}

/**
 * Fixed-window counter. Returns { allowed, retryAfter } once `limit` hits in `windowSeconds` have been used.
 * The key is hashed so no raw IP address or email is kept in the database.
 */
export async function rateLimit(env, name, identity, limit, windowSeconds, now) {
  const key = `${name}:${await sha256Hex(String(identity))}`;
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (key, window_start, count) VALUES (?1, ?2, 1)
     ON CONFLICT(key) DO UPDATE SET
       count        = CASE WHEN ?2 - window_start >= ?3 THEN 1 ELSE count + 1 END,
       window_start = CASE WHEN ?2 - window_start >= ?3 THEN ?2 ELSE window_start END
     RETURNING count, window_start`
  ).bind(key, now, windowSeconds).first();
  if (Math.random() < 0.02) {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM rate_limits WHERE window_start < ?').bind(now - 86400),
      env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now),
      env.DB.prepare('DELETE FROM login_challenges WHERE expires_at < ?').bind(now),
      env.DB.prepare('DELETE FROM email_tokens WHERE expires_at < ?').bind(now),
    ]);
  }
  return { allowed: row.count <= limit, retryAfter: Math.max(1, row.window_start + windowSeconds - now) };
}
