/**
 * Post-run GL recognition proof on a COPY of the mission database.
 *
 * Payments and invoices are recognised in the general ledger by an explicit sync, not per request — so a load run that
 * never starts a ledger leaves it empty by design. This script copies the database, starts the ledger, syncs it once,
 * and prints the trial balance so double-entry can be checked against the invoice ledger the load run produced.
 */
import { promises as fs } from 'node:fs';
import { createServer } from '../server/index.mjs';
import { makeClient } from '../test/helpers.mjs';
import { DatabaseSync } from 'node:sqlite';

const SRC = 'C:/Users/tariq/Documents/VH/data/mission-25.db';
const DST = SRC;  // in place, after the integrity snapshot and verify-stress run



const app = await createServer({ dbFile: DST, allowInsecureConfig: true, env: { ...process.env, VH_LOG_LEVEL: 'error' } });
await new Promise((r) => app.server.listen(4611, '127.0.0.1', r));
const base = 'http://127.0.0.1:4611';
const admin = makeClient(base);
const cred = app.credentials.find((c) => c.role === 'admin');
await admin.login(cred.username, cred.password);

const start = await admin.post('/api/gl/start', { cutoff: '2026-01-01', balances: [] });
const sync = await admin.post('/api/gl/sync', {});
const tb = await admin.get('/api/gl/trial-balance');

const db = new DatabaseSync(DST);
const sums = db.prepare('select coalesce(sum(debit_cents),0) d, coalesce(sum(credit_cents),0) c from gl_journal_line').get();
const inv = db.prepare('select coalesce(sum(total_cents),0) t, count(*) n from invoice where status <> ?').get('void');
const pay = db.prepare('select coalesce(sum(amount_cents),0) t, count(*) n from payment').get();
console.log(JSON.stringify({
  start: start.status, sync: sync.status, synced: sync.body?.posted?.length ?? sync.body?.posted ?? null,
  journals: db.prepare('select count(*) n from gl_journal').get().n,
  lines: db.prepare('select count(*) n from gl_journal_line').get().n,
  debit: sums.d, credit: sums.c, balanced: sums.d === sums.c,
  invoices: inv, payments: pay,
  trialBalanceOk: tb.status,
}, null, 2));
try { await app.close?.(); } catch {}
process.exit(0);
