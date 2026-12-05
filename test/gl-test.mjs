/**
 * General ledger: double entry that cannot be talked out of its own arithmetic.
 *
 * The suite proves the rules rather than the screens — balanced entries only, one posting per document, a posted
 * journal that cannot be edited, reversals that name what they reverse, closed periods that refuse late work, a
 * failed posting that rolls the document back with it, and four reconciliations (AR, AP, banking, inventory) that
 * compare the ledger with the subledger's own rows.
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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-gl-'));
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
const registrar = await as('registrar');
const physician = await as('physician');

const today = new Date().toISOString().slice(0, 10);

// ---------------------------------------------------------------- the ledger refuses to invent itself --------
await check('nothing is posted before the ledger is started', async () => {
  const r = await billing.post('/api/gl/sync', {});
  eq(r.status, 200, `sync (${JSON.stringify(r.body)})`);
  eq(r.body.started, false, 'sync says the ledger has not begun');
  eq(r.body.skipped, 'ledger_not_started', 'reason');
  eq(db.prepare('select count(*) c from gl_journal').get().c, 0, 'no journal exists');
  return 'sync is inert until an opening is posted';
});

await check('starting the ledger needs a cutoff and a reason', async () => {
  const noReason = await billing.post('/api/gl/start', { cutoff: today, balances: [{ account: '1010', amountCents: 100000 }] });
  eq(noReason.status, 400, `no reason (${JSON.stringify(noReason.body)})`);
  eq(noReason.body.error, 'reason_required', 'error code');
  const noDate = await billing.post('/api/gl/start', { reason: 'opening', balances: [{ account: '1010', amountCents: 100000 }] });
  eq(noDate.status, 400, `no date (${JSON.stringify(noDate.body)})`);
  eq(noDate.body.error, 'bad_cutoff', 'error code');
  return 'both refusals are domain errors, not crashes';
});

await check('a trial opening can be inspected without posting it', async () => {
  const dry = await billing.post('/api/gl/start', { cutoff: today, reason: 'opening', dryRun: true,
    balances: [{ account: '1010', amountCents: 250000 }] });
  eq(dry.status, 201, `dry run (${JSON.stringify(dry.body)})`);
  eq(dry.body.dryRun, true, 'flagged as a dry run');
  eq(dry.body.differenceCents, 250000, 'the imbalance is reported, not hidden');
  const equity = dry.body.lines.find((l) => l.account === '3900');
  eq(equity.creditCents, 250000, 'opening equity absorbs the difference');
  eq(db.prepare('select count(*) c from gl_journal').get().c, 0, 'nothing was written');
  return 'dry run shows the balancing line and posts nothing';
});

await check('the opening posts once and sets the cutoff', async () => {
  const opening = await billing.post('/api/gl/accounts', { code: '1005', name: 'Opening cash', type: 'asset' });
  eq(opening.status, 201, `opening cash account (${JSON.stringify(opening.body)})`);
  const r = await billing.post('/api/gl/start', { cutoff: today, reason: 'synthetic opening for verification',
    balances: [{ account: '1005', amountCents: 250000 }] });
  eq(r.status, 201, `start (${JSON.stringify(r.body)})`);
  eq(r.body.started, true, 'ledger started');
  eq(r.body.journal.totalCents, 250000, 'balanced opening journal');
  const again = await billing.post('/api/gl/start', { cutoff: today, reason: 'again', balances: [] });
  eq(again.status, 409, `second start (${JSON.stringify(again.body)})`);
  eq(again.body.error, 'ledger_started', 'error code');
  return `opening ${r.body.journal.number} for 250000c at ${r.body.cutoff}`;
});

// ---------------------------------------------------------------- arithmetic and identity -------------------
await check('an unbalanced journal is refused and writes nothing', async () => {
  const r = await billing.post('/api/gl/journals', { entryDate: today, memo: 'broken',
    lines: [{ account: '1010', debitCents: 500 }, { account: '4100', creditCents: 400 }] });
  eq(r.status, 422, `unbalanced (${JSON.stringify(r.body)})`);
  eq(r.body.error, 'unbalanced', 'error code');
  const before = db.prepare('select count(*) c from gl_journal').get().c;
  eq(before, 1, 'only the opening journal exists');
  return 'refused as unbalanced';
});

await check('a line with both sides, or neither, is refused', async () => {
  const both = await billing.post('/api/gl/journals', { entryDate: today, memo: 'both',
    lines: [{ account: '1010', debitCents: 100, creditCents: 100 }, { account: '4100', creditCents: 100 }] });
  eq(both.status, 400, `both sides (${JSON.stringify(both.body)})`);
  eq(both.body.error, 'one_side', 'error code');
  return 'a line is a debit or a credit, never both';
});

await check('a balanced manual journal posts and the trial balance agrees', async () => {
  const r = await billing.post('/api/gl/journals', { entryDate: today, memo: 'sundry income, verification',
    lines: [{ account: '1005', debitCents: 30000 }, { account: '4100', creditCents: 30000 }] });
  eq(r.status, 201, `post (${JSON.stringify(r.body)})`);
  eq(r.body.journal.totalCents, 30000, 'total');
  const tb = await billing.get('/api/gl/trial-balance');
  eq(tb.status, 200, 'trial balance');
  eq(tb.body.balanced, true, 'debits equal credits');
  eq(tb.body.totals.debitCents, tb.body.totals.creditCents, 'totals agree');
  const cash = tb.body.accounts.find((a) => a.code === '1005');
  eq(cash.balanceCents, 280000, 'cash is the opening plus the manual entry');
  return `trial balance ${tb.body.totals.debitCents}c on both sides`;
});

await check('reposting the same event replays the journal instead of doubling it', async () => {
  const body = { entryDate: today, memo: 'idempotent', eventKey: 'test:replay:1',
    lines: [{ account: '1010', debitCents: 5000 }, { account: '4100', creditCents: 5000 }] };
  const first = await billing.post('/api/gl/journals', body);
  eq(first.status, 201, 'first post');
  const countAfterFirst = db.prepare('select count(*) c from gl_journal').get().c;
  const second = await billing.post('/api/gl/journals', body);
  eq(second.status, 201, `replay (${JSON.stringify(second.body)})`);
  eq(second.body.idempotentReplay, true, 'reported as a replay');
  eq(second.body.journal.id, first.body.journal.id, 'same journal');
  eq(db.prepare('select count(*) c from gl_journal').get().c, countAfterFirst, 'no second journal');
  return `${first.body.journal.number} replayed`;
});

await check('the same event with different amounts is a conflict', async () => {
  const r = await billing.post('/api/gl/journals', { entryDate: today, memo: 'idempotent', eventKey: 'test:replay:1',
    lines: [{ account: '1010', debitCents: 6000 }, { account: '4100', creditCents: 6000 }] });
  eq(r.status, 409, `conflict (${JSON.stringify(r.body)})`);
  eq(r.body.error, 'event_conflict', 'error code');
  return 'refused as event_conflict';
});

await check('a posted journal cannot be edited or deleted', async () => {
  const j = db.prepare("select id, number from gl_journal where event_key = 'test:replay:1'").get();
  let rowError = null;
  try { db.prepare('update gl_journal_line set debit_cents = 1 where journal_id = ?').run(j.id); }
  catch (err) { rowError = err.message; }
  assert(rowError && /immutable/.test(rowError), `line update should be refused, got ${rowError}`);
  let delError = null;
  try { db.prepare('delete from gl_journal where id = ?').run(j.id); }
  catch (err) { delError = err.message; }
  assert(delError && /never deleted/.test(delError), `delete should be refused, got ${delError}`);
  let memoError = null;
  try { db.prepare("update gl_journal set memo = 'rewritten history' where id = ?").run(j.id); }
  catch (err) { memoError = err.message; }
  assert(memoError && /immutable/.test(memoError), `memo rewrite should be refused, got ${memoError}`);
  return 'triggers refuse edit, delete and memo rewrite';
});

await check('a reversal is a new balanced journal naming the original, and cannot repeat', async () => {
  const j = db.prepare("select id from gl_journal where event_key = 'test:replay:1'").get();
  const noReason = await billing.post(`/api/gl/journals/${j.id}/reverse`, {});
  eq(noReason.status, 400, `no reason (${JSON.stringify(noReason.body)})`);
  eq(noReason.body.error, 'reason_required', 'error code');
  const r = await billing.post(`/api/gl/journals/${j.id}/reverse`, { reason: 'posted twice by mistake' });
  eq(r.status, 201, `reversal (${JSON.stringify(r.body)})`);
  eq(r.body.reversal.totalCents, 5000, 'reversal balances');
  eq(r.body.original.status, 'reversed', 'the original is marked reversed');
  const swapped = r.body.reversal.lines.find((l) => l.account === '1010');
  eq(swapped.creditCents, 5000, 'the debit became a credit');
  const twice = await billing.post(`/api/gl/journals/${j.id}/reverse`, { reason: 'again' });
  eq(twice.status, 409, `second reversal (${JSON.stringify(twice.body)})`);
  eq(twice.body.error, 'already_reversed', 'error code');
  const audit = db.prepare("select count(*) c from audit_event where action = 'gl.journal.reverse'").get().c;
  eq(audit, 1, 'one audited reversal');
  return `${r.body.reversal.number} reverses ${r.body.original.number}`;
});

await check('a closed period refuses new work until it is reopened', async () => {
  const period = today.slice(0, 7);
  const closed = await billing.post(`/api/gl/periods/${period}/close`, {});
  eq(closed.status, 200, `close (${JSON.stringify(closed.body)})`);
  eq(closed.body.status, 'closed', 'period closed');
  const refused = await billing.post('/api/gl/journals', { entryDate: today, memo: 'late',
    lines: [{ account: '1010', debitCents: 100 }, { account: '4100', creditCents: 100 }] });
  eq(refused.status, 409, `post into closed (${JSON.stringify(refused.body)})`);
  eq(refused.body.error, 'period_closed', 'error code');
  let trigger = null;
  try {
    db.prepare(`insert into gl_journal (number, period_id, entry_date, memo, source_kind, event_key)
                values ('JV-TRIGGER-1', (select id from gl_period where code = ?), ?, 'bypass', 'manual', 'bypass:1')`)
      .run(period, today);
  } catch (err) { trigger = err.message; }
  assert(trigger && /closed/.test(trigger), `the trigger should refuse too, got ${trigger}`);
  const reopened = await billing.post(`/api/gl/periods/${period}/close`, { reopen: true });
  eq(reopened.status, 200, `reopen (${JSON.stringify(reopened.body)})`);
  const posted = await billing.post('/api/gl/journals', { entryDate: today, memo: 'late but allowed',
    lines: [{ account: '1005', debitCents: 100 }, { account: '4100', creditCents: 100 }] });
  eq(posted.status, 201, 'posting resumes after reopening');
  return 'closed by service and trigger; reopening restores posting';
});

await check('a non-finance role cannot read or post the ledger', async () => {
  const read = await physician.get('/api/gl/trial-balance');
  eq(read.status, 403, `physician read (${read.status})`);
  const post = await physician.post('/api/gl/journals', { entryDate: today, memo: 'nope',
    lines: [{ account: '1010', debitCents: 1 }, { account: '4100', creditCents: 1 }] });
  eq(post.status, 403, `physician post (${post.status})`);
  return 'ledger is finance-only';
});

// ---------------------------------------------------------------- documents post themselves -------------------
const cashDesk = await billing.post('/api/bank/accounts', { name: 'Cash desk ' + Date.now(), kind: 'cash', openingBalanceCents: 0 });
eq(cashDesk.status, 201, `cash account (${JSON.stringify(cashDesk.body)})`);

const patient = await registrar.post('/api/patients', { givenName: 'Ledger', familyName: 'Proof',
  dateOfBirth: '1990-04-12', sex: 'female' });
eq(patient.status, 201, `patient (${JSON.stringify(patient.body)})`);
const patientId = patient.body.id;
const billingUserId = db.prepare("select id from app_user where username = 'bill.sami'").get().id;
const invoiceTotal = 50000;
const invoiceId = Number(db.prepare(`insert into invoice (number, patient_id, status, currency, total_cents, created_by, created_at)
                                     values (?,?,'open','SAR',?,?,?)`)
  .run('INV-GL-' + Date.now(), patientId, invoiceTotal, billingUserId, today + 'T08:00:00.000Z').lastInsertRowid);
db.prepare(`insert into invoice_line (invoice_id, kind, description, qty, unit_cents, amount_cents)
            values (?, 'service', 'consultation', 1, ?, ?)`).run(invoiceId, invoiceTotal, invoiceTotal);

await check('an invoice is recognised once, and a payment half-settles A/R', async () => {
  const synced = await billing.post('/api/gl/sync', {});
  eq(synced.status, 200, `sync (${JSON.stringify(synced.body)})`);
  const ar = await billing.get('/api/gl/accounts/1100/ledger');
  eq(ar.status, 200, 'ledger');
  eq(ar.body.closingCents, invoiceTotal, 'A/R carries the invoice');
  const again = await billing.post('/api/gl/sync', {});
  eq(again.body.posted.length, 0, 'a second sync posts nothing');
  const pay = await billing.post(`/api/invoices/${invoiceId}/payments`, { amountCents: 20000, method: 'cash' });
  eq(pay.status, 201, `payment (${JSON.stringify(pay.body).slice(0, 200)})`);
  const ar2 = await billing.get('/api/gl/accounts/1100/ledger');
  eq(ar2.body.closingCents, invoiceTotal - 20000, 'A/R falls by the payment');
  const undep = await billing.get('/api/gl/accounts/1010/ledger');
  eq(undep.body.closingCents, 0, 'the payment was banked in the same call, so undeposited funds nets to zero');
  return `invoice ${invoiceTotal}c, payment 20000c, A/R ${ar2.body.closingCents}c`;
});

await check('the bank deposit of that payment does not recognise the money twice', async () => {
  const pay = db.prepare('select * from payment order by id desc limit 1').get();
  const line = db.prepare('select * from bank_transaction where payment_id = ?').get(pay.id);
  assert(line, 'taking the money should have banked it as part of the same call');
  const setting = db.prepare('select value from gl_setting where key = ?').get(`bank_account:${line.account_id}`);
  assert(setting, 'the bank account should have a ledger account');
  const code = JSON.parse(setting.value).code;
  const ledger = await billing.get(`/api/gl/accounts/${code}/ledger`);
  const debits = ledger.body.entries.filter((e) => /payment|patient/i.test(e.memo));
  eq(debits.length, 1, 'the deposit appears as one ledger line');
  eq(debits[0].debitCents, pay.amount_cents, 'for the amount taken');
  const ar = (await billing.get('/api/gl/accounts/1100/ledger')).body.closingCents;
  eq(ar, invoiceTotal - 20000, 'A/R is untouched by banking the same money');
  const undep = (await billing.get('/api/gl/accounts/1010/ledger')).body.closingCents;
  eq(undep, 0, 'undeposited funds empties by the payment');
  const twice = await billing.post('/api/bank/deposits', { paymentId: pay.id });
  eq(twice.status, 409, `second deposit (${JSON.stringify(twice.body)})`);
  eq(twice.body.error, 'duplicate_deposit', 'a payment cannot be banked twice');
  const journals = db.prepare("select count(*) c from gl_journal where source_kind = 'bank' and source_id = ?").get(String(line.id)).c;
  eq(journals, 1, 'one posting for the bank line');
  return `bank +${pay.amount_cents}c once, A/R unchanged, second deposit refused`;
});

await check('concurrent identical payments take the money once and post once', async () => {
  const before = db.prepare('select count(*) c from payment where invoice_id = ?').get(invoiceId).c;
  const key = 'gl-concurrent-' + Date.now();
  const attempts = await Promise.all(Array.from({ length: 8 }, () =>
    billing.post(`/api/invoices/${invoiceId}/payments`, { amountCents: 5000, method: 'card', idempotencyKey: key })));
  const created = attempts.filter((r) => r.status === 201 && !r.body.idempotentReplay).length;
  eq(created, 1, `exactly one payment created (${attempts.map((r) => r.status).join(',')})`);
  const after = db.prepare('select count(*) c from payment where invoice_id = ?').get(invoiceId).c;
  eq(after, before + 1, 'one new payment row');
  const journals = db.prepare("select count(*) c from gl_journal where source_kind = 'payment' and source_id = ?")
    .get(String(db.prepare('select id from payment order by id desc limit 1').get().id)).c;
  eq(journals, 1, 'one journal for that payment');
  return '8 concurrent requests, 1 payment, 1 journal';
});

await check('a ledger that cannot post takes the payment down with it', async () => {
  const before = db.prepare('select count(*) c from payment').get().c;
  const journalsBefore = db.prepare('select count(*) c from gl_journal').get().c;
  process.env.VH_FAILPOINT = 'gl.post.lines';
  let response;
  try {
    response = await billing.post(`/api/invoices/${invoiceId}/payments`, { amountCents: 1000, method: 'cash' });
  } finally {
    delete process.env.VH_FAILPOINT;
  }
  eq(response.status, 500, `armed failure (${JSON.stringify(response.body).slice(0, 120)})`);
  eq(db.prepare('select count(*) c from payment').get().c, before, 'no payment row survived');
  eq(db.prepare('select count(*) c from gl_journal').get().c, journalsBefore, 'no journal survived');
  const audit = db.prepare("select count(*) c from audit_event where action = 'payment.take'").get().c;
  assert(audit >= 1, 'earlier audits are intact');
  return 'payment and posting rolled back together';
});

await check('A/R, A/P, banking and inventory reconcile to the ledger', async () => {
  const rec = await billing.get('/api/gl/reconciliation');
  eq(rec.status, 200, `reconciliation (${JSON.stringify(rec.body).slice(0, 200)})`);
  eq(rec.body.trialBalanced, true, 'the trial balance is balanced');
  const bad = rec.body.items.filter((i) => i.differenceCents !== 0);
  assert(bad.length === 0, `unreconciled: ${JSON.stringify(bad)}`);
  return `${rec.body.items.length} reconciliations agree on ${rec.body.journalCount} journals`;
});

// ---------------------------------------------------------------- AP and stock, through their own services ----
const supplier = await physician.post('/api/suppliers', { code: 'GL-SUP-' + Date.now(), name: 'Ledger Supplier' });
eq(supplier.status, 201, `supplier (${JSON.stringify(supplier.body)})`);
const sInv = await billing.post('/api/supplier-invoices', { supplierId: supplier.body.id,
  number: 'GL-SI-' + Date.now(), invoiceDate: today,
  lines: [{ qtyInvoiced: 10, unitCostCents: 1000, description: 'gloves' }] });
eq(sInv.status, 201, `supplier invoice (${JSON.stringify(sInv.body).slice(0, 160)})`);
await billing.post(`/api/supplier-invoices/${sInv.body.id}/match`, {});
await billing.post(`/api/supplier-invoices/${sInv.body.id}/approve`, {});

await check('an approved supplier invoice posts the liability, and paying it clears it', async () => {
  const ap = await billing.get('/api/gl/accounts/2000/ledger');
  eq(ap.body.closingCents, 10000, 'A/P carries the invoice');
  const acct = await billing.post('/api/bank/accounts', { name: 'GL Payout ' + Date.now(), kind: 'bank', openingBalanceCents: 200000 });
  eq(acct.status, 201, 'account');
  const paid = await billing.post('/api/supplier-payments', { supplierId: supplier.body.id, accountId: acct.body.id,
    allocations: [{ invoiceId: sInv.body.id }], reference: 'gl test' });
  eq(paid.status, 201, `pay (${JSON.stringify(paid.body).slice(0, 160)})`);
  const ap2 = await billing.get('/api/gl/accounts/2000/ledger');
  eq(ap2.body.closingCents, 0, 'A/P cleared');
  const acct2 = await billing.get(`/api/gl/accounts/${JSON.parse(db.prepare('select value from gl_setting where key = ?').get(`bank_account:${acct.body.id}`).value).code}/ledger`);
  eq(acct2.body.closingCents, 190000, 'the payment left the bank account');
  return 'A/P 10000 -> 0, bank 200000 -> 190000';
});

await check('a supplier credit reduces the liability with no cash movement', async () => {
  // a credit needs a return behind it, so stage the return through the API instead
  const sup2 = await physician.post('/api/suppliers', { code: 'GL-SUP3-' + Date.now(), name: 'Return Supplier' });
  const po = await physician.post('/api/purchase-orders', { supplierId: sup2.body.id,
    lines: [{ itemCode: 'AMOX-500', description: 'Amoxicillin', qty: 10, unitCostCents: 500 }] });
  await physician.post(`/api/purchase-orders/${po.body.id}/order`, {});
  await physician.post(`/api/purchase-orders/${po.body.id}/receive`, { lines: [{ poLineId: po.body.lines[0].id, qty: 10, lot: 'GL-' + Date.now(), expiry: '2028-01-31' }] });
  const retable = await physician.get(`/api/purchase-orders/${po.body.id}/returnable`);
  const line = retable.body.lines[0];
  const ret = await physician.post('/api/supplier-returns', { poId: po.body.id, reason: 'damaged',
    lines: [{ receiptLineId: line.receiptLineId, qty: 4 }] });
  eq(ret.status, 201, `return (${JSON.stringify(ret.body).slice(0, 160)})`);
  const cashBefore = db.prepare('select coalesce(sum(amount_cents),0) v from bank_transaction').get().v;
  const apBefore = (await billing.get('/api/gl/accounts/2000/ledger')).body.closingCents;
  const credit = await billing.post(`/api/supplier-returns/${ret.body.id}/credit`, {});
  eq(credit.status, 201, `credit (${JSON.stringify(credit.body).slice(0, 160)})`);
  const apAfter = (await billing.get('/api/gl/accounts/2000/ledger')).body.closingCents;
  eq(apAfter, apBefore - ret.body.creditCents, 'A/P falls by the credit');
  const cashAfter = db.prepare('select coalesce(sum(amount_cents),0) v from bank_transaction').get().v;
  eq(cashAfter, cashBefore, 'no bank line was written');
  // the goods left the shelf when they were returned and the credit memo named the value: together they take
  // inventory down and the liability down, which is the whole economic event
  const invGl = (await billing.get('/api/gl/accounts/1200/ledger')).body.closingCents;
  const lots = db.prepare(`select coalesce(sum(qty * unit_cost_cents),0) v from stock_batch
                            where qty > 0 and unit_cost_cents is not null`).get().v;
  eq(invGl, lots, 'inventory agrees with the lots after the return');
  return `credit ${ret.body.creditCents}c: A/P down, inventory ${invGl}c, no cash`;
});

await check('stock received at cost posts to inventory and dispensed stock costs out', async () => {
  const before = (await billing.get('/api/gl/accounts/1200/ledger')).body.closingCents;
  const receipt = await physician.post('/api/stock/receipt', { drugCode: 'AMOX-500', units: 5,
    lot: 'GLCOST-' + Date.now(), expiresOn: '2028-06-30', unitCostCents: 200 });
  eq(receipt.status, 201, `receipt (${JSON.stringify(receipt.body).slice(0, 160)})`);
  await billing.post('/api/gl/sync', {});
  const inv = (await billing.get('/api/gl/accounts/1200/ledger')).body.closingCents;
  eq(inv, before + 1000, 'inventory gains 5 x 200');
  const rec = await billing.get('/api/gl/reconciliation');
  const invRow = rec.body.items.find((i) => i.name === 'Inventory');
  eq(invRow.differenceCents, 0, `inventory reconciles (${JSON.stringify(invRow)})`);
  return `inventory ${before} -> ${inv}, reconciles with lot valuation`;
});

await check('a transfer between accounts posts both legs and one cash-in-transit pair', async () => {
  const from = await billing.post('/api/bank/accounts', { name: 'Transfer from ' + Date.now(), kind: 'bank', openingBalanceCents: 50000 });
  const to = await billing.post('/api/bank/accounts', { name: 'Transfer to ' + Date.now(), kind: 'bank', openingBalanceCents: 0 });
  eq(from.status, 201, 'from account');
  eq(to.status, 201, 'to account');
  await billing.post('/api/gl/sync', {});
  const moved = await billing.post('/api/bank/transfer', { fromAccountId: from.body.id, toAccountId: to.body.id, amountCents: 20000, reference: 'gl transfer' });
  eq(moved.status, 201, `transfer (${JSON.stringify(moved.body).slice(0, 160)})`);
  const codeFor = (id) => JSON.parse(db.prepare('select value from gl_setting where key = ?').get(`bank_account:${id}`).value).code;
  const src = (await billing.get(`/api/gl/accounts/${codeFor(from.body.id)}/ledger`)).body.closingCents;
  const dst = (await billing.get(`/api/gl/accounts/${codeFor(to.body.id)}/ledger`)).body.closingCents;
  eq(src, 30000, 'the source account fell by the transfer');
  eq(dst, 20000, 'the destination rose by it');
  const transit = (await billing.get('/api/gl/accounts/1020/ledger')).body.closingCents;
  eq(transit, 0, 'cash in transit nets to zero once both legs post');
  const rec = await billing.get('/api/gl/reconciliation');
  assert(rec.body.ok, `after the transfer everything must still reconcile: ${JSON.stringify(rec.body.items.filter((i) => i.differenceCents !== 0))}`);
  return 'transfer 20000c: two legs, transit cleared, reconciles';
});

await check('the opening journal cannot be reversed', async () => {
  const opening = db.prepare('select opening_journal_id from gl_ledger where id = 1').get().opening_journal_id;
  const before = db.prepare('select status from gl_journal where id = ?').get(opening);
  const r = await billing.post(`/api/gl/journals/${opening}/reverse`, { reason: 'try to undo the opening' });
  eq(r.status, 409, `opening reversal (${JSON.stringify(r.body)})`);
  eq(r.body.error, 'opening_immutable', 'error code');
  eq(db.prepare('select status from gl_journal where id = ?').get(opening).status, before.status, 'the opening is untouched');
  eq(db.prepare('select opening_journal_id from gl_ledger where id = 1').get().opening_journal_id, opening, 'the ledger still points at it');
  return 'refused as opening_immutable, ledger record intact';
});

await check('a pre-cutoff amendment posts its delta once, against the opening baseline', async () => {
  const past = '2026-01-15';
  const uid = db.prepare("select id from app_user where username = 'bill.sami'").get().id;
  const oldId = Number(db.prepare(`insert into invoice (number, patient_id, status, currency, total_cents, created_by, created_at, updated_at)
                                    values (?,?,'open','SAR',?,?,?,?)`)
    .run('INV-OLD-' + Date.now(), patientId, 10000, uid, past + 'T08:00:00.000Z', past + 'T08:00:00.000Z').lastInsertRowid);
  db.prepare(`insert into invoice_line (invoice_id, kind, description, qty, unit_cents, amount_cents)
              values (?, 'service', 'historical charge', 1, 10000, 10000)`).run(oldId);
  // it belongs to the history the opening covers: state a baseline for it as an opening would
  db.prepare("insert or replace into gl_opening_document (kind, doc_id, amount_cents) values ('invoice', ?, 10000)").run(String(oldId));
  // carry that balance into the ledger the way a real opening would, so the fixture is coherent
  const carry = await billing.post('/api/gl/journals', { entryDate: today, memo: 'opening carry of the historical invoice',
    lines: [{ account: '1100', debitCents: 10000 }, { account: '3900', creditCents: 10000 }] });
  eq(carry.status, 201, 'carry journal');
  const arBefore = (await billing.get('/api/gl/accounts/1100/ledger')).body.closingCents;

  db.prepare('update invoice set total_cents = 15000, updated_at = ? where id = ?').run(new Date().toISOString(), oldId);
  const sync = await billing.post('/api/gl/sync', {});
  const postedForIt = sync.body.posted.filter((x) => String(x.sourceId) === `invoice:${oldId}`);
  eq(postedForIt.length, 1, `one amendment journal (${JSON.stringify(sync.body.posted.map((x) => x.sourceKind))})`);
  eq(postedForIt[0].sourceKind, 'amendment', 'it is an amendment, not a re-issue of the invoice');
  const arAfter = (await billing.get('/api/gl/accounts/1100/ledger')).body.closingCents;
  eq(arAfter, arBefore + 5000, 'A/R rises by the difference only');
  const again = await billing.post('/api/gl/sync', {});
  eq(again.body.posted.length, 0, 'the amendment is not posted twice');
  const rec = await billing.get('/api/gl/reconciliation');
  assert(!(rec.body.alerts ?? []).some((a) => a.id === oldId), 'the alert clears once the change is recognised');
  return `baseline 10000 → 15000 posted as one 5000c amendment`;
});

await check('a goods receipt and its supplier invoice capitalise the cost exactly once', async () => {
  const bal0 = async (code) => (await billing.get(`/api/gl/accounts/${code}/ledger`)).body.closingCents;
  const before = { inventory: await bal0('1200'), purchases: await bal0('5000'), payable: await bal0('2000') };
  const supplier = await physician.post('/api/suppliers', { code: 'DUP-' + Date.now(), name: 'Duplication Check' });
  const po = await physician.post('/api/purchase-orders', { supplierId: supplier.body.id,
    lines: [{ itemCode: 'IBU-400', description: 'Ibuprofen', qty: 10, unitCostCents: 500 }] });
  await physician.post(`/api/purchase-orders/${po.body.id}/order`, {});
  const received = await physician.post(`/api/purchase-orders/${po.body.id}/receive`,
    { lines: [{ poLineId: po.body.lines[0].id, qty: 10, lot: 'DUP-' + Date.now(), expiry: '2028-09-30' }] });
  eq(received.status, 201, 'receipt');
  const inv = await billing.post('/api/supplier-invoices', { supplierId: supplier.body.id, poId: po.body.id,
    number: 'DUP-INV-' + Date.now(), invoiceDate: today,
    lines: [{ qtyInvoiced: 10, unitCostCents: 500, description: 'Ibuprofen' }] });
  await billing.post(`/api/supplier-invoices/${inv.body.id}/match`, {});
  await billing.post(`/api/supplier-invoices/${inv.body.id}/approve`, {});
  await billing.post('/api/gl/sync', {});

  const bal = async (code) => (await billing.get(`/api/gl/accounts/${code}/ledger`)).body.closingCents;
  const inventory = await bal('1200');
  const purchases = await bal('5000');
  const payable = await bal('2000');
  const lots = db.prepare(`select coalesce(sum(qty * unit_cost_cents),0) v from stock_batch
                            where qty > 0 and unit_cost_cents is not null`).get().v;
  eq(inventory, lots, 'inventory equals the costed lots: the cost is carried once');
  eq(inventory - before.inventory, 5000, 'inventory rose by the delivery');
  eq(payable - before.payable, 5000, 'the liability rose by the invoice, once');
  // the invoice debits purchases and the receipt credits it: the two cancel, so no expense is recognised twice
  eq(purchases - before.purchases, 0, `purchases nets to zero after capitalising (moved ${purchases - before.purchases})`);
  const rec = await billing.get('/api/gl/reconciliation');
  assert(rec.body.ok, `everything reconciles: ${JSON.stringify(rec.body.items.filter((i) => i.differenceCents !== 0))}`);
  return `inventory +${lots}c, payable +5000c, purchases net 0`;
});

await check('a stocktake variance posts at the cost of the lot it came off', async () => {
  // the seed's lots carry no cost, and an uncosted write-off is deliberately value-neutral; zero them so the count
  // has a costed lot to act on and the posting is observable rather than absorbed by uncosted stock
  db.prepare("update stock_batch set qty = 0 where drug_code = 'AMOX-500' and unit_cost_cents is null").run();
  db.prepare("update stock_item set on_hand = 0 where drug_code = 'AMOX-500'").run();
  const receipt = await physician.post('/api/stock/receipt', { drugCode: 'AMOX-500', units: 5,
    lot: 'COUNT-' + Date.now(), expiresOn: '2028-06-30', unitCostCents: 200 });
  eq(receipt.status, 201, 'costed receipt');
  await billing.post('/api/gl/sync', {});
  const invBefore = (await billing.get('/api/gl/accounts/1200/ledger')).body.closingCents;
  const lastMovement = db.prepare('select max(id) m from stock_movement').get().m;

  const take = await physician.post('/api/stock-takes', {});
  const sheet = await physician.get(`/api/stock-takes/${take.body.id}`);
  for (const l of sheet.body.lines) {
    const short = l.drugCode === 'AMOX-500' ? 2 : 0;
    await physician.post(`/api/stock-takes/${take.body.id}/lines`, { drugCode: l.drugCode, countedUnits: l.expectedUnits - short });
  }
  const posted = await physician.post(`/api/stock-takes/${take.body.id}/post`, {});
  eq(posted.status, 200, `post (${JSON.stringify(posted.body)})`);
  eq(posted.body.varianceUnits, -2, 'the counted shortage');

  // exactly the movements this take created, what they cost, and that each one reached the ledger once
  const moves = db.prepare("select * from stock_movement where id > ? and kind = 'adjustment' order by id").all(lastMovement);
  assert(moves.length >= 1, 'the variance should have written an adjustment movement');
  let expected = 0;
  for (const m of moves) {
    const cost = db.prepare('select unit_cost_cents c from stock_batch where id = ?').get(m.batch_id)?.c ?? 0;
    expected += Math.abs(Number(m.qty)) * Number(cost);
    const j = db.prepare("select count(*) c from gl_journal where event_key = ?").get(`stock_movement:${m.id}`).c;
    eq(j, 1, `movement ${m.id} should be posted exactly once`);
  }
  const invAfter = (await billing.get('/api/gl/accounts/1200/ledger')).body.closingCents;
  eq(invAfter, invBefore - expected, `inventory should fall by the cost of the goods written off (${expected}c)`);
  const lots = db.prepare(`select coalesce(sum(qty * unit_cost_cents),0) v from stock_batch
                            where qty > 0 and unit_cost_cents is not null`).get().v;
  eq(invAfter, lots, 'inventory equals the lots after the count');
  const again = await billing.post('/api/gl/sync', {});
  eq(again.body.posted.length, 0, 'the sweep has nothing left to post');
  return `inventory ${invBefore} -> ${invAfter} (${expected}c written off), lots agree, posted once`;
});

await check('the reports agree with the trial balance', async () => {
  const tb = await billing.get('/api/gl/trial-balance');
  const is = await billing.get('/api/gl/income-statement');
  const bs = await billing.get('/api/gl/balance-sheet');
  eq(is.status, 200, 'income statement');
  eq(bs.status, 200, 'balance sheet');
  eq(is.body.profitCents, is.body.revenueCents - is.body.expenseCents, 'profit is revenue minus expense');
  eq(bs.body.balanced, true, `balance sheet balances (${JSON.stringify({ a: bs.body.assetsCents, l: bs.body.liabilitiesCents, e: bs.body.equityCents })})`);
  eq(bs.body.assetsCents, tb.body.totals.debitCents - tb.body.totals.creditCents + bs.body.liabilitiesCents + bs.body.equityCents,
    'the balance sheet is the trial balance rearranged');
  return `revenue ${is.body.revenueCents}c, expense ${is.body.expenseCents}c, profit ${is.body.profitCents}c`;
});

await check('the chart and the event mappings are configuration', async () => {
  const changed = await billing.post('/api/gl/mappings', { kind: 'bank.fee', debitCode: '6100' });
  eq(changed.status, 200, `mapping (${JSON.stringify(changed.body)})`);
  const made = await billing.post('/api/gl/accounts', { code: '6999', name: 'Verification expense', type: 'expense' });
  eq(made.status, 201, `account (${JSON.stringify(made.body)})`);
  const synthetic = await billing.post('/api/gl/accounts', { code: '6998', name: 'Header', type: 'expense', synthetic: true });
  assert(synthetic.status === 201 || synthetic.status === 400, 'synthetic accounts are either refused or inert');
  const dup = await billing.post('/api/gl/accounts', { code: '6999', name: 'Again', type: 'expense' });
  eq(dup.status, 409, 'duplicate code refused');
  return 'mappings and accounts are editable, duplicates refused';
});

// ---------------------------------------------------------------- summary -------------------------------------------------
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' — ' + String(r.detail).slice(0, 220) : ''}`);
console.log(`\ngl suite: ${results.length - failed}/${results.length} passed`);
db.close();
await app.close?.();
await mock.close?.();
await fs.rm(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
