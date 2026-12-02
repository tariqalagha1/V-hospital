// Non-UTC coverage: the facility's own clock decides opening hours.
// The UTC suite (scheduling-test.mjs) pins VH_TZ=UTC so its fixtures keep their meaning; this suite
// does the opposite and pins the facility zone, proving the same 08:00–17:00 clinic opens and closes on
// Riyadh wall-clock time rather than UTC. Import order matters: the zone is read when the module loads.
process.env.VH_TZ = 'Asia/Riyadh';

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/index.mjs';
import { KeyVault, VHAgent } from '../ai/src/index.mjs';
import { startMock } from '../ai/test/mock-providers.mjs';
import { makeClient } from './helpers.mjs';
import { hospitalTimezone } from '../server/scheduling.mjs';

// always print a parseable summary, even if boot fails: an UNPARSED suite is invisible in the totals
const fatal = (e) => {
  console.log('FAIL  suite crashed: ' + (e?.stack ?? e));
  console.log('');
  console.log('Facility zone suite: 0/1 passed');
  process.exit(1);
};
process.on('uncaughtException', fatal);
process.on('unhandledRejection', fatal);

const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-zone-'));
const mock = await startMock();
const vault = new KeyVault({ path: path.join(tmp, 'v.vault'), passphrase: 'test-pass' });
await vault.init();
const app = await createServer({
  dbFile: path.join(tmp, 'vh.db'),
  ai: { agent: new VHAgent({ vault, defaultProvider: 'openai', baseUrls: { openai: `${mock.url}/openai` } }), vault,
    config: { provider: 'openai', model: null, baseUrls: { openai: `${mock.url}/openai` } }, model: null },
  allowInsecureConfig: true,
});

await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}`;
const clients = new Map();
async function as(role) {
  if (clients.has(role)) return clients.get(role);
  const c = app.credentials.find((x) => x.role === role);
  const cl = makeClient(base);
  const r = await cl.login(c.username, c.password);
  if (r.status !== 200) throw new Error(`${role} login ${r.status}`);
  clients.set(role, cl);
  return cl;
}
// a Riyadh-local wall clock converted to the UTC instant the API stores
const riyadh = (dayOffset, hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + dayOffset);
  const ymd = d.toISOString().slice(0, 10);
  return new Date(`${ymd}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+03:00`).toISOString();
};

console.log('Facility zone suite');

await check('the module resolves the facility zone, not UTC', async () => {
  eq(hospitalTimezone(), 'Asia/Riyadh', 'zone');
});

const reg = await as('registrar');
const patient = await reg.post('/api/patients', {
  givenName: 'Zone', familyName: 'Tester', sex: 'female', dateOfBirth: '1993-04-04' });
const patientId = patient.body.id ?? patient.body.patient?.id;

const resources = await reg.get('/api/resources');
const room = (resources.body ?? [])[0];

await check('a 12:00 hospital-local booking is inside the 08:00–17:00 clinic', async () => {
  const r = await reg.post('/api/appointments', {
    patientId, resourceId: room.id, startsAt: riyadh(1, '12:00'), durationMinutes: 30 });
  eq(r.status, 201, `status (${JSON.stringify(r.body)})`);
  // 12:00 in UTC+3 is 09:00Z — the stored instant must reflect the local clock
  eq(r.body.starts_at, riyadh(1, '12:00'), 'stored instant');
});

await check('a 22:00 hospital-local booking is refused as outside hours', async () => {
  const r = await reg.post('/api/appointments', {
    patientId, resourceId: room.id, startsAt: riyadh(1, '22:00'), durationMinutes: 30 });
  assert(r.status === 400 || r.status === 409, `status: got ${r.status}`);
  eq(r.body.error, 'outside_hours', 'error');
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(riyadh(1, '22:00')));
  const sheet = await reg.get(`/api/appointments?day=${day}`);
  const rows = Array.isArray(sheet.body) ? sheet.body : (sheet.body.appointments ?? []);
  assert(!rows.some((a) => a.patient_id === patientId && String(a.starts_at) === riyadh(1, '22:00')), 'a refused booking left a row behind');
});

await check('the day sheet lists the appointment on the hospital-local date', async () => {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(riyadh(1, '12:00')));
  const sheet = await reg.get(`/api/appointments?day=${day}`);
  eq(sheet.status, 200, 'status');
  const rows = Array.isArray(sheet.body) ? sheet.body : (sheet.body.appointments ?? []);
  assert(rows.some((a) => a.patient_id === patientId), 'appointment missing from the local day list');
  return `day ${day}, ${rows.length} row(s)`;
});

await new Promise((r) => app.server.close(r));
await mock.close?.();

console.log('');
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? ` ${r.detail}` : ''}`);
console.log(`\nFacility zone suite: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
