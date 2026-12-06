// Verifies a "Sign in with Google" ID token on the server. Never trust the browser's word for who someone is.
import { b64urlToBytes } from './auth.js';

const dec = new TextDecoder();
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
let cache = { keys: null, fetchedAt: 0 };

async function loadKeys(env, force = false) {
  const now = Date.now();
  if (!force && cache.keys && now - cache.fetchedAt < 3_600_000) return cache.keys;
  const url = env.GOOGLE_JWKS_URL || 'https://www.googleapis.com/oauth2/v3/certs';
  const res = await fetch(url);
  if (!res.ok) throw new Error('Could not load Google signing keys');
  const body = await res.json();
  cache = { keys: body.keys || [], fetchedAt: now };
  return cache.keys;
}

function parseJson(bytes) {
  return JSON.parse(dec.decode(bytes));
}

/** Returns { sub, email, name, picture } or throws an Error with a safe message. */
export async function verifyGoogleIdToken(env, token) {
  if (!env.GOOGLE_CLIENT_ID) throw new Error('Google sign-in is not set up on this site yet.');
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('Invalid Google token.');

  let header, claims;
  try {
    header = parseJson(b64urlToBytes(parts[0]));
    claims = parseJson(b64urlToBytes(parts[1]));
  } catch {
    throw new Error('Invalid Google token.');
  }
  if (header.alg !== 'RS256' || !header.kid) throw new Error('Invalid Google token.');

  let jwk = (await loadKeys(env)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await loadKeys(env, true)).find((k) => k.kid === header.kid); // Google rotates keys
  if (!jwk) throw new Error('Invalid Google token.');

  const key = await crypto.subtle.importKey(
    'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']
  );
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5', key, b64urlToBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  );
  if (!valid) throw new Error('Invalid Google token.');

  const now = Math.floor(Date.now() / 1000);
  if (!ISSUERS.includes(claims.iss)) throw new Error('Invalid Google token.');
  if (claims.aud !== env.GOOGLE_CLIENT_ID) throw new Error('This Google token was issued for a different site.');
  if (typeof claims.exp !== 'number' || claims.exp < now - 30) throw new Error('Your Google sign-in expired. Please try again.');
  if (!claims.sub || !claims.email) throw new Error('Invalid Google token.');
  if (claims.email_verified !== true && claims.email_verified !== 'true') {
    throw new Error("That Google account's email isn't verified.");
  }
  return {
    sub: String(claims.sub),
    email: String(claims.email).toLowerCase(),
    name: claims.name ? String(claims.name) : '',
    picture: typeof claims.picture === 'string' && claims.picture.startsWith('https://') ? claims.picture : '',
  };
}
