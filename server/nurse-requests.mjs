/**
 * Nurse-initiated requests — HM7-23 prescriptions and HM7-24 ward transfers.
 *
 * The pattern is the same for both, and it is the pattern the hospital already uses: a request is recorded, a decision is
 * recorded against it, and only an approved request causes a clinical or physical fact. A request by itself never
 * dispenses a drug and never moves a patient.
 */

import { withTx } from '../db/tx.mjs';
import { HttpError } from './errors.mjs';
import { audit, now } from '../db/lib.mjs';
import { can } from './auth.mjs';
import { createOrder } from './orders.mjs';
import { transfer } from './wards.mjs';


const one = (db, sql, ...args) => db.prepare(sql).get(...args);

/** A nurse asks for a drug to be prescribed. Nothing is ordered, dispensed or charged by this call. */
function requestPrescriptionTx(db, { encounterId, drugCode, dose, route = null, frequency = null, note = null, actorId }) {
  const enc = one(db, 'select id, status, patient_id pid from encounter where id = ?', Number(encounterId));
  if (!enc) throw new HttpError(404, 'encounter_not_found', 'No such encounter.');
  if (enc.status !== 'open') throw new HttpError(409, 'encounter_closed', 'The encounter is closed; a physician must reopen it.');
  if (!drugCode || !String(drugCode).trim()) throw new HttpError(400, 'missing_drug', 'Name the drug being requested.');
  if (!dose || !String(dose).trim()) throw new HttpError(400, 'missing_dose', 'A prescription request needs a dose.');
  const drug = one(db, 'select code, name, is_active from drug_catalogue where code = ?', String(drugCode));
  if (!drug) throw new HttpError(404, 'drug_not_found', `No drug ${drugCode} in the catalogue.`);
  if (!drug.is_active) throw new HttpError(409, 'drug_inactive', `${drug.name} is retired and cannot be prescribed.`);

  const res = db.prepare(`insert into nurse_prescription(encounter_id, drug_code, dose, route, frequency, note, requested_by, requested_at)
                          values (?,?,?,?,?,?,?,?)`)
    .run(enc.id, drug.code, String(dose), route, frequency, note, actorId, now());
  const id = Number(res.lastInsertRowid);
  audit(db, { actorId, action: 'nurse_prescription.request', entity: 'nurse_prescription', entityId: id,
    detail: { encounterId: enc.id, drugCode: drug.code, dose: String(dose) } });
  return one(db, 'select * from nurse_prescription where id = ?', id);
}

export const requestPrescription = (db, args) => withTx(db, () => requestPrescriptionTx(db, args));

/**
 * A physician decides. Authorising writes the clinical order through the ordinary order service — one order, one code
 * path — so the medication then behaves exactly like any other prescription. A rejection keeps the ask, with a reason.
 */
function decidePrescriptionTx(db, { id, decision, note = null, actorId }) {
  const row = one(db, 'select * from nurse_prescription where id = ?', Number(id));
  if (!row) throw new HttpError(404, 'request_not_found', 'No such prescription request.');
  if (row.status !== 'pending') throw new HttpError(409, 'already_decided', `This request is already ${row.status}.`);
  if (!['authorised', 'rejected'].includes(decision)) throw new HttpError(400, 'bad_decision', 'Decision must be authorised or rejected.');
  if (decision === 'rejected' && !note) throw new HttpError(400, 'reason_required', 'Say why the request is refused.');

  let orderId = null;
  if (decision === 'authorised') {
    const drug = one(db, 'select name from drug_catalogue where code = ?', row.drug_code);
    const order = createOrder(db, { encounterId: row.encounter_id, actorId, kind: 'medication', code: row.drug_code,
      label: drug?.name ?? row.drug_code, priority: 'routine',
      clinicalNote: `Nurse request #${row.id}: ${row.dose}${row.frequency ? ' ' + row.frequency : ''}` });
    orderId = order.id;
  }
  db.prepare(`update nurse_prescription set status = ?, decided_by = ?, decided_at = ?, decision_note = ?, order_id = ?
              where id = ? and status = 'pending'`)
    .run(decision, actorId, now(), note, orderId, row.id);
  audit(db, { actorId, action: `nurse_prescription.${decision}`, entity: 'nurse_prescription', entityId: row.id,
    detail: { orderId } });
  return one(db, 'select * from nurse_prescription where id = ?', row.id);
}

export const decidePrescription = (db, args) => withTx(db, () => decidePrescriptionTx(db, args));

export function prescriptions(db, { status = null, encounterId = null, limit = 50 } = {}) {
  const where = [];
  const args = [];
  if (status) { where.push('p.status = ?'); args.push(status); }
  if (encounterId) { where.push('p.encounter_id = ?'); args.push(Number(encounterId)); }
  return db.prepare(`select p.*, u.full_name requested_by_name, d.full_name decided_by_name
                     from nurse_prescription p
                     left join app_user u on u.id = p.requested_by
                     left join app_user d on d.id = p.decided_by
                     ${where.length ? 'where ' + where.join(' and ') : ''}
                     order by p.requested_at desc limit ?`).all(...args, Number(limit));
}

/** A nurse asks for a patient to move beds. The bed is not reserved: availability is settled at approval. */
function requestTransferTx(db, { admissionId, toBedId, reason = null, actorId }) {
  const adm = one(db, 'select * from admission where id = ?', Number(admissionId));
  if (!adm) throw new HttpError(404, 'admission_not_found', 'No such admission.');
  if (adm.status !== 'admitted') throw new HttpError(409, 'not_admitted', 'That patient is not currently admitted.');
  const bed = one(db, `select b.id, b.label, b.active, w.name ward_name from bed b join ward w on w.id = b.ward_id where b.id = ?`, Number(toBedId));
  if (!bed) throw new HttpError(404, 'bed_not_found', 'No such bed.');
  if (!bed.active) throw new HttpError(409, 'bed_inactive', `${bed.label} is not in use.`);
  if (bed.id === adm.bed_id) throw new HttpError(400, 'same_bed', 'The patient is already in that bed.');
  const open = one(db, `select id from transfer_request where admission_id = ? and status = 'pending'`, adm.id);
  if (open) throw new HttpError(409, 'request_pending', 'That admission already has a pending transfer request.');

  const res = db.prepare(`insert into transfer_request(admission_id, from_bed_id, to_bed_id, reason, requested_by, requested_at)
                          values (?,?,?,?,?,?)`).run(adm.id, adm.bed_id, bed.id, reason, actorId, now());
  const id = Number(res.lastInsertRowid);
  audit(db, { actorId, action: 'transfer.request', entity: 'transfer_request', entityId: id,
    detail: { admissionId: adm.id, fromBedId: adm.bed_id, toBedId: bed.id } });
  return one(db, 'select * from transfer_request where id = ?', id);
}

export const requestTransfer = (db, args) => withTx(db, () => requestTransferTx(db, args));

function decideTransferTx(db, { id, decision, note = null, actorId }) {
  const row = one(db, 'select * from transfer_request where id = ?', Number(id));
  if (!row) throw new HttpError(404, 'request_not_found', 'No such transfer request.');
  if (row.status !== 'pending') throw new HttpError(409, 'already_decided', `This request is already ${row.status}.`);
  if (!['approved', 'rejected'].includes(decision)) throw new HttpError(400, 'bad_decision', 'Decision must be approved or rejected.');
  if (decision === 'rejected' && !note) throw new HttpError(400, 'reason_required', 'Say why the transfer is refused.');

  if (decision === 'approved') {
    // the same service the ward board uses: bed occupancy, admission history and audit all come from one place
    transfer(db, { admissionId: row.admission_id, bedId: row.to_bed_id, note: row.reason, actorId });
  }
  db.prepare(`update transfer_request set status = ?, decided_by = ?, decided_at = ?, decision_note = ?
              where id = ? and status = 'pending'`).run(decision, actorId, now(), note, row.id);
  audit(db, { actorId, action: `transfer.${decision}`, entity: 'transfer_request', entityId: row.id,
    detail: { admissionId: row.admission_id } });
  return one(db, 'select * from transfer_request where id = ?', row.id);
}

export const decideTransfer = (db, args) => withTx(db, () => decideTransferTx(db, args));

export function transferRequests(db, { status = null, limit = 50 } = {}) {
  return db.prepare(`select t.*, u.full_name requested_by_name, d.full_name decided_by_name,
                            bf.label from_bed, bt.label to_bed, p.given_name || ' ' || p.family_name patient_name
                     from transfer_request t
                     join admission a on a.id = t.admission_id
                     join patient p on p.id = a.patient_id
                     join bed bf on bf.id = t.from_bed_id
                     join bed bt on bt.id = t.to_bed_id
                     left join app_user u on u.id = t.requested_by
                     left join app_user d on d.id = t.decided_by
                     ${status ? 'where t.status = ?' : ''}
                     order by t.requested_at desc limit ?`).all(...(status ? [status] : []), Number(limit));
}
