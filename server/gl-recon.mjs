/**
 * Subledger ↔ general ledger reconciliation.
 *
 * The ledger is only trustworthy if it agrees, to the cent, with the documents it claims to summarise. Each check
 * answers one question with two independent numbers: what the general ledger says, and what the subledger's own
 * rows add up to. A difference is reported, never smoothed over — the point of the screen is to make a missing
 * posting visible, not to make the report look tidy.
 */

import { trialBalance } from './gl.mjs';
import { invoiceTotals } from './payables.mjs';

const balanceOf = (db, code) => {
  const row = db.prepare(`select coalesce(sum(case when a.normal_side = 'debit' then l.debit_cents - l.credit_cents
                                                     else l.credit_cents - l.debit_cents end),0) v
                            from gl_journal_line l join gl_account a on a.code = l.account_code
                           where l.account_code = ?`).get(String(code));
  return Number(row?.v ?? 0);
};

export function reconcile(db) {
  const items = [];
  const add = (name, gl, sub, note = null) => items.push({ name, glCents: gl, subledgerCents: sub, differenceCents: gl - sub, note });

  // ---- accounts receivable: what invoices still owe, after payments, refunds and credit notes ----------
  const arGl = balanceOf(db, '1100');
  const invs = db.prepare("select * from invoice where status <> 'void'").all();
  let arSub = 0;
  for (const i of invs) {
    const paid = db.prepare('select coalesce(sum(amount_cents),0) v from payment where invoice_id = ?').get(i.id).v;
    const refunded = db.prepare("select coalesce(sum(amount_cents),0) v from payment_adjustment where invoice_id = ? and kind = 'refund'").get(i.id).v;
    const credited = db.prepare('select coalesce(sum(amount_cents),0) v from credit_note where invoice_id = ?').get(i.id).v;
    arSub += Number(i.total_cents) - Number(paid) + Number(refunded) - Number(credited);
  }
  add('Accounts receivable', arGl, arSub, 'invoice balances less payments, refunds and credit notes');

  // ---- accounts payable: what approved invoices still owe ---------------------------------------------
  const apGl = balanceOf(db, '2000');
  let apSub = 0;
  for (const si of db.prepare("select id from supplier_invoice where status not in ('cancelled')").all()) {
    const { outstanding } = invoiceTotals(db, si.id);
    apSub += Number(outstanding);
  }
  // a supplier credit that has not been allocated is still a reduction of the liability
  const unallocated = db.prepare(`select coalesce(sum(c.amount_cents),0) v from supplier_credit c
                                   where c.amount_cents > (select coalesce(sum(amount_cents),0) from supplier_credit_allocation a where a.credit_id = c.id)
                                                   + (select coalesce(sum(amount_cents),0) from supplier_credit_refund r where r.credit_id = c.id)`)
    .get().v;
  // an unapplied credit is a supplier position in its own right: it reduces the liability even when there is no
  // invoice left to allocate it against, which is why it is subtracted here rather than only mentioned
  apSub -= Number(unallocated);
  add('Accounts payable', apGl, apSub,
    `supplier invoice outstanding less ${unallocated}c of unapplied credits`);

  // ---- banking: every account's derived balance against its own ledger account ------------------------
  const bankRows = db.prepare('select * from bank_account').all();
  for (const acc of bankRows) {
    const setting = db.prepare('select value from gl_setting where key = ?').get(`bank_account:${acc.id}`);
    const code = setting ? JSON.parse(setting.value).code : null;
    if (!code) continue;
    const moved = db.prepare(`select coalesce(sum(amount_cents * case kind
                                  when 'deposit' then 1 when 'transfer_in' then 1
                                  when 'withdrawal' then -1 when 'fee' then -1 when 'transfer_out' then -1 else 0 end),0) v
                                from bank_transaction where account_id = ?`).get(acc.id).v;
    const derived = Number(acc.opening_balance_cents) + Number(moved);
    add(`Bank — ${acc.name} (${code})`, balanceOf(db, code), derived, 'opening balance plus signed entries');
  }
  // money taken but not yet banked sits in undeposited funds
  const undepositedGl = balanceOf(db, '1010');
  const undepositedSub = db.prepare(`select coalesce(sum(p.amount_cents),0) v from payment p
                                      where not exists (select 1 from bank_transaction t where t.payment_id = p.id)`).get().v;
  add('Undeposited funds', undepositedGl, undepositedSub, 'patient payments with no bank line yet');

  // ---- inventory: ledger value against lot valuation at cost ------------------------------------------
  const invGl = balanceOf(db, '1200');
  const lots = db.prepare(`select coalesce(sum(qty * unit_cost_cents),0) v, count(*) n
                             from stock_batch where qty > 0 and unit_cost_cents is not null`).get();
  const uncosted = db.prepare('select count(*) c from stock_batch where qty > 0 and unit_cost_cents is null').get().c;
  add('Inventory', invGl, Number(lots.v), `${lots.n} costed lots; ${uncosted} uncosted lot(s) excluded by design`);

  const trial = trialBalance(db);
  const changes = preCutoffChanges(db);
  return {
    alerts: changes.documents,
    ok: items.every((i) => i.differenceCents === 0) && trial.balanced,
    trialBalanced: trial.balanced,
    journalCount: trial.journals,
    items,
    totals: trial.totals,
  };
}

/**
 * Opening balances proposed from the subledger as it stands.
 *
 * Starting a ledger on a hospital that already has money, debts and stock means the opening has to *state* those
 * positions, or the first reconciliation is short by exactly the history nobody entered. This derives them from
 * the same rows the reconciliation uses, so the opening and the check cannot disagree on day one.
 */
export function openingProposal(db) {
  const lines = [];
  const ar = db.prepare("select * from invoice where status <> 'void'").all();
  let arTotal = 0;
  for (const i of ar) {
    const paid = db.prepare('select coalesce(sum(amount_cents),0) v from payment where invoice_id = ?').get(i.id).v;
    const refunded = db.prepare("select coalesce(sum(amount_cents),0) v from payment_adjustment where invoice_id = ? and kind = 'refund'").get(i.id).v;
    const credited = db.prepare('select coalesce(sum(amount_cents),0) v from credit_note where invoice_id = ?').get(i.id).v;
    arTotal += Number(i.total_cents) - Number(paid) + Number(refunded) - Number(credited);
  }
  if (arTotal) lines.push({ account: '1100', amountCents: arTotal, what: 'open invoice balances' });

  let apTotal = 0;
  for (const si of db.prepare("select id from supplier_invoice where status not in ('cancelled')").all()) {
    apTotal += Number(invoiceTotals(db, si.id).outstanding);
  }
  if (apTotal) lines.push({ account: '2000', amountCents: apTotal, side: 'credit', what: 'supplier invoice outstanding' });

  const lots = db.prepare(`select coalesce(sum(qty * unit_cost_cents),0) v from stock_batch
                            where qty > 0 and unit_cost_cents is not null`).get().v;
  if (lots) lines.push({ account: '1200', amountCents: Number(lots), what: 'costed stock on hand' });

  const undeposited = db.prepare(`select coalesce(sum(p.amount_cents),0) v from payment p
                                   where not exists (select 1 from bank_transaction t where t.payment_id = p.id)`).get().v;
  if (undeposited) lines.push({ account: '1010', amountCents: Number(undeposited), what: 'payments not yet banked' });

  for (const acc of db.prepare('select * from bank_account order by id').all()) {
    const setting = db.prepare('select value from gl_setting where key = ?').get(`bank_account:${acc.id}`);
    const code = setting ? JSON.parse(setting.value).code : null;
    if (!code) continue;
    const moved = db.prepare(`select coalesce(sum(amount_cents * case kind
                                  when 'deposit' then 1 when 'transfer_in' then 1
                                  when 'withdrawal' then -1 when 'fee' then -1 when 'transfer_out' then -1 else 0 end),0) v
                                from bank_transaction where account_id = ?`).get(acc.id).v;
    const derived = Number(acc.opening_balance_cents) + Number(moved);
    if (derived) lines.push({ account: code, amountCents: derived, what: `balance of ${acc.name}` });
  }
  return { lines, text: lines.map((l) => `${l.account}, ${l.amountCents}`).join('\n') };
}

/**
 * Documents that belong to the history the opening balance already covers, but which were changed **after** the
 * ledger opened.
 *
 * The ledger must not post these: their balances are inside the opening, so posting the document would recognise
 * the same money twice. It must not ignore them either — a change nobody sees is a silent disagreement with the
 * subledger. So they are listed, with what changed, for an explicit adjusting journal.
 */
export function preCutoffChanges(db) {
  const state = db.prepare('select * from gl_ledger where id = 1').get();
  if (!state) return { started: false, documents: [] };
  const since = String(state.started_at).slice(0, 10);
  const out = [];
  const push = (kind, id, reference, changedOn, what) => out.push({ kind, id, reference, changedOn, what });

  const baseline = (kind, id) => db.prepare('select amount_cents v from gl_opening_document where kind = ? and doc_id = ?')
    .get(kind, String(id))?.v;
  for (const i of db.prepare(`select * from invoice
                                where substr(coalesce(created_at,''),1,10) < ?
                                  and substr(coalesce(updated_at, created_at),1,10) >= ?
                                order by id`).all(state.cutoff, since)) {
    const base = baseline('invoice', i.id);
    if (base == null) continue;
    const paid = db.prepare('select coalesce(sum(amount_cents),0) v from payment where invoice_id = ?').get(i.id).v;
    const refunded = db.prepare("select coalesce(sum(amount_cents),0) v from payment_adjustment where invoice_id = ? and kind = 'refund'").get(i.id).v;
    const credited = db.prepare('select coalesce(sum(amount_cents),0) v from credit_note where invoice_id = ?').get(i.id).v;
    const now = Number(i.total_cents) - Number(paid) + Number(refunded) - Number(credited);
    if (now === Number(base)) continue;                          // already recognised as an amendment
    push('invoice', i.id, i.number, i.updated_at, `opened at ${base}c, now ${now}c`);
  }
  for (const si of db.prepare(`select * from supplier_invoice where invoice_date < ? order by id`).all(state.cutoff)) {
    const { outstanding } = invoiceTotals(db, si.id);
    push('supplier_invoice', si.id, si.number, si.invoice_date, `outstanding ${outstanding}c, status ${si.status}`);
  }
  return { started: true, cutoff: state.cutoff, since, documents: out };
}
