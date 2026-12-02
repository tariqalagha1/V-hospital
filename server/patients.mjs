/**
 * Patient registration.
 *
 * A registrar registers a person once; the MRN is allocated here, never supplied by the client, so the
 * register cannot be polluted with duplicate or hand-made identifiers. Everything happens in one
 * transaction with the audit row, so a half-registered person cannot survive a failure.
 */

import { withTx } from '../db/tx.mjs';

const SEXES = new Set(['female', 'male', 'other', 'unknown']);

class RegistrationError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.code = code;
    this.details = details;
  }
}

/** Next MRN in the hospital's own series, allocated inside the caller's transaction. */
function nextMrn(db) {
  const row = db.prepare(`
    select coalesce(max(cast(substr(mrn, 5) as integer)), 100000) as last
      from patient
     where mrn like 'MRN-%' and substr(mrn, 5) glob '[0-9]*'
  `).get();
  return 'MRN-' + String(Number(row.last) + 1);
}

const clean = (v) => (typeof v === 'string' ? v.trim() : v);

function requireText(value, field, max = 80) {
  const v = clean(value);
  if (!v) throw new RegistrationError('missing_field', { field });
  if (typeof v !== 'string') throw new RegistrationError('invalid_field', { field });
  if (v.length > max) throw new RegistrationError('field_too_long', { field, max });
  return v;
}

function optional(value, max = 200) {
  const v = clean(value);
  if (!v) return null;
  if (typeof v !== 'string') return null;
  return v.slice(0, max);
}

function checkDate(value, field) {
  if (!value) return null;
  const v = clean(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new RegistrationError('invalid_date', { field });
  const d = new Date(v + 'T00:00:00Z');
  if (Number.isNaN(d.getTime())) throw new RegistrationError('invalid_date', { field });
  if (d.getTime() > Date.now()) throw new RegistrationError('date_in_future', { field });
  return v;
}

/**
 * Register a patient. Returns the stored row plus the allocated MRN.
 * Throws RegistrationError with a machine-readable code the route turns into a 400.
 */
export function registerPatient(db, { givenName, familyName, dateOfBirth, sex, phone, email, addressLine, city, bloodGroup, nationalId, preferredLanguage, actorId, allowDuplicate = false, duplicateReason = null }) {
  const given = requireText(givenName, 'givenName');
  const family = requireText(familyName, 'familyName');
  const dob = checkDate(dateOfBirth, 'dateOfBirth');
  const sexValue = sex ? clean(sex) : 'unknown';
  if (!SEXES.has(sexValue)) throw new RegistrationError('invalid_sex', { allowed: [...SEXES] });
  // an override without a recorded reason is not a review, it is a rubber stamp
  if (allowDuplicate && !clean(duplicateReason)) throw new RegistrationError('reason_required', { field: 'duplicateReason' });

  return withTx(db, () => {
    // the same person registered twice is the commonest reception error: refuse on name + dob,
    // unless an authorised user records why this is a genuine exception (twins, shared names on a
    // shared date of birth). The override is audited with the person and the reason.
    if (dob && !allowDuplicate) {
      const twin = db.prepare(`
        select id, mrn from patient
         where deleted_at is null
           and lower(given_name) = lower(?) and lower(family_name) = lower(?)
           and date_of_birth = ?
      `).get(given, family, dob);
      if (twin) throw new RegistrationError('duplicate_patient', { patientId: twin.id, mrn: twin.mrn });
    }
    if (dob && allowDuplicate) {
      const twin = db.prepare(`
        select id, mrn from patient
         where deleted_at is null
           and lower(given_name) = lower(?) and lower(family_name) = lower(?)
           and date_of_birth = ?
      `).get(given, family, dob);
      if (twin) {
        db.prepare(`insert into audit_event (actor_id, action, entity, entity_id, detail)
                    values (?,?,?,?,?)`).run(actorId ?? null, 'patient.register.override', 'patient', twin.id,
          JSON.stringify({ reason: clean(duplicateReason), newMrn: null }));
      }
    }

    const mrn = nextMrn(db);
    const info = db.prepare(`
      insert into patient (mrn, given_name, family_name, date_of_birth, sex, phone, email,
                           address_line, city, blood_group, national_id, preferred_language)
      values (?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(mrn, given, family, dob, sexValue, optional(phone, 32), optional(email, 120),
      optional(addressLine), optional(city, 80), optional(bloodGroup, 8), optional(nationalId, 40),
      optional(preferredLanguage, 8) ?? 'en');

    const id = Number(info.lastInsertRowid);
    db.prepare(`insert into audit_event (actor_id, action, entity, entity_id, detail)
                values (?,?,?,?,?)`).run(actorId ?? null, 'patient.register', 'patient', id,
      JSON.stringify({ mrn }));
    return db.prepare('select * from patient where id = ?').get(id);
  });
}

export { RegistrationError };
