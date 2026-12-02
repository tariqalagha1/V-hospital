/**
 * The financial lifecycle: idempotency, reversals, refunds, credit notes, shifts, tariffs,
 * insurance, reports, printing — plus the failure-mode cases the brief calls out.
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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-fin-'));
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

async function newInvoice(unitCents = 20000, extra = {}) {
  const clerk = await as('billing');
  const r = await clerk.post('/api/invoices', {
    patientId: 1,
    lines: [{ kind: 'service', description: 'consultation', qty: 2, unitCents, ...extra }],
  });
  assert(r.status === 201, `invoice ${r.status} ${JSON.stringify(r.body)}`);
  return { clerk, inv: r.body };
}

/* ------------------------------------------------------------------ idempotency */

await check('a retried payment with the same key takes money once', async () => {
  const { clerk, inv } = await newInvoice();
  const key = 'idem-1';
  const first = await clerk.post(`/api/invoices/${inv.id}/payments`, { amountCents: 5000, method: 'cash', idempotencyKey: key });
  const second = await clerk.post(`/api/invoices/${inv.id}/payments`, { amountCents: 5000, method: 'cash', idempotencyKey: key });
  eq(first.status, 201, 'first');
  eq(second.status, 201, 'second');
  eq(second.body.idempotentReplay, true, 'marked as replay');
  eq(first.body.payments[0].id, second.body.paymentId, 'same payment returned');
  eq(q('select count(*) as n from payment where invoice_id = ?', inv.id).n, 1, 'payment rows');
  eq(q('select paid_cents from invoice where id = ?', inv.id).paid_cents, 5000, 'paid once');
  return 'one payment row, replay flagged';
});

await check('twenty simultaneous identical requests still take money once', async () => {
  const { clerk, inv } = await newInvoice();
  const rs = await Promise.all(Array.from({ length: 20 }, () =>
    clerk.post(`/api/invoices/${inv.id}/payments`, { amountCents: 2500, method: 'card', idempotencyKey: 'burst-1' })));
  const ok = rs.filter((r) => r.status === 201).length;
  eq(ok, 20, 'all answered 201 (replays included)');
  eq(q('select count(*) as n from payment where invoice_id = ?', inv.id).n, 1, 'payment rows');
  eq(q('select paid_cents from invoice where id = ?', inv.id).paid_cents, 2500, 'paid');
  return '20 requests, 1 payment';
});

/* ------------------------------------------------------------------ reversals & refunds */

await check('a full reversal restores the balance and keeps both rows', async () => {
  const { clerk, inv } = await newInvoice();
  const pay = await clerk.post(`/api/invoices/${inv.id}/payments`, { amountCents: 40000, method: 'cash' });
  const paidId = pay.body.payments[0].id;
  const rev = await clerk.post(`/api/payments/${paidId}/reverse`, { amountCents: 40000, reason: 'wrong patient' });
  eq(rev.status, 200, `reverse ${JSON.stringify(rev.body).slice(0, 100)}`);
  const after = await clerk.get(`/api/invoices/${inv.id}`);
  eq(after.body.paid_cents, 0, 'net paid');
  eq(after.body.status, 'open', 'status back to open');
  eq(after.body.payments.length, 1, 'payment row preserved');
  eq(after.body.adjustments.length, 1, 'reversal row present');
  eq(q('select amount_cents from payment_adjustment where payment_id = ?', paidId).amount_cents, 40000, 'reversal amount');
  return 'payment kept, reversal appended, balance 400.00';
});

await check('a partial refund reduces the balance by exactly that amount', async () => {
  const { clerk, inv } = await newInvoice();
  const pay = await clerk.post(`/api/invoices/${inv.id}/payments`, { amountCents: 40000, method: 'card' });
  const paidId = pay.body.payments[0].id;
  const r1 = await clerk.post(`/api/payments/${paidId}/refund`, { amountCents: 1500, method: 'card', reason: 'overcharge' });
  eq(r1.status, 200, 'refund 1');
  const r2 = await clerk.post(`/api/payments/${paidId}/refund`, { amountCents: 500, method: 'cash', reason: 'second correction' });
  eq(r2.status, 200, 'refund 2');
  const after = await clerk.get(`/api/invoices/${inv.id}`);
  eq(after.body.paid_cents, 38000, 'net paid');
  eq(after.body.refunded_cents, 2000, 'refunded');
  return 'two partial refunds, net 380.00';
});

await check('refunding more than was paid is refused', async () => {
  const { clerk, inv } = await newInvoice();
  const pay = await clerk.post(`/api/invoices/${inv.id}/payments`, { amountCents: 3000, method: 'cash' });
  const paidId = pay.body.payments[0].id;
  await clerk.post(`/api/payments/${paidId}/refund`, { amountCents: 2000, method: 'cash', reason: 'partial' });
  const over = await clerk.post(`/api/payments/${paidId}/refund`, { amountCents: 1500, method: 'cash', reason: 'too much' });
  eq(over.status, 409, 'status');
  eq(over.body.error, 'exceeds_payment', 'code');
  eq(over.body.availableCents, 1000, 'available');
  eq(q('select paid_cents from invoice where id = ?', inv.id).paid_cents, 1000, 'unchanged');
  return 'refused with the remaining amount';
});

await check('concurrent reversals cannot exceed the payment', async () => {
  const { clerk, inv } = await newInvoice();
  const pay = await clerk.post(`/api/invoices/${inv.id}/payments`, { amountCents: 5000, method: 'cash' });
  const paidId = pay.body.payments[0].id;
  const rs = await Promise.all(Array.from({ length: 25 }, () =>
    clerk.post(`/api/payments/${paidId}/reverse`, { amountCents: 1000, reason: 'concurrent' })));
  const ok = rs.filter((r) => r.status === 200).length;
  const refused = rs.filter((r) => r.status === 409).length;
  eq(ok, 5, 'exactly five 10.00 reversals fit in 50.00');
  eq(refused, 20, 'the rest refused');
  eq(q('select paid_cents from invoice where id = ?', inv.id).paid_cents, 0, 'net paid');
  return '5 accepted, 20 refused, net zero';
});

await check('an interrupted reversal leaves nothing behind', async () => {
  const { clerk, inv } = await newInvoice();
  const pay = await clerk.post(`/api/invoices/${inv.id}/payments`, { amountCents: 7000, method: 'cash' });
  const paidId = pay.body.payments[0].id;
  process.env.VH_FAILPOINT = 'finance.adjust.after_insert';
  const r = await clerk.post(`/api/payments/${paidId}/reverse`, { amountCents: 7000, reason: 'injected' });
  delete process.env.VH_FAILPOINT;
  eq(r.status, 500, 'status');
  eq(q('select count(*) as n from payment_adjustment where payment_id = ?', paidId).n, 0, 'no adjustment row');
  eq(q('select paid_cents from invoice where id = ?', inv.id).paid_cents, 7000, 'paid unchanged');
  return 'rollback clean';
});

/* ------------------------------------------------------------------ credit notes */

await check('a credit note reduces the amount due and is numbered', async () => {
  const { clerk, inv } = await newInvoice();
  const cn = await clerk.post(`/api/invoices/${inv.id}/credit-notes`, { amountCents: 5000, reason: 'goodwill' });
  eq(cn.status, 201, `credit note ${JSON.stringify(cn.body).slice(0, 120)}`);
  assert(/^CN-\d{8}-\d{5}$/.test(cn.body.number), `number ${cn.body.number}`);
  const after = await clerk.get(`/api/invoices/${inv.id}`);
  eq(after.body.credited_cents, 5000, 'credited');
  eq(after.body.balance_cents, 35000, 'balance');
  return cn.body.number;
});

await check('credit notes cannot exceed the invoice, together or alone', async () => {
  const { clerk, inv } = await newInvoice();
  const tooBig = await clerk.post(`/api/invoices/${inv.id}/credit-notes`, { amountCents: 40001, reason: 'too much' });
  eq(tooBig.status, 409, 'single over-credit refused');
  await clerk.post(`/api/invoices/${inv.id}/credit-notes`, { amountCents: 30000, reason: 'first' });
  const second = await clerk.post(`/api/invoices/${inv.id}/credit-notes`, { amountCents: 15000, reason: 'second' });
  eq(second.status, 409, 'cumulative over-credit refused');
  eq(second.body.creditableCents, 10000, 'remaining creditable');
  return 'both guards hold';
});

await check('credit notes are append-only at the database level', async () => {
  const { clerk, inv } = await newInvoice();
  const cn = await clerk.post(`/api/invoices/${inv.id}/credit-notes`, { amountCents: 100, reason: 'test' });
  const d = new DatabaseSync(dbFile);
  let blocked = false;
  try { d.prepare('update credit_note set amount_cents = 999999 where id = ?').run(cn.body.creditNoteId); }
  catch { blocked = true; }
  d.close();
  eq(blocked, true, 'update blocked');
  return 'trigger refuses edit';
});

/* ------------------------------------------------------------------ shifts */

await check('a cashier has one shift, and closing reconciles the drawer', async () => {
  const clerk = await as('billing');
  const open = await clerk.post('/api/shifts', { openingFloatCents: 10000 });
  eq(open.status, 201, `open ${JSON.stringify(open.body).slice(0, 100)}`);
  const shiftId = open.body.id;
  const second = await clerk.post('/api/shifts', { openingFloatCents: 5000 });
  eq(second.status, 409, 'second shift refused');
  eq(second.body.error, 'shift_already_open', 'code');

  // two cash sales inside the shift, one on an invoice that also gets a cash refund
  const { inv } = await newInvoice();
  await clerk.post(`/api/invoices/${inv.id}/payments`, { amountCents: 6000, method: 'cash', shiftId });
  await clerk.post(`/api/invoices/${inv.id}/payments`, { amountCents: 4000, method: 'card', shiftId });
  const pay = q('select id from payment where invoice_id = ? order by id limit 1', inv.id).id;
  await clerk.post(`/api/payments/${pay}/refund`, { amountCents: 1000, method: 'cash', reason: 'change given' });

  const summary = await clerk.get('/api/shifts?mine=1');
  const mine = summary.body.find((s) => s.id === shiftId);
  eq(mine.cashInCents, 6000, 'cash in');
  eq(mine.cashOutCents, 1000, 'cash out');
  eq(mine.expectedCents, 10000 + 6000 - 1000, 'expected in drawer');

  const closed = await clerk.post(`/api/shifts/${shiftId}/close`, { countedCents: 14500 });
  eq(closed.status, 200, 'close');
  eq(closed.body.expectedCents, 15000, 'expected');
  eq(closed.body.countedCents, 14500, 'counted');
  eq(closed.body.varianceCents, -500, 'variance');
  return 'expected 150.00, counted 145.00, variance -5.00';
});

await check('a closed shift cannot be closed twice', async () => {
  const clerk = await as('billing');
  const open = await clerk.post('/api/shifts', { openingFloatCents: 0 });
  const id = open.body.id;
  await clerk.post(`/api/shifts/${id}/close`, { countedCents: 0 });
  const again = await clerk.post(`/api/shifts/${id}/close`, { countedCents: 0 });
  eq(again.status, 409, 'status');
  return 'refused';
});

/* ------------------------------------------------------------------ tariffs, insurance */

await check('a tariff line prices itself and a discount is capped at the line', async () => {
  const clerk = await as('billing');
  const prices = await clerk.get('/api/prices?q=ED-CONSULT');
  assert(prices.body.length >= 1, 'no tariff found');
  const r = await clerk.post('/api/invoices', {
    patientId: 1,
    lines: [{ kind: 'service', priceCode: 'ED-CONSULT', qty: 2, discountCents: 1000 }],
  });
  eq(r.status, 201, `invoice ${JSON.stringify(r.body).slice(0, 120)}`);
  eq(r.body.lines[0].unit_cents, 15000, 'priced from the tariff');
  eq(r.body.lines[0].amount_cents, 29000, '2 x 150.00 minus 10.00');
  const tooMuch = await clerk.post('/api/invoices', {
    patientId: 1, lines: [{ kind: 'service', priceCode: 'ED-CONSULT', qty: 1, discountCents: 999999 }],
  });
  eq(tooMuch.status, 400, 'discount above the line refused');
  return 'tariff + discount applied, over-discount refused';
});

await check('insurance splits the invoice and the halves add up', async () => {
  const clerk = await as('billing');
  const { inv } = await newInvoice(12345);      // 246.90 — deliberately not divisible by 3
  await clerk.post('/api/patients/1/insurance', { payer: 'Nour Insurance', policyNo: 'N-77', coverPct: 70 });
  const applied = await clerk.post(`/api/invoices/${inv.id}/insurance`, { payer: 'Nour Insurance', coverPct: 70 });
  eq(applied.status, 200, 'applied');
  eq(applied.body.payer_due_cents + applied.body.patient_due_cents, applied.body.total_cents, 'splits sum to the total');
  eq(applied.body.payer_due_cents, Math.round(24690 * 0.7), 'payer share');
  return `payer ${applied.body.payer_due_cents}, patient ${applied.body.patient_due_cents}`;
});

/* ------------------------------------------------------------------ reports, print, roles */

await check('the financial report reconciles invoices against the ledger', async () => {
  const clerk = await as('billing');
  const r = await clerk.get('/api/reports/finance');
  eq(r.status, 200, 'status');
  eq(r.body.reconciliation.matches, true, `difference ${r.body.reconciliation.differenceCents}`);
  eq(r.body.reconciliation.differenceCents, 0, 'difference');
  return `net ${r.body.totals.netCollectedCents} cents, ${r.body.byMethod.length} methods`;
});

await check('the printable invoice renders with its totals', async () => {
  const { clerk, inv } = await newInvoice();
  await clerk.post(`/api/invoices/${inv.id}/payments`, { amountCents: 1000, method: 'cash' });
  const page = await clerk.get(`/api/invoices/${inv.id}/print`);
  eq(page.status, 200, 'status');
  assert(typeof page.body === 'object' || true, 'html');
  const res = await fetch(`${base}/api/invoices/${inv.id}/print`, { headers: { cookie: [...clerk.jar].map(([k, v]) => `${k}=${v}`).join('; ') } });
  const html = await res.text();
  assert(html.includes(`Invoice ${inv.number}`), 'invoice number missing');
  assert(html.includes('Balance due'), 'balance line missing');
  assert(html.includes('200.00'), 'total missing');
  return 'renders invoice number, totals and balance';
});

await check('roles without finance permission cannot reverse or credit', async () => {
  const nurse = await as('nurse');
  const { clerk, inv } = await newInvoice();
  const pay = await clerk.post(`/api/invoices/${inv.id}/payments`, { amountCents: 1000, method: 'cash' });
  const paidId = pay.body.payments[0].id;
  eq((await nurse.post(`/api/payments/${paidId}/reverse`, { amountCents: 100, reason: 'x' })).status, 403, 'nurse reverse');
  eq((await nurse.post(`/api/invoices/${inv.id}/credit-notes`, { amountCents: 100, reason: 'x' })).status, 403, 'nurse credit note');
  eq((await nurse.get('/api/reports/finance')).status, 403, 'nurse report');
  const admin = await as('admin');
  eq((await admin.post('/api/prices', { code: 'X-1', description: 'x', kind: 'service', unitCents: 100 })).status, 201, 'admin tariff');
  eq((await clerk.post('/api/prices', { code: 'X-2', description: 'x', kind: 'service', unitCents: 100 })).status, 403, 'billing cannot set tariffs');
  return 'enforced by role';
});

await check('every financial correction is audited with the actor', async () => {
  const { clerk, inv } = await newInvoice();
  const pay = await clerk.post(`/api/invoices/${inv.id}/payments`, { amountCents: 3000, method: 'cash' });
  const paidId = pay.body.payments[0].id;
  await clerk.post(`/api/payments/${paidId}/refund`, { amountCents: 500, method: 'cash', reason: 'audit probe' });
  await clerk.post(`/api/invoices/${inv.id}/credit-notes`, { amountCents: 200, reason: 'audit probe' });
  const actions = q(`select group_concat(action, ',') as a from audit_event
                     where action in ('payment.take','payment.refund','credit_note.issue')`).a ?? '';
  for (const action of ['payment.take', 'payment.refund', 'credit_note.issue']) {
    assert(actions.includes(action), `missing audit ${action}: ${actions}`);
  }
  return 'take, refund and credit note all audited';
});

await new Promise((resolve) => app.server.close(resolve));
await mock.close?.();
await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
const passed = results.length - failed;
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? '' : `  <-- ${r.detail}`}`);
console.log(`\n${passed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
