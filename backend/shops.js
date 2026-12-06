// Shops, products, the public directory, search, photos and the inquiry form.
import { HttpError, json, readJson, SECURITY_HEADERS } from './http.js';
import * as v from './validate.js';
import { shopOut, listingOut, shopCardOut } from './serialize.js';
import { limitFor, currentUser, requireUser, accountFor, needVerified } from './ctx.js';
import { parseSearch, canonicalSearchUrl, runSearch } from './search.js';
import { cachedJson } from './cache.js';
import { imageInsertStatement, r2Put, r2Delete, r2IdsAmong, readImage } from './storage.js';

const imageIdFrom = (url) => { const m = /^\/api\/images\/([0-9a-f-]{36})$/.exec(url || ''); return m ? m[1] : null; };

/** Turns a validated new photo into a database statement plus the bytes to store. */
export function stageImage(c, ownerId, parsed) {
  const rec = { id: crypto.randomUUID(), ownerId, contentType: parsed.contentType, base64: parsed.base64, bytes: parsed.bytes, now: c.now };
  return { rec, url: `/api/images/${rec.id}`, statement: imageInsertStatement(c.env, rec) };
}

/** Saves a batch of changes. New photos are stored first; if the database refuses, they are removed again. */
export async function commit(c, statements, { newImages = [], dropUrls = [] } = {}) {
  const dropIds = dropUrls.map(imageIdFrom).filter(Boolean);
  const r2Drop = await r2IdsAmong(c.env, dropIds);
  const all = [...statements, ...dropIds.map((id) => c.env.DB.prepare('DELETE FROM images WHERE id = ?').bind(id))];
  try {
    for (const rec of newImages) await r2Put(c.env, rec);
    await c.env.DB.batch(all);
  } catch (err) {
    await r2Delete(c.env, newImages.map((r) => r.id)).catch(() => {});
    throw err;
  }
  await r2Delete(c.env, r2Drop).catch(() => {});
}

// ---------- a farmer's own shop ----------
export async function saveShop(c) {
  const user = await requireUser(c);
  const body = await readJson(c.request, 1_000_000);
  const fields = v.shopFields(body);
  const db = c.env.DB;
  const existing = await db.prepare('SELECT * FROM shops WHERE owner_id = ?').bind(user.id).first();

  const statements = [], newImages = [], dropUrls = [];
  let image = existing ? existing.image_url : null;
  if (Object.hasOwn(body, 'image')) {
    const parsed = v.parseImage(body.image, existing && existing.image_url);
    if (parsed.action === 'remove') image = null;
    if (parsed.action === 'new') {
      const staged = stageImage(c, user.id, parsed);
      statements.push(staged.statement); newImages.push(staged.rec); image = staged.url;
    }
  }
  if (existing && existing.image_url && existing.image_url !== image) dropUrls.push(existing.image_url);

  if (existing) {
    statements.push(db.prepare('UPDATE shops SET name = ?, district = ?, description = ?, sells = ?, image_url = ?, delivery_mode = ?, delivery_fee = ?, delivery_areas = ?, updated_at = ? WHERE id = ?')
      .bind(fields.name, fields.district, fields.description, JSON.stringify(fields.sells), image,
        fields.deliveryMode ?? existing.delivery_mode, fields.deliveryFee ?? existing.delivery_fee, fields.deliveryAreas ?? existing.delivery_areas, c.now, existing.id));
  } else {
    statements.push(db.prepare('INSERT INTO shops (id, owner_id, name, district, description, sells, image_url, delivery_mode, delivery_fee, delivery_areas, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), user.id, fields.name, fields.district, fields.description, JSON.stringify(fields.sells), image,
        fields.deliveryMode ?? 'pickup', fields.deliveryFee ?? 0, fields.deliveryAreas ?? '', c.now, c.now));
  }
  await commit(c, statements, { newImages, dropUrls });
  return json({ shop: (await accountFor(c, user.id)).shop }, existing ? 200 : 201);
}

export async function addListing(c) {
  const user = await requireUser(c);
  await limitFor(c, 'write', user.id, 60, 3600, 'You are adding products very quickly. Please slow down and try again shortly.');
  const shop = await c.env.DB.prepare('SELECT id FROM shops WHERE owner_id = ?').bind(user.id).first();
  if (!shop) throw new HttpError(400, 'Set up your shop first.');
  const body = await readJson(c.request, 1_000_000);
  const fields = v.listingFields(body);
  const count = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM listings WHERE shop_id = ?').bind(shop.id).first();
  if (count.n >= 100) throw new HttpError(400, 'A shop can have up to 100 products.');

  const statements = [], newImages = [];
  let image = null;
  const parsed = v.parseImage(body.image, null);
  if (parsed.action === 'new') {
    const staged = stageImage(c, user.id, parsed);
    statements.push(staged.statement); newImages.push(staged.rec); image = staged.url;
  }
  const id = crypto.randomUUID();
  statements.push(c.env.DB.prepare('INSERT INTO listings (id, shop_id, name, category, price, price_num, unit, qty, stock, harvest_date, organic, bulk, description, image_url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, shop.id, fields.name, fields.category, fields.price, v.priceNumber(fields.price), fields.unit, fields.qty, fields.stock, fields.harvestDate, fields.organic, fields.bulk, fields.description, image, c.now));
  await commit(c, statements, { newImages });
  const row = await c.env.DB.prepare('SELECT * FROM listings WHERE id = ?').bind(id).first();
  return json({ listing: listingOut(row) }, 201);
}

async function ownedListing(c, user, id) {
  const row = await c.env.DB.prepare(
    'SELECT l.* FROM listings l JOIN shops s ON s.id = l.shop_id WHERE l.id = ? AND s.owner_id = ?'
  ).bind(id, user.id).first();
  if (!row) throw new HttpError(404, 'That product was not found.');
  return row;
}

export async function updateListing(c, id) {
  const user = await requireUser(c);
  const existing = await ownedListing(c, user, id);
  const body = await readJson(c.request, 1_000_000);
  const fields = v.listingFields(body);
  const statements = [], newImages = [], dropUrls = [];
  let image = existing.image_url;
  if (Object.hasOwn(body, 'image')) {
    const parsed = v.parseImage(body.image, existing.image_url);
    if (parsed.action === 'remove') image = null;
    if (parsed.action === 'new') {
      const staged = stageImage(c, user.id, parsed);
      statements.push(staged.statement); newImages.push(staged.rec); image = staged.url;
    }
  }
  if (existing.image_url && existing.image_url !== image) dropUrls.push(existing.image_url);
  statements.push(c.env.DB.prepare('UPDATE listings SET name = ?, category = ?, price = ?, price_num = ?, unit = ?, qty = ?, stock = ?, harvest_date = ?, organic = ?, bulk = ?, description = ?, image_url = ? WHERE id = ?')
    .bind(fields.name, fields.category, fields.price, v.priceNumber(fields.price), fields.unit, fields.qty, fields.stock, fields.harvestDate, fields.organic, fields.bulk, fields.description, image, id));
  await commit(c, statements, { newImages, dropUrls });
  const row = await c.env.DB.prepare('SELECT * FROM listings WHERE id = ?').bind(id).first();
  return json({ listing: listingOut(row) });
}

export async function deleteListing(c, id) {
  const user = await requireUser(c);
  const existing = await ownedListing(c, user, id);
  await commit(c, [c.env.DB.prepare('DELETE FROM listings WHERE id = ?').bind(id)], { dropUrls: existing.image_url ? [existing.image_url] : [] });
  return json({ ok: true });
}

// The EcoCash number FarmLink pays the farmer's earnings to. Private: only the farmer and admins ever see it.
export async function savePayout(c) {
  const user = await requireUser(c);
  const body = await readJson(c.request, 2_000);
  await limitFor(c, 'payout-edit', user.id, 10, 3600);
  const shop = await c.env.DB.prepare('SELECT id FROM shops WHERE owner_id = ?').bind(user.id).first();
  if (!shop) throw new HttpError(400, 'Set up your shop first.');
  const raw = String(body.ecocash ?? '').trim();
  let number = null;
  if (raw) {
    try { number = v.phone(raw); } catch (e) { e.extra = { ...e.extra, field: 'ecocash' }; throw e; }
  }
  await c.env.DB.prepare('UPDATE shops SET payout_ecocash = ? WHERE id = ?').bind(number, shop.id).run();
  return json({ ok: true, payoutEcocash: number || '' });
}

// ---------- what buyers see ----------
function pageParams(sp, defaultLimit = 12) {
  return {
    page: Math.min(1000, Math.max(1, parseInt(sp.get('page') || '1', 10) || 1)),
    limit: Math.min(48, Math.max(1, parseInt(sp.get('limit') || String(defaultLimit), 10) || defaultLimit)),
  };
}

/** The farm-shop directory, one page at a time. One query: product counts and categories come from sub-selects, not extra trips. */
export async function listShops(c) {
  const { page, limit } = pageParams(c.url.searchParams);
  const canon = `${c.url.origin}/api/shops?page=${page}&limit=${limit}`;
  return cachedJson(c, canon, 30, async () => {
    await limitFor(c, 'directory', c.ip, 120, 60);
    const nv = needVerified(c.env);
    const db = c.env.DB;
    const total = (await db.prepare(
      'SELECT COUNT(*) AS n FROM shops s JOIN users u ON u.id = s.owner_id WHERE s.hidden = 0 AND (? = 0 OR u.email_verified = 1)'
    ).bind(nv).first()).n;
    const rows = (await db.prepare(
      `SELECT s.*, (SELECT COUNT(*) FROM listings l WHERE l.shop_id = s.id) AS listing_count,
              (SELECT GROUP_CONCAT(DISTINCT l.category) FROM listings l WHERE l.shop_id = s.id) AS categories,
              (SELECT ROUND(AVG(r.rating), 1) FROM reviews r WHERE r.shop_id = s.id AND r.hidden = 0) AS rating_avg,
              (SELECT COUNT(*) FROM reviews r WHERE r.shop_id = s.id AND r.hidden = 0) AS rating_count
       FROM shops s JOIN users u ON u.id = s.owner_id
       WHERE s.hidden = 0 AND (? = 0 OR u.email_verified = 1)
       ORDER BY s.created_at DESC, s.rowid DESC LIMIT ? OFFSET ?`
    ).bind(nv, limit, (page - 1) * limit).all()).results;
    return json({ shops: rows.map(shopCardOut), total, page, limit, hasMore: page * limit < total });
  });
}

export async function getShop(c, id) {
  const db = c.env.DB;
  const shop = await db.prepare(
    'SELECT s.*, u.email_verified AS owner_verified FROM shops s JOIN users u ON u.id = s.owner_id WHERE s.id = ?'
  ).bind(id).first();
  const user = shop ? await currentUser(c) : null;
  const isOwner = !!(user && shop && shop.owner_id === user.id);
  const visible = shop && !shop.hidden && (!needVerified(c.env) || shop.owner_verified);
  if (!shop || (!visible && !isOwner)) throw new HttpError(404, 'That shop was not found.');
  const { results } = await db.prepare('SELECT * FROM listings WHERE shop_id = ? ORDER BY created_at ASC, rowid ASC').bind(id).all();
  const rating = await db.prepare('SELECT ROUND(AVG(rating), 1) AS average, COUNT(*) AS count FROM reviews WHERE shop_id = ? AND hidden = 0').bind(id).first();
  const reviews = (await db.prepare('SELECT rating, comment, buyer_first_name, created_at FROM reviews WHERE shop_id = ? AND hidden = 0 ORDER BY created_at DESC LIMIT 20').bind(id).all()).results;
  return json({ shop: {
    ...shopOut(shop), listings: results.map(listingOut),
    rating: { average: rating.average || 0, count: rating.count },
    reviews: reviews.map((r) => ({ rating: r.rating, comment: r.comment, name: r.buyer_first_name, createdAt: r.created_at })),
  } });
}

export async function search(c) {
  const p = parseSearch(c.url.searchParams);
  return cachedJson(c, canonicalSearchUrl(c.url.origin, p), 30, async () => {
    await limitFor(c, 'search', c.ip, 120, 60);
    return json(await runSearch(c.env, p, needVerified(c.env)));
  });
}

export async function inquiry(c) {
  await limitFor(c, 'inquiry', c.ip, 5, 3600, 'You have sent a few messages already. Please try again later.');
  const body = await readJson(c.request, 5_000);
  const name = v.text(body.name, 'Your name', { min: 1, max: 80 });
  const phone = v.phone(body.phone);
  const message = v.text(body.message, 'Your message', { min: 1, max: 1000 });
  await c.env.DB.prepare('INSERT INTO inquiries (id, name, phone, message, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), name, phone, message, c.now).run();
  return json({ ok: true }, 201);
}

export async function serveImage(c, id) {
  const img = await readImage(c.env, id);
  if (!img) throw new HttpError(404, 'Photo not found.');
  // Browsers may keep a photo for an hour. There is deliberately no longer-lived shared cache here:
  // when a farmer deletes a photo it should stop being served almost immediately.
  return new Response(img.body, {
    headers: {
      'content-type': img.type,
      'cache-control': 'public, max-age=3600',
      'content-security-policy': "default-src 'none'; sandbox",
      ...SECURITY_HEADERS,
    },
  });
}
