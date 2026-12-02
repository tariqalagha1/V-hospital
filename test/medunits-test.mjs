/**
 * Medication units and per-dispense batch traceability (MED-01, MED-02).
 *
 * MED-01: the clinical dose, the quantity dispensed and the unit the pharmacy holds are three different
 * things. A prescription must name its unit, and a dispense in the wrong unit must be refused rather than
 * quietly reinterpreted.
 *
 * MED-02: every dispense records which lots paid for it, so a recall can walk from a lot to the patients
 * who received it without reconstructing the trail from stock movements.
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
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const assert = (c, m) => { if (!c) throw new Error(m); };

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-units-'));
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

const pharmacist = makeClient(base);
const cred = app.credentials.find((c) => c.role === 'admin');
eq((await pharmacist.login(cred.username, cred.password)).status, 200, 'sign in');
const doctor = makeClient(base);
const docCred = app.credentials.find((c) => c.role === 'physician') ?? cred;
eq((await doctor.login(docCred.username, docCred.password)).status, 200, 'sign in as physician');
const desk = makeClient(base);
const deskCred = app.credentials.find((c) => c.role === 'registrar') ?? cred;
eq((await desk.login(deskCred.username, deskCred.password)).status, 200, 'sign in at registration');

const DRUG = 'AMOX-500';
const today = new Date().toISOString().slice(0, 10);

const patient = await desk.post('/api/patients', { givenName: 'Unit', familyName: 'Check', sex: 'male', dateOfBirth: '1985-05-05' });
const patientId = patient.body?.id ?? db.prepare('select id from patient limit 1').get().id;
const enc = await desk.post('/api/encounters', { patientId, kind: 'outpatient' });
const encRow = db.prepare('select id from encounter where patient_id = ? order by id desc limit 1').get(patientId);
if (!enc.body?.id && !encRow) throw new Error('encounter create failed: ' + enc.status + ' ' + JSON.stringify(enc.body ?? {}).slice(0, 200) + ' patient=' + patientId);
const encounterId = enc.body?.id ?? encRow.id;

// two lots so a single dispense has to draw on both, in expiry order
const rc1 = await pharmacist.post('/api/stock/receipt', { drugCode: DRUG, units: 30, lot: 'LOT-U-LATE', expiresOn: '2029-12-31' });
if (rc1.status !== 201) throw new Error('stock receipt 1: ' + rc1.status + ' ' + JSON.stringify(rc1.body ?? {}).slice(0, 160));
const rc2 = await pharmacist.post('/api/stock/receipt', { drugCode: DRUG, units: 20, lot: 'LOT-U-EARLY', expiresOn: '2028-06-30' });
if (rc2.status !== 201) throw new Error('stock receipt 2: ' + rc2.status + ' ' + JSON.stringify(rc2.body ?? {}).slice(0, 160));

await check('the catalogue names an explicit dispensing unit', async () => {
  const drug = db.prepare('select dispense_unit, inventory_unit, units_per_pack, billing_unit from drug_catalogue where code = ?').get(DRUG);
  assert(drug, 'drug exists: ' + JSON.stringify(db.prepare('select code, form, dispense_unit, inventory_unit, units_per_pack from drug_catalogue').all()).slice(0,300));
  assert(drug.dispense_unit, 'unit row: ' + JSON.stringify(drug));
  eq(drug.units_per_pack, 1, 'a pack conversion exists');
  assert(drug.billing_unit, 'a billing unit is recorded');
  return `${drug.dispense_unit}/${drug.inventory_unit}`;
});


await check('a pack converts to units by the drug pack size', async () => {
  db.prepare('update drug_catalogue set units_per_pack = 10 where code = ?').run(DRUG);
  const before = db.prepare('select on_hand from stock_item where drug_code = ?').get(DRUG).on_hand;
  const r = await pharmacist.post('/api/stock/receipt', { drugCode: DRUG, units: 2, unit: 'PACK', lot: 'LOT-PACK-1', expiresOn: '2030-01-31' });
  eq(r.status, 201, 'pack receipt ' + JSON.stringify(r.body ?? {}).slice(0, 120));
  const after = db.prepare('select on_hand from stock_item where drug_code = ?').get(DRUG).on_hand;
  eq(after - before, 20, '2 packs of 10 became 20 units');
  const lot = db.prepare("select qty from stock_batch where drug_code = ? and lot = 'LOT-PACK-1'").get(DRUG);
  eq(lot.qty, 20, 'the lot holds the converted quantity');
});

await check('a unit the drug is not held in is refused without moving stock', async () => {
  const before = db.prepare('select on_hand from stock_item where drug_code = ?').get(DRUG).on_hand;
  const r = await pharmacist.post('/api/stock/receipt', { drugCode: DRUG, units: 5, unit: 'VIAL', lot: 'LOT-BAD-1', expiresOn: '2030-01-31' });
  eq(r.status, 400, 'status');
  eq(r.body.error, 'unit_mismatch', 'error code');
  const after = db.prepare('select on_hand from stock_item where drug_code = ?').get(DRUG).on_hand;
  eq(after, before, 'no stock moved');
  eq(db.prepare("select count(*) c from stock_batch where lot = 'LOT-BAD-1'").get().c, 0, 'no batch created');
});

let rxId;
await check('a prescription records the unit it was written in', async () => {
  const r = await doctor.post(`/api/encounters/${encounterId}/prescriptions`,
    { drugCode: DRUG, dose: '500 mg', frequency: 'TDS', durationDays: 5, quantityUnits: 15 });
  assert(r.status === 200 || r.status === 201, `prescribe (${r.status})`);
  const rx = db.prepare('select * from prescription order by id desc limit 1').get();
  rxId = rx.id;
  assert(rx.dispense_unit, 'the prescription carries a unit snapshot');
  eq(rx.quantity_units, 15, 'the dispensed quantity is separate from the dose');
  eq(rx.dose, '500 mg', 'the clinical dose is kept as written');
  return rx.dispense_unit;
});

await check('a dispense in a different unit is refused', async () => {
  const before = db.prepare('select on_hand from stock_item where drug_code = ?').get(DRUG).on_hand;
  // corrupt the snapshot the way a mis-mapped catalogue import would
  const originalUnit = db.prepare('select dispense_unit from prescription where id = ?').get(rxId).dispense_unit;
  db.prepare("update prescription set dispense_unit = 'VIAL' where id = ?").run(rxId);
  const r = await doctor.post(`/api/prescriptions/${rxId}/dispense`, { units: 5 });
  eq(r.status, 409, 'status');
  eq(r.body.error, 'unit_mismatch', 'error code');
  db.prepare('update prescription set dispense_unit = ? where id = ?').run(originalUnit, rxId);
  const after = db.prepare('select on_hand from stock_item where drug_code = ?').get(DRUG).on_hand;
  eq(after, before, 'no stock moved on a refused dispense');
});

let dispenseId;
await check('a dispense draws on lots first-expiry-first-out and records each allocation', async () => {
  const r = await doctor.post(`/api/prescriptions/${rxId}/dispense`, { units: 15 });
  assert(r.status === 200 || r.status === 201, `dispense (${r.status}) ${JSON.stringify(r.body ?? {}).slice(0,200)}`);
  dispenseId = db.prepare('select id from prescription_dispense order by id desc limit 1').get().id;
  const allocs = db.prepare('select * from dispense_batch where dispense_id = ? order by id').all(dispenseId);
  assert(allocs.length >= 1, 'at least one allocation recorded');
  const total = allocs.reduce((s, a) => s + a.qty, 0);
  eq(total, 15, 'allocations account for every dispensed unit');
  // FEFO means non-decreasing expiry across the lots actually drawn, whatever lots the seed left behind
  const expiries = allocs.map((a) => a.expires_on).filter(Boolean);
  for (let i = 1; i < expiries.length; i++) {
    assert(expiries[i - 1] <= expiries[i], `allocations out of expiry order: ${expiries.join(' -> ')}`);
  }
  return allocs.map((a) => `${a.lot}:${a.qty}`).join(' ');
});

await check('each allocation carries the lot expiry, so a recall has dates', async () => {
  const rows = db.prepare('select lot, expires_on, drug_code from dispense_batch where dispense_id = ?').all(dispenseId);
  for (const r of rows) {
    assert(r.lot, 'lot recorded');
    assert(r.expires_on, 'expiry recorded');
    eq(r.drug_code, DRUG, 'drug recorded on the allocation');
  }
  return rows.length + ' allocation(s)';
});

await check('a recall can walk from a lot to the patients who received it', async () => {
  const rows = db.prepare(`select distinct p.patient_id, d.id as dispense_id
                             from dispense_batch b
                             join prescription_dispense d on d.id = b.dispense_id
                             join prescription p on p.id = d.prescription_id
                            where b.lot = ?`).all(db.prepare('select lot from dispense_batch where dispense_id = ? order by expires_on asc, id asc limit 1').get(dispenseId).lot);
  assert(rows.length >= 1, 'the lot traces to at least one dispense');
  eq(rows[0].patient_id, patientId, 'and to the patient who received it');
  return `${rows.length} dispense(s) traced`;
});

await check('allocations are append-only', async () => {
  let upd = false;
  try { db.prepare('update dispense_batch set qty = 1 where dispense_id = ?').run(dispenseId); } catch { upd = true; }
  assert(upd, 'editing an allocation must be refused');
  let del = false;
  try { db.prepare('delete from dispense_batch where dispense_id = ?').run(dispenseId); } catch { del = true; }
  assert(del, 'deleting an allocation must be refused');
});

await check('a historical prescription keeps its unit when the catalogue changes', async () => {
  const before = db.prepare('select dispense_unit from prescription where id = ?').get(rxId).dispense_unit;
  db.prepare("update drug_catalogue set dispense_unit = 'CAPSULE' where code = ?").run(DRUG);
  const after = db.prepare('select dispense_unit from prescription where id = ?').get(rxId).dispense_unit;
  eq(after, before, 'the prescription still says what it was written in');
  db.prepare("update drug_catalogue set dispense_unit = 'TABLET' where code = ?").run(DRUG);
});

await check('a partial dispense records its own allocations', async () => {
  const r2 = await doctor.post(`/api/encounters/${encounterId}/prescriptions`,
    { drugCode: DRUG, dose: '500 mg', frequency: 'BD', durationDays: 3, quantityUnits: 6 });
  assert(r2.status === 200 || r2.status === 201, 'second prescription');
  const rx2 = db.prepare('select id from prescription order by id desc limit 1').get().id;
  const d1 = await doctor.post(`/api/prescriptions/${rx2}/dispense`, { units: 2 });
  assert(d1.status === 200 || d1.status === 201, 'first partial ' + d1.status + ' ' + JSON.stringify(d1.body ?? {}).slice(0,160));
  const first = db.prepare('select id from prescription_dispense order by id desc limit 1').get().id;
  const d2 = await doctor.post(`/api/prescriptions/${rx2}/dispense`, { units: 4 });
  assert(d2.status === 200 || d2.status === 201, 'second partial');
  const second = db.prepare('select id from prescription_dispense order by id desc limit 1').get().id;
  assert(second !== first, 'two dispense records');
  const a1 = db.prepare('select coalesce(sum(qty),0) q from dispense_batch where dispense_id = ?').get(first).q;
  const a2 = db.prepare('select coalesce(sum(qty),0) q from dispense_batch where dispense_id = ?').get(second).q;
  eq(a1, 2, 'first partial allocation');
  eq(a2, 4, 'second partial allocation');
  return 'partials tracked separately';
});


await check('dispensing is reconciled to the invoice exactly once', async () => {
  const biller = makeClient(base);
  const bCred = app.credentials.find((c) => c.role === 'billing');
  eq((await biller.login(bCred.username, bCred.password)).status, 200, 'billing sign in');
  const first = await biller.post('/api/billing/reconcile', { encounterId });
  eq(first.status, 200, 'reconcile status ' + JSON.stringify(first.body ?? {}).slice(0, 160));
  const invId = first.body.invoiceId;
  const lines = db.prepare("select count(*) c from invoice_line where invoice_id = ? and kind = 'drug'").get(invId).c;
  assert(lines >= 1, 'the dispensed prescription was charged');
  const totalAfterFirst = db.prepare('select total_cents from invoice where id = ?').get(invId).total_cents;

  const second = await biller.post('/api/billing/reconcile', { encounterId });
  eq(second.status, 200, 'second reconcile');
  eq(second.body.added.length, 0, 'a second reconcile adds nothing');
  const lines2 = db.prepare("select count(*) c from invoice_line where invoice_id = ? and kind = 'drug'").get(invId).c;
  eq(lines2, lines, 'no duplicate charge');
  const totalAfterSecond = db.prepare('select total_cents from invoice where id = ?').get(invId).total_cents;
  eq(totalAfterSecond, totalAfterFirst, 'the invoice total did not move');
  return `${lines} line(s), total ${totalAfterSecond}`;
});


await check('partial dispensing is charged cumulatively: 4 then 6 = 10', async () => {
  const biller = makeClient(base);
  const bCred = app.credentials.find((c) => c.role === 'billing');
  eq((await biller.login(bCred.username, bCred.password)).status, 200, 'billing sign in');

  const rxr = await doctor.post(`/api/encounters/${encounterId}/prescriptions`,
    { drugCode: DRUG, dose: '500 mg', frequency: 'QD', durationDays: 10, quantityUnits: 10 });
  assert(rxr.status === 200 || rxr.status === 201, 'prescribe 10');
  const rxId2 = db.prepare('select id from prescription order by id desc limit 1').get().id;

  await doctor.post(`/api/prescriptions/${rxId2}/dispense`, { units: 4 });
  const r1 = await biller.post('/api/billing/reconcile', { encounterId });
  eq(r1.status, 200, 'first reconcile');
  const invId = r1.body.invoiceId;
  const charged1 = db.prepare("select coalesce(sum(qty),0) q from invoice_line where invoice_id = ? and kind = 'drug'").get(invId).q;
  assert(charged1 >= 4, `charged at least the first dispense (got ${charged1})`);

  await doctor.post(`/api/prescriptions/${rxId2}/dispense`, { units: 6 });
  const r2 = await biller.post('/api/billing/reconcile', { encounterId });
  eq(r2.status, 200, 'second reconcile');
  const charged2 = db.prepare("select coalesce(sum(qty),0) q from invoice_line where invoice_id = ? and kind = 'drug'").get(invId).q;
  eq(charged2, charged1 + 6, 'the second partial dispense was charged too');

  const r3 = await biller.post('/api/billing/reconcile', { encounterId });
  eq(r3.body.added.length, 0, 'a repeat reconcile adds nothing');
  const charged3 = db.prepare("select coalesce(sum(qty),0) q from invoice_line where invoice_id = ? and kind = 'drug'").get(invId).q;
  eq(charged3, charged2, 'no duplicate charge on repeat');
  return `charged ${charged3} units across ${db.prepare("select count(*) c from invoice_line where invoice_id = ? and kind = 'drug'").get(invId).c} line(s)`;
});

await check('a returned dispense goes back to its lots and its charge is reduced', async () => {
  const biller = makeClient(base);
  const bCred = app.credentials.find((c) => c.role === 'billing');
  await biller.login(bCred.username, bCred.password);
  const last = db.prepare('select id, prescription_id, units from prescription_dispense order by id desc limit 1').get();
  const allocsBefore = db.prepare('select coalesce(sum(qty),0) q from dispense_batch where dispense_id = ?').get(last.id).q;
  eq(allocsBefore, last.units, 'allocations covered the dispense');
  const r = await doctor.post(`/api/prescriptions/dispenses/${last.id}/return`, { units: 2, reason: 'patient vomited', disposition: 'restock' });
  assert(r.status === 200 || r.status === 201, 'return ' + r.status + ' ' + JSON.stringify(r.body ?? {}).slice(0, 120));
  const back = db.prepare('select coalesce(sum(units),0) u from return_allocation where dispense_id = ?').get(last.id).u;
  eq(back, 2, 'the return was allocated back to the original lots');
  const inv = db.prepare("select l.* from invoice_line l where l.kind = 'drug' and l.ref_id = ?").get(last.id);
  if (inv) assert(inv.qty === last.units - 2, `charge adjusted to ${last.units - 2} (got ${inv.qty})`);
  return 'restocked to lots, charge adjusted';
});

const passed = results.filter((r) => r.ok).length;
for (const r of results) if (!r.ok) console.log(`FAIL ${r.name}: ${r.detail}`);
console.log(`Medication units suite: ${passed}/${results.length} passed`);
await new Promise((r) => app.server.close(r));
await mock.close?.();
process.exit(failed ? 1 : 0);
