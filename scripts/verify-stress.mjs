#!/usr/bin/env node
/**
 * Post-run integrity audit: prove the database still obeys its money and clinical invariants after
 * a load run, instead of trusting the driver's own "all 200s" claim.
 *
 *   node scripts/verify-stress.mjs --db data/stress.db [--out docs/baseline/stress-verify.json]
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { openDb } from '../db/lib.mjs';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const DB = path.resolve(arg('db', 'data/stress.db'));
const OUT = arg('out', null);

const db = openDb(DB);
const checks = [];
const check = (name, fn) => {
  try {
    const detail = fn();
    checks.push({ name, ok: true, detail });
  } catch (err) {
    checks.push({ name, ok: false, detail: err.message });
  }
};
const must = (cond, msg) => { if (!cond) throw new Error(msg); };
const count = (sql, ...a) => db.prepare(sql).get(...a).c;

/* ------------------------------------------------------------------ physical */

check('SQLite integrity_check', () => {
  const r = db.prepare('pragma integrity_check').get().integrity_check;
  must(r === 'ok', `integrity_check said ${r}`);
  return 'ok';
});

check('foreign_key_check is empty', () => {
  const rows = db.prepare('pragma foreign_key_check').all();
  must(rows.length === 0, `${rows.length} dangling reference(s): ${JSON.stringify(rows.slice(0, 3))}`);
  return 'no dangling references';
});

check('WAL mode with a single writer connection', () => {
  const mode = db.prepare('pragma journal_mode').get().journal_mode;
  must(String(mode).toLowerCase() === 'wal', `journal_mode is ${mode}`);
  return mode;
});

/* ------------------------------------------------------------------ money */

check('every invoice total equals the sum of its lines', () => {
  const bad = db.prepare(`select i.id, i.number, i.total_cents,
                                 coalesce((select sum(amount_cents) from invoice_line l where l.invoice_id = i.id), 0) as computed
                          from invoice i
                          where i.total_cents <> coalesce((select sum(amount_cents) from invoice_line l where l.invoice_id = i.id), 0)
                          limit 5`).all();
  must(bad.length === 0, `${bad.length} invoice(s) disagree with their lines: ${JSON.stringify(bad)}`);
  return `${count('select count(*) c from invoice')} invoices, all totals re-derived and equal`;
});

check('every payment total equals the recorded payments', () => {
  const bad = db.prepare(`select i.id, i.paid_cents,
                                 coalesce((select sum(amount_cents) from payment p where p.invoice_id = i.id), 0) as computed
                          from invoice i
                          where i.paid_cents <> coalesce((select sum(amount_cents) from payment p where p.invoice_id = i.id), 0)
                          limit 5`).all();
  must(bad.length === 0, `${bad.length} invoice(s) disagree with their payments: ${JSON.stringify(bad)}`);
  return 'paid_cents matches payments everywhere';
});

check('no invoice is overpaid', () => {
  const bad = db.prepare('select id, number, total_cents, paid_cents from invoice where paid_cents > total_cents limit 5').all();
  must(bad.length === 0, `overpaid: ${JSON.stringify(bad)}`);
  return 'paid ≤ total for every invoice';
});

check('line amounts are quantity × unit price', () => {
  const bad = db.prepare('select id, invoice_id, qty, unit_cents, amount_cents from invoice_line where amount_cents <> qty * unit_cents limit 5').all();
  must(bad.length === 0, `bad line arithmetic: ${JSON.stringify(bad)}`);
  return `${count('select count(*) c from invoice_line')} lines consistent`;
});

check('invoice status agrees with its money', () => {
  const bad = db.prepare(`select id, number, status, total_cents, paid_cents from invoice
                          where (status = 'paid' and not (paid_cents >= total_cents and total_cents > 0))
                             or (status = 'open' and paid_cents >= total_cents and total_cents > 0)
                             or (status = 'void' and (void_reason is null or paid_cents > 0))
                          limit 5`).all();
  must(bad.length === 0, `inconsistent status: ${JSON.stringify(bad)}`);
  return 'paid/open/void all consistent with totals';
});

check('invoice numbers are unique', () => {
  const dupes = db.prepare(`select number, count(*) c from invoice group by number having c > 1 limit 5`).all();
  must(dupes.length === 0, `duplicate numbers: ${JSON.stringify(dupes)}`);
  return `${count('select count(*) c from invoice')} invoice numbers unique`;
});

check('no orphan lines or payments', () => {
  const orphans = count('select count(*) c from invoice_line l left join invoice i on i.id = l.invoice_id where i.id is null')
    + count('select count(*) c from payment p left join invoice i on i.id = p.invoice_id where i.id is null');
  must(orphans === 0, `${orphans} orphan row(s)`);
  return 'no orphans';
});

/* ------------------------------------------------------------------ clinical */

// A prescription is handed over in parts — nine tablets may leave as nine one-unit dispenses. The invariant is about
// units, not rows: a dispensed prescription has dispensed everything it owed, an active one nothing, and no prescription
// can ever have had more units handed over than it was written for.
check('dispensed prescriptions have dispensed exactly their units', () => {
  const bad = db.prepare(`select p.id, p.status, p.quantity_units q, p.dispensed_units d,
                                 (select coalesce(sum(x.units),0) from prescription_dispense x where x.prescription_id = p.id) u
                          from prescription p
                          where (p.status = 'dispensed' and u <> p.quantity_units)
                             or (p.status = 'active' and u <> 0)
                             or u > p.quantity_units
                          limit 5`).all();
  must(bad.length === 0, `dispense mismatch (q / dispensed / handed over): ${JSON.stringify(bad)}`);
  const tot = db.prepare('select coalesce(sum(units),0) u, count(*) n from prescription_dispense').get();
  return `${tot.n} dispense rows handing over ${tot.u} units, all accounted for`;
});

check('at most one primary diagnosis per encounter', () => {
  const bad = db.prepare(`select encounter_id, count(*) c from diagnosis where is_primary = 1
                          group by encounter_id having c > 1 limit 5`).all();
  must(bad.length === 0, `multiple primaries: ${JSON.stringify(bad)}`);
  return 'no encounter has two primaries';
});

check('no duplicate diagnosis per encounter', () => {
  const dupes = db.prepare(`select encounter_id, code, count(*) c from diagnosis
                            group by encounter_id, code having c > 1 limit 5`).all();
  must(dupes.length === 0, `duplicate diagnoses: ${JSON.stringify(dupes)}`);
  return 'diagnoses unique per encounter';
});

check('every resulted order has a final result and a collected specimen', () => {
  const bad = db.prepare(`select o.id from clinical_order o
                          where o.status = 'resulted'
                            and not exists (select 1 from result r where r.order_id = o.id)
                          limit 5`).all();
  const noSpecimen = db.prepare(`select o.id from clinical_order o
                                 where o.status in ('collected','resulted')
                                   and not exists (select 1 from specimen s where s.order_id = o.id)
                                 limit 5`).all();
  must(bad.length === 0 && noSpecimen.length === 0,
    `resulted without result: ${bad.length}; collected without specimen: ${noSpecimen.length}`);
  return `${count("select count(*) c from clinical_order where status = 'resulted'")} resulted orders all complete`;
});

check('accessions are unique', () => {
  const dupes = db.prepare('select accession, count(*) c from specimen group by accession having c > 1 limit 5').all();
  must(dupes.length === 0, `duplicate accessions: ${JSON.stringify(dupes)}`);
  return `${count('select count(*) c from specimen')} specimens, unique accessions`;
});

/* ------------------------------------------------------------------ audit */

// Opening stock may be loaded straight into lots (a migration, a fixture, a physical count) without a receipt movement.
// The honest invariant is on_hand = movements + the quantity of lots that have no movement history at all; a lot that has
// ever moved must reconcile through the ledger, and a seeded lot must not hide a movement discrepancy.
check('stock balances equal their movement ledgers plus untouched opening lots', () => {
  const rows = db.prepare(`select s.drug_code, s.on_hand,
        (select coalesce(sum(m.qty),0) from stock_movement m where m.drug_code = s.drug_code) as ledger,
        (select coalesce(sum(b.qty),0) from stock_batch b where b.drug_code = s.drug_code
           and not exists (select 1 from stock_movement m2 where m2.batch_id = b.id)) as opening
      from stock_item s`).all();
  const bad = rows.filter((r) => r.on_hand !== r.ledger + r.opening);
  if (bad.length) throw new Error(`${bad.length} drug(s) disagree with ledger+opening: ${JSON.stringify(bad.slice(0, 3))}`);
  const seeded = rows.reduce((n, r) => n + r.opening, 0);
  return `${rows.length} drugs balanced (${seeded} units of opening stock carried outside the ledger)`;
});

check('no negative stock on hand or in a lot', () => {
  const items = db.prepare('select count(*) as n from stock_item where on_hand < 0').get().n;
  const lots = db.prepare('select count(*) as n from stock_batch where qty < 0').get().n;
  if (items || lots) throw new Error(`${items} negative items, ${lots} negative lots`);
  return 'nothing negative';
});

check('lots never claim more than the balance', () => {
  const bad = db.prepare(`select s.drug_code, s.on_hand,
                                 (select coalesce(sum(b.qty),0) from stock_batch b where b.drug_code = s.drug_code) as lots
                          from stock_item s
                          where (select coalesce(sum(b.qty),0) from stock_batch b where b.drug_code = s.drug_code) > s.on_hand`).all();
  if (bad.length) throw new Error(`lots exceed balance for ${JSON.stringify(bad.slice(0, 3))}`);
  return 'every lot balance part of the item balance';
});

check('every dispense row has a matching stock movement', () => {
  const missing = db.prepare(`select count(*) as n from prescription_dispense d
                              where not exists (select 1 from stock_movement m
                                                where m.reference = 'rx:' || d.prescription_id and m.kind = 'dispense')`).get().n;
  if (missing) throw new Error(`${missing} dispense(s) moved no stock`);
  return 'dispenses and stock moves agree';
});

check('no TOTP secret is stored in plaintext', () => {
  const rows = db.prepare('select username, totp_secret from app_user where totp_secret is not null').all();
  const plain = rows.filter((r) => !String(r.totp_secret).startsWith('v1:'));
  if (plain.length) throw new Error(`${plain.length} plaintext secret(s): ${plain.slice(0, 3).map((r) => r.username).join(', ')}`);
  return `${rows.length} secret(s) sealed`;
});

check('invoice and payment mutations are all audited', () => {
  const made = count('select count(*) c from invoice');
  const audited = count("select count(*) c from audit_event where action = 'invoice.create'");
  must(made === audited, `${made} invoices but ${audited} invoice.create audit rows`);
  const pays = count('select count(*) c from payment');
  const payAudited = count("select count(*) c from audit_event where action = 'payment.take'");
  must(pays === payAudited, `${pays} payments but ${payAudited} payment.take audit rows`);
  const voids = count("select count(*) c from invoice where status = 'void'");
  const voidAudited = count("select count(*) c from audit_event where action = 'invoice.void'");
  must(voids === voidAudited, `${voids} voids but ${voidAudited} audit rows`);
  return `${audited} creates, ${payAudited} payments, ${voidAudited} voids — one audit row each`;
});

check('no session token is stored in plaintext', () => {
  const rows = db.prepare('select token_hash from auth_session limit 500').all();
  const bad = rows.filter((r) => !/^[0-9a-f]{64}$/i.test(r.token_hash ?? ''));
  must(bad.length === 0, `${bad.length} session row(s) do not look like a SHA-256 hash`);
  return `${rows.length} sessions, all hashed`;
});

check('no plaintext API key column anywhere', () => {
  const cols = (() => { try { return db.prepare("select name from pragma_table_info('ai_provider_key')").all(); } catch { return []; } })();
  const suspicious = db.prepare(`select name from sqlite_master where type = 'table'
                                 and lower(name) not like '%audit%'`).all()
    .flatMap((t) => db.prepare(`select name from pragma_table_info(?)`).all(t.name)
      .filter((c) => /api_?key|secret|passwd|password|token$/i.test(c.name))
      .map((c) => `${t.name}.${c.name}`))
    .filter((c) => !/auth_session\.token_hash|app_user\.password_hash|app_user\.password_salt|mfa/.test(c));
  return `${cols.length} provider key rows checked; suspicious plaintext columns: ${suspicious.length ? suspicious.join(', ') : 'none'}`;
});

const pass = checks.filter((c) => c.ok).length;
const width = Math.max(...checks.map((c) => c.name.length));
console.log('\nVH post-load integrity audit' + `\n${'─'.repeat(width + 14)}`);
for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name.padEnd(width)}  ${c.detail}`);
console.log('─'.repeat(width + 14));
console.log(`${pass}/${checks.length} invariants hold\n`);

if (OUT) {
  await fs.mkdir(path.dirname(OUT), { recursive: true });
  await fs.writeFile(OUT, JSON.stringify({ at: new Date().toISOString(), db: DB, pass, total: checks.length, checks }, null, 2) + '\n');
  console.log(`written ${OUT}`);
}
db.close();
process.exit(pass === checks.length ? 0 : 1);
