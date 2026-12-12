/**
 * Medical I — a patient return goes back where the unit came from.
 *
 * Before this, every return restocked the main store: a ward dispense inflated MAIN and shrank the ward, and the movement
 * carried no location at all. These checks dispense from a ward allocation and insist the return lands on the same lot, at
 * the same location, at the same acquisition cost, with the main balance untouched.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from '../server/index.mjs';
import { KeyVault, VHAgent } from '../ai/src/index.mjs';
import { startMock } from '../ai/test/mock-providers.mjs';
import { makeClient } from './helpers.mjs';
import { transfer } from '../server/stock-locations.mjs';

const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-medical-i-'));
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
const client = makeClient(base);
const cred = app.credentials.find((c) => c.role === 'pharmacist');
await client.login(cred.username, cred.password);
const doc = makeClient(base);
const dcred = app.credentials.find((c) => c.role === 'physician');
await doc.login(dcred.username, dcred.password);

const S = Date.now().toString(36).toUpperCase();
const D = `RET-${S}`;
const at = () => new Date().toISOString();
const pid = Number(db.prepare(`insert into patient(mrn, given_name, family_name, date_of_birth, sex)
                               values (?, 'Rana', ?, '1988-01-01', 'female')`).run(`MRN-${S}`, `Ret${S}`).lastInsertRowid);
const encId = Number(db.prepare(`insert into encounter(patient_id, kind, status) values (?, 'outpatient', 'open')`).run(pid).lastInsertRowid);
db.prepare("insert into drug_catalogue (code, name, route, is_controlled, is_active, dispense_unit) values (?, 'Return drug', 'PO', 0, 1, 'TABLET')").run(D);
db.prepare('insert into stock_item (drug_code, on_hand, updated_at) values (?, 10, ?)').run(D, at());
const LOT = `RL-${S}`;
const batchId = Number(db.prepare("insert into stock_batch (drug_code, lot, expires_on, qty, unit_cost_cents) values (?, ?, '2031-03-01', 10, 275)").run(D, LOT).lastInsertRowid);
const ward = Number(db.prepare("insert into stock_location(code, name, kind, created_at) values (?, 'Return ward', 'ward', ?)").run(`RW-${S}`, at()).lastInsertRowid);
transfer(db, { drugCode: D, units: 4, fromLocationId: 1, toLocationId: ward, actorId: 1 });

const mainQty = () => {
  const total = db.prepare('select on_hand from stock_item where drug_code = ?').get(D).on_hand;
  const other = db.prepare(`select coalesce(sum(bl.qty),0) n from stock_batch_location bl join stock_batch b on b.id=bl.batch_id
                            where b.drug_code = ? and bl.location_id <> 1`).get(D).n;
  return total - other;
};
const wardQty = () => db.prepare('select coalesce(qty,0) q from stock_batch_location where batch_id = ? and location_id = ?').get(batchId, ward).q;

let rxId = null;
let dispenseId = null;

await check('a prescription is dispensed from the ward, not from main', async () => {
  const rx = await doc.post(`/api/encounters/${encId}/prescriptions`, { drugCode: D, dose: '1 tab', route: 'PO',
    frequency: 'TDS', durationDays: 2, quantityUnits: 6 });
  eq(rx.status, 201, `prescribe ${JSON.stringify(rx.body).slice(0, 120)}`);
  rxId = rx.body.id ?? rx.body.prescription?.id;
  assert(rxId, 'prescription id');
  const before = { main: mainQty(), ward: wardQty() };
  const out = await client.post(`/api/prescriptions/${rxId}/dispense`, { units: 3, locationId: ward });
  eq(out.status, 200, 'dispensed');
  dispenseId = out.body.dispenseId ?? out.body.id;
  assert(dispenseId, `dispense id in ${JSON.stringify(out.body).slice(0, 160)}`);
  eq(wardQty(), before.ward - 3, 'the ward gave up three');
  eq(mainQty(), before.main, 'the main store was not touched');
  return `ward ${before.ward} → ${wardQty()} · main ${before.main}`;
});

await check('the allocation remembers the lot, the location and the cost', async () => {
  const alloc = db.prepare('select * from dispense_batch where dispense_id = ?').get(dispenseId);
  eq(alloc.batch_id, batchId, 'same lot');
  eq(alloc.lot, LOT, 'same lot number');
  eq(Number(alloc.location_id), ward, 'the ward it left');
  eq(db.prepare('select unit_cost_cents c from stock_batch where id = ?').get(batchId).c, 275, 'cost still on the lot');
  return `lot ${alloc.lot} · ward ${alloc.location_id} · 275c`;
});

await check('a restock return lands back on that lot at that location', async () => {
  const before = { main: mainQty(), ward: wardQty(), lots: db.prepare('select sum(qty) n from stock_batch where drug_code = ?').get(D).n };
  const r = await client.post(`/api/prescriptions/dispenses/${dispenseId}/return`, { units: 2, reason: 'Patient stopped treatment', disposition: 'restock' });
  eq(r.status, 201, `return ${JSON.stringify(r.body).slice(0, 120)}`);
  eq(wardQty(), before.ward + 2, 'the ward got its two back');
  eq(mainQty(), before.main, 'main did not grow');
  eq(db.prepare('select sum(qty) n from stock_batch where drug_code = ?').get(D).n, Number(before.lots) + 2, 'the lot total grew by exactly two');
  const mv = db.prepare("select * from stock_movement where drug_code = ? and kind = 'return' order by id desc").get(D);
  eq(Number(mv.location_id), ward, 'the movement names the location');
  eq(mv.batch_id, batchId, 'the movement names the lot');
  eq(Number(mv.qty), 2, 'two units');
  return `ward ${before.ward} → ${wardQty()} · main ${mainQty()} · movement on lot ${LOT}`;
});

await check('the invariant holds after the return', async () => {
  const lots = db.prepare('select coalesce(sum(qty),0) n from stock_batch where drug_code = ?').get(D).n;
  const elsewhere = db.prepare(`select coalesce(sum(bl.qty),0) n from stock_batch_location bl join stock_batch b on b.id=bl.batch_id
                                where b.drug_code = ? and bl.location_id <> 1`).get(D).n;
  assert(lots >= elsewhere, `lots ${lots} below allocation ${elsewhere}`);
  const total = db.prepare('select on_hand from stock_item where drug_code = ?').get(D).on_hand;
  eq(total, Number(lots), 'the stock total equals the lot total');
  return `lots ${lots} = total ${total} ≥ ward ${elsewhere}`;
});

await check('a quarantined return credits no stock', async () => {
  const before = { ward: wardQty(), main: mainQty() };
  const out = await client.post(`/api/prescriptions/${rxId}/dispense`, { units: 1, locationId: ward });
  const did = out.body.dispenseId ?? out.body.id;
  const r = await client.post(`/api/prescriptions/dispenses/${did}/return`, { units: 1, reason: 'Damaged', disposition: 'quarantine' });
  eq(r.status, 201, 'recorded');
  eq(wardQty(), before.ward - 1, 'the unit did not come back to the shelf');
  eq(mainQty(), before.main, 'and did not appear in main either');
  return 'quarantine: no stock credited';
});

const passed = results.length - failed;
console.log(`\nmedical I suite: ${passed}/${results.length} passed`);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name} — ${r.detail}`);
if (failed) console.log(`\n${failed} failing`);
try { await app.close?.(); } catch (err) { console.warn('WARN ' + (err?.code ?? err?.message)); }
try { await mock.close?.(); } catch (err) { console.warn('WARN ' + (err?.code ?? err?.message)); }
try { await fs.rm(tmp, { recursive: true, force: true }); } catch (err) { console.warn('WARN ' + (err?.code ?? err?.message)); }
process.exit(failed ? 1 : 0);
