/**
 * C4 parity slice: diagnosis catalogue, test catalogue, patient documents.
 *
 *   node test/parity-c4.mjs
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createServer } from '../server/index.mjs';
import { makeClient } from './helpers.mjs';

const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-c4-'));
const docsDir = path.join(tmp, 'documents');
process.env.VH_DOCUMENTS_DIR = docsDir;

const app = await createServer({
  dbFile: path.join(tmp, 'vh.db'),
  allowInsecureConfig: true,
  env: { ...process.env, VH_LOG_LEVEL: 'error', VH_DOCUMENTS_DIR: docsDir },
});
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}`;

const clients = new Map();
async function as(role) {
  if (clients.has(role)) return clients.get(role);
  const c = app.credentials.find((x) => x.role === role);
  const client = makeClient(base);
  const res = await client.login(c.username, c.password);
  eq(res.status, 200, `${role} sign-in`);
  clients.set(role, client);
  return client;
}
const physician = await as('physician');
const nurse = await as('nurse');
const registrar = await as('registrar');

/* ---------------------------------------------------------------- catalogues */

await check('the diagnosis catalogue is seeded and searchable', async () => {
  const all = await physician.get('/api/diagnoses');
  assert(Array.isArray(all.body) && all.body.length >= 20, `expected >= 20 codes, got ${all.body?.length}`);
  const byCode = await physician.get('/api/diagnoses?q=J44');
  eq(byCode.body[0].code, 'J44.1', 'code search');
  const byLabel = await physician.get('/api/diagnoses?q=chest');
  assert(byLabel.body.some((d) => d.code === 'R07.9'), 'label search missed chest pain');
  const byChapter = await physician.get('/api/diagnoses?q=Respiratory');
  assert(byChapter.body.length >= 2, 'chapter search');
  return `${all.body.length} codes; code/label/chapter search work`;
});

await check('the test catalogue carries ranges and specimen types', async () => {
  const all = await physician.get('/api/tests');
  assert(all.body.length >= 12, `expected >= 12 tests, got ${all.body.length}`);
  const k = (await physician.get('/api/tests?q=Potassium')).body[0];
  eq(k.code, 'LOINC 2823-3', 'code');
  eq(k.unit, 'mmol/L', 'unit');
  eq(k.ref_low, 3.5, 'low');
  eq(k.ref_high, 5.1, 'high');
  eq(k.specimen, 'serum', 'specimen');
  return `${all.body.length} tests, potassium ${k.ref_low}-${k.ref_high} ${k.unit}`;
});

/* ---------------------------------------------------------------- diagnoses */

await check('a physician records a diagnosis from the catalogue', async () => {
  const r = await physician.post('/api/encounters/1/diagnoses', { code: 'R07.9', certainty: 'probable', isPrimary: true });
  eq(r.status, 201, 'status');
  eq(r.body.code, 'R07.9', 'code');
  eq(r.body.label, 'Chest pain, unspecified', 'label copied from the catalogue');
  eq(r.body.is_primary, 1, 'primary flag');
  eq(r.body.certainty, 'probable', 'certainty');
  const audit = app.db.prepare("select action, detail from audit_event where action = 'diagnosis.create' order by id desc").get();
  assert(audit, 'diagnosis.create not audited');
  assert(/R07\.9/.test(audit.detail), 'audit detail lacks the code');
  return `#${r.body.id} R07.9 primary`;
});

await check('an unknown code is refused', async () => {
  const r = await physician.post('/api/encounters/1/diagnoses', { code: 'ZZZ.999' });
  eq(r.status, 400, 'status');
  eq(r.body.error, 'unknown_code', 'error code');
  return '400 unknown_code';
});

await check('the same diagnosis cannot be recorded twice on one encounter', async () => {
  const r = await physician.post('/api/encounters/1/diagnoses', { code: 'R07.9' });
  eq(r.status, 409, 'status');
  eq(r.body.error, 'already_recorded', 'error code');
  return '409';
});

await check('setting a new primary clears the old one', async () => {
  await physician.post('/api/encounters/1/diagnoses', { code: 'I10', isPrimary: true });
  const enc = (await physician.get('/api/encounters/1')).body;
  const primaries = enc.diagnoses.filter((d) => d.is_primary);
  eq(primaries.length, 1, 'exactly one primary');
  eq(primaries[0].code, 'I10', 'newest primary wins');
  return `primary is ${primaries[0].code}`;
});

await check('nurse and registrar cannot record a diagnosis', async () => {
  eq((await nurse.post('/api/encounters/2/diagnoses', { code: 'I10' })).status, 403, 'nurse');
  eq((await registrar.post('/api/encounters/2/diagnoses', { code: 'I10' })).status, 403, 'registrar');
  return '403 for both';
});

/* ---------------------------------------------------------------- order from catalogue */

await check('an order can be placed by catalogue code alone', async () => {
  const r = await physician.post('/api/encounters/1/orders', { catalogueCode: 'LOINC 2823-3', priority: 'urgent' });
  eq(r.status, 201, 'status');
  eq(r.body.code, 'LOINC 2823-3', 'code from catalogue');
  eq(r.body.label, 'Potassium', 'label from catalogue');
  eq(r.body.kind, 'lab', 'kind from catalogue');
  const bad = await physician.post('/api/encounters/1/orders', { catalogueCode: 'NOPE' });
  eq(bad.status, 400, 'unknown catalogue code');
  eq(bad.body.error, 'unknown_code', 'error code');
  return `order #${r.body.id} ${r.body.label}`;
});

/* ---------------------------------------------------------------- documents */

const payload = Buffer.from('%PDF-1.4 synthetic referral for interface testing', 'utf8');
const b64 = payload.toString('base64');
const sha = createHash('sha256').update(payload).digest('hex');
let documentId = null;

await check('a document uploads, is content-addressed on disk, and is audited', async () => {
  const r = await physician.post('/api/patients/1/documents', {
    title: 'Cardiology referral', kind: 'referral', mime: 'application/pdf', contentBase64: b64, encounterId: 1,
  });
  eq(r.status, 201, 'status');
  eq(r.body.sha256, sha, 'sha256');
  eq(r.body.bytes, payload.length, 'byte count');
  documentId = r.body.id;
  const onDisk = path.join(docsDir, `${sha}.pdf`);
  const stat = await fs.stat(onDisk).catch(() => null);
  assert(stat, `file not written to ${onDisk}`);
  eq(stat.size, payload.length, 'stored size');
  const audit = app.db.prepare("select action from audit_event where action = 'document.upload'").get();
  assert(audit, 'upload not audited');
  return `#${documentId} ${payload.length} bytes as ${sha.slice(0, 12)}…pdf`;
});

await check('the document lists on the patient and downloads byte-identically', async () => {
  const list = await physician.get('/api/patients/1/documents');
  eq(list.status, 200, 'list status');
  assert(list.body.some((d) => d.id === documentId), 'document missing from the list');
  const res = await fetch(`${base}/api/documents/${documentId}`, { headers: { cookie: [...physician.jar].map(([k, v]) => `${k}=${v}`).join('; ') } });
  eq(res.status, 200, 'download status');
  eq(res.headers.get('content-type'), 'application/pdf', 'content type');
  assert(/attachment/.test(res.headers.get('content-disposition') ?? ''), 'should be an attachment');
  const bytes = Buffer.from(await res.arrayBuffer());
  eq(createHash('sha256').update(bytes).digest('hex'), sha, 'downloaded bytes differ');
  const audit = app.db.prepare("select action from audit_event where action = 'document.read'").get();
  assert(audit, 'read not audited');
  return `${bytes.length} bytes, hash matches, read audited`;
});

await check('the same file cannot be attached twice', async () => {
  const r = await physician.post('/api/patients/1/documents', { title: 'Again', kind: 'other', mime: 'application/pdf', contentBase64: b64 });
  eq(r.status, 409, 'status');
  eq(r.body.error, 'duplicate_document', 'error code');
  return '409';
});

await check('unsupported types and oversize payloads are refused', async () => {
  const wrongType = await physician.post('/api/patients/1/documents', { title: 'Script', kind: 'other', mime: 'application/x-msdownload', contentBase64: b64 });
  eq(wrongType.status, 415, 'unsupported mime');
  const big = Buffer.alloc(3 * 1024 * 1024, 1).toString('base64');
  const oversize = await physician.post('/api/patients/1/documents', { title: 'Huge', kind: 'other', mime: 'application/pdf', contentBase64: big });
  eq(oversize.status, 413, 'oversize');
  eq(oversize.body.error, 'document_too_large', 'the document cap should speak, not the body cap');
  return '415 + 413 document_too_large';
});

await check('a nurse may upload, a registrar may only read', async () => {
  const note = Buffer.from('referral letter body', 'utf8').toString('base64');
  const nurseUpload = await nurse.post('/api/patients/1/documents', { title: 'Nursing referral', kind: 'referral', mime: 'text/plain', contentBase64: note });
  eq(nurseUpload.status, 201, 'nurse upload');
  const registrarUpload = await registrar.post('/api/patients/1/documents', { title: 'Nope', kind: 'other', mime: 'text/plain', contentBase64: Buffer.from('x').toString('base64') });
  eq(registrarUpload.status, 403, 'registrar upload');
  eq((await registrar.get('/api/patients/1/documents')).status, 200, 'registrar read');
  return 'nurse 201, registrar 403 upload / 200 read';
});

await check('documents are soft-deleted, never removed from the table', async () => {
  const r = await physician.call(`/api/documents/${documentId}`, { method: 'DELETE' });
  eq(r.status, 200, 'delete status');
  const list = await physician.get('/api/patients/1/documents');
  assert(!list.body.some((d) => d.id === documentId), 'document still listed');
  const row = app.db.prepare('select deleted_at from patient_document where id = ?').get(documentId);
  assert(row && row.deleted_at, 'row was not soft-deleted');
  let threw = false;
  try { app.db.exec('delete from patient_document'); } catch { threw = true; }
  assert(threw, 'hard delete was allowed');
  const missing = await fetch(`${base}/api/documents/${documentId}`, { headers: { cookie: [...physician.jar].map(([k, v]) => `${k}=${v}`).join('; ') } });
  eq(missing.status, 404, 'deleted document still downloadable');
  return 'soft-deleted, row retained, download 404';
});

await app.close();
try { await fs.rm(tmp, { recursive: true, force: true }); } catch { /* WAL may linger */ }

const width = Math.max(...results.map((r) => r.name.length));
console.log('\nVH C4 parity suite (catalogues + documents)\n' + '─'.repeat(width + 14));
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(width)}  ${r.ok ? r.detail : '← ' + r.detail}`);
console.log('─'.repeat(width + 14));
console.log(`${results.length - failed}/${results.length} passed${failed ? `, ${failed} FAILED` : ''}\n`);
process.exit(failed ? 1 : 0);
