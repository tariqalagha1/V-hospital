/**
 * C5 pharmacy slice: catalogue, prescribing, allergy/interaction screening, dispensing.
 *
 *   node test/pharmacy-test.mjs
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-rx-'));
const app = await createServer({
  dbFile: path.join(tmp, 'vh.db'),
  allowInsecureConfig: true,
  env: { ...process.env, VH_LOG_LEVEL: 'error', VH_DOCUMENTS_DIR: path.join(tmp, 'documents') },
});
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}`;
const db = app.db;

const clients = new Map();
async function as(role) {
  if (clients.has(role)) return clients.get(role);
  const c = app.credentials.find((x) => x.role === role);
  const client = makeClient(base);
  eq((await client.login(c.username, c.password)).status, 200, `${role} sign-in`);
  clients.set(role, client);
  return client;
}
const physician = await as('physician');
const nurse = await as('nurse');
const registrar = await as('registrar');

const patientByMrn = (mrn) => {
  const row = db.prepare('select id from patient where mrn = ?').get(mrn);
  if (!row) throw new Error(`test setup: no patient ${mrn}`);
  return row.id;
};
const encFor = (mrn) => {
  const row = db.prepare(`select e.id from encounter e join patient p on p.id = e.patient_id
                          where p.mrn = ? order by e.id limit 1`).get(mrn);
  if (!row) throw new Error(`test setup: no encounter for ${mrn}`);
  return row.id;
};

const HUDA = patientByMrn('MRN-100244');     // seeded with an Aspirin allergy
const YUSUF = patientByMrn('MRN-100241');
const MARIAM = patientByMrn('MRN-100242');
const hudaEnc = encFor('MRN-100244');
const yusufEnc = encFor('MRN-100241');
const mariamEnc = encFor('MRN-100242');

/* ---------------------------------------------------------------- catalogue */

await check('the drug catalogue is seeded and searchable', async () => {
  const all = await physician.get('/api/drugs');
  assert(all.body.length >= 14, `expected >= 14 drugs, got ${all.body.length}`);
  const byName = await physician.get('/api/drugs?q=warfarin');
  eq(byName.body[0].code, 'WARF-5', 'name search');
  const byClass = await physician.get('/api/drugs?q=opioid');
  eq(byClass.body[0].code, 'MORPH-10', 'class search');
  eq(byClass.body[0].is_controlled, 1, 'controlled flag');
  return `${all.body.length} drugs; name + class search, controlled flagged`;
});

/* ---------------------------------------------------------------- prescribing */

let paracetamol = null;
await check('a physician prescribes, and defaults fill from the catalogue', async () => {
  const r = await physician.post(`/api/encounters/${hudaEnc}/prescriptions`, { drugCode: 'PARA-500' });
  eq(r.status, 201, 'status');
  paracetamol = r.body.prescription;
  eq(paracetamol.drug_name, 'Paracetamol', 'drug name');
  eq(paracetamol.dose, '1 g', 'default dose from catalogue');
  eq(paracetamol.frequency, 'four times daily', 'default frequency');
  eq(paracetamol.status, 'active', 'status');
  const audit = db.prepare("select detail from audit_event where action = 'prescription.create' order by id desc").get();
  assert(audit && /PARA-500/.test(audit.detail), 'not audited');
  return `#${paracetamol.id} Paracetamol 1 g QDS`;
});

await check('an explicit dose overrides the default', async () => {
  const r = await physician.post(`/api/encounters/${hudaEnc}/prescriptions`, {
    drugCode: 'PARA-500', dose: '500 mg', frequency: 'three times daily', durationDays: 3,
  });
  eq(r.status, 201, 'status');
  eq(r.body.prescription.dose, '500 mg', 'dose');
  eq(r.body.prescription.duration_days, 3, 'duration');
  return '500 mg TDS × 3 days';
});

await check('an unknown drug is refused', async () => {
  const r = await physician.post(`/api/encounters/${hudaEnc}/prescriptions`, { drugCode: 'NOPE-1' });
  eq(r.status, 400, 'status');
  eq(r.body.error, 'unknown_drug', 'error');
  return '400 unknown_drug';
});

/* ---------------------------------------------------------------- screening */

await check('a recorded allergy blocks the prescription', async () => {
  const r = await physician.post(`/api/encounters/${hudaEnc}/prescriptions`, { drugCode: 'ASP-300' });
  eq(r.status, 409, 'status');
  eq(r.body.error, 'allergy_conflict', 'error');
  assert(/Aspirin/i.test(r.body.message), `message should name the allergen: ${r.body.message}`);
  return '409 allergy_conflict (Aspirin)';
});

await check('a class allergy blocks a different drug in that class', async () => {
  db.prepare(`insert into patient_allergy(patient_id, substance, reaction, severity)
              values (?, 'Penicillin', 'rash', 'moderate')`).run(MARIAM);
  const r = await physician.post(`/api/encounters/${mariamEnc}/prescriptions`, { drugCode: 'AMOX-500' });
  eq(r.status, 409, 'status');
  eq(r.body.error, 'allergy_conflict', 'error — amoxicillin is a penicillin');
  return 'class match: Penicillin allergy blocks Amoxicillin';
});

await check('a major interaction is refused', async () => {
  const w = await physician.post(`/api/encounters/${yusufEnc}/prescriptions`, { drugCode: 'WARF-5' });
  eq(w.status, 201, 'warfarin should be allowed first');
  const r = await physician.post(`/api/encounters/${yusufEnc}/prescriptions`, { drugCode: 'IBU-400' });
  eq(r.status, 409, 'status');
  eq(r.body.error, 'major_interaction', 'error');
  assert(/Warfarin/i.test(r.body.message), 'message should name the interacting drug');
  return '409 major_interaction (warfarin + ibuprofen)';
});

await check('a moderate interaction is allowed but reported and audited', async () => {
  const first = await physician.post(`/api/encounters/${mariamEnc}/prescriptions`, { drugCode: 'ENAL-5' });
  eq(first.status, 201, 'enalapril first');
  const second = await physician.post(`/api/encounters/${mariamEnc}/prescriptions`, { drugCode: 'IBU-400' });
  eq(second.status, 201, 'moderate interaction should not block');
  assert(second.body.warnings.length >= 1, 'expected a warning');
  eq(second.body.warnings[0].severity, 'moderate', 'severity');
  eq(second.body.warnings[0].other_name, 'Enalapril', 'should name the interacting drug');
  const audit = db.prepare(`select detail from audit_event
                            where action = 'prescription.create' and detail like '%moderate%'
                            order by id desc`).get();
  assert(audit, 'moderate interaction not recorded in the audit detail');
  return `allowed with warning: ${second.body.warnings[0].other_name} (${second.body.warnings[0].effect})`;
});

await check('registrar cannot prescribe; nurse cannot prescribe but can dispense', async () => {
  eq((await registrar.post(`/api/encounters/${hudaEnc}/prescriptions`, { drugCode: 'PARA-500' })).status, 403, 'registrar');
  eq((await nurse.post(`/api/encounters/${hudaEnc}/prescriptions`, { drugCode: 'PARA-500' })).status, 403, 'nurse');
  return '403 for both';
});

/* ---------------------------------------------------------------- dispensing */

await check('dispensing records who gave it and moves the status', async () => {
  const r = await nurse.post(`/api/prescriptions/${paracetamol.id}/dispense`, { quantity: '2 tablets' });
  eq(r.status, 200, 'status');
  eq(r.body.status, 'dispensed', 'status');
  eq(r.body.dispenses, 1, 'one dispense row');
  const row = db.prepare('select quantity, dispensed_by from prescription_dispense where prescription_id = ?').get(paracetamol.id);
  eq(row.quantity, '2 tablets', 'quantity stored');
  assert(row.dispensed_by, 'dispenser not recorded');
  const audit = db.prepare("select actor_label from audit_event where action = 'prescription.dispense' order by id desc").get();
  assert(/Okafor/.test(audit.actor_label), `audit actor should be the nurse: ${audit.actor_label}`);
  return `dispensed by ${audit.actor_label}`;
});

await check('a prescription cannot be dispensed twice', async () => {
  const r = await nurse.post(`/api/prescriptions/${paracetamol.id}/dispense`, { quantity: 'again' });
  eq(r.status, 409, 'status');
  eq(r.body.error, 'already_dispensed', 'error');
  return '409';
});

await check('dispense records cannot be edited', async () => {
  let threw = false;
  try { db.exec("update prescription_dispense set quantity = 'tampered'"); } catch { threw = true; }
  assert(threw, 'append-only trigger did not fire');
  return 'update refused by trigger';
});

await check('cancelling needs a reason and is refused after dispensing', async () => {
  const rx = (await physician.post(`/api/encounters/${hudaEnc}/prescriptions`, { drugCode: 'ONDA-4' })).body.prescription;
  const noReason = await physician.post(`/api/prescriptions/${rx.id}/cancel`, {});
  eq(noReason.status, 400, 'reason required');
  eq(noReason.body.error, 'reason_required', 'error');
  const ok = await physician.post(`/api/prescriptions/${rx.id}/cancel`, { reason: 'patient refused' });
  eq(ok.status, 200, 'cancel status');
  eq(ok.body.status, 'cancelled', 'status');
  eq(ok.body.cancel_reason, 'patient refused', 'reason stored');
  const again = await nurse.post(`/api/prescriptions/${rx.id}/dispense`, {});
  eq(again.status, 409, 'dispensing a cancelled prescription');
  eq(again.body.error, 'prescription_cancelled', 'error');
  return 'cancelled with reason; dispense refused';
});

await check('a dispensed prescription cannot be cancelled', async () => {
  const r = await physician.post(`/api/prescriptions/${paracetamol.id}/cancel`, { reason: 'too late' });
  eq(r.status, 409, 'status');
  eq(r.body.error, 'already_dispensed', 'error');
  return '409';
});

await check('prescriptions appear on the encounter and in the list', async () => {
  const enc = await physician.get(`/api/encounters/${hudaEnc}`);
  assert(Array.isArray(enc.body.prescriptions) && enc.body.prescriptions.length >= 3, 'encounter payload lacks prescriptions');
  const list = await physician.get(`/api/encounters/${hudaEnc}/prescriptions`);
  eq(list.status, 200, 'list status');
  assert(list.body.some((p) => p.id === paracetamol.id), 'prescription missing from the list');
  const statuses = new Set(list.body.map((p) => p.status));
  assert(statuses.has('dispensed') && statuses.has('cancelled') && statuses.has('active'), `expected three statuses, got ${[...statuses]}`);
  return `${list.body.length} prescriptions, statuses ${[...statuses].join('/')}`;
});

await app.close();
try { await fs.rm(tmp, { recursive: true, force: true }); } catch { /* WAL may linger */ }

const width = Math.max(...results.map((r) => r.name.length));
console.log('\nVH pharmacy suite (prescribe · screen · dispense)\n' + '─'.repeat(width + 14));
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(width)}  ${r.ok ? r.detail : '← ' + r.detail}`);
console.log('─'.repeat(width + 14));
console.log(`${results.length - failed}/${results.length} passed${failed ? `, ${failed} FAILED` : ''}\n`);
process.exit(failed ? 1 : 0);
