/** Banking: derived balances, append-only ledger, transfers, insufficiency, reconciliation. */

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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-bank-'));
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

let cash; let bank;

await check('an account is created with an opening balance', async () => {
  const r = await billing.post('/api/bank/accounts', { name: 'Main cash desk', kind: 'cash', openingBalanceCents: 50000 });
  eq(r.status, 201, 'status');
  cash = r.body;
  eq(r.body.balance_cents, 50000, 'balance equals the opening figure');
  eq(r.body.entries, 0, 'no entries yet');
});

await check('a second account has its own balance', async () => {
  const r = await billing.post('/api/bank/accounts', { name: 'Hospital bank', kind: 'bank', openingBalanceCents: 0 });
  eq(r.status, 201, 'status');
  bank = r.body;
  eq(r.body.balance_cents, 0, 'starts at zero');
});

await check('a duplicate account name is refused', async () => {
  const r = await billing.post('/api/bank/accounts', { name: 'Main cash desk' });
  eq(r.status, 409, 'status');
  eq(r.body.error, 'account_exists', 'error');
});

await check('a deposit raises the derived balance', async () => {
  const r = await billing.post('/api/bank/transactions', { accountId: cash.id, kind: 'deposit', amountCents: 25000, reference: 'INV-1' });
  eq(r.status, 201, 'status');
  const acct = await billing.get('/api/bank/accounts/' + cash.id);
  eq(acct.body.balance_cents, 75000, 'balance is derived from opening plus the deposit');
  eq(acct.body.entries, 1, 'one entry');
});

await check('a withdrawal beyond the balance is refused', async () => {
  const r = await billing.post('/api/bank/transactions', { accountId: cash.id, kind: 'withdrawal', amountCents: 999999 });
  eq(r.status, 409, 'status');
  eq(r.body.error, 'insufficient_funds', 'error');
  const acct = await billing.get('/api/bank/accounts/' + cash.id);
  eq(acct.body.balance_cents, 75000, 'balance unchanged');
});

await check('a withdrawal within the balance reduces it', async () => {
  const r = await billing.post('/api/bank/transactions', { accountId: cash.id, kind: 'withdrawal', amountCents: 5000, reference: 'petty cash' });
  eq(r.status, 201, 'status');
  const acct = await billing.get('/api/bank/accounts/' + cash.id);
  eq(acct.body.balance_cents, 70000, 'balance fell by the withdrawal');
});

await check('a transfer writes both legs and moves the money once', async () => {
  const before = {
    cash: (await billing.get('/api/bank/accounts/' + cash.id)).body.balance_cents,
    bank: (await billing.get('/api/bank/accounts/' + bank.id)).body.balance_cents,
  };
  const r = await billing.post('/api/bank/transfer', { fromAccountId: cash.id, toAccountId: bank.id, amountCents: 20000, reference: 'banking run' });
  eq(r.status, 201, 'status');
  eq(r.body.out.kind, 'transfer_out', 'out leg');
  eq(r.body.in.kind, 'transfer_in', 'in leg');
  const after = {
    cash: (await billing.get('/api/bank/accounts/' + cash.id)).body.balance_cents,
    bank: (await billing.get('/api/bank/accounts/' + bank.id)).body.balance_cents,
  };
  eq(after.cash, before.cash - 20000, 'cash fell');
  eq(after.bank, before.bank + 20000, 'bank rose by the same amount');
});

await check('a transfer to the same account is refused', async () => {
  const r = await billing.post('/api/bank/transfer', { fromAccountId: cash.id, toAccountId: cash.id, amountCents: 100 });
  eq(r.status, 400, 'status');
  eq(r.body.error, 'same_account', 'error');
});

await check('a transfer that would overdraw is refused and writes nothing', async () => {
  const before = (await billing.get('/api/bank/accounts/' + cash.id)).body.balance_cents;
  const countBefore = db.prepare('select count(*) c from bank_transaction').get().c;
  const r = await billing.post('/api/bank/transfer', { fromAccountId: cash.id, toAccountId: bank.id, amountCents: before + 1 });
  eq(r.status, 409, 'status');
  const countAfter = db.prepare('select count(*) c from bank_transaction').get().c;
  eq(countAfter, countBefore, 'no partial transfer was written');
});

await check('reconciliation records a statement reference without editing the ledger', async () => {
  const tx = db.prepare("select id from bank_transaction where kind = 'deposit' limit 1").get();
  const r = await billing.post('/api/bank/transactions/' + tx.id + '/reconcile', { statementRef: 'STMT-2026-11' });
  eq(r.status, 201, 'status');
  eq(r.body.statement_ref, 'STMT-2026-11', 'reference stored');
  const again = await billing.post('/api/bank/transactions/' + tx.id + '/reconcile', { statementRef: 'STMT-2026-12' });
  eq(again.status, 409, 'second reconciliation refused');
  eq(again.body.error, 'already_reconciled', 'error');
  const listed = await billing.get('/api/bank/transactions?unreconciled=1');
  assert(!listed.body.some((t) => t.id === tx.id), 'reconciled row is excluded from the unreconciled list');
});

await check('the ledger is append-only', async () => {
  let threwUpdate = false;
  try { db.prepare('update bank_transaction set amount_cents = 1 where id = 1').run(); } catch { threwUpdate = true; }
  assert(threwUpdate, 'editing a transaction must be refused');
  let threwDelete = false;
  try { db.prepare('delete from bank_transaction where id = 1').run(); } catch { threwDelete = true; }
  assert(threwDelete, 'deleting a transaction must be refused');
});

await check('the cash position totals the accounts', async () => {
  const r = await billing.get('/api/bank/position');
  eq(r.status, 200, 'status');
  const sum = r.body.accounts.reduce((s, a) => s + a.balance_cents, 0);
  eq(r.body.total_cents, sum, 'total equals the sum of account balances');
  assert(r.body.unreconciled.c >= 1, 'unreconciled count reported');
});

await check('a clinical role cannot touch the bank', async () => {
  const read = await nurse.get('/api/bank/accounts');
  eq(read.status, 403, 'read refused');
  const write = await nurse.post('/api/bank/transactions', { accountId: cash.id, kind: 'deposit', amountCents: 100 });
  eq(write.status, 403, 'write refused');
});

const passed = results.filter((r) => r.ok).length;
for (const r of results) if (!r.ok) console.log(`FAIL ${r.name}: ${r.detail}`);
console.log(`Banking suite: ${passed}/${results.length} passed`);
await new Promise((r) => app.server.close(r));
await mock.close?.();
process.exit(failed ? 1 : 0);
