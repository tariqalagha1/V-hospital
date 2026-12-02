/** Wards and admissions: bed exclusivity, patient exclusivity, transfer, discharge frees the bed. */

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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-ward-'));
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
const db = new DatabaseSync(dbFile);

const patients = db.prepare('select id from patient order by id limit 4').all().map((r) => r.id);
while (patients.length < 4) {
  const n = patients.length + 1;
  const id = Number(db.prepare(`insert into patient(mrn, given_name, family_name, date_of_birth, sex, created_at, updated_at)
    values (?, ?, ?, '1990-01-01', 'male', '2026-11-29T08:00:00.000Z', '2026-11-29T08:00:00.000Z')`)
    .run(`SYN-W${n}`, `Ward${n}`, 'Test').lastInsertRowid);
  patients.push(id);
}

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

let wardId; const bedIds = [];
await check('a ward is created with a bed board', async () => {
  const doc = await as('physician');
  const w = await doc.post('/api/wards', { name: 'Medical Ward A', specialty: 'Internal medicine', floor: '2' });
  eq(w.status, 201, 'create ward');
  wardId = w.body.id;
  eq((await doc.post('/api/wards', { name: 'Medical Ward A' })).status, 409, 'duplicate ward refused');
  for (const label of ['A-1', 'A-2', 'A-3']) {
    const b = await doc.post(`/api/wards/${wardId}/beds`, { label });
    eq(b.status, 201, `bed ${label}`);
    bedIds.push(b.body.id);
  }
  eq((await doc.post(`/api/wards/${wardId}/beds`, { label: 'A-1' })).status, 409, 'duplicate bed refused');
  const b = await doc.get('/api/wards');
  eq(b.status, 200, 'board');
  eq(b.body[0].beds.length, 3, 'three beds');
  eq(b.body[0].free, 3, 'three free');
  return `ward ${wardId}, beds ${bedIds.join(',')}`;
});

let admId;
await check('a patient is admitted to a bed', async () => {
  const nurse = await as('nurse');
  const r = await nurse.post('/api/admissions', { patientId: patients[0], bedId: bedIds[0], reason: 'Pneumonia' });
  eq(r.status, 201, 'admit');
  admId = r.body.id;
  eq(r.body.status, 'admitted', 'status');
  eq(r.body.bed_label, 'A-1', 'bed label joined');
  const b = await nurse.get('/api/wards');
  eq(b.body[0].free, 2, 'two beds free');
  return `admission ${admId} in A-1`;
});

await check('a bed holds one patient and a patient holds one bed', async () => {
  const nurse = await as('nurse');
  const occupied = await nurse.post('/api/admissions', { patientId: patients[1], bedId: bedIds[0] });
  eq(occupied.status, 409, 'occupied bed refused');
  eq(occupied.body.error, 'bed_occupied', 'bed code');
  const twice = await nurse.post('/api/admissions', { patientId: patients[0], bedId: bedIds[1] });
  eq(twice.status, 409, 'second admission refused');
  eq(twice.body.error, 'already_admitted', 'patient code');
  return 'both interlocks enforced by partial unique indexes';
});

await check('simultaneous admits to one bed yield exactly one patient', async () => {
  const nurse = await as('nurse');
  const responses = await Promise.all(patients.slice(0, 4).map((pid) =>
    nurse.post('/api/admissions', { patientId: pid, bedId: bedIds[2] })));
  const ok = responses.filter((r) => r.status === 201).length;
  const conflicts = responses.filter((r) => r.status === 409).length;
  const rows = db.prepare("select count(*) n from admission where bed_id = ? and status = 'admitted'").get(bedIds[2]).n;
  eq(rows, 1, 'one open admission per bed');
  eq(ok + conflicts, 4, 'every request answered');
  return `${ok} admitted, ${conflicts} refused, ${rows} row`;
});

await check('a transfer moves the patient and frees the old bed', async () => {
  const nurse = await as('nurse');
  const r = await nurse.post(`/api/admissions/${admId}/transfer`, { bedId: bedIds[1], note: 'needs monitoring' });
  eq(r.status, 200, 'transfer');
  eq(r.body.bed_label, 'A-2', 'new bed');
  eq(r.body.version, 2, 'version bumped');
  const fresh = Number(db.prepare(`insert into patient(mrn, given_name, family_name, date_of_birth, sex, created_at, updated_at)
    values ('SYN-W9', 'Fresh', 'Admit', '1980-02-02', 'female', '2026-11-29T08:00:00.000Z', '2026-11-29T08:00:00.000Z')`).run().lastInsertRowid);
  const again = await nurse.post('/api/admissions', { patientId: fresh, bedId: bedIds[0] });
  eq(again.status, 201, 'old bed is free again');
  return `moved to A-2, A-1 reusable`;
});

await check('discharge closes the admission, frees the bed and keeps the history', async () => {
  const nurse = await as('nurse');
  const r = await nurse.post(`/api/admissions/${admId}/discharge`, { note: 'improved' });
  eq(r.status, 200, 'discharge');
  eq(r.body.status, 'discharged', 'status');
  assert(r.body.discharged_at, 'discharge timestamp');
  const twice = await nurse.post(`/api/admissions/${admId}/discharge`, {});
  eq(twice.status, 409, 'double discharge refused');
  const kinds = r.body.events.map((e) => e.kind);
  assert(kinds.join(',') === 'admitted,transferred,discharged', `events: ${kinds}`);
  const back = await nurse.post('/api/admissions', { patientId: patients[0], bedId: bedIds[1] });
  eq(back.status, 201, 'patient can be re-admitted later');
  return `${kinds.length} events, bed reusable`;
});

await check('roles without ward rights are refused', async () => {
  const lab = await as('lab');
  eq((await lab.get('/api/wards')).status, 403, 'lab cannot see the board');
  eq((await lab.post('/api/admissions', { patientId: patients[2], bedId: bedIds[0] })).status, 403, 'lab cannot admit');
  const billing = await as('billing');
  eq((await billing.get('/api/wards')).status, 403, 'billing cannot see the board');
  return 'lab 403, billing 403';
});

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(56)} ${r.detail}`);
console.log(`\nWards suite: ${results.length - failed}/${results.length} passed`);
await new Promise((r) => app.server.close(r));
await mock.close?.();
process.exit(failed ? 1 : 0);
