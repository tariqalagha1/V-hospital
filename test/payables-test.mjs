/** Accounts payable: three-way matching, duplicates, partial payment, AP balances, ledger effect. */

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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-ap-'));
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
const billing = await as('billing');
const nurse = await as('nurse');
const admin = await as('admin');

// supplier, purchase order and a goods receipt the invoice can be matched against
const sup = await admin.post('/api/suppliers', { code: 'SUP-AP', name: 'AP Test Supplies', termsDays: 30 });
const supplierId = sup.body.id;
const po = await admin.post('/api/purchase-orders', { supplierId, lines: [{ itemCode: 'AMOX-500', qty: 100, unitCostCents: 120 }] });
const poId = po.body.id;
const poLineId = db.prepare('select id from po_line where po_id = ?').get(poId).id;
await admin.post('/api/purchase-orders/' + poId + '/order', {});
await admin.post('/api/purchase-orders/' + poId + '/receive', {
  lines: [{ poLineId, qty: 100, lot: 'LOT-AP-1', expiry: '2028-01-31' }] });
const account = await billing.post('/api/bank/accounts', { name: 'AP cash', kind: 'cash', openingBalanceCents: 500000 });
const accountId = account.body.id;

const today = new Date().toISOString().slice(0, 10);
let invoiceId;

await check('an invoice is booked against the purchase order', async () => {
  const r = await billing.post('/api/supplier-invoices', { supplierId, poId, number: 'INV-AP-1',
    invoiceDate: today, dueDate: today, lines: [{ poLineId, itemCode: 'AMOX-500', qtyInvoiced: 100, unitCostCents: 120 }] });
  eq(r.status, 201, 'status');
  invoiceId = r.body.id;
  eq(r.body.total_cents, 12000, 'total from the lines');
  eq(r.body.status, 'received', 'booked, not yet matched');
});

await check('the same supplier invoice number cannot be booked twice', async () => {
  const r = await billing.post('/api/supplier-invoices', { supplierId, number: 'INV-AP-1', invoiceDate: today,
    lines: [{ poLineId, qtyInvoiced: 10, unitCostCents: 100 }] });
  eq(r.status, 409, 'status');
  eq(r.body.error, 'duplicate_invoice', 'error');
});

await check('three-way match succeeds when invoice, order and receipt agree', async () => {
  const r = await billing.post('/api/supplier-invoices/' + invoiceId + '/match', {});
  eq(r.status, 200, 'status');
  eq(r.body.match_state, 'matched', 'match state');
  eq(r.body.status, 'matched', 'status');
  eq(r.body.variance_cents, 0, 'no variance');
  const line = r.body.lines[0];
  eq(line.match_verdict, 'matched', 'line verdict');
  eq(line.qty_received, 100, 'receipt quantity recorded on the line');
});

await check('an invoice above the received quantity is a quantity variance', async () => {
  const r = await billing.post('/api/supplier-invoices', { supplierId, poId, number: 'INV-AP-2', invoiceDate: today,
    lines: [{ poLineId, itemCode: 'AMOX-500', qtyInvoiced: 150, unitCostCents: 120 }] });
  eq(r.status, 201, 'booked');
  const m = await billing.post('/api/supplier-invoices/' + r.body.id + '/match', {});
  eq(m.body.match_state, 'variance', 'variance state');
  eq(m.body.status, 'disputed', 'disputed');
  assert(m.body.variance_cents !== 0, 'a variance amount is recorded');
  eq(m.body.lines[0].match_verdict, 'qty_variance', 'line verdict');
});

await check('a price difference is its own verdict', async () => {
  const r = await billing.post('/api/supplier-invoices', { supplierId, poId, number: 'INV-AP-3', invoiceDate: today,
    lines: [{ poLineId, itemCode: 'AMOX-500', qtyInvoiced: 50, unitCostCents: 150 }] });
  const m = await billing.post('/api/supplier-invoices/' + r.body.id + '/match', {});
  eq(m.body.lines[0].match_verdict, 'price_variance', 'line verdict');
  eq(m.body.status, 'disputed', 'disputed');
});

await check('an invoice with no receipt cannot be matched', async () => {
  const po2 = await admin.post('/api/purchase-orders', { supplierId, lines: [{ itemCode: 'ASP-300', qty: 10, unitCostCents: 100 }] });
  const line2 = db.prepare('select id from po_line where po_id = ?').get(po2.body.id).id;
  const r = await billing.post('/api/supplier-invoices', { supplierId, poId: po2.body.id, number: 'INV-AP-4', invoiceDate: today,
    lines: [{ poLineId: line2, qtyInvoiced: 10, unitCostCents: 100 }] });
  const m = await billing.post('/api/supplier-invoices/' + r.body.id + '/match', {});
  eq(m.body.lines[0].match_verdict, 'no_receipt', 'line verdict');
});

await check('approval requires a match first', async () => {
  const r = await billing.post('/api/supplier-invoices', { supplierId, number: 'INV-AP-5', invoiceDate: today,
    lines: [{ qtyInvoiced: 5, unitCostCents: 100 }] });
  const early = await billing.post('/api/supplier-invoices/' + r.body.id + '/approve', {});
  eq(early.status, 409, 'status');
  eq(early.body.error, 'not_matched', 'error');
});

await check('a matched invoice can be approved and then partially paid', async () => {
  const approved = await billing.post('/api/supplier-invoices/' + invoiceId + '/approve', {});
  eq(approved.status, 200, 'approved');
  const pay = await billing.post('/api/supplier-payments', { supplierId, accountId,
    allocations: [{ invoiceId, amountCents: 5000 }], reference: 'partial' });
  eq(pay.status, 201, 'pay status');
  eq(pay.body.amount_cents, 5000, 'paid amount');
  const inv = await billing.get('/api/supplier-invoices/' + invoiceId);
  eq(inv.body.paid_cents, 5000, 'allocation recorded');
  eq(inv.body.outstanding_cents, 7000, 'balance remains');
  eq(inv.body.status, 'approved', 'not yet fully paid');
});

await check('the bank ledger took the money out', async () => {
  const acct = await billing.get('/api/bank/accounts/' + accountId);
  eq(acct.body.balance_cents, 495000, 'account fell by the payment');
  const tx = db.prepare("select count(*) c from bank_transaction where kind = 'withdrawal'").get().c;
  eq(tx, 1, 'one withdrawal on the ledger');
});

await check('a payment beyond the outstanding balance is refused', async () => {
  const r = await billing.post('/api/supplier-payments', { supplierId, accountId,
    allocations: [{ invoiceId, amountCents: 999999 }] });
  eq(r.status, 409, 'status');
  eq(r.body.error, 'overpayment', 'error');
});

await check('paying the balance closes the invoice', async () => {
  const r = await billing.post('/api/supplier-payments', { supplierId, accountId, allocations: [{ invoiceId }] });
  eq(r.status, 201, 'status');
  eq(r.body.amount_cents, 7000, 'settled the remainder');
  const inv = await billing.get('/api/supplier-invoices/' + invoiceId);
  eq(inv.body.status, 'paid', 'invoice paid');
  eq(inv.body.outstanding_cents, 0, 'nothing outstanding');
});

await check('a retried payment with the same idempotency key is refused', async () => {
  const first = await billing.post('/api/supplier-payments', { supplierId, accountId,
    allocations: [{ invoiceId: db.prepare("select id from supplier_invoice where number = 'INV-AP-2'").get().id }],
    idempotencyKey: 'pay-retry-1' });
  assert(first.status === 201 || first.status === 409, 'first attempt returns a decision');
  const again = await billing.post('/api/supplier-payments', { supplierId, accountId,
    allocations: [{ invoiceId: db.prepare("select id from supplier_invoice where number = 'INV-AP-2'").get().id }],
    idempotencyKey: 'pay-retry-1' });
  eq(again.status, 409, 'status');
  eq(again.body.error, 'duplicate_payment', 'error');
});

await check('payables summary reports the outstanding balance', async () => {
  const r = await billing.get('/api/payables/summary');
  eq(r.status, 200, 'status');
  const row = r.body.suppliers.find((s) => s.supplier_id === supplierId);
  assert(row, 'supplier listed');
  assert(row.outstanding_cents > 0, 'still owes something');
  eq(r.body.total_outstanding_cents >= row.outstanding_cents, true, 'total covers the supplier');
});

await check('a clinical role cannot read or write payables', async () => {
  const read = await nurse.get('/api/supplier-invoices');
  eq(read.status, 403, 'read refused');
  const write = await nurse.post('/api/supplier-payments', { supplierId, accountId, allocations: [] });
  eq(write.status, 403, 'write refused');
});

await check('payments are append-only', async () => {
  let threw = false;
  try { db.prepare('update supplier_payment set amount_cents = 1 where id = 1').run(); } catch { threw = true; }
  assert(threw, 'editing a payment must be refused');
  let threwDelete = false;
  try { db.prepare('delete from supplier_payment where id = 1').run(); } catch { threwDelete = true; }
  assert(threwDelete, 'deleting a payment must be refused');
});

const passed = results.filter((r) => r.ok).length;
for (const r of results) if (!r.ok) console.log(`FAIL ${r.name}: ${r.detail}`);
console.log(`Payables suite: ${passed}/${results.length} passed`);
await new Promise((r) => app.server.close(r));
await mock.close?.();
process.exit(failed ? 1 : 0);
