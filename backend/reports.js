// Complaints about content: copyright notices and other reports. Anyone may send one; only admins can read them.
import { HttpError, json, readJson } from './http.js';
import * as v from './validate.js';
import { limitFor } from './ctx.js';

// Tell the form which box a problem belongs to.
const forField = (field, fn) => {
  try { return fn(); } catch (e) { if (e && e.status === 400) e.extra = { ...e.extra, field }; throw e; }
};

export async function submitReport(c) {
  await limitFor(c, 'report-ip', c.ip, 5, 3600, 'You have sent several reports already. Please try again in an hour, or email us.');
  const body = await readJson(c.request, 12_000);
  const kind = body.kind === 'copyright' ? 'copyright' : body.kind === 'other' ? 'other' : null;
  if (!kind) throw new HttpError(400, 'Choose what kind of report this is.', { field: 'kind' });
  const name = forField('name', () => v.text(body.name, 'Your name', { min: 1, max: 80 }));
  const address = forField('email', () => v.email(body.email));
  await limitFor(c, 'report-email', address, 3, 3600, 'You have sent several reports from this address already. Please try again in an hour.');
  const url = String(body.url ?? '').trim();
  if (!/^https?:\/\/[^\s]{4,480}$/i.test(url)) throw new HttpError(400, 'Paste the full web address of the page you are reporting (it starts with https://).', { field: 'url' });
  const details = forField('details', () => v.text(body.details, 'Details', { min: 10, max: 2000 }));

  let work = null, signature = null, statements = 0;
  if (kind === 'copyright') {
    work = forField('work', () => v.text(body.work, 'The original work', { min: 3, max: 500 }));
    signature = forField('signature', () => v.text(body.signature, 'Your signature', { min: 2, max: 80 }));
    if (body.statements !== true) {
      throw new HttpError(400, 'Please tick the box to confirm the statements. A copyright notice cannot be accepted without them.', { field: 'statements' });
    }
    statements = 1;
  }
  const id = crypto.randomUUID();
  await c.env.DB.prepare(
    'INSERT INTO reports (id, kind, name, email, url, details, work, signature, statements, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(id, kind, name, address, url, details, work, signature, statements, 'open', c.now).run();
  return json({ ok: true, reference: id.slice(0, 8) }, 201);
}
