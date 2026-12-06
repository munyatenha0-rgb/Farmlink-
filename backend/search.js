// Server-side search for buyers: keywords, category and price filters, sorting (including nearest first), and pages.
// The database does the filtering and ordering; only one page of results is sent to the browser.
import { PLACES } from './places.js';
import { CATEGORIES } from './validate.js';

const LABELS = {
  vegetables: 'Vegetables', produce: 'Fruit & other produce', grain: 'Grain & staples',
  eggs: 'Eggs', poultry: 'Poultry / broilers', cattle: 'Cattle / livestock', dairy: 'Dairy',
};
// Words people actually type, so "cows" finds cattle and "chicken" finds broilers.
const SYNONYMS = {
  vegetables: 'veg vegetable greens', produce: 'fruit fruits', grain: 'maize meal flour rice beans grain',
  eggs: 'egg eggs', poultry: 'chicken chickens broiler broilers hen poultry',
  cattle: 'cow cows cattle beef livestock calf bull ox', dairy: 'milk dairy cheese',
};

export const SORTS = ['nearest', 'newest', 'price_asc', 'price_desc', 'name'];
const CANDIDATE_CAP = 2000;   // most listings looked at when sorting by distance

// ---------- places and distance ----------
export function coordsFor(name) {
  if (!name) return null;
  let key = String(name).trim().toLowerCase();
  const aliases = { harare: 'harare cbd', murehwa: 'murewa', 'chinhoyi town': 'chinhoyi' };
  if (aliases[key]) key = aliases[key];
  for (const p of PLACES) if (p.name.toLowerCase() === key) return { lat: p.lat, lng: p.lng };
  for (const p of PLACES) if (key.includes(p.name.toLowerCase())) return { lat: p.lat, lng: p.lng };
  return null;
}
export function distanceKm(a, b) {
  const R = 6371, rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// ---------- reading the request ----------
const num = (s) => (s === null || s === '' ? null : Number(s));
export function parseSearch(sp) {
  const tokens = String(sp.get('q') || '').slice(0, 100).toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6).map((t) => t.slice(0, 30));
  const cat = sp.get('category');
  const lat = num(sp.get('lat')), lng = num(sp.get('lng'));
  // Locations are rounded to about 1 km: close enough to sort by distance, too vague to track anyone.
  const loc = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180
    ? { lat: Math.round(lat * 100) / 100, lng: Math.round(lng * 100) / 100 } : null;
  let sort = sp.get('sort');
  if (!SORTS.includes(sort)) sort = loc ? 'nearest' : 'newest';
  if (sort === 'nearest' && !loc) sort = 'newest';
  const minPrice = num(sp.get('minPrice')), maxPrice = num(sp.get('maxPrice'));
  const page = Math.min(1000, Math.max(1, parseInt(sp.get('page') || '1', 10) || 1));
  const limit = Math.min(48, Math.max(1, parseInt(sp.get('limit') || '12', 10) || 12));
  const flag = (k) => sp.get(k) === '1';
  const maxKm = num(sp.get('maxKm'));
  return {
    organic: flag('organic'), bulk: flag('bulk'), verified: flag('verified'),
    maxKm: loc && Number.isFinite(maxKm) && maxKm > 0 && maxKm <= 2000 ? maxKm : null,
    tokens, category: CATEGORIES.includes(cat) ? cat : '', loc, sort,
    minPrice: Number.isFinite(minPrice) && minPrice >= 0 ? minPrice : null,
    maxPrice: Number.isFinite(maxPrice) && maxPrice >= 0 ? maxPrice : null,
    page, limit,
  };
}

/** The same question always becomes the same address, so cached answers get reused. */
export function canonicalSearchUrl(origin, p) {
  const sp = new URLSearchParams();
  if (p.tokens.length) sp.set('q', p.tokens.join(' '));
  if (p.category) sp.set('category', p.category);
  if (p.loc) { sp.set('lat', p.loc.lat); sp.set('lng', p.loc.lng); }
  sp.set('sort', p.sort);
  if (p.minPrice !== null) sp.set('minPrice', p.minPrice);
  if (p.maxPrice !== null) sp.set('maxPrice', p.maxPrice);
  if (p.organic) sp.set('organic', '1');
  if (p.bulk) sp.set('bulk', '1');
  if (p.verified) sp.set('verified', '1');
  if (p.maxKm !== null) sp.set('maxKm', p.maxKm);
  sp.set('page', p.page); sp.set('limit', p.limit);
  return `${origin}/api/search?${sp.toString()}`;
}

// ---------- building the query ----------
const stemOf = (t) => (t.length > 3 ? t.replace(/(es|s)$/, '') : t);
export const likeEscape = (t) => t.replace(/[\\%_]/g, '\\$&');
export function categoriesMatching(variants) {
  return CATEGORIES.filter((cat) => {
    const words = `${LABELS[cat]} ${SYNONYMS[cat]}`.toLowerCase();
    return variants.some((w) => words.includes(w));
  });
}
export function variantsOf(token) { return [...new Set([token, stemOf(token)])]; }

// a product matches a word if the word is in its name, description, farm name, district, or its category's words
function listingWordClause(token) {
  const variants = variantsOf(token);
  const parts = [], args = [];
  for (const w of variants) {
    const like = `%${likeEscape(w)}%`;
    parts.push("lower(l.name) LIKE ? ESCAPE '\\'", "lower(l.description) LIKE ? ESCAPE '\\'", "lower(s.name) LIKE ? ESCAPE '\\'", "lower(s.district) LIKE ? ESCAPE '\\'");
    args.push(like, like, like, like);
  }
  const cats = categoriesMatching(variants);
  if (cats.length) { parts.push(`l.category IN (${cats.map(() => '?').join(',')})`); args.push(...cats); }
  return { sql: `(${parts.join(' OR ')})`, args };
}

const shopOfRow = (r) => ({
  id: r.shop_id, name: r.shop_name, district: r.shop_district, image: r.shop_image || '', farmVerified: !!r.shop_verified,
  sells: (() => { try { return JSON.parse(r.shop_sells); } catch { return []; } })(),
});
const listingOfRow = (r) => ({
  id: r.id, shopId: r.shop_id, name: r.name, category: r.category, price: r.price, unit: r.unit,
  qty: r.qty, description: r.description, image: r.image_url || '', createdAt: r.created_at,
  stock: r.stock === null || r.stock === undefined ? null : r.stock, soldOut: r.stock === 0,
  harvestDate: r.harvest_date || '', organic: !!r.organic, bulk: !!r.bulk,
});

export async function runSearch(env, p, requireVerified) {
  const where = ['s.hidden = 0', '(? = 0 OR u.email_verified = 1)'];
  const args = [requireVerified];
  if (p.category) { where.push('l.category = ?'); args.push(p.category); }
  if (p.minPrice !== null) { where.push('l.price_num >= ?'); args.push(p.minPrice); }
  if (p.maxPrice !== null) { where.push('l.price_num <= ?'); args.push(p.maxPrice); }
  if (p.organic) where.push('l.organic = 1');
  if (p.bulk) where.push('l.bulk = 1');
  if (p.verified) where.push('s.farm_verified = 1');
  const wordClauses = p.tokens.map(listingWordClause);
  for (const w of wordClauses) { where.push(w.sql); args.push(...w.args); }

  const from = `FROM listings l JOIN shops s ON s.id = l.shop_id JOIN users u ON u.id = s.owner_id WHERE ${where.join(' AND ')}`;
  const cols = `l.id, l.shop_id, l.name, l.category, l.price, l.unit, l.qty, l.stock, l.harvest_date, l.organic, l.bulk, l.description, l.image_url, l.created_at,
                s.name AS shop_name, s.district AS shop_district, s.image_url AS shop_image, s.sells AS shop_sells, s.farm_verified AS shop_verified`;
  const order = {
    newest: 'l.created_at DESC, l.rowid DESC',
    price_asc: '(l.price_num IS NULL), l.price_num ASC, l.created_at DESC',
    price_desc: '(l.price_num IS NULL), l.price_num DESC, l.created_at DESC',
    name: 'lower(l.name) ASC, l.created_at DESC',
  };
  order.nearest = order.newest;   // distance is worked out afterwards; ties stay newest-first
  const db = env.DB;
  const kmOf = (r) => { const c = p.loc ? coordsFor(r.shop_district) : null; return c ? distanceKm(p.loc, c) : null; };
  let results, total, capped = false;

  if (p.sort === 'nearest' || p.maxKm !== null) {
    // Distance can't be computed inside the database, so take the newest candidates (up to a cap), measure them,
    // keep the ones within range, and page through the rest here.
    const rows = (await db.prepare(`SELECT ${cols} ${from} ORDER BY ${order[p.sort]} LIMIT ${CANDIDATE_CAP}`).bind(...args).all()).results;
    capped = rows.length === CANDIDATE_CAP;
    let list = rows.map((r) => ({ r, km: kmOf(r) }));
    if (p.maxKm !== null) list = list.filter((x) => x.km !== null && x.km <= p.maxKm);
    if (p.sort === 'nearest') {
      list.sort((a, b) => (a.km === null) - (b.km === null) || (a.km ?? 0) - (b.km ?? 0));   // stable: equal distances stay newest-first
    }
    total = list.length;
    results = list.slice((p.page - 1) * p.limit, p.page * p.limit);
  } else {
    total = (await db.prepare(`SELECT COUNT(*) AS n ${from}`).bind(...args).first()).n;
    const rows = (await db.prepare(`SELECT ${cols} ${from} ORDER BY ${order[p.sort]} LIMIT ? OFFSET ?`).bind(...args, p.limit, (p.page - 1) * p.limit).all()).results;
    results = rows.map((r) => ({ r, km: kmOf(r) }));
  }

  const out = {
    results: results.map(({ r, km }) => ({ listing: listingOfRow(r), shop: shopOfRow(r), distanceKm: km === null ? null : Math.round(km * 10) / 10 })),
    total, page: p.page, limit: p.limit, hasMore: p.page * p.limit < total, sort: p.sort, capped,
    farms: [],
  };
  if (p.page === 1 && p.tokens.length && !p.category && !p.organic && !p.bulk && !p.verified && p.maxKm === null && p.minPrice === null && p.maxPrice === null) {
    out.farms = await farmsMatching(env, p, wordClauses, requireVerified);
  }
  return out;
}

/** Farms that mention what you searched for (in their name, area, description or "what we sell") but haven't listed it yet. */
async function farmsMatching(env, p, listingClauses, requireVerified) {
  const where = ['s.hidden = 0', '(? = 0 OR u.email_verified = 1)'];
  const args = [requireVerified];
  for (const token of p.tokens) {
    const variants = variantsOf(token);
    const parts = [], a = [];
    for (const w of variants) {
      const like = `%${likeEscape(w)}%`;
      parts.push("lower(s.name) LIKE ? ESCAPE '\\'", "lower(s.district) LIKE ? ESCAPE '\\'", "lower(s.description) LIKE ? ESCAPE '\\'", "lower(s.sells) LIKE ? ESCAPE '\\'");
      a.push(like, like, like, like);
    }
    for (const cat of categoriesMatching(variants)) { parts.push("lower(s.sells) LIKE ? ESCAPE '\\'"); a.push(`%${cat}%`); }
    where.push(`(${parts.join(' OR ')})`); args.push(...a);
  }
  // skip farms that already appear above because one of their products matched
  const listingMatch = listingClauses.map((w) => w.sql).join(' AND ');
  where.push(`NOT EXISTS (SELECT 1 FROM listings l WHERE l.shop_id = s.id AND ${listingMatch})`);
  for (const w of listingClauses) args.push(...w.args);

  const rows = (await env.DB.prepare(
    `SELECT s.id, s.name, s.district, s.description, s.sells, s.image_url FROM shops s JOIN users u ON u.id = s.owner_id
     WHERE ${where.join(' AND ')} ORDER BY s.created_at DESC LIMIT 60`
  ).bind(...args).all()).results;

  const farms = rows.map((s) => {
    const c = p.loc ? coordsFor(s.district) : null;
    return {
      id: s.id, name: s.name, district: s.district, description: s.description, image: s.image_url || '',
      sells: (() => { try { return JSON.parse(s.sells); } catch { return []; } })(),
      distanceKm: c ? Math.round(distanceKm(p.loc, c) * 10) / 10 : null,
    };
  });
  farms.sort((a, b) => (a.distanceKm === null) - (b.distanceKm === null) || (a.distanceKm ?? 0) - (b.distanceKm ?? 0));
  return farms.slice(0, 12);
}
