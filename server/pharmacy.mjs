/**
 * Pharmacy: prescribing, interaction/allergy screening, dispensing.
 *
 * Screening happens server-side, on the same connection as the write, so a client cannot skip it.
 * Major interactions and recorded allergies refuse the prescription; moderate interactions are
 * allowed but returned to the prescriber and recorded in the audit detail — a clinician may
 * legitimately accept them, and hiding that decision would be worse than logging it.
 */

import { audit } from '../db/lib.mjs';
import { HttpError } from './errors.mjs';
import { withTx } from '../db/tx.mjs';
import { hit } from './failpoint.mjs';
import { deduct } from './stock.mjs';
import { adjustChargeForReturn, reconcileTx } from './billing.mjs';

/** The dispensing unit the pharmacy actually holds this drug in, derived from its form when not set. */
export function unitFor(db, drugCode) {
  const drug = db.prepare('select dispense_unit, form from drug_catalogue where code = ?').get(drugCode);
  if (!drug) return null;
  if (drug.dispense_unit) return drug.dispense_unit;
  const form = String(drug.form ?? '').toLowerCase();
  if (form.includes('tablet')) return 'TABLET';
  if (form.includes('capsule')) return 'CAPSULE';
  if (form.includes('syrup') || form.includes('suspension') || form.includes('solution') || form.includes('liquid')) return 'ML';
  if (form.includes('vial')) return 'VIAL';
  if (form.includes('ampoule') || form.includes('inject')) return 'AMPOULE';
  if (form.includes('sachet') || form.includes('powder')) return 'SACHET';
  if (form.includes('cream') || form.includes('ointment') || form.includes('gel')) return 'TUBE';
  if (form.includes('suppositor')) return 'SUPPOSITORY';
  return 'UNIT';
}

const label = (db, id) => (id == null ? 'system'
  : db.prepare('select display_name from app_user where id = ?').get(id)?.display_name ?? 'system');

export function searchDrugs(db, q = '', limit = 25) {
  const term = String(q ?? '').trim();
  if (!term) {
    return db.prepare(`select code, name, drug_class, form, strength, route, is_controlled
                       from drug_catalogue where is_active = 1 order by name limit ?`).all(limit);
  }
  const like = `%${term.replace(/[%_]/g, (m) => '\\' + m)}%`;
  return db.prepare(`select code, name, drug_class, form, strength, route, is_controlled
                     from drug_catalogue
                     where is_active = 1 and (code like ? escape '\\' or name like ? escape '\\' or drug_class like ? escape '\\')
                     order by name limit ?`).all(like, like, like, limit);
}

/** Allergy screening: a token of the recorded substance matches the drug name or its class. */
export function checkAllergies(db, patientId, drug) {
  const allergies = db.prepare(`select substance, reaction, severity from patient_allergy
                                where patient_id = ? and deleted_at is null`).all(patientId);
  const drugName = String(drug.name).toLowerCase();
  const drugClass = String(drug.drug_class ?? '').toLowerCase();
  const hits = [];
  for (const a of allergies) {
    const substance = String(a.substance).toLowerCase().trim();
    if (!substance) continue;
    const tokens = substance.split(/[^a-z0-9]+/).filter((t) => t.length >= 4);
    const matchesName = drugName.includes(substance) || tokens.some((t) => drugName.includes(t));
    const matchesClass = drugClass && (drugClass.includes(substance) || substance.includes(drugClass));
    if (matchesName || matchesClass) hits.push(a);
  }
  return hits;
}

export function checkInteractions(db, patientId, drugCode) {
  return db.prepare(`
    select i.severity, i.effect, i.drug_a, i.drug_b,
           case when i.drug_a = ? then i.drug_b else i.drug_a end as other_code,
           (select name from drug_catalogue where code = case when i.drug_a = ? then i.drug_b else i.drug_a end) as other_name
    from drug_interaction i
    join prescription p on p.drug_code = case when i.drug_a = ? then i.drug_b else i.drug_a end
    where (i.drug_a = ? or i.drug_b = ?)
      and p.patient_id = ?
      and p.status in ('active','dispensed')
      and p.deleted_at is null`).all(drugCode, drugCode, drugCode, drugCode, drugCode, patientId);
}

function prescribeTx(db, { encounterId, drugCode, dose, route, frequency, durationDays = null, quantityUnits = null, actorId }) {
  const encounter = db.prepare('select id, patient_id, status from encounter where id = ?').get(encounterId);
  if (!encounter) throw new HttpError(404, 'encounter_not_found', 'No such encounter.');
  if (encounter.status === 'closed') throw new HttpError(409, 'encounter_closed', 'This encounter is closed.');

  const drug = db.prepare('select * from drug_catalogue where code = ? and is_active = 1').get(String(drugCode));
  if (!drug) throw new HttpError(400, 'unknown_drug', `"${drugCode}" is not in the drug catalogue.`);

  const allergies = checkAllergies(db, encounter.patient_id, drug);
  if (allergies.length) {
    throw new HttpError(409, 'allergy_conflict',
      `Recorded allergy to ${allergies.map((a) => a.substance).join(', ')} — ${drug.name} is not safe to prescribe.`,
      { allergies: allergies.map((a) => a.substance) });
  }

  const interactions = checkInteractions(db, encounter.patient_id, drug.code);
  const major = interactions.filter((i) => i.severity === 'major');
  if (major.length) {
    throw new HttpError(409, 'major_interaction',
      `${drug.name} interacts with ${major.map((i) => i.other_name).join(', ')} — ${major[0].effect}`,
      { interactions: major });
  }

  const unit = unitFor(db, drugCode);
  const res = db.prepare(`insert into prescription(encounter_id, patient_id, drug_code, dose, route, frequency, duration_days, quantity_units, dispense_unit, prescribed_by)
                          values (?,?,?,?,?,?,?,?,?,?)`)
    .run(encounterId, encounter.patient_id, drug.code,
      String(dose ?? drug.default_dose ?? '').trim() || 'as directed',
      String(route ?? drug.route ?? 'oral').trim(),
      String(frequency ?? drug.default_freq ?? '').trim() || 'as directed',
      durationDays == null ? null : Number(durationDays),
      quantityUnits == null ? null : Number(quantityUnits), unit, actorId ?? null);
  const id = Number(res.lastInsertRowid);
  hit('prescribe.after_insert');

  audit(db, {
    actorId, actorLabel: label(db, actorId), action: 'prescription.create',
    entity: 'prescription', entityId: id,
    detail: {
      encounterId, drug: drug.code, dose, route, frequency,
      warnings: interactions.map((i) => `${i.severity}: ${i.other_name}`),
    },
  });
  return { prescription: getPrescription(db, id), warnings: interactions };
}
export function prescribe(...args) { return withTx(args[0], () => prescribeTx(...args)); }

export function getPrescription(db, id) {
  const row = db.prepare(`select p.*, d.name as drug_name, d.strength, d.form, d.is_controlled,
                                 u.display_name as prescribed_by_name,
                                 (select count(*) from prescription_dispense x where x.prescription_id = p.id) as dispenses
                          from prescription p
                          join drug_catalogue d on d.code = p.drug_code
                          left join app_user u on u.id = p.prescribed_by
                          where p.id = ?`).get(id);
  if (!row) throw new HttpError(404, 'prescription_not_found', 'No such prescription.');
  return row;
}

export function listPrescriptions(db, encounterId) {
  return db.prepare(`select p.id, p.drug_code, p.dose, p.route, p.frequency, p.duration_days, p.status,
                            p.created_at, p.cancel_reason, d.name as drug_name, d.is_controlled,
                            u.display_name as prescribed_by_name,
                            (select count(*) from prescription_dispense x where x.prescription_id = p.id) as dispenses
                     from prescription p
                     join drug_catalogue d on d.code = p.drug_code
                     left join app_user u on u.id = p.prescribed_by
                     where p.encounter_id = ? and p.deleted_at is null
                     order by p.id desc`).all(encounterId);
}

/**
 * The pharmacy worklist: prescriptions that still owe units to the patient, with what remains, so the
 * counter knows what to hand over without opening each chart.
 */
export function pendingPrescriptions(db, { patientId = null, limit = 100 } = {}) {
  return db.prepare(`select p.*, d.name as drug_name, d.strength, d.form, d.is_controlled,
                            pt.mrn, pt.given_name || ' ' || pt.family_name as patient_name,
                            coalesce(p.quantity_units - p.dispensed_units, 1) as remaining,
                            e.id as encounter_ref
                     from prescription p
                     join drug_catalogue d on d.code = p.drug_code
                     join patient pt on pt.id = p.patient_id
                     left join encounter e on e.id = p.encounter_id
                     where p.deleted_at is null
                       and p.status in ('active', 'partially_dispensed')
                       ${patientId ? 'and p.patient_id = ?' : ''}
                     order by p.created_at asc, p.id asc limit ?`)
    .all(...(patientId ? [Number(patientId)] : []), Math.min(Number(limit) || 100, 300));
}

/**
 * Return dispensed units to the shelf, linked to the dispensing transaction that produced them: the
 * return names the dispense row, and stock comes back only through that link, so a return can never
 * exceed what was actually handed out. Quarantined returns do not go back on sale.
 */
export function returnDispense(db, { dispenseId, units = null, reason, disposition = 'restock', actorId = null }) {
  const why = String(reason ?? '').trim();
  if (!why) throw new HttpError(400, 'reason_required', 'A return needs a reason.');
  const kind = String(disposition ?? 'restock');
  if (!['restock', 'quarantine', 'destroy'].includes(kind)) {
    throw new HttpError(400, 'invalid_disposition', 'disposition must be restock, quarantine or destroy');
  }

  return withTx(db, () => {
    const row = db.prepare(`select d.*, p.drug_code, p.id as rx_id from prescription_dispense d
                            join prescription p on p.id = d.prescription_id where d.id = ?`).get(Number(dispenseId));
    if (!row) throw new HttpError(404, 'dispense_not_found', 'no such dispensing record');

    const already = db.prepare('select coalesce(sum(units),0) u from prescription_return where dispense_id = ?')
      .get(Number(dispenseId)).u;
    const available = row.units - already;
    if (available <= 0) throw new HttpError(409, 'nothing_to_return', 'every unit from that dispense has been returned');
    const qty = units == null ? available : Number(units);
    if (!Number.isInteger(qty) || qty <= 0) throw new HttpError(400, 'bad_units', 'Return units must be a positive integer.');
    if (qty > available) {
      throw new HttpError(409, 'exceeds_dispensed',
        `Only ${available} unit(s) from that dispense can still be returned; ${qty} requested.`,
        { available, requested: qty });
    }

    db.prepare(`insert into prescription_return (dispense_id, units, disposition, reason, actor_id)
                values (?,?,?,?,?)`).run(Number(dispenseId), qty, kind, why, actorId ?? null);

    if (kind === 'restock') {
      db.prepare('update stock_item set on_hand = on_hand + ?, updated_at = ? where drug_code = ?')
        .run(qty, new Date().toISOString(), row.drug_code);
      // put the units back in the lots they came from, in the same order the dispense drew them, so the
      // allocation trail still explains the stock after a return
      let left = qty;
      const allocs = db.prepare(`select b.*, coalesce((select sum(r.units) from return_allocation r
                                                        where r.dispense_batch_id = b.id), 0) returned
                                   from dispense_batch b where b.dispense_id = ? order by b.expires_on asc, b.id asc`)
        .all(Number(dispenseId));
      const insRet = db.prepare('insert into return_allocation (dispense_batch_id, dispense_id, units) values (?,?,?)');
      for (const a of allocs) {
        if (left === 0) break;
        const room = a.qty - a.returned;
        if (room <= 0) continue;
        const put = Math.min(room, left);
        if (a.batch_id) db.prepare('update stock_batch set qty = qty + ? where id = ?').run(put, a.batch_id);
        // back to the location it left: MAIN is implicit (the lot total), anything else gets its holding restored
        const backTo = Number(a.location_id ?? 1);
        if (a.batch_id && backTo !== 1) {
          db.prepare(`insert into stock_batch_location(batch_id, location_id, qty, updated_at)
                      values (?,?,?,?)
                      on conflict(batch_id, location_id) do update set qty = qty + excluded.qty, updated_at = excluded.updated_at`)
            .run(a.batch_id, backTo, put, new Date().toISOString());
        }
        db.prepare(`insert into stock_movement(drug_code, batch_id, kind, qty, actor_id, reason, at, location_id)
                    values (?,?,?,?,?,?,?,?)`)
          .run(row.drug_code, a.batch_id ?? null, 'return', put, actorId ?? null, `${why} (rx ${row.rx_id})`, new Date().toISOString(), backTo);
        insRet.run(a.id, Number(dispenseId), put);
        left -= put;
      }
      if (left > 0) {
        db.prepare(`insert into stock_movement(drug_code, kind, qty, actor_id, reason, at, location_id)
                    values (?,?,?,?,?,?,?)`)
          .run(row.drug_code, 'return', left, actorId ?? null, `${why} (rx ${row.rx_id}, no lot)`, new Date().toISOString(), 1);
      }
    }

    // the charge follows the return: the patient is billed for what they kept
    try { adjustChargeForReturn(db, { dispenseId: Number(dispenseId), returnedUnits: qty, actorId }); }
    catch (err) { if (err?.code !== 'invoice_voided') throw err; }

    // the prescription owes those units again, so the worklist can re-dispense them
    db.prepare(`update prescription
                   set dispensed_units = max(0, dispensed_units - ?),
                       status = case when status = 'dispensed' then 'partially_dispensed' else status end
                 where id = ?`).run(qty, row.rx_id);

    audit(db, { actorId, actorLabel: label(db, actorId), action: 'prescription.return',
      entity: 'prescription', entityId: row.rx_id,
      detail: { dispenseId: Number(dispenseId), units: qty, disposition: kind, reason: why } });

    return { dispenseId: Number(dispenseId), prescriptionId: row.rx_id, units: qty, disposition: kind };
  });
}

function dispenseTx(db, { prescriptionId, quantity, units = 1, note = null, witnessId = null, actorId, locationId = 1 }) {
  const rx = db.prepare('select * from prescription where id = ? and deleted_at is null').get(prescriptionId);
  if (!rx) throw new HttpError(404, 'prescription_not_found', 'No such prescription.');
  if (rx.status === 'cancelled') throw new HttpError(409, 'prescription_cancelled', 'That prescription was cancelled.');
  if (rx.status === 'dispensed') throw new HttpError(409, 'already_dispensed', 'This prescription is already fully dispensed.');

  // a controlled drug is not handed over on the prescriber's word alone: a named person checks it first, and the
  // check is recorded on the prescription rather than in a conversation
  const drug = db.prepare('select is_controlled from drug_catalogue where code = ?').get(rx.drug_code);
  if (drug?.is_controlled && !rx.verified_at) {
    throw new HttpError(409, 'verification_required',
      `${rx.drug_code} is a controlled drug: a pharmacist must verify the prescription before it is dispensed.`);
  }

  const requested = Number(units);
  if (!Number.isInteger(requested) || requested <= 0) {
    throw new HttpError(400, 'bad_units', 'Dispense units must be a positive integer.');
  }

  // a dispense is counted in the unit the drug is actually held in; a request that names a different unit
  // (a pack, a bottle) is refused rather than silently reinterpreted
  const stockUnit = unitFor(db, rx.drug_code);
  if (stockUnit && rx.dispense_unit && stockUnit !== rx.dispense_unit) {
    throw new HttpError(409, 'unit_mismatch',
      `This prescription was written in ${rx.dispense_unit} but ${rx.drug_code} is held in ${stockUnit}.`,
      { prescribedUnit: rx.dispense_unit, stockUnit });
  }

  // Partial dispensing: a prescription that names a quantity can be handed out across several visits,
  // but never beyond what was prescribed. Without a quantity the old single-shot behaviour applies.
  let remaining = null;
  if (rx.quantity_units != null) {
    remaining = rx.quantity_units - (rx.dispensed_units ?? 0);
    if (remaining <= 0) throw new HttpError(409, 'already_dispensed', 'This prescription is already fully dispensed.');
    if (requested > remaining) {
      throw new HttpError(409, 'exceeds_prescribed',
        `Only ${remaining} unit(s) remain on this prescription; ${requested} requested.`,
        { remaining, requested });
    }
  }

  // Stock comes off in the same transaction as the dispense row: a failed deduction must not leave
  // a prescription marked dispensed, and a recorded dispense must always have moved stock.
  const moved = deduct(db, { drugCode: rx.drug_code, units: requested, reference: `rx:${prescriptionId}`, actorId, locationId });

  const res = db.prepare('insert into prescription_dispense(prescription_id, quantity, units, dispensed_by, note) values (?,?,?,?,?)')
    .run(prescriptionId, quantity ?? null, moved.units, actorId, note);
  const dispenseId = Number(res.lastInsertRowid);

  // which lots paid for this dispense: without this a recall cannot name the patients who received a lot
  const alloc = db.prepare(`insert into dispense_batch (dispense_id, batch_id, drug_code, lot, expires_on, qty, location_id)
                            values (?,?,?,?,?,?,?)`);
  for (const d of moved.draws ?? []) {
    // the location travels with the allocation: a return must go back to the shelf the unit left, not to the main store
    alloc.run(dispenseId, d.batchId, rx.drug_code, d.lot, d.expiresOn, d.qty, d.locationId ?? 1);
  }
  hit('dispense.after_insert');

  if (rx.quantity_units != null) {
    const dispensed = (rx.dispensed_units ?? 0) + moved.units;
    const complete = dispensed >= rx.quantity_units;
    db.prepare("update prescription set dispensed_units = ?, status = ? where id = ?")
      .run(dispensed, complete ? 'dispensed' : 'partially_dispensed', prescriptionId);
  } else {
    db.prepare("update prescription set status = 'dispensed' where id = ?").run(prescriptionId);
  }

  // the register: every controlled unit that leaves the pharmacy, with the balance struck afterwards
  if (drug?.is_controlled) {
    const onHand = db.prepare('select coalesce(sum(qty), 0) as q from stock_batch where drug_code = ?').get(rx.drug_code).q;
    db.prepare(`insert into controlled_drug_register
                  (prescription_id, drug_code, units, balance_after, witness_id, note, actor_id)
                values (?, ?, ?, ?, ?, ?, ?)`)
      .run(prescriptionId, rx.drug_code, moved.units, onHand,
        witnessId == null ? null : Number(witnessId), note == null ? null : String(note).trim() || null, actorId);
  }

  // the money follows the medicine: the dispense and its charge commit together, once per dispense
  let charge = null;
  try {
    charge = reconcileTx(db, { encounterId: rx.encounter_id, actorId });
  } catch (err) {
    charge = { error: err?.code ?? err?.message ?? 'reconcile_failed' };
  }

  audit(db, {
    actorId, actorLabel: label(db, actorId), action: 'prescription.dispense',
    entity: 'prescription', entityId: prescriptionId,
    detail: { drug: rx.drug_code, quantity: quantity ?? null, units: moved.units, dispenseId, charged: charge?.added?.length ?? 0, chargeError: charge?.error ?? null },
  });
  return getPrescription(db, prescriptionId);
}
export function dispense(...args) { return withTx(args[0], () => dispenseTx(...args)); }

/**
 * Pharmacist verification. One check per prescription: re-verifying is refused rather than silently moving the
 * timestamp, so the register can always be traced to the single person who released it.
 */
export const verifyPrescription = (db, { prescriptionId, note = null, actorId }) => withTx(db, () => {
  const rx = db.prepare('select * from prescription where id = ? and deleted_at is null').get(prescriptionId);
  if (!rx) throw new HttpError(404, 'prescription_not_found', 'No such prescription.');
  if (rx.status === 'cancelled') throw new HttpError(409, 'prescription_cancelled', 'That prescription was cancelled.');
  if (rx.verified_at) throw new HttpError(409, 'already_verified', 'That prescription is already verified.');
  db.prepare(`update prescription set verified_by = ?, verification_note = ?,
              verified_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') where id = ?`)
    .run(actorId, note == null ? null : String(note).trim() || null, prescriptionId);
  audit(db, { actorId, action: 'prescription.verify', entity: 'prescription', entityId: prescriptionId,
    detail: { drug: rx.drug_code, note: note ?? null } });
  return getPrescription(db, prescriptionId);
});

function cancelPrescriptionTx(db, { prescriptionId, reason, actorId }) {
  const rx = db.prepare('select * from prescription where id = ? and deleted_at is null').get(prescriptionId);
  if (!rx) throw new HttpError(404, 'prescription_not_found', 'No such prescription.');
  if (!reason || !String(reason).trim()) throw new HttpError(400, 'reason_required', 'Cancelling a prescription needs a reason.');
  if (rx.status === 'dispensed') throw new HttpError(409, 'already_dispensed', 'A dispensed prescription cannot be cancelled.');
  if (rx.status === 'cancelled') throw new HttpError(409, 'already_cancelled', 'That prescription is already cancelled.');

  // an amendment is a cancellation plus a new prescription, so the check that released the old one must not
  // survive it: a cancellation voids the verification explicitly rather than relying on the new row being blank
  db.prepare(`update prescription set status = 'cancelled', cancelled_by = ?, cancel_reason = ?,
              verified_by = null, verified_at = null, verification_note = null where id = ?`)
    .run(actorId, String(reason).trim(), prescriptionId);
  audit(db, {
    actorId, actorLabel: label(db, actorId), action: 'prescription.cancel',
    entity: 'prescription', entityId: prescriptionId, detail: { drug: rx.drug_code, reason: String(reason).trim() },
  });
  return getPrescription(db, prescriptionId);
}
export function cancelPrescription(...args) { return withTx(args[0], () => cancelPrescriptionTx(...args)); }

/**
 * Add an item to the drug catalogue. The reference maintains items in `VS_Item`; without an entry there is nothing to
 * open stock for, to prescribe, or to price, so this is the missing step rather than a convenience.
 */
export const addDrug = (db, { code, name, form = null, strength = null, route = null,
  defaultDose = null, defaultFreq = null, isControlled = false, dispenseUnit = null, billable = true, actorId }) => withTx(db, () => {
  const clean = String(code ?? '').trim().toUpperCase();
  if (!clean) throw new HttpError(400, 'code_required', 'A drug needs a code.');
  if (!String(name ?? '').trim()) throw new HttpError(400, 'name_required', 'A drug needs a name.');
  if (db.prepare('select code from drug_catalogue where code = ?').get(clean)) {
    throw new HttpError(409, 'drug_exists', `${clean} is already in the catalogue.`);
  }
  const unit = dispenseUnit == null ? null : String(dispenseUnit).trim().toUpperCase();
  const allowed = ['TABLET', 'CAPSULE', 'ML', 'VIAL', 'AMPOULE', 'SACHET', 'TUBE', 'SUPPOSITORY', 'DROPS'];
  if (unit && !allowed.includes(unit)) {
    throw new HttpError(400, 'bad_unit', `Dispense unit must be one of ${allowed.join(', ')}.`);
  }
  db.prepare(`insert into drug_catalogue (code, name, form, strength, route, default_dose, default_freq,
              is_controlled, is_active, dispense_unit, billable) values (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`)
    .run(clean, String(name).trim(), form, strength, route, defaultDose, defaultFreq, isControlled ? 1 : 0, unit, billable ? 1 : 0);
  audit(db, { actorId, action: 'drug.create', entity: 'drug_catalogue', entityId: null,
    detail: { code: clean, controlled: Boolean(isControlled), billable: Boolean(billable) } });
  return db.prepare('select code, name, form, strength, route, is_controlled, dispense_unit, billable from drug_catalogue where code = ?').get(clean);
});

/** A non-billable drug is supplied but never charged — ward stock and samples. Stock still moves. */
export const setDrugBillable = (db, { code, billable, actorId = null }) => withTx(db, () => {
  const drug = db.prepare('select code, name from drug_catalogue where code = ?').get(String(code ?? '').trim().toUpperCase());
  if (!drug) throw new HttpError(404, 'drug_not_found', 'no such drug');
  db.prepare('update drug_catalogue set billable = ? where code = ?').run(billable ? 1 : 0, drug.code);
  audit(db, { actorId, action: 'drug.billable', entity: 'drug_catalogue', entityId: null,
    detail: { code: drug.code, billable: Boolean(billable) } });
  return db.prepare('select code, name, is_controlled, dispense_unit, billable from drug_catalogue where code = ?').get(drug.code);
});
