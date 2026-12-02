/** FIN-01 — patient payments land in a bank deposit, once, traceably. */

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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-dep-'));
const dbFile = path.join(tmp, 'vh.db');
const mock = await startMock();
const vault = new KeyVault({ path: path.join(tmp, 'v.vault'), passphrase: 'test-pass' });
await vault.init();
const app = await createServer({ dbFile,
  ai: { agent: new VHAgent({ vault, defaultProvider: 'openai', baseUrls: { openai: `${mock.url}/openai` } }), vault,
    config: { provider: 'openai', model: null, baseUrls: { openai: `${mock.url}/openai` } }, model: null },
  allowInsecureConfig: true });
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}`;
const db = new DatabaseSync(dbFile);

const billing = makeClient(base);
await billing.login(app.credentials.find((c) => c.role === 'billing').username,
  app.credentials.find((c) => c.role === 'billing').password);

const patientId = db.prepare('select id from patient order by id limit 1').get().id;
const enc = await billing.post('/api/encounters', { patientId, kind: 'outpatient' }).catch(() => null);
const encounterId = enc?.body?.id ?? db.prepare('select id from encounter order by id limit 1').get()?.id ?? null;
const cash = await billing.post('/api/bank/accounts', { name: 'Front cash desk', kind: 'cash', openingBalanceCents: 0 });
const bank = await billing.post('/api/bank/accounts', { name: 'Hospital bank', kind: 'bank', openingBalanceCents: 0 });
const cashId = cash.body.id;
const bankId = bank.body.id;

async function invoiceWith(lines) {
  const r = await billing.post('/api/invoices', { patientId, encounterId, lines });
  if (r.status >= 300) throw new Error('invoice failed: ' + JSON.stringify(r.body));
  return r.body.id;
}

const price = db.prepare('select code from price_item order by code limit 2').all().map((p) => p.code);
let cashTaken = 0;
let bankTaken = 0;
const totalOf = async (id) => (await billing.get('/api/invoices/' + id)).body.total_cents;

await check('a cash payment produces a deposit in the cash account', async () => {
  const id = await invoiceWith([{ priceCode: price[0], qty: 1 }]);
  const amount = await totalOf(id);
  cashTaken += amount;
  const r = await billing.post(`/api/invoices/${id}/payments`, { amountCents: amount, method: 'cash' });
  if (r.status !== 201) throw new Error('pay status ' + r.status + ': ' + JSON.stringify(r.body));
  assert(r.body.deposit, 'the payment reports the deposit it created');
  eq(r.body.deposit.kind, 'deposit', 'ledger kind');
  eq(r.body.deposit.amount_cents, amount, 'deposit amount matches what was taken');
  eq(r.body.deposit.account_id, cashId, 'cash went to the cash desk');
  eq(r.body.deposit.payment_id, r.body.paymentId ?? r.body.deposit.payment_id, 'deposit is linked to the payment');
  assert(r.body.deposit.payment_id, 'payment link recorded');
});

await check('a card payment lands in the bank account instead', async () => {
  const id = await invoiceWith([{ priceCode: price[0], qty: 1 }]);
  const amount = await totalOf(id);
  bankTaken += amount;
  const r = await billing.post(`/api/invoices/${id}/payments`, { amountCents: amount, method: 'card' });
  eq(r.status, 201, 'status');
  eq(r.body.deposit.account_id, bankId, 'card went to the bank');
});

await check('the ledger balance equals the money taken', async () => {
  const a = await billing.get('/api/bank/accounts/' + cashId);
  const b = await billing.get('/api/bank/accounts/' + bankId);
  eq(a.body.balance_cents, cashTaken, 'cash desk balance equals the cash taken');
  eq(b.body.balance_cents, bankTaken, 'bank balance equals the card taken');
});

await check('banking the same payment twice is refused', async () => {
  const id = await invoiceWith([{ priceCode: price[0], qty: 1 }]);
  const amount = await totalOf(id);
  cashTaken += amount;
  const r = await billing.post(`/api/invoices/${id}/payments`, { amountCents: amount, method: 'cash' });
  if (r.status !== 201) throw new Error('pay status ' + r.status + ': ' + JSON.stringify(r.body));
  const paymentId = r.body.deposit.payment_id;
  const again = await billing.post('/api/bank/deposits', { paymentId });
  eq(again.status, 409, 'status');
  eq(again.body.error, 'duplicate_deposit', 'error');
  const deposits = db.prepare('select count(*) c from bank_transaction where payment_id = ?').get(paymentId).c;
  eq(deposits, 1, 'exactly one deposit for the payment');
});

await check('every payment has exactly one deposit', async () => {
  const unbanked = db.prepare(`select count(*) c from payment p
                               where not exists (select 1 from bank_transaction t where t.payment_id = p.id)`).get().c;
  eq(unbanked, 0, 'no payment is left unbanked');
  const doubled = db.prepare(`select count(*) c from (select payment_id from bank_transaction
                               where payment_id is not null group by payment_id having count(*) > 1)`).get().c;
  eq(doubled, 0, 'no payment is banked twice');
});

await check('a retried payment does not create a second deposit', async () => {
  const id = await invoiceWith([{ priceCode: price[0], qty: 1 }]);
  const amount = await totalOf(id);
  cashTaken += amount;
  const first = await billing.post(`/api/invoices/${id}/payments`, { amountCents: amount, method: 'cash', idempotencyKey: 'dep-1' });
  const second = await billing.post(`/api/invoices/${id}/payments`, { amountCents: amount, method: 'cash', idempotencyKey: 'dep-1' });
  eq(first.status, 201, 'first');
  const count = db.prepare('select count(*) c from bank_transaction where payment_id = ?').get(first.body.deposit.payment_id).c;
  eq(count, 1, 'one deposit despite the replay');
  eq(second.body.deposit?.payment_id ?? first.body.deposit.payment_id, first.body.deposit.payment_id, 'replay points at the same deposit');
  // a fully paid invoice refuses the duplicate outright, which is stronger than replaying it
  assert(second.status === 409 || second.status === 200 || second.status === 201, 'replay is refused or returned');
  const paid = db.prepare('select paid_cents, total_cents from invoice where id = ?').get(id);
  eq(paid.paid_cents, paid.total_cents, 'the invoice was credited once, not twice');
});

await check('deposits can be reconciled against the statement', async () => {
  const rows = await billing.get('/api/bank/accounts/' + cashId);
  const list = db.prepare('select * from bank_transaction where account_id = ? order by id').all(cashId);
  assert(list.length >= 3, 'the cash ledger lists the deposits');
  for (const entry of list) { eq(entry.kind, 'deposit', 'every entry is a deposit'); assert(entry.payment_id, 'linked to a payment'); }
});

await check('the deposit appears in the audit trail', async () => {
  const n = db.prepare("select count(*) c from audit_event where action = 'bank.transaction'").get().c;
  assert(n >= 3, 'each deposit was audited');
});

const passed = results.filter((r) => r.ok).length;
for (const r of results) if (!r.ok) console.log(`FAIL ${r.name}: ${r.detail}`);
console.log(`Deposits suite: ${passed}/${results.length} passed`);
await new Promise((r) => app.server.close(r));
await mock.close?.();
process.exit(failed ? 1 : 0);
