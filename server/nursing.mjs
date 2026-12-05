/**
 * Nursing: vital-sign recording with an early-warning score, fluid balance and the task list.
 *
 * The score is NEWS2 (Royal College of Physicians, 2017): respiratory rate, SpO2, supplemental oxygen,
 * systolic pressure, pulse, consciousness (ACVPU) and temperature, scored per parameter and summed.
 * The bands below are the published ones; the aggregation rule (any single parameter at 3 escalates)
 * is also NEWS2. This is a published score, not an invented one — unlike the case-specific constants in
 * the simulator project, nothing here is tuned.
 *
 * Vitals are written as `observation` rows so they stay compatible with the existing chart, and the
 * score is computed on read rather than stored: a stored score would go stale the moment a score band
 * changed.
 */

import { audit, now } from '../db/lib.mjs';
import { withTx } from '../db/tx.mjs';
import { HttpError } from './errors.mjs';

const band = (v, [lt, le, pts]) => (v < lt ? le : pts);
const scoreRR = (v) => (v <= 8 ? 3 : v <= 11 ? 1 : v <= 20 ? 0 : v <= 24 ? 2 : 3);
const scoreSpo2 = (v) => (v <= 91 ? 3 : v <= 93 ? 2 : v <= 95 ? 1 : 0);
const scoreSBP = (v) => (v <= 90 ? 3 : v <= 100 ? 2 : v <= 110 ? 1 : v <= 219 ? 0 : 3);
const scoreHR = (v) => (v <= 40 ? 3 : v <= 50 ? 1 : v <= 90 ? 0 : v <= 110 ? 1 : v <= 130 ? 2 : 3);
const scoreTemp = (v) => (v <= 35.0 ? 3 : v <= 36.0 ? 1 : v <= 38.0 ? 0 : v <= 39.0 ? 1 : 2);

export function news2({ rr, spo2, sbp, hr, temp, onOxygen = false, consciousness = 'alert' }) {
  const parts = {};
  let total = 0;
  const add = (key, pts) => { parts[key] = pts; total += pts; };
  if (rr != null) add('rr', scoreRR(rr));
  if (spo2 != null) add('spo2', scoreSpo2(spo2));
  if (onOxygen) add('oxygen', 2);
  if (sbp != null) add('sbp', scoreSBP(sbp));
  if (hr != null) add('hr', scoreHR(hr));
  if (consciousness && consciousness !== 'alert') add('consciousness', 3);
  if (temp != null) add('temp', scoreTemp(temp));

  const anyThree = Object.values(parts).some((p) => p === 3);
  const level = total >= 7 ? 'high' : total >= 5 ? 'medium' : anyThree ? 'low-medium' : 'low';
  const escalation = total >= 7 ? 'emergency assessment by a clinician with critical-care skills'
    : total >= 5 || anyThree ? 'urgent review by a ward-based clinician'
    : total >= 1 ? 'minimum 4-6 hourly observations' : 'routine 12-hourly observations';
  return { total, parts, level, escalation, anySingleThree: anyThree };
}

const VITAL_ROWS = [
  ['rr', 'Respiratory rate', 'breaths/min'],
  ['spo2', 'Oxygen saturation', '%'],
  ['sbp', 'Systolic blood pressure', 'mmHg'],
  ['dbp', 'Diastolic blood pressure', 'mmHg'],
  ['hr', 'Heart rate', 'bpm'],
  ['temp', 'Temperature', 'degC'],
];

export const recordVitals = (db, { encounterId, vitals, onOxygen = false, consciousness = 'alert',
  note = null, actorId = null }) => withTx(db, () => {
  if (!db.prepare('select 1 as x from encounter where id = ?').get(encounterId)) {
    throw new HttpError(404, 'encounter_not_found', 'no such encounter');
  }
  const given = VITAL_ROWS.filter(([code]) => vitals?.[code] != null);
  if (given.length === 0) throw new HttpError(400, 'no_vitals', 'at least one vital sign is required');
  const at = now();
  for (const [code, label, unit] of given) {
    const value = Number(vitals[code]);
    if (!Number.isFinite(value) || value <= 0) throw new HttpError(400, 'invalid_vital', `${label} must be a positive number`);
    db.prepare(`insert into observation(encounter_id, code, label, value_num, unit, taken_at, recorded_by)
                values (?, ?, ?, ?, ?, ?, ?)`).run(encounterId, code, label, value, unit, at, actorId);
  }
  if (note) {
    db.prepare(`insert into note(encounter_id, author_id, kind, body, source, created_at)
                values (?, ?, 'progress', ?, 'human', ?)`)
      .run(encounterId, actorId, `Nursing observation: ${note}`, at);
  }
  const scored = news2({ rr: vitals?.rr, spo2: vitals?.spo2, sbp: vitals?.sbp, hr: vitals?.hr,
    temp: vitals?.temp, onOxygen, consciousness });
  audit(db, { actorId, action: 'nursing.vitals', entity: 'encounter', entityId: encounterId,
    detail: { news2: scored.total, level: scored.level } });
  return { encounterId, takenAt: at, recorded: given.length, ...scored };
});

export function latestVitals(db, { encounterId, limit = 20 }) {
  const rows = db.prepare(`select code, value_num, unit, taken_at from observation
                           where encounter_id = ? and code in ('rr','spo2','sbp','dbp','hr','temp')
                           order by taken_at desc, id desc limit ?`).all(encounterId, limit);
  const latest = {};
  for (const r of rows) if (!(r.code in latest)) latest[r.code] = { value: r.value_num, at: r.taken_at, unit: r.unit };
  const current = Object.fromEntries(Object.entries(latest).map(([k, v]) => [k, v.value]));
  const hasAny = Object.keys(current).length > 0;
  return {
    latest: Object.entries(latest).map(([code, v]) => ({ code, ...v })),
    score: hasAny ? news2({ rr: current.rr, spo2: current.spo2, sbp: current.sbp, hr: current.hr, temp: current.temp }) : null,
    series: rows.reverse(),
  };
}

export const recordFluid = (db, { encounterId, kind, route = null, amountMl, note = null, actorId = null }) =>
  withTx(db, () => {
    if (!['intake', 'output'].includes(kind)) throw new HttpError(400, 'invalid_kind', 'kind must be intake or output');
    const amount = Number(amountMl);
    if (!Number.isInteger(amount) || amount <= 0) throw new HttpError(400, 'invalid_amount', 'amount must be a positive whole number of millilitres');
    if (!db.prepare('select 1 as x from encounter where id = ?').get(encounterId)) {
      throw new HttpError(404, 'encounter_not_found', 'no such encounter');
    }
    const r = db.prepare(`insert into fluid_balance(encounter_id, kind, route, amount_ml, note, at, recorded_by)
                          values (?, ?, ?, ?, ?, ?, ?)`).run(encounterId, kind, route, amount, note, now(), actorId);
    audit(db, { actorId, action: 'nursing.fluid', entity: 'encounter', entityId: encounterId, detail: { kind, amount } });
    return db.prepare('select * from fluid_balance where id = ?').get(Number(r.lastInsertRowid));
  });

export function fluidSummary(db, { encounterId }) {
  const t = db.prepare(`select
      coalesce(sum(case when kind = 'intake' then amount_ml end), 0) intake_ml,
      coalesce(sum(case when kind = 'output' then amount_ml end), 0) output_ml,
      count(*) entries
    from fluid_balance where encounter_id = ?`).get(encounterId);
  return { ...t, balance_ml: t.intake_ml - t.output_ml };
}

export const createTask = (db, { encounterId, kind, description, dueAt = null, assignedTo = null, actorId = null }) =>
  withTx(db, () => {
    if (!db.prepare('select 1 as x from encounter where id = ?').get(encounterId)) {
      throw new HttpError(404, 'encounter_not_found', 'no such encounter');
    }
    if (!description || !String(description).trim()) throw new HttpError(400, 'description_required', 'a task needs a description');
    const r = db.prepare(`insert into nursing_task(encounter_id, kind, description, due_at, assigned_to, created_by, created_at)
                          values (?, ?, ?, ?, ?, ?, ?)`)
      .run(encounterId, kind, String(description).trim(), dueAt, assignedTo, actorId, now());
    audit(db, { actorId, action: 'nursing.task.create', entity: 'nursing_task', entityId: Number(r.lastInsertRowid) });
    return db.prepare('select * from nursing_task where id = ?').get(Number(r.lastInsertRowid));
  });

export const completeTask = (db, { taskId, status = 'done', actorId = null }) => withTx(db, () => {
  if (!['done', 'cancelled'].includes(status)) throw new HttpError(400, 'invalid_status', 'status must be done or cancelled');
  const task = db.prepare('select * from nursing_task where id = ?').get(taskId);
  if (!task) throw new HttpError(404, 'task_not_found', 'no such task');
  if (task.status !== 'pending') throw new HttpError(409, 'not_pending', `task is already ${task.status}`);
  const changed = db.prepare(`update nursing_task set status = ?, completed_at = ?, version = version + 1
                              where id = ? and version = ? and status = 'pending'`)
    .run(status, status === 'done' ? now() : null, taskId, task.version).changes;
  if (changed !== 1) throw new HttpError(409, 'stale_version', 'the task changed underneath you');
  audit(db, { actorId, action: `nursing.task.${status}`, entity: 'nursing_task', entityId: taskId });
  return db.prepare('select * from nursing_task where id = ?').get(taskId);
});

export function nursingTasks(db, { encounterId, status = null }) {
  const where = ['encounter_id = ?'], params = [encounterId];
  if (status) { where.push('status = ?'); params.push(status); }
  return db.prepare(`select t.*, u.display_name as assigned_name from nursing_task t
                     left join app_user u on u.id = t.assigned_to
                     where ${where.join(' and ')} order by coalesce(t.due_at, t.created_at)`).all(...params);
}

export { band };

/* ---------------------------------------------------------------- nursing records */

const SHIFTS = ['day', 'evening', 'night'];

function shiftOf(v) {
  const s = String(v ?? '' ).trim().toLowerCase();
  if (!SHIFTS.includes(s)) {
    throw new HttpError(400, 'shift_required', 'A nursing record needs a shift: day, evening or night.');
  }
  return s;
}

export function nursingTemplates(db) {
  return db.prepare('select code, name, body from nursing_note_template where active = 1 order by name').all();
}

export function nursingNote(db, id) {
  return db.prepare(`select n.*, u.display_name as author, p.mrn,
                            p.given_name || ' ' || p.family_name as patient
                     from nursing_note n
                     join app_user u on u.id = n.author_id
                     join patient p on p.id = n.patient_id
                     where n.id = ?`).get(id) ?? null;
}

/**
 * A shift note: written once, against the encounter, from a template. A correction is a new note — the table
 * refuses updates, so the record cannot be quietly rewritten after the fact.
 */
export const addNursingNote = (db, { encounterId, templateCode = null, shift, body, actorId }) => withTx(db, () => {
  const enc = db.prepare('select id, patient_id from encounter where id = ?').get(encounterId);
  if (!enc) throw new HttpError(404, 'encounter_not_found', 'No such encounter.');
  const text = String(body ?? '').trim();
  if (!text) throw new HttpError(400, 'body_required', 'A nursing note needs a body.');
  let template = null;
  if (templateCode) {
    template = db.prepare('select code from nursing_note_template where code = ? and active = 1').get(templateCode);
    if (!template) throw new HttpError(400, 'unknown_template', 'No such nursing note template.');
  }
  const shiftValue = shiftOf(shift);
  const info = db.prepare(`insert into nursing_note (encounter_id, patient_id, template_code, shift, body, author_id)
                           values (?, ?, ?, ?, ?, ?)`)
    .run(encounterId, enc.patient_id, template ? template.code : null, shiftValue, text, actorId);
  const id = Number(info.lastInsertRowid);
  audit(db, { actorId, action: 'nursing.note', entity: 'nursing_note', entityId: id,
    detail: { encounterId, shift: shiftValue, templateCode: template ? template.code : null } });
  return nursingNote(db, id);
});

export function nursingNotes(db, { encounterId = null, wardId = null, limit = 50 } = {}) {
  const where = [];
  const params = [];
  if (encounterId != null) { where.push('n.encounter_id = ?'); params.push(Number(encounterId)); }
  if (wardId != null) {
    where.push(`n.encounter_id in (select e.id from encounter e join admission a on a.encounter_id = e.id
                                    where a.ward_id = ? and a.discharged_at is null)`);
    params.push(Number(wardId));
  }
  params.push(Math.min(Number(limit) || 50, 200));
  return db.prepare(`select n.*, u.display_name as author, p.mrn,
                            p.given_name || ' ' || p.family_name as patient
                     from nursing_note n
                     join app_user u on u.id = n.author_id
                     join patient p on p.id = n.patient_id
                     ${where.length ? 'where ' + where.join(' and ') : ''}
                     order by n.created_at desc, n.id desc limit ?`).all(...params);
}

/** Handover: what the outgoing shift tells the incoming one, including what is still open. */
export const addHandover = (db, { wardId = null, shift, summary, openItems = null, actorId }) => withTx(db, () => {
  const text = String(summary ?? '').trim();
  if (!text) throw new HttpError(400, 'summary_required', 'A handover needs a summary.');
  if (wardId != null) {
    const w = db.prepare('select id from ward where id = ?').get(wardId);
    if (!w) throw new HttpError(404, 'ward_not_found', 'No such ward.');
  }
  const shiftValue = shiftOf(shift);
  const info = db.prepare('insert into handover (ward_id, shift, summary, open_items, author_id) values (?, ?, ?, ?, ?)')
    .run(wardId == null ? null : Number(wardId), shiftValue, text,
      openItems == null ? null : String(openItems).trim() || null, actorId);
  const id = Number(info.lastInsertRowid);
  audit(db, { actorId, action: 'nursing.handover', entity: 'handover', entityId: id,
    detail: { wardId, shift: shiftValue } });
  return db.prepare(`select h.*, u.display_name as author, w.name as ward from handover h
                     join app_user u on u.id = h.author_id
                     left join ward w on w.id = h.ward_id where h.id = ?`).get(id);
});

export function handovers(db, { wardId = null, limit = 20 } = {}) {
  const cap = Math.min(Number(limit) || 20, 100);
  if (wardId != null) {
    return db.prepare(`select h.*, u.display_name as author, w.name as ward from handover h
                       join app_user u on u.id = h.author_id
                       left join ward w on w.id = h.ward_id
                       where h.ward_id = ? order by h.created_at desc, h.id desc limit ?`).all(Number(wardId), cap);
  }
  return db.prepare(`select h.*, u.display_name as author, w.name as ward from handover h
                     join app_user u on u.id = h.author_id
                     left join ward w on w.id = h.ward_id
                     order by h.created_at desc, h.id desc limit ?`).all(cap);
}
