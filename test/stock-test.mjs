/**
 * Pharmacy stock: transactional deduction, no negative balances, no double dispense.
 *
 * Concurrency here is in-process parallel requests (the server is one thread); the multi-process
 * version of the same assertions runs in the stress harness, where the lock is real.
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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-stock-'));
process.env.VH_DOCUMENTS_DIR = path.join(tmp, 'documents');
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

const inspect = () => new DatabaseSync(dbFile, { readOnly: true });
const q = (sql, ...a) => { const d = inspect(); try { return d.prepare(sql).get(...a); } finally { d.close(); } };
const all = (sql, ...a) => { const d = inspect(); try { return d.prepare(sql).all(...a); } finally { d.close(); } };

const clients = new Map();
async function as(role) {
  if (clients.has(role)) return clients.get(role);
  const c = app.credentials.find((x) => x.role === role);
  const cl = makeClient(base);
  const r = await cl.login(c.username, c.password);
  assert(r.status === 200, `${role} login ${r.status}`);
  clients.set(role, cl);
  return cl;
}

const level = async (client, code) => {
  const r = await client.get('/api/stock');
  return r.body.find((x) => x.drug_code === code);
};

async function openEncounterFor(doc) {
  const p = await doc.get('/api/patients/1');
  const open = p.body?.encounters?.find((e) => e.status === 'open');
  if (open) return open.id;
  const created = await doc.post('/api/encounters', { patientId: 1, chiefComplaint: 'stock probe' });
  assert(created.status === 201, `encounter ${created.status}`);
  return created.body.id;
}

await check('stock starts at the seeded level with one lot per drug', async () => {
  const doc = await as('physician');
  const row = await level(doc, 'AMOX-500');
  eq(row.on_hand, 100, 'on_hand');
  eq(row.batch_qty, 100, 'batch qty');
  eq(row.next_expiry, '2027-12-31', 'expiry');
  return '100 units, one lot';
});

await check('receipt adds stock and a ledger row', async () => {
  const admin = await as('admin');
  const before = (await level(admin, 'AMOX-500')).on_hand;
  const r = await admin.post('/api/stock/receipt', { drugCode: 'AMOX-500', units: 40, lot: 'LOT-2', expiresOn: '2028-06-30' });
  eq(r.status, 201, `receipt ${JSON.stringify(r.body)}`);
  eq(r.body.on_hand, before + 40, 'on_hand after receipt');
  const mv = (await admin.get('/api/stock/movements?drug=AMOX-500')).body[0];
  eq(mv.kind, 'receipt', 'movement kind');
  eq(mv.qty, 40, 'movement qty');
  return `+40 → ${r.body.on_hand}`;
});

await check('dispensing deducts exactly the units dispensed', async () => {
  const doc = await as('physician');
  const encId = await openEncounterFor(doc);
  const before = (await level(doc, 'PARA-500')).on_hand;
  const rx = await doc.post(`/api/encounters/${encId}/prescriptions`, { drugCode: 'PARA-500' });
  assert(rx.status === 201, `prescription ${rx.status}`);
  const d = await doc.post(`/api/prescriptions/${rx.body.prescription.id}/dispense`, { quantity: '2 tablets', units: 2 });
  eq(d.status, 200, `dispense ${JSON.stringify(d.body)}`);
  const after = (await level(doc, 'PARA-500')).on_hand;
  eq(after, before - 2, 'on_hand after dispense');
  eq(q('select units from prescription_dispense where prescription_id = ?', rx.body.prescription.id).units, 2, 'recorded units');
  return `${before} → ${after}`;
});

await check('insufficient stock refuses and writes nothing', async () => {
  const doc = await as('physician');
  const encId = await openEncounterFor(doc);
  const rx = await doc.post(`/api/encounters/${encId}/prescriptions`, { drugCode: 'MORPH-10' });
  const pharmacist = await as('pharmacist');
  // MORPH-10 is controlled: the pharmacist releases it before the stock check is even reached
  const v = await pharmacist.post(`/api/prescriptions/${rx.body.prescription.id}/verify`, {});
  eq(v.status, 200, 'verify the controlled prescription first');
  const before = (await level(doc, 'MORPH-10')).on_hand;
  const dispenses = q('select count(*) as n from prescription_dispense').n;
  const d = await doc.post(`/api/prescriptions/${rx.body.prescription.id}/dispense`, { quantity: 'lots', units: before + 1 });
  eq(d.status, 409, 'status');
  eq(d.body.error, 'insufficient_stock', 'code');
  eq((await level(doc, 'MORPH-10')).on_hand, before, 'on_hand unchanged');
  eq(q('select count(*) as n from prescription_dispense').n, dispenses, 'no dispense row');
  eq(q('select status from prescription where id = ?', rx.body.prescription.id).status, 'active', 'still active');
  return `refused: ${d.body.message}`;
});

await check('the same prescription cannot be dispensed twice, even in parallel', async () => {
  const doc = await as('physician');
  const encId = await openEncounterFor(doc);
  const rx = await doc.post(`/api/encounters/${encId}/prescriptions`, { drugCode: 'ONDA-4' });
  const before = (await level(doc, 'ONDA-4')).on_hand;
  const rxId = rx.body.prescription.id;
  const attempts = await Promise.all(Array.from({ length: 40 }, () =>
    doc.post(`/api/prescriptions/${rxId}/dispense`, { quantity: '4 mg', units: 1 })));
  const ok = attempts.filter((r) => r.status === 200).length;
  const refused = attempts.filter((r) => r.status === 409).length;
  eq(ok, 1, 'successful dispensings');
  eq(refused, 39, 'refusals');
  eq((await level(doc, 'ONDA-4')).on_hand, before - 1, 'stock moved once');
  eq(q('select count(*) as n from prescription_dispense where prescription_id = ?', rxId).n, 1, 'one dispense row');
  return `1 dispensed, 39 refused, stock -1`;
});

await check('40 prescriptions competing for 10 units cannot go negative', async () => {
  const doc = await as('physician');
  const encId = await openEncounterFor(doc);
  const admin = await as('admin');
  // pin the level to exactly 10 so the arithmetic is unambiguous
  const current = (await level(admin, 'METFOR-500')).on_hand;
  await admin.post('/api/stock/adjustment', { drugCode: 'METFOR-500', units: 10 - current, reason: 'test: pin level to 10' });
  eq((await level(admin, 'METFOR-500')).on_hand, 10, 'pinned');

  const scripts = [];
  for (let i = 0; i < 40; i++) {
    const rx = await doc.post(`/api/encounters/${encId}/prescriptions`, { drugCode: 'METFOR-500' });
    assert(rx.status === 201, `prescription ${i} ${rx.status}`);
    scripts.push(rx.body.prescription.id);
  }

  const attempts = await Promise.all(scripts.map((id) =>
    doc.post(`/api/prescriptions/${id}/dispense`, { quantity: '1 tablet', units: 1 })));
  const delivered = attempts.filter((r) => r.status === 200).length;
  const refused = attempts.filter((r) => r.status === 409 && r.body.error === 'insufficient_stock').length;
  eq(delivered, 10, 'dispensed');
  eq(refused, 30, 'refused for stock');
  const row = await level(admin, 'METFOR-500');
  eq(row.on_hand, 0, 'on_hand');
  eq(row.batch_qty, 0, 'batch qty');
  const negBatches = all('select count(*) as n from stock_batch where qty < 0')[0].n;
  eq(negBatches, 0, 'negative batches');
  return '10 delivered, 30 refused, 0 on hand';
});

await check('batches are consumed earliest-expiry-first', async () => {
  const admin = await as('admin');
  const doc = await as('physician');
  // two lots: a near one that is small, and a far one that is large
  await admin.post('/api/stock/receipt', { drugCode: 'ENAL-5', units: 3, lot: 'NEAR', expiresOn: '2027-01-31' });
  await admin.post('/api/stock/receipt', { drugCode: 'ENAL-5', units: 50, lot: 'FAR', expiresOn: '2029-01-31' });
  const encId = await openEncounterFor(doc);
  const rx = await doc.post(`/api/encounters/${encId}/prescriptions`, { drugCode: 'ENAL-5' });
  await doc.post(`/api/prescriptions/${rx.body.prescription.id}/dispense`, { quantity: '5 tablets', units: 5 });
  const near = q("select qty from stock_batch where drug_code='ENAL-5' and lot='NEAR'").qty;
  const seeded = q("select qty from stock_batch where drug_code='ENAL-5' and lot='SYN-ENAL-5'").qty;
  const far = q("select qty from stock_batch where drug_code='ENAL-5' and lot='FAR'").qty;
  eq(near, 0, 'nearest lot emptied first');
  eq(seeded, 98, 'the seeded lot (2027) took the remaining 2 before the 2029 lot');
  eq(far, 50, 'the furthest lot was untouched');
  return 'NEAR 3 → 0, SYN-ENAL-5 100 → 98, FAR 50 → 50';
});

await check('stock returns and adjustments are ledgered', async () => {
  const admin = await as('admin');
  const before = (await level(admin, 'CEFTRI-1G')).on_hand;
  const ret = await admin.post('/api/stock/return', { drugCode: 'CEFTRI-1G', units: 2, reason: 'unused vial returned' });
  eq(ret.status, 200, `return ${ret.status}`);
  eq(ret.body.on_hand, before + 2, 'after return');
  const adj = await admin.post('/api/stock/adjustment', { drugCode: 'CEFTRI-1G', units: -1, reason: 'broken vial' });
  eq(adj.body.on_hand, before + 1, 'after adjustment');
  const ms = (await admin.get('/api/stock/movements?drug=CEFTRI-1G')).body.slice(0, 2);
  eq(ms[0].kind, 'adjustment', 'latest movement');
  return 'return +2, adjustment -1';
});

await check('the ledger agrees with the balance for every drug', async () => {
  const admin = await as('admin');
  const levels = (await admin.get('/api/stock')).body;
  for (const row of levels) {
    const ledger = q('select coalesce(sum(qty), 0) as n from stock_movement where drug_code = ?', row.drug_code).n;
    eq(row.on_hand, ledger, `ledger for ${row.drug_code}`);
  }
  const mismatch = q(`select count(*) as n from stock_item s
                      where s.on_hand <> (select coalesce(sum(qty),0) from stock_movement m where m.drug_code = s.drug_code)`).n;
  eq(mismatch, 0, 'items disagreeing with the ledger');
  return `${levels.length} drugs balanced`;
});

await check('expiry report lists near lots', async () => {
  const admin = await as('admin');
  const r = await admin.get('/api/stock/expiring?days=3650');
  assert(r.status === 200, `status ${r.status}`);
  assert(r.body.length >= 2, `expected lots, got ${r.body.length}`);
  return `${r.body.length} lots within the window`;
});

await new Promise((resolve) => app.server.close(resolve));
await mock.close?.();
await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
const passed = results.length - failed;
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? '' : `  <-- ${r.detail}`}`);
console.log(`\n${passed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
