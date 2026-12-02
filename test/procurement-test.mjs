/** Procurement: supplier, purchase order, partial receipts, over-receipt refused, stock increased once. */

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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-proc-'));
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
  assert(r.status === 200, `${role} login ${r.status}`);
  clients.set(role, cl);
  return cl;
}

const drug = db.prepare('select code from drug_catalogue limit 1').get().code;
const stockOf = () => db.prepare('select coalesce(on_hand, 0) n from stock_item where drug_code = ?').get(drug)?.n ?? 0;

let supplierId, poId, lineIds = [];
await check('a supplier and a purchase order are created', async () => {
  const admin = await as('admin');
  const s = await admin.post('/api/suppliers', { code: 'SUP-1', name: 'Nile Medical Supplies', termsDays: 45 });
  eq(s.status, 201, 'supplier');
  supplierId = s.body.id;
  eq((await admin.post('/api/suppliers', { code: 'SUP-1', name: 'duplicate' })).status, 409, 'duplicate code refused');

  const po = await admin.post('/api/purchase-orders', { supplierId, lines: [
    { itemCode: drug, description: 'Restock', qty: 20, unitCostCents: 450 },
    { itemCode: drug, description: 'Second batch', qty: 10, unitCostCents: 450 },
  ] });
  eq(po.status, 201, 'po');
  poId = po.body.id;
  eq(po.body.status, 'draft', 'draft');
  eq(po.body.lines.length, 2, 'two lines');
  eq(po.body.total_cents, 13500, '20x450 + 10x450');
  lineIds = po.body.lines.map((l) => l.id);
  assert(/^PO-\d{8}-\d{4}$/.test(po.body.number), `number format ${po.body.number}`);
  return `${po.body.number} total ${po.body.total_cents}c`;
});

await check('a draft order cannot be received until it is placed', async () => {
  const admin = await as('admin');
  const r = await admin.post(`/api/purchase-orders/${poId}/receive`, { lines: [
    { poLineId: lineIds[0], qty: 5, lot: 'L1', expiry: '2027-06-30' }] });
  eq(r.status, 409, 'draft not receivable');
  eq(r.body.error, 'not_receivable', 'code');
  const placed = await admin.post(`/api/purchase-orders/${poId}/order`, {});
  eq(placed.status, 200, 'placed');
  eq(placed.body.status, 'ordered', 'ordered');
  return 'draft refused, then ordered';
});

await check('receiving a line increases stock exactly once', async () => {
  const before = stockOf();
  const admin = await as('admin');
  const r = await admin.post(`/api/purchase-orders/${poId}/receive`, { lines: [
    { poLineId: lineIds[0], qty: 8, lot: 'LOT-A', expiry: '2027-06-30' }] });
  eq(r.status, 201, 'receive');
  eq(r.body.status, 'partially_received', 'partial');
  const line = r.body.order.lines.find((l) => l.id === lineIds[0]);
  eq(line.qty_received, 8, 'line advanced');
  const after = stockOf();
  eq(after - before, 8, 'stock rose by exactly the received quantity');
  return `stock ${before} -> ${after}`;
});

await check('receiving more than ordered is refused', async () => {
  const admin = await as('admin');
  const r = await admin.post(`/api/purchase-orders/${poId}/receive`, { lines: [
    { poLineId: lineIds[0], qty: 50, lot: 'LOT-B', expiry: '2027-07-31' }] });
  eq(r.status, 409, 'over-receipt refused');
  eq(r.body.error, 'over_receipt', 'code');
  const po = await admin.get(`/api/purchase-orders/${poId}`);
  eq(po.body.lines[0].qty_received, 8, 'line unchanged after refusal');
  return 'refused, nothing written';
});

await check('a receipt line needs a lot and an expiry', async () => {
  const admin = await as('admin');
  const r = await admin.post(`/api/purchase-orders/${poId}/receive`, { lines: [
    { poLineId: lineIds[1], qty: 2 }] });
  eq(r.status, 400, 'missing lot/expiry refused');
  eq(r.body.error, 'lot_required', 'code');
  return 'stock receipt requires traceability';
});

await check('completing the order closes it and blocks further receipts', async () => {
  const admin = await as('admin');
  const rest = await admin.post(`/api/purchase-orders/${poId}/receive`, { lines: [
    { poLineId: lineIds[0], qty: 12, lot: 'LOT-C', expiry: '2027-08-31' },
    { poLineId: lineIds[1], qty: 10, lot: 'LOT-D', expiry: '2027-09-30' }] });
  eq(rest.status, 201, 'receive the balance');
  eq(rest.body.status, 'received', 'fully received');
  const again = await admin.post(`/api/purchase-orders/${poId}/receive`, { lines: [
    { poLineId: lineIds[0], qty: 1, lot: 'LOT-E', expiry: '2027-10-31' }] });
  eq(again.status, 409, 'closed order not receivable');
  const po = await admin.get(`/api/purchase-orders/${poId}`);
  eq(po.body.receipts.length, 2, 'two receipts recorded');
  return `${po.body.receipts.length} receipts, order received`;
});

await check('roles are enforced', async () => {
  const nurse = await as('nurse');
  eq((await nurse.get('/api/purchase-orders')).status, 403, 'nurse has no purchasing rights');
  const billing = await as('billing');
  eq((await billing.post('/api/suppliers', { code: 'X', name: 'X' })).status, 403, 'billing cannot create suppliers');
  const admin = await as('admin');
  eq((await admin.get('/api/suppliers')).status, 200, 'admin reads suppliers');
  return 'nurse 403, billing 403, admin 200';
});

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(56)} ${r.detail}`);
console.log(`\nProcurement suite: ${results.length - failed}/${results.length} passed`);
await new Promise((r) => app.server.close(r));
await mock.close?.();
process.exit(failed ? 1 : 0);
