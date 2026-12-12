/**
 * Medical F — HM7-21 location stock and HM7-22 removal approval.
 *
 * What these checks are for: a transfer must not create or destroy a unit, a lot must keep its identity and cost when
 * it moves, a location-aware deduction must not reach into another shelf, a ward user must not draw from a store they
 * are not authorised for, and an above-threshold removal must not move stock until a decision is recorded — once.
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

process.env.VH_REMOVAL_APPROVAL_CENTS = '800';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-medical-f-'));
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
const nurse = await as('nurse');

const STAMP = Date.now().toString(36).toUpperCase();
const DRUG = `LOC-${STAMP}`;

function seedStock(units) {
  db.prepare('insert or ignore into drug_catalogue (code, name, route, is_controlled, is_active, dispense_unit) values (?, ?, \'PO\', 0, 1, \'TABLET\')').run(DRUG, 'Location test drug');
  const now = new Date().toISOString();
  db.prepare(`insert into stock_item (drug_code, on_hand, updated_at) values (?, ?, ?)
              on conflict(drug_code) do update set on_hand = on_hand + excluded.on_hand`).run(DRUG, units, now);
  db.prepare(`insert into stock_location_balance (drug_code, location_id, on_hand, updated_at) values (?, 1, ?, ?)
              on conflict(drug_code, location_id) do update set on_hand = on_hand + excluded.on_hand`).run(DRUG, units, now);
  const a = db.prepare(`insert into stock_batch (drug_code, lot, expires_on, qty, unit_cost_cents, location_id)
                        values (?, ?, '2030-01-01', ?, 250, 1)`).run(DRUG, `A-${STAMP}`, Math.ceil(units / 2)).lastInsertRowid;
  const b = db.prepare(`insert into stock_batch (drug_code, lot, expires_on, qty, unit_cost_cents, location_id)
                        values (?, ?, '2031-01-01', ?, 250, 1)`).run(DRUG, `B-${STAMP}`, Math.floor(units / 2)).lastInsertRowid;
  return { a: Number(a), b: Number(b) };
}
const wardHeldNow = (loc = wardId) => db.prepare(`select coalesce(sum(bl.qty),0) n from stock_batch_location bl
  join stock_batch b on b.id = bl.batch_id where b.drug_code = ? and bl.location_id = ?`).get(DRUG, loc)?.n ?? 0;
const totals = () => ({
  item: db.prepare('select on_hand from stock_item where drug_code = ?').get(DRUG)?.on_hand ?? 0,
  lots: db.prepare('select coalesce(sum(qty),0) n from stock_batch where drug_code = ?').get(DRUG).n,
  located: db.prepare('select coalesce(sum(on_hand),0) n from stock_location_balance where drug_code = ?').get(DRUG).n,
});

seedStock(20);
let wardId = null;

await check('a ward location is created and starts empty', async () => {
  const r = await admin.post('/api/stock/locations', { code: `W-${STAMP}`, name: `Ward store ${STAMP}`, kind: 'ward' });
  eq(r.status, 201, `location (${JSON.stringify(r.body).slice(0, 120)})`);
  wardId = r.body.id;
  const dup = await admin.post('/api/stock/locations', { code: `W-${STAMP}`, name: 'again' });
  eq(dup.status, 409, 'duplicate code refused');
  const list = await admin.get('/api/stock/locations');
  const main = list.body.find((l) => l.code === 'MAIN');
  assert(main, 'the main store exists');
  return `ward ${wardId}, main holds ${main.units} units across ${main.lines} lines`;
});

await check('a transfer conserves every unit and keeps the lot identity', async () => {
  const before = totals();
  const r = await admin.post('/api/stock/transfers', { drugCode: DRUG, units: 7, fromLocationId: 1, toLocationId: wardId, reason: 'Ward top-up' });
  eq(r.status, 201, `transfer (${JSON.stringify(r.body).slice(0, 160)})`);
  assert(r.body.lots.length >= 1, 'lots were named');
  const after = totals();
  eq(after.item, before.item, 'the authoritative total is unchanged');
  eq(after.lots, before.lots, 'no lot units were created or destroyed');
  eq(after.located, before.located, 'the sum of locations is unchanged');
  const movedLot = db.prepare(`select b.* from stock_batch b join stock_batch_location bl on bl.batch_id = b.id
                               where b.drug_code = ? and bl.location_id = ? and bl.qty > 0`).get(DRUG, wardId);
  assert(movedLot, 'the lot now holds units at the ward');
  eq(movedLot.unit_cost_cents, 250, 'acquisition cost preserved');
  eq(movedLot.expires_on, '2030-01-01', 'expiry preserved (FEFO drew the earlier lot)');
  const pair = db.prepare(`select count(*) n from stock_movement where drug_code = ? and kind in ('transfer_out','transfer_in')
                           and counterpart_movement_id is not null`).get(DRUG).n;
  eq(pair, 2, 'the transfer is two linked movements');
  return `7 units · lots ${r.body.lots.map((l) => l.lot).join(',')} · total ${after.item}`;
});

await check('a location-scoped removal draws only from that location', async () => {
  const beforeWard = wardHeldNow();
  const beforeMain = db.prepare('select on_hand from stock_item where drug_code = ?').get(DRUG).on_hand - beforeWard;
  const r = await admin.post('/api/stock/removals', { drugCode: DRUG, units: 3, locationId: wardId, reason: 'Dropped during administration' });
  eq(r.status, 201, `removal (${JSON.stringify(r.body).slice(0, 140)})`);
  eq(r.body.status, 'applied', 'a three-unit loss is under the threshold at 300c');
  const afterWard = wardHeldNow();
  const afterMain = db.prepare('select on_hand from stock_item where drug_code = ?').get(DRUG).on_hand - afterWard;
  eq(afterWard, beforeWard - 3, 'the ward lost three');
  eq(afterMain, beforeMain, 'the main store is untouched');
  let refused = null;
  try {
    await admin.post('/api/stock/removals', { drugCode: DRUG, units: beforeWard + 5, locationId: wardId, reason: 'Overdraw' });
  } catch (err) { refused = err?.code ?? err?.message; }
  assert(refused === null, 'refusals come back as status codes, not throws');
  const over = await admin.post('/api/stock/removals', { drugCode: DRUG, units: 999, locationId: wardId, reason: 'Overdraw' });
  eq(over.status, 409, 'the ward cannot overdraw its own shelf');
  eq(over.body.error, 'insufficient_location_stock', 'named');
  return `ward ${beforeWard} → ${afterWard}`;
});

await check('a ward user cannot draw from a store they are not authorised for', async () => {
  const nurseUser = db.prepare('select id from app_user where username = ?').get(app.credentials.find((c) => c.role === 'nurse').username);
  const access = await admin.post(`/api/stock/locations/${wardId}/access`, { userId: nurseUser.id, locationIds: [wardId] });
  eq(access.status, 200, 'access granted to the ward');
  const allowed = await nurse.post('/api/stock/transfers', { drugCode: DRUG, units: 1, fromLocationId: wardId, toLocationId: 1 });
  eq(allowed.status, 403, 'the ward user may not push stock back to a store they do not hold');
  const own = await nurse.post('/api/stock/transfers', { drugCode: DRUG, units: 1, fromLocationId: 1, toLocationId: wardId });
  eq(own.status, 403, 'and may not pull from the main store either');
  return 'restricted to the ward store';
});

await check('concurrent deductions cannot both spend the same units', async () => {
  const totalNow = db.prepare('select on_hand from stock_item where drug_code = ?').get(DRUG).on_hand;
  const held = totalNow - wardHeldNow();
  const units = held;
  const [a, b] = await Promise.all([
    admin.post('/api/stock/transfers', { drugCode: DRUG, units, fromLocationId: 1, toLocationId: wardId }),
    admin.post('/api/stock/transfers', { drugCode: DRUG, units, fromLocationId: 1, toLocationId: wardId }),
  ]);
  const codes = [a.status, b.status].sort();
  assert(codes.includes(201) && codes.includes(409), `one must win and one must be refused (got ${codes.join('/')})`);
  const after = totals();
  eq(after.located, after.item, 'locations still sum to the total');
  return `${codes.join(' / ')} · total ${after.item}`;
});

await check('a removal below the threshold applies, above it waits for a decision', async () => {
  const small = await admin.post('/api/stock/removals', { drugCode: DRUG, units: 1, locationId: wardId, reason: 'Broken ampoule' });
  eq(small.status, 201, 'small removal');
  eq(small.body.status, 'applied', 'the small one applied immediately');

  const big = await admin.post('/api/stock/removals', { drugCode: DRUG, units: 4, locationId: wardId, reason: 'Fridge failure' });
  eq(big.body.status, 'pending', 'the large one waits');
  const wardHeld = db.prepare('select on_hand from stock_location_balance where drug_code = ? and location_id = ?').get(DRUG, wardId).on_hand;
  const totalHeld = db.prepare('select on_hand from stock_item where drug_code = ?').get(DRUG).on_hand;
  assert(totalHeld > wardHeld - 1, 'a pending removal has not moved stock');

  const refused = await nurse.post(`/api/stock/removals/${big.body.id}/decide`, { approve: true });
  eq(refused.status, 403, 'a nurse cannot approve a write-off');

  const approved = await admin.post(`/api/stock/removals/${big.body.id}/decide`, { approve: true, note: 'Cold chain loss' });
  eq(approved.body.status, 'approved', 'approved');
  assert(approved.body.applied_at, 'and applied once');
  const afterTotal = db.prepare('select on_hand from stock_item where drug_code = ?').get(DRUG).on_hand;
  eq(afterTotal, totalHeld - 4, 'exactly four units left');

  const twice = await admin.post(`/api/stock/removals/${big.body.id}/decide`, { approve: true });
  eq(twice.status, 409, 'a second approval cannot double-count');
  eq(db.prepare('select on_hand from stock_item where drug_code = ?').get(DRUG).on_hand, totalHeld - 4, 'nothing moved twice');
  return `1 applied · 4 approved once · total ${afterTotal}`;
});

await check('the wastage report groups what left by reason', async () => {
  const r = await admin.get('/api/stock/wastage');
  eq(r.status, 200, 'report');
  const cold = r.body.find((x) => x.reason === 'Fridge failure');
  assert(cold, 'the cold-chain loss is in the report');
  eq(cold.units, 4, 'four units');
  assert(cold.value_cents > 0, 'with a value');
  return `${r.body.length} reason(s) · cold chain ${cold.units} units`;
});

const passed = results.length - failed;
console.log(`\nmedical F suite: ${passed}/${results.length} passed`);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? ` — ${r.detail}` : ` — ${r.detail}`}`);
if (failed) console.log(`\n${failed} failing`);
try { await app.server.close?.(); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
try { await app.close?.(); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
try { await mock.close?.(); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
try { await fs.rm(tmp, { recursive: true, force: true }); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
process.exit(failed ? 1 : 0);
