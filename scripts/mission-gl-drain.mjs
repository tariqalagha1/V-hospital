/**
 * Drain the ledger queue on the finished mission database and prove the gap was queue depth, not lost recognition.
 * Boots the app on the same database (as VH would), syncs until a pass posts nothing new, then compares the ledger with
 * the invoice and payment books.
 */
import { createServer } from '../server/index.mjs';
import { makeClient } from '../test/helpers.mjs';
import { DatabaseSync } from 'node:sqlite';

const DB = process.argv[2] ?? 'C:/Users/tariq/Documents/VH/data/mission-40.db';
const app = await createServer({ dbFile: DB, allowInsecureConfig: true, env: { ...process.env, VH_LOG_LEVEL: 'error' } });
await new Promise((r) => app.server.listen(4640, '127.0.0.1', r));
const base = 'http://127.0.0.1:4640';

const login = await fetch(`${base}/api/auth/dev-login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'admin' }) });
const jar = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
const csrf = decodeURIComponent((jar.match(/vh_csrf=([^;]*)/) ?? [])[1] ?? '');
const headers = { 'content-type': 'application/json', 'x-csrf-token': csrf, cookie: jar };

let passes = 0, totalPosted = 0;
for (let i = 0; i < 60; i++) {
  const r = await fetch(`${base}/api/gl/sync`, { method: 'POST', headers, body: '{}' });
  const b = await r.json();
  const n = Array.isArray(b.posted) ? b.posted.length : 0;
  passes++; totalPosted += n;
  if (!n) break;
}
const db = new DatabaseSync(DB);
const one = (s) => db.prepare(s).get().n;
console.log(JSON.stringify({
  passes, totalPosted,
  arDebits: one("select coalesce(sum(debit_cents),0) n from gl_journal_line where account_code='1100'"),
  invoiceTotal: one('select coalesce(sum(total_cents),0) n from invoice where status <> ?') ?? null,
  cashDebits: one("select coalesce(sum(debit_cents),0) n from gl_journal_line where account_code in ('1010','1020')"),
  paymentTotal: one('select coalesce(sum(amount_cents),0) n from payment'),
  journals: one('select count(*) n from gl_journal'),
  unbalanced: one('select count(*) n from (select journal_id from gl_journal_line group by journal_id having sum(debit_cents) <> sum(credit_cents))'),
  creditNoteLeak: one("select coalesce(sum(debit_cents),0) n from gl_journal_line where account_code='1100' and debit_cents < 0"),
}, null, 2));
try { await app.close?.(); } catch {}
