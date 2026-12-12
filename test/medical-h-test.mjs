/**
 * Medical H — nurse-initiated prescriptions (HM7-23) and transfer requests (HM7-24).
 *
 * The point of both features is the gap between asking and it being true: a request must be recorded, must not act on its
 * own, and must be refused by the wrong authority. These checks drive the HTTP surface, not the service functions, so the
 * permission layer is part of what is proven.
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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-medical-h-'));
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

const as = async (role) => {
  const c = makeClient(base);
  const cred = app.credentials.find((x) => x.role === role);
  await c.login(cred.username, cred.password);
  return c;
};
const admin = await as('admin');
const doctor = await as('physician');
const nurse = await as('nurse');

const stamp = Date.now().toString(36).toUpperCase();
const pid = Number(db.prepare(`insert into patient(mrn, given_name, family_name, date_of_birth, sex)
                               values (?, 'Noor', ?, '1990-04-02', 'female')`).run(`MRN-${stamp}`, `Req${stamp}`).lastInsertRowid);
const encId = Number(db.prepare(`insert into encounter(patient_id, kind, status) values (?, 'outpatient', 'open')`).run(pid).lastInsertRowid);
const patient = { id: pid };
const enc = { id: encId };
const ward = (await admin.post('/api/wards', { name: `Req ward ${Date.now().toString(36)}` })).body;
const bedA = (await admin.post(`/api/wards/${ward.id}/beds`, { label: 'RA-1' })).body;
const bedB = (await admin.post(`/api/wards/${ward.id}/beds`, { label: 'RB-1' })).body;
const admission = await admin.post('/api/admissions', { patientId: patient.id, bedId: bedA.id, encounterId: encId,
  reason: 'Observation' });

let requestId = null;

await check('a nurse can ask for a drug, and nothing is ordered yet', async () => {
  const before = db.prepare('select count(*) n from clinical_order where encounter_id = ?').get(encId).n;
  const r = await nurse.post('/api/nurse/prescriptions', { encounterId: encId, drugCode: 'AMOX-500', dose: '500 mg',
    route: 'PO', frequency: 'TDS', note: 'Patient reports sore throat' });
  eq(r.status, 201, 'request accepted');
  eq(r.body.status, 'pending', 'pending, not authorised');
  eq(r.body.order_id, null, 'no order yet');
  requestId = r.body.id;
  const after = db.prepare('select count(*) n from clinical_order where encounter_id = ?').get(encId).n;
  eq(after, before, 'a request creates no clinical order');
  return `request ${requestId} pending · orders ${before} → ${after}`;
});

await check('a nurse cannot authorise her own request', async () => {
  const r = await nurse.post(`/api/nurse/prescriptions/${requestId}/decision`, { decision: 'authorised' });
  eq(r.status, 403, 'refused');
  eq(db.prepare('select status from nurse_prescription where id = ?').get(requestId).status, 'pending', 'still pending');
  return '403 · request untouched';
});

await check('a physician authorisation writes exactly one medication order', async () => {
  const r = await doctor.post(`/api/nurse/prescriptions/${requestId}/decision`, { decision: 'authorised', note: 'Agree' });
  eq(r.status, 200, 'authorised');
  eq(r.body.status, 'authorised', 'status');
  assert(r.body.order_id, 'the authorisation carries an order');
  const order = db.prepare('select * from clinical_order where id = ?').get(r.body.order_id);
  eq(order.kind, 'medication', 'it is a medication order');
  eq(order.code, 'AMOX-500', 'same drug as requested');
  eq(db.prepare("select count(*) n from clinical_order where encounter_id = ? and kind = 'medication'").get(enc.id).n, 1, 'one order only');
  return `order ${order.id} · ${order.label}`;
});

await check('a decided request cannot be decided twice', async () => {
  const r = await doctor.post(`/api/nurse/prescriptions/${requestId}/decision`, { decision: 'rejected', note: 'too late' });
  eq(r.status, 409, 'refused');
  eq(db.prepare("select count(*) n from clinical_order where encounter_id = ? and kind = 'medication'").get(enc.id).n, 1, 'no second order');
  return '409 already_decided';
});

await check('a rejection keeps the ask and needs a reason', async () => {
  const asked = await nurse.post('/api/nurse/prescriptions', { encounterId: encId, drugCode: 'AMOX-500', dose: '250 mg' });
  const noReason = await doctor.post(`/api/nurse/prescriptions/${asked.body.id}/decision`, { decision: 'rejected' });
  eq(noReason.status, 400, 'a rejection without a reason is refused');
  const ok = await doctor.post(`/api/nurse/prescriptions/${asked.body.id}/decision`, { decision: 'rejected', note: 'Not indicated' });
  eq(ok.status, 200, 'rejected');
  eq(ok.body.status, 'rejected', 'status');
  eq(ok.body.order_id, null, 'no order from a rejection');
  return 'reason required · rejection recorded without an order';
});

let transferId = null;

await check('a nurse can request a transfer, and no bed moves yet', async () => {
  const r = await nurse.post('/api/transfer-requests', { admissionId: admission.body.id, toBedId: bedB.id, reason: 'Needs monitoring' });
  eq(r.status, 201, 'requested');
  eq(r.body.status, 'pending', 'pending');
  transferId = r.body.id;
  eq(db.prepare('select bed_id from admission where id = ?').get(admission.body.id).bed_id, bedA.id, 'still in the old bed');
  eq(db.prepare("select count(*) n from admission where bed_id = ? and status = 'admitted'").get(bedB.id).n, 0, 'the target bed is not taken');
  return `request ${transferId} pending · patient still in ${bedA.label}`;
});

await check('a second pending request for the same admission is refused', async () => {
  const r = await nurse.post('/api/transfer-requests', { admissionId: admission.body.id, toBedId: bedB.id, reason: 'again' });
  eq(r.status, 409, 'refused');
  return '409 request_pending';
});

await check('a nurse cannot approve a transfer; a physician can, and the bed moves once', async () => {
  const refused = await nurse.post(`/api/transfer-requests/${transferId}/decision`, { decision: 'approved' });
  eq(refused.status, 403, 'nurse refused');
  eq(db.prepare('select bed_id from admission where id = ?').get(admission.body.id).bed_id, bedA.id, 'nothing moved');
  const ok = await doctor.post(`/api/transfer-requests/${transferId}/decision`, { decision: 'approved', note: 'Agreed' });
  eq(ok.status, 200, 'approved');
  eq(db.prepare('select bed_id from admission where id = ?').get(admission.body.id).bed_id, bedB.id, 'moved to the target bed');
  const events = db.prepare("select count(*) n from admission_event where admission_id = ? and kind = 'transferred'").get(admission.body.id).n;
  eq(events, 1, 'one transfer event');
  return `moved ${bedA.label} → ${bedB.label} · one event`;
});

const passed = results.length - failed;
console.log(`\nmedical H suite: ${passed}/${results.length} passed`);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name} — ${r.detail}`);
if (failed) console.log(`\n${failed} failing`);
try { await app.close?.(); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
try { await mock.close?.(); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
try { await fs.rm(tmp, { recursive: true, force: true }); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
process.exit(failed ? 1 : 0);
