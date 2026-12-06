// Where photos are kept. By default inside D1; if an R2 bucket is bound as PHOTOS (see README) they go there instead.
// Either way the database holds only a small record and the rest of the site only knows the /api/images/<id> address.
import { b64decode } from './auth.js';

export const usingR2 = (env) => !!env.PHOTOS;
const key = (id) => `img/${id}`;

/** SQL that records one photo. The file bytes are written separately for R2 (see r2Put). */
export function imageInsertStatement(env, rec) {
  return env.DB.prepare(
    'INSERT INTO images (id, owner_id, content_type, storage, data, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).bind(rec.id, rec.ownerId, rec.contentType, usingR2(env) ? 'r2' : 'd1', usingR2(env) ? null : rec.base64, rec.bytes, rec.now);
}

export async function r2Put(env, rec) {
  if (usingR2(env)) await env.PHOTOS.put(key(rec.id), b64decode(rec.base64), { httpMetadata: { contentType: rec.contentType } });
}
export async function r2Delete(env, ids) {
  if (usingR2(env) && ids.length) await env.PHOTOS.delete(ids.map(key));
}

/** Of these image ids, the ones whose bytes live in R2 (so they can be deleted there too). */
export async function r2IdsAmong(env, ids) {
  if (!usingR2(env) || !ids.length) return [];
  const marks = ids.map(() => '?').join(',');
  const { results } = await env.DB.prepare(`SELECT id FROM images WHERE storage = 'r2' AND id IN (${marks})`).bind(...ids).all();
  return results.map((r) => r.id);
}
export async function r2IdsOwnedBy(env, ownerId) {
  if (!usingR2(env)) return [];
  const { results } = await env.DB.prepare("SELECT id FROM images WHERE storage = 'r2' AND owner_id = ?").bind(ownerId).all();
  return results.map((r) => r.id);
}

/** The bytes and type for one photo, or null. */
export async function readImage(env, id) {
  const row = await env.DB.prepare('SELECT content_type, storage, data FROM images WHERE id = ?').bind(id).first();
  if (!row) return null;
  if (row.storage === 'r2') {
    if (!usingR2(env)) return null;
    const obj = await env.PHOTOS.get(key(id));
    return obj ? { type: row.content_type, body: obj.body } : null;
  }
  return { type: row.content_type, body: b64decode(row.data) };
}
