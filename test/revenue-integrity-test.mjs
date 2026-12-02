/**
 * Revenue integrity: a patient payment is banked once, recognised once, and traceable both ways.
 *
 * FIN-01 patient-payment-linked bank deposits and FIN-02 duplicate financial recognition prevention are
 * two halves of one question: does the money exist exactly once in the books? These checks read the
 * database directly after exercising the HTTP surface, because "the API said 201" is not evidence that a
 * second deposit does not exist.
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
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const assert = (c, m) => { if (!c) throw new Error(m); };

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-rev-'));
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

const billing = makeClient(base);
const billingCred = app.credentials.find((c) => c.role === 'billing');
eq((await billing.login(billingCred.username, billingCred.password)).status, 200, 'billing login');
const nurse = makeClient(base);
const nurseCred = app.credentials.find((c) => c.role === 'nurse');
eq((await nurse.login(nurseCred.username, nurseCred.password)).status, 200, 'nurse login');

const patient = await billing.post('/api/patients', { givenName: 'Revenue', familyName: 'Integrity', sex: 'female',
  dateOfBirth: '1990-04-04' }).catch(() => null);
const patientId = patient?.body?.id
  ?? db.prepare("select id from patient order by id limit 1").get().id;

let invoiceId;
let paymentId;
let inv2Id;

await check('a deposit account exists for patient money', async () => {
  const created = await billing.post('/api/bank/accounts', { name: 'Front cash', kind: 'cash', openingBalanceCents: 0 });
  eq(created.status, 201, 'cash account opened');
  const accounts = await billing.get('/api/bank/accounts');
  eq(accounts.status, 200, 'accounts readable');
  assert(accounts.body.some((a) => a.kind === 'cash'), 'a cash account is available for patient money');
  return `${accounts.body.length} account(s)`;
});

await check('an invoice can be raised and paid', async () => {
  const inv = await billing.post('/api/invoices', { patientId, lines: [{ kind: 'service', description: 'Consultation', qty: 1, unitCents: 5000 }] });
  eq(inv.status, 201, 'invoice created');
  invoiceId = inv.body.id;
  const pay = await billing.post('/api/invoices/' + invoiceId + '/payments', { amountCents: 5000, method: 'cash' });
  eq(pay.status, 201, 'payment accepted');
  paymentId = pay.body.payment?.id ?? pay.body.id;
  const row = db.prepare('select * from payment where id = ?').get(paymentId);
  assert(row, 'payment row exists');
  eq(row.amount_cents, 5000, 'payment amount');
});

await check('taking the payment banked it once, linked to the payment', async () => {
  const rows = db.prepare("select * from bank_transaction where payment_id = ?").all(paymentId);
  eq(rows.length, 1, 'exactly one bank movement for the payment');
  eq(rows[0].kind, 'deposit', 'it is a deposit');
  eq(rows[0].amount_cents, 5000, 'for the payment amount');
  eq(rows[0].invoice_id, invoiceId, 'and carries the invoice');
});

await check('banking the same payment again is refused', async () => {
  const again = await billing.post('/api/bank/deposits', { paymentId });
  eq(again.status, 409, 'status');
  eq(again.body.error, 'duplicate_deposit', 'error code');
  const rows = db.prepare('select * from bank_transaction where payment_id = ?').all(paymentId);
  eq(rows.length, 1, 'still exactly one deposit');
});

await check('the same payment cannot be taken twice with one idempotency key', async () => {
  const inv2 = await billing.post('/api/invoices', { patientId, lines: [{ kind: 'service', description: 'Dressing pack', qty: 1, unitCents: 2000 }] });
  const target = inv2.body.id;
  inv2Id = target;
  const first = await billing.post('/api/invoices/' + target + '/payments', { amountCents: 1000, idempotencyKey: 'rev-key-1' });
  assert(first.status === 201 || first.status === 409, 'first call decides');
  // a retry is replayed, not re-charged: same payment returned, no second row, no extra money
  const second = await billing.post('/api/invoices/' + target + '/payments', { amountCents: 1000, idempotencyKey: 'rev-key-1' });
  assert(second.status === 200 || second.status === 201, `retry is answered, not rejected (got ${second.status})`);
  eq(second.body.idempotentReplay, true, 'the retry is marked as a replay');
  const booked = db.prepare("select id from payment where idempotency_key = 'rev-key-1'").get().id;
  eq(second.body.paymentId, booked, 'it returns the payment already made');
  const n = db.prepare("select count(*) c from payment where idempotency_key = 'rev-key-1'").get().c;
  eq(n, 1, 'only one payment row carries that key');
  const total = db.prepare('select coalesce(sum(amount_cents),0) s from payment where invoice_id = ?').get(target).s;
  eq(total, 1000, 'the money was taken once, not twice');
});

await check('a reused key with a different amount is a conflict, not a replay', async () => {
  const r = await billing.post('/api/invoices/' + inv2Id + '/payments', { amountCents: 1500, idempotencyKey: 'rev-key-1' });
  eq(r.status, 409, 'status');
  eq(r.body.error, 'idempotency_conflict', 'error code');
  const total = db.prepare('select coalesce(sum(amount_cents),0) s from payment where invoice_id = ?').get(inv2Id).s;
  eq(total, 1000, 'the original payment is untouched');
});

await check('revenue is recognised once: deposits equal payments, not twice', async () => {
  const paid = db.prepare('select coalesce(sum(amount_cents),0) s from payment where invoice_id = ?').get(invoiceId).s;
  const banked = db.prepare("select coalesce(sum(amount_cents),0) s from bank_transaction where kind = 'deposit' and invoice_id = ?").get(invoiceId).s;
  eq(banked <= paid, true, `banked (${banked}) must not exceed payments (${paid})`);
  eq(banked, paid, 'every payment is banked exactly once');
});

await check('a deposit requires a real payment', async () => {
  const r = await billing.post('/api/bank/deposits', { paymentId: 999999 });
  eq(r.status, 404, 'status');
});

await check('a clinical role cannot move money into the bank', async () => {
  const inv = await billing.post('/api/invoices', { patientId, lines: [{ kind: 'service', description: 'Dressing', qty: 1, unitCents: 800 }] });
  const pay = await billing.post('/api/invoices/' + inv.body.id + '/payments', { amountCents: 800 });
  const pid = pay.body.payment?.id ?? pay.body.id;
  const r = await nurse.post('/api/bank/deposits', { paymentId: pid });
  assert(r.status === 403 || r.status === 404, `nurse must not deposit (got ${r.status})`);
});

await check('invoice balance reflects payments without double counting', async () => {
  const inv = await billing.get('/api/invoices/' + invoiceId);
  eq(inv.status, 200, 'invoice readable');
  const body = inv.body;
  const payments = body.payments ?? [];
  const sum = payments.reduce((s, p) => s + p.amount_cents, 0);
  const row = db.prepare('select coalesce(sum(amount_cents),0) s from payment where invoice_id = ?').get(invoiceId).s;
  eq(sum, row, 'the invoice lists each payment once');
});

const passed = results.filter((r) => r.ok).length;
for (const r of results) if (!r.ok) console.log(`FAIL ${r.name}: ${r.detail}`);
console.log(`Revenue integrity suite: ${passed}/${results.length} passed`);
await new Promise((r) => app.server.close(r));
await mock.close?.();
process.exit(failed ? 1 : 0);
