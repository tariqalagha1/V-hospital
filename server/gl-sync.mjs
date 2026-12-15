/**
 * The bridge between the subledgers and the general ledger.
 *
 * There is exactly one rule here: **a document is posted once, and the ledger is the only place a number is
 * counted**. Each source row carries a stable `event_key` (`payment:41`, `supplier_credit:3`), so running the sync
 * twice posts nothing the second time, and a journal that already exists under that key is replayed rather than
 * duplicated.
 *
 * Two shapes of posting are used:
 *
 * - **Fixed-amount documents** (a payment, a bank line, a supplier invoice, a credit) post their own amount.
 * - **Cumulative documents** (an invoice, whose lines can be edited and which can be voided) are brought to their
 *   current total with a *delta* journal: the sync reads what the ledger already says about that invoice and posts
 *   the difference. Editing an invoice therefore corrects the ledger instead of being invisible to it.
 *
 * Money is never recognised twice. A patient payment posts `Dr undeposited funds / Cr AR`, and the bank line that
 * banks that same payment posts `Dr bank / Cr undeposited funds` — one event, two legs, one net effect on income.
 * A supplier payment's bank withdrawal is skipped for the same reason, and a supplier credit's refund is posted
 * from the refund row, not from the bank line that carries it.
 */

import { postJournal, mappingFor, ledgerState } from './gl.mjs';
import { assertSqlIdentifier } from './sql-ident.mjs';

// The only tables gl-sync pages over; the identifier is validated before it reaches SQL text.
const PAGES_TABLES = Object.freeze(['supplier_invoice', 'payment_adjustment', 'bank_transaction']);

const dateOf = (v, fallback = null) => {
  if (!v) return fallback;
  const s = String(v);
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : fallback;
};
const today = () => new Date().toISOString().slice(0, 10);

/** Only documents at or after the ledger cutoff are ever picked up. */
const after = (state, isoDate) => !!isoDate && isoDate >= state.cutoff;

function twoLegs(db, kind, amount, memo, extra = {}) {
  const map = mappingFor(db, kind, extra);
  const lines = [];
  if (map.debitCode) lines.push({ account: map.debitCode, debitCents: amount });
  if (map.creditCode) lines.push({ account: map.creditCode, creditCents: amount });
  if (lines.length !== 2) {
    throw new Error(`mapping for ${kind} needs both sides`);
  }
  return lines;
}

/**
 * What the ledger already says about one document **on one account**. The account filter is not optional: a journal
 * has two sides, so summing every line of it returns debit == credit and a delta of zero — which silently reposted
 * the whole invoice on every sync.
 */
function postedFor(db, sourceKind, sourceId, code) {
  return db.prepare(`select coalesce(sum(l.debit_cents),0) d, coalesce(sum(l.credit_cents),0) c
                       from gl_journal j join gl_journal_line l on l.journal_id = j.id
                      where j.source_kind = ? and j.source_id = ? and l.account_code = ?`)
    .get(sourceKind, String(sourceId), String(code));
}

const postedCount = (db, sourceKind, sourceId) =>
  db.prepare('select count(*) c from gl_journal where source_kind = ? and source_id = ?')
    .get(sourceKind, String(sourceId)).c;


/**
 * Walk a document table in id order without holding it all in memory. `limit` is the page size, not a ceiling on how
 * many documents a sync may ever recognise: the cursor moves, so document 3,000 is reached on the third page. `budget`
 * caps the work in one call so a sync pass cannot block the event loop for an unbounded time — the next pass resumes
 * from the last id it reached, which is what makes recognition complete rather than permanently stuck below a limit.
 */

/* Incremental recognition: each source keeps a watermark in gl_setting (key/value, no schema change).
 * Append-only tables use a high-water id. Invoices can be amended, so their watermark is (updated_at, id). */
const cursorOf = (db, key) => db.prepare('select value from gl_setting where key = ?').get(`sync:cursor:${key}`)?.value ?? null;
const setCursor = (db, key, value) => db.prepare('insert into gl_setting (key, value) values (?,?) on conflict(key) do update set value = excluded.value')
  .run(`sync:cursor:${key}`, String(value));

function* pages(db, table, { where = null, size = 500 } = {}) {
  assertSqlIdentifier(table, PAGES_TABLES, 'gl-sync page table');
  const clause = where ? ` and (${where})` : '';
  let cursor = 0;
  const stmt = db.prepare(`select * from ${table} where id > ?${clause} order by id limit ?`);
  for (;;) {
    const rows = stmt.all(cursor, size);
    if (!rows.length) return;
    for (const row of rows) { cursor = row.id; yield row; }
  }
}

/** A/R already recognised per document, in one query instead of one query per document. */
function postedArMap(db, sourceKind = 'invoice', onlyId = null) {
  const rows = db.prepare(`select j.source_id as id, coalesce(sum(l.debit_cents - l.credit_cents), 0) as v
                             from gl_journal j join gl_journal_line l on l.journal_id = j.id
                            where j.source_kind = ? and l.account_code = '1100' ${onlyId == null ? '' : 'and j.source_id = ?'}
                            group by j.source_id`).all(...(onlyId == null ? [sourceKind] : [sourceKind, String(onlyId)]));
  return new Map(rows.map((r) => [String(r.id), r.v]));
}

const coalesceTs = (inv) => inv.updated_at ?? inv.created_at;

function postedCountMap(db, sourceKind) {
  const rows = db.prepare('select source_id as id, count(*) as n from gl_journal where source_kind = ? group by source_id')
    .all(sourceKind);
  return new Map(rows.map((r) => [String(r.id), r.n]));
}

/**
 * Post the sync for one database, up to `limit` documents per source.
 * Returns what it posted, so a screen or a report can say "3 documents were recognised".
 */
export function syncLedger(db, { limit = 500, budget = 5000 } = {}) {
  const state = ledgerState(db);
  if (!state.started) {
    return { started: false, posted: [], skipped: 'ledger_not_started' };
  }
  const posted = [];
  const spent = () => posted.length >= budget;
  let deferred = false;
  const post = (args) => {
    const res = postJournal(db, { ...args, actorId: null });
    if (!res.idempotentReplay) posted.push({ number: res.journal.number, ...args });
    return res;
  };
  const notes = [];

  // ---- patient invoices: brought to their current total ------------------------------------------------
  const openedInvoices = new Set(db.prepare("select doc_id from gl_opening_document where kind = 'invoice'").all().map((r) => String(r.doc_id)));
  // The book is not re-read: invoices created or amended since the last watermark are the only candidates. A fresh
  // activation has no watermark and therefore examines the whole book once, which is what opening the ledger means.
  const wmInv = cursorOf(db, 'invoice');
  const [wmTs, wmId] = wmInv ? wmInv.split('|') : ['', '0'];
  const changedInvoices = db.prepare(`select * from invoice
      where (coalesce(updated_at, created_at) > ?) or (coalesce(updated_at, created_at) = ? and id > ?)
      order by coalesce(updated_at, created_at), id`).all(wmTs, wmTs, Number(wmId));
  let invWatermark = wmInv;
  for (const inv of changedInvoices) {
    if (spent()) { deferred = true; break; }
    invWatermark = `${coalesceTs(inv)}|${inv.id}`;
    // already carried in the opening journal: the operator's opening A/R owns it, and posting it again would double it
    if (openedInvoices.has(String(inv.id))) continue;
    const date = dateOf(inv.created_at);
    if (!after(state, date)) continue;
    const want = inv.status === 'void' ? 0 : Number(inv.total_cents);
    // A/R sits on the debit side, so what the ledger holds is debits − credits for this document.
    const postedAr = postedArMap(db, 'invoice', inv.id).get(String(inv.id)) ?? 0;
    const delta = want - postedAr;
    if (delta === 0) continue;
    const n = postedCount(db, 'invoice', inv.id) + 1;
    post({ entryDate: date, memo: `Invoice ${inv.number}${inv.status === 'void' ? ' voided' : ''}`,
      sourceKind: 'invoice', sourceId: inv.id, eventKey: `invoice:${inv.id}:${n}`,
      lines: delta > 0
        ? twoLegs(db, 'invoice.issue', delta, inv.number)
        : twoLegs(db, 'invoice.void', -delta, inv.number) });
  }

  if (invWatermark && invWatermark !== wmInv) setCursor(db, 'invoice', invWatermark);

  // ---- documents the opening already covers, amended since ---------------------------------------------
  // The opening states each document's balance; a later change is a movement from that figure. Measuring against
  // the baseline is what makes it possible to recognise the change once without reposting the document (which would
  // count history twice) and without ignoring it (which leaves the ledger disagreeing with the subledger).
  const baseline = (kind, id) => db.prepare('select amount_cents v from gl_opening_document where kind = ? and doc_id = ?')
    .get(kind, String(id))?.v;
  const sumBy = (sql) => new Map(db.prepare(sql).all().map((r) => [String(r.k), Number(r.v)]));
  const paidBy = sumBy('select invoice_id k, coalesce(sum(amount_cents),0) v from payment group by invoice_id');
  const refundedBy = sumBy("select invoice_id k, coalesce(sum(amount_cents),0) v from payment_adjustment where kind = 'refund' group by invoice_id");
  const creditedBy = sumBy('select invoice_id k, coalesce(sum(amount_cents),0) v from credit_note group by invoice_id');
  const openedBy = new Map(db.prepare('select doc_id k, amount_cents v from gl_opening_document where kind = ?')
    .all('invoice').map((r) => [String(r.k), Number(r.v)]));
  const covered = openedBy.size
    ? db.prepare(`select i.* from invoice i join gl_opening_document d on d.kind = 'invoice' and d.doc_id = i.id
                   where i.status <> 'void'`).all()
    : [];
  for (const inv of covered) {
    if (spent()) { deferred = true; break; }
    const base = openedBy.get(String(inv.id));
    if (base == null) continue;
    const now = Number(inv.total_cents);          // gross, to match the baseline; payments are posted on their own
    const delta = now - Number(base);
    if (delta === 0) continue;
    const n = postedCount(db, 'amendment', `invoice:${inv.id}`) + 1;
    post({ entryDate: today(), memo: `Amendment to ${inv.number} (opened at ${base}c)`,
      sourceKind: 'amendment', sourceId: `invoice:${inv.id}`, eventKey: `amendment:invoice:${inv.id}:${n}`,
      lines: delta > 0
        ? [{ account: '1100', debitCents: delta }, { account: mappingFor(db, 'invoice.issue').creditCode, creditCents: delta }]
        : [{ account: mappingFor(db, 'invoice.credit_note').debitCode, debitCents: -delta },
          { account: '1100', creditCents: -delta }] });
    db.prepare('update gl_opening_document set amount_cents = ? where kind = ? and doc_id = ?')
      .run(now, 'invoice', String(inv.id));
  }
  for (const si of pages(db, 'supplier_invoice', { where: "status not in ('cancelled')" })) {
    if (spent()) { deferred = true; break; }
    const base = baseline('supplier_invoice', si.id);
    if (base == null) continue;
    const paid = db.prepare('select coalesce(sum(amount_cents),0) v from supplier_payment_allocation where invoice_id = ?').get(si.id).v;
    const credited = db.prepare('select coalesce(sum(amount_cents),0) v from supplier_credit_allocation where invoice_id = ?').get(si.id).v;
    const now = Number(si.total_cents) - Number(paid) - Number(credited);
    const delta = now - Number(base);
    if (delta === 0) continue;
    const n = postedCount(db, 'amendment', `supplier_invoice:${si.id}`) + 1;
    post({ entryDate: today(), memo: `Amendment to supplier invoice ${si.number} (opened at ${base}c)`,
      sourceKind: 'amendment', sourceId: `supplier_invoice:${si.id}`,
      eventKey: `amendment:supplier_invoice:${si.id}:${n}`,
      lines: delta > 0
        ? [{ account: mappingFor(db, 'supplier_invoice.approve').debitCode, debitCents: delta },
          { account: '2000', creditCents: delta }]
        : [{ account: '2000', debitCents: -delta },
          { account: mappingFor(db, 'supplier_credit.issue').creditCode, creditCents: -delta }] });
    db.prepare('update gl_opening_document set amount_cents = ? where kind = ? and doc_id = ?')
      .run(now, 'supplier_invoice', String(si.id));
  }

  // ---- credit notes ------------------------------------------------------------------------------------
  let cnMax = Number(cursorOf(db, 'credit_note') ?? 0);
  for (const cn of db.prepare('select * from credit_note where id > ? order by id').all(cnMax)) {
    if (spent()) { deferred = true; break; }
    cnMax = cn.id;
    const date = dateOf(cn.created_at);
    if (!after(state, date)) continue;
    post({ entryDate: date, memo: `Credit note ${cn.number} on invoice ${cn.invoice_id}`,
      sourceKind: 'invoice_credit', sourceId: cn.id, eventKey: `credit_note:${cn.id}`,
      lines: twoLegs(db, 'invoice.credit_note', Number(cn.amount_cents), cn.reason ?? '') });
  }
  setCursor(db, 'credit_note', cnMax);

  // ---- payments and their refunds ----------------------------------------------------------------------
  let payMax = Number(cursorOf(db, 'payment') ?? 0);
  for (const p of db.prepare('select * from payment where id > ? order by id').all(payMax)) {
    if (spent()) { deferred = true; break; }
    payMax = p.id;
    const date = dateOf(p.received_at);
    if (!after(state, date)) continue;
    post({ entryDate: date, memo: `Payment ${p.id} (${p.method}) on invoice ${p.invoice_id}`,
      sourceKind: 'payment', sourceId: p.id, eventKey: `payment:${p.id}`,
      lines: twoLegs(db, 'payment.take', Number(p.amount_cents), p.method) });
  }
  setCursor(db, 'payment', payMax);
  for (const a of pages(db, 'payment_adjustment', { where: "kind = 'refund'" })) {
    if (spent()) { deferred = true; break; }
    const date = dateOf(a.at);
    if (!after(state, date)) continue;
    post({ entryDate: date, memo: `Patient refund on invoice ${a.invoice_id} (${a.reason ?? 'no reason given'})`,
      sourceKind: 'patient_refund', sourceId: a.id, eventKey: `payment_refund:${a.id}`,
      lines: twoLegs(db, 'payment.refund', Number(a.amount_cents), a.reason ?? '') });
  }

  // ---- bank movements, with the accounts they actually touch -------------------------------------------
  const bankOf = (accountId) => {
    const acc = db.prepare('select * from bank_account where id = ?').get(Number(accountId));
    if (!acc) return null;
    const mapped = db.prepare("select value from gl_setting where key = ?").get(`bank_account:${acc.id}`);
    if (mapped) return JSON.parse(mapped.value).code;
    // every bank account gets its own asset account the first time it moves, code derived from its id
    const code = String(100000 + Number(acc.id));
    if (!db.prepare('select 1 as x from gl_account where code = ?').get(code)) {
      db.prepare("insert into gl_account (code, name, type, normal_side) values (?,?,'asset','debit')")
        .run(code, `Bank — ${acc.name}`);
      db.prepare('insert or replace into gl_setting (key, value) values (?,?)')
        .run(`bank_account:${acc.id}`, JSON.stringify({ code, accountId: acc.id }));
    }
    return code;
  };
  // An account opened with a balance holds money the ledger has to know about, or every later reconciliation of
  // that account is short by the opening figure. It posts against opening equity, exactly like the opening journal.
  for (const acc of db.prepare('select * from bank_account where opening_balance_cents <> 0 order by id limit ?').all(limit)) {
    const date = dateOf(acc.created_at, state.cutoff);
    const cash = bankOf(acc.id);
    if (!cash) continue;
    post({ entryDate: date, memo: `Opening balance of ${acc.name}`,
      sourceKind: 'bank', sourceId: acc.id, eventKey: `bank_opening:${acc.id}`,
      lines: [{ account: cash, debitCents: Number(acc.opening_balance_cents) }, { account: '3900', creditCents: Number(acc.opening_balance_cents) }] });
  }

  for (const t of pages(db, 'bank_transaction')) {
    if (spent()) { deferred = true; break; }
    const date = dateOf(t.at);
    if (!after(state, date)) continue;
    // the document that caused this line posts the ledger; the line must not post it a second time
    if (t.source_kind === 'supplier_payment' || t.source_kind === 'supplier_credit_refund') continue;
    const cash = bankOf(t.account_id);
    if (!cash) continue;
    const amount = Number(t.amount_cents);
    let lines = null;
    let memo = t.reference || t.note || `bank ${t.kind}`;
    if (t.kind === 'deposit' && t.payment_id) {
      lines = [{ account: cash, debitCents: amount }, { account: mappingFor(db, 'bank.deposit.payment').creditCode, creditCents: amount }];
    } else if (t.kind === 'deposit') {
      const m = mappingFor(db, 'bank.deposit');
      lines = [{ account: cash, debitCents: amount }, { account: m.creditCode, creditCents: amount }];
    } else if (t.kind === 'withdrawal' || t.kind === 'fee') {
      const kind = t.kind === 'fee' ? 'bank.fee' : 'bank.withdrawal';
      const m = mappingFor(db, kind);
      lines = [{ account: m.debitCode, debitCents: amount }, { account: cash, creditCents: amount }];
    } else if (t.kind === 'transfer_out') {
      lines = [{ account: mappingFor(db, 'bank.transfer_out').debitCode, debitCents: amount }, { account: cash, creditCents: amount }];
    } else if (t.kind === 'transfer_in') {
      lines = [{ account: cash, debitCents: amount }, { account: mappingFor(db, 'bank.transfer_in').creditCode, creditCents: amount }];
    }
    if (!lines) continue;
    post({ entryDate: date, memo, sourceKind: 'bank', sourceId: t.id, eventKey: `bank_tx:${t.id}`, lines });
  }

  // ---- supplier invoices, payments and credits ---------------------------------------------------------
  for (const si of db.prepare("select * from supplier_invoice where status in ('approved','paid') order by id limit ?").all(limit)) {
    const date = dateOf(si.invoice_date);
    if (!after(state, date)) continue;
    post({ entryDate: date, memo: `Supplier invoice ${si.number}`,
      sourceKind: 'supplier_invoice', sourceId: si.id, eventKey: `supplier_invoice:${si.id}`,
      lines: twoLegs(db, 'supplier_invoice.approve', Number(si.total_cents), si.number) });
  }
  for (const sp of db.prepare('select * from supplier_payment order by id limit ?').all(limit)) {
    const date = dateOf(sp.paid_at);
    if (!after(state, date)) continue;
    const cash = bankOf(sp.account_id);
    if (!cash) continue;
    post({ entryDate: date, memo: `Supplier payment ${sp.id}${sp.reference ? ' — ' + sp.reference : ''}`,
      sourceKind: 'supplier_payment', sourceId: sp.id, eventKey: `supplier_payment:${sp.id}`,
      lines: [{ account: mappingFor(db, 'supplier_payment').debitCode, debitCents: Number(sp.amount_cents) },
        { account: cash, creditCents: Number(sp.amount_cents) }] });
  }
  for (const sc of db.prepare('select * from supplier_credit order by id limit ?').all(limit)) {
    const date = dateOf(sc.created_at);
    if (!after(state, date)) continue;
    // issuing a credit reduces the liability and nothing else: no cash, no revenue
    post({ entryDate: date, memo: `Supplier credit ${sc.number}${sc.reason ? ' — ' + sc.reason : ''}`,
      sourceKind: 'supplier_credit', sourceId: sc.id, eventKey: `supplier_credit:${sc.id}`,
      lines: twoLegs(db, 'supplier_credit.issue', Number(sc.amount_cents), sc.number) });
  }
  for (const rf of db.prepare('select * from supplier_credit_refund order by id limit ?').all(limit)) {
    const date = dateOf(rf.refunded_at);
    if (!after(state, date)) continue;
    const cash = bankOf(rf.account_id);
    if (!cash) continue;
    post({ entryDate: date, memo: `Supplier credit refund ${rf.id}`,
      sourceKind: 'supplier_refund', sourceId: rf.id, eventKey: `supplier_credit_refund:${rf.id}`,
      lines: [{ account: cash, debitCents: Number(rf.amount_cents) },
        { account: mappingFor(db, 'supplier_credit.refund').creditCode, creditCents: Number(rf.amount_cents) }] });
  }

  // ---- stock: receipt, dispense and return, at the cost the batch actually carries ---------------------
  const costOfBatch = (batchId) => {
    const b = db.prepare('select unit_cost_cents from stock_batch where id = ?').get(Number(batchId));
    return b?.unit_cost_cents == null ? null : Number(b.unit_cost_cents);
  };
  for (const m of db.prepare("select * from stock_movement where kind in ('receipt','dispense','return','adjustment','expiry') order by id limit ?").all(limit)) {
    const date = dateOf(m.at);
    if (!after(state, date)) continue;
    const cost = costOfBatch(m.batch_id);
    if (cost == null || cost <= 0) {
      notes.push({ movement: m.id, reason: 'batch has no cost; left uncosted rather than valued at zero' });
      continue;
    }
    const qty = Number(m.qty);
    const value = Math.abs(qty) * cost;
    if (!value) continue;
    // The sign of the movement says which way the goods went: a delivery adds stock, a dispense or a supplier
    // return takes it out, and a patient's restock puts it back. The account depends on that direction, not on
    // the word 'return' — a supplier return and a shelf restock share the kind but move opposite ways.
    let lines;
    if (m.kind === 'receipt') {
      lines = twoLegs(db, 'stock.receipt', value, m.drug_code);
    } else if (m.kind === 'dispense') {
      lines = twoLegs(db, 'stock.dispense', value, m.drug_code);
    } else if (m.kind === 'adjustment' || m.kind === 'expiry') {
      // a count correction or a write-off moves value at the lot's own cost, in the direction of the movement;
      // loose stock with no lot is valuation-neutral and stays out of the ledger for the same reason
      const m6200 = mappingFor(db, 'stock.adjustment');
      lines = qty < 0
        ? [{ account: m6200.debitCode, debitCents: value }, { account: '1200', creditCents: value }]
        : [{ account: '1200', debitCents: value }, { account: m6200.creditCode, creditCents: value }];
    } else if (qty < 0) {
      const m2 = mappingFor(db, 'supplier_credit.issue');          // out to the supplier: contra-purchase
      lines = [{ account: m2.creditCode, debitCents: value }, { account: '1200', creditCents: value }];
    } else {
      lines = twoLegs(db, 'stock.return', value, m.drug_code);
    }
    post({ entryDate: date, memo: `Stock ${m.kind} ${qty} ${m.drug_code}`,
      sourceKind: 'stock', sourceId: m.id, eventKey: `stock_movement:${m.id}`, lines });
  }

  return { started: true, posted, notes, cutoff: state.cutoff, more: deferred };
}

/** How many subledger documents are waiting to be recognised — what an operator sees before pressing sync. */
export function pendingCounts(db) {
  const state = ledgerState(db);
  const count = (sql, ...args) => db.prepare(sql).get(...args).c;
  const ge = state.started ? state.cutoff : '9999-12-31';
  return {
    started: state.started,
    cutoff: state.cutoff,
    invoice: count(`select count(*) c from invoice i where substr(coalesce(i.created_at,''),1,10) >= ?`, ge),
    payment: count("select count(*) c from payment p where substr(coalesce(p.received_at,''),1,10) >= ?", ge),
    bank: count("select count(*) c from bank_transaction t where substr(coalesce(t.at,''),1,10) >= ?", ge),
    supplierInvoice: count("select count(*) c from supplier_invoice s where s.status in ('approved','paid') and s.invoice_date >= ?", ge),
    supplierCredit: count("select count(*) c from supplier_credit s where substr(coalesce(s.created_at,''),1,10) >= ?", ge),
  };
}
