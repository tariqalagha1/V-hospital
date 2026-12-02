/**
 * Financial lifecycle: reversals, refunds, credit notes, shifts, tariffs, insurance, reports.
 *
 * Invariants that always hold, and are re-derived rather than trusted:
 *   net paid      = sum(payments) − sum(payment_adjustment)
 *   outstanding   = total − credited − net paid
 * Every correction is a new row in an append-only table; nothing is edited or deleted.
 */

import { audit, now } from '../db/lib.mjs';
import { HttpError } from './errors.mjs';
import { withTx } from '../db/tx.mjs';
import { hit } from './failpoint.mjs';

const label = (db, id) => (id == null ? 'system'
  : db.prepare('select display_name from app_user where id = ?').get(id)?.display_name ?? 'system');

const MONEY = (c) => (c / 100).toFixed(2);
const DAY = () => now().slice(0, 10).replaceAll('-', '');

/* ------------------------------------------------------------------ arithmetic */

export function netPaid(db, invoiceId) {
  const paid = db.prepare('select coalesce(sum(amount_cents), 0) as n from payment where invoice_id = ?').get(invoiceId).n;
  const adjusted = db.prepare('select coalesce(sum(amount_cents), 0) as n from payment_adjustment where invoice_id = ?').get(invoiceId).n;
  return paid - adjusted;
}

export function invoiceBalance(db, invoiceId) {
  const inv = db.prepare('select total_cents, credited_cents from invoice where id = ?').get(invoiceId);
  if (!inv) throw new HttpError(404, 'invoice_not_found', 'No such invoice.');
  const net = netPaid(db, invoiceId);
  return { totalCents: inv.total_cents, creditedCents: inv.credited_cents, netPaidCents: net, balanceCents: inv.total_cents - inv.credited_cents - net };
}

/** Re-derive the invoice's money columns from its rows. Called inside a transaction. */
export function syncInvoice(db, invoiceId) {
  const { totalCents, creditedCents, netPaidCents, balanceCents } = invoiceBalance(db, invoiceId);
  const status = db.prepare('select status from invoice where id = ?').get(invoiceId).status;
  const refunded = db.prepare("select coalesce(sum(amount_cents), 0) as n from payment_adjustment where invoice_id = ? and kind = 'refund'").get(invoiceId).n;
  if (netPaidCents < 0) {
    throw new HttpError(409, 'negative_paid', `Invoice ${invoiceId} would hold ${MONEY(netPaidCents)}: more has been reversed than paid.`);
  }
  if (creditedCents + netPaidCents > totalCents) {
    throw new HttpError(409, 'over_credited', `Credits and payments (${MONEY(creditedCents + netPaidCents)}) exceed the total ${MONEY(totalCents)}.`);
  }
  const next = status === 'void' ? 'void' : (balanceCents === 0 && totalCents > 0 ? 'paid' : 'open');
  db.prepare(`update invoice set paid_cents = ?, refunded_cents = ?, status = ?, updated_at = ? where id = ?`)
    .run(netPaidCents, refunded, next, now(), invoiceId);
  return { totalCents, creditedCents, netPaidCents, balanceCents, status: next, refundedCents: refunded };
}

/* ------------------------------------------------------------------ reversals & refunds */

/**
 * Reverse (a mistaken charge) or refund (money going back to the patient) part of a payment.
 * The guard against over-reversing is the transaction plus a conditional insert: the write lock is
 * held (`begin immediate`), so two processes cannot both see the same available amount.
 */
export function adjustPayment(db, { paymentId, amountCents, kind = 'reversal', method = null, reason, actorId }) {
  const amount = Number(amountCents);
  if (!['reversal', 'refund'].includes(kind)) throw new HttpError(400, 'bad_kind', 'Adjustment kind must be reversal or refund.');
  if (!Number.isInteger(amount) || amount <= 0) throw new HttpError(400, 'bad_amount', 'Adjustment must be positive integer cents.');
  if (!reason || !String(reason).trim()) throw new HttpError(400, 'reason_required', 'A reversal or refund needs a reason.');
  if (kind === 'refund' && !['cash', 'card', 'transfer', 'insurance'].includes(method ?? '')) {
    throw new HttpError(400, 'bad_method', 'A refund needs the method used to return the money.');
  }

  return withTx(db, () => {
    const payment = db.prepare('select * from payment where id = ?').get(paymentId);
    if (!payment) throw new HttpError(404, 'payment_not_found', 'No such payment.');
    const inv = db.prepare('select * from invoice where id = ?').get(payment.invoice_id);
    if (inv.status === 'void') throw new HttpError(409, 'invoice_void', 'This invoice is void.');

    const already = db.prepare('select coalesce(sum(amount_cents), 0) as n from payment_adjustment where payment_id = ?').get(paymentId).n;
    const available = payment.amount_cents - already;
    if (amount > available) {
      throw new HttpError(409, 'exceeds_payment',
        `Only ${MONEY(available)} of this ${MONEY(payment.amount_cents)} payment can still be returned.`,
        { availableCents: available, requestedCents: amount });
    }

    const res = db.prepare(`insert into payment_adjustment(payment_id, invoice_id, kind, amount_cents, method, reason, actor_id, at)
                            select ?, ?, ?, ?, ?, ?, ?, ?
                            where (select coalesce(sum(amount_cents), 0) from payment_adjustment where payment_id = ?) + ? <= ?`)
      .run(paymentId, payment.invoice_id, kind, amount, kind === 'refund' ? method : null, String(reason).trim(), actorId, now(),
        paymentId, amount, payment.amount_cents);
    if (res.changes === 0) {
      throw new HttpError(409, 'exceeds_payment', 'That payment has already been fully returned.', { availableCents: 0, requestedCents: amount });
    }
    hit('finance.adjust.after_insert');

    const state = syncInvoice(db, payment.invoice_id);
    audit(db, {
      actorId, actorLabel: label(db, actorId), action: `payment.${kind}`, entity: 'payment', entityId: paymentId,
      detail: { invoiceId: payment.invoice_id, amount: MONEY(amount), method: kind === 'refund' ? method : null, reason: String(reason).trim(), balance: MONEY(state.balanceCents) },
    });
    return { invoice: getInvoiceView(db, payment.invoice_id), adjustmentId: Number(res.lastInsertRowid), balanceCents: state.balanceCents };
  });
}

/* ------------------------------------------------------------------ credit notes */

function nextCreditNumber(db) {
  const day = DAY();
  for (let attempt = 0; attempt < 50; attempt++) {
    const row = db.prepare(`insert into credit_note_sequence(day, seq) values (?, 1)
                            on conflict(day) do update set seq = seq + 1 returning seq`).get(day);
    const candidate = `CN-${day}-${String(row.seq).padStart(5, '0')}`;
    if (!db.prepare('select 1 as x from credit_note where number = ?').get(candidate)) return candidate;
  }
  throw new HttpError(503, 'numbering_exhausted', 'Could not allocate a credit note number.');
}

export function issueCreditNote(db, { invoiceId, amountCents, reason, actorId }) {
  const amount = Number(amountCents);
  if (!Number.isInteger(amount) || amount <= 0) throw new HttpError(400, 'bad_amount', 'A credit note needs positive integer cents.');
  if (!reason || !String(reason).trim()) throw new HttpError(400, 'reason_required', 'A credit note needs a reason.');

  return withTx(db, () => {
    const inv = db.prepare('select * from invoice where id = ?').get(invoiceId);
    if (!inv) throw new HttpError(404, 'invoice_not_found', 'No such invoice.');
    if (inv.status === 'void') throw new HttpError(409, 'invoice_void', 'This invoice is void.');
    const creditable = inv.total_cents - inv.credited_cents;
    if (amount > creditable) {
      throw new HttpError(409, 'exceeds_invoice',
        `Only ${MONEY(creditable)} of ${inv.number} remains creditable.`, { creditableCents: creditable, requestedCents: amount });
    }

    const number = nextCreditNumber(db);
    const res = db.prepare(`insert into credit_note(number, invoice_id, amount_cents, reason, created_by) values (?,?,?,?,?)`)
      .run(number, invoiceId, amount, String(reason).trim(), actorId);
    hit('finance.credit_note.after_insert');

    const updated = db.prepare('update invoice set credited_cents = credited_cents + ?, updated_at = ? where id = ? and total_cents - credited_cents >= ?')
      .run(amount, now(), invoiceId, amount);
    if (updated.changes === 0) throw new HttpError(409, 'exceeds_invoice', 'The credit note would exceed the invoice total.');

    const state = syncInvoice(db, invoiceId);
    audit(db, {
      actorId, actorLabel: label(db, actorId), action: 'credit_note.issue', entity: 'invoice', entityId: invoiceId,
      detail: { number, amount: MONEY(amount), reason: String(reason).trim(), balance: MONEY(state.balanceCents) },
    });
    return { number, creditNoteId: Number(res.lastInsertRowid), invoice: getInvoiceView(db, invoiceId), balanceCents: state.balanceCents };
  });
}

/* ------------------------------------------------------------------ shifts */

export function openShift(db, { actorId, openingFloatCents = 0, note = null }) {
  return withTx(db, () => {
    const open = db.prepare("select id from cashier_shift where cashier_id = ? and status = 'open'").get(actorId);
    if (open) throw new HttpError(409, 'shift_already_open', 'You already have a shift open.', { shiftId: open.id });
    const float = Number(openingFloatCents);
    if (!Number.isInteger(float) || float < 0) throw new HttpError(400, 'bad_float', 'Opening float must be integer cents ≥ 0.');
    const res = db.prepare('insert into cashier_shift(cashier_id, opening_float_cents, note) values (?,?,?)').run(actorId, float, note);
    audit(db, { actorId, actorLabel: label(db, actorId), action: 'shift.open', entity: 'cashier_shift', entityId: Number(res.lastInsertRowid), detail: { openingFloat: MONEY(float) } });
    return shiftSummary(db, Number(res.lastInsertRowid));
  });
}

export function shiftSummary(db, shiftId) {
  const shift = db.prepare(`select s.*, u.display_name as cashier_name from cashier_shift s
                            left join app_user u on u.id = s.cashier_id where s.id = ?`).get(shiftId);
  if (!shift) throw new HttpError(404, 'shift_not_found', 'No such shift.');
  const cashIn = db.prepare(`select coalesce(sum(amount_cents), 0) as n from payment
                             where shift_id = ? and method = 'cash'`).get(shiftId).n;
  const cashOut = db.prepare(`select coalesce(sum(a.amount_cents), 0) as n from payment_adjustment a
                              join payment p on p.id = a.payment_id
                              where p.shift_id = ? and a.kind = 'refund' and a.method = 'cash'`).get(shiftId).n;
  const taken = db.prepare('select coalesce(sum(amount_cents), 0) as n, count(*) as c from payment where shift_id = ?').get(shiftId);
  const expected = shift.opening_float_cents + cashIn - cashOut;
  return { ...shift,
    openingFloatCents: shift.opening_float_cents,
    cashInCents: cashIn, cashOutCents: cashOut, expectedCents: expected,
    countedCents: shift.counted_cents, payments: taken.c,
    varianceCents: shift.counted_cents == null ? null : shift.counted_cents - expected };
}

export function closeShift(db, { shiftId, countedCents, note = null, actorId }) {
  return withTx(db, () => {
    const shift = db.prepare("select * from cashier_shift where id = ?").get(shiftId);
    if (!shift) throw new HttpError(404, 'shift_not_found', 'No such shift.');
    if (shift.status !== 'open') throw new HttpError(409, 'shift_closed', 'That shift is already closed.');
    const counted = Number(countedCents);
    if (!Number.isInteger(counted) || counted < 0) throw new HttpError(400, 'bad_count', 'Counted cash must be integer cents ≥ 0.');

    const summary = shiftSummary(db, shiftId);
    const res = db.prepare(`update cashier_shift
                            set status = 'closed', closed_at = ?, expected_cents = ?, counted_cents = ?, variance_cents = ?, note = coalesce(?, note)
                            where id = ? and status = 'open'`)
      .run(now(), summary.expectedCents, counted, counted - summary.expectedCents, note, shiftId);
    if (res.changes === 0) throw new HttpError(409, 'shift_closed', 'That shift was closed by another request.');

    audit(db, {
      actorId, actorLabel: label(db, actorId), action: 'shift.close', entity: 'cashier_shift', entityId: shiftId,
      detail: { expected: MONEY(summary.expectedCents), counted: MONEY(counted), variance: MONEY(counted - summary.expectedCents) },
    });
    return shiftSummary(db, shiftId);
  });
}

export function shifts(db, { cashierId = null, limit = 50 } = {}) {
  const sql = `select s.*, u.display_name as cashier_name from cashier_shift s
               left join app_user u on u.id = s.cashier_id
               ${cashierId ? 'where s.cashier_id = ?' : ''} order by s.id desc limit ?`;
  return cashierId ? db.prepare(sql).all(cashierId, limit) : db.prepare(sql).all(limit);
}

/* ------------------------------------------------------------------ tariffs */

export function priceItems(db, { q = '', limit = 50 } = {}) {
  return db.prepare(`select * from price_item
                     where active = 1 and (code like ? or description like ?)
                     order by code limit ?`).all(`%${q}%`, `%${q}%`, limit);
}

export function upsertPrice(db, { code, description, kind, unitCents, actorId }) {
  const unit = Number(unitCents);
  if (!code || !description) throw new HttpError(400, 'missing_fields', 'A tariff needs a code and a description.');
  if (!['service', 'drug', 'order'].includes(kind)) throw new HttpError(400, 'bad_kind', 'Unknown tariff kind.');
  if (!Number.isInteger(unit) || unit < 0) throw new HttpError(400, 'bad_price', 'Unit price must be integer cents ≥ 0.');
  return withTx(db, () => {
    db.prepare(`insert into price_item(code, description, kind, unit_cents, active) values (?,?,?,?,1)
                on conflict(code) do update set description = excluded.description, kind = excluded.kind,
                                                unit_cents = excluded.unit_cents, active = 1`)
      .run(String(code).trim(), String(description).trim(), kind, unit);
    audit(db, { actorId, actorLabel: label(db, actorId), action: 'tariff.upsert', entity: 'price_item', entityId: String(code).trim(),
      detail: { description: String(description).trim(), kind, unit: MONEY(unit) } });
    return db.prepare('select * from price_item where code = ?').get(String(code).trim());
  });
}

/* ------------------------------------------------------------------ insurance */

export function setPatientInsurance(db, { patientId, payer, policyNo, coverPct, actorId }) {
  const cover = Number(coverPct);
  if (!payer || !policyNo) throw new HttpError(400, 'missing_fields', 'Insurance needs a payer and a policy number.');
  if (!Number.isInteger(cover) || cover < 0 || cover > 100) throw new HttpError(400, 'bad_cover', 'Cover must be a percentage between 0 and 100.');
  return withTx(db, () => {
    db.prepare(`insert into patient_insurance(patient_id, payer, policy_no, cover_pct, active) values (?,?,?,?,1)
                on conflict(patient_id, payer, policy_no) do update set cover_pct = excluded.cover_pct, active = 1`)
      .run(patientId, String(payer).trim(), String(policyNo).trim(), cover);
    audit(db, { actorId, actorLabel: label(db, actorId), action: 'insurance.set', entity: 'patient', entityId: patientId,
      detail: { payer: String(payer).trim(), policyNo: String(policyNo).trim(), coverPct: cover } });
    return db.prepare('select * from patient_insurance where patient_id = ? and payer = ? and policy_no = ?')
      .get(patientId, String(payer).trim(), String(policyNo).trim());
  });
}

export function listPatientInsurance(db, patientId) {
  return db.prepare('select * from patient_insurance where patient_id = ? and active = 1 order by payer').all(patientId);
}

/** Split the invoice between payer and patient, rounded so the two halves always add to the total. */
export function applyInsurance(db, { invoiceId, payer, coverPct, actorId }) {
  const cover = Number(coverPct);
  if (!Number.isInteger(cover) || cover < 0 || cover > 100) throw new HttpError(400, 'bad_cover', 'Cover must be 0–100.');
  return withTx(db, () => {
    const inv = db.prepare('select * from invoice where id = ?').get(invoiceId);
    if (!inv) throw new HttpError(404, 'invoice_not_found', 'No such invoice.');
    const payerDue = Math.round(inv.total_cents * cover / 100);
    const patientDue = inv.total_cents - payerDue;
    db.prepare('update invoice set payer_name = ?, payer_cover_pct = ?, payer_due_cents = ?, patient_due_cents = ?, updated_at = ? where id = ?')
      .run(String(payer).trim(), cover, payerDue, patientDue, now(), invoiceId);
    audit(db, { actorId, actorLabel: label(db, actorId), action: 'invoice.insurance', entity: 'invoice', entityId: invoiceId,
      detail: { payer: String(payer).trim(), coverPct: cover, payerDue: MONEY(payerDue), patientDue: MONEY(patientDue) } });
    return getInvoiceView(db, invoiceId);
  });
}

/* ------------------------------------------------------------------ views & reports */

export function getInvoiceView(db, invoiceId) {
  const inv = db.prepare(`select i.*, p.mrn, (p.given_name || ' ' || p.family_name) as patient_name,
                                 u.display_name as created_by_name, v.display_name as voided_by_name
                          from invoice i join patient p on p.id = i.patient_id
                          left join app_user u on u.id = i.created_by
                          left join app_user v on v.id = i.voided_by
                          where i.id = ?`).get(invoiceId);
  if (!inv) throw new HttpError(404, 'invoice_not_found', 'No such invoice.');
  inv.lines = db.prepare('select * from invoice_line where invoice_id = ? order by id').all(invoiceId);
  inv.payments = db.prepare(`select p.*, u.display_name as taken_by_name from payment p
                             left join app_user u on u.id = p.taken_by
                             where p.invoice_id = ? order by p.id`).all(invoiceId);
  inv.adjustments = db.prepare(`select a.*, u.display_name as actor_name from payment_adjustment a
                                left join app_user u on u.id = a.actor_id
                                where a.invoice_id = ? order by a.id`).all(invoiceId);
  inv.creditNotes = db.prepare('select * from credit_note where invoice_id = ? order by id').all(invoiceId);
  const net = netPaid(db, invoiceId);
  inv.paid_cents = net;
  inv.net_paid_cents = net;
  inv.balance_cents = inv.total_cents - inv.credited_cents - net;
  return inv;
}

export function financeReport(db, { from = null, to = null } = {}) {
  const range = (col) => (from && to ? `and ${col} between ? and ?` : from ? `and ${col} >= ?` : to ? `and ${col} <= ?` : '');
  const args = [from, to].filter(Boolean);

  const byMethod = db.prepare(`select method, count(*) as payments, sum(amount_cents) as cents
                               from payment where 1=1 ${range('received_at')} group by method order by method`).all(...args);
  const refunds = db.prepare(`select kind, method, count(*) as entries, sum(amount_cents) as cents
                              from payment_adjustment where kind = 'refund' ${range('at')} group by kind, method`).all(...args);
  const reversals = db.prepare(`select count(*) as entries, coalesce(sum(amount_cents), 0) as cents
                                from payment_adjustment where kind = 'reversal' ${range('at')}`).all(...args)[0];
  const credits = db.prepare(`select count(*) as notes, coalesce(sum(amount_cents), 0) as cents
                              from credit_note where 1=1 ${range('created_at')}`).all(...args)[0];
  const shiftsClosed = db.prepare(`select count(*) as shifts, coalesce(sum(variance_cents), 0) as variance
                                   from cashier_shift where status = 'closed' ${range('closed_at')}`).all(...args)[0];
  const invoices = db.prepare(`select status, count(*) as n, coalesce(sum(total_cents),0) as total, coalesce(sum(paid_cents),0) as paid, coalesce(sum(credited_cents),0) as credited
                               from invoice where 1=1 ${range('created_at')} group by status`).all(...args);

  const grossPaid = byMethod.reduce((s, m) => s + m.cents, 0);
  const refunded = refunds.reduce((s, r) => s + r.cents, 0);
  const netCollected = grossPaid - refunded - reversals.cents;

  // Reconciliation: does the money in the payments table equal the money the invoices claim?
  const invoicePaid = db.prepare('select coalesce(sum(paid_cents), 0) as n from invoice').get().n;
  const ledgerNet = db.prepare('select (select coalesce(sum(amount_cents),0) from payment) - (select coalesce(sum(amount_cents),0) from payment_adjustment) as n').get().n;

  return {
    from, to,
    byMethod, refunds, reversals, credits, shiftsClosed, invoices,
    totals: { grossPaidCents: grossPaid, refundedCents: refunded, reversedCents: reversals.cents, netCollectedCents: netCollected, creditNotesCents: credits.cents },
    reconciliation: { invoicePaidCents: invoicePaid, ledgerNetCents: ledgerNet, matches: invoicePaid === ledgerNet,
      differenceCents: invoicePaid - ledgerNet },
  };
}
