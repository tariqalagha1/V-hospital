/**
 * Medical B — opening stock, drug tariffs, and the front-desk queue.
 *
 *   HM7-31 InitialStock — opening quantities stated once, into an empty shelf, with their cost.
 *   HM7-14 BillableDrugs — a drug on the price list is billed from it, once per dispense.
 *   HM7-19 Checkins      — an arrival, its queue number, its transitions and the waiting time they produce.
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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-medical-b-'));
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
const admin = await as('admin');
const registrar = await as('registrar');
const billing = await as('billing');

const enc = db.prepare('select id, patient_id from encounter order by id limit 1').get();
if (!enc) throw new Error('the seeded database has no encounter');

const drug = `OPEN-${Date.now() % 100000}`;
db.prepare(`insert into drug_catalogue (code, name, form, strength, route, default_dose, default_freq, is_controlled,
            is_active, dispense_unit) values (?, ?, 'tablet', '5mg', 'PO', '1', 'daily', 0, 1, 'TABLET')`)
  .run(drug, 'Opening Stock Test Drug');

/* ------------------------------------------------------------------ HM7-31 opening stock */

await check('opening stock is refused where the shelf already holds stock', async () => {
  const existing = db.prepare('select drug_code from stock_batch where qty > 0 limit 1').get();
  assert(existing, 'the seeded database has stock');
  const r = await physician.post('/api/stock/opening',
    { lines: [{ drugCode: existing.drug_code, lot: 'OPEN-X', expiresOn: '2030-01-01', qty: 5, unitCostCents: 100 }] });
  eq(r.status, 409, 'refused');
  eq(r.body.error, 'opening_not_empty', 'named');
  assert(r.body.message.includes(existing.drug_code), 'the drug is named');
  return `refused: ${r.body.message}`;
});

await check('opening stock is accepted into an empty shelf, with its cost, once', async () => {
  const r = await physician.post('/api/stock/opening', {
    location: 'Main pharmacy',
    lines: [
      { drugCode: drug, lot: 'LOT-A', expiresOn: '2030-06-30', qty: 10, unitCostCents: 250 },
      { drugCode: drug, lot: 'LOT-B', expiresOn: '2031-06-30', qty: 5, unitCostCents: 300 },
    ],
  });
  eq(r.status, 201, `opening (${JSON.stringify(r.body).slice(0, 160)})`);
  eq(r.body.lines, 2, 'two lots');
  eq(r.body.totalCostCents, 10 * 250 + 5 * 300, 'the cost of what was opened');

  const batches = db.prepare('select lot, qty, unit_cost_cents from stock_batch where drug_code = ? order by lot').all(drug);
  eq(batches.length, 2, 'two batches exist');
  eq(batches[0].qty, 10, 'the first lot quantity');
  eq(batches[1].unit_cost_cents, 300, 'the second lot cost');
  eq(db.prepare('select on_hand from stock_item where drug_code = ?').get(drug).on_hand, 15, 'on hand is the sum');

  const again = await physician.post('/api/stock/opening',
    { lines: [{ drugCode: drug, lot: 'LOT-C', expiresOn: '2032-01-01', qty: 1, unitCostCents: 100 }] });
  eq(again.status, 409, 'a second opening for the same drug is refused');
  return `2 lots · 15 units · ${r.body.totalCostCents}c`;
});

await check('opening stock is a statement, not a record that can be edited', async () => {
  const row = db.prepare('select id from stock_opening order by id limit 1').get();
  let updateBlocked = false;
  try { db.prepare('update stock_opening set qty = 999 where id = ?').run(row.id); } catch { updateBlocked = true; }
  assert(updateBlocked, 'an opening row cannot be rewritten');
  let deleteBlocked = false;
  try { db.prepare('delete from stock_opening where id = ?').run(row.id); } catch { deleteBlocked = true; }
  assert(deleteBlocked, 'and cannot be deleted');
  return 'append-only';
});


await check('opening stock validates its lines', async () => {
  const bad = await physician.post('/api/stock/opening', { lines: [] });
  eq(bad.status, 400, 'empty opening refused');
  const unknown = await physician.post('/api/stock/opening',
    { lines: [{ drugCode: 'NOPE-1', lot: 'L', qty: 1, unitCostCents: 1 }] });
  eq(unknown.status, 400, 'unknown drug refused');
  eq(unknown.body.error, 'unknown_drug', 'named');
  const badQty = await physician.post('/api/stock/opening',
    { lines: [{ drugCode: drug, lot: 'LOT-Z', qty: 0, unitCostCents: 1 }] });
  eq(badQty.status, 400, 'zero quantity refused');
  return 'validated';
});

/* ------------------------------------------------------------------ HM7-14 drug tariffs */

await check('a drug is put on the price list, and the price is the operator\'s, not invented', async () => {
  const r = await admin.post('/api/tariffs', { code: drug, description: 'Opening Stock Test Drug 5mg', kind: 'drug', unitCents: 400 });
  eq(r.status, 200, `tariff (${JSON.stringify(r.body).slice(0, 160)})`);
  eq(r.body.unit_cents, 400, 'the stated price');
  eq(r.body.kind, 'drug', 'it is a drug tariff');

  const list = await billing.get('/api/tariffs?kind=drug');
  assert(list.body.some((t) => t.code === drug && t.unit_cents === 400), 'it is on the drug price list');

  const badKind = await admin.post('/api/tariffs', { code: 'X-1', kind: 'invented', unitCents: 1 });
  eq(badKind.status, 400, 'an unknown kind is refused');
  const badPrice = await admin.post('/api/tariffs', { code: 'X-2', kind: 'service', unitCents: -1 });
  eq(badPrice.status, 400, 'a negative price is refused');

  const moved = await admin.post('/api/tariffs', { code: drug, description: 'Opening Stock Test Drug 5mg', kind: 'drug', unitCents: 450 });
  eq(moved.body.unit_cents, 450, 'the price can be moved');
  eq(db.prepare('select count(*) as n from price_item where code = ?').get(drug).n, 1, 'and it is one row, not two');
  return `drug tariff ${drug} at 450c`;
});

await check('a dispensed drug is billed from its tariff exactly once', async () => {
  const rx = await physician.post(`/api/encounters/${enc.id}/prescriptions`,
    { drugCode: drug, dose: '1', route: 'PO', frequency: 'daily', quantityUnits: 4 });
  eq(rx.status, 201, `prescribe (${JSON.stringify(rx.body).slice(0, 140)})`);
  const rxId = rx.body.prescription.id;

  const dispensed = await nurse.post(`/api/prescriptions/${rxId}/dispense`, { units: 2 });
  assert([200, 201].includes(dispensed.status), `dispense (${JSON.stringify(dispensed.body).slice(0, 160)})`);

  const invoice = db.prepare('select id from invoice where encounter_id = ?').get(enc.id);
  assert(invoice, 'the dispense produced an invoice');
  const lines = db.prepare("select * from invoice_line where invoice_id = ? and kind = 'drug' and price_code = ?")
    .all(invoice.id, drug);
  eq(lines.length, 1, 'one line for this dispense');
  eq(lines[0].unit_cents, 450, 'priced from the tariff');
  eq(lines[0].amount_cents, 900, 'two units at the tariff');

  // reconciling again must not add a second line for the same dispense
  await billing.post(`/api/invoices/${invoice.id}/reconcile`, {}).catch(() => {});
  const after = db.prepare("select count(*) as n from invoice_line where invoice_id = ? and kind = 'drug' and price_code = ?")
    .get(invoice.id, drug).n;
  eq(after, 1, 'still one line after a second reconcile');
  return `2 units × 450c = ${lines[0].amount_cents}c, billed once`;
});


await check('a drug can be added to the catalogue, once', async () => {
  const code = 'NEW-' + (Date.now() % 100000);
  const r = await physician.post('/api/drugs', { code, name: 'New Item', form: 'tablet', dispenseUnit: 'TABLET' });
  eq(r.status, 201, `create (${JSON.stringify(r.body).slice(0, 140)})`);
  eq(r.body.code, code, 'the code is kept');
  eq(r.body.is_controlled, 0, 'not controlled by default');

  const dup = await physician.post('/api/drugs', { code, name: 'Again' });
  eq(dup.status, 409, 'a duplicate code is refused');
  eq(dup.body.error, 'drug_exists', 'named');

  const badUnit = await physician.post('/api/drugs', { code: code + 'B', name: 'Bad unit', dispenseUnit: 'BUCKET' });
  eq(badUnit.status, 400, 'an unknown dispense unit is refused');
  return `${code} created · duplicate and bad unit refused`;
});

/* ------------------------------------------------------------------ HM7-19 check-ins */

let checkinId = null;

await check('a patient is checked in with a queue number for the day', async () => {
  const r = await registrar.post('/api/checkins', { encounterId: enc.id, room: 'Bay 1' });
  eq(r.status, 201, `arrive (${JSON.stringify(r.body).slice(0, 160)})`);
  assert(/^Q-\d{8}-\d{3}$/.test(r.body.queue_no), `queue number looks like the paper one (${r.body.queue_no})`);
  eq(r.body.status, 'waiting', 'waiting on arrival');
  eq(r.body.patient_id, enc.patient_id, 'the encounter patient');
  checkinId = r.body.id;

  const again = await registrar.post('/api/checkins', { encounterId: enc.id });
  eq(again.status, 409, 'the same encounter cannot queue twice at once');
  eq(again.body.error, 'already_checked_in', 'named');
  return `${r.body.queue_no} · waiting`;
});

await check('the queue moves through its states, and refuses to skip them', async () => {
  const skip = await registrar.post(`/api/checkins/${checkinId}/close`, {});
  eq(skip.status, 409, 'closing a waiting patient is refused');
  eq(skip.body.error, 'bad_transition', 'named');

  const called = await registrar.post(`/api/checkins/${checkinId}/call`, {});
  eq(called.body.status, 'called', 'called');
  assert(called.body.called_at, 'the call is timestamped');

  const seen = await registrar.post(`/api/checkins/${checkinId}/start`, {});
  eq(seen.body.status, 'in_consultation', 'in consultation');
  assert(seen.body.seen_at, 'the consultation start is timestamped');

  const closed = await registrar.post(`/api/checkins/${checkinId}/close`, {});
  eq(closed.body.status, 'done', 'done');
  assert(closed.body.closed_at, 'and closed with a time');

  const after = await registrar.post(`/api/checkins/${checkinId}/call`, {});
  eq(after.status, 409, 'a finished check-in cannot be called again');
  return 'waiting → called → in consultation → done';
});

await check('the board lists the day, and the waiting time is derived from the stamps', async () => {
  const list = await registrar.get('/api/checkins?status=done');
  assert(list.body.some((c) => c.id === checkinId), 'the finished visit is on the done list');
  const times = await registrar.get('/api/checkins?times=today');
  eq(times.status, 200, 'times');
  const row = times.body.find((t) => t.id === checkinId);
  assert(row, 'the visit is in today\'s times');
  assert(row.waitMinutes !== null && row.waitMinutes >= 0, 'a wait was measured');
  assert(row.consultationMinutes !== null, 'and a consultation length');
  return `waited ${row.waitMinutes} min · consultation ${row.consultationMinutes} min`;
});

await check('a check-in is part of the day and is not deleted', async () => {
  let blocked = false;
  try { db.prepare('delete from checkin where id = ?').run(checkinId); } catch { blocked = true; }
  assert(blocked, 'deleting a check-in is refused');
  return 'not deletable';
});


await check('depleting the opening stock does not make a second opening legal', async () => {
  const dry = `DRY-${Date.now() % 100000}`;
  db.prepare(`insert into drug_catalogue (code, name, form, strength, route, default_dose, default_freq, is_controlled,
              is_active, dispense_unit) values (?, 'Depletion Test', 'tablet', '5mg', 'PO', '1', 'daily', 0, 1, 'TABLET')`).run(dry);
  const opened = await physician.post('/api/stock/opening',
    { lines: [{ drugCode: dry, lot: 'DRY-1', expiresOn: '2030-01-01', qty: 3, unitCostCents: 100 }] });
  eq(opened.status, 201, `open (${JSON.stringify(opened.body).slice(0, 120)})`);

  const rx = await physician.post(`/api/encounters/${enc.id}/prescriptions`,
    { drugCode: dry, dose: '1', route: 'PO', frequency: 'daily', quantityUnits: 3 });
  assert([200, 201].includes(rx.status), 'prescribe the opened stock');
  const drained = await nurse.post(`/api/prescriptions/${rx.body.prescription.id}/dispense`, { units: 3 });
  assert([200, 201].includes(drained.status), `drain (${JSON.stringify(drained.body).slice(0, 140)})`);
  eq(db.prepare('select coalesce(sum(qty),0) as q from stock_batch where drug_code = ?').get(dry).q, 0, 'the shelf is empty');

  const again = await physician.post('/api/stock/opening',
    { lines: [{ drugCode: dry, lot: 'DRY-2', expiresOn: '2031-01-01', qty: 5, unitCostCents: 100 }] });
  eq(again.status, 409, `a second opening is refused (${JSON.stringify(again.body).slice(0, 160)})`);
  eq(again.body.error, 'opening_not_empty', 'named');
  return `refused at zero on hand: ${again.body.message}`;
});

/* ------------------------------------------------------------------ report */

const passed = results.length - failed;
console.log(`\nmedical B suite: ${passed}/${results.length} passed`);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? ` — ${r.detail}` : ` — ${r.detail}`}`);
if (failed) console.log(`
${failed} failing`);
// teardown must not decide the verdict: on Windows a database handle stays briefly busy, and an unhandled
// EBUSY here once turned an 11/11 run into exit 1
try { await app.server.close?.(); } catch { /* already closed */ }
try { await app.close?.(); } catch { /* already closed */ }
try { await mock.close?.(); } catch { /* already closed */ }
try { await fs.rm(tmp, { recursive: true, force: true })
  .catch((err) => console.warn(`WARN teardown: ${err?.code ?? err?.message}`)); } catch { /* handle still open */ }
process.exit(failed ? 1 : 0);
