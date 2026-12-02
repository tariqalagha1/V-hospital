/** B04 dispensing: partial fills, over-dispense refusal, expiry protection, concurrency, returns. */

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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-disp-'));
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
const doc = await as('physician');
const nurse = await as('nurse');
const enc = db.prepare('select id from encounter limit 1').get();
const drug = db.prepare("select code from drug_catalogue where is_active = 1 limit 1").get();
const today = new Date().toISOString().slice(0, 10);
const future = new Date(Date.now() + 200 * 86400_000).toISOString().slice(0, 10);
const past = new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10);

async function rx(extra = {}) {
  const r = await doc.post('/api/encounters/' + enc.id + '/prescriptions', {
    drugCode: drug.code, dose: '1 tablet', route: 'oral', frequency: 'bd', quantityUnits: 10, ...extra,
  });
  // the prescribe route answers { prescription, warnings } — the record is one level in
  return { status: r.status, body: r.body?.prescription ?? r.body };
}

await check('a prescription records the quantity prescribed', async () => {
  const r = await rx();
  eq(r.status, 201, 'status');
  eq(r.body.quantity_units, 10, 'quantity stored');
  eq(r.body.dispensed_units, 0, 'nothing dispensed yet');
});

await check('a partial dispense leaves the prescription open for the rest', async () => {
  const p = await rx();
  const d = await nurse.post('/api/prescriptions/' + p.body.id + '/dispense', { units: 4 });
  eq(d.status, 200, 'dispense status');
  eq(d.body.status, 'partially_dispensed', 'status');
  eq(d.body.dispensed_units, 4, 'dispensed total');
});

await check('dispensing more than remains is refused', async () => {
  const p = await rx();
  const big = await nurse.post('/api/prescriptions/' + p.body.id + '/dispense', { units: 11 });
  eq(big.status, 409, 'status');
  eq(big.body.error, 'exceeds_prescribed', 'error');
  const stillZero = db.prepare('select dispensed_units from prescription where id = ?').get(p.body.id);
  eq(stillZero.dispensed_units, 0, 'nothing was dispensed by the refused call');
});

await check('the final fill closes the prescription and a further dispense is refused', async () => {
  const p = await rx();
  await nurse.post('/api/prescriptions/' + p.body.id + '/dispense', { units: 6 });
  const rest = await nurse.post('/api/prescriptions/' + p.body.id + '/dispense', { units: 4 });
  eq(rest.body.status, 'dispensed', 'closed');
  eq(rest.body.dispensed_units, 10, 'total');
  const again = await nurse.post('/api/prescriptions/' + p.body.id + '/dispense', { units: 1 });
  eq(again.status, 409, 'repeat refused');
  eq(again.body.error, 'already_dispensed', 'error');
});

await check('insufficient stock is refused and nothing is half-written', async () => {
  // ask for far more than the balance holds, so the assertion cannot depend on other tests' stock
  const huge = db.prepare('select id, drug_code, on_hand from stock_item order by on_hand desc limit 1').get();
  const want = huge.on_hand + 1000;
  const p = await rx({ drugCode: huge.drug_code, quantityUnits: want });
  eq(p.status, 201, 'prescribed');
  const d = await nurse.post('/api/prescriptions/' + p.body.id + '/dispense', { units: want });
  eq(d.status, 409, 'status');
  eq(d.body.error, 'insufficient_stock', 'error');
  const after = db.prepare('select dispensed_units, status from prescription where id = ?').get(p.body.id);
  eq(after.dispensed_units, 0, 'prescription untouched');
  eq(after.status, 'active', 'still active');
  const balance = db.prepare('select on_hand from stock_item where drug_code = ?').get(huge.drug_code).on_hand;
  eq(balance, huge.on_hand, 'the balance did not move');
});

await check('expired stock cannot be dispensed even though the balance shows it', async () => {
  const code = 'SYN-EXPIRED-1';
  db.prepare(`insert or ignore into drug_catalogue (code, name, form, strength, is_active) values (?, 'Expired test drug', 'tablet', '5mg', 1)`).run(code);
  db.prepare(`insert or replace into stock_item (drug_code, on_hand, reorder_level, updated_at) values (?, 20, 5, ?)`)
    .run(code, new Date().toISOString());
  db.prepare('delete from stock_batch where drug_code = ?').run(code);
  db.prepare(`insert into stock_batch (drug_code, lot, expires_on, qty) values (?, 'LOT-OLD', ?, 20)`).run(code, past);

  const p = await rx({ drugCode: code, quantityUnits: 5 });
  eq(p.status, 201, 'prescribed');
  const d = await nurse.post('/api/prescriptions/' + p.body.id + '/dispense', { units: 5 });
  eq(d.status, 409, 'status');
  eq(d.body.error, 'expired_batch', 'error');
  const balance = db.prepare('select on_hand from stock_item where drug_code = ?').get(code).on_hand;
  eq(balance, 20, 'the balance was restored after the refusal');
});

await check('a valid batch is preferred over an expired one (FEFO skips expiry)', async () => {
  const code = 'SYN-MIXED-1';
  db.prepare(`insert or ignore into drug_catalogue (code, name, form, strength, is_active) values (?, 'Mixed batch drug', 'tablet', '5mg', 1)`).run(code);
  db.prepare(`insert or replace into stock_item (drug_code, on_hand, reorder_level, updated_at) values (?, 30, 5, ?)`)
    .run(code, new Date().toISOString());
  db.prepare('delete from stock_batch where drug_code = ?').run(code);
  db.prepare(`insert into stock_batch (drug_code, lot, expires_on, qty) values (?, 'LOT-OLD', ?, 10)`).run(code, past);
  db.prepare(`insert into stock_batch (drug_code, lot, expires_on, qty) values (?, 'LOT-NEW', ?, 20)`).run(code, future);

  const p = await rx({ drugCode: code, quantityUnits: 5 });
  const d = await nurse.post('/api/prescriptions/' + p.body.id + '/dispense', { units: 5 });
  eq(d.status, 200, 'dispense status');
  const oldBatch = db.prepare("select qty from stock_batch where drug_code = ? and lot = 'LOT-OLD'").get(code).qty;
  eq(oldBatch, 10, 'the expired batch was not touched');
});

await check('two simultaneous dispenses cannot both take the last units', async () => {
  const code = 'SYN-RACE-1';
  db.prepare(`insert or ignore into drug_catalogue (code, name, form, strength, is_active) values (?, 'Race drug', 'tablet', '5mg', 1)`).run(code);
  db.prepare(`insert or replace into stock_item (drug_code, on_hand, reorder_level, updated_at) values (?, 5, 1, ?)`)
    .run(code, new Date().toISOString());
  db.prepare('delete from stock_batch where drug_code = ?').run(code);
  db.prepare(`insert into stock_batch (drug_code, lot, expires_on, qty) values (?, 'LOT-R', ?, 5)`).run(code, future);

  const p = await rx({ drugCode: code, quantityUnits: 10 });
  const [a, b] = await Promise.all([
    nurse.post('/api/prescriptions/' + p.body.id + '/dispense', { units: 5 }),
    nurse.post('/api/prescriptions/' + p.body.id + '/dispense', { units: 5 }),
  ]);
  const ok = [a, b].filter((r) => r.status === 200).length;
  const rejected = [a, b].filter((r) => r.status === 409).length;
  eq(ok, 1, 'exactly one dispense succeeded');
  eq(rejected, 1, 'the other was refused');
  const balance = db.prepare('select on_hand from stock_item where drug_code = ?').get(code).on_hand;
  eq(balance, 0, 'stock never goes negative');
});

await check('a return restores stock and is recorded in the ledger', async () => {
  const p = await rx();
  await nurse.post('/api/prescriptions/' + p.body.id + '/dispense', { units: 3 });
  const before = db.prepare('select on_hand from stock_item where drug_code = ?').get(drug.code).on_hand;
  const r = await doc.post('/api/stock/return', { drugCode: drug.code, units: 1, reason: 'patient returned one tablet' });
  eq(r.status, 200, 'return status');
  const after = db.prepare('select on_hand from stock_item where drug_code = ?').get(drug.code).on_hand;
  eq(after, before + 1, 'balance rose by one');
  const movement = db.prepare("select count(*) c from stock_movement where drug_code = ? and reason like '%return%'").get(drug.code).c;
  assert(movement >= 1, 'a return movement was written');
});


await check('the pending worklist shows what still owes units', async () => {
  const p = await rx();
  await nurse.post('/api/prescriptions/' + p.body.id + '/dispense', { units: 3 });
  const list = await nurse.get('/api/prescriptions/pending');
  eq(list.status, 200, 'status');
  const row = list.body.find((r) => r.id === p.body.id);
  assert(row, 'the partially dispensed prescription is on the worklist');
  eq(row.remaining, 7, 'remaining units');
});

await check('a return must name the dispense it reverses and cannot exceed it', async () => {
  const p = await rx();
  await nurse.post('/api/prescriptions/' + p.body.id + '/dispense', { units: 5 });
  const dispense = db.prepare('select id, units from prescription_dispense where prescription_id = ? order by id desc limit 1').get(p.body.id);
  const noReason = await nurse.post('/api/prescriptions/dispenses/' + dispense.id + '/return', { units: 1 });
  eq(noReason.status, 400, 'reason required');
  const tooMany = await nurse.post('/api/prescriptions/dispenses/' + dispense.id + '/return', { units: 6, reason: 'over-request' });
  eq(tooMany.status, 409, 'status');
  eq(tooMany.body.error, 'exceeds_dispensed', 'error');
  const ok = await nurse.post('/api/prescriptions/dispenses/' + dispense.id + '/return', { units: 2, reason: 'patient brought two back', disposition: 'restock' });
  eq(ok.status, 201, 'return status');
  eq(ok.body.units, 2, 'units returned');
  const after = db.prepare('select dispensed_units, status from prescription where id = ?').get(p.body.id);
  eq(after.dispensed_units, 3, 'the prescription owes two units again');
  eq(after.status, 'partially_dispensed', 'reopened for the balance');
});

await check('a quarantined return does not go back on the shelf', async () => {
  const p = await rx();
  await nurse.post('/api/prescriptions/' + p.body.id + '/dispense', { units: 4 });
  const dispense = db.prepare('select id from prescription_dispense where prescription_id = ? order by id desc limit 1').get(p.body.id);
  const before = db.prepare('select on_hand from stock_item where drug_code = ?').get(drug.code).on_hand;
  const q = await nurse.post('/api/prescriptions/dispenses/' + dispense.id + '/return', { units: 2, reason: 'cold chain broken', disposition: 'quarantine' });
  eq(q.status, 201, 'status');
  const after = db.prepare('select on_hand from stock_item where drug_code = ?').get(drug.code).on_hand;
  eq(after, before, 'stock did not rise for a quarantined return');
});

await check('expired stock can be written off with a reason and leaves a trace', async () => {
  const code = 'SYN-WRITEOFF-1';
  db.prepare(`insert or ignore into drug_catalogue (code, name, form, strength, is_active) values (?, 'Write-off drug', 'tablet', '5mg', 1)`).run(code);
  db.prepare(`insert or replace into stock_item (drug_code, on_hand, reorder_level, updated_at) values (?, 12, 2, ?)`).run(code, new Date().toISOString());
  db.prepare('delete from stock_batch where drug_code = ?').run(code);
  db.prepare(`insert into stock_batch (drug_code, lot, expires_on, qty) values (?, 'LOT-EXP', ?, 12)`).run(code, past);

  const list = await doc.get('/api/stock/expired');
  eq(list.status, 200, 'status');
  assert(list.body.some((b) => b.drug_code === code), 'expired batch listed');

  const noReason = await doc.post('/api/stock/expired/writeoff', { drugCode: code });
  eq(noReason.status, 400, 'reason required');

  const out = await doc.post('/api/stock/expired/writeoff', { drugCode: code, reason: 'expired in store' });
  eq(out.status, 200, 'write-off status');
  eq(out.body.units, 12, 'units written off');
  const balance = db.prepare('select on_hand from stock_item where drug_code = ?').get(code).on_hand;
  eq(balance, 0, 'balance cleared');
  const movement = db.prepare("select count(*) c from stock_movement where drug_code = ? and kind = 'expiry'").get(code).c;
  eq(movement, 1, 'a write-off movement exists');
  const again = await doc.post('/api/stock/expired/writeoff', { drugCode: code, reason: 'again' });
  eq(again.status, 409, 'second write-off refused');
  eq(again.body.error, 'nothing_expired', 'error');
});

const passed = results.filter((r) => r.ok).length;
for (const r of results) if (!r.ok) console.log(`FAIL ${r.name}: ${r.detail}`);
console.log(`Dispensing suite: ${passed}/${results.length} passed`);
await new Promise((r) => app.server.close(r));
await mock.close?.();
process.exit(failed ? 1 : 0);
