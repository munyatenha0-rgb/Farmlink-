// Input validation. Everything a browser sends is treated as untrusted.
import { HttpError } from './http.js';

export const CATEGORIES = ['vegetables', 'produce', 'grain', 'eggs', 'poultry', 'cattle', 'dairy'];
export const MAX_IMAGE_BYTES = 350_000;           // after the browser has already shrunk it
export const MAX_REQUEST_IMAGE_BYTES = 3_400_000; // all photos in one request

// single-line text: collapse whitespace, drop control characters
export function text(value, label, { min = 0, max = 200 } = {}) {
  const s = String(value ?? '').replace(/\s+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (s.length < min) throw new HttpError(400, min === 1 ? `${label} is required.` : `${label} is too short.`);
  if (s.length > max) throw new HttpError(400, `${label} is too long (most ${max} characters).`);
  return s;
}

// multi-line text (captions): keeps line breaks, drops control characters, never more than one blank line in a row
export function multiline(value, label, { min = 0, max = 600 } = {}) {
  const s = String(value ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '')
    .replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (s.length < min) throw new HttpError(400, min === 1 ? `${label} is required.` : `${label} is too short.`);
  if (s.length > max) throw new HttpError(400, `${label} is too long (most ${max} characters).`);
  return s;
}

export function email(value) {
  const s = String(value ?? '').trim().toLowerCase();
  if (s.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw new HttpError(400, 'Please enter a valid email address.', { field: 'email' });
  return s;
}

export function phone(value) {
  const s = String(value ?? '').trim();
  const digits = s.replace(/\D/g, '');
  if (!/^[0-9+()\-\s]{7,24}$/.test(s) || digits.length < 9 || digits.length > 15) {
    throw new HttpError(400, 'Please enter a phone number buyers can reach you on.', { field: 'phone' });
  }
  return s;
}

export function password(value) {
  const s = String(value ?? '');
  if (s.length < 8) throw new HttpError(400, 'Choose a password with at least 8 characters.', { field: 'password' });
  if (s.length > 200) throw new HttpError(400, 'That password is too long.', { field: 'password' });
  return s;
}

/** "Price on request", or a number above 0 with at most two decimals. Returned as a clean string. */
export function price(value) {
  if (typeof value === 'string' && value.trim().toLowerCase() === 'price on request') return 'Price on request';
  const s = String(value ?? '').trim();
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(s) || Number(s) <= 0) {
    throw new HttpError(400, 'Enter a price above 0, or choose "Price on request".', { field: 'price' });
  }
  return String(Math.round(Number(s) * 100) / 100);
}

export function sells(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(/[,;\n]+/);
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const item = text(raw, 'A product name', { max: 40 });
    if (!item || seen.has(item.toLowerCase())) continue;
    seen.add(item.toLowerCase());
    out.push(item.charAt(0).toUpperCase() + item.slice(1));
  }
  if (out.length === 0) throw new HttpError(400, 'Tell us at least one thing you sell.', { field: 'sells' });
  if (out.length > 15) throw new HttpError(400, 'You can list up to 15 things you sell.', { field: 'sells' });
  return out;
}

/** A YYYY-MM-DD harvest date, or null when left blank. */
export function harvestDate(value) {
  if (value === undefined || value === null || value === '') return null;
  const s = String(value).trim();
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00Z`) : null;
  if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
    throw new HttpError(400, 'Choose a real harvest date.', { field: 'harvestDate' });
  }
  const now = Date.now();
  if (d.getTime() > now + 2 * 86_400_000) throw new HttpError(400, 'The harvest date cannot be in the future.', { field: 'harvestDate' });
  if (d.getTime() < now - 800 * 86_400_000) throw new HttpError(400, 'That harvest date is too long ago to be fresh produce.', { field: 'harvestDate' });
  return s;
}
const flag = (x) => (x === true || x === 1 || x === '1' ? 1 : 0);
/** "20" means 20 in stock. Anything else ("a few crates") is just text and nothing is counted. */
export const stockFrom = (qty) => (/^\d{1,6}$/.test(String(qty).trim()) ? Number(qty) : null);

/** Money to two decimals, between 0 and a sensible maximum. */
export function money(value, label, max = 1000) {
  const s = String(value ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s) || Number(s) > max) throw new HttpError(400, `${label} must be an amount between 0 and ${max}.`, { field: 'deliveryFee' });
  return Number(s);
}

export function shopFields(body) {
  if (!body || typeof body !== 'object') throw new HttpError(400, 'Shop details are missing.');
  return {
    name: text(body.name, 'Your farm or shop name', { min: 1, max: 80 }),
    district: text(body.district, 'Where your farm is', { min: 1, max: 80 }),
    description: text(body.description, 'Your farm description', { min: 1, max: 600 }),
    sells: sells(body.sells),
    // delivery settings are optional: leaving them out keeps whatever the shop already has
    deliveryMode: body.deliveryMode === undefined ? undefined
      : (['pickup', 'delivery', 'both'].includes(body.deliveryMode) ? body.deliveryMode : (() => { throw new HttpError(400, 'Choose pickup, delivery or both.', { field: 'deliveryMode' }); })()),
    deliveryFee: body.deliveryFee === undefined ? undefined : money(body.deliveryFee, 'The delivery fee'),
    deliveryAreas: body.deliveryAreas === undefined ? undefined : text(body.deliveryAreas, 'Where you deliver', { max: 200 }),
  };
}

export function listingFields(body) {
  const out = listingFieldsRaw(body);
  out.stock = stockFrom(out.qty);
  return out;
}
function listingFieldsRaw(body) {
  if (!body || typeof body !== 'object') throw new HttpError(400, 'Product details are missing.');
  const category = CATEGORIES.includes(body.category) ? body.category : 'produce';
  return {
    name: text(body.name, 'The product name', { min: 1, max: 80 }),
    category,
    price: price(body.price),
    unit: text(body.unit, 'How it is sold (per kg, per bird...)', { min: 1, max: 40 }),
    qty: text(body.qty, 'The quantity', { max: 20 }),
    description: text(body.description, 'The product description', { max: 200 }),
    harvestDate: harvestDate(body.harvestDate),
    organic: flag(body.organic),
    bulk: flag(body.bulk),
  };
}

const DATA_URL = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/;

function looksLike(type, base64) {
  let head;
  try { head = atob(base64.slice(0, 16)); } catch { return false; }
  const b = [...head].map((c) => c.charCodeAt(0));
  if (type === 'image/jpeg') return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (type === 'image/png') return b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
  if (type === 'image/webp') return head.slice(0, 4) === 'RIFF' && head.slice(8, 12) === 'WEBP';
  return false;
}

/**
 * Works out what a request wants done with a photo field.
 *   undefined / null / ""      -> { action: 'remove' }   (callers check "was the field sent at all" separately)
 *   the photo already in use   -> { action: 'keep' }
 *   a data: URL                -> { action: 'new', contentType, base64, bytes }  (type and file header are checked)
 * Anything else is refused, so nobody can point their shop at somebody else's photo or an outside website.
 */
export function parseImage(value, currentUrl = null) {
  if (value === null || value === undefined || value === '') return { action: 'remove' };
  if (typeof value !== 'string') throw new HttpError(400, 'That photo could not be used.');
  if (currentUrl && value === currentUrl) return { action: 'keep' };
  if (value.length > 520_000) throw new HttpError(413, 'That photo is too large. Try a smaller one.');
  const m = DATA_URL.exec(value);
  if (!m || !looksLike(m[1], m[2])) throw new HttpError(400, 'That photo could not be used. Please choose a JPEG, PNG or WebP image.');
  const base64 = m[2];
  const pad = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const bytes = Math.floor((base64.length * 3) / 4) - pad;
  if (bytes > MAX_IMAGE_BYTES) throw new HttpError(413, 'That photo is too large. Try a smaller one.');
  return { action: 'new', contentType: m[1], base64, bytes };
}

/** The numeric form of a validated price, for sorting and filtering. "Price on request" has none. */
export const priceNumber = (cleanPrice) => (cleanPrice === 'Price on request' ? null : Number(cleanPrice));

/** Change this date whenever the Terms, EULA or Privacy Policy change in a way people must re-accept. Stored with each sign-up. */
export const TERMS_VERSION = '2026-11-15';
