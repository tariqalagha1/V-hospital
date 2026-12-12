/**
 * The administration module (HM7-18).
 *
 * The reference keeps this area behind `Base_AdministrationModule_Access` and splits it into external medics and
 * institution report templates. Neither is clinical data: an external medic is a directory entry, a report template
 * is a document the hospital prints. Both are administrator-managed, and a template's body is superseded by version
 * rather than edited in place, because a report that changed its wording must still be readable as it was issued.
 */

import { audit, now } from '../db/lib.mjs';
import { withTx } from '../db/tx.mjs';
import { HttpError } from './errors.mjs';

const clean = (v) => (v == null ? null : String(v).trim() || null);

export const addExternalMedic = (db, { name, organisation = null, speciality = null, phone = null, email = null, actorId = null }) =>
  withTx(db, () => {
    if (!clean(name)) throw new HttpError(400, 'name_required', 'an external medic needs a name');
    try {
      const r = db.prepare(`insert into external_medic(name, organisation, speciality, phone, email, created_at, created_by)
                            values (?, ?, ?, ?, ?, ?, ?)`)
        .run(clean(name), clean(organisation), clean(speciality), clean(phone), clean(email), now(), actorId);
      audit(db, { actorId, action: 'administration.external_medic.create', entity: 'external_medic',
        entityId: Number(r.lastInsertRowid) });
      return db.prepare('select * from external_medic where id = ?').get(Number(r.lastInsertRowid));
    } catch (err) {
      if (/UNIQUE/.test(err?.message ?? '')) throw new HttpError(409, 'external_medic_exists', 'that external medic is already recorded');
      throw err;
    }
  });

export function externalMedics(db, { active = null, q = null, limit = 100 } = {}) {
  const where = [], params = [];
  if (active != null) { where.push('active = ?'); params.push(active ? 1 : 0); }
  if (q) { where.push('(name like ? or organisation like ? or speciality like ?)'); params.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  return db.prepare(`select * from external_medic ${where.length ? 'where ' + where.join(' and ') : ''}
                     order by name limit ?`).all(...params, Math.min(Number(limit) || 100, 500));
}

export const setExternalMedicActive = (db, { id, active, actorId = null }) => withTx(db, () => {
  const row = db.prepare('select * from external_medic where id = ?').get(Number(id));
  if (!row) throw new HttpError(404, 'external_medic_not_found', 'no such external medic');
  db.prepare('update external_medic set active = ? where id = ?').run(active ? 1 : 0, Number(id));
  audit(db, { actorId, action: 'administration.external_medic.set_active', entity: 'external_medic',
    entityId: Number(id), detail: { active: Boolean(active) } });
  return db.prepare('select * from external_medic where id = ?').get(Number(id));
});

const KINDS = new Set(['clinical', 'financial', 'operational']);

/** Create a template, or publish a new version of one. The previous body is kept. */
export const saveReportTemplate = (db, { code, title, kind, body, actorId = null }) =>
  withTx(db, () => {
    const c = clean(code), t = clean(title), b = clean(body);
    if (!c) throw new HttpError(400, 'code_required', 'a template needs a code');
    if (!t) throw new HttpError(400, 'title_required', 'a template needs a title');
    if (!b) throw new HttpError(400, 'body_required', 'a template needs a body');
    if (!KINDS.has(kind)) throw new HttpError(400, 'bad_kind', `kind must be one of ${[...KINDS].join(', ')}`);

    const existing = db.prepare('select * from admin_report_template where code = ?').get(c);
    if (!existing) {
      const r = db.prepare(`insert into admin_report_template(code, title, kind, body, version, created_at, created_by)
                            values (?, ?, ?, ?, 1, ?, ?)`).run(c, t, kind, b, now(), actorId);
      const id = Number(r.lastInsertRowid);
      db.prepare('insert into admin_report_template_version(template_id, version, body, at, actor_id) values (?, 1, ?, ?, ?)')
        .run(id, b, now(), actorId);
      audit(db, { actorId, action: 'administration.report_template.create', entity: 'report_template', entityId: id });
      return { template: db.prepare('select * from admin_report_template where id = ?').get(id), created: true };
    }
    if (existing.body === b) throw new HttpError(409, 'no_change', 'the body is unchanged');
    const version = existing.version + 1;
    db.prepare('update admin_report_template set title = ?, kind = ?, body = ?, version = ? where id = ?')
      .run(t, kind, b, version, existing.id);
    db.prepare('insert into admin_report_template_version(template_id, version, body, at, actor_id) values (?, ?, ?, ?, ?)')
      .run(existing.id, version, b, now(), actorId);
    audit(db, { actorId, action: 'administration.report_template.supersede', entity: 'report_template',
      entityId: existing.id, detail: { version } });
    return { template: db.prepare('select * from admin_report_template where id = ?').get(existing.id), created: false };
  });

export function reportTemplates(db, { kind = null, active = true } = {}) {
  const where = [], params = [];
  if (kind) { where.push('kind = ?'); params.push(kind); }
  if (active != null) { where.push('active = ?'); params.push(active ? 1 : 0); }
  return db.prepare(`select * from report_template ${where.length ? 'where ' + where.join(' and ') : ''}
                     order by title`).all(...params);
}

export function reportTemplateHistory(db, { id }) {
  const t = db.prepare('select * from admin_report_template where id = ?').get(Number(id));
  if (!t) throw new HttpError(404, 'template_not_found', 'no such report template');
  return { template: t, versions: db.prepare('select * from admin_report_template_version where template_id = ? order by version desc').all(t.id) };
}
