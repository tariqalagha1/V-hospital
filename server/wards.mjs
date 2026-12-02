/**
 * Wards, beds and admissions.
 *
 * The bed interlock is a partial unique index on open admissions: two simultaneous admits to one bed
 * cannot both commit, and the loser gets 409 from the database. Discharge closes the admission, which
 * frees the bed without deleting anything.
 */

import { audit, now } from '../db/lib.mjs';
import { withTx } from '../db/tx.mjs';
import { HttpError } from './errors.mjs';

const BEDDED = `
  select a.*, b.label as bed_label, b.kind as bed_kind, w.name as ward_name, p.mrn,
         p.given_name || ' ' || p.family_name as patient_name
  from admission a
  join bed b on b.id = a.bed_id
  join ward w on w.id = b.ward_id
  join patient p on p.id = a.patient_id`;

export function board(db) {
  return db.prepare('select * from ward where active = 1 order by name').all().map((w) => ({
    ward: w,
    beds: db.prepare(`select b.id, b.label, b.kind, a.id as admission_id, p.mrn,
                             p.given_name || ' ' || p.family_name as patient_name, a.admitted_at
                      from bed b
                      left join admission a on a.bed_id = b.id and a.status = 'admitted'
                      left join patient p on p.id = a.patient_id
                      where b.ward_id = ? and b.active = 1 order by b.label`).all(w.id),
    free: db.prepare(`select count(*) n from bed b where b.ward_id = ? and b.active = 1
                      and not exists (select 1 from admission a where a.bed_id = b.id and a.status = 'admitted')`).get(w.id).n,
  }));
}

export const createWard = (db, { name, specialty = null, floor = null, actorId = null }) => withTx(db, () => {
  if (!name || !String(name).trim()) throw new HttpError(400, 'name_required', 'a ward needs a name');
  if (db.prepare('select 1 as x from ward where name = ?').get(String(name).trim())) {
    throw new HttpError(409, 'ward_exists', 'a ward with that name already exists');
  }
  const r = db.prepare('insert into ward(name, specialty, floor, created_at) values (?, ?, ?, ?)')
    .run(String(name).trim(), specialty, floor, now());
  audit(db, { actorId, action: 'ward.create', entity: 'ward', entityId: Number(r.lastInsertRowid) });
  return db.prepare('select * from ward where id = ?').get(Number(r.lastInsertRowid));
});

export const addBed = (db, { wardId, label, kind = 'standard', actorId = null }) => withTx(db, () => {
  if (!db.prepare('select 1 as x from ward where id = ?').get(wardId)) {
    throw new HttpError(404, 'ward_not_found', 'no such ward');
  }
  try {
    db.prepare('insert into bed(ward_id, label, kind, created_at) values (?, ?, ?, ?)').run(wardId, label, kind, now());
  } catch (err) {
    if (/UNIQUE/.test(err?.message ?? '')) throw new HttpError(409, 'bed_exists', 'that bed label already exists in this ward');
    throw err;
  }
  audit(db, { actorId, action: 'bed.create', entity: 'bed' });
  return db.prepare('select * from bed where ward_id = ? and label = ?').get(wardId, label);
});

export const admit = (db, { patientId, bedId, encounterId = null, attendingId = null, reason = null, actorId = null }) =>
  withTx(db, () => {
    if (!db.prepare('select 1 as x from patient where id = ?').get(patientId)) {
      throw new HttpError(404, 'patient_not_found', 'no such patient');
    }
    const bed = db.prepare('select * from bed where id = ? and active = 1').get(bedId);
    if (!bed) throw new HttpError(404, 'bed_not_found', 'no such bed');
    let id;
    try {
      id = Number(db.prepare(`insert into admission(patient_id, bed_id, encounter_id, attending_id, reason,
                                                 admitted_at, created_by)
                              values (?, ?, ?, ?, ?, ?, ?)`)
        .run(patientId, bedId, encounterId, attendingId, reason, now(), actorId).lastInsertRowid);
    } catch (err) {
      const msg = err?.message ?? '';
      if (msg.includes('admission.bed_id')) throw new HttpError(409, 'bed_occupied', 'that bed is already occupied');
      if (msg.includes('admission.patient_id')) throw new HttpError(409, 'already_admitted', 'this patient is already admitted');
      throw err;
    }
    db.prepare('insert into admission_event(admission_id, kind, note, at, actor_id) values (?, ?, ?, ?, ?)')
      .run(id, 'admitted', `bed ${bed.label}`, now(), actorId);
    audit(db, { actorId, action: 'admission.create', entity: 'admission', entityId: id });
    return getAdmission(db, { admissionId: id });
  });

export function getAdmission(db, { admissionId }) {
  const row = db.prepare(`${BEDDED} where a.id = ?`).get(admissionId);
  if (!row) throw new HttpError(404, 'admission_not_found', 'no such admission');
  row.events = db.prepare('select * from admission_event where admission_id = ? order by id').all(admissionId);
  return row;
}

export const transfer = (db, { admissionId, bedId, note = null, actorId = null }) => withTx(db, () => {
  const adm = db.prepare('select * from admission where id = ?').get(admissionId);
  if (!adm) throw new HttpError(404, 'admission_not_found', 'no such admission');
  if (adm.status !== 'admitted') throw new HttpError(409, 'not_admitted', `admission is ${adm.status}`);
  const bed = db.prepare('select * from bed where id = ? and active = 1').get(bedId);
  if (!bed) throw new HttpError(404, 'bed_not_found', 'no such bed');
  if (adm.bed_id === bedId) throw new HttpError(409, 'same_bed', 'the patient is already in that bed');
  let changed;
  try {
    changed = db.prepare(`update admission set bed_id = ?, version = version + 1
                          where id = ? and version = ? and status = 'admitted'`)
      .run(bedId, admissionId, adm.version).changes;
  } catch (err) {
    if ((err?.message ?? '').includes('admission.bed_id')) throw new HttpError(409, 'bed_occupied', 'that bed is already occupied');
    throw err;
  }
  if (changed !== 1) throw new HttpError(409, 'stale_version', 'the admission changed underneath you');
  db.prepare('insert into admission_event(admission_id, kind, note, at, actor_id) values (?, ?, ?, ?, ?)')
    .run(admissionId, 'transferred', `to bed ${bed.label}${note ? ': ' + note : ''}`, now(), actorId);
  audit(db, { actorId, action: 'admission.transfer', entity: 'admission', entityId: admissionId });
  return getAdmission(db, { admissionId });
});

export const discharge = (db, { admissionId, note = null, actorId = null }) => withTx(db, () => {
  const adm = db.prepare('select * from admission where id = ?').get(admissionId);
  if (!adm) throw new HttpError(404, 'admission_not_found', 'no such admission');
  if (adm.status !== 'admitted') throw new HttpError(409, 'not_admitted', `admission is ${adm.status}`);
  const changed = db.prepare(`update admission set status = 'discharged', discharged_at = ?, version = version + 1
                              where id = ? and version = ? and status = 'admitted'`)
    .run(now(), admissionId, adm.version).changes;
  if (changed !== 1) throw new HttpError(409, 'stale_version', 'the admission changed underneath you');
  db.prepare('insert into admission_event(admission_id, kind, note, at, actor_id) values (?, ?, ?, ?, ?)')
    .run(admissionId, 'discharged', note, now(), actorId);
  audit(db, { actorId, action: 'admission.discharge', entity: 'admission', entityId: admissionId });
  return getAdmission(db, { admissionId });
});

export function admissions(db, { status = null, patientId = null, limit = 100 } = {}) {
  const where = [], params = [];
  if (status) { where.push('a.status = ?'); params.push(status); }
  if (patientId) { where.push('a.patient_id = ?'); params.push(patientId); }
  return db.prepare(`${BEDDED} ${where.length ? 'where ' + where.join(' and ') : ''}
                     order by a.admitted_at desc limit ?`).all(...params, Math.min(Number(limit) || 100, 500));
}
