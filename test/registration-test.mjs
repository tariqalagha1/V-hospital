/** Patient registration: MRN allocation, validation, duplicate refusal, permission boundary, audit. */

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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-reg-'));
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
const reg = await as('registrar');
const lab = await as('lab');

const person = { givenName: 'Test', familyName: 'Register', dateOfBirth: '1984-03-11', sex: 'female', phone: '0500000000' };

await check('registers a patient and allocates an MRN', async () => {
  const r = await reg.post('/api/patients', person);
  eq(r.status, 201, 'status');
  assert(/^MRN-\d+$/.test(r.body.mrn), `mrn shape: ${r.body.mrn}`);
  eq(r.body.given_name, 'Test', 'given_name stored');
  const row = db.prepare('select count(*) c from patient where mrn = ?').get(r.body.mrn);
  eq(row.c, 1, 'row persisted');
});

await check('MRN is never supplied by the client', async () => {
  const r = await reg.post('/api/patients', { ...person, givenName: 'Manual', mrn: 'HACK-1' });
  eq(r.status, 201, 'status');
  assert(r.body.mrn !== 'HACK-1', 'client MRN must be ignored');
});

await check('the second registration gets a different MRN', async () => {
  const a = await reg.post('/api/patients', { ...person, givenName: 'First', dateOfBirth: '1970-01-01' });
  const b = await reg.post('/api/patients', { ...person, givenName: 'Second', dateOfBirth: '1971-01-01' });
  eq(a.status, 201, 'first status');
  eq(b.status, 201, 'second status');
  assert(a.body.mrn !== b.body.mrn, 'MRNs must differ');
});

await check('a missing family name is refused', async () => {
  const r = await reg.post('/api/patients', { givenName: 'NoFamily' });
  eq(r.status, 400, 'status');
  eq(r.body.error, 'missing_field', 'error code');
  eq(r.body.field, 'familyName', 'field named');
});

await check('an impossible date of birth is refused', async () => {
  const r = await reg.post('/api/patients', { ...person, givenName: 'Future', dateOfBirth: '2099-01-01' });
  eq(r.status, 400, 'status');
  eq(r.body.error, 'date_in_future', 'error code');
});

await check('an unknown sex value is refused', async () => {
  const r = await reg.post('/api/patients', { ...person, givenName: 'Odd', sex: 'yes' });
  eq(r.status, 400, 'status');
  eq(r.body.error, 'invalid_sex', 'error code');
});

await check('the same name and date of birth is refused as a duplicate', async () => {
  const first = await reg.post('/api/patients', { ...person, givenName: 'Twin', familyName: 'Twin', dateOfBirth: '1990-05-05' });
  eq(first.status, 201, 'first');
  const second = await reg.post('/api/patients', { ...person, givenName: 'twin', familyName: 'TWIN', dateOfBirth: '1990-05-05' });
  eq(second.status, 400, 'duplicate status');
  eq(second.body.error, 'duplicate_patient', 'error code');
  eq(second.body.mrn, first.body.mrn, 'existing MRN returned');
});

await check('a laboratory account cannot register a patient', async () => {
  const r = await lab.post('/api/patients', { ...person, givenName: 'Nope', dateOfBirth: '1999-09-09' });
  eq(r.status, 403, 'status');
});

await check('a registrar cannot override the duplicate check', async () => {
  await reg.post('/api/patients', { ...person, givenName: 'Gate', familyName: 'Keep', dateOfBirth: '1981-01-01' });
  const r = await reg.post('/api/patients', {
    ...person, givenName: 'Gate', familyName: 'Keep', dateOfBirth: '1981-01-01',
    allowDuplicate: true, duplicateReason: 'twins',
  });
  eq(r.status, 403, 'status');
});

await check('an authorised override without a reason is refused', async () => {
  const admin = await as('admin');
  const r = await admin.post('/api/patients', {
    ...person, givenName: 'Gate', familyName: 'Razón', dateOfBirth: '1981-02-02', allowDuplicate: true,
  });
  eq(r.status, 400, 'status');
  eq(r.body.error, 'reason_required', 'error code');
});

await check('an authorised override with a reason registers and is audited', async () => {
  const admin = await as('admin');
  const first = await reg.post('/api/patients', { ...person, givenName: 'Same', familyName: 'Name', dateOfBirth: '1979-09-09' });
  eq(first.status, 201, 'first');
  const second = await admin.post('/api/patients', {
    ...person, givenName: 'Same', familyName: 'Name', dateOfBirth: '1979-09-09',
    allowDuplicate: true, duplicateReason: 'twins, verified against national id',
  });
  eq(second.status, 201, 'override status');
  assert(second.body.mrn !== first.body.mrn, 'a second MRN is issued');
  const audited = db.prepare("select count(*) c from audit_event where action = 'patient.register.override'").get();
  assert(audited.c >= 1, 'override is audited');
});

await check('registration writes an audit event', async () => {
  const r = await reg.post('/api/patients', { ...person, givenName: 'Audited', dateOfBirth: '1988-08-08' });
  eq(r.status, 201, 'status');
  const row = db.prepare("select count(*) c from audit_event where action = 'patient.register' and entity_id = ?").get(r.body.id);
  eq(row.c, 1, 'audit rows');
});

await check('the new patient is findable through search', async () => {
  const r = await reg.post('/api/patients', { ...person, givenName: 'Searchable', familyName: 'Findme', dateOfBirth: '1975-07-07' });
  eq(r.status, 201, 'status');
  const found = await reg.get('/api/patients?q=Findme');
  eq(found.status, 200, 'search status');
  assert(found.body.some((p) => p.mrn === r.body.mrn), 'registered patient appears in search');
});

const passed = results.filter((r) => r.ok).length;
for (const r of results) if (!r.ok) console.log(`FAIL ${r.name}: ${r.detail}`);
console.log(`Registration suite: ${passed}/${results.length} passed`);
await new Promise((r) => app.server.close(r));
await mock.close?.();
process.exit(failed ? 1 : 0);
