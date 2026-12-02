/**
 * Forms and medical templates.
 *
 * Validation is server-side and type-aware: a required field must be present and non-empty, a number
 * must parse, a select must be one of its options, a boolean must be a boolean. Completing a response
 * re-validates against the template version it was started on — never against a newer one — so a form
 * cannot become invalid because someone edited the template afterwards.
 *
 * Responses are versioned and append-only: completing writes an event, editing a completed response is
 * refused, and a correction is a new response that supersedes the old one.
 */

import { audit, now } from '../db/lib.mjs';
import { withTx } from '../db/tx.mjs';
import { HttpError } from './errors.mjs';

const FIELDS = `select id, key, label, type, required, options, position from form_field
                where template_id = ? order by position, id`;

export function listTemplates(db, { activeOnly = true } = {}) {
  return db.prepare(`select t.*, (select count(*) from form_field f where f.template_id = t.id) fields,
                            (select count(*) from form_response r where r.template_id = t.id) responses
                     from form_template t ${activeOnly ? 'where t.is_active = 1' : ''}
                     order by t.name, t.version desc`).all();
}

export function getTemplate(db, { templateId }) {
  const t = db.prepare('select * from form_template where id = ?').get(templateId);
  if (!t) throw new HttpError(404, 'template_not_found', 'no such template');
  t.fields = db.prepare(FIELDS).all(templateId).map((f) => ({ ...f, options: f.options ? JSON.parse(f.options) : null }));
  return t;
}

export const createTemplate = (db, { code, name, kind = 'clinical', fields = [], actorId = null, supersedesId = null }) =>
  withTx(db, () => {
    if (!code || !name) throw new HttpError(400, 'name_required', 'a template needs a code and a name');
    if (!Array.isArray(fields) || fields.length === 0) throw new HttpError(400, 'fields_required', 'a template needs at least one field');
    const seen = new Set();
    for (const f of fields) {
      if (!f.key || !f.label) throw new HttpError(400, 'field_incomplete', 'every field needs a key and a label');
      if (seen.has(f.key)) throw new HttpError(400, 'duplicate_key', `field key "${f.key}" is repeated`);
      seen.add(f.key);
      if (f.type === 'select' && !Array.isArray(f.options)) {
        throw new HttpError(400, 'options_required', `select field "${f.key}" needs options`);
      }
    }
    const version = supersedesId
      ? (db.prepare('select version from form_template where id = ?').get(supersedesId)?.version ?? 0) + 1
      : (db.prepare('select coalesce(max(version), 0) v from form_template where code = ?').get(code).v) + 1;
    let id;
    try {
      id = Number(db.prepare(`insert into form_template(code, name, version, kind, created_at)
                              values (?, ?, ?, ?, ?)`).run(code, name, version, kind, now()).lastInsertRowid);
    } catch (err) {
      if (/UNIQUE/.test(err?.message ?? '')) throw new HttpError(409, 'version_exists', 'that template version already exists');
      throw err;
    }
    const ins = db.prepare(`insert into form_field(template_id, key, label, type, required, options, position)
                            values (?, ?, ?, ?, ?, ?, ?)`);
    fields.forEach((f, i) => ins.run(id, f.key, f.label, f.type ?? 'text', f.required ? 1 : 0,
      f.options ? JSON.stringify(f.options) : null, f.position ?? i));
    audit(db, { actorId, action: 'form.template.create', entity: 'form_template', entityId: id, detail: { code, version } });
    return getTemplate(db, { templateId: id });
  });

/** Validate a data object against a template's fields. Returns the list of problems. */
export function validate(template, data) {
  const problems = [];
  const values = data ?? {};
  for (const f of template.fields) {
    const raw = values[f.key];
    const empty = raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '');
    if (empty) {
      if (f.required) problems.push({ key: f.key, problem: 'required' });
      continue;
    }
    if (f.type === 'number' && !Number.isFinite(Number(raw))) problems.push({ key: f.key, problem: 'not_a_number' });
    if (f.type === 'boolean' && typeof raw !== 'boolean') problems.push({ key: f.key, problem: 'not_a_boolean' });
    if (f.type === 'select' && f.options && !f.options.includes(raw)) {
      problems.push({ key: f.key, problem: 'not_an_option', allowed: f.options });
    }
    if (f.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(String(raw))) problems.push({ key: f.key, problem: 'not_a_date' });
  }
  const known = new Set(template.fields.map((f) => f.key));
  for (const k of Object.keys(values)) if (!known.has(k)) problems.push({ key: k, problem: 'unknown_field' });
  return problems;
}

export const startResponse = (db, { templateId, patientId, encounterId = null, data = {}, actorId = null }) =>
  withTx(db, () => {
    const template = getTemplate(db, { templateId });
    if (!db.prepare('select 1 as x from patient where id = ?').get(patientId)) {
      throw new HttpError(404, 'patient_not_found', 'no such patient');
    }
    const problems = validate(template, data).filter((p) => p.problem !== 'required');
    if (problems.length) throw new HttpError(400, 'invalid_data', 'the values do not match the template', { problems });
    const id = Number(db.prepare(`insert into form_response(template_id, patient_id, encounter_id, data, created_at, created_by)
                                  values (?, ?, ?, ?, ?, ?)`)
      .run(templateId, patientId, encounterId, JSON.stringify(data), now(), actorId).lastInsertRowid);
    db.prepare('insert into form_response_event(response_id, kind, note, at, actor_id) values (?, ?, ?, ?, ?)')
      .run(id, 'started', `template ${template.code} v${template.version}`, now(), actorId);
    audit(db, { actorId, action: 'form.start', entity: 'form_response', entityId: id });
    return getResponse(db, { responseId: id });
  });

export function getResponse(db, { responseId }) {
  const r = db.prepare(`select r.*, t.code, t.name, t.version as template_version, t.kind as template_kind,
                               p.mrn, p.given_name || ' ' || p.family_name as patient_name
                        from form_response r join form_template t on t.id = r.template_id
                        join patient p on p.id = r.patient_id where r.id = ?`).get(responseId);
  if (!r) throw new HttpError(404, 'response_not_found', 'no such form response');
  r.data = JSON.parse(r.data);
  r.events = db.prepare('select * from form_response_event where response_id = ? order by id').all(responseId);
  return r;
}

export const saveResponse = (db, { responseId, data, actorId = null }) => withTx(db, () => {
  const resp = db.prepare('select * from form_response where id = ?').get(responseId);
  if (!resp) throw new HttpError(404, 'response_not_found', 'no such form response');
  if (resp.status !== 'draft') throw new HttpError(409, 'not_draft', `form is ${resp.status}`);
  const template = getTemplate(db, { templateId: resp.template_id });
  const problems = validate(template, data).filter((p) => p.problem !== 'required');
  if (problems.length) throw new HttpError(400, 'invalid_data', 'the values do not match the template', { problems });
  const changed = db.prepare(`update form_response set data = ?, version = version + 1
                              where id = ? and version = ? and status = 'draft'`)
    .run(JSON.stringify(data), responseId, resp.version).changes;
  if (changed !== 1) throw new HttpError(409, 'stale_version', 'the form changed underneath you');
  return getResponse(db, { responseId });
});

export const completeResponse = (db, { responseId, actorId = null }) => withTx(db, () => {
  const resp = db.prepare('select * from form_response where id = ?').get(responseId);
  if (!resp) throw new HttpError(404, 'response_not_found', 'no such form response');
  if (resp.status !== 'draft') throw new HttpError(409, 'not_draft', `form is ${resp.status}`);
  const template = getTemplate(db, { templateId: resp.template_id });
  const problems = validate(template, JSON.parse(resp.data));
  if (problems.length) {
    throw new HttpError(422, 'incomplete', 'required fields are missing or invalid', { problems });
  }
  const changed = db.prepare(`update form_response set status = 'completed', completed_at = ?, completed_by = ?,
                              version = version + 1 where id = ? and version = ? and status = 'draft'`)
    .run(now(), actorId, responseId, resp.version).changes;
  if (changed !== 1) throw new HttpError(409, 'stale_version', 'the form changed underneath you');
  db.prepare('insert into form_response_event(response_id, kind, note, at, actor_id) values (?, ?, ?, ?, ?)')
    .run(responseId, 'completed', null, now(), actorId);
  audit(db, { actorId, action: 'form.complete', entity: 'form_response', entityId: responseId });
  return getResponse(db, { responseId });
});

export function listResponses(db, { patientId = null, status = null, limit = 100 } = {}) {
  const where = [], params = [];
  if (patientId) { where.push('r.patient_id = ?'); params.push(patientId); }
  if (status) { where.push('r.status = ?'); params.push(status); }
  return db.prepare(`select r.id, r.status, r.version, r.created_at, r.completed_at,
                            t.code, t.name, t.version as template_version
                     from form_response r join form_template t on t.id = r.template_id
                     ${where.length ? 'where ' + where.join(' and ') : ''}
                     order by r.created_at desc limit ?`).all(...params, limit);
}
