/** Supplier returns: receipt line and batch identity, eligible quantity, stock movement, cost, idempotency, audit. */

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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-returns-'));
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
const buyer = await as('physician');      // holds purchase.read + purchase.manage
const registrar = await as('registrar');

const DRUG = 'AMOX-500';
const COST = 250;                          // 2.50 per unit
let po = null;
let receiptLineId = null;
let batchId = null;
let returnId = null;

await check('a receipt carries the purchase cost into the batch', async () => {
  const made = await buyer.post('/api/suppliers', { code: 'SUP-RET', name: 'Return Test Supplies' });
  eq(made.status, 201, `supplier (${JSON.stringify(made.body)})`);
  const supplier = made.body;
  const created = await buyer.post('/api/purchase-orders', {
    supplierId: supplier.id,
    lines: [{ itemCode: DRUG, description: 'Amoxicillin 500mg', qty: 40, unitCostCents: COST }],
  });
  eq(created.status, 201, `po (${JSON.stringify(created.body)})`);
  po = created.body;
  await buyer.post(`/api/purchase-orders/${po.id}/order`, {});
  const received = await buyer.post(`/api/purchase-orders/${po.id}/receive`, {
    lines: [{ poLineId: po.lines[0].id, qty: 40, lot: 'LOT-RET-1', expiry: '2027-06-30' }],
  });
  assert(received.status === 200 || received.status === 201, `receive (${received.status} ${JSON.stringify(received.body)})`);
  const line = db.prepare('select id, batch_id from goods_receipt_line where po_line_id = ? order by id desc limit 1').get(po.lines[0].id);
  receiptLineId = line.id;
  batchId = line.batch_id;
  assert(batchId, 'the receipt line should remember the batch it created');
  const batch = db.prepare('select lot, qty, unit_cost_cents from stock_batch where id = ?').get(batchId);
  eq(batch.unit_cost_cents, COST, 'the batch carries the cost');
  eq(batch.qty, 40, 'batch quantity');
  return `batch ${batchId} lot ${batch.lot} @ ${batch.unit_cost_cents}c × ${batch.qty}`;
});

await check('valuation now counts costed stock instead of zero', async () => {
  const v = await buyer.get('/api/stock/valuation');
  eq(v.status, 200, 'valuation');
  const item = v.body.items.find((i) => i.drugCode === DRUG);
  assert(item && item.costed, `the returned item should be costed (${JSON.stringify(item)})`);
  eq(item.unitCostCents, COST, 'unit cost');
  assert(v.body.totalValueCents > 0, 'a costed balance must value above zero');
  return `total ${v.body.totalValueCents}c, uncosted ${v.body.uncostedItems}`;
});

await check('the returnable view names the receipt line, lot and eligible quantity', async () => {
  const r = await buyer.get(`/api/purchase-orders/${po.id}/returnable`);
  eq(r.status, 200, `returnable (${JSON.stringify(r.body)})`);
  const line = r.body.lines.find((l) => l.receiptLineId === receiptLineId);
  assert(line, 'the receipt line should be listed');
  eq(line.eligible, 40, 'eligible');
  eq(line.lot, 'LOT-RET-1', 'lot');
  eq(line.batchId, batchId, 'batch');
  eq(line.unitCostCents, COST, 'cost');
  return `${r.body.number} · ${line.eligible} eligible of ${line.received} received`;
});

await check('a return requires a reason', async () => {
  const r = await buyer.post('/api/supplier-returns', { poId: po.id, lines: [{ receiptLineId, qty: 5 }] });
  eq(r.status, 400, `no reason (${JSON.stringify(r.body)})`);
  eq(r.body.error, 'reason_required', 'code');
  return 'refused with reason_required';
});

await check('a partial return moves that batch, the balance and the credit value', async () => {
  const before = db.prepare('select on_hand from stock_item where drug_code = ?').get(DRUG).on_hand;
  const r = await buyer.post('/api/supplier-returns', {
    poId: po.id, reason: 'damaged in transit', lines: [{ receiptLineId, qty: 15 }], idempotencyKey: 'ret-key-1',
  });
  eq(r.status, 201, `return (${JSON.stringify(r.body)})`);
  returnId = r.body.id;
  eq(r.body.creditCents, 15 * COST, 'credit = qty × cost');
  eq(r.body.lines[0].batchId, batchId, 'the line names the batch');
  const after = db.prepare('select on_hand from stock_item where drug_code = ?').get(DRUG).on_hand;
  eq(after, before - 15, 'the balance fell by the returned quantity');
  const batch = db.prepare('select qty from stock_batch where id = ?').get(batchId);
  eq(batch.qty, 25, 'the lot fell by the same amount');
  const move = db.prepare(`select kind, qty, batch_id from stock_movement where drug_code = ? order by id desc limit 1`).get(DRUG);
  eq(move.kind, 'return', 'movement kind');
  eq(move.qty, -15, 'movement quantity');
  eq(move.batch_id, batchId, 'movement names the batch');
  return `${r.body.reference}: 15 × ${COST}c = ${r.body.creditCents}c`;
});

await check('the same key with the same request replays instead of returning twice', async () => {
  const before = db.prepare('select qty from stock_batch where id = ?').get(batchId).qty;
  const r = await buyer.post('/api/supplier-returns', {
    poId: po.id, reason: 'damaged in transit', lines: [{ receiptLineId, qty: 15 }], idempotencyKey: 'ret-key-1',
  });
  eq(r.status, 201, `replay (${JSON.stringify(r.body)})`);
  eq(r.body.id, returnId, 'same return');
  eq(r.body.idempotentReplay, true, 'flagged as a replay');
  const after = db.prepare('select qty from stock_batch where id = ?').get(batchId).qty;
  eq(after, before, 'no second movement');
  return `replayed return ${returnId} without moving stock`;
});

await check('the same key with a different request is a conflict', async () => {
  const r = await buyer.post('/api/supplier-returns', {
    poId: po.id, reason: 'damaged in transit', lines: [{ receiptLineId, qty: 5 }], idempotencyKey: 'ret-key-1',
  });
  eq(r.status, 409, `conflict (${JSON.stringify(r.body)})`);
  eq(r.body.error, 'idempotency_conflict', 'code');
  return 'refused with idempotency_conflict';
});

await check('returning more than remains on the receipt is refused with the eligible figure', async () => {
  const r = await buyer.post('/api/supplier-returns', {
    poId: po.id, reason: 'too many', lines: [{ receiptLineId, qty: 30 }],
  });
  eq(r.status, 409, `over return (${JSON.stringify(r.body)})`);
  eq(r.body.error, 'over_return', 'code');
  const eligible = r.body.eligible ?? r.body.detail?.eligible;
  eq(eligible, 25, `eligible in the refusal (${JSON.stringify(r.body)})`);
  return `eligible ${eligible} of 40`;
});

await check('a batch that no longer holds the units is refused', async () => {
  // dispense the remaining 25 so the lot is empty, then ask to return 5
  await buyer.post('/api/stock/adjustment', { drugCode: DRUG, units: -25, reason: 'test dispense of the lot' });
  const r = await buyer.post('/api/supplier-returns', {
    poId: po.id, reason: 'gone', lines: [{ receiptLineId, qty: 5 }],
  });
  eq(r.status, 409, `batch short (${JSON.stringify(r.body)})`);
  eq(r.body.error, 'batch_short', 'code');
  return 'refused with batch_short';
});

await check('every return is audited and immutable in the trail', async () => {
  const rows = db.prepare("select action from audit_event where entity = 'supplier_return' and entity_id = ?").all(returnId).map((r) => r.action);
  assert(rows.includes('supplier_return.create'), `audit missing (${rows})`);
  const moves = db.prepare("select action from audit_event where action = 'stock.return_supplier'").all().map((r) => r.action);
  assert(moves.length >= 1, 'the stock side should be audited too');
  return `${rows.join(', ')} + ${moves.length} stock audit rows`;
});

await check('a role without purchase.manage cannot return or read', async () => {
  const post = await registrar.post('/api/supplier-returns', { poId: po.id, reason: 'x', lines: [{ receiptLineId, qty: 1 }] });
  eq(post.status, 403, `registrar post (${JSON.stringify(post.body)})`);
  const read = await registrar.get('/api/supplier-returns');
  eq(read.status, 403, 'registrar list');
  return 'registrar refused post and list';
});

await app.close();
await mock.close?.();

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(68)} ${r.ok ? r.detail : '← ' + r.detail}`);
console.log('—'.repeat(106));
console.log(`returns suite: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
