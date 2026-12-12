/**
 * Medical E — HM7-16 non-billable drugs, HM7-17 inpatient bed-day billing, HM7-18 administration.
 *
 * The three surfaces share one property: each must move the record without moving money it should not, and each
 * must leave a trail. A non-billable drug still leaves the shelf; a bed-day charge is posted once, at the tariff the
 * bed carried when the stay ended; an external medic and a report template are registry data with a version history.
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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-medical-e-'));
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
const admin = await as('admin');
const physician = await as('physician');
const nurse = await as('nurse');

const enc = db.prepare('select id, patient_id from encounter order by id limit 1').get();
if (!enc) throw new Error('no encounter in the seed');
const physicianUser = app.credentials.find((c) => c.role === 'physician');
const physicianId = db.prepare('select id from app_user where username = ?').get(physicianUser.username).id;

function stock(drug, units) {
  db.prepare('insert or ignore into drug_catalogue (code, name, route, is_controlled, is_active, dispense_unit, billable) values (?, ?, \'PO\', 0, 1, \'TABLET\', 1)').run(drug, `${drug} drug`);
  db.prepare('insert into stock_batch (drug_code, lot, expires_on, qty, unit_cost_cents) values (?, ?, ?, ?, 100)')
    .run(drug, `LOT-${drug}-${Date.now()}`, '2030-01-01', units);
  db.prepare(`insert into stock_item (drug_code, on_hand, updated_at) values (?, ?, ?)
              on conflict(drug_code) do update set on_hand = on_hand + excluded.on_hand`).run(drug, units, new Date().toISOString());
}
function prescribe(drug, units, unit = 'TABLET') {
  return Number(db.prepare(`insert into prescription (encounter_id, patient_id, drug_code, dose, route, frequency,
                            quantity_units, dispense_unit, prescribed_by) values (?, ?, ?, '1', 'PO', 'daily', ?, ?, ?)`)
    .run(enc.id, enc.patient_id, drug, units, unit, physicianId).lastInsertRowid);
}
const invoiceTotal = () => {
  const inv = db.prepare("select * from invoice where encounter_id = ? and status not in ('void') order by id desc limit 1").get(enc.id);
  return inv ? inv.total_cents : 0;
};

/* ------------------------------------------------------------------ HM7-16 */

await check('a non-billable drug is supplied but never charged', async () => {
  const made = await admin.post('/api/drugs', { code: 'SAMPLE-1', name: 'Sample saline', dispenseUnit: 'VIAL', billable: false });
  eq(made.status, 201, `drug (${JSON.stringify(made.body).slice(0, 120)})`);
  eq(made.body.billable, 0, 'created non-billable');

  stock('SAMPLE-1', 10);
  const rx = prescribe('SAMPLE-1', 2, 'VIAL');
  const before = invoiceTotal();
  const disp = await nurse.post(`/api/prescriptions/${rx}/dispense`, { units: 2 });
  eq(disp.status, 200, `dispense (${JSON.stringify(disp.body).slice(0, 120)})`);

  const onHand = db.prepare('select on_hand from stock_item where drug_code = ?').get('SAMPLE-1').on_hand;
  eq(onHand, 8, 'stock still moved');
  const lines = db.prepare("select * from invoice_line where invoice_id in (select id from invoice where encounter_id = ?) and kind = 'drug'").all(enc.id);
  assert(!lines.some((l) => l.description.includes('Sample saline')), 'no drug line for the sample');
  eq(invoiceTotal(), before, 'the invoice did not move');
  const billable = await admin.get(`/api/encounters/${enc.id}/billable`);
  assert(!JSON.stringify(billable.body).includes('Sample saline'), 'it is not offered as billable');
  return 'dispensed 2 · on hand 8 · invoice unchanged';
});

await check('the same drug bills once it is billable again', async () => {
  const flip = await admin.post('/api/drugs/SAMPLE-1/billable', { billable: true });
  eq(flip.status, 200, 'toggle');
  eq(flip.body.billable, 1, 'now billable');
  await admin.post('/api/tariffs', { code: 'SAMPLE-1', description: 'Sample saline', kind: 'drug', unitCents: 500 });
  const rx = prescribe('SAMPLE-1', 2, 'VIAL');
  const disp = await nurse.post(`/api/prescriptions/${rx}/dispense`, { units: 2 });
  eq(disp.status, 200, 'dispense');
  const line = db.prepare(`select * from invoice_line where kind = 'drug' and description like 'Sample saline%'
                           order by id desc limit 1`).get();
  assert(line, 'a drug line was written');
  eq(line.amount_cents, 1000, '2 × 500c charged');
  return `2 × 500c = ${line.amount_cents}c`;
});

await check('only a stock manager may change billability', async () => {
  const refused = await nurse.post('/api/drugs/SAMPLE-1/billable', { billable: false });
  eq(refused.status, 403, 'nurse refused');
  return 'nurse 403';
});

/* ------------------------------------------------------------------ HM7-17 */

let admissionId = null;
let bedId = null;

await check('a bed carries a day tariff and the admission records its order', async () => {
  await admin.post('/api/tariffs', { code: 'BED-GEN', description: 'General bed day', kind: 'service', unitCents: 12000 });
  const ward = await admin.post('/api/wards', { name: `E2-${Date.now()}` });
  const bed = await admin.post(`/api/wards/${ward.body.id}/beds`, { label: 'B-1', kind: 'standard' });
  bedId = bed.body.id;

  const bad = await admin.post(`/api/beds/${bedId}/tariff`, { code: 'NOPE' });
  eq(bad.status, 400, 'unknown tariff refused');
  eq(bad.body.error, 'unknown_tariff', 'named');

  const set = await admin.post(`/api/beds/${bedId}/tariff`, { code: 'BED-GEN' });
  eq(set.status, 200, 'tariff set');
  eq(set.body.admission_day_code, 'BED-GEN', 'the bed remembers its day item');

  const refused = await physician.post(`/api/beds/${bedId}/tariff`, { code: 'BED-GEN' });
  eq(refused.status, 403, 'a physician cannot reprice a bed');

  const adm = await admin.post('/api/admissions', { patientId: enc.patient_id, bedId, encounterId: enc.id,
    reason: 'Observation', admissionOrder: 'OBS-1', treatmentText: 'IV fluids, repeat potassium at 06:00' });
  eq(adm.status, 201, `admit (${JSON.stringify(adm.body).slice(0, 140)})`);
  admissionId = adm.body.id;
  eq(adm.body.admission_order, 'OBS-1', 'the order is stored');
  assert(/potassium/.test(adm.body.treatment_text), 'the treatment plan is stored');
  const boardNow = await admin.get('/api/wards');
  const wardsNow = Array.isArray(boardNow.body) ? boardNow.body : boardNow.body.wards;
  const wardNow = wardsNow.find((w) => w.beds.some((b) => b.id === bedId));
  assert(wardNow && wardNow.free === wardNow.beds.length - 1, 'the board shows one bed taken');
  return `admitted to bed ${bedId} · tariff BED-GEN`;
});

await check('discharge posts one bed-day charge and frees the bed', async () => {
  const out = await admin.post(`/api/admissions/${admissionId}/discharge`, { note: 'Stable' });
  eq(out.status, 200, `discharge (${JSON.stringify(out.body).slice(0, 160)})`);
  const charge = out.body.charge;
  assert(charge, 'a charge was posted');
  eq(charge.days, 1, 'a same-day stay is one bed day');
  eq(charge.amountCents, 12000, 'charged at the bed tariff');
  const rows = db.prepare('select * from admission_charge where admission_id = ?').all(admissionId);
  eq(rows.length, 1, 'one charge row');
  const line = db.prepare(`select * from invoice_line where kind = 'service' and ref_id = ? and price_code = 'BED-GEN'`).get(admissionId);
  assert(line, 'the invoice carries the bed day');
  eq(line.amount_cents, 12000, 'invoice line matches');

  const again = await admin.post(`/api/admissions/${admissionId}/discharge`, {});
  eq(again.status, 409, 'discharging twice is refused');

  const board = await admin.get('/api/wards');
  const wards = Array.isArray(board.body) ? board.body : board.body.wards;
  const ward = wards.find((w) => w.beds.some((b) => b.id === bedId));
  eq(ward.free, ward.beds.length, 'the bed is free again');
  return `1 day × 12000c = ${charge.amountCents}c · bed free`;
});

/* ------------------------------------------------------------------ HM7-18 */

let templateId = null;

await check('an external medic is registered once and can be retired', async () => {
  const made = await admin.post('/api/administration/external-medics',
    { name: 'Dr. Nadia Farouk', organisation: 'Al-Noor Cardiology', speciality: 'Cardiology', phone: '0550-000-111' });
  eq(made.status, 201, `external medic (${JSON.stringify(made.body).slice(0, 120)})`);
  const dup = await admin.post('/api/administration/external-medics', { name: 'Dr. Nadia Farouk' });
  eq(dup.status, 409, 'duplicate refused');
  eq(dup.body.error, 'external_medic_exists', 'named');

  const list = await admin.get('/api/administration/external-medics?q=Nadia');
  assert(list.body.some((m) => m.id === made.body.id), 'listed');
  const off = await admin.post(`/api/administration/external-medics/${made.body.id}/active`, { active: false });
  eq(off.body.active, 0, 'retired');
  const active = await admin.get('/api/administration/external-medics?active=true');
  assert(!active.body.some((m) => m.id === made.body.id), 'not on the active list');
  return 'created · duplicate refused · retired';
});

await check('a report template is versioned, never overwritten', async () => {
  const bad = await admin.post('/api/administration/report-templates', { code: 'DIS-1', title: 'Discharge', kind: 'poetry', body: 'x' });
  eq(bad.status, 400, 'bad kind refused');
  eq(bad.body.error, 'bad_kind', 'named');

  const v1 = await admin.post('/api/administration/report-templates',
    { code: 'DIS-1', title: 'Discharge summary', kind: 'clinical', body: 'Patient admitted on {{date}}.' });
  eq(v1.status, 200, `template (${JSON.stringify(v1.body).slice(0, 120)})`);
  eq(v1.body.template.version, 1, 'first version');
  templateId = v1.body.template.id;

  const v2 = await admin.post('/api/administration/report-templates',
    { code: 'DIS-1', title: 'Discharge summary', kind: 'clinical', body: 'Patient admitted on {{date}} and discharged on {{today}}.' });
  eq(v2.body.template.version, 2, 'superseded to version 2');
  eq(v2.body.created, false, 'not a new template');

  const same = await admin.post('/api/administration/report-templates',
    { code: 'DIS-1', title: 'Discharge summary', kind: 'clinical', body: 'Patient admitted on {{date}} and discharged on {{today}}.' });
  eq(same.status, 409, 'an unchanged body is refused');
  eq(same.body.error, 'no_change', 'named');

  const hist = await admin.get(`/api/administration/report-templates/${templateId}/history`);
  eq(hist.body.versions.length, 2, 'two versions kept');
  assert(hist.body.versions.some((v) => v.version === 1 && /admitted on/.test(v.body)), 'the old wording is still readable');
  return 'v1 → v2 · history keeps both';
});

await check('administration is closed to clinical staff', async () => {
  const read = await nurse.get('/api/administration/report-templates');
  eq(read.status, 403, 'nurse cannot read templates');
  const write = await physician.post('/api/administration/external-medics', { name: 'Dr. Sneaky' });
  eq(write.status, 403, 'physician cannot add an external medic');
  return 'nurse 403 read · physician 403 write';
});

/* ------------------------------------------------------------------ report */

const passed = results.length - failed;
console.log(`\nmedical E suite: ${passed}/${results.length} passed`);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? ` — ${r.detail}` : ` — ${r.detail}`}`);
if (failed) console.log(`\n${failed} failing`);
try { await app.server.close?.(); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
try { await app.close?.(); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
try { await mock.close?.(); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
try { await fs.rm(tmp, { recursive: true, force: true }); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
process.exit(failed ? 1 : 0);
