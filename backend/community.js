// The FarmLink community: farm posts, follows, likes, reports, and "looking for produce" requests from buyers.
//
// Who can do what:
//   - Posting as a farm needs a farmer's log-in. The farm is ALWAYS the logged-in user's own shop; it is never taken from the request.
//   - Liking, following and reporting need no account. They are tied to an anonymous device cookie (see device.js), one per device.
//   - A buyer's "looking for produce" request needs no account either, but it is not shown to anyone until an admin approves it.
//   - Admins can hide or remove anything. Several different devices reporting a post hides it automatically until an admin looks.
import { HttpError, json, readJson } from './http.js';
import * as v from './validate.js';
import { limitFor, currentUser, requireUser, needVerified } from './ctx.js';
import { deviceFor, ipHash } from './device.js';
import { stageImage, commit } from './shops.js';
import { likeEscape, categoriesMatching, variantsOf } from './search.js';
import { requireAdmin, log } from './admin.js';
import { cachedJson } from './cache.js';

const UUID = /^[0-9a-f-]{36}$/;
const REASONS = ['spam', 'scam', 'inappropriate', 'wrong_info', 'copyright', 'other'];
const PAGE = 10, MAX_PAGE = 20;
const REQUEST_DAYS = 14;               // how long an approved "looking for produce" request stays up
const AUTO_HIDE_DEVICES = 3;           // this many different devices...
const AUTO_HIDE_PLACES = 2;            // ...from at least this many different connections reporting hides a post until an admin looks
const MAX_FOLLOWS = 200;

const marks = (n) => new Array(n).fill('?').join(',');

/** A Zimbabwean number the way wa.me wants it: digits only, with the country code. */
function waNumber(phone) {
  let d = String(phone || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0')) d = `263${d.slice(1)}`;
  return d;
}

// ---------- reading posts ----------
const SELECT = `SELECT p.rowid AS rid, p.*,
    s.name AS shop_name, s.district AS shop_district, s.image_url AS shop_image, s.farm_verified AS shop_verified, s.owner_id AS shop_owner,
    l.id AS l_id, l.name AS l_name, l.price AS l_price, l.unit AS l_unit, l.qty AS l_qty, l.stock AS l_stock, l.image_url AS l_image, l.category AS l_category
  FROM posts p
  LEFT JOIN shops s ON s.id = p.shop_id
  LEFT JOIN users u ON u.id = s.owner_id
  LEFT JOIN listings l ON l.id = p.listing_id`;

/** The posts a stranger may see: live, not expired, and (for farm posts) from a shop that is itself public. */
function publicWhere(c) {
  return {
    where: [
      "p.status = 'live'",
      '(p.expires_at IS NULL OR p.expires_at > ?)',
      "(p.kind = 'request' OR (s.id IS NOT NULL AND s.hidden = 0 AND (? = 0 OR u.email_verified = 1)))",
    ],
    args: [c.now, needVerified(c.env)],
  };
}

function postOut(r, { liked = false, following = false, mine = false } = {}) {
  const request = r.kind === 'request';
  return {
    id: r.id, kind: r.kind, text: r.body, image: r.image_url || '', category: r.category || '',
    createdAt: r.created_at, likeCount: r.like_count, liked, mine, status: r.status,
    farm: request ? null : {
      id: r.shop_id, name: r.shop_name, district: r.shop_district, image: r.shop_image || '', verified: !!r.shop_verified, following,
    },
    request: request ? { name: r.contact_name || '', district: r.district || '', whatsapp: waNumber(r.contact_phone), expiresAt: r.expires_at } : null,
    product: r.l_id ? {
      id: r.l_id, name: r.l_name, price: r.l_price, unit: r.l_unit, qty: r.l_qty || '', image: r.l_image || '', category: r.l_category,
      stock: r.l_stock === null || r.l_stock === undefined ? null : r.l_stock, soldOut: r.l_stock === 0,
    } : null,
  };
}

/** Adds what is personal to this visitor: which posts they liked, which farms they follow, which posts are theirs. */
async function decorate(c, rows, dev, user) {
  const liked = new Set(), following = new Set();
  if (dev.hash && rows.length) {
    const ids = rows.map((r) => r.id);
    (await c.env.DB.prepare(`SELECT post_id FROM post_likes WHERE device_hash = ? AND post_id IN (${marks(ids.length)})`).bind(dev.hash, ...ids).all())
      .results.forEach((x) => liked.add(x.post_id));
    const shopIds = [...new Set(rows.map((r) => r.shop_id).filter(Boolean))];
    if (shopIds.length) {
      (await c.env.DB.prepare(`SELECT shop_id FROM follows WHERE device_hash = ? AND shop_id IN (${marks(shopIds.length)})`).bind(dev.hash, ...shopIds).all())
        .results.forEach((x) => following.add(x.shop_id));
    }
  }
  return rows.map((r) => postOut(r, {
    liked: liked.has(r.id), following: following.has(r.shop_id),
    mine: !!((user && r.shop_owner && r.shop_owner === user.id) || (dev.hash && r.author_device && r.author_device === dev.hash)),
  }));
}

function wordMatch(token, columns, categoryColumn) {
  const variants = variantsOf(token);
  const parts = [], args = [];
  for (const w of variants) {
    const like = `%${likeEscape(w)}%`;
    for (const col of columns) { parts.push(`lower(${col}) LIKE ? ESCAPE '\\'`); args.push(like); }
  }
  if (categoryColumn) {
    const cats = categoriesMatching(variants);
    if (cats.length) { parts.push(`${categoryColumn} IN (${marks(cats.length)})`); args.push(...cats); }
  }
  return { sql: `(${parts.join(' OR ')})`, args };
}
const tokensOf = (q) => String(q || '').slice(0, 80).toLowerCase().split(/\s+/).filter(Boolean).slice(0, 4).map((t) => t.slice(0, 30));

function feedParams(sp, defaultLimit = PAGE) {
  const cat = sp.get('category');
  const cursor = /^(\d{1,12})\.(\d{1,12})$/.exec(sp.get('cursor') || '');
  const kind = sp.get('kind');
  return {
    tab: sp.get('tab') === 'following' ? 'following' : 'discover',
    tokens: tokensOf(sp.get('q')),
    district: String(sp.get('district') || '').trim().slice(0, 80),
    category: v.CATEGORIES.includes(cat) ? cat : '',
    kind: kind === 'farm' || kind === 'request' ? kind : '',
    cursor: cursor ? { at: Number(cursor[1]), rid: Number(cursor[2]) } : null,
    limit: Math.min(MAX_PAGE, Math.max(1, parseInt(sp.get('limit') || String(defaultLimit), 10) || defaultLimit)),
    shopId: UUID.test(sp.get('shop') || '') ? sp.get('shop') : '',
  };
}

const FROM = `FROM posts p
  LEFT JOIN shops s ON s.id = p.shop_id
  LEFT JOIN users u ON u.id = s.owner_id
  LEFT JOIN listings l ON l.id = p.listing_id`;

/*
  One page of the feed. On the first page it also says how many posts match in total, and how many there are in each product
  category (counted WITHOUT the category filter, so the category buttons can show what picking them would give you).
*/
async function runFeed(c, p, dev, { facets = false } = {}) {
  if (p.tab === 'following' && !dev.hash) return { rows: [], nextCursor: null, total: 0, categories: {} };
  const { where, args } = publicWhere(c);
  if (p.tab === 'following') { where.push('p.shop_id IN (SELECT shop_id FROM follows WHERE device_hash = ?)'); args.push(dev.hash); }
  if (p.shopId) { where.push('p.shop_id = ?'); args.push(p.shopId); }
  if (p.kind) { where.push('p.kind = ?'); args.push(p.kind); }
  if (p.district) { where.push('lower(COALESCE(s.district, p.district)) = lower(?)'); args.push(p.district); }
  for (const t of p.tokens) {
    const m = wordMatch(t, ['p.body', 's.name', 'l.name', 'COALESCE(s.district, p.district)'], 'p.category');
    where.push(m.sql); args.push(...m.args);
  }
  const base = { where: where.slice(), args: args.slice() };       // everything except the category and the page position
  if (p.category) { where.push('p.category = ?'); args.push(p.category); }
  const counted = { where: where.slice(), args: args.slice() };    // ...and with the category, still without the page position
  if (p.cursor) { where.push('(p.created_at < ? OR (p.created_at = ? AND p.rowid < ?))'); args.push(p.cursor.at, p.cursor.at, p.cursor.rid); }
  const rows = (await c.env.DB.prepare(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY p.created_at DESC, p.rowid DESC LIMIT ?`).bind(...args, p.limit + 1).all()).results;
  const page = rows.slice(0, p.limit);
  const last = page[page.length - 1];
  const out = { rows: page, nextCursor: rows.length > p.limit && last ? `${last.created_at}.${last.rid}` : null };
  if (facets) {
    out.total = (await c.env.DB.prepare(`SELECT COUNT(*) AS n ${FROM} WHERE ${counted.where.join(' AND ')}`).bind(...counted.args).first()).n;
    const byCat = (await c.env.DB.prepare(`SELECT p.category AS c, COUNT(*) AS n ${FROM} WHERE ${base.where.join(' AND ')} AND p.category IS NOT NULL GROUP BY p.category`).bind(...base.args).all()).results;
    out.categories = Object.fromEntries(byCat.map((r) => [r.c, r.n]));
    out.allCategories = byCat.reduce((sum, r) => sum + r.n, 0) + (await c.env.DB.prepare(`SELECT COUNT(*) AS n ${FROM} WHERE ${base.where.join(' AND ')} AND p.category IS NULL`).bind(...base.args).first()).n;
  }
  return out;
}

export async function feed(c) {
  await limitFor(c, 'feed', c.ip, 600, 60);
  const p = feedParams(c.url.searchParams);
  const dev = await deviceFor(c);
  const user = await currentUser(c);
  const first = !p.cursor;
  const { rows, nextCursor, total, categories, allCategories } = await runFeed(c, p, dev, { facets: first });
  const followingCount = dev.hash ? (await c.env.DB.prepare('SELECT COUNT(*) AS n FROM follows WHERE device_hash = ?').bind(dev.hash).first()).n : 0;
  const body = { posts: await decorate(c, rows, dev, user), nextCursor, followingCount };
  if (first) Object.assign(body, { total, categories, allCategories });      // counts are only worked out for the first page
  return json(body);
}

export async function getPost(c, id) {
  await limitFor(c, 'feed', c.ip, 600, 60);
  const { where, args } = publicWhere(c);
  const row = await c.env.DB.prepare(`${SELECT} WHERE ${where.join(' AND ')} AND p.id = ?`).bind(...args, id).first();
  if (!row) throw new HttpError(404, 'That post was not found. It may have been removed.');
  const dev = await deviceFor(c);
  return json({ post: (await decorate(c, [row], dev, await currentUser(c)))[0] });
}

/** Several posts by id (for the "Saved" list, which lives on the visitor's own device). */
export async function postsBatch(c) {
  await limitFor(c, 'feed', c.ip, 600, 60);
  const ids = [...new Set(String(c.url.searchParams.get('ids') || '').split(',').filter((x) => UUID.test(x)))].slice(0, 30);
  if (!ids.length) return json({ posts: [] });
  const { where, args } = publicWhere(c);
  const rows = (await c.env.DB.prepare(`${SELECT} WHERE ${where.join(' AND ')} AND p.id IN (${marks(ids.length)})`).bind(...args, ...ids).all()).results;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const dev = await deviceFor(c);
  const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
  return json({ posts: await decorate(c, ordered, dev, await currentUser(c)), missing: ids.length - ordered.length });
}

/** What this device follows (so every page can show Follow / Following correctly). */
export async function myDevice(c) {
  const dev = await deviceFor(c);
  if (!dev.hash) return json({ following: [], followingCount: 0 });
  const rows = (await c.env.DB.prepare('SELECT shop_id FROM follows WHERE device_hash = ? ORDER BY created_at DESC LIMIT ?').bind(dev.hash, MAX_FOLLOWS).all()).results;
  return json({ following: rows.map((r) => r.shop_id), followingCount: rows.length });
}

export async function places(c) {
  return cachedJson(c, `${c.url.origin}/api/community/places`, 60, async () => {
    await limitFor(c, 'feed', c.ip, 600, 60);
    const rows = (await c.env.DB.prepare(
      `SELECT d FROM (
         SELECT s.district AS d FROM shops s JOIN users u ON u.id = s.owner_id WHERE s.hidden = 0 AND (? = 0 OR u.email_verified = 1)
         UNION SELECT district FROM posts WHERE kind = 'request' AND status = 'live' AND district IS NOT NULL AND (expires_at IS NULL OR expires_at > ?)
       ) WHERE d IS NOT NULL AND d != '' ORDER BY lower(d)`
    ).bind(needVerified(c.env), c.now).all()).results;
    const seen = new Set();
    return json({ places: rows.map((r) => r.d).filter((d) => { const k = d.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }) });
  });
}

/** One search box for farms, products and posts. */
export async function communitySearch(c) {
  await limitFor(c, 'feed', c.ip, 600, 60);
  const tokens = tokensOf(c.url.searchParams.get('q'));
  if (!tokens.length) return json({ farms: [], products: [], posts: [] });
  const nv = needVerified(c.env);
  const dev = await deviceFor(c);
  const user = await currentUser(c);

  const fw = ['s.hidden = 0', '(? = 0 OR u.email_verified = 1)'], fa = [nv];
  for (const t of tokens) { const m = wordMatch(t, ['s.name', 's.district', 's.description', 's.sells'], null); fw.push(m.sql); fa.push(...m.args); }
  const farmRows = (await c.env.DB.prepare(
    `SELECT s.id, s.name, s.district, s.image_url, s.farm_verified,
            (SELECT COUNT(*) FROM listings l WHERE l.shop_id = s.id) AS listing_count,
            (SELECT COUNT(*) FROM follows f WHERE f.shop_id = s.id) AS followers
     FROM shops s JOIN users u ON u.id = s.owner_id WHERE ${fw.join(' AND ')} ORDER BY s.created_at DESC LIMIT 6`
  ).bind(...fa).all()).results;

  const pw = ['s.hidden = 0', '(? = 0 OR u.email_verified = 1)'], pa = [nv];
  for (const t of tokens) { const m = wordMatch(t, ['l.name', 'l.description', 's.name', 's.district'], 'l.category'); pw.push(m.sql); pa.push(...m.args); }
  const productRows = (await c.env.DB.prepare(
    `SELECT l.id, l.name, l.price, l.unit, l.qty, l.stock, l.image_url, l.category, s.id AS shop_id, s.name AS shop_name, s.district AS shop_district
     FROM listings l JOIN shops s ON s.id = l.shop_id JOIN users u ON u.id = s.owner_id WHERE ${pw.join(' AND ')} ORDER BY l.created_at DESC LIMIT 8`
  ).bind(...pa).all()).results;

  const { rows } = await runFeed(c, { tab: 'discover', tokens, district: '', category: '', kind: '', cursor: null, limit: 10, shopId: '' }, dev);
  let followed = new Set();
  if (dev.hash && farmRows.length) {
    followed = new Set((await c.env.DB.prepare(`SELECT shop_id FROM follows WHERE device_hash = ? AND shop_id IN (${marks(farmRows.length)})`).bind(dev.hash, ...farmRows.map((f) => f.id)).all()).results.map((x) => x.shop_id));
  }
  return json({
    farms: farmRows.map((f) => ({ id: f.id, name: f.name, district: f.district, image: f.image_url || '', verified: !!f.farm_verified, products: f.listing_count, followers: f.followers, following: followed.has(f.id) })),
    products: productRows.map((l) => ({
      id: l.id, name: l.name, price: l.price, unit: l.unit, qty: l.qty || '', image: l.image_url || '', category: l.category,
      stock: l.stock === null || l.stock === undefined ? null : l.stock, soldOut: l.stock === 0,
      farm: { id: l.shop_id, name: l.shop_name, district: l.shop_district },
    })),
    posts: await decorate(c, rows, dev, user),
  });
}

/** A farm's profile: how many follow it, whether this device does, and its posts. */
export async function shopCommunity(c, id) {
  await limitFor(c, 'feed', c.ip, 600, 60);
  const shop = await c.env.DB.prepare('SELECT s.id, s.hidden, s.owner_id, u.email_verified FROM shops s JOIN users u ON u.id = s.owner_id WHERE s.id = ?').bind(id).first();
  const user = await currentUser(c);
  const isOwner = !!(user && shop && shop.owner_id === user.id);
  if (!shop || ((shop.hidden || (needVerified(c.env) && !shop.email_verified)) && !isOwner)) throw new HttpError(404, 'That shop was not found.');
  const dev = await deviceFor(c);
  const p = { ...feedParams(c.url.searchParams), tab: 'discover', shopId: id };
  const { rows, nextCursor } = await runFeed(c, p, dev);
  const followers = (await c.env.DB.prepare('SELECT COUNT(*) AS n FROM follows WHERE shop_id = ?').bind(id).first()).n;
  const following = dev.hash ? !!(await c.env.DB.prepare('SELECT 1 FROM follows WHERE device_hash = ? AND shop_id = ?').bind(dev.hash, id).first()) : false;
  return json({ followers, following, posts: await decorate(c, rows, dev, user), nextCursor });
}

/** The farmer's own posts, including ones that are waiting, hidden or removed (so they can see why a post is missing). */
export async function myPosts(c) {
  const user = await requireUser(c);
  const rows = (await c.env.DB.prepare(`${SELECT} WHERE s.owner_id = ? AND p.status != 'removed' ORDER BY p.created_at DESC, p.rowid DESC LIMIT 50`).bind(user.id).all()).results;
  return json({ posts: rows.map((r) => postOut(r, { mine: true })) });
}

// ---------- writing posts ----------
export async function createPost(c) {
  const user = await requireUser(c);
  await limitFor(c, 'post-user', user.id, 20, 86400, 'You have posted a lot today. Please try again tomorrow.');
  await limitFor(c, 'post-ip', c.ip, 200, 86400, 'Too many posts from this connection today. Please try again tomorrow.');
  const shop = await c.env.DB.prepare('SELECT s.*, u.email_verified AS owner_verified FROM shops s JOIN users u ON u.id = s.owner_id WHERE s.owner_id = ?').bind(user.id).first();
  if (!shop) throw new HttpError(400, 'Set up your farm shop first, then you can post.');
  if (shop.hidden) throw new HttpError(403, 'Your shop is hidden right now, so you cannot post. Please contact FarmLink.');
  if (needVerified(c.env) && !shop.owner_verified) throw new HttpError(403, 'Please confirm your email address before posting.');

  const body = await readJson(c.request, 1_000_000);
  const text = v.multiline(body.text, 'Your caption', { min: 1, max: 600 });
  let listing = null;
  if (body.listingId !== undefined && body.listingId !== null && body.listingId !== '') {
    if (typeof body.listingId !== 'string' || !UUID.test(body.listingId)) throw new HttpError(400, 'Choose one of your own products.', { field: 'listingId' });
    // the product must belong to the farm that is posting: you cannot attach somebody else's product
    listing = await c.env.DB.prepare('SELECT id, category FROM listings WHERE id = ? AND shop_id = ?').bind(body.listingId, shop.id).first();
    if (!listing) throw new HttpError(400, 'Choose one of your own products.', { field: 'listingId' });
  }
  const category = listing ? listing.category : (v.CATEGORIES.includes(body.category) ? body.category : null);

  const statements = [], newImages = [];
  let image = null;
  const parsed = v.parseImage(body.image, null);          // type, file header and size (350 KB) are all checked here
  if (parsed.action === 'new') {
    const staged = stageImage(c, user.id, parsed);
    statements.push(staged.statement); newImages.push(staged.rec); image = staged.url;
  }
  const id = crypto.randomUUID();
  statements.push(c.env.DB.prepare(
    `INSERT INTO posts (id, kind, shop_id, body, image_url, listing_id, category, status, created_at, updated_at)
     VALUES (?, 'farm', ?, ?, ?, ?, ?, 'live', ?, ?)`
  ).bind(id, shop.id, text, image, listing ? listing.id : null, category, c.now, c.now));
  await commit(c, statements, { newImages });
  const row = await c.env.DB.prepare(`${SELECT} WHERE p.id = ?`).bind(id).first();
  return json({ post: postOut(row, { mine: true }) }, 201);
}

/** A buyer (no account) says what they are looking for. It waits for an admin to approve it before anyone sees it. */
export async function createRequest(c) {
  const dev = await deviceFor(c, { create: true });
  await limitFor(c, 'req-ip', c.ip, 6, 86400, 'You have sent several requests today. Please try again tomorrow.');
  await limitFor(c, 'req-dev', dev.hash, 5, 86400, 'You have sent several requests today. Please try again tomorrow.');
  const body = await readJson(c.request, 6_000);
  const name = v.text(body.name, 'Your name or business', { min: 1, max: 60 });
  const phone = v.phone(body.phone);
  await limitFor(c, 'req-phone', waNumber(phone), 3, 86400, 'That phone number has sent several requests today. Please try again tomorrow.');
  const text = v.multiline(body.text, 'What you are looking for', { min: 10, max: 400 });
  const district = v.text(body.district, 'Where you are', { min: 1, max: 80 });
  const category = v.CATEGORIES.includes(body.category) ? body.category : null;
  if (body.agree !== true) throw new HttpError(400, 'Please tick the box to agree that your number will be shown to farmers.', { field: 'agree' });
  const id = crypto.randomUUID();
  await c.env.DB.prepare(
    `INSERT INTO posts (id, kind, shop_id, author_device, body, category, district, contact_name, contact_phone, status, created_at, updated_at)
     VALUES (?, 'request', NULL, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
  ).bind(id, dev.hash, text, category, district, name, phone, c.now, c.now).run();
  return json({ ok: true, pending: true, id }, 201, dev.headers);
}

export async function deletePost(c, id) {
  const dev = await deviceFor(c);
  const user = await currentUser(c);
  const post = await c.env.DB.prepare('SELECT p.id, p.image_url, p.author_device, s.owner_id AS shop_owner FROM posts p LEFT JOIN shops s ON s.id = p.shop_id WHERE p.id = ?').bind(id).first();
  const mine = post && ((user && post.shop_owner === user.id) || (dev.hash && post.author_device && post.author_device === dev.hash));
  // "not yours" and "does not exist" look the same, so nobody can probe for other people's posts
  if (!mine) throw new HttpError(404, 'That post was not found.');
  await commit(c, [c.env.DB.prepare('DELETE FROM posts WHERE id = ?').bind(id)], { dropUrls: post.image_url ? [post.image_url] : [] });
  return json({ ok: true });
}

// ---------- likes, follows, reports (no account, one per device) ----------
async function liveVisiblePost(c, id) {
  const { where, args } = publicWhere(c);
  const row = await c.env.DB.prepare(`${SELECT} WHERE ${where.join(' AND ')} AND p.id = ?`).bind(...args, id).first();
  if (!row) throw new HttpError(404, 'That post was not found. It may have been removed.');
  return row;
}
const recount = (c, id) => c.env.DB.prepare('UPDATE posts SET like_count = (SELECT COUNT(*) FROM post_likes WHERE post_id = ?1) WHERE id = ?1').bind(id);

async function setLike(c, id, on) {
  const dev = await deviceFor(c, { create: true });
  await limitFor(c, 'like-dev', dev.hash, 120, 3600, 'You are liking posts very quickly. Please slow down.');
  await limitFor(c, 'like-ip', c.ip, 3000, 3600, 'Too many likes from this connection. Please try again soon.');   // generous: many phones share one mobile-network address
  await liveVisiblePost(c, id);
  await c.env.DB.batch([
    on ? c.env.DB.prepare('INSERT OR IGNORE INTO post_likes (post_id, device_hash, created_at) VALUES (?, ?, ?)').bind(id, dev.hash, c.now)
       : c.env.DB.prepare('DELETE FROM post_likes WHERE post_id = ? AND device_hash = ?').bind(id, dev.hash),
    recount(c, id),     // the number is recounted from the likes themselves, so pressing twice or racing can never double-count
  ]);
  const row = await c.env.DB.prepare('SELECT like_count FROM posts WHERE id = ?').bind(id).first();
  return json({ liked: on, likeCount: row.like_count }, 200, dev.headers);
}
export const like = (c, id) => setLike(c, id, true);
export const unlike = (c, id) => setLike(c, id, false);

async function visibleShop(c, id) {
  const shop = await c.env.DB.prepare('SELECT s.id FROM shops s JOIN users u ON u.id = s.owner_id WHERE s.id = ? AND s.hidden = 0 AND (? = 0 OR u.email_verified = 1)').bind(id, needVerified(c.env)).first();
  if (!shop) throw new HttpError(404, 'That shop was not found.');
}
const countFollowers = async (c, id) => (await c.env.DB.prepare('SELECT COUNT(*) AS n FROM follows WHERE shop_id = ?').bind(id).first()).n;

export async function follow(c, id) {
  const dev = await deviceFor(c, { create: true });
  await limitFor(c, 'follow-dev', dev.hash, 60, 3600, 'You are following farms very quickly. Please slow down.');
  await limitFor(c, 'follow-ip', c.ip, 1500, 3600, 'Too many follows from this connection. Please try again soon.');
  await visibleShop(c, id);
  const mine = (await c.env.DB.prepare('SELECT COUNT(*) AS n FROM follows WHERE device_hash = ?').bind(dev.hash).first()).n;
  const already = await c.env.DB.prepare('SELECT 1 FROM follows WHERE device_hash = ? AND shop_id = ?').bind(dev.hash, id).first();
  if (!already && mine >= MAX_FOLLOWS) throw new HttpError(400, `You can follow up to ${MAX_FOLLOWS} farms. Unfollow one to follow another.`);
  await c.env.DB.prepare('INSERT OR IGNORE INTO follows (device_hash, shop_id, created_at) VALUES (?, ?, ?)').bind(dev.hash, id, c.now).run();
  return json({ following: true, followers: await countFollowers(c, id) }, 200, dev.headers);
}
export async function unfollow(c, id) {
  const dev = await deviceFor(c, { create: true });
  await limitFor(c, 'follow-dev', dev.hash, 60, 3600, 'You are following farms very quickly. Please slow down.');
  await c.env.DB.prepare('DELETE FROM follows WHERE device_hash = ? AND shop_id = ?').bind(dev.hash, id).run();
  return json({ following: false, followers: await countFollowers(c, id) }, 200, dev.headers);
}

export async function reportPost(c, id) {
  const dev = await deviceFor(c, { create: true });
  await limitFor(c, 'report-dev', dev.hash, 10, 86400, 'You have sent several reports today. Thank you. Please try again tomorrow.');
  await limitFor(c, 'report-ip', c.ip, 60, 86400, 'Too many reports from this connection today.');
  const body = await readJson(c.request, 2_000);
  if (!REASONS.includes(body.reason)) throw new HttpError(400, 'Choose why you are reporting this post.', { field: 'reason' });
  const details = v.text(body.details, 'Details', { max: 300 });
  const post = await c.env.DB.prepare("SELECT id, status, reviewed_at FROM posts WHERE id = ? AND status IN ('live', 'review', 'pending')").bind(id).first();
  if (!post) throw new HttpError(404, 'That post was not found.');
  const place = await ipHash(c);
  await c.env.DB.prepare('INSERT OR IGNORE INTO post_reports (id, post_id, device_hash, ip_hash, reason, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), id, dev.hash, place, body.reason, details, c.now).run();
  // Reports made since an admin last looked: enough different devices, from enough different connections, hides the post for review.
  const since = post.reviewed_at || 0;
  const tally = await c.env.DB.prepare('SELECT COUNT(DISTINCT device_hash) AS devices, COUNT(DISTINCT ip_hash) AS places FROM post_reports WHERE post_id = ? AND created_at > ?').bind(id, since).first();
  const all = (await c.env.DB.prepare('SELECT COUNT(DISTINCT device_hash) AS n FROM post_reports WHERE post_id = ?').bind(id).first()).n;
  const hide = post.status === 'live' && tally.devices >= AUTO_HIDE_DEVICES && tally.places >= AUTO_HIDE_PLACES;
  await c.env.DB.prepare("UPDATE posts SET report_count = ?, status = CASE WHEN ? = 1 THEN 'review' ELSE status END WHERE id = ?").bind(all, hide ? 1 : 0, id).run();
  return json({ ok: true, hidden: hide }, 200, dev.headers);
}

// ---------- admin ----------
const ADMIN_PAGE = 25;
export async function adminPosts(c) {
  await requireAdmin(c);
  const sp = c.url.searchParams;
  const status = ['pending', 'review', 'live', 'hidden', 'removed'].includes(sp.get('status')) ? sp.get('status') : 'attention';
  const page = Math.min(1000, Math.max(1, parseInt(sp.get('page') || '1', 10) || 1));
  const filter = status === 'attention' ? "p.status IN ('pending', 'review')" : 'p.status = ?';
  const rows = (await c.env.DB.prepare(
    `${SELECT.replace('l.category AS l_category', "l.category AS l_category, (SELECT GROUP_CONCAT(DISTINCT r.reason) FROM post_reports r WHERE r.post_id = p.id) AS reasons")}
     WHERE ${filter} ORDER BY p.created_at DESC, p.rowid DESC LIMIT ? OFFSET ?`
  ).bind(...(status === 'attention' ? [] : [status]), ADMIN_PAGE + 1, (page - 1) * ADMIN_PAGE).all()).results;
  return json({
    posts: rows.slice(0, ADMIN_PAGE).map((r) => ({
      id: r.id, kind: r.kind, status: r.status, text: r.body, image: r.image_url || '', createdAt: r.created_at, likeCount: r.like_count, reports: r.report_count,
      reasons: r.reasons ? String(r.reasons).split(',') : [],
      farm: r.shop_id ? { id: r.shop_id, name: r.shop_name } : null,
      // admins see the buyer's contact details so they can judge a request; the public sees them only once it is approved
      request: r.kind === 'request' ? { name: r.contact_name, phone: r.contact_phone, district: r.district } : null,
      product: r.l_id ? r.l_name : '',
    })),
    page, hasMore: rows.length > ADMIN_PAGE,
  });
}

export async function adminSetPostStatus(c, id) {
  const admin = await requireAdmin(c);
  const body = await readJson(c.request, 1_000);
  if (!['live', 'hidden', 'removed'].includes(body.status)) throw new HttpError(400, 'Choose live, hidden or removed.');
  const post = await c.env.DB.prepare('SELECT id, kind FROM posts WHERE id = ?').bind(id).first();
  if (!post) throw new HttpError(404, 'That post was not found.');
  const expires = body.status === 'live' && post.kind === 'request' ? c.now + REQUEST_DAYS * 86400 : null;
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE posts SET status = ?, reviewed_at = ?, updated_at = ?, expires_at = COALESCE(?, expires_at) WHERE id = ?').bind(body.status, c.now, c.now, expires, id),
    log(c, admin, `post_${body.status}`, id),
  ]);
  return json({ ok: true, status: body.status });
}
