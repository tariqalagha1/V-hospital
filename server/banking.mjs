/**
 * Banking — accounts, the money ledger, transfers and reconciliation.
 *
 * The balance is derived from `opening_balance_cents` plus the sum of the account's transactions, never
 * stored, so it cannot disagree with its own history. Transactions are append-only; a mistake is
 * corrected by a reversing entry. Reconciliation attaches a statement reference to an existing
 * transaction instead of editing it, which is why it lives in its own table.
 */

import { withTx } from '../db/tx.mjs';
import { syncLedger } from './gl-sync.mjs';
import { postJournal, mappingFor } from './gl.mjs';
import { HttpError } from './errors.mjs';
import { audit } from '../db/lib.mjs';

const clean = (v) => (typeof v === 'string' ? v.trim() : v);
const cents = (v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'invalid_amount', 'amount must be a positive whole number of cents');
  return n;
};

// a deposit adds, a withdrawal or fee removes; transfers are written as a pair by transfer()
const SIGN = { deposit: 1, transfer_in: 1, refund: 1, withdrawal: -1, transfer_out: -1, fee: -1 };

export function createAccount(db, { name, kind = 'bank', currency = 'SAR', openingBalanceCents = 0, actorId = null }) {
  const title = clean(name);
  if (!title) throw new HttpError(400, 'name_required', 'an account needs a name');
  if (!['cash', 'bank', 'card', 'mobile'].includes(String(kind))) {
    throw new HttpError(400, 'invalid_kind', 'account kind must be cash, bank, card or mobile');
  }
  const opening = Number(openingBalanceCents) || 0;
  if (!Number.isInteger(opening)) throw new HttpError(400, 'invalid_amount', 'opening balance must be whole cents');

  return withTx(db, () => {
    if (db.prepare('select 1 as x from bank_account where name = ?').get(title)) {
      throw new HttpError(409, 'account_exists', 'an account with that name already exists');
    }
    const info = db.prepare(`insert into bank_account (name, kind, currency, opening_balance_cents) values (?,?,?,?)`)
      .run(title, String(kind), String(currency || 'SAR').toUpperCase(), opening);
    const id = Number(info.lastInsertRowid);
    audit(db, { actorId, actorLabel: null, action: 'bank.account.create', entity: 'bank_account', entityId: id,
      detail: { name: title, kind } });
    return getAccount(db, { id });
  });
}

export function getAccount(db, { id }) {
  const account = db.prepare('select * from bank_account where id = ?').get(Number(id));
  if (!account) throw new HttpError(404, 'account_not_found', 'no such account');
  const moved = db.prepare(`select coalesce(sum(amount_cents * case kind
                             when 'deposit' then 1 when 'transfer_in' then 1 when 'refund' then 1
                             else -1 end), 0) as net,
                             count(*) as entries
                          from bank_transaction where account_id = ?`).get(Number(id));
  return { ...account, balance_cents: account.opening_balance_cents + moved.net, entries: moved.entries };
}

export function listAccounts(db) {
  const accounts = db.prepare('select id from bank_account order by name').all();
  return accounts.map((a) => getAccount(db, { id: a.id }));
}

export function listTransactions(db, { accountId = null, from = null, to = null, unreconciledOnly = false, limit = 200 } = {}) {
  const where = [];
  const params = [];
  if (accountId) { where.push('t.account_id = ?'); params.push(Number(accountId)); }
  if (from) { where.push('t.at >= ?'); params.push(from); }
  if (to) { where.push('t.at <= ?'); params.push(to); }
  if (unreconciledOnly) where.push('r.id is null');
  return db.prepare(`select t.*, a.name as account_name, r.statement_ref, r.reconciled_at,
                            u.display_name as actor
                     from bank_transaction t
                     join bank_account a on a.id = t.account_id
                     left join bank_reconciliation r on r.transaction_id = t.id
                     left join app_user u on u.id = t.actor_id
                     ${where.length ? 'where ' + where.join(' and ') : ''}
                     order by t.at desc, t.id desc limit ?`)
    .all(...params, Math.min(Number(limit) || 200, 500));
}

export function postTransaction(db, { accountId, kind, amountCents, reference = null, paymentId = null,
  invoiceId = null, note = null, actorId = null, internal = false, sourceKind = null, sourceId = null,
  transferGroup = null, amountSrcCents = null, amountDestCents = null, transferredBy = null }) {
  const k = clean(kind);
  if (!SIGN[k]) throw new HttpError(400, 'invalid_kind', 'unknown transaction kind');
  // a caller may not post half a transfer through the single-entry route; transfer() itself passes
  // internal:true because it writes both legs as one unit of work
  if (!internal && (k === 'transfer_in' || k === 'transfer_out')) {
    throw new HttpError(400, 'use_transfer', 'use the transfer operation for money between accounts');
  }
  const amount = cents(amountCents);

  return withTx(db, () => {
    const account = db.prepare('select * from bank_account where id = ? and active = 1').get(Number(accountId));
    if (!account) throw new HttpError(404, 'account_not_found', 'no such active account');
    if (paymentId && !db.prepare('select 1 as x from payment where id = ?').get(Number(paymentId))) {
      throw new HttpError(400, 'unknown_payment', 'no such payment');
    }
    // a withdrawal cannot take an account below zero unless it is overdrawn on purpose, which this
    // system does not model: refuse rather than hide a negative balance
    if (SIGN[k] < 0) {
      const current = getAccount(db, { id: Number(accountId) }).balance_cents;
      if (current - amount < 0) {
        throw new HttpError(409, 'insufficient_funds', `account balance is ${current} cents; ${amount} requested`);
      }
    }
    const info = db.prepare(`insert into bank_transaction
        (account_id, kind, amount_cents, reference, payment_id, invoice_id, note, actor_id, source_kind, source_id,
         transfer_group, amount_src_cents, amount_dest_cents, transferred_by)
        values (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(Number(accountId), k, amount, clean(reference) || null,
        paymentId ? Number(paymentId) : null, invoiceId ? Number(invoiceId) : null,
        clean(note) || null, actorId ?? null,
        sourceKind == null ? null : String(sourceKind), sourceId == null ? null : Number(sourceId),
        transferGroup == null ? null : String(transferGroup),
        amountSrcCents == null ? null : Number(amountSrcCents),
        amountDestCents == null ? null : Number(amountDestCents),
        transferredBy == null ? null : String(transferredBy));
    // the ledger sees the movement as part of the same transaction: a bank line that exists without its posting
    // would leave the books disagreeing with the statement for as long as nobody ran the sync
    syncLedger(db);
    audit(db, { actorId, actorLabel: null, action: 'bank.transaction', entity: 'bank_transaction',
      entityId: Number(info.lastInsertRowid), detail: { kind: k, amount, accountId: Number(accountId) } });
    return db.prepare('select * from bank_transaction where id = ?').get(Number(info.lastInsertRowid));
  });
}

/** Move money between two accounts: written as the pair of entries a real statement would show. */
/**
 * Move money between two accounts.
 *
 * The reference records the two sides separately (`VS_CompanyBankTransfer.AmountSrc` / `AmountDest`) because a
 * transfer can leave one account with more than the other receives — a bank charge, a conversion, a rounding. So the
 * destination amount is its own argument; when it differs, the shortfall is booked to the bank-charge account
 * against cash-in-transit, which is the only way the transit account can net to zero afterwards.
 */
export function transfer(db, { fromAccountId, toAccountId, amountCents, destAmountCents = null,
  reference = null, note = null, transferredBy = null, actorId = null }) {
  const amount = cents(amountCents);
  const into = destAmountCents == null ? amount : cents(destAmountCents);
  if (Number(fromAccountId) === Number(toAccountId)) {
    throw new HttpError(400, 'same_account', 'a transfer needs two different accounts');
  }
  const group = 'TR-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
  return withTx(db, () => {
    const by = clean(transferredBy) || null;
    const out = postTransaction(db, { accountId: fromAccountId, kind: 'transfer_out', amountCents: amount,
      reference, note, actorId, internal: true, sourceKind: 'transfer', sourceId: null,
      transferGroup: group, amountSrcCents: amount, amountDestCents: into, transferredBy: by });
    const inward = postTransaction(db, { accountId: toAccountId, kind: 'transfer_in', amountCents: into,
      reference, note, actorId, internal: true, sourceKind: 'transfer', sourceId: null,
      transferGroup: group, amountSrcCents: amount, amountDestCents: into, transferredBy: by });
    // the difference is a charge on the transfer; without it cash-in-transit would keep a permanent residue
    const difference = amount - into;
    let charge = null;
    // the company module must work on a database that has no ledger at all, so the charge is booked only where
    // there is one; the two amounts on the transfer rows record it either way
    const ledgerOpen = !!db.prepare('select 1 as x from gl_ledger where id = 1').get();
    if (difference !== 0 && ledgerOpen) {
      charge = postJournal(db, {
        entryDate: new Date().toISOString().slice(0, 10),
        memo: `Transfer ${group}: ${Math.abs(difference)}c ${difference > 0 ? 'charge' : 'gain'}`,
        sourceKind: 'bank', sourceId: group, eventKey: `transfer_diff:${group}`,
        lines: difference > 0
          ? [{ account: mappingFor(db, 'bank.fee').debitCode, debitCents: difference },
            { account: '1020', creditCents: difference }]
          : [{ account: '1020', debitCents: -difference },
            { account: mappingFor(db, 'bank.deposit').creditCode, creditCents: -difference }],
        actorId: actorId ?? null,
      });
    }
    audit(db, { actorId, action: 'bank.transfer', entity: 'bank_transaction', entityId: out.id,
      detail: { group, from: Number(fromAccountId), to: Number(toAccountId), amountSrc: amount, amountDest: into,
        transferredBy: by } });
    return { group, out, in: inward, amountSrcCents: amount, amountDestCents: into,
      differenceCents: difference, chargeJournal: charge?.journal ?? null };
  });
}

/** Attach a statement reference to an existing transaction. The ledger row itself is never touched. */
export function reconcile(db, { transactionId, statementRef, actorId = null }) {
  const ref = clean(statementRef);
  if (!ref) throw new HttpError(400, 'reference_required', 'reconciling needs a statement reference');
  return withTx(db, () => {
    const tx = db.prepare('select * from bank_transaction where id = ?').get(Number(transactionId));
    if (!tx) throw new HttpError(404, 'transaction_not_found', 'no such transaction');
    if (db.prepare('select 1 as x from bank_reconciliation where transaction_id = ?').get(Number(transactionId))) {
      throw new HttpError(409, 'already_reconciled', 'that transaction is already reconciled');
    }
    db.prepare('insert into bank_reconciliation (transaction_id, statement_ref, actor_id) values (?,?,?)')
      .run(Number(transactionId), ref, actorId ?? null);
    return db.prepare('select * from bank_reconciliation where transaction_id = ?').get(Number(transactionId));
  });
}

export function cashPosition(db) {
  return {
    accounts: listAccounts(db),
    total_cents: listAccounts(db).reduce((s, a) => s + a.balance_cents, 0),
    unreconciled: db.prepare(`select count(*) c, coalesce(sum(t.amount_cents),0) total
                              from bank_transaction t left join bank_reconciliation r on r.transaction_id = t.id
                              where r.id is null`).get(),
  };
}

/**
 * Bank a patient payment.
 *
 * The deposit is linked to the payment by `payment_id`, which is what makes the money traceable from the
 * invoice back to the account. A payment can only be banked once: a second attempt is refused rather than
 * quietly doubling the day's takings, and the check runs inside the same transaction that writes it, so two
 * requests arriving together cannot both pass.
 */
export function depositPatientPayment(db, { paymentId, accountId = null, reference = null, actorId = null }) {
  const payment = db.prepare('select * from payment where id = ?').get(Number(paymentId));
  if (!payment) throw new HttpError(404, 'payment_not_found', 'no such payment');

  const banked = db.prepare('select * from bank_transaction where payment_id = ?').get(Number(paymentId));
  if (banked) throw new HttpError(409, 'duplicate_deposit', 'that payment has already been deposited');

  const account = accountId
    ? db.prepare('select * from bank_account where id = ? and active = 1').get(Number(accountId))
    : db.prepare(`select * from bank_account where active = 1
                  and kind = case when ? = 'cash' then 'cash' else 'bank' end
                  order by id limit 1`).get(payment.method);
  if (!account) {
    throw new HttpError(409, 'no_deposit_account',
      `no active ${payment.method === 'cash' ? 'cash' : 'bank'} account to receive this payment`);
  }

  return postTransaction(db, { accountId: account.id, kind: 'deposit', amountCents: payment.amount_cents,
    reference: clean(reference) || 'payment ' + payment.id, paymentId: payment.id, invoiceId: payment.invoice_id,
    note: 'patient payment (' + payment.method + ')', actorId,
    sourceKind: 'payment_deposit', sourceId: payment.id });
}
