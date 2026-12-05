/**
 * Supplier credit memos (AP): the return becomes a credit document, the invoice it settles falls, and no money
 * moves until an authorised supplier refund does. Duplicate credits, duplicate allocations, excess allocation and
 * excess refund are all refused, and the ledger is untouched by the credit itself.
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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-credits-'));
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
const physician = await as('physician');

// ---- stage: a delivered order, a return against its receipt line, and a supplier invoice to credit ----------
let supplierId = null;
let invoiceId = null;
let invoiceTotal = 0;
let ret = null;
let accountId = null;
let secondCredit = null;

await check('stage a delivery, a return and a supplier invoice', async () => {
  const sup = await physician.post('/api/suppliers', { code: 'SUP-CR-' + Date.now(), name: 'Credit Supplies' });
  eq(sup.status, 201, `supplier (${JSON.stringify(sup.body)})`);
  supplierId = sup.body.id;

  const po = await physician.post('/api/purchase-orders', {
    supplierId, lines: [{ itemCode: 'AMOX-500', description: 'Amoxicillin 500mg', qty: 20, unitCostCents: 250 }],
  });
  eq(po.status, 201, `po (${JSON.stringify(po.body)})`);
  await physician.post(`/api/purchase-orders/${po.body.id}/order`, {});
  const rec = await physician.post(`/api/purchase-orders/${po.body.id}/receive`, {
    lines: [{ poLineId: po.body.lines[0].id, qty: 20, lot: 'CR-LOT-1', expiry: '2028-06-30' }],
  });
  eq(rec.status, 201, `receive (${JSON.stringify(rec.body)})`);

  const retable = await physician.get(`/api/purchase-orders/${po.body.id}/returnable`);
  const line = retable.body.lines[0];
  const made = await physician.post('/api/supplier-returns', {
    poId: po.body.id, reason: 'damaged in transit',
    lines: [{ receiptLineId: line.receiptLineId, qty: 4 }],
  });
  eq(made.status, 201, `return (${JSON.stringify(made.body)})`);
  ret = made.body;
  eq(ret.creditCents, 1000, 'credit is 4 x 250');

  const acct = await billing.post('/api/bank/accounts', { name: 'AP Test Account ' + Date.now(), kind: 'bank', openingBalanceCents: 100000 });
  eq(acct.status, 201, `account (${JSON.stringify(acct.body)})`);
  accountId = acct.body.id;

  const inv = await billing.post('/api/supplier-invoices', {
    supplierId, poId: po.body.id, number: 'SUP-CR-INV-1', invoiceDate: '2026-12-01',
    lines: [{ qtyInvoiced: 20, unitCostCents: 250, description: 'Amoxicillin 500mg' }],
  });
  eq(inv.status, 201, `invoice (${JSON.stringify(inv.body)})`);
  invoiceId = inv.body.id;
  invoiceTotal = 5000;
  await billing.post(`/api/supplier-invoices/${invoiceId}/match`, {});
  await billing.post(`/api/supplier-invoices/${invoiceId}/approve`, {});
  return `return ${ret.reference} credit ${ret.creditCents}c, invoice ${invoiceId} total ${invoiceTotal}c`;
});

// ---- issuing ---------------------------------------------------------------
let credit = null;
await check('a return issues one credit memo and moves no money', async () => {
  const before = db.prepare('select count(*) c from bank_transaction').get().c;
  const r = await billing.post(`/api/supplier-returns/${ret.id}/credit`, {});
  eq(r.status, 201, `issue (${JSON.stringify(r.body)})`);
  credit = r.body;
  eq(credit.amountCents, 1000, 'credit amount');
  eq(credit.state, 'open', 'a fresh credit is open');
  eq(credit.unappliedCents, 1000, 'nothing applied yet');
  assert(/^SC-\d{8}-\d{4}$/.test(credit.number), `credit number looks wrong: ${credit.number}`);
  const after = db.prepare('select count(*) c from bank_transaction').get().c;
  eq(after, before, 'issuing a credit must not touch the bank ledger');
  const retRow = db.prepare('select credit_state from supplier_return where id = ?').get(ret.id).credit_state;
  eq(retRow, 'applied', 'the return records that a credit took its value up');
  return `${credit.number} for ${credit.amountCents}c, ledger unchanged`;
});

await check('the same return cannot be credited twice', async () => {
  const again = await billing.post(`/api/supplier-returns/${ret.id}/credit`, {});
  eq(again.status, 409, `second issue (${JSON.stringify(again.body)})`);
  eq(again.body.error, 'credit_exists', 'error code');
  eq(db.prepare('select count(*) c from supplier_credit where return_id = ?').get(ret.id).c, 1, 'still one credit');
  return 'refused as credit_exists';
});

await check('a repeated issue with the same idempotency key answers with the same credit', async () => {
  // stage a second return so the key, not the return, is what is being tested
  const retable = await physician.get(`/api/purchase-orders/${db.prepare('select po_id from supplier_return where id = ?').get(ret.id).po_id}/returnable`);
  const line = retable.body.lines[0];
  const poId = db.prepare('select po_id from supplier_return where id = ?').get(ret.id).po_id;
  const made = await physician.post('/api/supplier-returns', {
    poId, reason: 'wrong item', lines: [{ receiptLineId: line.receiptLineId, qty: 2 }],
  });
  eq(made.status, 201, `second return (${JSON.stringify(made.body)})`);
  const key = 'credit-key-' + Date.now();
  const first = await billing.post(`/api/supplier-returns/${made.body.id}/credit`, { idempotencyKey: key });
  eq(first.status, 201, `first (${JSON.stringify(first.body)})`);
  const second = await billing.post(`/api/supplier-returns/${made.body.id}/credit`, { idempotencyKey: key });
  eq(second.status, 201, `replay (${JSON.stringify(second.body)})`);
  eq(second.body.id, first.body.id, 'replay returns the same credit');
  secondCredit = first.body;
  return `replayed ${first.body.number}`;
});

await check('a clinical role cannot issue a credit memo', async () => {
  const r = await nurse.post(`/api/supplier-returns/${ret.id}/credit`, {});
  eq(r.status, 403, `nurse (${JSON.stringify(r.body)})`);
  return 'nurse refused';
});

// ---- allocating ------------------------------------------------------------
await check('allocating the credit reduces what the invoice owes, without a payment', async () => {
  const before = await billing.get(`/api/supplier-invoices/${invoiceId}`);
  eq(before.body.outstanding_cents, invoiceTotal, 'invoice starts fully outstanding');
  const paymentsBefore = db.prepare('select count(*) c from supplier_payment').get().c;

  const r = await billing.post(`/api/supplier-credits/${credit.id}/allocate`, { invoiceId, amountCents: 600 });
  eq(r.status, 200, `allocate (${JSON.stringify(r.body)})`);
  eq(r.body.invoiceOutstandingCents, invoiceTotal - 600, 'invoice outstanding falls by the allocation');
  eq(r.body.credit.state, 'partially_applied', 'credit is partially applied');
  eq(r.body.credit.unappliedCents, 400, 'unapplied balance');

  const after = await billing.get(`/api/supplier-invoices/${invoiceId}`);
  eq(after.body.credited_cents, 600, 'invoice records the credit');
  eq(after.body.paid_cents, 0, 'no money was paid');
  const paymentsAfter = db.prepare('select count(*) c from supplier_payment').get().c;
  eq(paymentsAfter, paymentsBefore, 'allocation must not create a supplier payment');
  return `invoice ${invoiceTotal} -> ${after.body.outstanding_cents} cents outstanding`;
});

await check('a duplicate draw is stopped by the caps, not by refusing the invoice', async () => {
  const r = await billing.post(`/api/supplier-credits/${credit.id}/allocate`, { invoiceId, amountCents: 600 });
  eq(r.status, 409, `duplicate draw (${JSON.stringify(r.body)})`);
  eq(r.body.error, 'excess_allocation', 'error code');
  eq(db.prepare('select coalesce(sum(amount_cents),0) v from supplier_credit_allocation where credit_id = ?').get(credit.id).v,
    600, 'the first draw is untouched');
  return 'second 600 refused: only 400 of the credit is unapplied';
});

await check('an allocation beyond the unapplied balance is refused', async () => {
  const other = db.prepare(`insert into supplier_invoice (supplier_id, number, invoice_date, currency, total_cents, status, created_by)
                            values (?,?,?,?,?,?,?)`)
    .run(supplierId, 'SUP-CR-INV-2-' + Date.now(), '2026-12-01', 'SAR', 900, 'approved', null).lastInsertRowid;
  db.prepare(`insert into supplier_invoice_line (invoice_id, description, qty_invoiced, unit_cost_cents, amount_cents)
              values (?,?,?,?,?)`).run(Number(other), 'freight', 1, 900, 900);
  const r = await billing.post(`/api/supplier-credits/${credit.id}/allocate`, { invoiceId: Number(other), amountCents: 500 });
  eq(r.status, 409, `excess (${JSON.stringify(r.body)})`);
  eq(r.body.error, 'excess_allocation', 'error code');
  eq(db.prepare('select count(*) c from supplier_credit_allocation where credit_id = ?').get(credit.id).c, 1, 'no second allocation row');
  return 'refused as excess_allocation';
});

await check('a credit is refused against another supplier\'s invoice', async () => {
  const sup2 = await physician.post('/api/suppliers', { code: 'SUP-CR-OTHER-' + Date.now(), name: 'Other Supplies' });
  const inv = await billing.post('/api/supplier-invoices', {
    supplierId: sup2.body.id, number: 'OTHER-INV-1', invoiceDate: '2026-12-01',
    lines: [{ qtyInvoiced: 1, unitCostCents: 100 }],
  });
  const r = await billing.post(`/api/supplier-credits/${credit.id}/allocate`, { invoiceId: inv.body.id, amountCents: 100 });
  eq(r.status, 400, `mismatch (${JSON.stringify(r.body)})`);
  eq(r.body.error, 'invoice_supplier_mismatch', 'error code');
  return 'refused as invoice_supplier_mismatch';
});

await check('the remainder can be drawn against the same invoice, and the credit closes', async () => {
  const r = await billing.post(`/api/supplier-credits/${credit.id}/allocate`, { invoiceId, amountCents: 400 });
  eq(r.status, 200, `remainder (${JSON.stringify(r.body)})`);
  eq(r.body.credit.unappliedCents, 0, 'nothing unapplied');
  eq(r.body.credit.state, 'applied', 'the credit is fully applied');
  eq(r.body.invoiceOutstandingCents, invoiceTotal - 1000, 'invoice falls by the whole credit');
  const again = await billing.post(`/api/supplier-credits/${credit.id}/allocate`, { invoiceId, amountCents: 1 });
  eq(again.status, 409, `third draw (${JSON.stringify(again.body)})`);
  eq(again.body.error, 'excess_allocation', 'a spent credit cannot be drawn again');
  return `two draws (600 + 400) settled 1000 of ${invoiceTotal}c`;
});

await check('an unapplied credit is visible as a supplier position, not as cash', async () => {
  const r = await billing.get('/api/supplier-credits/unapplied');
  eq(r.status, 200, `unapplied (${JSON.stringify(r.body)})`);
  assert(r.body.total_unapplied_cents >= 500, `expected at least 500 unapplied, got ${r.body.total_unapplied_cents}`);
  const mine = r.body.credits.find((c) => c.id === secondCredit.id);
  eq(mine.unappliedCents, 500, 'the second credit is still untouched');
  return `${r.body.total_unapplied_cents}c unapplied across ${r.body.credits.length} credits`;
});

// ---- refunds ---------------------------------------------------------------
await check('a supplier refund needs the refund right as well as AP', async () => {
  const r = await physician.post(`/api/supplier-credits/${secondCredit.id}/refund`, {
    accountId, amountCents: 100,
  });
  eq(r.status, 403, `physician refund (${JSON.stringify(r.body)})`);
  return 'physician refused: no refund.issue';
});

await check('an authorised refund deposits the money and reduces the unapplied balance', async () => {
  const before = db.prepare('select count(*) c from bank_transaction where account_id = ?').get(accountId).c;
  const r = await billing.post(`/api/supplier-credits/${secondCredit.id}/refund`, {
    accountId, amountCents: 500, reference: 'supplier bank transfer',
  });
  eq(r.status, 201, `refund (${JSON.stringify(r.body)})`);
  eq(r.body.credit.refundedCents, 500, 'refunded');
  eq(r.body.credit.unappliedCents, 0, 'nothing unapplied left');
  const after = db.prepare('select count(*) c from bank_transaction where account_id = ?').get(accountId).c;
  eq(after, before + 1, 'one bank entry for the refund');
  const entry = db.prepare('select kind, amount_cents from bank_transaction where account_id = ? order by id desc limit 1').get(accountId);
  eq(entry.kind, 'deposit', 'the refund is money in');
  eq(entry.amount_cents, 500, 'for the refunded amount');
  return `refund ${r.body.refundId} deposited 500c`;
});

await check('a refund beyond the unapplied balance is refused', async () => {
  const r = await billing.post(`/api/supplier-credits/${secondCredit.id}/refund`, { accountId, amountCents: 100 });
  eq(r.status, 409, `excess refund (${JSON.stringify(r.body)})`);
  eq(r.body.error, 'excess_refund', 'error code');
  return 'refused as excess_refund';
});

await check('the credit and its allocations are append-only', async () => {
  let threw = null;
  try { db.prepare('update supplier_credit set amount_cents = 1 where id = ?').run(credit.id); }
  catch (err) { threw = String(err.message); }
  assert(threw && /append-only/.test(threw), `update should be refused, got ${threw}`);
  let threwAlloc = null;
  try { db.prepare('delete from supplier_credit_allocation where credit_id = ?').run(credit.id); }
  catch (err) { threwAlloc = String(err.message); }
  assert(threwAlloc && /append-only/.test(threwAlloc), `delete should be refused, got ${threwAlloc}`);
  return 'update and delete refused by trigger';
});

await check('the whole chain is in the audit trail', async () => {
  const actions = db.prepare(`select action from audit_event where entity = 'supplier_credit' order by id`).all().map((r) => r.action);
  for (const a of ['supplier_credit.issue', 'supplier_credit.allocate', 'supplier_credit.refund']) {
    assert(actions.includes(a), `missing ${a} in ${JSON.stringify(actions)}`);
  }
  return actions.join(', ');
});

// ---- print ---------------------------------------------------------------
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(68)} ${r.detail}`);
console.log(`supplier credit suite: ${results.length - failed}/${results.length} passed`);
await new Promise((r) => app.server.close(r));
await mock.close?.();
process.exit(failed ? 1 : 0);
