// What leaves the server. Anything not listed here is never sent to a browser.
const safeJson = (s, fallback = []) => { try { return JSON.parse(s); } catch { return fallback; } };

export const userOut = (u) => ({
  id: u.id, name: u.name, email: u.email, phone: u.phone || '', picture: u.picture || '',
  google: !!u.google_sub, hasPassword: !!u.password_hash,
  emailVerified: !!u.email_verified, twoFactorEnabled: !!u.totp_enabled,
});

export const shopOut = (s) => ({
  id: s.id, name: s.name, district: s.district, description: s.description,
  sells: safeJson(s.sells), image: s.image_url || '', hidden: !!s.hidden, createdAt: s.created_at,
  farmVerified: !!s.farm_verified, deliveryMode: s.delivery_mode || 'pickup', deliveryFee: s.delivery_fee || 0, deliveryAreas: s.delivery_areas || '',
});

/** The farmer's own view of their shop: the same, plus the private payout number. Never used for public pages. */
export const ownerShopOut = (s) => ({ ...shopOut(s), payoutEcocash: s.payout_ecocash || '' });

export const listingOut = (l) => ({
  id: l.id, shopId: l.shop_id, name: l.name, category: l.category, price: l.price,
  unit: l.unit, qty: l.qty, description: l.description, image: l.image_url || '',
  stock: l.stock === null || l.stock === undefined ? null : l.stock, soldOut: l.stock === 0,
  harvestDate: l.harvest_date || '', organic: !!l.organic, bulk: !!l.bulk,
});

/** A shop as buyers see it in lists: no products, but how many there are and which categories. */
export const shopCardOut = (s) => ({
  id: s.id, name: s.name, district: s.district, description: s.description,
  sells: safeJson(s.sells), image: s.image_url || '', createdAt: s.created_at, farmVerified: !!s.farm_verified,
  deliveryMode: s.delivery_mode || 'pickup',
  listingCount: s.listing_count || 0,
  rating: { average: s.rating_avg || 0, count: s.rating_count || 0 },
  categories: s.categories ? String(s.categories).split(',') : [],
});
