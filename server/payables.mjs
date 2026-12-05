/**
 * Accounts payable — supplier invoices, three-way matching and payments.
 *
 * Matching compares three things and records the verdict per line: what the supplier invoiced, what the
 * purchase order said, and what the goods receipt actually delivered. Nothing is silently "close enough";
 * a variance is stored with its amount so someone can approve or dispute it.
 *
 * Payments are append-only and allocated against invoices, so partial payment is a first-class case and
 * the same invoice cannot be paid twice by accident. Money leaves through the banking ledger, which keeps
 * one set of books.
 */

import { withTx } from '../db/tx.mjs';
import { HttpError } from './errors.mjs';
import { audit } from '../db/lib.mjs';
import { postTransaction } from './banking.mjs';
import { syncLedger } from './gl-sync.mjs';

const clean = (v) => (typeof v === 'string' ? v.trim() : v);

export function invoiceTotals(db, invoiceId) {
  const lines = db.prepare('select * from supplier_invoice_line where invoice_id = ?').all(Number(invoiceId));
  const total = lines.reduce((s, l) => s + l.amount_cents, 0);
  const paid = db.prepare(`select coalesce(sum(amount_cents),0) p from supplier_payment_allocation where invoice_id = ?`)
    .get(Number(invoiceId)).p;
  // a supplier credit memo settles part of the invoice without any money moving, so it reduces what is owed
  // exactly like a payment does; the two are kept apart in the trail but summed here
  const credited = db.prepare(`select coalesce(sum(amount_cents),0) v from supplier_credit_allocation where invoice_id = ?`)
    .get(Number(invoiceId)).v;
  return { lines, total, paid, credited, outstanding: total - paid - credited };
}

export function createSupplierInvoice(db, { supplierId, poId, number, invoiceDate, dueDate = null,
  currency = 'SAR', lines = [], note = null, actorId = null }) {
  const num = clean(number);
  if (!num) throw new HttpError(400, 'number_required', "a supplier invoice needs the supplier's own number");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(invoiceDate ?? ''))) {
    throw new HttpError(400, 'invalid_date', 'invoiceDate must be YYYY-MM-DD');
  }
  if (!Array.isArray(lines) || !lines.length) throw new HttpError(400, 'lines_required', 'an invoice needs at least one line');
  if (!db.prepare('select 1 as x from supplier where id = ?').get(Number(supplierId))) {
    throw new HttpError(404, 'supplier_not_found', 'no such supplier');
  }
  if (poId && !db.prepare('select 1 as x from purchase_order where id = ? and supplier_id = ?')
    .get(Number(poId), Number(supplierId))) {
    throw new HttpError(400, 'po_supplier_mismatch', 'that purchase order belongs to another supplier');
  }

  let total = 0;
  for (const l of lines) {
    const qty = Number(l.qtyInvoiced);
    const unit = Number(l.unitCostCents);
    if (!Number.isInteger(qty) || qty <= 0) throw new HttpError(400, 'invalid_qty', 'every line needs a positive whole quantity');
    if (!Number.isInteger(unit) || unit < 0) throw new HttpError(400, 'invalid_price', 'unit cost must be whole cents');
    total += qty * unit;
  }

  return withTx(db, () => {
    // the supplier's own numbering is unique per supplier: a resend is a duplicate, not a new debt
    if (db.prepare('select 1 as x from supplier_invoice where supplier_id = ? and number = ?').get(Number(supplierId), num)) {
      throw new HttpError(409, 'duplicate_invoice', 'that supplier invoice number is already booked');
    }
    const info = db.prepare(`insert into supplier_invoice
      (supplier_id, po_id, number, invoice_date, due_date, currency, total_cents, note, created_by)
      values (?,?,?,?,?,?,?,?,?)`)
      .run(Number(supplierId), poId ? Number(poId) : null, num, String(invoiceDate),
        dueDate ? String(dueDate) : null, String(currency || 'SAR').toUpperCase(), total,
        clean(note) || null, actorId ?? null);
    const id = Number(info.lastInsertRowid);
    const ins = db.prepare(`insert into supplier_invoice_line
      (invoice_id, po_line_id, item_code, description, qty_invoiced, unit_cost_cents, amount_cents)
      values (?,?,?,?,?,?,?)`);
    for (const l of lines) {
      const qty = Number(l.qtyInvoiced);
      const unit = Number(l.unitCostCents);
      ins.run(id, l.poLineId ? Number(l.poLineId) : null, clean(l.itemCode) || null,
        clean(l.description) || null, qty, unit, qty * unit);
    }
    audit(db, { actorId, action: 'supplier_invoice.create', entity: 'supplier_invoice', entityId: id,
      detail: { number: num, total, poId: poId ? Number(poId) : null } });
    return getSupplierInvoice(db, { id });
  });
}

/**
 * Three-way match: invoice quantity and price against the purchase order line and what was received.
 * The verdict and the variance are written to the line, and the invoice records the worst verdict.
 */
export function matchSupplierInvoice(db, { id, actorId = null }) {
  return withTx(db, () => {
    const inv = db.prepare('select * from supplier_invoice where id = ?').get(Number(id));
    if (!inv) throw new HttpError(404, 'invoice_not_found', 'no such invoice');
    if (inv.status === 'cancelled') throw new HttpError(409, 'invoice_cancelled', 'a cancelled invoice cannot be matched');
    if (inv.status === 'paid') throw new HttpError(409, 'already_paid', 'a paid invoice is closed');

    const lines = db.prepare('select * from supplier_invoice_line where invoice_id = ?').all(Number(id));
    let variance = 0;
    let worst = 'matched';
    const rank = { matched: 0, price_variance: 1, qty_variance: 2, no_receipt: 3, unmatched: 4 };

    for (const line of lines) {
      if (!line.po_line_id) {
        db.prepare(`update supplier_invoice_line set match_verdict = 'unmatched',
                    match_note = 'not linked to a purchase order line' where id = ?`).run(line.id);
        worst = 'unmatched';
        continue;
      }
      const poLine = db.prepare('select * from po_line where id = ?').get(line.po_line_id);
      if (!poLine) {
        db.prepare(`update supplier_invoice_line set match_verdict = 'unmatched', match_note = 'purchase order line missing' where id = ?`)
          .run(line.id);
        worst = 'unmatched';
        continue;
      }
      const received = db.prepare(`select coalesce(sum(g.qty),0) q from goods_receipt_line g where g.po_line_id = ?`)
        .get(poLine.id).q;

      let verdict = 'matched';
      let note = null;
      if (received === 0) { verdict = 'no_receipt'; note = 'nothing has been received against this line'; }
      else if (line.qty_invoiced > received) {
        verdict = 'qty_variance';
        note = `invoiced ${line.qty_invoiced}, received ${received}`;
      } else if (line.unit_cost_cents !== poLine.unit_cost_cents) {
        verdict = 'price_variance';
        note = `invoiced at ${line.unit_cost_cents}, ordered at ${poLine.unit_cost_cents}`;
      }

      if (verdict !== 'matched') {
        variance += line.amount_cents - poLine.unit_cost_cents * Math.min(line.qty_invoiced, received);
      }
      db.prepare(`update supplier_invoice_line set qty_ordered = ?, qty_received = ?, match_verdict = ?, match_note = ?
                  where id = ?`).run(poLine.qty_ordered, received, verdict, note, line.id);
      if (rank[verdict] > rank[worst]) worst = verdict;
    }

    const matched = worst === 'matched';
    db.prepare(`update supplier_invoice set match_state = ?, variance_cents = ?, status = ?
                where id = ?`)
      .run(matched ? 'matched' : (worst === 'unmatched' ? 'unmatched' : 'variance'),
        variance, matched ? 'matched' : 'disputed', Number(id));
    audit(db, { actorId, action: 'supplier_invoice.match', entity: 'supplier_invoice', entityId: Number(id),
      detail: { verdict: worst, variance } });
    return getSupplierInvoice(db, { id });
  });
}

export function approveSupplierInvoice(db, { id, actorId = null }) {
  return withTx(db, () => {
    const inv = db.prepare('select * from supplier_invoice where id = ?').get(Number(id));
    if (!inv) throw new HttpError(404, 'invoice_not_found', 'no such invoice');
    if (inv.status === 'paid') throw new HttpError(409, 'already_paid', 'a paid invoice is closed');
    if (inv.status === 'cancelled') throw new HttpError(409, 'invoice_cancelled', 'a cancelled invoice cannot be approved');
    if (inv.status === 'received') throw new HttpError(409, 'not_matched', 'match the invoice before approving it');
    db.prepare("update supplier_invoice set status = 'approved' where id = ?").run(Number(id));
    // the liability exists from this moment, so it is recognised here and not whenever someone next opens the ledger
    syncLedger(db);
    audit(db, { actorId, action: 'supplier_invoice.approve', entity: 'supplier_invoice', entityId: Number(id),
      detail: { variance: inv.variance_cents } });
    return getSupplierInvoice(db, { id });
  });
}

export function getSupplierInvoice(db, { id }) {
  const inv = db.prepare(`select i.*, s.name as supplier_name, s.code as supplier_code, po.number as po_number
                          from supplier_invoice i join supplier s on s.id = i.supplier_id
                          left join purchase_order po on po.id = i.po_id where i.id = ?`).get(Number(id));
  if (!inv) throw new HttpError(404, 'invoice_not_found', 'no such invoice');
  const totals = invoiceTotals(db, id);
  inv.lines = totals.lines;
  inv.paid_cents = totals.paid;
  inv.credited_cents = totals.credited;
  inv.outstanding_cents = totals.outstanding;
  inv.creditAllocations = db.prepare(`select a.*, c.number as credit_number from supplier_credit_allocation a
                                       join supplier_credit c on c.id = a.credit_id
                                      where a.invoice_id = ? order by a.id`).all(Number(id));
  inv.allocations = db.prepare(`select a.*, p.paid_at, p.reference from supplier_payment_allocation a
                                join supplier_payment p on p.id = a.payment_id
                                where a.invoice_id = ? order by a.id`).all(Number(id));
  return inv;
}

export function listSupplierInvoices(db, { supplierId = null, status = null, limit = 100 } = {}) {
  const where = [];
  const params = [];
  if (supplierId) { where.push('i.supplier_id = ?'); params.push(Number(supplierId)); }
  if (status === 'open') where.push("i.status in ('received','matched','disputed','approved')");
  else if (status) { where.push('i.status = ?'); params.push(status); }
  return db.prepare(`select i.*, s.name as supplier_name,
                            i.total_cents
                            - coalesce((select sum(a.amount_cents) from supplier_payment_allocation a where a.invoice_id = i.id), 0)
                            - coalesce((select sum(ca.amount_cents) from supplier_credit_allocation ca where ca.invoice_id = i.id), 0) as outstanding_cents
                     from supplier_invoice i join supplier s on s.id = i.supplier_id
                     ${where.length ? 'where ' + where.join(' and ') : ''}
                     order by i.invoice_date desc, i.id desc limit ?`)
    .all(...params, Math.min(Number(limit) || 100, 300));
}

/** Pay one or more invoices, in full or in part, out of a bank account. */
export function paySupplier(db, { supplierId, accountId, allocations, reference = null,
  idempotencyKey = null, actorId = null }) {
  if (!Array.isArray(allocations) || !allocations.length) {
    throw new HttpError(400, 'allocations_required', 'a payment must say which invoices it settles');
  }
  if (idempotencyKey && db.prepare('select 1 as x from supplier_payment where idempotency_key = ?').get(String(idempotencyKey))) {
    throw new HttpError(409, 'duplicate_payment', 'that payment has already been recorded');
  }

  return withTx(db, () => {
    if (!db.prepare('select 1 as x from bank_account where id = ? and active = 1').get(Number(accountId))) {
      throw new HttpError(404, 'account_not_found', 'no such active bank account');
    }
    let total = 0;
    const prepared = [];
    for (const a of allocations) {
      const inv = db.prepare('select * from supplier_invoice where id = ?').get(Number(a.invoiceId));
      if (!inv) throw new HttpError(404, 'invoice_not_found', 'no such invoice');
      if (inv.supplier_id !== Number(supplierId)) throw new HttpError(400, 'invoice_supplier_mismatch', 'that invoice belongs to another supplier');
      if (inv.status === 'cancelled') throw new HttpError(409, 'invoice_cancelled', 'a cancelled invoice cannot be paid');
      if (inv.status === 'received') throw new HttpError(409, 'not_matched', 'match the invoice before paying it');
      const { outstanding } = invoiceTotals(db, inv.id);
      const amount = a.amountCents == null ? outstanding : Number(a.amountCents);
      if (!Number.isInteger(amount) || amount <= 0) throw new HttpError(400, 'invalid_amount', 'allocation must be a positive whole number of cents');
      if (amount > outstanding) {
        throw new HttpError(409, 'overpayment', `invoice ${inv.number} has ${outstanding} cents outstanding; ${amount} requested`);
      }
      total += amount;
      prepared.push({ invoiceId: inv.id, amount });
    }

    const payment = db.prepare(`insert into supplier_payment (supplier_id, account_id, amount_cents, reference, actor_id, idempotency_key)
                                values (?,?,?,?,?,?)`)
      .run(Number(supplierId), Number(accountId), total, clean(reference) || null, actorId ?? null,
        idempotencyKey ? String(idempotencyKey) : null);
    const paymentId = Number(payment.lastInsertRowid);
    const alloc = db.prepare('insert into supplier_payment_allocation (payment_id, invoice_id, amount_cents) values (?,?,?)');
    for (const p of prepared) {
      alloc.run(paymentId, p.invoiceId, p.amount);
      const { outstanding } = invoiceTotals(db, p.invoiceId);
      if (outstanding <= 0) db.prepare("update supplier_invoice set status = 'paid' where id = ?").run(p.invoiceId);
    }

    // the money leaves through the bank ledger, tagged to the payment so the statement can be reconciled
    postTransaction(db, { accountId: Number(accountId), kind: 'withdrawal', amountCents: total,
      reference: 'supplier payment ' + paymentId, paymentId: null, note: 'supplier ' + Number(supplierId), actorId,
      sourceKind: 'supplier_payment', sourceId: paymentId });

    audit(db, { actorId, action: 'supplier_payment.create', entity: 'supplier_payment', entityId: paymentId,
      detail: { supplierId: Number(supplierId), total, invoices: prepared.map((p) => p.invoiceId) } });
    return getPayment(db, { id: paymentId });
  });
}

export function getPayment(db, { id }) {
  const p = db.prepare(`select p.*, s.name as supplier_name, a.name as account_name
                        from supplier_payment p join supplier s on s.id = p.supplier_id
                        join bank_account a on a.id = p.account_id where p.id = ?`).get(Number(id));
  if (!p) throw new HttpError(404, 'payment_not_found', 'no such payment');
  p.allocations = db.prepare(`select al.*, i.number from supplier_payment_allocation al
                              join supplier_invoice i on i.id = al.invoice_id where al.payment_id = ?`).all(Number(id));
  return p;
}

/** Supplier balances: what is owed, what is overdue, what has been paid. */
export function payablesSummary(db, { asOf = new Date().toISOString().slice(0, 10) } = {}) {
  const rows = db.prepare(`
    select s.id as supplier_id, s.code, s.name,
           coalesce(sum(i.total_cents), 0) as invoiced_cents,
           coalesce(sum(coalesce((select sum(a.amount_cents) from supplier_payment_allocation a where a.invoice_id = i.id), 0)), 0) as paid_cents,
           coalesce(sum(coalesce((select sum(ca.amount_cents) from supplier_credit_allocation ca where ca.invoice_id = i.id), 0)), 0) as credited_cents
      from supplier s
      left join supplier_invoice i on i.supplier_id = s.id and i.status <> 'cancelled'
     group by s.id order by s.name`).all()
    .map((r) => ({ ...r, outstanding_cents: r.invoiced_cents - r.paid_cents - r.credited_cents }));

  const overdue = db.prepare(`select i.id, i.number, i.due_date, i.total_cents
                                     - coalesce((select sum(a.amount_cents) from supplier_payment_allocation a where a.invoice_id = i.id), 0)
                                     - coalesce((select sum(ca.amount_cents) from supplier_credit_allocation ca where ca.invoice_id = i.id), 0) as outstanding_cents
                              from supplier_invoice i
                              where i.status in ('matched','disputed','approved') and i.due_date is not null and i.due_date < ?
                              order by i.due_date`).all(asOf);

  return {
    suppliers: rows,
    total_outstanding_cents: rows.reduce((s, r) => s + r.outstanding_cents, 0),
    overdue,
    overdue_total_cents: overdue.reduce((s, r) => s + r.outstanding_cents, 0),
  };
}
