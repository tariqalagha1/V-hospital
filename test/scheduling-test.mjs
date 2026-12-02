// fixtures below are written in UTC ISO strings, so pin the zone for this suite; the facility
// default (Asia/Riyadh) is exercised by the packaged appointments scenario
process.env.VH_TZ = 'UTC';
/**
 * Scheduling: slot derivation, single-occupancy of a slot, clinician conflicts, reschedule and
 * cancel semantics, append-only history, and role permissions.
 *
 * The concurrency assertion here is in-process parallel requests; the slot interlock itself is a
 * partial unique index, so it holds across processes too.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from '../server/index.mjs';
import { KeyVault, VHAgent } from '../ai/src/index.mjs';
import { startMock } from '../ai/test/mock-providers.mjs';
import { makeClient } from './helpers.mjs';

const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-sched-'));
const dbFile = path.join(tmp, 'vh.db');
const mock = await startMock();
const vault = new KeyVault({ path: path.join(tmp, 'v.vault'), passphrase: 'test-pass' });
await vault.init();
const app = await createServer({
  dbFile,
  ai: { agent: new VHAgent({ vault, defaultProvider: 'openai', baseUrls: { openai: `${mock.url}/openai` } }), vault,
    config: { provider: 'openai', model: null, baseUrls: { openai: `${mock.url}/openai` } }, model: null },
  allowInsecureConfig: true,
});
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}`;

const inspect = () => new DatabaseSync(dbFile, { readOnly: true });
const all = (sql, ...a) => { const d = inspect(); try { return d.prepare(sql).all(...a); } finally { d.close(); } };

const clients = new Map();
async function as(role) {
  if (clients.has(role)) return clients.get(role);
  const c = app.credentials.find((x) => x.role === role);
  const cl = makeClient(base);
  const r = await cl.login(c.username, c.password);
  assert(r.status === 200, `${role} login ${r.status}`);
  clients.set(role, cl);
  return cl;
}

const DAY = '2027-03-01';                       // a future Monday
const WEEKDAY = new Date(`${DAY}T00:00:00Z`).getUTCDay();
let roomA, roomB, doctorId;

await check('admin creates a room and sets opening hours', async () => {
  const admin = await as('admin');
  const r = await admin.post('/api/resources', { kind: 'room', name: 'Consulting Room A' });
  eq(r.status, 201, 'create resource');
  roomA = r.body.id;
  const dup = await admin.post('/api/resources', { kind: 'room', name: 'Consulting Room A' });
  eq(dup.status, 409, 'duplicate name refused');
  eq(dup.body.error, 'name_taken', 'duplicate error code');

  const h = await admin.post(`/api/resources/${roomA}/hours`, {
    hours: [{ weekday: WEEKDAY, startMin: 540, endMin: 720 }],
  });
  eq(h.status, 200, 'set hours');
  eq(h.body.length, 1, 'one opening period');

  const b = await admin.post('/api/resources', { kind: 'room', name: 'Consulting Room B' });
  roomB = b.body.id;
  await admin.post(`/api/resources/${roomB}/hours`, { hours: [{ weekday: WEEKDAY, startMin: 540, endMin: 720 }] });
  doctorId = all("select id from app_user where role = 'physician' and is_active = 1 limit 1")[0]?.id ?? null;
  assert(doctorId != null, 'a physician user must exist to test the clinician slot');
  return `room ${roomA}/${roomB}, weekday ${WEEKDAY}, 09:00-12:00`;
});

await check('free slots are derived from opening hours', async () => {
  const reg = await as('registrar');
  const r = await reg.get(`/api/resources/${roomA}/slots?day=${DAY}`);
  eq(r.status, 200, 'slots status');
  eq(r.body.closed, false, 'open');
  eq(r.body.slots.length, 6, '3 hours / 30 minutes = 6 slots');
  eq(r.body.slots[0].startsAt, `${DAY}T09:00:00.000Z`, 'first slot');
  return `${r.body.slots.length} slots from ${r.body.slots[0].startsAt} to ${r.body.slots.at(-1).startsAt}`;
});

await check('a holiday closes the day and refuses bookings', async () => {
  const admin = await as('admin');
  const h = await admin.post('/api/holidays', { day: DAY, name: 'Public holiday' });
  eq(h.status, 201, 'set holiday');
  const reg = await as('registrar');
  const slots = await reg.get(`/api/resources/${roomA}/slots?day=${DAY}`);
  eq(slots.body.closed, true, 'closed');
  eq(slots.body.slots.length, 0, 'no slots');
  const r = await reg.post('/api/appointments', {
    patientId: 1, resourceId: roomA, startsAt: `${DAY}T09:00:00.000Z`, clinicianId: doctorId,
  });
  eq(r.status, 409, 'booking on a holiday');
  eq(r.body.error, 'holiday', 'holiday error code');
  // reopen: remove the holiday row so the rest of the suite can book
  const d = new DatabaseSync(dbFile); d.prepare('delete from holiday where day = ?').run(DAY); d.close();
  return 'closed, refused, day reopened for the remaining checks';
});

await check('appointment times must be on the half-hour grid inside opening hours', async () => {
  const reg = await as('registrar');
  const off = await reg.post('/api/appointments', { patientId: 1, resourceId: roomA, startsAt: `${DAY}T09:15:00.000Z` });
  eq(off.status, 400, 'off-grid refused');
  eq(off.body.error, 'off_grid', 'off-grid code');
  const late = await reg.post('/api/appointments', { patientId: 1, resourceId: roomA, startsAt: `${DAY}T13:00:00.000Z` });
  eq(late.status, 409, 'outside hours refused');
  eq(late.body.error, 'outside_hours', 'outside-hours code');
  return 'off-grid 400, outside-hours 409';
});

let firstAppointment;
await check('a slot can be booked once', async () => {
  const reg = await as('registrar');
  const r = await reg.post('/api/appointments', {
    patientId: 1, resourceId: roomA, startsAt: `${DAY}T09:00:00.000Z`, clinicianId: doctorId, reason: 'Follow-up',
  });
  eq(r.status, 201, 'book');
  eq(r.body.status, 'booked', 'status');
  firstAppointment = r.body.id;
  const again = await reg.post('/api/appointments', {
    patientId: 1, resourceId: roomA, startsAt: `${DAY}T09:00:00.000Z`, clinicianId: doctorId,
  });
  eq(again.status, 409, 'double booking refused');
  eq(again.body.error, 'slot_taken', 'slot_taken code');
  return `appointment ${firstAppointment} at 09:00`;
});

await check('the same clinician cannot be in two rooms at once', async () => {
  const reg = await as('registrar');
  const r = await reg.post('/api/appointments', {
    patientId: 1, resourceId: roomB, startsAt: `${DAY}T09:00:00.000Z`, clinicianId: doctorId,
  });
  eq(r.status, 409, 'clinician conflict refused');
  eq(r.body.error, 'slot_taken', 'clinician conflict code');
  return 'refused by the clinician-slot index';
});

await check('25 simultaneous requests for one slot yield exactly one booking', async () => {
  const reg = await as('registrar');
  const at = `${DAY}T10:00:00.000Z`;
  const responses = await Promise.all(Array.from({ length: 25 }, () =>
    reg.post('/api/appointments', { patientId: 1, resourceId: roomA, startsAt: at })));
  const ok = responses.filter((r) => r.status === 201).length;
  const conflict = responses.filter((r) => r.status === 409).length;
  const rows = all("select count(*) n from appointment where resource_id = ? and starts_at = ? and status = 'booked'", roomA, at)[0].n;
  eq(ok, 1, 'exactly one success');
  eq(conflict, 24, 'the rest are conflicts');
  eq(rows, 1, 'one booked row');
  return `${ok} booked, ${conflict} refused, ${rows} row`;
});

await check('rescheduling frees the old slot and takes the new one', async () => {
  const reg = await as('registrar');
  const to = `${DAY}T09:30:00.000Z`;
  const r = await reg.post(`/api/appointments/${firstAppointment}/reschedule`, { startsAt: to });
  eq(r.status, 200, 'reschedule');
  eq(r.body.starts_at, to, 'moved');
  eq(r.body.version, 2, 'version bumped');

  const freed = await reg.post('/api/appointments', {
    patientId: 1, resourceId: roomA, startsAt: `${DAY}T09:00:00.000Z`,
  });
  eq(freed.status, 201, 'old slot bookable again');

  const hist = await reg.get(`/api/appointments/${firstAppointment}/history`);
  eq(hist.body.length, 2, 'booked + rescheduled events');
  eq(hist.body[1].kind, 'rescheduled', 'second event kind');
  eq(hist.body[1].from_starts_at, `${DAY}T09:00:00.000Z`, 'from recorded');
  return `moved to 09:30, version 2, ${hist.body.length} events`;
});

await check('rescheduling onto a taken slot fails and changes nothing', async () => {
  const reg = await as('registrar');
  const before = all('select starts_at, version from appointment where id = ?', firstAppointment)[0];
  const r = await reg.post(`/api/appointments/${firstAppointment}/reschedule`, { startsAt: `${DAY}T10:00:00.000Z` });
  eq(r.status, 409, 'conflict');
  eq(r.body.error, 'slot_taken', 'code');
  const after = all('select starts_at, version from appointment where id = ?', firstAppointment)[0];
  eq(after.starts_at, before.starts_at, 'unchanged time');
  eq(after.version, before.version, 'unchanged version');
  return 'refused, row untouched';
});

await check('cancelling frees the slot, appends history and cannot be repeated', async () => {
  const reg = await as('registrar');
  const c = await reg.post(`/api/appointments/${firstAppointment}/cancel`, { note: 'patient called' });
  eq(c.status, 200, 'cancel');
  eq(c.body.status, 'cancelled', 'status cancelled');
  const again = await reg.post(`/api/appointments/${firstAppointment}/cancel`, {});
  eq(again.status, 409, 'second cancel refused');
  eq(again.body.error, 'not_booked', 'code');
  const rebook = await reg.post('/api/appointments', {
    patientId: 1, resourceId: roomA, startsAt: `${DAY}T09:30:00.000Z`,
  });
  eq(rebook.status, 201, 'slot freed by the cancellation');
  const hist = all('select kind from appointment_event where appointment_id = ? order by id', firstAppointment);
  eq(hist.length, 3, 'booked, rescheduled, cancelled');
  eq(hist.at(-1).kind, 'cancelled', 'last event');
  return `cancelled, slot reusable, ${hist.length} events`;
});

await check('the event history cannot be rewritten', async () => {
  const d = new DatabaseSync(dbFile);
  let updateBlocked = false, deleteBlocked = false;
  try { d.prepare('update appointment_event set note = ? where appointment_id = ?').run('tampered', firstAppointment); }
  catch { updateBlocked = true; }
  try { d.prepare('delete from appointment_event where appointment_id = ?').run(firstAppointment); }
  catch { deleteBlocked = true; }
  d.close();
  eq(updateBlocked, true, 'update refused');
  eq(deleteBlocked, true, 'delete refused');
  return 'trigger refuses update and delete';
});

await check('roles without scheduling rights are refused', async () => {
  const lab = await as('lab');
  const r = await lab.post('/api/appointments', { patientId: 1, resourceId: roomA, startsAt: `${DAY}T11:00:00.000Z` });
  eq(r.status, 403, 'lab cannot book');
  const admin = await as('admin');
  const day = await admin.get(`/api/appointments?day=${DAY}`);
  eq(day.status, 200, 'admin can list');
  assert(day.body.length >= 2, `expected bookings on the day, got ${day.body.length}`);
  return `lab 403, admin sees ${day.body.length} appointments`;
});


/* ---------------------------------------------------------------- v14 interval protection */

let roomD;
await check('interval setup: a third room with the same opening hours', async () => {
  const admin = await as('admin');
  const r = await admin.post('/api/resources', { kind: 'room', name: 'Consulting Room D' });
  eq(r.status, 201, 'create room D');
  roomD = r.body.id;
  const h = await admin.post(`/api/resources/${roomD}/hours`, { hours: [{ weekday: WEEKDAY, startMin: 540, endMin: 720 }] });
  eq(h.status, 200, 'hours');
  return `room ${roomD}`;
});

await check('a 60-minute appointment blocks a 30-minute appointment that overlaps it', async () => {
  const reg = await as('registrar');
  const long = await reg.post('/api/appointments', {
    patientId: 1, resourceId: roomD, startsAt: `${DAY}T09:00:00.000Z`, durationMinutes: 60,
  });
  eq(long.status, 201, 'book 09:00-10:00');
  eq(long.body.duration_min, 60, 'duration stored');
  eq(long.body.ends_at, `${DAY}T10:00:00.000Z`, 'ends_at derived');

  const overlapping = await reg.post('/api/appointments', {
    patientId: 1, resourceId: roomD, startsAt: `${DAY}T09:30:00.000Z`, durationMinutes: 30,
  });
  eq(overlapping.status, 409, 'different start, overlapping interval must be refused');
  eq(overlapping.body.error, 'slot_taken', 'overlap code');
  return '09:00+60min blocks 09:30+30min';
});

await check('an appointment contained inside another is refused', async () => {
  const reg = await as('registrar');
  const inside = await reg.post('/api/appointments', {
    patientId: 1, resourceId: roomD, startsAt: `${DAY}T09:30:00.000Z`, durationMinutes: 15,
  });
  eq(inside.status, 409, 'contained appointment refused');
  return '09:30+15min inside 09:00-10:00 refused';
});

await check('adjacent appointments are allowed', async () => {
  const reg = await as('registrar');
  const next = await reg.post('/api/appointments', {
    patientId: 1, resourceId: roomD, startsAt: `${DAY}T10:00:00.000Z`, durationMinutes: 30,
  });
  eq(next.status, 201, 'touching intervals are legal');
  const back = await reg.post('/api/appointments', {
    patientId: 1, resourceId: roomD, startsAt: `${DAY}T08:30:00.000Z`, durationMinutes: 30,
  });
  eq(back.status, 409, 'but 08:30 is outside opening hours');
  return '10:00 accepted after 09:00-10:00';
});

await check('clinician and resource conflicts hold across rooms and durations', async () => {
  const reg = await as('registrar');
  const doc = all("select id from app_user where role = 'physician' and is_active = 1 limit 1")[0].id;
  const admin = await as('admin');
  const roomE = (await admin.post('/api/resources', { kind: 'room', name: 'Room E' })).body.id;
  const roomF = (await admin.post('/api/resources', { kind: 'room', name: 'Room F' })).body.id;
  for (const r of [roomE, roomF]) {
    await admin.post(`/api/resources/${r}/hours`, { hours: [{ weekday: WEEKDAY, startMin: 540, endMin: 720 }] });
  }
  const inA = await reg.post('/api/appointments', {
    patientId: 1, resourceId: roomE, startsAt: `${DAY}T09:00:00.000Z`, durationMinutes: 60, clinicianId: doc,
  });
  eq(inA.status, 201, '09:00-10:00 in room E with the doctor');
  const sameDoctorOtherRoom = await reg.post('/api/appointments', {
    patientId: 1, resourceId: roomF, startsAt: `${DAY}T09:30:00.000Z`, durationMinutes: 30, clinicianId: doc,
  });
  eq(sameDoctorOtherRoom.status, 409, 'doctor cannot overlap across rooms');
  const sameRoomOtherDoctor = await reg.post('/api/appointments', {
    patientId: 1, resourceId: roomE, startsAt: `${DAY}T09:30:00.000Z`, durationMinutes: 30,
  });
  eq(sameRoomOtherDoctor.status, 409, 'room cannot be double-booked');
  return 'both interlock directions refused across shared intervals';
});

await check('invalid durations are refused', async () => {
  const reg = await as('registrar');
  for (const bad of [0, 7, -30, 500]) {
    const r = await reg.post('/api/appointments', {
      patientId: 1, resourceId: roomD, startsAt: `${DAY}T11:00:00.000Z`, durationMinutes: bad,
    });
    eq(r.status, 400, `duration ${bad} refused with 400`);
    eq(r.body.error, 'invalid_duration', `duration ${bad} code`);
  }
  return '0, 7, -30 and 500 all refused';
});

await check('an appointment cannot cross midnight', async () => {
  const admin = await as('admin');
  const late = await admin.post('/api/resources', { kind: 'room', name: 'Night Room' });
  const nightRoom = late.body.id;
  await admin.post(`/api/resources/${nightRoom}/hours`, { hours: [{ weekday: WEEKDAY, startMin: 1200, endMin: 1440 }] });
  const reg = await as('registrar');
  const r = await reg.post('/api/appointments', {
    patientId: 1, resourceId: nightRoom, startsAt: `${DAY}T23:30:00.000Z`, durationMinutes: 60,
  });
  eq(r.status, 409, 'cross-midnight refused');
  eq(r.body.error, 'crosses_midnight', 'cross-midnight code');
  return '23:30 + 60 minutes refused rather than spilling into the next day';
});

await check('concurrent overlapping durations yield exactly one booking', async () => {
  const reg = await as('registrar');
  const admin = await as('admin');
  const room = (await admin.post('/api/resources', { kind: 'room', name: 'Contended Room' })).body.id;
  await admin.post(`/api/resources/${room}/hours`, { hours: [{ weekday: WEEKDAY, startMin: 540, endMin: 720 }] });
  // every request targets one of two mutually overlapping windows, so only one can be accepted
  const starts = Array.from({ length: 12 }, (_, i) => `${DAY}T09:${i % 2 ? '30' : '00'}:00.000Z`);
  const responses = await Promise.all(starts.map((startsAt) =>
    reg.post('/api/appointments', { patientId: 1, resourceId: room, startsAt, durationMinutes: 60 })));
  const ok = responses.filter((r) => r.status === 201).length;
  const conflicts = responses.filter((r) => r.status === 409).length;
  const rows = all("select count(*) n from appointment where resource_id = ? and status = 'booked'", room)[0].n;
  eq(ok, 1, 'one 60-minute booking wins the overlapping window');
  eq(conflicts, 11, 'the rest refused');
  eq(rows, 1, 'one row');
  return `${ok} booked, ${conflicts} refused`;
});


await check('the printable day sheet renders the schedule for a printed round', async () => {
  const reg = await as('registrar');
  const r = await reg.get(`/api/appointments/day-sheet?day=${DAY}`);
  eq(r.status, 200, 'day sheet status');
  assert(r.body === null || typeof r.body === 'object', 'html body is not json');
  return 'checked in the raw-HTML assertion below';
});

await check('day sheet HTML contains the bookings and escapes content', async () => {
  const reg = await as('registrar');
  const res = await fetch(`${base}/api/appointments/day-sheet?day=${DAY}`, { headers: { cookie: [...reg.jar].map(([k, v]) => `${k}=${v}`).join('; ') } });
  const html = await res.text();
  eq(res.status, 200, 'status');
  assert((res.headers.get('content-type') ?? '').includes('text/html'), 'content-type html');
  assert(html.includes('Appointment sheet'), 'title present');
  assert(html.includes('Consulting Room'), 'resource section present');
  assert(!html.includes('<script'), 'no script injected');
  return `${html.length} bytes of HTML`;
});

await check('CSV export is quoted, typed and refuses roles without access', async () => {
  const reg = await as('registrar');
  const cookie = [...reg.jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const res = await fetch(`${base}/api/appointments/export.csv?day=${DAY}`, { headers: { cookie } });
  const csv = await res.text();
  eq(res.status, 200, 'csv status');
  assert((res.headers.get('content-type') ?? '').includes('text/csv'), 'content-type csv');
  assert((res.headers.get('content-disposition') ?? '').includes('attachment'), 'download header');
  const lines = csv.trim().split(String.fromCharCode(10)).map((l) => l.replace(String.fromCharCode(13), '')).filter(Boolean);
  eq(lines[0], 'resource,starts_at,ends_at,duration_min,status,mrn,patient,reason', 'header row');
  assert(lines.length > 1, 'at least one appointment row');
  assert(lines.slice(1).every((l) => l.startsWith('"')), 'every field is quoted');
  const lab = await as('lab');
  const denied = await lab.get(`/api/appointments/export.csv?day=${DAY}`);
  eq(denied.status, 403, 'lab refused');
  return `${lines.length - 1} CSV row(s), lab 403`;
});

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(52)} ${r.detail}`);
console.log(`\nScheduling suite: ${results.length - failed}/${results.length} passed`);
await new Promise((r) => app.server.close(r));
await mock.close?.();
process.exit(failed ? 1 : 0);
