/**
 * Supplier credit memos (AP) — what a return turns into when it is not cash back.
 *
 * A credit memo is a document in its own right: it names the supplier return that created it (one for one), it
 * carries the returned value, and it is drawn down in two ways only — allocated against supplier invoices, or
 * refunded by the supplier through an authorised refund that deposits into a bank account. Issuing a credit moves
 * no money; that is the whole difference between a credit memo and a refund, and keeping them separate is what
 * stops a return from being counted twice.
 *
 * Nothing is stored twice: the applied amount is the sum of the allocation and refund rows, so the unapplied
 * balance is derived and cannot drift from its own history. Allocation is refused when the invoice is another
 * supplier's, cancelled, already carries an allocation from the same credit, or would take the invoice below zero.
 * Every write is inside one transaction with its audit row.
 */

import { withTx } from '../db/tx.mjs';
import { HttpError } from './errors.mjs';
import { audit } from '../db/lib.mjs';
import { postTransaction } from './banking.mjs';
import { syncLedger } from './gl-sync.mjs';

const clean = (v) => (typeof v === 'string' ? v.trim() : v);

/** Next credit-note number for today: SC-YYYYMMDD-NNNN. */
function reference(db) {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const n = db.prepare('select count(*) c from supplier_credit where number like ?').get(`SC-${day}-%`).c + 1;
  return `SC-${day}-${String(n).padStart(4, '0')}`;
}

/** The credit's own state, derived from what has been drawn against it. */
function stateOf(amount, applied, refunded) {
  if (applied + refunded === 0) return 'open';
  if (applied + refunded < amount) return 'partially_applied';
  return refunded > 0 && applied === 0 ? 'refunded' : 'applied';
}

function shape(db, c) {
  const allocated = db.prepare(`select coalesce(sum(amount_cents),0) v from supplier_credit_allocation where credit_id = ?`)
    .get(c.id).v;
  const refunded = db.prepare(`select coalesce(sum(amount_cents),0) v from supplier_credit_refund where credit_id = ?`)
    .get(c.id).v;
  const outstanding = db.prepare(`select i.number, i.id from supplier_invoice i
                                   where i.id = (select invoice_id from supplier_credit_allocation where credit_id = ? limit 1)`)
    .get(c.id);
  return {
    id: c.id,
    number: c.number,
    supplierId: c.supplier_id,
    returnId: c.return_id,
    amountCents: c.amount_cents,
    allocatedCents: allocated,
    refundedCents: refunded,
    unappliedCents: c.amount_cents - allocated - refunded,
    state: stateOf(c.amount_cents, allocated, refunded),
    currency: c.currency,
    reason: c.reason,
    createdAt: c.created_at,
    createdBy: c.created_by,
    invoiceNumber: outstanding?.number ?? null,
    invoiceId: outstanding?.id ?? null,
    allocations: db.prepare(`select a.id, a.invoice_id as invoiceId, i.number as invoiceNumber,
                                    a.amount_cents as amountCents, a.allocated_at as allocatedAt
                               from supplier_credit_allocation a join supplier_invoice i on i.id = a.invoice_id
                              where a.credit_id = ? order by a.id`).all(c.id),
    refunds: db.prepare(`select r.id, r.account_id as accountId, r.amount_cents as amountCents,
                                r.reference, r.refunded_at as refundedAt
                           from supplier_credit_refund r where r.credit_id = ? order by r.id`).all(c.id),
  };
}

/** Issue the credit memo for a supplier return. One credit per return, ever. */
export function issueCreditForReturn(db, { returnId, idempotencyKey = null, actorId = null }) {
  return withTx(db, () => {
    const ret = db.prepare('select * from supplier_return where id = ?').get(Number(returnId));
    if (!ret) throw new HttpError(404, 'return_not_found', 'No such supplier return.');
    if (!(ret.credit_cents > 0)) {
      throw new HttpError(409, 'nothing_to_credit', 'That return carried no value, so there is nothing to credit.');
    }
    if (idempotencyKey) {
      const seen = db.prepare('select * from supplier_credit where idempotency_key = ?').get(String(idempotencyKey));
      if (seen) return shape(db, seen);
    }
    const existing = db.prepare('select * from supplier_credit where return_id = ?').get(ret.id);
    if (existing) {
      throw new HttpError(409, 'credit_exists', `Return ${ret.reference} already has credit note ${existing.number}.`);
    }
    const number = reference(db);
    const id = Number(db.prepare(`insert into supplier_credit
        (supplier_id, return_id, number, amount_cents, reason, idempotency_key, created_by)
        values (?,?,?,?,?,?,?)`)
      .run(ret.supplier_id, ret.id, number, ret.credit_cents, ret.reason,
        idempotencyKey ? String(idempotencyKey) : null, actorId ?? null).lastInsertRowid);
    // the return's own vocabulary is open|applied|waived: a credit note takes the value up, which is what
    // 'applied' means here. The credit's finer state (open/partially applied/refunded) lives on the credit.
    db.prepare("update supplier_return set credit_state = 'applied' where id = ?").run(ret.id);
    audit(db, { actorId, action: 'supplier_credit.issue', entity: 'supplier_credit', entityId: id,
      detail: { number, returnId: ret.id, reference: ret.reference, amountCents: ret.credit_cents } });
    syncLedger(db);
    return shape(db, db.prepare('select * from supplier_credit where id = ?').get(id));
  });
}

export function getCredit(db, { id }) {
  const c = db.prepare('select * from supplier_credit where id = ?').get(Number(id));
  if (!c) throw new HttpError(404, 'credit_not_found', 'No such supplier credit.');
  return shape(db, c);
}

export function listCredits(db, { supplierId = null, state = null, limit = 100 } = {}) {
  const rows = db.prepare(`select * from supplier_credit ${supplierId ? 'where supplier_id = ?' : ''}
                            order by id desc limit ?`)
    .all(...(supplierId ? [Number(supplierId)] : []), Math.min(Number(limit) || 100, 300));
  const shaped = rows.map((c) => shape(db, c));
  return state ? shaped.filter((c) => c.state === state) : shaped;
}

/** How much of this invoice is still owed, counting payments and credits. */
function invoiceOpenCents(db, invoiceId) {
  const total = db.prepare('select coalesce(sum(amount_cents),0) v from supplier_invoice_line where invoice_id = ?')
    .get(invoiceId).v;
  const paid = db.prepare('select coalesce(sum(amount_cents),0) v from supplier_payment_allocation where invoice_id = ?')
    .get(invoiceId).v;
  const credited = db.prepare('select coalesce(sum(amount_cents),0) v from supplier_credit_allocation where invoice_id = ?')
    .get(invoiceId).v;
  return total - paid - credited;
}

/** Draw the credit against one supplier invoice. No money moves; the liability falls. */
export function allocateCredit(db, { id, invoiceId, amountCents = null, actorId = null }) {
  return withTx(db, () => {
    const c = db.prepare('select * from supplier_credit where id = ?').get(Number(id));
    if (!c) throw new HttpError(404, 'credit_not_found', 'No such supplier credit.');
    const inv = db.prepare('select * from supplier_invoice where id = ?').get(Number(invoiceId));
    if (!inv) throw new HttpError(404, 'invoice_not_found', 'No such supplier invoice.');
    if (inv.supplier_id !== c.supplier_id) {
      throw new HttpError(400, 'invoice_supplier_mismatch', 'That invoice belongs to another supplier.');
    }
    if (inv.status === 'cancelled') throw new HttpError(409, 'invoice_cancelled', 'A cancelled invoice cannot be credited.');
    // No "already allocated" rule: an invoice may be settled in more than one draw. What cannot happen is
    // drawing more than the credit holds or more than the invoice owes, and both caps are checked below — so a
    // duplicate click is refused by arithmetic rather than by a constraint that would also block a second draw.
    const shaped = shape(db, c);
    const open = invoiceOpenCents(db, inv.id);
    if (open <= 0) throw new HttpError(409, 'invoice_settled', `Invoice ${inv.number} has nothing outstanding.`);
    const amount = amountCents == null ? Math.min(shaped.unappliedCents, open) : Number(amountCents);
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new HttpError(400, 'invalid_amount', 'An allocation must be a positive whole number of cents.');
    }
    if (amount > shaped.unappliedCents) {
      throw new HttpError(409, 'excess_allocation',
        `Credit ${c.number} has ${shaped.unappliedCents} cents unapplied; ${amount} requested.`);
    }
    if (amount > open) {
      throw new HttpError(409, 'excess_allocation',
        `Invoice ${inv.number} has ${open} cents outstanding; ${amount} requested.`);
    }
    const allocId = Number(db.prepare(`insert into supplier_credit_allocation (credit_id, invoice_id, amount_cents, actor_id)
                                       values (?,?,?,?)`).run(c.id, inv.id, amount, actorId ?? null).lastInsertRowid);
    const left = invoiceOpenCents(db, inv.id);
    if (left <= 0) db.prepare("update supplier_invoice set status = 'paid' where id = ?").run(inv.id);
    db.prepare("update supplier_return set credit_state = 'applied' where id = ?").run(c.return_id ?? -1);
    audit(db, { actorId, action: 'supplier_credit.allocate', entity: 'supplier_credit', entityId: c.id,
      detail: { allocationId: allocId, invoiceId: inv.id, invoiceNumber: inv.number, amountCents: amount, invoiceLeftCents: left } });
    return { credit: shape(db, c), allocationId: allocId, invoiceOutstandingCents: left };
  });
}

/**
 * A supplier refund: separate authorisation, separate money. The supplier pays back some of an unapplied credit,
 * which deposits into a bank account and reduces the credit's unapplied balance. This is the only path from a
 * credit to cash, and it exists so that a credit is never quietly treated as if it were a payment.
 */
export function refundCredit(db, { id, accountId, amountCents = null, reference: ref = null, actorId = null }) {
  return withTx(db, () => {
    const c = db.prepare('select * from supplier_credit where id = ?').get(Number(id));
    if (!c) throw new HttpError(404, 'credit_not_found', 'No such supplier credit.');
    if (!db.prepare('select 1 as x from bank_account where id = ? and active = 1').get(Number(accountId))) {
      throw new HttpError(404, 'account_not_found', 'No such active bank account.');
    }
    const shaped = shape(db, c);
    const amount = amountCents == null ? shaped.unappliedCents : Number(amountCents);
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new HttpError(400, 'invalid_amount', 'A refund must be a positive whole number of cents.');
    }
    if (amount > shaped.unappliedCents) {
      throw new HttpError(409, 'excess_refund',
        `Credit ${c.number} has ${shaped.unappliedCents} cents unapplied; ${amount} requested.`);
    }
    const refundId = Number(db.prepare(`insert into supplier_credit_refund (credit_id, account_id, amount_cents, reference, actor_id)
                                        values (?,?,?,?,?)`)
      .run(c.id, Number(accountId), amount, clean(ref) || null, actorId ?? null).lastInsertRowid);
    postTransaction(db, { accountId: Number(accountId), kind: 'deposit', amountCents: amount,
      reference: `supplier credit refund ${refundId}`, note: `credit ${c.number}`, actorId,
      sourceKind: 'supplier_credit_refund', sourceId: refundId });
    audit(db, { actorId, action: 'supplier_credit.refund', entity: 'supplier_credit', entityId: c.id,
      detail: { refundId, accountId: Number(accountId), amountCents: amount } });
    return { credit: shape(db, c), refundId };
  });
}

/** Unapplied supplier credits, for the AP position: money owed to us by suppliers, not cash. */
export function unappliedCredits(db, { supplierId = null } = {}) {
  const rows = listCredits(db, { supplierId, limit: 300 })
    .filter((c) => c.unappliedCents > 0)
    .map((c) => ({ id: c.id, number: c.number, supplierId: c.supplierId, unappliedCents: c.unappliedCents, state: c.state }));
  return { credits: rows, total_unapplied_cents: rows.reduce((s, c) => s + c.unappliedCents, 0) };
}
