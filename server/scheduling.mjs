import { readFileSync } from 'node:fs';
/**
 * Scheduling: rooms and clinics, their opening hours, and appointments.
 *
 * The concurrency contract lives in the schema, not here: a booked appointment occupies a
 * (resource, start) slot and a (clinician, start) slot through partial unique indexes. Two callers
 * racing for the same slot both reach `insert`, exactly one commits, and the loser gets a 409
 * `slot_taken` — no read-then-check can be trusted across processes.
 *
 * Nothing is deleted. Cancelling sets a status and appends to `appointment_event`, which is
 * trigger-protected against update and delete.
 */

import { audit, now } from '../db/lib.mjs';
import { withTx } from '../db/tx.mjs';
import { HttpError } from './errors.mjs';

const SLOT_MINUTES = 30;
const DAY_MS = 86_400_000;

const iso = (d) => new Date(d).toISOString();

/**
 * Opening hours, holidays and "same day" checks are hospital-local, not UTC. The zone comes from
 * VH_TZ, and falls back to the facility's own zone (Asia/Riyadh, UTC+3) rather than UTC: reading a
 * 08:00–17:00 clinic as UTC closed the day three hours late for a UTC+3 hospital.
 */
const DEFAULT_HOSPITAL_TZ = 'Asia/Riyadh';

/**
 * The facility's own zone. Precedence: VH_TZ (deployment override), then data/facility.json written by
 * whoever commissioned the installation, then the default. A hospital is not in UTC unless it says so.
 */
let facilityCache = null;
const facilityFile = () => new URL('../data/facility.json', import.meta.url);
function readFacilityFile() {
  if (facilityCache !== null) return facilityCache;
  try {
    facilityCache = JSON.parse(readFileSync(facilityFile(), 'utf8'));
  } catch { facilityCache = {}; }
  return facilityCache;
}
export const hospitalTimezone = () => process.env.VH_TZ || readFacilityFile().timezone || DEFAULT_HOSPITAL_TZ;
export const facilityProfile = () => ({ timezone: hospitalTimezone(), name: readFacilityFile().name ?? 'Hospital Manager' });
const hospitalTz = () => hospitalTimezone();
const localParts = (isoString, tz = hospitalTz()) => Object.fromEntries(
  new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(isoString)).map((p) => [p.type, p.value]));

const dayOf = (isoString) => {
  const p = localParts(isoString);
  return `${p.year}-${p.month}-${p.day}`;
};
const weekdayOf = (day) => new Date(`${day}T00:00:00Z`).getUTCDay();

function minutesOfDay(isoString) {
  const p = localParts(isoString);
  return Number(p.hour) * 60 + Number(p.minute);
}

function addMinutes(isoString, minutes) {
  return iso(new Date(isoString).getTime() + minutes * 60_000);
}

export function listResources(db, { activeOnly = true } = {}) {
  return db.prepare(`select r.*, l.name as location_name,
                            (select count(*) from work_hour w where w.resource_id = r.id) as hour_rows
                     from resource r left join location l on l.id = r.location_id
                     ${activeOnly ? 'where r.active = 1' : ''}
                     order by r.kind, r.name`).all();
}

export const createResource = (db, { kind, name, locationId = null, actorId = null }) => withTx(db, () => {
  if (!['room', 'chair', 'bed', 'bay', 'equipment'].includes(kind)) {
    throw new HttpError(400, 'invalid_kind', 'kind must be room, chair, bed, bay or equipment');
  }
  if (!name || !String(name).trim()) throw new HttpError(400, 'name_required', 'a resource needs a name');
  const exists = db.prepare('select id from resource where name = ?').get(String(name).trim());
  if (exists) throw new HttpError(409, 'name_taken', 'a resource with that name already exists');
  const { lastInsertRowid } = db.prepare(
    'insert into resource(kind, name, location_id, created_at) values (?, ?, ?, ?)'
  ).run(kind, String(name).trim(), locationId, now());
  audit(db, { actorId, action: 'resource.create', entity: 'resource', entityId: Number(lastInsertRowid) });
  return db.prepare('select * from resource where id = ?').get(Number(lastInsertRowid));
});

export const setWorkHours = (db, { resourceId, hours, actorId = null }) => withTx(db, () => {
  const resource = db.prepare('select * from resource where id = ?').get(resourceId);
  if (!resource) throw new HttpError(404, 'resource_not_found', 'no such resource');
  if (!Array.isArray(hours) || hours.length === 0) {
    throw new HttpError(400, 'hours_required', 'at least one opening period is required');
  }
  for (const h of hours) {
    if (!Number.isInteger(h.weekday) || h.weekday < 0 || h.weekday > 6) {
      throw new HttpError(400, 'invalid_weekday', 'weekday must be 0..6');
    }
    if (!Number.isInteger(h.startMin) || !Number.isInteger(h.endMin) || h.endMin <= h.startMin) {
      throw new HttpError(400, 'invalid_period', 'endMin must be greater than startMin');
    }
  }
  db.prepare('delete from work_hour where resource_id = ?').run(resourceId);
  const ins = db.prepare('insert into work_hour(resource_id, weekday, start_min, end_min) values (?, ?, ?, ?)');
  for (const h of hours) ins.run(resourceId, h.weekday, h.startMin, h.endMin);
  audit(db, { actorId, action: 'resource.hours', entity: 'resource', entityId: resourceId, detail: { periods: hours.length } });
  return db.prepare('select * from work_hour where resource_id = ? order by weekday, start_min').all(resourceId);
});

/** Free slots for one resource on one day, derived from opening hours minus what is already booked. */
export function openSlots(db, { resourceId, day, slotMinutes = SLOT_MINUTES }) {
  const resource = db.prepare('select * from resource where id = ?').get(resourceId);
  if (!resource) throw new HttpError(404, 'resource_not_found', 'no such resource');
  const holiday = db.prepare('select * from holiday where day = ?').get(day);
  if (holiday) return { day, resourceId, closed: true, reason: holiday.name, slots: [] };

  const periods = db.prepare('select * from work_hour where resource_id = ? and weekday = ? order by start_min')
    .all(resourceId, weekdayOf(day));
  if (periods.length === 0) return { day, resourceId, closed: true, reason: 'not open this weekday', slots: [] };

  const booked = new Set(db.prepare(
    "select starts_at from appointment where resource_id = ? and status = 'booked' and starts_at like ?"
  ).all(resourceId, `${day}%`).map((r) => r.starts_at));

  const slots = [];
  for (const p of periods) {
    for (let m = p.start_min; m + slotMinutes <= p.end_min; m += slotMinutes) {
      const hh = String(Math.floor(m / 60)).padStart(2, '0');
      const mm = String(m % 60).padStart(2, '0');
      const startsAt = `${day}T${hh}:${mm}:00.000Z`;
      if (!booked.has(startsAt)) slots.push({ startsAt, endsAt: addMinutes(startsAt, slotMinutes) });
    }
  }
  return { day, resourceId, closed: false, slots };
}

function assertBookableEnd(db, { resourceId, startsAt, endsAt, day }) {
  const open = db.prepare(
    `select 1 as x from work_hour where resource_id = ? and weekday = ? and start_min <= ? and end_min >= ?`
  ).get(resourceId, weekdayOf(day), minutesOfDay(startsAt), minutesOfDay(endsAt));
  if (!open) throw new HttpError(409, 'outside_hours', 'the appointment must fit inside opening hours');
}

function assertBookable(db, { resourceId, startsAt, clinicianId, day }) {
  const holiday = db.prepare('select 1 as x from holiday where day = ?').get(day);
  if (holiday) throw new HttpError(409, 'holiday', 'the clinic is closed on that day');
  const minutes = minutesOfDay(startsAt);
  const open = db.prepare(
    `select 1 as x from work_hour where resource_id = ? and weekday = ? and start_min <= ? and end_min >= ?`
  ).get(resourceId, weekdayOf(day), minutes, minutes + SLOT_MINUTES);
  if (!open) throw new HttpError(409, 'outside_hours', 'the resource is not open at that time');
  if (clinicianId != null) {
    const clinician = db.prepare('select id, role from app_user where id = ?').get(clinicianId);
    if (!clinician) throw new HttpError(404, 'clinician_not_found', 'no such clinician');
  }
}

const isSlotConflict = (err) =>
  /UNIQUE constraint failed: appointment\.(resource_id|clinician_id)/.test(err?.message ?? '')
  || /slot_conflict_(resource|clinician)/.test(err?.message ?? '');

function assertDuration(minutes) {
  const m = Number(minutes ?? SLOT_MINUTES);
  if (!Number.isInteger(m) || m < 5 || m > 480 || m % 5 !== 0) {
    throw new HttpError(400, 'invalid_duration', 'duration must be 5..480 minutes in 5-minute steps');
  }
  return m;
}

export const bookAppointment = (db, { patientId, clinicianId = null, resourceId, startsAt,
                                      durationMinutes = SLOT_MINUTES, reason = null, actorId = null }) =>
  withTx(db, () => {
    const patient = db.prepare('select id from patient where id = ?').get(patientId);
    if (!patient) throw new HttpError(404, 'patient_not_found', 'no such patient');
    if (!Number.isInteger(Number(resourceId)) || Number(resourceId) <= 0) {
      throw new HttpError(400, 'resource_required', 'an appointment must name the room it occupies');
    }
    if (!Number.isInteger(minutesOfDay(startsAt)) || new Date(startsAt).toISOString() !== startsAt) {
      throw new HttpError(400, 'invalid_time', 'startsAt must be an ISO-8601 UTC timestamp');
    }
    if (minutesOfDay(startsAt) % SLOT_MINUTES !== 0) {
      throw new HttpError(400, 'off_grid', `appointments start on the ${SLOT_MINUTES}-minute grid`);
    }
    const duration = assertDuration(durationMinutes);
    const day = dayOf(startsAt);
    assertBookable(db, { resourceId, startsAt, clinicianId, day });
    const endsAt = addMinutes(startsAt, duration);
    if (dayOf(endsAt) !== day) {
      throw new HttpError(409, 'crosses_midnight', 'an appointment must end on the day it starts');
    }
    assertBookableEnd(db, { resourceId, startsAt, endsAt, day });
    let id;
    try {
      const res = db.prepare(`insert into appointment(patient_id, clinician_id, resource_id, starts_at, ends_at,
                                                    duration_min, reason, created_at, created_by, updated_at)
                              values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(patientId, clinicianId, resourceId, startsAt, endsAt, duration, reason, now(), actorId, now());
      id = Number(res.lastInsertRowid);
    } catch (err) {
      if (isSlotConflict(err)) throw new HttpError(409, 'slot_taken', 'that slot is already booked');
      throw err;
    }
    db.prepare(`insert into appointment_event(appointment_id, kind, to_starts_at, note, at, actor_id)
                values (?, 'booked', ?, ?, ?, ?)`).run(id, startsAt, reason, now(), actorId);
    audit(db, { actorId, action: 'appointment.book', entity: 'appointment', entityId: id });
    return db.prepare('select * from appointment where id = ?').get(id);
  });

export const rescheduleAppointment = (db, { appointmentId, startsAt, durationMinutes = null, actorId = null }) => withTx(db, () => {
  const appt = db.prepare('select * from appointment where id = ?').get(appointmentId);
  if (!appt) throw new HttpError(404, 'appointment_not_found', 'no such appointment');
  if (appt.status !== 'booked') throw new HttpError(409, 'not_booked', `appointment is ${appt.status}`);
  if (minutesOfDay(startsAt) % SLOT_MINUTES !== 0) {
    throw new HttpError(400, 'off_grid', `appointments start on the ${SLOT_MINUTES}-minute grid`);
  }
  const duration = durationMinutes == null ? (appt.duration_min ?? SLOT_MINUTES) : assertDuration(durationMinutes);
  assertBookable(db, { resourceId: appt.resource_id, startsAt, clinicianId: appt.clinician_id, day: dayOf(startsAt) });

  // A conditional move: if another writer already changed this row, nothing is updated.
  let changed;
  try {
    changed = db.prepare(`update appointment
                             set starts_at = ?, ends_at = ?, duration_min = ?, version = version + 1, updated_at = ?
                           where id = ? and version = ? and status = 'booked'`)
      .run(startsAt, addMinutes(startsAt, duration), duration, now(), appointmentId, appt.version).changes;
  } catch (err) {
    if (isSlotConflict(err)) throw new HttpError(409, 'slot_taken', 'that slot is already booked');
    throw err;
  }
  if (changed !== 1) throw new HttpError(409, 'stale_version', 'the appointment changed underneath you');
  db.prepare(`insert into appointment_event(appointment_id, kind, from_starts_at, to_starts_at, at, actor_id)
              values (?, 'rescheduled', ?, ?, ?, ?)`).run(appointmentId, appt.starts_at, startsAt, now(), actorId);
  audit(db, { actorId, action: 'appointment.reschedule', entity: 'appointment', entityId: appointmentId });
  return db.prepare('select * from appointment where id = ?').get(appointmentId);
});

export const closeAppointment = (db, { appointmentId, status, note = null, actorId = null }) => withTx(db, () => {
  if (!['cancelled', 'completed', 'no_show'].includes(status)) {
    throw new HttpError(400, 'invalid_status', 'status must be cancelled, completed or no_show');
  }
  const appt = db.prepare('select * from appointment where id = ?').get(appointmentId);
  if (!appt) throw new HttpError(404, 'appointment_not_found', 'no such appointment');
  if (appt.status !== 'booked') throw new HttpError(409, 'not_booked', `appointment is already ${appt.status}`);
  const changed = db.prepare(`update appointment set status = ?, version = version + 1, updated_at = ?
                              where id = ? and version = ? and status = 'booked'`)
    .run(status, now(), appointmentId, appt.version).changes;
  if (changed !== 1) throw new HttpError(409, 'stale_version', 'the appointment changed underneath you');
  db.prepare(`insert into appointment_event(appointment_id, kind, note, at, actor_id)
              values (?, ?, ?, ?, ?)`).run(appointmentId, status, note, now(), actorId);
  audit(db, { actorId, action: `appointment.${status}`, entity: 'appointment', entityId: appointmentId });
  return db.prepare('select * from appointment where id = ?').get(appointmentId);
});

export function listAppointments(db, { day = null, patientId = null, resourceId = null, limit = 200 } = {}) {
  const where = [];
  const params = [];
  if (day) { where.push('starts_at like ?'); params.push(`${day}%`); }
  if (patientId) { where.push('patient_id = ?'); params.push(patientId); }
  if (resourceId) { where.push('resource_id = ?'); params.push(resourceId); }
  return db.prepare(`select a.*, p.mrn, p.given_name || ' ' || p.family_name as full_name, r.name as resource_name,
                            u.display_name as clinician_name
                     from appointment a
                     join patient p on p.id = a.patient_id
                     join resource r on r.id = a.resource_id
                     left join app_user u on u.id = a.clinician_id
                     ${where.length ? 'where ' + where.join(' and ') : ''}
                     order by a.starts_at limit ?`).all(...params, Math.min(Number(limit) || 200, 500));
}

export function appointmentHistory(db, { appointmentId }) {
  return db.prepare(`select e.*, u.display_name as actor
                     from appointment_event e left join app_user u on u.id = e.actor_id
                     where e.appointment_id = ? order by e.id`).all(appointmentId);
}

export const setHoliday = (db, { day, name, actorId = null }) => withTx(db, () => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day))) throw new HttpError(400, 'invalid_day', 'day must be YYYY-MM-DD');
  db.prepare('insert into holiday(day, name) values (?, ?) on conflict(day) do update set name = excluded.name')
    .run(day, String(name || 'Closed'));
  audit(db, { actorId, action: 'holiday.set', entity: 'holiday', detail: { day } });
  return db.prepare('select * from holiday where day = ?').get(day);
});

export { SLOT_MINUTES, DAY_MS };
