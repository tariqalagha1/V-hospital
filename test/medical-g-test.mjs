/**
 * Medical G — the location invariant across every writer.
 *
 * The rule: a lot's total quantity may never fall below what is allocated to non-MAIN locations, and anything that draws
 * from "stock" without naming a location is drawing from MAIN. Supplier returns, adjustments, expiry write-offs and
 * stocktake postings all go through the same removal path, so this suite drives that path from each direction.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from '../server/index.mjs';
import { KeyVault, VHAgent } from '../ai/src/index.mjs';
import { startMock } from '../ai/test/mock-providers.mjs';
import { makeClient } from './helpers.mjs';
import { returnToSupplierBatch, adjust, writeOffExpired, deduct } from '../server/stock.mjs';

const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-medical-g-'));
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
const admin = makeClient(base);
const cred = app.credentials.find((c) => c.role === 'admin');
await admin.login(cred.username, cred.password);

const S = Date.now().toString(36).toUpperCase();
const D = `INV-${S}`;
const now = () => new Date().toISOString();

db.prepare("insert into drug_catalogue (code, name, route, is_controlled, is_active, dispense_unit) values (?, 'Invariant drug', 'PO', 0, 1, 'TABLET')").run(D);
db.prepare('insert into stock_item (drug_code, on_hand, updated_at) values (?, 20, ?)').run(D, now());
const lotA = Number(db.prepare("insert into stock_batch (drug_code, lot, expires_on, qty, unit_cost_cents) values (?, ?, '2030-06-01', 12, 100)").run(D, `IA-${S}`).lastInsertRowid);
const lotB = Number(db.prepare("insert into stock_batch (drug_code, lot, expires_on, qty, unit_cost_cents) values (?, ?, '2039-06-01', 8, 100)").run(D, `IB-${S}`).lastInsertRowid);

const loc = await admin.post('/api/stock/locations', { code: `WG-${S}`, name: `Invariant ward ${S}`, kind: 'ward' });
const WARD = loc.body.id;
const wardHeld = () => db.prepare(`select coalesce(sum(bl.qty),0) n from stock_batch_location bl join stock_batch b on b.id=bl.batch_id
                                   where b.drug_code = ? and bl.location_id = ?`).get(D, WARD).n;
const total = () => db.prepare('select on_hand from stock_item where drug_code = ?').get(D).on_hand;
const invariant = (label) => {
  const lotSum = db.prepare('select coalesce(sum(qty),0) n from stock_batch where drug_code = ?').get(D).n;
  const nonMain = db.prepare(`select coalesce(sum(bl.qty),0) n from stock_batch_location bl join stock_batch b on b.id=bl.batch_id
                              where b.drug_code = ? and bl.location_id <> 1`).get(D).n;
  assert(lotSum >= nonMain, `${label}: lots hold ${lotSum} but wards hold ${nonMain}`);
  assert(total() >= nonMain, `${label}: total ${total()} is below the ward allocation ${nonMain}`);
};

await check('a ward allocation is made and the invariant holds', async () => {
  const r = await admin.post('/api/stock/transfers', { drugCode: D, units: 7, fromLocationId: 1, toLocationId: WARD, reason: 'Top-up' });
  eq(r.status, 201, "transfer "+JSON.stringify(r.body).slice(0,200));
  eq(wardHeld(), 7, 'ward holds seven');
  eq(total(), 20, 'total unchanged');
  invariant('after transfer');
  return `ward 7 of 20 · lots ${db.prepare('select sum(qty) n from stock_batch where drug_code = ?').get(D).n}`;
});

await check('a supplier return cannot consume the ward allocation', async () => {
  let refused = null;
  try { returnToSupplierBatch(db, { batchId: lotA, units: 15, reason: 'Over-return', actorId: 1 }); }
  catch (err) { refused = err?.code ?? err?.message; }
  assert(['batch_short', 'insufficient_main_stock', 'insufficient_stock'].includes(refused), `refused (${refused})`);
  eq(total(), 20, 'nothing moved');
  eq(wardHeld(), 7, 'the ward still holds seven');
  invariant('after refused return');

  const ok = returnToSupplierBatch(db, { batchId: lotA, units: 5, reason: 'Supplier recall', actorId: 1 });
  eq(ok.units, 5, 'five returned from main');
  eq(total(), 15, 'total dropped by five');
  eq(wardHeld(), 7, 'the ward allocation survived');
  invariant('after return');
  return '15 refused, 5 accepted · ward intact';
});

await check('a negative adjustment respects main availability', async () => {
  let refused = null;
  try { adjust(db, { drugCode: D, units: -9, reason: 'Recount', actorId: 1 }); }
  catch (err) { refused = err?.code ?? err?.message; }
  assert(['insufficient_main_stock', 'insufficient_stock'].includes(refused), `refused (${refused})`);
  invariant('after refused adjustment');
  const ok = adjust(db, { drugCode: D, units: -3, reason: 'Recount', actorId: 1 });
  assert(ok !== undefined, 'adjustment applied');
  invariant('after adjustment');
  return `refused -9 · applied -3 · total ${total()}`;
});

await check('expiry write-off only takes the main share of an expired lot', async () => {
  // lotA is the 2030 lot; make it expired and allocate part of it to the ward first
  db.prepare("update stock_batch set expires_on = '2020-01-01' where id = ?").run(lotA);
  const before = total();
  // the earlier supplier return already took the main share of this lot, so every remaining unit is the ward's:
  // destroying it from the main store must be refused, and destroying it on the ward must take exactly those units
  let refusedHere = null;
  try { writeOffExpired(db, { drugCode: D, lot: `IA-${S}`, reason: 'Expired (main share)', actorId: 1 }); }
  catch (err) { refusedHere = err?.code ?? err?.message; }
  eq(refusedHere, 'nothing_expired_here', 'the main store cannot destroy the ward holdings');
  eq(wardHeld(), 7, 'the ward allocation survived the refused write-off');
  invariant('after refused main expiry write-off');
  const wardPart = writeOffExpired(db, { drugCode: D, lot: `IA-${S}`, reason: 'Expired (ward share)', actorId: 1, locationId: WARD });
  eq(wardPart.units, 7, 'the ward share is written off where it lies');
  eq(wardHeld(), 0, 'the ward holding is cleared');
  invariant('after expiry write-off');
  assert(total() <= before, 'the total did not rise');
  return 'main refused · ward 7 written off';
});

await check('a main-store dispense stops at the main remainder', async () => {
  // the expiry check cleared the ward; give it a fresh allocation so the split is real when the dispense runs
  if (wardHeld() === 0) {
    const seeded = await admin.post('/api/stock/transfers', { drugCode: D, units: 2, fromLocationId: 1, toLocationId: WARD, reason: 'Restock' });
    eq(seeded.status, 201, 're-allocation');
  }
  const wardBefore = wardHeld();
  const available = total() - wardBefore;
  let refused = null;
  try { deduct(db, { drugCode: D, units: available + 1, reference: 'G-TEST' }); }
  catch (err) { refused = err?.code ?? err?.message; }
  assert(['insufficient_main_stock', 'insufficient_stock'].includes(refused), `refused (${refused})`);
  eq(wardHeld(), wardBefore, 'the ward share was never touched');
  invariant('after refused dispense');
  const ok = deduct(db, { drugCode: D, units: 1, reference: 'G-TEST' });
  eq(ok.units, 1, 'one dispensed from main');
  invariant('after dispense');
  return `main ${available} → ${total() - wardHeld()} · ward still ${wardBefore}`;
});

const passed = results.length - failed;
console.log(`\nmedical G suite: ${passed}/${results.length} passed`);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? ` — ${r.detail}` : ` — ${r.detail}`}`);
if (failed) console.log(`\n${failed} failing`);
try { await app.server.close?.(); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
try { await app.close?.(); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
try { await mock.close?.(); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
try { await fs.rm(tmp, { recursive: true, force: true }); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
process.exit(failed ? 1 : 0);
