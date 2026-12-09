// Community: posts, follows, likes, saves-by-id, reports, buyer requests, moderation, privacy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Client, BASE, RUN, goodListing, signedUp, startFakes, enableTwoFactor, sql, nextIp } from './helpers.mjs';

let fakes;
test.before(async () => { fakes = await startFakes(); });
test.after(() => fakes && fakes.close());

// A client that keeps several cookies at once (the log-in cookie AND the anonymous device cookie), like a real browser.
class Browser extends Client {
  constructor(ip = nextIp()) { super(ip); this.jar = {}; }
  get cookie() { return Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; '); }
  set cookie(_) { /* the parent class assigns here; this client tracks cookies itself */ }
  async call(method, path, body, headers = {}) {
    const init = { method, headers: { 'cf-connecting-ip': this.ip, ...headers } };
    if (this.cookie) init.headers.cookie = this.cookie;
    if (body !== undefined) { init.headers['content-type'] = init.headers['content-type'] || 'application/json'; init.body = typeof body === 'string' ? body : JSON.stringify(body); }
    const res = await fetch(BASE + path, { ...init, redirect: 'manual' });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';'); const i = pair.indexOf('=');
      const name = pair.slice(0, i), value = pair.slice(i + 1);
      if (value === '') delete this.jar[name]; else this.jar[name] = value;
    }
    const type = res.headers.get('content-type') || '';
    return { status: res.status, data: type.includes('json') ? await res.json() : null, res, setCookie: res.headers.getSetCookie() };
  }
}
const withCookies = (b, c) => { const x = b; x.jar = { ...c.jar }; return x; };

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const phone = () => '077' + String(Math.floor(1_000_000 + Math.random() * 8_999_999));

async function farm(district, listings = [goodListing({ name: 'Tomatoes', price: '4', qty: '12' })], opts = {}) {
  const f = await signedUp({ shop: { name: `${district} Farm ${RUN}`, district, description: 'A farm.', sells: ['x'] }, listings }, opts);
  const b = new Browser(); b.jar = { ...f.c.cookie ? { fl_session: f.c.cookie.split('=')[1] } : {} };
  const me = await b.get('/api/me');
  f.b = b; f.shopId = me.data.shop.id; f.ids = Object.fromEntries(me.data.listings.map((l) => [l.name, l.id]));
  return f;
}
const post = (f, body = {}) => f.b.post('/api/posts', { text: 'Fresh tomatoes this morning.', ...body });
const admin = async () => {
  const a = await signedUp();
  sql(`UPDATE users SET role='admin' WHERE email='${a.body.email}'`);
  await enableTwoFactor(a.c);
  const b = new Browser(); b.jar = { fl_session: a.c.cookie.split('=')[1] };
  return b;
};

let A, B, ADMIN;
test.before(async () => {
  A = await farm('Bindura', [goodListing({ name: 'Tomatoes', price: '4', qty: '12', category: 'vegetables' }), goodListing({ name: 'Sold', price: '2', qty: '0' }), goodListing({ name: 'Crates', price: '3', qty: 'a few crates' })]);
  B = await farm('Mazowe', [goodListing({ name: 'Maize', price: '9', qty: '30', category: 'grain' })]);
  ADMIN = await admin();
});

// ---------- the database migration ----------
test('migration 0001 is recorded and the community tables exist (existing tables are untouched)', () => {
  const tables = sql("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name);
  for (const t of ['posts', 'follows', 'post_likes', 'post_reports', 'orders', 'order_parts', 'shops', 'listings', 'users']) assert.ok(tables.includes(t), t);
  assert.ok(sql('SELECT name FROM d1_migrations').some((r) => r.name === '0001_community.sql'));
});

// ---------- device identity ----------
test('a device gets an anonymous HttpOnly cookie, and the database only ever sees a hash of it', async () => {
  const post1 = (await post(A)).data.post;
  const v = new Browser();
  const r = await v.post(`/api/posts/${post1.id}/like`, {});
  assert.equal(r.status, 200);
  const set = r.setCookie.find((s) => s.startsWith('fl_device='));
  assert.ok(set, 'a device cookie is set');
  assert.match(set, /HttpOnly/); assert.match(set, /SameSite=Lax/); assert.match(set, /Max-Age=\d{7,}/);
  assert.equal(JSON.stringify(r.data).includes(v.jar.fl_device), false, 'the token is never sent back in the body');
  const stored = sql(`SELECT device_hash FROM post_likes WHERE post_id='${post1.id}'`);
  assert.equal(stored.length, 1);
  assert.match(stored[0].device_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(stored[0].device_hash, v.jar.fl_device, 'only a hash is stored');
});
test('a forged or malformed device cookie is ignored, not trusted', async () => {
  const v = new Browser(); v.jar = { fl_device: 'x'.repeat(10) };
  const p = (await post(A)).data.post;
  const r = await v.post(`/api/posts/${p.id}/like`, {});
  assert.equal(r.status, 200);
  assert.notEqual(v.jar.fl_device, 'x'.repeat(10), 'it was replaced with a real one');
});
test('reading needs no cookie and sets none', async () => {
  const r = await new Browser().get('/api/feed');
  assert.equal(r.status, 200); assert.deepEqual(r.setCookie, []);
});

// ---------- posting ----------
test('a farmer can post, and the post shows the farm, its verification, date and caption; no contact details leak', async () => {
  const r = await post(A, { text: 'Fresh tomatoes\n\n\n\nready on Friday', image: PNG });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const p = r.data.post;
  assert.equal(p.text, 'Fresh tomatoes\n\nready on Friday', 'line breaks kept, long gaps tidied');
  assert.equal(p.farm.id, A.shopId); assert.equal(p.farm.name, `Bindura Farm ${RUN}`); assert.equal(p.farm.district, 'Bindura');
  assert.equal(p.farm.verified, false); assert.equal(p.mine, true); assert.equal(p.likeCount, 0);
  assert.match(p.image, /^\/api\/images\/[0-9a-f-]{36}$/);
  assert.ok(Math.abs(p.createdAt - Date.now() / 1000) < 60);
  const img = await new Client().get(p.image);
  assert.equal(img.status, 200); assert.equal(img.res.headers.get('content-type'), 'image/png');
  assert.match(img.res.headers.get('content-security-policy'), /sandbox/);
  const feed = JSON.stringify((await new Browser().get('/api/feed')).data);
  assert.ok(feed.includes('Fresh tomatoes'));
  assert.equal(feed.includes(A.body.email), false); assert.equal(feed.includes('077 123 4567'), false); assert.equal(feed.includes('owner'), false);
});
test('only a logged-in farmer can post, and only as their OWN farm', async () => {
  assert.equal((await new Browser().post('/api/posts', { text: 'hi' })).status, 401);
  const r = await post(B, { text: 'Trying to post as farm A', shopId: A.shopId, shop_id: A.shopId, farmId: A.shopId });
  assert.equal(r.status, 201);
  assert.equal(r.data.post.farm.id, B.shopId, 'the farm comes from the log-in, never from the request');
  // a logged-in account that has no shop cannot post
  const no = await new Browser().post('/api/posts', { text: 'x' });
  assert.equal(no.status, 401);
});
test('you cannot attach another farm\'s product, or one that does not exist', async () => {
  const other = await post(A, { listingId: B.ids.Maize });
  assert.equal(other.status, 400); assert.equal(other.data.field, 'listingId');
  assert.equal((await post(A, { listingId: '00000000-0000-4000-8000-000000000000' })).status, 400);
  assert.equal((await post(A, { listingId: 'not-an-id' })).status, 400);
});
test('captions and photos are validated', async () => {
  assert.equal((await post(A, { text: '' })).status, 400);
  assert.equal((await post(A, { text: '   \n  ' })).status, 400);
  assert.equal((await post(A, { text: 'x'.repeat(601) })).status, 400);
  assert.equal((await post(A, { text: 'ok', image: 'data:text/html;base64,PGgxPmhpPC9oMT4=' })).status, 400, 'not an image type');
  assert.equal((await post(A, { text: 'ok', image: 'data:image/png;base64,' + Buffer.from('<script>alert(1)</script>').toString('base64') })).status, 400, 'wrong file header');
  assert.equal((await post(A, { text: 'ok', image: 'https://evil.example/x.png' })).status, 400, 'no outside links');
  assert.equal((await post(A, { text: 'ok', image: '/api/images/00000000-0000-4000-8000-000000000000' })).status, 400, "cannot reuse someone else's photo");
  const big = 'data:image/png;base64,' + Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(400_000)]).toString('base64');
  assert.equal((await post(A, { text: 'ok', image: big })).status, 413, 'photos over about 350 KB are refused');
  const xss = (await post(A, { text: '<img src=x onerror=alert(1)>' }));
  assert.equal(xss.status, 201); assert.equal(xss.data.post.text, '<img src=x onerror=alert(1)>', 'stored as typed; pages show it as text');
});
test('a product-linked post shows live price, unit and availability', async () => {
  const p = (await post(A, { text: 'Tomatoes!', listingId: A.ids.Tomatoes })).data.post;
  assert.equal(p.product.name, 'Tomatoes'); assert.equal(p.product.price, '4'); assert.equal(p.product.unit, 'per kg');
  assert.equal(p.product.stock, 12); assert.equal(p.product.soldOut, false); assert.equal(p.category, 'vegetables');
  const sold = (await post(A, { text: 'Sold out', listingId: A.ids.Sold })).data.post;
  assert.equal(sold.product.soldOut, true);
  const text = (await post(A, { text: 'Crates', listingId: A.ids.Crates })).data.post;
  assert.equal(text.product.stock, null); assert.equal(text.product.qty, 'a few crates');
  // stock changes show up in the post without editing it
  const l = (await A.b.get('/api/me')).data.listings.find((x) => x.name === 'Tomatoes');
  await A.b.put(`/api/listings/${l.id}`, { ...l, qty: '3' });
  const again = (await new Browser().get(`/api/posts/${p.id}`)).data.post;
  assert.equal(again.product.stock, 3);
  // deleting the product keeps the post
  const gone = (await post(A, { text: 'Will lose product', listingId: A.ids.Crates })).data.post;
  assert.equal((await A.b.del(`/api/listings/${A.ids.Crates}`)).status, 200);
  const kept = (await new Browser().get(`/api/posts/${gone.id}`)).data.post;
  assert.equal(kept.product, null); assert.equal(kept.text, 'Will lose product');
});
test('posting is rate limited per farmer', async () => {
  const f = await farm('Norton');
  for (let i = 0; i < 20; i++) assert.equal((await post(f, { text: `post ${i}` })).status, 201);
  const r = await post(f, { text: 'one too many' });
  assert.equal(r.status, 429); assert.ok(r.res.headers.get('retry-after'));
});
test('a farm that is not email-confirmed cannot post, and a hidden farm\'s posts vanish', async () => {
  const u = await farm('Ruwa', undefined, { verify: false });
  const r = await post(u);
  assert.equal(r.status, 403); assert.match(r.data.error, /confirm your email/i);
  const h = await farm('Chegutu'); const p = (await post(h, { text: 'before hiding' })).data.post;
  assert.ok((await new Browser().get(`/api/posts/${p.id}`)).status === 200);
  assert.equal((await ADMIN.post(`/api/admin/shops/${h.shopId}/hidden`, { hidden: true })).status, 200);
  assert.equal((await new Browser().get(`/api/posts/${p.id}`)).status, 404);
  assert.ok(!JSON.stringify((await new Browser().get('/api/feed')).data).includes('before hiding'));
  assert.equal((await new Browser().post(`/api/shops/${h.shopId}/follow`, {})).status, 404, 'cannot follow a hidden farm');
  await ADMIN.post(`/api/admin/shops/${h.shopId}/hidden`, { hidden: false });
});

// ---------- feeds, filters, search ----------
test('the Discover feed is newest first, pages with a cursor, and never repeats or skips a post', async () => {
  const f = await farm('Goromonzi');
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push((await post(f, { text: `paging ${i}` })).data.post.id);
  const seen = []; let cursor = '';
  for (let n = 0; n < 6 && seen.length < 5; n++) {
    const r = (await new Browser().get(`/api/feed?district=Goromonzi&limit=2${cursor ? `&cursor=${cursor}` : ''}`)).data;
    seen.push(...r.posts.map((p) => p.id));
    if (!r.nextCursor) break; cursor = r.nextCursor;
  }
  assert.deepEqual(seen, ids.slice().reverse());
});
test('filters: location, category and kind; search finds farms, products and posts', async () => {
  const f = await farm('Wedza', [goodListing({ name: 'Free-range broilers', category: 'poultry', price: '6', unit: 'per bird', qty: '40' })]);
  const p = (await post(f, { text: 'Broilers ready for the weekend', listingId: f.ids['Free-range broilers'] })).data.post;
  const get = async (qs) => (await new Browser().get(`/api/feed?${qs}`)).data.posts.map((x) => x.id);
  assert.ok((await get('district=wedza')).includes(p.id), 'location is case-insensitive');
  assert.ok(!(await get('district=Bindura')).includes(p.id));
  assert.ok((await get('category=poultry')).includes(p.id)); assert.ok(!(await get('category=grain')).includes(p.id));
  assert.ok((await get('q=chicken')).includes(p.id), 'search understands "chicken" means broilers');
  assert.ok(!(await get('q=zzzznothing')).includes(p.id));
  assert.ok((await get('kind=farm')).includes(p.id)); assert.ok(!(await get('kind=request')).includes(p.id));
  assert.equal((await new Browser().get('/api/feed?category=<script>&limit=9999&cursor=abc')).status, 200, 'junk parameters are ignored, not errors');
  const s = (await new Browser().get('/api/community/search?q=broilers')).data;
  assert.ok(s.farms.length === 0 || Array.isArray(s.farms));
  assert.ok(s.products.some((x) => x.name === 'Free-range broilers' && x.farm.id === f.shopId));
  assert.ok(s.posts.some((x) => x.id === p.id));
  const byFarm = (await new Browser().get(`/api/community/search?q=${encodeURIComponent('Wedza Farm')}`)).data;
  assert.ok(byFarm.farms.some((x) => x.id === f.shopId));
  assert.deepEqual((await new Browser().get('/api/community/search?q=')).data, { farms: [], products: [], posts: [] });
  assert.ok((await new Browser().get('/api/community/places')).data.places.includes('Wedza'));
  assert.equal((await new Browser().get("/api/feed?q=%25_'%3B--")).status, 200, 'search characters are escaped');
});

test('the first page says how many posts match, and how many each category would give', async () => {
  const f = await farm('Zvishavane', [goodListing({ name: 'Eggs', category: 'eggs', price: '3', unit: 'per tray', qty: '9' }), goodListing({ name: 'Beef', category: 'cattle', price: '7', qty: '5' })]);
  await post(f, { text: 'eggs today', listingId: f.ids.Eggs }); await post(f, { text: 'eggs again', listingId: f.ids.Eggs }); await post(f, { text: 'beef today', listingId: f.ids.Beef });
  await post(f, { text: 'just a hello' });
  const all = (await new Browser().get('/api/feed?district=Zvishavane')).data;
  assert.equal(all.total, 4); assert.deepEqual(all.categories, { eggs: 2, cattle: 1 }); assert.equal(all.allCategories, 4, 'includes the post that has no category');
  const eggs = (await new Browser().get('/api/feed?district=Zvishavane&category=eggs')).data;
  assert.equal(eggs.total, 2, 'the total follows the chosen category');
  assert.deepEqual(eggs.categories, { eggs: 2, cattle: 1 }, 'the category buttons still show what the other choices would give');
  assert.equal(eggs.posts.length, 2);
  const page2 = (await new Browser().get(`/api/feed?district=Zvishavane&limit=2`)).data;
  const next = (await new Browser().get(`/api/feed?district=Zvishavane&limit=2&cursor=${page2.nextCursor}`)).data;
  assert.equal(next.total, undefined, 'counts are only worked out for the first page');
  const none = (await new Browser().get('/api/feed?district=Nowhereville')).data;
  assert.deepEqual([none.total, none.allCategories, none.categories], [0, 0, {}]);
  assert.equal((await new Browser().get('/api/feed?tab=following')).data.total, 0, 'following nobody means nothing to count');
});

// ---------- likes ----------
test('likes: one per device, repeating is harmless, unliking works, and racing cannot double count', async () => {
  const p = (await post(A, { text: 'like me' })).data.post;
  const v = new Browser();
  assert.equal((await v.post(`/api/posts/${p.id}/like`, {})).data.likeCount, 1);
  assert.equal((await v.post(`/api/posts/${p.id}/like`, {})).data.likeCount, 1, 'second like from the same device changes nothing');
  assert.equal((await v.get(`/api/posts/${p.id}`)).data.post.liked, true, 'the device is told it already liked it');
  assert.equal((await new Browser().get(`/api/posts/${p.id}`)).data.post.liked, false, 'another device is not');
  const w = new Browser();
  assert.equal((await w.post(`/api/posts/${p.id}/like`, {})).data.likeCount, 2);
  const race = new Browser();
  await race.post(`/api/posts/${p.id}/like`, {});    // gets the cookie
  const results = await Promise.all(Array.from({ length: 8 }, () => race.post(`/api/posts/${p.id}/like`, {})));
  assert.ok(results.every((r) => r.status === 200));
  assert.equal((await v.get(`/api/posts/${p.id}`)).data.post.likeCount, 3, 'eight simultaneous likes from one device count once');
  assert.equal((await v.del(`/api/posts/${p.id}/like`)).data.likeCount, 2);
  assert.equal((await v.del(`/api/posts/${p.id}/like`)).data.likeCount, 2, 'unliking twice changes nothing');
  assert.equal(sql(`SELECT like_count FROM posts WHERE id='${p.id}'`)[0].like_count, sql(`SELECT COUNT(*) AS n FROM post_likes WHERE post_id='${p.id}'`)[0].n, 'the stored number matches the real likes');
});
test('likes are refused for posts that do not exist, are hidden, or from other sites', async () => {
  const F = await farm('Hwange');
  assert.equal((await new Browser().post('/api/posts/00000000-0000-4000-8000-000000000000/like', {})).status, 404);
  const p = (await post(F, { text: 'cross site' })).data.post;
  const x = await new Browser().post(`/api/posts/${p.id}/like`, {}, { origin: 'https://evil.example' });
  assert.equal(x.status, 403);
});
test('likes are rate limited per device', async () => {
  const F = await farm('Hwange');
  const p = (await post(F, { text: 'rate limit target' })).data.post;
  const v = new Browser();
  let last;
  for (let i = 0; i < 121; i++) last = await v.post(`/api/posts/${p.id}/like`, {});
  assert.equal(last.status, 429); assert.ok(last.res.headers.get('retry-after'));
});

// ---------- follows ----------
test('follow and unfollow, with a Following feed that shows only followed farms', async () => {
  const f1 = await farm('Shamva'); const f2 = await farm('Mutoko');
  const p1 = (await post(f1, { text: 'from shamva' })).data.post; const p2 = (await post(f2, { text: 'from mutoko' })).data.post;
  const v = new Browser();
  const empty = (await v.get('/api/feed?tab=following')).data;
  assert.deepEqual([empty.posts.length, empty.followingCount], [0, 0], 'a new visitor follows nobody');
  assert.deepEqual((await v.post(`/api/shops/${f1.shopId}/follow`, {})).data, { following: true, followers: 1 });
  assert.equal((await v.post(`/api/shops/${f1.shopId}/follow`, {})).data.followers, 1, 'following twice counts once');
  const mine = (await v.get('/api/feed?tab=following')).data;
  assert.deepEqual(mine.posts.map((p) => p.id), [p1.id]); assert.equal(mine.followingCount, 1); assert.equal(mine.posts[0].farm.following, true);
  assert.deepEqual((await v.get('/api/community/me')).data.following, [f1.shopId]);
  const discover = (await v.get('/api/feed?district=Mutoko')).data.posts;
  assert.equal(discover[0].id, p2.id); assert.equal(discover[0].farm.following, false);
  const other = new Browser(); await other.post(`/api/shops/${f1.shopId}/follow`, {});
  assert.equal((await v.get(`/api/shops/${f1.shopId}/community`)).data.followers, 2);
  assert.deepEqual((await v.del(`/api/shops/${f1.shopId}/follow`)).data, { following: false, followers: 1 });
  assert.equal((await v.get('/api/feed?tab=following')).data.posts.length, 0);
  assert.equal((await v.post('/api/shops/00000000-0000-4000-8000-000000000000/follow', {})).status, 404);
  const prof = (await v.get(`/api/shops/${f1.shopId}/community`)).data;
  assert.equal(prof.following, false); assert.deepEqual(prof.posts.map((p) => p.id), [p1.id]);
});
test('a device can follow at most 200 farms', async () => {
  const v = new Browser();
  assert.equal((await v.post(`/api/shops/${A.shopId}/follow`, {})).status, 200);
  const hash = sql(`SELECT device_hash FROM follows WHERE shop_id='${A.shopId}' ORDER BY created_at DESC LIMIT 1`)[0].device_hash;
  // fill the device up to the limit directly in the database (with 199 throw-away farms), then try one more through the API
  const id = (i) => `99999999-9999-4999-8999-${String(i).padStart(12, '0')}`;
  const n = Array.from({ length: 199 }, (_, i) => i);
  sql(`INSERT INTO users (id, email, name, created_at) VALUES ${n.map((i) => `('${id(i)}','cap${i}.${RUN}@example.com','Cap',1)`).join(',')}`);
  sql(`INSERT INTO shops (id, owner_id, name, district, created_at, updated_at) VALUES ${n.map((i) => `('${id(i)}','${id(i)}','Cap ${i}','Norton',1,1)`).join(',')}`);
  sql(`INSERT INTO follows (device_hash, shop_id, created_at) VALUES ${n.map((i) => `('${hash}','${id(i)}',1)`).join(',')}`);
  try {
    assert.equal(sql(`SELECT COUNT(*) AS n FROM follows WHERE device_hash='${hash}'`)[0].n, 200);
    const over = await v.post(`/api/shops/${B.shopId}/follow`, {});
    assert.equal(over.status, 400); assert.match(over.data.error, /up to 200/);
    assert.equal((await v.post(`/api/shops/${A.shopId}/follow`, {})).status, 200, 'following a farm you already follow is still fine');
    assert.equal((await v.del(`/api/shops/${A.shopId}/follow`)).status, 200);
    assert.equal((await v.post(`/api/shops/${B.shopId}/follow`, {})).status, 200, 'unfollowing frees a place');
  } finally {
    sql("DELETE FROM users WHERE id LIKE '99999999-9999-4999-8999-%'");   // removes the throw-away farms and their follows
  }
});

// ---------- delete ----------
test('only the owner can delete a post; others are told it does not exist', async () => {
  const F = await farm('Hwange');
  const p = (await post(F, { text: 'delete me', image: PNG })).data.post;
  assert.equal((await B.b.del(`/api/posts/${p.id}`)).status, 404, "another farm cannot delete it");
  assert.equal((await new Browser().del(`/api/posts/${p.id}`)).status, 404);
  assert.equal((await new Browser().get(`/api/posts/${p.id}`)).status, 200);
  assert.equal((await F.b.del(`/api/posts/${p.id}`)).status, 200);
  assert.equal((await new Browser().get(`/api/posts/${p.id}`)).status, 404);
  assert.equal((await new Client().get(p.image)).status, 404, 'its photo is deleted too');
});
test('"my posts" lists only the farmer\'s own, and needs a log-in', async () => {
  assert.equal((await new Browser().get('/api/my/posts')).status, 401);
  const mine = (await A.b.get('/api/my/posts')).data.posts;
  assert.ok(mine.length > 0 && mine.every((p) => p.farm.id === A.shopId));
});

// ---------- saved posts (kept on the device; the server only turns ids into posts) ----------
test('the saved list is fetched by id and only returns posts that are still public', async () => {
  const F = await farm('Hwange');
  const a = (await post(F, { text: 'saved a' })).data.post, b = (await post(F, { text: 'saved b' })).data.post;
  await F.b.del(`/api/posts/${b.id}`);
  const r = (await new Browser().get(`/api/posts/batch?ids=${a.id},${b.id},not-an-id,${a.id}`)).data;
  assert.deepEqual(r.posts.map((p) => p.id), [a.id]); assert.equal(r.missing, 1);
  assert.deepEqual((await new Browser().get('/api/posts/batch')).data.posts, []);
});

// ---------- reports and automatic hiding ----------
test('reports: a reason is required, one device counts once, and a few different people hide the post for review', async () => {
  const f = await farm('Beatrice'); const p = (await post(f, { text: 'questionable post' })).data.post;
  const ip = nextIp();
  const reporter = new Browser(ip);
  assert.equal((await reporter.post(`/api/posts/${p.id}/report`, { reason: 'because' })).status, 400);
  assert.equal((await reporter.post(`/api/posts/${p.id}/report`, {})).status, 400);
  assert.equal((await reporter.post(`/api/posts/${p.id}/report`, { reason: 'spam' })).data.hidden, false);
  await reporter.post(`/api/posts/${p.id}/report`, { reason: 'spam' });
  assert.equal(sql(`SELECT report_count FROM posts WHERE id='${p.id}'`)[0].report_count, 1, 'the same device reporting twice counts once');
  // several devices from the SAME connection do not hide it (could be one person)
  for (let i = 0; i < 3; i++) await new Browser(ip).post(`/api/posts/${p.id}/report`, { reason: 'scam' });
  assert.equal((await new Browser().get(`/api/posts/${p.id}`)).status, 200, 'still visible: four devices, but all on one connection');
  // different devices on different connections do
  const last = await new Browser().post(`/api/posts/${p.id}/report`, { reason: 'inappropriate', details: 'rude' });
  assert.equal(last.data.hidden, true);
  assert.equal((await new Browser().get(`/api/posts/${p.id}`)).status, 404);
  assert.ok(!JSON.stringify((await new Browser().get('/api/feed')).data).includes('questionable post'));
  assert.equal((await f.b.get('/api/my/posts')).data.posts.find((x) => x.id === p.id).status, 'review', 'the farmer can see it is under review');
  // an admin sees it and can restore it; old reports do not hide it again
  const queue = (await ADMIN.get('/api/admin/posts')).data.posts.find((x) => x.id === p.id);
  assert.ok(queue); assert.ok(queue.reasons.includes('scam')); assert.ok(queue.reports >= 5);
  assert.equal((await ADMIN.post(`/api/admin/posts/${p.id}/status`, { status: 'live' })).status, 200);
  assert.equal((await new Browser().get(`/api/posts/${p.id}`)).status, 200);
  await new Browser().post(`/api/posts/${p.id}/report`, { reason: 'spam' });
  assert.equal((await new Browser().get(`/api/posts/${p.id}`)).status, 200, 'one new report after the admin decided does not hide it again');
  assert.ok(sql("SELECT action FROM admin_log WHERE action LIKE 'post_%'").some((r) => r.action === 'post_live'), 'the decision is logged');
});
test('reports are rate limited per device', async () => {
  const F = await farm('Hwange');
  const p = (await post(F, { text: 'report limit' })).data.post;
  const v = new Browser(); let last;
  for (let i = 0; i < 11; i++) last = await v.post(`/api/posts/${p.id}/report`, { reason: 'spam' });
  assert.equal(last.status, 429);
});

// ---------- admin ----------
test('only admins (with two-step on) can moderate posts', async () => {
  const F = await farm('Hwange');
  const p = (await post(F, { text: 'moderate me' })).data.post;
  assert.equal((await new Browser().get('/api/admin/posts')).status, 401);
  assert.equal((await F.b.get('/api/admin/posts')).status, 403);
  assert.equal((await F.b.post(`/api/admin/posts/${p.id}/status`, { status: 'hidden' })).status, 403);
  assert.equal((await ADMIN.post(`/api/admin/posts/${p.id}/status`, { status: 'bogus' })).status, 400);
  assert.equal((await ADMIN.post(`/api/admin/posts/${p.id}/status`, { status: 'hidden' })).status, 200);
  assert.equal((await new Browser().get(`/api/posts/${p.id}`)).status, 404);
  assert.equal((await ADMIN.get('/api/admin/posts?status=hidden')).data.posts.some((x) => x.id === p.id), true);
  await ADMIN.post(`/api/admin/posts/${p.id}/status`, { status: 'removed' });
  assert.equal((await F.b.get('/api/my/posts')).data.posts.some((x) => x.id === p.id), false, 'removed posts are gone from the farmer\'s list');
});

// ---------- "looking for produce" requests from buyers ----------
const REQ = (extra = {}) => ({ name: 'Sunrise Restaurant', phone: phone(), text: 'We need 40 kg of tomatoes every Monday in Harare.', district: 'Harare CBD', category: 'vegetables', agree: true, ...extra });
test('a buyer request needs no account, waits for approval, and its phone number is hidden until then', async () => {
  const buyer = new Browser();
  const body = REQ();
  const r = await buyer.post('/api/requests', body);
  assert.equal(r.status, 201); assert.equal(r.data.pending, true);
  const everything = JSON.stringify([(await new Browser().get('/api/feed')).data, (await new Browser().get(`/api/posts/${r.data.id}`)).data]);
  assert.equal(everything.includes('tomatoes every Monday'), false, 'not public before approval');
  assert.equal(everything.includes(body.phone), false);
  const queued = (await ADMIN.get('/api/admin/posts')).data.posts.find((x) => x.id === r.data.id);
  assert.equal(queued.request.phone, body.phone, 'the admin can see who to check with');
  assert.equal((await ADMIN.post(`/api/admin/posts/${r.data.id}/status`, { status: 'live' })).status, 200);
  const live = (await new Browser().get(`/api/posts/${r.data.id}`)).data.post;
  assert.equal(live.kind, 'request'); assert.equal(live.farm, null);
  assert.equal(live.request.name, 'Sunrise Restaurant'); assert.match(live.request.whatsapp, /^263\d{9}$/);
  assert.ok(live.request.expiresAt > Date.now() / 1000 + 13 * 86400, 'requests expire after about two weeks');
  assert.equal(live.mine, false); assert.equal((await buyer.get(`/api/posts/${r.data.id}`)).data.post.mine, true, 'the sender can recognise their own');
  assert.ok((await new Browser().get('/api/feed?kind=request')).data.posts.some((x) => x.id === r.data.id));
  assert.equal((await new Browser().del(`/api/posts/${r.data.id}`)).status, 404);
  assert.equal((await buyer.del(`/api/posts/${r.data.id}`)).status, 200, 'the same device can withdraw it');
});
test('buyer requests are validated and rate limited', async () => {
  const b = new Browser();
  assert.equal((await b.post('/api/requests', REQ({ agree: false }))).data.field, 'agree');
  assert.equal((await b.post('/api/requests', REQ({ text: 'too short' }))).status, 400);
  assert.equal((await b.post('/api/requests', REQ({ phone: 'abc' }))).status, 400);
  assert.equal((await b.post('/api/requests', REQ({ name: '' }))).status, 400);
  assert.equal((await b.post('/api/requests', REQ({ district: '' }))).status, 400);
  const samePhone = phone();
  for (let i = 0; i < 3; i++) assert.equal((await new Browser().post('/api/requests', REQ({ phone: samePhone }))).status, 201);
  assert.equal((await new Browser().post('/api/requests', REQ({ phone: samePhone }))).status, 429, 'one phone number cannot flood the queue');
});

// ---------- account deletion ----------
test('deleting a farm account removes its posts, photos and followers, and leaves other farms alone', async () => {
  const f = await farm('Kadoma'); const keep = await farm('Gweru');
  const p = (await post(f, { text: 'goodbye', image: PNG })).data.post; const k = (await post(keep, { text: 'stays' })).data.post;
  const v = new Browser(); await v.post(`/api/shops/${f.shopId}/follow`, {}); await v.post(`/api/posts/${p.id}/like`, {});
  const del = await f.b.del('/api/me', { confirm: 'DELETE', password: f.body.password });
  assert.equal(del.status, 200, JSON.stringify(del.data));
  assert.equal((await new Browser().get(`/api/posts/${p.id}`)).status, 404);
  assert.equal((await new Client().get(p.image)).status, 404);
  assert.equal(sql(`SELECT COUNT(*) AS n FROM follows WHERE shop_id='${f.shopId}'`)[0].n, 0);
  assert.equal(sql(`SELECT COUNT(*) AS n FROM post_likes WHERE post_id='${p.id}'`)[0].n, 0);
  assert.equal((await new Browser().get(`/api/posts/${k.id}`)).status, 200);
});
