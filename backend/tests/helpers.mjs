// Shared by the test files: a tiny HTTP client with cookies, fake Google + fake email services, and sample data.
import crypto from 'node:crypto';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { totp, base32Decode } from '../totp.js';

export const BASE = process.env.BASE_URL || 'http://localhost:8787';
export const RUN = crypto.randomBytes(3).toString('hex');
let ipCounter = 0;
export const nextIp = () => `10.${(Date.now() >> 8) % 250}.${Math.floor(Math.random() * 250)}.${++ipCounter}`;

export class Client {
  constructor(ip = nextIp()) { this.cookie = ''; this.ip = ip; }
  async call(method, path, body, headers = {}) {
    const init = { method, headers: { 'cf-connecting-ip': this.ip, ...headers } };
    if (this.cookie) init.headers.cookie = this.cookie;
    if (body !== undefined) {
      init.headers['content-type'] = init.headers['content-type'] || 'application/json';
      init.body = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const res = await fetch(BASE + path, { ...init, redirect: 'manual' });
    const set = res.headers.get('set-cookie');
    if (set) { const pair = set.split(';')[0]; this.cookie = pair.endsWith('=') ? '' : pair; }
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') ? await res.json() : null;
    return { status: res.status, data, res, setCookie: set };
  }
  get(p, h) { return this.call('GET', p, undefined, h); }
  fresh(p) { return this.call('GET', p, undefined, { 'cache-control': 'no-cache' }); }   // skip the edge cache
  post(p, b, h) { return this.call('POST', p, b, h); }
  put(p, b) { return this.call('PUT', p, b); }
  del(p, b) { return this.call('DELETE', p, b); }
}

export const email = (tag) => `${tag}.${RUN}.${Math.random().toString(36).slice(2, 6)}@example.com`;
export const goodListing = (extra = {}) => ({ name: 'Tomatoes', category: 'vegetables', price: '5', unit: 'per kg', qty: '20', description: 'Fresh.', ...extra });
export const goodSignup = (extra = {}) => ({
  name: 'Tendai Moyo', email: email('farmer'), phone: '077 123 4567', password: 'correct-horse-9',
  acceptTerms: true,
  shop: { name: 'Moyo Farm', district: 'Bindura', description: 'Vegetables and goats.', sells: ['Tomatoes', 'Goats'] },
  listings: [goodListing()],
  ...extra,
});

// ---------- fake Google and fake email provider, so the real checks run with no internet ----------
export const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const good = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...good.publicKey.export({ format: 'jwk' }), kid: 'test-key-1', alg: 'RS256', use: 'sig' };
const b64u = (b) => Buffer.from(b).toString('base64url');
export function idToken(claims = {}, { forged = false, kid = 'test-key-1' } = {}) {
  const head = b64u(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const body = b64u(JSON.stringify({
    iss: 'https://accounts.google.com', aud: CLIENT_ID, sub: 'g-' + crypto.randomBytes(5).toString('hex'),
    email: email('g'), email_verified: true, name: 'Tendai Mukúrú', picture: 'https://lh3.googleusercontent.com/a/x',
    iat: now, exp: now + 3600, ...claims,
  }));
  const key = forged ? other.privateKey : good.privateKey;
  return `${head}.${body}.${b64u(crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key))}`;
}
export { b64u };

const outbox = [];
export function startFakes(port = 8799) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/jwks') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ keys: [jwk] })); }
    if (u.pathname === '/email' && req.method === 'POST') {
      let raw = '';
      req.on('data', (d) => { raw += d; });
      req.on('end', () => {
        try { const m = JSON.parse(raw); outbox.push({ ...m, auth: req.headers.authorization, at: Date.now() }); } catch { /* ignore */ }
        res.setHeader('content-type', 'application/json'); res.end('{"id":"fake"}');
      });
      return;
    }
    if (u.pathname === '/outbox') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(outbox)); }
    if (u.pathname === '/mint') {   // standalone mode (browser tests): mint a signed Google token on request
      const q = u.searchParams;
      res.setHeader('content-type', 'text/plain');
      return res.end(idToken({ email: q.get('email'), name: q.get('name') || 'Tendai Mukúrú', ...(q.get('aud') ? { aud: q.get('aud') } : {}), ...(q.get('unverified') ? { email_verified: false } : {}) }, { forged: !!q.get('forged') }));
    }
    res.statusCode = 404; res.end();
  });
  return new Promise((ok) => server.listen(port, () => ok(server)));
}

/** The newest email sent to an address, from the fake provider. */
export async function lastEmailTo(address, tries = 20) {
  for (let i = 0; i < tries; i++) {
    const found = [...outbox].reverse().find((m) => (m.to || []).includes(address));
    if (found) return found;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}
export const linkToken = (message) => new URL(message.text.match(/https?:\/\/\S+/)[0]).searchParams.get('token');

// ---------- helpers that do the common multi-step things ----------
export async function signedUp(extra = {}, { verify = true } = {}) {
  const c = new Client();
  const body = goodSignup(extra);
  const r = await c.post('/api/signup', body);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  if (verify && !r.data.user.emailVerified) {
    const mail = await lastEmailTo(body.email);
    assert.ok(mail, 'a verification email should have been sent');
    assert.equal((await new Client().post('/api/email/verify', { token: linkToken(mail) })).status, 200);
  }
  return { c, body, r };
}

/** Current 6-digit code for a secret in the app's base32 form. */
export const codeFor = (secretBase32, offsetSteps = 0) => totp(base32Decode(secretBase32), Math.floor(Date.now() / 1000) + offsetSteps * 30);

/** Turn two-step verification on for a logged-in client. Returns { secret, recoveryCodes }. */
export async function enableTwoFactor(c) {
  const setup = await c.post('/api/2fa/setup', {});
  assert.equal(setup.status, 200, JSON.stringify(setup.data));
  // use the PREVIOUS 30-second code to switch it on, so the current one is still unused (a code can only be used once)
  const enabled = await c.post('/api/2fa/enable', { code: await codeFor(setup.data.secret, -1) });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.data));
  return { secret: setup.data.secret, recoveryCodes: enabled.data.recoveryCodes };
}

/** Run SQL against the local test database (needs wrangler installed; set PERSIST_TO if your dev server uses --persist-to). */
export function sql(command) {
  const args = ['wrangler', 'd1', 'execute', 'farmlink', '--local', '--json', '--command', command];
  if (process.env.PERSIST_TO) args.splice(5, 0, '--persist-to', process.env.PERSIST_TO);
  const bin = process.env.WRANGLER_BIN;
  const r = bin ? spawnSync(bin, args.slice(1), { cwd: process.cwd(), encoding: 'utf8' }) : spawnSync('npx', args, { cwd: process.cwd(), encoding: 'utf8' });
  try { return JSON.parse(r.stdout)[0].results; } catch { throw new Error('SQL failed: ' + r.stdout + r.stderr); }
}
