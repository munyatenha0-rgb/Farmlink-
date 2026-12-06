// Orders: a buyer checks out (no account needed), each farm gets its own part to manage, buyers can track and review.
// The server works out every price and total itself. Nothing the browser says about money is trusted.
import { HttpError, json, readJson } from './http.js';
import * as v from './validate.js';
import { limitFor, requireUser, needVerified } from './ctx.js';
import { sendEmail, orderMessages } from './email.js';

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // no look-alikes (0 O 1 I L)
const makeCode = () => 'FL-' + Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
const r2 = (n) => Math.round(n * 100) / 100;
export const phoneKey = (p) => String(p).replace(/\D/g, '').slice(-9);
const UUID = /^[0-9a-f-]{36}$/;
const forField = (field, fn) => { try { return fn(); } catch (e) { if (e && e.status === 400) e.extra = { ...e.extra, field }; throw e; } };
const feePercent = (env) => Math.min(50, Math.max(0, Number(env.PLATFORM_FEE_PERCENT ?? 0) || 0));

// ---------- shapes sent to browsers ----------
const itemOut = (i) => ({ name: i.name, unit: i.unit, price: i.price, quantity: i.quantity, lineTotal: i.line_total });
const partOut = (p, items, extra = {}) => ({
  id: p.id, shopId: p.shop_id, shopName: p.shop_name, subtotal: p.subtotal, deliveryFee: p.delivery_fee,
  status: p.status, paymentStatus: p.payment_status, items: (items || []).map(itemOut), ...extra,
});

async function itemsByPart(env, partIds) {
  const map = new Map();
  if (!partIds.length) return map;
  const marks = partIds.map(() => '?').join(',');
  const { results } = await env.DB.prepare(`SELECT * FROM order_items WHERE part_id IN (${marks}) ORDER BY rowid`).bind(...partIds).all();
  for (const i of results) { if (!map.has(i.part_id)) map.set(i.part_id, []); map.get(i.part_id).push(i); }
  return map;
}

/** An order as its buyer sees it: no farm contact details, no fees. */
async function buyerOrderOut(env, order) {
  const parts = (await env.DB.prepare('SELECT * FROM order_parts WHERE order_id = ? ORDER BY rowid').bind(order.id).all()).results;
  const ids = parts.map((p) => p.id);
  const items = await itemsByPart(env, ids);
  const reviewed = new Set();
  if (ids.length) {
    const marks = ids.map(() => '?').join(',');
    for (const r of (await env.DB.prepare(`SELECT part_id FROM reviews WHERE part_id IN (${marks})`).bind(...ids).all()).results) reviewed.add(r.part_id);
  }
  return {
    code: order.code, buyerName: order.buyer_name, deliveryMethod: order.delivery_method, deliveryAddress: order.delivery_address || '',
    paymentMethod: order.payment_method, note: order.note || '', total: order.total, createdAt: order.created_at,
    parts: parts.map((p) => partOut(p, items.get(p.id), { canReview: p.status === 'completed' && !reviewed.has(p.id), reviewed: reviewed.has(p.id) })),
  };
}

// ---------- placing an order ----------
export async function createOrder(c) {
  await limitFor(c, 'order-ip', c.ip, 10, 3600, 'You have placed several orders already. Please try again in an hour.');
  const body = await readJson(c.request, 30_000);
  if (body.acceptTerms !== true) throw new HttpError(400, 'Please agree to the Terms of Service to place your order.', { field: 'acceptTerms' });

  const buyer = body.buyer || {};
  const name = forField('name', () => v.text(buyer.name, 'Your name', { min: 1, max: 80 }));
  const phone = forField('phone', () => v.phone(buyer.phone));
  const email = buyer.email ? forField('email', () => v.email(buyer.email)) : null;
  const key = phoneKey(phone);
  await limitFor(c, 'order-phone', key, 5, 3600, 'This phone number has placed several orders already. Please try again in an hour.');
  const note = forField('note', () => v.text(body.note, 'Your note', { max: 300 }));
  const deliveryMethod = body.deliveryMethod === 'delivery' ? 'delivery' : body.deliveryMethod === 'pickup' ? 'pickup' : null;
  if (!deliveryMethod) throw new HttpError(400, 'Choose pickup or delivery.', { field: 'deliveryMethod' });
  const address = deliveryMethod === 'delivery' ? forField('address', () => v.text(body.address, 'The delivery address', { min: 5, max: 200 })) : null;
  const paymentMethod = body.paymentMethod === 'ecocash' ? 'ecocash' : body.paymentMethod === 'cash' ? 'cash' : null;
  if (!paymentMethod) throw new HttpError(400, 'Choose how you will pay.', { field: 'paymentMethod' });

  if (!Array.isArray(body.items) || !body.items.length) throw new HttpError(400, 'Your order is empty.', { field: 'items' });
  if (body.items.length > 30) throw new HttpError(400, 'An order can have up to 30 different products.', { field: 'items' });
  const wanted = new Map();
  for (const it of body.items) {
    const id = String((it && it.listingId) ?? '');
    const q = Number(it && it.quantity);
    if (!UUID.test(id) || !Number.isInteger(q) || q < 1 || q > 1000) throw new HttpError(400, 'One of the items in your order is not valid.', { field: 'items' });
    wanted.set(id, Math.min(1000, (wanted.get(id) || 0) + q));
  }

  const ids = [...wanted.keys()];
  const marks = ids.map(() => '?').join(',');
  const rows = (await c.env.DB.prepare(
    `SELECT l.id, l.name, l.unit, l.price_num, l.stock, l.shop_id, s.name AS shop_name, s.delivery_mode, s.delivery_fee, s.hidden,
            u.email_verified, u.email AS owner_email, u.name AS owner_name
     FROM listings l JOIN shops s ON s.id = l.shop_id JOIN users u ON u.id = s.owner_id WHERE l.id IN (${marks})`
  ).bind(...ids).all()).results;
  const byId = new Map(rows.map((r) => [r.id, r]));

  const farms = new Map();
  for (const id of ids) {
    const r = byId.get(id);
    if (!r || r.hidden || (needVerified(c.env) && !r.email_verified)) {
      throw new HttpError(400, 'Something in your order is no longer available. Please check your cart.', { field: 'items' });
    }
    if (r.price_num === null) throw new HttpError(400, `${r.name} has no fixed price. Please ask ${r.shop_name} for a price directly.`, { field: 'items' });
    const qty = wanted.get(id);
    if (r.stock !== null && r.stock < qty) {
      throw new HttpError(409, r.stock === 0 ? `${r.name} is sold out.` : `Only ${r.stock} of ${r.name} left.`, { field: 'items' });
    }
    if (!farms.has(r.shop_id)) farms.set(r.shop_id, { shopId: r.shop_id, shopName: r.shop_name, mode: r.delivery_mode, fee: r.delivery_fee, ownerEmail: r.owner_email, ownerName: r.owner_name, lines: [] });
    farms.get(r.shop_id).lines.push({ id, name: r.name, unit: r.unit, price: r.price_num, quantity: qty, total: r2(r.price_num * qty), tracked: r.stock !== null });
  }

  const pct = feePercent(c.env);
  const parts = [];
  for (const f of farms.values()) {
    if (deliveryMethod === 'delivery' && f.mode === 'pickup') throw new HttpError(400, `${f.shopName} does not deliver. Choose pickup, or remove its products.`, { field: 'deliveryMethod' });
    if (deliveryMethod === 'pickup' && f.mode === 'delivery') throw new HttpError(400, `${f.shopName} only delivers. Choose delivery, or remove its products.`, { field: 'deliveryMethod' });
    const subtotal = r2(f.lines.reduce((s, l) => s + l.total, 0));
    const deliveryFee = deliveryMethod === 'delivery' ? r2(f.fee) : 0;
    parts.push({ ...f, id: crypto.randomUUID(), subtotal, deliveryFee, platformFee: r2((subtotal * pct) / 100) });
  }
  const total = r2(parts.reduce((s, p) => s + p.subtotal + p.deliveryFee, 0));

  const orderId = crypto.randomUUID();
  for (let attempt = 0; attempt < 4; attempt++) {
    const code = makeCode();
    const statements = [
      c.env.DB.prepare('INSERT INTO orders (id, code, buyer_name, buyer_phone, buyer_phone_key, buyer_email, delivery_method, delivery_address, note, payment_method, total, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(orderId, code, name, phone, key, email, deliveryMethod, address, note || null, paymentMethod, total, c.now),
    ];
    for (const p of parts) {
      statements.push(c.env.DB.prepare('INSERT INTO order_parts (id, order_id, shop_id, shop_name, subtotal, delivery_fee, platform_fee, status, payment_status, payout_status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(p.id, orderId, p.shopId, p.shopName, p.subtotal, p.deliveryFee, p.platformFee, 'new', 'unpaid', 'pending', c.now, c.now));
      for (const l of p.lines) {
        statements.push(c.env.DB.prepare('INSERT INTO order_items (id, part_id, listing_id, name, unit, price, quantity, line_total) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(crypto.randomUUID(), p.id, l.id, l.name, l.unit, l.price, l.quantity, l.total));
        // The database refuses to let stock go below zero, so two buyers can never both get the last one.
        if (l.tracked) statements.push(c.env.DB.prepare('UPDATE listings SET stock = stock - ? WHERE id = ?').bind(l.quantity, l.id));
      }
    }
    try {
      await c.env.DB.batch(statements);
    } catch (err) {
      const m = String(err && err.message);
      if (/CHECK constraint/i.test(m)) throw new HttpError(409, 'Someone just bought the last of one of these items. Please check your cart and try again.', { field: 'items' });
      if (/UNIQUE/i.test(m) && attempt < 3) continue;   // the (very unlikely) chance that the code already exists: pick another
      throw err;
    }
    const order = await c.env.DB.prepare('SELECT * FROM orders WHERE id = ?').bind(orderId).first();

    // tell everyone, without making the buyer wait for it
    c.exec.waitUntil((async () => {
      const mails = parts.map((p) => sendEmail(c.env, {
        to: p.ownerEmail,
        ...orderMessages.newForFarmer(p.ownerName, order, { subtotal: p.subtotal, delivery_fee: p.deliveryFee },
          p.lines.map((l) => ({ name: l.name, unit: l.unit, price: l.price, quantity: l.quantity, line_total: l.total }))),
      }));
      if (email) mails.push(sendEmail(c.env, { to: email, ...orderMessages.confirmationForBuyer(order, parts.map((p) => ({ shop_name: p.shopName }))) }));
      await Promise.allSettled(mails);
    })());
    return json({ order: await buyerOrderOut(c.env, order) }, 201);
  }
  throw new HttpError(500, 'Something went wrong on our side. Please try again.');
}

// ---------- buyer: track an order and review ----------
async function findBuyerOrder(c, codeIn, phoneIn) {
  const code = String(codeIn ?? '').trim().toUpperCase();
  let key = '';
  try { key = phoneKey(v.phone(phoneIn)); } catch { key = ''; }
  await limitFor(c, 'order-lookup-code', code || 'none', 10, 900, 'Too many tries for this order. Please wait 15 minutes.');
  const order = key.length === 9 && /^FL-[A-Z0-9]{6}$/.test(code)
    ? await c.env.DB.prepare('SELECT * FROM orders WHERE code = ? AND buyer_phone_key = ?').bind(code, key).first() : null;
  // the same answer for "no such code" and "wrong phone", so the form can't be used to find out which codes exist
  if (!order) throw new HttpError(404, 'We could not find an order with that code and phone number.');
  return order;
}

export async function lookupOrder(c) {
  await limitFor(c, 'order-lookup-ip', c.ip, 20, 900);
  const body = await readJson(c.request, 2_000);
  return json({ order: await buyerOrderOut(c.env, await findBuyerOrder(c, body.code, body.phone)) });
}

export async function postReview(c) {
  await limitFor(c, 'review-ip', c.ip, 10, 3600, 'You have sent several reviews already. Please try again later.');
  const body = await readJson(c.request, 4_000);
  const order = await findBuyerOrder(c, body.code, body.phone);
  const rating = Number(body.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new HttpError(400, 'Choose a rating from 1 to 5 stars.', { field: 'rating' });
  const comment = forField('comment', () => v.text(body.comment, 'Your review', { max: 500 }));
  const part = await c.env.DB.prepare('SELECT * FROM order_parts WHERE id = ? AND order_id = ?').bind(String(body.partId ?? ''), order.id).first();
  if (!part) throw new HttpError(404, 'That part of your order was not found.');
  if (!part.shop_id) throw new HttpError(409, 'This farm is no longer on FarmLink, so it cannot be reviewed.');
  if (part.status !== 'completed') throw new HttpError(409, 'You can review a farm once your order from it is complete.');
  try {
    await c.env.DB.prepare('INSERT INTO reviews (id, shop_id, part_id, rating, comment, buyer_first_name, hidden, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)')
      .bind(crypto.randomUUID(), part.shop_id, part.id, rating, comment, order.buyer_name.split(' ')[0].slice(0, 30), c.now).run();
  } catch (err) {
    if (/UNIQUE/i.test(String(err && err.message))) throw new HttpError(409, 'You have already reviewed this order.');
    throw err;
  }
  return json({ ok: true }, 201);
}

// ---------- the farmer's orders ----------
async function myShop(c, user) {
  const shop = await c.env.DB.prepare('SELECT id, name FROM shops WHERE owner_id = ?').bind(user.id).first();
  if (!shop) throw new HttpError(400, 'Set up your shop first.');
  return shop;
}
const PAGE = 20;

export async function myOrders(c) {
  const user = await requireUser(c);
  const shop = await myShop(c, user);
  const sp = c.url.searchParams;
  const view = ['open', 'completed', 'cancelled', 'all'].includes(sp.get('view')) ? sp.get('view') : 'open';
  const page = Math.min(1000, Math.max(1, parseInt(sp.get('page') || '1', 10) || 1));
  const filter = { open: "p.status IN ('new','confirmed','ready')", completed: "p.status = 'completed'", cancelled: "p.status = 'cancelled'", all: '1 = 1' }[view];
  const rows = (await c.env.DB.prepare(
    `SELECT p.*, o.code, o.buyer_name, o.buyer_phone, o.buyer_email, o.delivery_method, o.delivery_address, o.note, o.payment_method
     FROM order_parts p JOIN orders o ON o.id = p.order_id WHERE p.shop_id = ? AND ${filter}
     ORDER BY p.created_at DESC, p.rowid DESC LIMIT ? OFFSET ?`
  ).bind(shop.id, PAGE + 1, (page - 1) * PAGE).all()).results;
  const shown = rows.slice(0, PAGE);
  const items = await itemsByPart(c.env, shown.map((p) => p.id));
  const counts = (await c.env.DB.prepare(
    "SELECT SUM(status IN ('new','confirmed','ready')) AS open_n, SUM(status = 'new') AS new_n FROM order_parts WHERE shop_id = ?"
  ).bind(shop.id).first());
  return json({
    orders: shown.map((p) => partOut(p, items.get(p.id), {
      code: p.code, buyerName: p.buyer_name, buyerPhone: p.buyer_phone, buyerEmail: p.buyer_email || '',
      deliveryMethod: p.delivery_method, deliveryAddress: p.delivery_address || '', note: p.note || '', paymentMethod: p.payment_method,
      platformFee: p.platform_fee, youReceive: r2(p.subtotal - p.platform_fee + p.delivery_fee), payoutStatus: p.payout_status, createdAt: p.created_at,
    })),
    view, page, hasMore: rows.length > PAGE, openCount: counts.open_n || 0, newCount: counts.new_n || 0,
  });
}

const NEXT = { new: ['confirmed', 'cancelled'], confirmed: ['ready', 'cancelled'], ready: ['completed', 'cancelled'] };

export async function setPartStatus(c, partId) {
  const user = await requireUser(c);
  const shop = await myShop(c, user);
  const body = await readJson(c.request, 1_000);
  await limitFor(c, 'order-update', user.id, 120, 3600);
  const part = await c.env.DB.prepare('SELECT * FROM order_parts WHERE id = ? AND shop_id = ?').bind(partId, shop.id).first();
  if (!part) throw new HttpError(404, 'That order was not found.');
  const to = String(body.status ?? '');
  if (!(NEXT[part.status] || []).includes(to)) {
    throw new HttpError(409, part.status === 'completed' || part.status === 'cancelled' ? 'This order is already finished and cannot change.' : `An order that is ${part.status} cannot go straight to ${to}.`);
  }
  const statements = [
    // only changes if it is still in the state we just read, so two taps or two devices can't clash
    c.env.DB.prepare('UPDATE order_parts SET status = ?, updated_at = ? WHERE id = ? AND status = ?').bind(to, c.now, part.id, part.status),
  ];
  if (to === 'cancelled') {
    const items = (await c.env.DB.prepare('SELECT listing_id, quantity FROM order_items WHERE part_id = ?').bind(part.id).all()).results;
    for (const i of items) if (i.listing_id) statements.push(c.env.DB.prepare('UPDATE listings SET stock = stock + ? WHERE id = ? AND stock IS NOT NULL').bind(i.quantity, i.listing_id));
  }
  const res = await c.env.DB.batch(statements);
  if (res[0].meta.changes !== 1) throw new HttpError(409, 'This order was just changed somewhere else. Please refresh.');

  const order = await c.env.DB.prepare('SELECT * FROM orders WHERE id = ?').bind(part.order_id).first();
  if (order && order.buyer_email) {
    c.exec.waitUntil(sendEmail(c.env, { to: order.buyer_email, ...orderMessages.statusForBuyer(order, part, to) }));
  }
  return json({ ok: true, status: to });
}

export async function setPartPaid(c, partId) {
  const user = await requireUser(c);
  const shop = await myShop(c, user);
  const body = await readJson(c.request, 1_000);
  if (typeof body.paid !== 'boolean') throw new HttpError(400, 'Say whether the payment has arrived (true) or not (false).');
  const part = await c.env.DB.prepare('SELECT * FROM order_parts WHERE id = ? AND shop_id = ?').bind(partId, shop.id).first();
  if (!part) throw new HttpError(404, 'That order was not found.');
  if (part.status === 'cancelled') throw new HttpError(409, 'A cancelled order cannot be marked as paid.');
  if (part.payout_status === 'paid_out') throw new HttpError(409, 'FarmLink has already paid you for this order, so it cannot change.');
  await c.env.DB.prepare('UPDATE order_parts SET payment_status = ?, updated_at = ? WHERE id = ?').bind(body.paid ? 'paid' : 'unpaid', c.now, part.id).run();
  return json({ ok: true, paymentStatus: body.paid ? 'paid' : 'unpaid' });
}
