/**
 * The clinical record: problems, consultations and the integrated timeline.
 *
 * The reference reaches all of this through the patient chart (`Medical_PatientChart_Access`) and keeps problems as a
 * chart panel rather than a module of their own. Consultations there carry Create/Edit/Delete **and** an explicit
 * unlock (`Medical_MedicalRecords_UnlockConsultation`) — the lock is the point: a finished consultation is a signed
 * record, and reopening it is privileged and audited.
 *
 * The timeline is what makes the record coherent: notes, orders, results, prescriptions, admissions, problems,
 * consultations and documents are one ordered list for the patient, each entry saying where it came from.
 */

import { withTx } from '../db/tx.mjs';
import { audit, now } from '../db/lib.mjs';
import { HttpError } from './errors.mjs';

const clean = (v) => (v == null ? null : String(v).trim() || null);

/* ---------------------------------------------------------------- problems */

export const addProblem = (db, { patientId, encounterId = null, code = null, description, onsetOn = null, note = null, actorId }) => withTx(db, () => {
  const patient = db.prepare('select id from patient where id = ? and deleted_at is null').get(patientId);
  if (!patient) throw new HttpError(404, 'patient_not_found', 'No such patient.');
  const text = clean(description);
  if (!text) throw new HttpError(400, 'description_required', 'A problem needs a description.');
  if (encounterId != null) {
    const enc = db.prepare('select id from encounter where id = ? and patient_id = ?').get(encounterId, patientId);
    if (!enc) throw new HttpError(400, 'encounter_mismatch', 'That encounter belongs to another patient.');
  }
  const info = db.prepare(`insert into patient_problem (patient_id, encounter_id, code, description, onset_on, note, actor_id)
                           values (?, ?, ?, ?, ?, ?, ?)`)
    .run(patientId, encounterId, clean(code), text, clean(onsetOn), clean(note), actorId);
  const id = Number(info.lastInsertRowid);
  audit(db, { actorId, action: 'problem.add', entity: 'patient_problem', entityId: id, detail: { patientId, description: text } });
  return problem(db, id);
});

export function problem(db, id) {
  return db.prepare(`select p.*, u.display_name as actor from patient_problem p
                     join app_user u on u.id = p.actor_id where p.id = ?`).get(id) ?? null;
}

export function problemsFor(db, { patientId, status = null }) {
  const where = ['patient_id = ?'];
  const params = [patientId];
  if (status) { where.push('status = ?'); params.push(status); }
  return db.prepare(`select p.*, u.display_name as actor from patient_problem p
                     join app_user u on u.id = p.actor_id
                     where ${where.join(' and ')} order by p.status = 'resolved', p.created_at desc`).all(...params);
}

export const resolveProblem = (db, { problemId, note = null, actorId }) => withTx(db, () => {
  const row = db.prepare('select * from patient_problem where id = ?').get(problemId);
  if (!row) throw new HttpError(404, 'problem_not_found', 'No such problem.');
  if (row.status === 'resolved') throw new HttpError(409, 'already_resolved', 'That problem is already resolved.');
  db.prepare("update patient_problem set status = 'resolved', resolved_on = ?, resolved_by = ?, note = coalesce(?, note) where id = ?")
    .run(now().slice(0, 10), actorId, clean(note), problemId);
  audit(db, { actorId, action: 'problem.resolve', entity: 'patient_problem', entityId: problemId, detail: { note } });
  return problem(db, problemId);
});

/* ---------------------------------------------------------------- consultations */

function consultationShape(db, id) {
  return db.prepare(`select c.*, u.display_name as clinician, l.display_name as locked_by_name,
                            x.display_name as unlocked_by_name, e.patient_id
                     from consultation c
                     join app_user u on u.id = c.clinician_id
                     left join app_user l on l.id = c.locked_by
                     left join app_user x on x.id = c.unlocked_by
                     join encounter e on e.id = c.encounter_id
                     where c.id = ?`).get(id) ?? null;
}

export const startConsultation = (db, { encounterId, actorId }) => withTx(db, () => {
  const enc = db.prepare('select id from encounter where id = ?').get(encounterId);
  if (!enc) throw new HttpError(404, 'encounter_not_found', 'No such encounter.');
  const open = db.prepare('select id from consultation where encounter_id = ? and closed_at is null').get(encounterId);
  if (open) throw new HttpError(409, 'consultation_open', 'A consultation is already open for that encounter.');
  const info = db.prepare('insert into consultation (encounter_id, clinician_id) values (?, ?)').run(encounterId, actorId);
  const id = Number(info.lastInsertRowid);
  audit(db, { actorId, action: 'consultation.start', entity: 'consultation', entityId: id, detail: { encounterId } });
  return consultationShape(db, id);
});

/** Closing writes the record and locks it: after this only an unlock (privileged, reasoned) may change it. */
export const closeConsultation = (db, { consultationId, summary = null, plan = null, actorId }) => withTx(db, () => {
  const row = db.prepare('select * from consultation where id = ?').get(consultationId);
  if (!row) throw new HttpError(404, 'consultation_not_found', 'No such consultation.');
  if (row.closed_at) throw new HttpError(409, 'consultation_closed', 'That consultation is already closed.');
  db.prepare(`update consultation set closed_at = ?, summary = ?, plan = ?, locked = 1, locked_at = ?, locked_by = ?
              where id = ?`).run(now(), clean(summary), clean(plan), now(), actorId, consultationId);
  audit(db, { actorId, action: 'consultation.close', entity: 'consultation', entityId: consultationId, detail: { locked: true } });
  return consultationShape(db, consultationId);
});

export const unlockConsultation = (db, { consultationId, reason, actorId }) => withTx(db, () => {
  const why = clean(reason);
  if (!why) throw new HttpError(400, 'reason_required', 'Reopening a locked consultation needs a reason.');
  const row = db.prepare('select * from consultation where id = ?').get(consultationId);
  if (!row) throw new HttpError(404, 'consultation_not_found', 'No such consultation.');
  if (!row.locked) throw new HttpError(409, 'not_locked', 'That consultation is not locked.');
  db.prepare(`update consultation set locked = 0, unlocked_at = ?, unlocked_by = ?, unlock_reason = ? where id = ?`)
    .run(now(), actorId, why, consultationId);
  audit(db, { actorId, action: 'consultation.unlock', entity: 'consultation', entityId: consultationId, detail: { reason: why } });
  return consultationShape(db, consultationId);
});

/** Amend a locked consultation's summary/plan — refused unless it has been unlocked. */
export const amendConsultation = (db, { consultationId, summary = null, plan = null, actorId }) => withTx(db, () => {
  const row = db.prepare('select * from consultation where id = ?').get(consultationId);
  if (!row) throw new HttpError(404, 'consultation_not_found', 'No such consultation.');
  if (row.locked) throw new HttpError(409, 'consultation_locked', 'That consultation is locked; unlock it first.');
  db.prepare('update consultation set summary = coalesce(?, summary), plan = coalesce(?, plan) where id = ?')
    .run(clean(summary), clean(plan), consultationId);
  audit(db, { actorId, action: 'consultation.amend', entity: 'consultation', entityId: consultationId });
  return consultationShape(db, consultationId);
});

export function consultationsFor(db, { encounterId }) {
  return db.prepare(`select c.id, c.started_at, c.closed_at, c.locked, c.summary, c.plan,
                            u.display_name as clinician, c.locked_by, c.unlock_reason
                     from consultation c join app_user u on u.id = c.clinician_id
                     where c.encounter_id = ? order by c.started_at desc`).all(encounterId);
}

/* ---------------------------------------------------------------- imaging studies */

export const addImagingStudy = (db, { orderId, modality, bodySite = null, studyInstanceUid = null,
  seriesCount = null, instanceCount = null, viewerUrl = null, actorId }) => withTx(db, () => {
  const order = db.prepare("select * from clinical_order where id = ? and kind = 'imaging'").get(orderId);
  if (!order) throw new HttpError(404, 'imaging_order_not_found', 'No imaging order with that id.');
  const mod = clean(modality);
  if (!mod) throw new HttpError(400, 'modality_required', 'An imaging study needs a modality (CT, MR, CR, US…).');
  const n = (v) => (v == null || String(v).trim() === '' ? null : Number(v));
  for (const [name, v] of [['seriesCount', n(seriesCount)], ['instanceCount', n(instanceCount)]]) {
    if (v != null && (!Number.isInteger(v) || v < 0)) throw new HttpError(400, 'bad_count', `${name} must be a whole number.`);
  }
  const info = db.prepare(`insert into imaging_study (order_id, modality, body_site, study_instance_uid, series_count,
                           instance_count, viewer_url, created_by) values (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(orderId, mod.toUpperCase(), clean(bodySite), clean(studyInstanceUid), n(seriesCount), n(instanceCount), clean(viewerUrl), actorId);
  const id = Number(info.lastInsertRowid);
  audit(db, { actorId, action: 'imaging.study', entity: 'imaging_study', entityId: id, detail: { orderId, modality: mod } });
  return db.prepare(`select s.*, o.label, o.code from imaging_study s join clinical_order o on o.id = s.order_id where s.id = ?`).get(id);
});

export function imagingStudies(db, { orderId }) {
  return db.prepare(`select s.*, o.label, o.code from imaging_study s join clinical_order o on o.id = s.order_id
                     where s.order_id = ? order by s.id`).all(orderId);
}

/* ---------------------------------------------------------------- the integrated chart */

/**
 * One patient, one ordered list. Every source is read through its own table (nothing is copied), so the timeline cannot
 * disagree with the record it summarises, and each entry says which part of the record it came from.
 */
export function chartFor(db, { patientId, limit = 200 }) {
  const patient = db.prepare(`select id, mrn, given_name, family_name, date_of_birth, sex from patient
                              where id = ? and deleted_at is null`).get(patientId);
  if (!patient) throw new HttpError(404, 'patient_not_found', 'No such patient.');

  const encounters = db.prepare(`select e.id, e.kind, e.created_at as opened_at, e.ended_at as closed_at,
                                        u.display_name as clinician
                                 from encounter e left join app_user u on u.id = e.practitioner_id
                                 where e.patient_id = ? order by e.created_at desc`).all(patientId);

  const notes = db.prepare(`select n.id, n.kind, n.body, n.created_at, n.encounter_id, n.author_id, u.display_name as actor
                            from note n join app_user u on u.id = n.author_id
                            join encounter e on e.id = n.encounter_id where e.patient_id = ? order by n.created_at`).all(patientId);

  const orders = db.prepare(`select o.id, o.kind, o.code, o.label, o.status, o.ordered_at, o.encounter_id
                             from clinical_order o join encounter e on e.id = o.encounter_id
                             where e.patient_id = ? order by o.ordered_at`).all(patientId);

  const results = db.prepare(`select r.id, r.order_id, r.value_num, r.value_text, r.flag, r.status,
                                     r.reported_at as entered_at, r.unit
                              from result r join clinical_order o on o.id = r.order_id
                              join encounter e on e.id = o.encounter_id where e.patient_id = ? order by r.reported_at`).all(patientId);

  const prescriptions = db.prepare(`select p.id, p.drug_code, p.dose, p.status, p.created_at, p.encounter_id,
                                            d.name as drug_name
                                     from prescription p join drug_catalogue d on d.code = p.drug_code
                                     where p.patient_id = ? and p.deleted_at is null order by p.created_at`).all(patientId);

  const admissions = db.prepare(`select a.id, a.encounter_id, a.admitted_at, a.discharged_at, w.name as ward, b.label as bed
                                 from admission a join bed b on b.id = a.bed_id join ward w on w.id = b.ward_id
                                 join encounter e on e.id = a.encounter_id where e.patient_id = ?`).all(patientId);

  const documents = db.prepare(`select id, title, kind, folder, version, created_at, encounter_id from patient_document
                                where patient_id = ? and deleted_at is null order by created_at`).all(patientId);

  const consultations = db.prepare(`select c.id, c.encounter_id, c.started_at, c.closed_at, c.locked, c.summary,
                                           u.display_name as clinician
                                    from consultation c join app_user u on u.id = c.clinician_id
                                    join encounter e on e.id = c.encounter_id where e.patient_id = ?`).all(patientId);

  const problemList = problemsFor(db, { patientId });

  const events = [];
  const push = (at, kind, text, extra = {}) => { if (at) events.push({ at, section: kind, text, ...extra }); };
  for (const e of encounters) push(e.opened_at, 'encounter', `Encounter (${e.kind ?? 'opd'}) opened`, { ref: e.id });
  for (const n of notes) push(n.created_at, 'note', `${n.kind} note by ${n.actor}`, { ref: n.id, detail: String(n.body).slice(0, 120) });
  for (const o of orders) push(o.ordered_at, 'order', `${o.kind}: ${o.label}`, { ref: o.id, detail: o.status });
  for (const r of results) push(r.entered_at, 'result', `${r.value_num ?? r.value_text ?? ''} ${r.unit ?? ''} (${r.flag ?? '—'})`.trim(), { ref: r.order_id, detail: r.status });
  for (const p of prescriptions) push(p.created_at, 'prescription', `${p.drug_name} ${p.dose}`, { ref: p.id, detail: p.status });
  for (const a of admissions) {
    push(a.admitted_at, 'admission', `Admitted to ${a.ward} ${a.bed ?? ''}`.trim(), { ref: a.id });
    if (a.discharged_at) push(a.discharged_at, 'admission', `Discharged from ${a.ward}`, { ref: a.id });
  }
  for (const d of documents) push(d.created_at, 'document', `${d.title} v${d.version}`, { ref: d.id, detail: d.folder });
  for (const c of consultations) {
    push(c.started_at, 'consultation', `Consultation started by ${c.clinician}`, { ref: c.id });
    if (c.closed_at) push(c.closed_at, 'consultation', `Consultation closed${c.locked ? ' and locked' : ''}`, { ref: c.id });
  }
  for (const p of problemList) {
    push(p.created_at, 'problem', `Problem: ${p.description}`, { ref: p.id, detail: p.status });
    if (p.resolved_on) push(`${p.resolved_on}T00:00:00.000Z`, 'problem', `Resolved: ${p.description}`, { ref: p.id });
  }

  events.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return {
    patient,
    problems: problemList,
    activeProblems: problemList.filter((p) => p.status === 'active').length,
    consultations,
    encounters,
    documents,
    timeline: events.slice(-Number(limit) || -200),
  };
}
