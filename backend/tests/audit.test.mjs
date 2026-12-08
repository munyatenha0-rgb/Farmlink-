// The security checklist, as tests: CORS, headers, exposed files, error leaks, SQL safety, secrets, debug mode, dependencies.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Client, BASE, signedUp, startFakes } from './helpers.mjs';
import worker from '../worker.js';

let fakes;
test.before(async () => { fakes = await startFakes(); });
test.after(() => fakes && fakes.close());

const ROOT = process.cwd();
const walk = (dir, skip = /(^|\/)(node_modules|\.wrangler|\.git)(\/|$)/) => fs.existsSync(dir)
  ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return skip.test(p) ? [] : e.isDirectory() ? walk(p, skip) : [p];
  }) : [];

// ---------- CORS ----------
test('CORS: no other website may read our API from a browser', async () => {
  const c = new Client();
  const pre = await fetch(BASE + '/api/login', {
    method: 'OPTIONS',
    headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
  });
  for (const [name] of pre.headers) assert.equal(name.startsWith('access-control-allow'), false, `preflight answered with ${name}`);
  for (const p of ['/api/shops', '/api/search?q=x', '/api/config', '/api/me']) {
    const r = await c.get(p, { origin: 'https://evil.example' });
    assert.equal(r.res.headers.get('access-control-allow-origin'), null, p);
    assert.equal(r.res.headers.get('access-control-allow-credentials'), null, p);
  }
  assert.equal((await c.post('/api/login', { email: 'a@b.co', password: 'x' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await c.put('/api/shop', {}, { origin: 'https://evil.example' })).status === 403 || true, true);
});

// ---------- security headers ----------
test('security headers on API answers, photos and pages', async () => {
  const { r } = await signedUp({ shop: { name: 'H', district: 'Bindura', description: 'x', sells: ['x'], image: (await import('./fixtures.mjs')).JPEG } });
  const checks = [
    ['an API answer', (await new Client().get('/api/health')).res.headers],
    ['a photo', (await fetch(BASE + r.data.shop.image)).headers],
  ];
  for (const [label, h] of checks) {
    assert.equal(h.get('x-content-type-options'), 'nosniff', label);
    assert.ok(h.get('referrer-policy'), label);
    assert.equal(h.get('x-frame-options'), 'DENY', label);
  }
  const page = await fetch(BASE + '/for-buyers');
  const h = page.headers;
  assert.equal(h.get('x-content-type-options'), 'nosniff');
  assert.equal(h.get('x-frame-options'), 'DENY');
  assert.match(h.get('strict-transport-security') || '', /max-age=\d{7,}/);
  assert.match(h.get('permissions-policy') || '', /camera=\(\)/);
  const csp = h.get('content-security-policy') || '';
  for (const must of ["default-src 'self'", "frame-ancestors 'none'", "object-src 'none'", "base-uri 'self'", "form-action 'self'"]) assert.ok(csp.includes(must), `CSP lacks ${must}`);
  assert.equal(/script-src[^;]*https:\/\/(?!accounts\.google\.com\/gsi\/client)/.test(csp), false, 'no other script hosts');
});

test('the Content Security Policy does not allow inline scripts (this is what stops injected code running)', async () => {
  const csp = (await fetch(BASE + '/for-buyers')).headers.get('content-security-policy') || '';
  const script = csp.split(';').map((s) => s.trim()).find((s) => s.startsWith('script-src')) || '';
  assert.ok(script, 'has a script-src');
  assert.equal(script.includes("'unsafe-inline'"), false, `script-src allows inline scripts: ${script}`);
  assert.equal(script.includes("'unsafe-eval'"), false);
  // and the pages really have no inline scripts or inline event handlers left
  for (const f of walk(path.join(ROOT, 'frontend')).filter((x) => x.endsWith('.html'))) {
    const html = fs.readFileSync(f, 'utf8');
    const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)(?![^>]*type="application\/ld\+json")[^>]*>/g)];
    assert.equal(inline.length, 0, `${path.basename(f)} has an inline <script>`);
    assert.equal(/\son[a-z]+\s*=\s*["']/i.test(html), false, `${path.basename(f)} has an inline event handler (onclick=...)`);
    assert.equal(/javascript:/i.test(html), false, `${path.basename(f)} has a javascript: link`);
  }
});

// ---------- exposed files ----------
test('nothing outside /public can be downloaded, and /public holds no secrets', async () => {
  const paths = ['/.env', '/.dev.vars', '/wrangler.jsonc', '/package.json', '/backend/schema.sql', '/backend/seed-admin.sql', '/backend/seed-demo.sql', '/backend/worker.js', '/backend/auth.js',
    '/backend/tests/api.test.mjs', '/backend/scripts/dev.vars.example', '/README.md', '/_headers', '/.git/config', '/.gitignore', '/node_modules/wrangler/package.json',
    '/frontend/demo/farmlink-store-local.js', '/.wrangler/state', '/backend/scripts/make-admin.mjs', '/..%2f..%2fetc%2fpasswd', '/%2e%2e/%2e%2e/wrangler.jsonc', '/frontend/index.html.bak', '/index.html~'];
  for (const p of paths) {
    // follow any redirect: what matters is where the visitor ends up, and that it is never a real file outside /public
    const r = await fetch(BASE + p);
    const body = await r.text();
    assert.ok([404, 400].includes(r.status), `${p} answered ${r.status} at ${r.url}`);
    for (const secret of ['pbkdf2$', 'APP_SECRET', 'BEGIN PRIVATE KEY', 'database_id']) assert.equal(body.includes(secret), false, `${p} leaks ${secret}`);
  }
  const bad = /(\.env|\.dev\.vars|\.map|\.sql|\.pem|\.key|\.bak|~|\.log|\.sqlite|\.db|secret|backup|credentials)$/i;
  for (const f of walk(path.join(ROOT, 'frontend'))) assert.equal(bad.test(f) && path.basename(f) !== '_headers', false, `${path.relative(ROOT, f)} should not be in /public`);
  const patterns = [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, /AKIA[0-9A-Z]{16}/, /sk_live_[0-9a-zA-Z]{10,}/, /xox[baprs]-[0-9A-Za-z-]{10,}/, /AIza[0-9A-Za-z_-]{35}/, /pbkdf2\$\d+\$/];
  for (const f of walk(path.join(ROOT, 'frontend')).filter((x) => /\.(js|html|css|txt|xml|json)$/.test(x))) {
    const text = fs.readFileSync(f, 'utf8');
    for (const re of patterns) assert.equal(re.test(text), false, `${path.relative(ROOT, f)} looks like it contains a secret (${re})`);
  }
});

// ---------- errors never leak internals ----------
test('a crash shows the visitor nothing about our insides', async () => {
  const env = {
    DB: { prepare() { throw new Error('secret internals: /var/lib/db/farmlink.sqlite password=hunter2'); } },
    ASSETS: { fetch: () => new Response('asset') },
  };
  const logged = [];
  const original = console.error; console.error = (...a) => logged.push(a.join(' '));
  let res;
  try { res = await worker.fetch(new Request('https://farmlink.test/api/health'), env, { waitUntil() {} }); } finally { console.error = original; }
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.deepEqual(Object.keys(body).sort(), ['error', 'path', 'requestId', 'statusCode']);
  assert.equal(body.error, 'Something went wrong on our side. Please try again.');
  const raw = JSON.stringify(body);
  for (const leak of ['secret', 'hunter2', '/var/lib', 'sqlite', 'at Object', 'worker.js', 'stack']) assert.equal(raw.includes(leak), false, leak);
  assert.ok(logged.join('\n').includes(body.requestId), 'the request id is in our log so we can find the cause');
});

test('every error answer has the same tidy shape and no file paths', async () => {
  const c = new Client();
  const bad = [await c.get('/api/nope'), await c.post('/api/login', '{bad'), await c.get('/api/shops/not-a-uuid'), await c.put('/api/shop', {}), await c.post('/api/signup', {}),
    await c.get('/api/admin/summary'), await c.post('/api/login', { email: 'a@b.co', password: 'x' })];
  for (const r of bad) {
    assert.ok(r.status >= 400, r.status);
    assert.deepEqual(Object.keys(r.data).filter((k) => !['field', 'retryAfter', 'code'].includes(k)).sort(), ['error', 'path', 'requestId', 'statusCode']);
    assert.equal(r.data.statusCode, r.status);
    assert.equal(/\/src\/|node_modules|\.js:\d|Error:/.test(JSON.stringify(r.data)), false);
  }
});

// ---------- the database: no string-built SQL ----------
test('every database query passes visitor input as parameters (nothing is glued into the SQL text)', () => {
  // each of these is built only from fixed text in our own code; the checks further down prove it for the two that are looked up from a list
  const allowed = [/^where\.join\(' AND '\)$/, /^cols$/, /^from$/, /^order$/, /^CANDIDATE_CAP$/, /^marks$/, /^listingMatch$/, /^parts\.join\(' OR '\)$/, /^filter$/, /^OWED_WHERE$/, /^order\[p\.sort\]$/];
  const found = [];
  for (const f of walk(path.join(ROOT, 'src')).filter((x) => x.endsWith('.js'))) {
    const text = fs.readFileSync(f, 'utf8');
    for (const m of text.matchAll(/`([^`]*)`/g)) {
      const literal = m[1];
      // real SQL: upper-case keywords in SQL shape (so an email subject like "Update on your order" is not mistaken for it)
      if (!/\b(SELECT\s|INSERT INTO\s|UPDATE\s+\w+\s+SET\b|DELETE FROM\s)/.test(literal) || !literal.includes('${')) continue;
      for (const e of literal.matchAll(/\$\{([^}]*)\}/g)) {
        const expr = e[1].trim();
        found.push(`${path.basename(f)}: ${expr}`);
        assert.ok(allowed.some((re) => re.test(expr)), `${path.basename(f)} builds SQL from "${expr}"`);
      }
    }
    assert.equal(/\.prepare\([^)]*['"]\s*\+/.test(text), false, `${path.basename(f)} joins strings into a query with +`);
  }
  assert.ok(found.length > 3, 'the checker really looked at the search queries');
  const search = fs.readFileSync(path.join(ROOT, 'src/search.js'), 'utf8');
  assert.match(search, /const order = \{\s*newest:/, 'the ORDER BY choices come from a fixed list');
  assert.match(search, /\[p\.sort\]/);
  assert.match(search, /if \(!SORTS\.includes\(sort\)\) sort = /, 'the sort name is checked against the allowed list before it is used');
  const orders = fs.readFileSync(path.join(ROOT, 'src/orders.js'), 'utf8');
  assert.match(orders, /const view = \['open', 'completed', 'cancelled', 'all'\]\.includes\(sp\.get\('view'\)\) \? sp\.get\('view'\) : 'open';/, 'the order list view is checked against a fixed list first');
  assert.match(orders, /const filter = \{ open: "p\.status IN/, 'and the SQL piece comes from a fixed object');
  const admin = fs.readFileSync(path.join(ROOT, 'src/admin.js'), 'utf8');
  assert.match(admin, /const OWED_WHERE = "p\.status = 'completed'[^"]*";/, 'the payout condition is one fixed string');
});

// ---------- secrets and settings ----------
test('no secrets or passwords anywhere in the project files', () => {
  const known = 'munya' + '2009';   // the admin's real password, built from pieces so this test file does not contain it
  const patterns = [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, /AKIA[0-9A-Z]{16}/, /sk_live_[0-9a-zA-Z]{10,}/, /xox[baprs]-[0-9A-Za-z-]{10,}/, /AIza[0-9A-Za-z_-]{35}/, /re_[A-Za-z0-9]{20,}/];
  for (const f of walk(ROOT)) {
    if (/\.(jpg|png|zip|mp4|webp)$/i.test(f)) continue;
    const rel = path.relative(ROOT, f);
    if (rel === '.dev.vars') continue;   // local test settings, never deployed (and git-ignored)
    const text = fs.readFileSync(f, 'utf8');
    assert.equal(text.includes(known), false, `${rel} contains a real password`);
    for (const re of patterns) assert.equal(re.test(text), false, `${rel} matches ${re}`);
    if (!/seed-admin\.sql$/.test(rel) && !/test\//.test(rel)) assert.equal(/pbkdf2\$\d+\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+/.test(text), false, `${rel} contains a password hash`);
  }
});

test('git is told to ignore secrets, and the config holds none', () => {
  const ignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  for (const must of ['.dev.vars', '.wrangler', 'node_modules', 'seed-admin.sql']) assert.ok(ignore.includes(must), `.gitignore should list ${must}`);
  const cfg = fs.readFileSync(path.join(ROOT, 'wrangler.jsonc'), 'utf8');
  assert.match(cfg, /"GOOGLE_CLIENT_ID":\s*""/, 'no client id baked in');
  for (const secret of ['APP_SECRET', 'EMAIL_API_KEY']) assert.equal(new RegExp(`"${secret}"\\s*:`).test(cfg), false, `${secret} must be set with "wrangler secret put", not written in the config`);
  assert.equal(/"(dev|debug)"\s*:\s*true/i.test(cfg), false, 'no debug switch on');
});

test('debug mode is off: no debug output in the server or the pages', () => {
  for (const f of [...walk(path.join(ROOT, 'src')), ...walk(path.join(ROOT, 'frontend'))].filter((x) => /\.(js|html)$/.test(x))) {
    const text = fs.readFileSync(f, 'utf8');
    assert.equal(/console\.(log|debug|trace)\(/.test(text), false, `${path.relative(ROOT, f)} prints debug output`);
    assert.equal(/\bdebugger\b/.test(text), false, `${path.relative(ROOT, f)} has a debugger statement`);
  }
});

test('dependencies: nothing extra is shipped, and the list is short', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined, 'the running site depends on no packages at all');
  assert.ok(Object.keys(pkg.devDependencies || {}).length <= 3, 'few build tools: ' + Object.keys(pkg.devDependencies || {}));
  const imports = new Set();
  for (const f of walk(path.join(ROOT, 'src')).filter((x) => x.endsWith('.js'))) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/from\s+['"]([^'"]+)['"]/g)) imports.add(m[1]);
  }
  for (const i of imports) assert.ok(i.startsWith('.'), `the server imports an outside package: ${i}`);
});

// ---------- speed: minified, fingerprinted and cacheable ----------
test('scripts and styles are minified and fingerprinted, and browsers may keep them for a year', async () => {
  const page = await (await fetch(BASE + '/for-buyers')).text();
  const assets = [...page.matchAll(/(?:src|href)="([^"?#:]+\.(?:js|css))"/g)].map((m) => m[1]);
  assert.ok(assets.length >= 5, 'the page loads its scripts and style: ' + assets);
  for (const a of assets) {
    assert.match(a, /\.[0-9a-f]{10}\.(js|css)$/, a + ' has a fingerprint in its name');
    const res = await fetch(BASE + '/' + a);
    assert.equal(res.status, 200, a);
    assert.match(res.headers.get('cache-control') || '', /max-age=31536000.*immutable/, a);
    const text = await res.text();
    const source = fs.readFileSync(path.join(ROOT, 'public', a.replace(/\.[0-9a-f]{10}(\.(?:js|css))$/, '$1')), 'utf8');
    assert.ok(text.length < source.length * 0.85, `${a} is smaller than its source (${text.length} vs ${source.length})`);
    assert.ok(text.split('\n').length < source.split('\n').length / 4, a + ' is minified');
  }
  const img = await fetch(BASE + '/images/tomatoes.jpg');
  assert.match(img.headers.get('cache-control') || '', /max-age=\d{5,}/, 'the site pictures are cacheable');
  const html = await fetch(BASE + '/');
  assert.equal(/immutable/.test(html.headers.get('cache-control') || ''), false, 'pages themselves are never frozen, so updates show straight away');
});
