// Admin tools. Every check happens here on the server: the admin page is only a viewer and decides nothing.
// An admin must (1) be logged in, (2) have role 'admin' in the database, and (3) have two-step verification turned on.
// The role can only be set with SQL on your own computer (see the README): there is no way to ask for it through the website.
import { HttpError, json, readJson } from './http.js';
import { requireUser, limitFor } from './ctx.js';
import { emailConfigured } from './email.js';
import { usingR2 } from './storage.js';

export async function requireAdmin(c) {
  const user = await requireUser(c);
  if (user.role !== 'admin') throw new HttpError(403, 'You are not allowed to do that.');
  if (!user.totp_enabled) throw new HttpError(403, 'Turn on two-step verification in your dashboard before using the admin tools.', { code: '2fa_required' });
  await limitFor(c, 'admin', user.id, 120, 60);
  return user;
}
export const log = (c, admin, action, target) =>
  c.env.DB.prepare('INSERT INTO admin_log (id, admin_id, action, target, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), admin.id, action, target || null, c.now);
const pageOf = (sp) => Math.min(1000, Math.max(1, parseInt(sp.get('page') || '1', 10) || 1));
const PAGE = 25;

export async function summary(c) {
  await requireAdmin(c);
  const n = async (sql) => (await c.env.DB.prepare(sql).first()).n;
  return json({
    users: await n('SELECT COUNT(*) AS n FROM users'),
    shops: await n('SELECT COUNT(*) AS n FROM shops'),
    hiddenShops: await n('SELECT COUNT(*) AS n FROM shops WHERE hidden = 1'),
    listings: await n('SELECT COUNT(*) AS n FROM listings'),
    inquiries: await n('SELECT COUNT(*) AS n FROM inquiries'),
    openReports: await n("SELECT COUNT(*) AS n FROM reports WHERE status = 'open'"),
    unverifiedEmails: await n('SELECT COUNT(*) AS n FROM users WHERE email_verified = 0'),
    emailConfigured: emailConfigured(c.env),
    photoStorage: usingR2(c.env) ? 'R2' : 'D1',
  });
}

export async function adminShops(c) {
  await requireAdmin(c);
  const page = pageOf(c.url.searchParams);
  const rows = (await c.env.DB.prepare(
    `SELECT s.id, s.name, s.district, s.hidden, s.farm_verified, s.created_at, u.email AS owner_email, u.phone AS owner_phone, u.email_verified,
            (SELECT COUNT(*) FROM listings l WHERE l.shop_id = s.id) AS listing_count
     FROM shops s JOIN users u ON u.id = s.owner_id ORDER BY s.created_at DESC, s.rowid DESC LIMIT ? OFFSET ?`
  ).bind(PAGE + 1, (page - 1) * PAGE).all()).results;
  return json({ shops: rows.slice(0, PAGE).map((r) => ({
    id: r.id, name: r.name, district: r.district, hidden: !!r.hidden, farmVerified: !!r.farm_verified, createdAt: r.created_at,
    ownerEmail: r.owner_email, ownerPhone: r.owner_phone || '', emailVerified: !!r.email_verified, listingCount: r.listing_count,
  })), page, hasMore: rows.length > PAGE });
}

export async function hideShop(c, id) {
  const admin = await requireAdmin(c);
  const body = await readJson(c.request, 1_000);
  if (typeof body.hidden !== 'boolean') throw new HttpError(400, 'Say whether to hide (true) or show (false) the shop.');
  const shop = await c.env.DB.prepare('SELECT id FROM shops WHERE id = ?').bind(id).first();
  if (!shop) throw new HttpError(404, 'That shop was not found.');
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE shops SET hidden = ? WHERE id = ?').bind(body.hidden ? 1 : 0, id),
    log(c, admin, body.hidden ? 'hide_shop' : 'show_shop', id),
  ]);
  return json({ ok: true, hidden: body.hidden });
}

export async function adminInquiries(c) {
  await requireAdmin(c);
  const page = pageOf(c.url.searchParams);
  const rows = (await c.env.DB.prepare('SELECT * FROM inquiries ORDER BY created_at DESC LIMIT ? OFFSET ?').bind(PAGE + 1, (page - 1) * PAGE).all()).results;
  return json({ inquiries: rows.slice(0, PAGE).map((r) => ({ id: r.id, name: r.name, phone: r.phone, message: r.message, createdAt: r.created_at })), page, hasMore: rows.length > PAGE });
}

export async function deleteInquiry(c, id) {
  const admin = await requireAdmin(c);
  const done = await c.env.DB.prepare('DELETE FROM inquiries WHERE id = ?').bind(id).run();
  if (!done.meta.changes) throw new HttpError(404, 'That message was not found.');
  await log(c, admin, 'delete_inquiry', id).run();
  return json({ ok: true });
}

export async function adminLog(c) {
  await requireAdmin(c);
  const rows = (await c.env.DB.prepare(
    'SELECT a.action, a.target, a.created_at, u.email AS admin_email FROM admin_log a LEFT JOIN users u ON u.id = a.admin_id ORDER BY a.created_at DESC LIMIT 50'
  ).all()).results;
  return json({ entries: rows.map((r) => ({ action: r.action, target: r.target, adminEmail: r.admin_email, createdAt: r.created_at })) });
}

export async function adminReports(c) {
  await requireAdmin(c);
  const page = pageOf(c.url.searchParams);
  const status = ['open', 'actioned', 'dismissed'].includes(c.url.searchParams.get('status')) ? c.url.searchParams.get('status') : 'open';
  const rows = (await c.env.DB.prepare('SELECT * FROM reports WHERE status = ? ORDER BY created_at DESC LIMIT ? OFFSET ?').bind(status, PAGE + 1, (page - 1) * PAGE).all()).results;
  return json({
    reports: rows.slice(0, PAGE).map((r) => ({
      id: r.id, reference: r.id.slice(0, 8), kind: r.kind, name: r.name, email: r.email, url: r.url, details: r.details,
      work: r.work || '', signature: r.signature || '', statements: !!r.statements, status: r.status, createdAt: r.created_at,
    })),
    page, status, hasMore: rows.length > PAGE,
  });
}

export async function setReportStatus(c, id) {
  const admin = await requireAdmin(c);
  const body = await readJson(c.request, 1_000);
  if (!['open', 'actioned', 'dismissed'].includes(body.status)) throw new HttpError(400, 'Status must be open, actioned or dismissed.');
  const done = await c.env.DB.prepare('UPDATE reports SET status = ? WHERE id = ?').bind(body.status, id).run();
  if (!done.meta.changes) throw new HttpError(404, 'That report was not found.');
  await log(c, admin, 'report_' + body.status, id).run();
  return json({ ok: true, status: body.status });
}

/** The "Verified farm" badge. An admin switches it on only after checking the farm (a visit, a call, documents: your own process). */
export async function setFarmVerified(c, id) {
  const admin = await requireAdmin(c);
  const body = await readJson(c.request, 1_000);
  if (typeof body.verified !== 'boolean') throw new HttpError(400, 'Say whether to verify (true) or remove the badge (false).');
  const shop = await c.env.DB.prepare('SELECT id FROM shops WHERE id = ?').bind(id).first();
  if (!shop) throw new HttpError(404, 'That shop was not found.');
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE shops SET farm_verified = ? WHERE id = ?').bind(body.verified ? 1 : 0, id),
    log(c, admin, body.verified ? 'verify_farm' : 'unverify_farm', id),
  ]);
  return json({ ok: true, verified: body.verified });
}

const r2 = (n) => Math.round(n * 100) / 100;

/** Sales and FarmLink's own earnings over the last 7, 30, 90 or 365 days. Cancelled orders are not counted as sales. */
export async function analytics(c) {
  await requireAdmin(c);
  const asked = Number(c.url.searchParams.get('days'));
  const days = [7, 30, 90, 365].includes(asked) ? asked : 30;
  const since = c.now - days * 86400;
  const db = c.env.DB;
  const totals = await db.prepare(
    "SELECT COUNT(*) AS parts, COUNT(DISTINCT order_id) AS orders, COALESCE(SUM(subtotal),0) AS gross, COALESCE(SUM(platform_fee),0) AS fees, COALESCE(SUM(delivery_fee),0) AS delivery FROM order_parts WHERE status != 'cancelled' AND created_at >= ?"
  ).bind(since).first();
  const byStatus = (await db.prepare('SELECT status, COUNT(*) AS n FROM order_parts WHERE created_at >= ? GROUP BY status').bind(since).all()).results;
  const top = (await db.prepare(
    "SELECT shop_name, SUM(subtotal) AS sales, COUNT(*) AS n FROM order_parts WHERE status != 'cancelled' AND created_at >= ? GROUP BY COALESCE(shop_id, shop_name) ORDER BY sales DESC LIMIT 5"
  ).bind(since).all()).results;
  const daily = (await db.prepare(
    "SELECT date(created_at, 'unixepoch') AS day, COUNT(*) AS n, SUM(subtotal) AS sales FROM order_parts WHERE status != 'cancelled' AND created_at >= ? GROUP BY day ORDER BY day"
  ).bind(since).all()).results;
  const owed = await db.prepare("SELECT COALESCE(SUM(subtotal - platform_fee + delivery_fee),0) AS owed FROM order_parts WHERE status = 'completed' AND payment_status = 'paid' AND payout_status = 'pending'").first();
  const newFarms = await db.prepare('SELECT COUNT(*) AS n FROM shops WHERE created_at >= ?').bind(since).first();
  const reviews = await db.prepare('SELECT COUNT(*) AS n, COALESCE(AVG(rating),0) AS avg FROM reviews WHERE hidden = 0').first();
  return json({
    days, orders: totals.orders, farmOrders: totals.parts, grossSales: r2(totals.gross), platformFees: r2(totals.fees), deliveryFees: r2(totals.delivery),
    feePercent: Number(c.env.PLATFORM_FEE_PERCENT ?? 0) || 0,
    byStatus: Object.fromEntries(byStatus.map((s) => [s.status, s.n])),
    topFarms: top.map((t) => ({ name: t.shop_name, sales: r2(t.sales), orders: t.n })),
    daily: daily.map((x) => ({ day: x.day, orders: x.n, sales: r2(x.sales) })),
    owedToFarmers: r2(owed.owed), newFarms: newFarms.n,
    reviews: { count: reviews.n, average: Math.round(reviews.avg * 10) / 10 },
  });
}

const OWED_WHERE = "p.status = 'completed' AND p.payment_status = 'paid' AND p.payout_status = 'pending'";

/** What FarmLink owes each farmer: finished, paid-for orders that have not been paid out yet. */
export async function payouts(c) {
  await requireAdmin(c);
  const rows = (await c.env.DB.prepare(
    `SELECT p.shop_id, COALESCE(s.name, p.shop_name) AS shop_name, s.payout_ecocash, COUNT(*) AS parts, SUM(p.subtotal - p.platform_fee + p.delivery_fee) AS owed
     FROM order_parts p LEFT JOIN shops s ON s.id = p.shop_id WHERE ${OWED_WHERE} AND p.shop_id IS NOT NULL
     GROUP BY p.shop_id ORDER BY owed DESC`
  ).all()).results;
  return json({ payouts: rows.filter((r) => r.owed > 0).map((r) => ({ shopId: r.shop_id, shopName: r.shop_name, ecocash: r.payout_ecocash || '', orders: r.parts, owed: r2(r.owed) })) });
}

/** After you have sent a farmer their money, mark it. You must give the amount you sent: if more orders arrived in the meantime it refuses. */
export async function markPayout(c, shopId) {
  const admin = await requireAdmin(c);
  const body = await readJson(c.request, 1_000);
  const expected = Number(body.expected);
  if (!Number.isFinite(expected) || expected <= 0) throw new HttpError(400, 'Give the amount you paid out.');
  const row = await c.env.DB.prepare(`SELECT COALESCE(SUM(p.subtotal - p.platform_fee + p.delivery_fee),0) AS owed FROM order_parts p WHERE p.shop_id = ? AND ${OWED_WHERE}`).bind(shopId).first();
  if (Math.abs(r2(row.owed) - r2(expected)) > 0.001) {
    throw new HttpError(409, `The amount owed is now $${r2(row.owed).toFixed(2)}, not $${r2(expected).toFixed(2)}. Refresh and check before paying.`, { owed: r2(row.owed) });
  }
  const done = await c.env.DB.prepare(`UPDATE order_parts SET payout_status = 'paid_out', updated_at = ? WHERE shop_id = ? AND status = 'completed' AND payment_status = 'paid' AND payout_status = 'pending'`).bind(c.now, shopId).run();
  await log(c, admin, 'payout_marked', `${shopId} $${r2(expected).toFixed(2)} (${done.meta.changes} orders)`).run();
  return json({ ok: true, orders: done.meta.changes, amount: r2(expected) });
}

export async function adminReviews(c) {
  await requireAdmin(c);
  const page = pageOf(c.url.searchParams);
  const rows = (await c.env.DB.prepare(
    'SELECT r.*, s.name AS shop_name FROM reviews r JOIN shops s ON s.id = r.shop_id ORDER BY r.created_at DESC LIMIT ? OFFSET ?'
  ).bind(PAGE + 1, (page - 1) * PAGE).all()).results;
  return json({ reviews: rows.slice(0, PAGE).map((r) => ({ id: r.id, shopName: r.shop_name, rating: r.rating, comment: r.comment, name: r.buyer_first_name, hidden: !!r.hidden, createdAt: r.created_at })), page, hasMore: rows.length > PAGE });
}

export async function hideReview(c, id) {
  const admin = await requireAdmin(c);
  const body = await readJson(c.request, 1_000);
  if (typeof body.hidden !== 'boolean') throw new HttpError(400, 'Say whether to hide (true) or show (false) the review.');
  const done = await c.env.DB.prepare('UPDATE reviews SET hidden = ? WHERE id = ?').bind(body.hidden ? 1 : 0, id).run();
  if (!done.meta.changes) throw new HttpError(404, 'That review was not found.');
  await log(c, admin, body.hidden ? 'hide_review' : 'show_review', id).run();
  return json({ ok: true, hidden: body.hidden });
}
