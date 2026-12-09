/**
 * Medical A — the four clinical gaps closed in this batch.
 *
 *   HM7-15 BillableItems   — the tariff list, and billing an encounter from it, once per tariff.
 *   HM7-20 NurseNotes      — shift notes from a template and the shift handover.
 *   HM7-13 Pharmacy        — pharmacist verification before a controlled drug is dispensed, and the register.
 *   HM7-08/09 Laboratory   — a specimen is received or rejected, and a rejection is recorded with its reason.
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
  catch (err) { failed++; if (process.env.VH_TRACE) console.error(err.stack); results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-medical-a-'));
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
const physician = await as('physician');
const nurse = await as('nurse');
const billing = await as('billing');
const labTech = await as('lab');
const pharmacist = await as('pharmacist');

const pat = db.prepare('select id, mrn from patient order by id limit 1').get();
const enc = db.prepare('select id, patient_id from encounter where patient_id = ? order by id limit 1').get(pat.id);
if (!enc) throw new Error('the seeded database has no encounter to work with');

/* ------------------------------------------------------------------ HM7-15 tariffs */

await check('the price list is readable and carries prices', async () => {
  const r = await billing.get('/api/tariffs');
  eq(r.status, 200, 'tariffs');
  assert(r.body.length >= 4, `expected a populated price list, got ${r.body.length}`);
  const consult = r.body.find((t) => t.code === 'ED-CONSULT');
  assert(consult && consult.unit_cents > 0, 'each tariff carries a price');
  return `${r.body.length} tariffs · ED-CONSULT ${consult.unit_cents}c`;
});

await check('an encounter is billed from the tariff list, and cannot be billed twice for the same item', async () => {
  const first = await billing.post(`/api/encounters/${enc.id}/invoice`,
    { items: [{ code: 'ED-CONSULT' }, { code: 'LAB-CBC', qty: 2 }] });
  eq(first.status, 201, `invoice (${JSON.stringify(first.body).slice(0, 160)})`);
  const lines = first.body.lines;
  eq(lines.length, 2, 'two lines');
  assert(lines.every((l) => l.price_code), 'every line names the tariff it came from');
  eq(lines.find((l) => l.price_code === 'LAB-CBC').amount_cents, 7000, 'quantity multiplies the tariff');
  eq(first.body.total_cents, 15000 + 7000, 'the total is the sum of the tariff lines');

  const again = await billing.post(`/api/encounters/${enc.id}/invoice`, { items: [{ code: 'ED-CONSULT' }] });
  eq(again.status, 409, 'a second invoice for the same tariff is refused');
  eq(again.body.error, 'already_billed', 'and says why');
  return `${first.body.number} · ${lines.length} lines · ${first.body.total_cents}c`;
});

await check('billing an unknown tariff is refused rather than priced at zero', async () => {
  const r = await billing.post(`/api/encounters/${enc.id}/invoice`, { items: [{ code: 'NO-SUCH-ITEM' }] });
  eq(r.status, 400, 'unknown tariff');
  eq(r.body.error, 'unknown_tariff', 'named');
  return 'refused: unknown_tariff';
});


/* ------------------------------------------------------------------ HM7-20 nursing */

await check('nursing templates are supplied, and a note needs a shift and a body', async () => {
  const t = await nurse.get('/api/nursing/templates');
  eq(t.status, 200, 'templates');
  assert(t.body.length >= 3, 'the shift assessment, wound care and handover skeletons');

  const noShift = await nurse.post('/api/nursing/notes', { encounterId: enc.id, body: 'Observed.' });
  eq(noShift.status, 400, 'a note without a shift is refused');
  eq(noShift.body.error, 'shift_required', 'named');

  const noBody = await nurse.post('/api/nursing/notes', { encounterId: enc.id, shift: 'night', body: '  ' });
  eq(noBody.status, 400, 'an empty note is refused');

  const badTemplate = await nurse.post('/api/nursing/notes',
    { encounterId: enc.id, shift: 'night', body: 'Observed.', templateCode: 'nope' });
  eq(badTemplate.status, 400, 'an unknown template is refused');
  eq(badTemplate.body.error, 'unknown_template', 'named');
  return t.body.map((x) => x.code).join(', ');
});

await check('a shift note is recorded with its author, cannot be rewritten, and is listed for the encounter', async () => {
  const r = await nurse.post('/api/nursing/notes', {
    encounterId: enc.id, shift: 'night', templateCode: 'shift-assessment',
    body: 'General: settled. Pain: 2/10. Mobility: assisted. Skin: intact. Output: 400ml.',
  });
  eq(r.status, 201, `note (${JSON.stringify(r.body).slice(0, 160)})`);
  assert(r.body.author, 'the author is recorded');
  eq(r.body.shift, 'night', 'the shift is recorded');
  eq(r.body.patient_id, enc.patient_id, 'the note belongs to the encounter patient');

  // the record is evidence: a correction is a new note, not an edit
  let blocked = false;
  try { db.prepare('update nursing_note set body = ? where id = ?').run('rewritten', r.body.id); }
  catch { blocked = true; }
  assert(blocked, 'the table refuses a rewrite');

  const list = await nurse.get(`/api/nursing/notes?encounterId=${enc.id}`);
  eq(list.status, 200, 'notes');
  assert(list.body.some((n) => n.id === r.body.id), 'the note is on the encounter record');
  return `note ${r.body.id} · ${r.body.author}`;
});

await check('a handover is recorded against the ward and listed for it', async () => {
  const w = db.prepare('select id, name from ward order by id limit 1').get();
  const noSummary = await nurse.post('/api/nursing/handover', { wardId: w.id, shift: 'night' });
  eq(noSummary.status, 400, 'a handover without a summary is refused');

  const r = await nurse.post('/api/nursing/handover', {
    wardId: w.id, shift: 'night',
    summary: 'Bay 2 settled; one patient awaiting a repeat potassium.',
    openItems: 'Repeat K+ at 06:00; physiotherapy review.',
  });
  eq(r.status, 201, `handover (${JSON.stringify(r.body).slice(0, 120)})`);
  const list = await nurse.get(`/api/nursing/handover?wardId=${w.id}`);
  assert(list.body.some((h) => h.id === r.body.id), 'the handover is on the ward board');
  let blocked = false;
  try { db.prepare('update handover set summary = ? where id = ?').run('rewritten', r.body.id); }
  catch { blocked = true; }
  assert(blocked, 'handover is append-only');
  return `handover ${r.body.id} · ${w.name}`;
});

/* ------------------------------------------------------------------ HM7-13 pharmacy */

const physicianUser = app.credentials.find((c) => c.role === 'physician');
const physicianId = db.prepare('select id from app_user where username = ?').get(physicianUser.username)?.id ?? null;
if (!physicianId) throw new Error('the seeded database has no physician account');

/** Stage a prescription for a given drug and hand the pharmacy some stock. */
function stage(drug, units, controlled) {
  const unit = controlled ? 'AMPOULE' : 'TABLET';
  const step = (label, fn) => { try { return fn(); } catch (err) { throw new Error(`${label}: ${err.message}`); } };
  step('drug', () => db.prepare(`insert or ignore into drug_catalogue (code, name, form, strength, route, default_dose,
        default_freq, is_controlled, is_active, dispense_unit)
        values (?, ?, 'tablet', '10mg', 'PO', '1 tab', 'daily', ?, 1, ?)`)
    .run(drug, `${drug} test drug`, controlled ? 1 : 0, unit));
  // the on-hand figure the pharmacy reads is stock_item; the batch is what FEFO actually draws from
  step('stock', () => {
    db.prepare('insert into stock_batch (drug_code, lot, expires_on, qty, unit_cost_cents) values (?, ?, ?, 50, 100)')
      .run(drug, `LOT-${drug}-${Date.now()}`, '2030-01-01');
    db.prepare(`insert into stock_item (drug_code, on_hand, updated_at) values (?, 50, ?)
                on conflict(drug_code) do update set on_hand = on_hand + 50`).run(drug, new Date().toISOString());
  });
  return step('prescription', () => {
    const rx = db.prepare(`insert into prescription (encounter_id, patient_id, drug_code, dose, route, frequency,
                           quantity_units, dispense_unit, prescribed_by) values (?, ?, ?, '1', 'PO', 'daily', ?, ?, ?)`)
      .run(enc.id, enc.patient_id, drug, units, unit, physicianId);
    return Number(rx.lastInsertRowid);
  });
}

const morph = stage('MORPH-10', 5, true);

await check('a controlled drug cannot be dispensed before a pharmacist verifies it', async () => {
  const stockBefore = db.prepare("select coalesce(sum(qty),0) q from stock_batch where drug_code = 'MORPH-10'").get().q;
  const r = await nurse.post(`/api/prescriptions/${morph}/dispense`, { units: 1 });
  eq(r.status, 409, 'dispense before verification is refused');
  eq(r.body.error, 'verification_required', 'and says why');
  const stockAfter = db.prepare("select coalesce(sum(qty),0) q from stock_batch where drug_code = 'MORPH-10'").get().q;
  eq(stockAfter, stockBefore, 'nothing left the shelf');
  return `refused: verification_required · stock unchanged at ${stockBefore}`;
});

await check('verification is recorded once, and then the dispense posts to the register', async () => {
  const v = await pharmacist.post(`/api/prescriptions/${morph}/verify`, { note: 'Indication and dose checked.' });
  eq(v.status, 200, `verify (${JSON.stringify(v.body).slice(0, 140)})`);
  assert(v.body.verified_at, 'the verification is stamped');
  const again = await pharmacist.post(`/api/prescriptions/${morph}/verify`, {});
  eq(again.status, 409, 're-verifying is refused');
  eq(again.body.error, 'already_verified', 'named');

  const d = await nurse.post(`/api/prescriptions/${morph}/dispense`, { units: 2, witnessId: null });
  eq(d.status, 200, `dispense after verification (${JSON.stringify(d.body).slice(0, 160)})`);

  const reg = await billing.get('/api/controlled-register?drug=MORPH-10');
  eq(reg.status, 200, 'register');
  const row = reg.body.find((x) => x.prescription_id === morph);
  assert(row, 'the register has the entry');
  eq(row.units, 2, 'two units dispensed');
  const onHand = db.prepare("select coalesce(sum(qty),0) q from stock_batch where drug_code = 'MORPH-10'").get().q;
  eq(row.balance_after, onHand, 'the balance struck after the dispense');
  eq(row.prescription_id, morph, 'traceable to the prescription');

  let blocked = false;
  try { db.prepare('update controlled_drug_register set units = 99 where id = ?').run(row.id); }
  catch { blocked = true; }
  assert(blocked, 'the register cannot be edited');
  return `2 units · balance ${row.balance_after} · entry ${row.id}`;
});

await check('an ordinary drug still dispenses without a verification step', async () => {
  const para = stage('PARA-500-X', 4, false);
  const d = await nurse.post(`/api/prescriptions/${para}/dispense`, { units: 1 });
  eq(d.status, 200, `plain dispense (${JSON.stringify(d.body).slice(0, 140)})`);
  const reg = await billing.get('/api/controlled-register?drug=PARA-500-X');
  eq(reg.body.length, 0, 'an ordinary drug does not enter the controlled register');
  return 'dispensed 1 · no register entry';
});

await check('the authorised roles are the ones that can do the work', async () => {
  // nursing records belong to nursing staff (and physicians): a registrar is refused
  const reg = await as('registrar');
  const refused = await reg.post('/api/nursing/notes', { encounterId: enc.id, shift: 'day', body: 'Triage note.' });
  eq(refused.status, 403, 'a registrar cannot write a nursing note');

  // the nurse writes notes but cannot release a controlled drug: verification is a pharmacist act
  const note = await nurse.post('/api/nursing/notes', { encounterId: enc.id, shift: 'day', body: 'Observed during day shift.' });
  eq(note.status, 201, 'a nurse writes the note');
  const cannotVerify = await nurse.post(`/api/prescriptions/${morph}/verify`, {});
  eq(cannotVerify.status, 403, 'a nurse cannot verify a controlled prescription');
  const handover = await nurse.post('/api/nursing/handover', { shift: 'day', summary: 'Day handover.' });
  eq(handover.status, 201, 'and records the handover');
  return 'registrar refused · nurse writes notes, cannot verify';
});

await check('cancelling an amended prescription voids the pharmacist check', async () => {
  const rxId = stage('AMEND-1', 3, true);
  const v = await pharmacist.post(`/api/prescriptions/${rxId}/verify`, {});
  eq(v.status, 200, 'the original is verified');
  const cancel = await physician.post(`/api/prescriptions/${rxId}/cancel`, { reason: 'Dose amended' });
  assert([200, 201].includes(cancel.status), `cancel (${JSON.stringify(cancel.body).slice(0, 120)})`);
  const row = db.prepare('select verified_at, verified_by, status from prescription where id = ?').get(rxId);
  eq(row.verified_at, null, 'the verification is void');
  eq(row.verified_by, null, 'and its author is cleared');
  eq(row.status, 'cancelled', 'the prescription is cancelled');

  const replacement = stage('AMEND-2', 3, true);
  const blocked = await nurse.post(`/api/prescriptions/${replacement}/dispense`, { units: 1 });
  eq(blocked.status, 409, 'the replacement starts unverified');
  eq(blocked.body.error, 'verification_required', 'and must be checked again');
  return 'verification does not survive an amendment';
});


await check('only the pharmacist role releases a controlled drug', async () => {
  const mgr = await as('admin');
  const rxId = stage('AUTHZ-1', 2, true);
  const refused = await mgr.post(`/api/prescriptions/${rxId}/verify`, {});
  eq(refused.status, 403, 'a manager holding stock.manage cannot verify');
  const byNurse = await nurse.post(`/api/prescriptions/${rxId}/verify`, {});
  eq(byNurse.status, 403, 'nor can a nurse');
  const byDoctor = await physician.post(`/api/prescriptions/${rxId}/verify`, {});
  eq(byDoctor.status, 403, 'a physician cannot release it either');
  const byPharmacist = await pharmacist.post(`/api/prescriptions/${rxId}/verify`, {});
  eq(byPharmacist.status, 200, 'the pharmacist can');
  return 'only the pharmacist releases a controlled drug';
});

/* ------------------------------------------------------------------ HM7-08/09 laboratory */

await check('a specimen is rejected with its reason recorded, and the worklist shows it', async () => {
  const order = await physician.post(`/api/encounters/${enc.id}/orders`,
    { kind: 'lab', code: 'LOCAL SPEC', label: 'Specimen workflow check' });
  eq(order.status, 201, `order (${JSON.stringify(order.body).slice(0, 140)})`);
  const orderId = order.body.id;

  const collected = await nurse.post(`/api/orders/${orderId}/collect`, { container: 'serum' });
  assert([200, 201].includes(collected.status), `collect (${JSON.stringify(collected.body).slice(0, 140)})`);
  const specimenId = collected.body.specimen?.id ?? collected.body.id;

  const noReason = await labTech.post(`/api/specimens/${specimenId}/events`, { kind: 'rejected' });
  eq(noReason.status, 400, 'a rejection without a reason is refused');
  eq(noReason.body.error, 'reason_required', 'named');

  const rejected = await labTech.post(`/api/specimens/${specimenId}/events`,
    { kind: 'rejected', note: 'Haemolysed on arrival.' });
  assert([200, 201].includes(rejected.status), `reject (${JSON.stringify(rejected.body).slice(0, 160)})`);
  eq(rejected.body.status, 'rejected', 'the specimen is rejected');
  const row = db.prepare('select status, reject_reason from specimen where id = ?').get(specimenId);
  eq(row.reject_reason, 'Haemolysed on arrival.', 'the reason is kept on the specimen');

  const events = await labTech.get(`/api/specimens/${specimenId}/events`);
  eq(events.body.at(-1).kind, 'rejected', 'the trail ends with the rejection');

  const worklist = await labTech.get('/api/lab/worklist?kind=lab&specimenStatus=rejected');
  assert(worklist.body.some((o) => o.specimen_id === specimenId), 'the rejected specimen is on the rejected worklist');
  return `specimen ${specimenId} rejected · ${row.reject_reason}`;
});

/* ------------------------------------------------------------------ report */

const passed = results.length - failed;
console.log(`\nmedical A suite: ${passed}/${results.length} passed`);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? ` — ${r.detail}` : ` — ${r.detail}`}`);
if (failed) console.log(`\n${failed} failing`);
try { await app.server.close?.(); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
try { await app.close?.(); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
try { await mock.close?.(); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
try { await fs.rm(tmp, { recursive: true, force: true }); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
process.exit(failed ? 1 : 0);
