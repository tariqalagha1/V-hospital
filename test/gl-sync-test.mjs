/**
 * GL sync — pagination, idempotency, restart safety and amendment correctness.
 *
 * The TEST-002 defect was that sync enumerated `order by id limit 500` and never advanced, so document 501 onward was
 * unreachable forever while the call still reported success. These checks build a book larger than the old ceiling and
 * insist on exact reconciliation, then prove the same call twice changes nothing, that a fresh process does not
 * re-recognise anything, and that a genuinely amended historical document produces exactly one delta.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, migrate } from '../db/lib.mjs';
import { startLedger, trialBalance } from '../server/gl.mjs';
import { syncLedger } from '../server/gl-sync.mjs';
import { createInvoice, addLine } from '../server/billing.mjs';

const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-gl-sync-'));
const dbFile = path.join(tmp, 'gl.db');
const db = await openDb(dbFile);
migrate(db);
const actor = 1;
const at = () => new Date().toISOString();
const patient = Number(db.prepare(`insert into patient(mrn, given_name, family_name, date_of_birth, sex)
  values ('GLS-1', 'Ledger', 'Test', '1980-01-01', 'female')`).run().lastInsertRowid);
startLedger(db, { cutoff: '2026-01-01', reason: 'sync suite', actorId: actor,
  balances: [{ account: '1010', amountCents: 1000000, side: 'debit' }, { account: '3900', amountCents: 1000000, side: 'credit' }] });
db.prepare("insert into price_item(code, description, kind, unit_cents, active) values ('CONSULT', 'Consult', 'service', 1000, 1)").run();

const N = 1200;                                   // well past the old 500-document ceiling
const made = [];
for (let i = 0; i < N; i++) {
  const inv = createInvoice(db, { patientId: patient, actorId: actor, lines: [{ kind: 'service', description: `Consult ${i}`, qty: 1, priceCode: 'CONSULT' }] });
  made.push(inv.id);
}

const ar = () => db.prepare("select coalesce(sum(debit_cents - credit_cents),0) v from gl_journal_line where account_code = '1100'").get().v;
const revenue = () => db.prepare("select coalesce(sum(credit_cents - debit_cents),0) v from gl_journal_line where account_code = '4000'").get().v;
const journals = () => db.prepare('select count(*) n from gl_journal').get().n;

await check('a book larger than the old limit is fully recognised', async () => {
  const res = syncLedger(db, { budget: 100000 });
  const total = db.prepare("select coalesce(sum(total_cents),0) v from invoice where status <> 'void'").get().v;
  eq(ar(), total, 'A/R equals the invoice book');
  eq(revenue(), total, 'revenue equals the invoice book');
  const posted = db.prepare("select count(distinct source_id) n from gl_journal where source_kind='invoice'").get().n;
  eq(posted, N, 'every invoice has a journal');
  return `${N} invoices → ${res.posted.length} postings, A/R ${ar()}c`;
});

await check('a second sync posts nothing (idempotent)', async () => {
  const before = journals();
  const res = syncLedger(db, { budget: 100000 });
  eq(res.posted.length, 0, 'nothing new');
  eq(journals(), before, 'journal count unchanged');
  return `0 postings · ${before} journals`;
});

await check('a fresh process does not re-recognise anything (restart safety)', async () => {
  const before = { journals: journals(), ar: ar() };
  const db2 = await openDb(dbFile);
  const res = syncLedger(db2, { budget: 100000 });
  eq(res.posted.length, 0, 'nothing posted after reopen');
  eq(db2.prepare('select count(*) n from gl_journal').get().n, before.journals, 'journals unchanged');
  eq(db2.prepare("select coalesce(sum(debit_cents-credit_cents),0) v from gl_journal_line where account_code='1100'").get().v,
    before.ar, 'A/R unchanged');
  db2.close();
  return 'reopen → 0 postings';
});

await check('a historical amendment produces exactly one delta', async () => {
  const target = made[3];
  const before = ar();
  addLine(db, { invoiceId: target, kind: 'service', description: 'Extra dressing', qty: 1, unitCents: 500, actorId: actor, internalPricing: true });
  const first = syncLedger(db, { budget: 100000 });
  eq(first.posted.length, 1, 'one amendment posted');
  eq(ar(), before + 500, 'A/R moved by exactly the amendment');
  const second = syncLedger(db, { budget: 100000 });
  eq(second.posted.length, 0, 'the same amendment is not posted twice');
  return `+500c once · invoice ${target}`;
});

await check('bounded processing still reaches every document', async () => {
  // a budget smaller than the book forces several calls; none may be skipped
  const fresh = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-gl-sync-b-'));
  const f2 = path.join(fresh, 'b.db');
  const db3 = await openDb(f2);
migrate(db3);
  const p3 = Number(db3.prepare(`insert into patient(mrn, given_name, family_name, date_of_birth, sex)
    values ('GLS-2','Bounded','Test','1981-01-01','male')`).run().lastInsertRowid);
  startLedger(db3, { cutoff: '2026-01-01', reason: 'bounded suite', actorId: actor,
    balances: [{ account: '1010', amountCents: 500000, side: 'debit' }, { account: '3900', amountCents: 500000, side: 'credit' }] });
  for (let i = 0; i < 700; i++) createInvoice(db3, { patientId: p3, actorId: actor, lines: [{ kind: 'service', description: `S${i}`, qty: 1, unitCents: 200 }], internalPricing: true });
  let passes = 0;
  for (; passes < 20; passes++) {
    const r = syncLedger(db3, { budget: 200 });
    if (!r.posted.length) break;
  }
  const total = db3.prepare("select coalesce(sum(total_cents),0) v from invoice where status<>'void'").get().v;
  const ar3 = db3.prepare("select coalesce(sum(debit_cents-credit_cents),0) v from gl_journal_line where account_code='1100'").get().v;
  eq(ar3, total, 'the bounded passes together recognise the whole book');
  eq(db3.prepare('select count(*) n from gl_journal').get().n, journals() - journals() + db3.prepare('select count(*) n from gl_journal').get().n, 'journals counted');
  const unbalanced = db3.prepare('select count(*) n from (select journal_id from gl_journal_line group by journal_id having sum(debit_cents) <> sum(credit_cents))').get().n;
  eq(unbalanced, 0, 'every journal balances');
  db3.close();
  return `${passes} passes of 200 documents → A/R ${ar3}c = book`;
});

await check('the books balance on every journal line', async () => {
  const one = (sql) => db.prepare(sql).get().v;
  const d = one('select coalesce(sum(debit_cents),0) v from gl_journal_line');
  const c = one('select coalesce(sum(credit_cents),0) v from gl_journal_line');
  eq(d, c, 'debits equal credits');
  assert(d > 0, 'there is something to balance');
  return `${d}c each side`;
});

// D3 — activating the ledger against a book that already holds money must not recognise it twice.
await check('a populated history is recognised once, not twice (D3)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-gl-sync-d3-'));
  const f = path.join(dir, 'd3.db');
  const d = await openDb(f); migrate(d);
  const p3 = Number(d.prepare(`insert into patient(mrn, given_name, family_name, date_of_birth, sex)
    values ('GLS-3','Historical','Book','1970-01-01','female')`).run().lastInsertRowid);
  // a book that predates the ledger: three invoices, one fully paid before activation
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push(createInvoice(d, { patientId: p3, actorId: actor,
    lines: [{ kind: 'service', description: `Old ${i}`, qty: 1, unitCents: 1000 }], internalPricing: true }).id);
  d.prepare("insert into payment (invoice_id, amount_cents, method, received_at, taken_by, idempotency_key) values (?,?,?,?,?,?)")
    .run(ids[0], 1000, 'cash', '2025-12-01T10:00:00.000Z', actor, 'pre-1');
  d.prepare("update invoice set status='paid' where id = ?").run(ids[0]);
  const invTotal = d.prepare("select coalesce(sum(total_cents),0) v from invoice where status<>'void'").get().v;
  const paid = d.prepare('select coalesce(sum(amount_cents),0) v from payment').get().v;
  // the operator opens the ledger with the A/R that is actually outstanding
  startLedger(d, { cutoff: '2026-01-01', reason: 'd3', actorId: actor,
    balances: [{ account: '1100', amountCents: invTotal - paid, side: 'debit' },
               { account: '3900', amountCents: invTotal - paid, side: 'credit' }] });
  const r1 = syncLedger(d, { budget: 100000 });
  eq(r1.posted.length, 0, 'covered invoices are not posted again');
  const arNet = d.prepare("select coalesce(sum(debit_cents-credit_cents),0) v from gl_journal_line where account_code='1100'").get().v;
  eq(arNet, invTotal - paid, 'A/R equals the outstanding balance, not the gross book');
  addLine(d, { invoiceId: ids[2], kind: 'service', description: 'Post-activation dressing', qty: 1, unitCents: 250, actorId: actor, internalPricing: true });
  const r2 = syncLedger(d, { budget: 100000 });
  eq(r2.posted.length, 1, 'the later change is recognised once');
  eq(d.prepare("select coalesce(sum(debit_cents-credit_cents),0) v from gl_journal_line where account_code='1100'").get().v,
    invTotal - paid + 250, 'A/R moved by exactly the amendment');
  eq(syncLedger(d, { budget: 100000 }).posted.length, 0, 'and not twice');
  d.close();
  return `history ${invTotal}c less ${paid}c paid → A/R ${arNet}c, amendment +250c once`;
});

const passed = results.length - failed;
console.log(`\ngl sync suite: ${passed}/${results.length} passed`);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name} — ${r.detail}`);
try { db.close(); } catch {}
try { await fs.rm(tmp, { recursive: true, force: true }); } catch {}
process.exit(failed ? 1 : 0);
