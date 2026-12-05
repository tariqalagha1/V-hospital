/**
 * Supplier returns — the receiving side of a delivery, linked to the exact batch it arrived in.
 *
 * The workflow is intentionally narrow: a return names a goods-receipt line, the receipt line names a batch, and the
 * quantity is capped against what that line still has outstanding (`qty` received less everything already returned
 * against it). That makes two failure modes impossible — returning goods that never arrived, and returning the same
 * units twice — without inventing a separate "return order" document the original does not have.
 *
 * The value of the return is recorded on the document with its own state (`open`), because there is no general
 * ledger to credit yet. Recording it as "applied" would claim an adjustment nothing can see.
 */

import { withTx } from '../db/tx.mjs';
import { HttpError } from './errors.mjs';
import { returnToSupplierBatch } from './stock.mjs';

const clean = (v) => (typeof v === 'string' ? v.trim() : v);
const now = () => new Date().toISOString();

function reference(db) {
  const day = now().slice(0, 10).replace(/-/g, '');
  const n = db.prepare('select count(*) c from supplier_return where reference like ?').get(`SR-${day}-%`).c + 1;
  return `SR-${day}-${String(n).padStart(4, '0')}`;
}

/** What may still be sent back, per receipt line, with the batch and the cost that came with it. */
export function returnable(db, { poId }) {
  const po = db.prepare('select * from purchase_order where id = ?').get(Number(poId));
  if (!po) throw new HttpError(404, 'po_not_found', 'No such purchase order.');
  const rows = db.prepare(`
    select grl.id as receipt_line_id, grl.qty, grl.lot, grl.expiry, grl.batch_id,
           pl.line_no, pl.item_code, pl.unit_cost_cents,
           d.name,
           coalesce((select sum(srl.qty) from supplier_return_line srl where srl.receipt_line_id = grl.id), 0) as returned_qty,
           b.qty as batch_qty, b.unit_cost_cents as batch_cost
    from goods_receipt_line grl
    join goods_receipt gr on gr.id = grl.receipt_id
    join po_line pl on pl.id = grl.po_line_id
    left join drug_catalogue d on d.code = pl.item_code
    left join stock_batch b on b.id = grl.batch_id
    where gr.po_id = ?
    order by pl.line_no, grl.id`).all(Number(poId));
  const lines = rows.map((r) => ({
    receiptLineId: r.receipt_line_id,
    lineNo: r.line_no,
    drugCode: r.item_code,
    name: r.name ?? r.item_code,
    lot: r.lot,
    expiry: r.expiry,
    batchId: r.batch_id,
    received: r.qty,
    returned: r.returned_qty,
    eligible: Math.max(0, r.qty - r.returned_qty),
    batchQty: r.batch_qty ?? 0,
    unitCostCents: r.batch_cost ?? r.unit_cost_cents ?? null,
  }));
  return {
    poId: po.id, number: po.number, supplierId: po.supplier_id,
    lines: lines.filter((l) => l.received > 0),
    returnableLines: lines.filter((l) => l.eligible > 0),
  };
}

const shape = (r) => ({
  id: r.id, reference: r.reference, poId: r.po_id, receiptId: r.receipt_id, supplierId: r.supplier_id,
  reason: r.reason, creditCents: r.credit_cents, creditState: r.credit_state, createdAt: r.created_at,
});

export function listReturns(db, { poId = null, awaitingCredit = false } = {}) {
  let rows;
  if (poId) rows = db.prepare('select * from supplier_return where po_id = ? order by id desc').all(Number(poId));
  else if (awaitingCredit) {
    // a return whose value has not been taken up by a credit memo yet — what the AP screen offers to credit
    rows = db.prepare(`select r.* from supplier_return r
                        where r.credit_state = 'open'
                          and not exists (select 1 from supplier_credit c where c.return_id = r.id)
                        order by r.id desc limit 100`).all();
  } else rows = db.prepare('select * from supplier_return order by id desc limit 100').all();
  return rows.map(shape);
}

export function getReturn(db, { id }) {
  const r = db.prepare('select * from supplier_return where id = ?').get(Number(id));
  if (!r) throw new HttpError(404, 'return_not_found', 'No such supplier return.');
  const lines = db.prepare(`select srl.*, d.name from supplier_return_line srl
                            left join drug_catalogue d on d.code = srl.drug_code
                            where srl.return_id = ? order by srl.id`).all(Number(id));
  return {
    ...shape(r),
    lines: lines.map((l) => ({
      receiptLineId: l.receipt_line_id, batchId: l.batch_id, drugCode: l.drug_code,
      name: l.name ?? l.drug_code, qty: l.qty, unitCostCents: l.unit_cost_cents,
      valueCents: l.qty * l.unit_cost_cents,
    })),
    totalValueCents: lines.reduce((s, l) => s + l.qty * l.unit_cost_cents, 0),
  };
}

export function createReturn(db, { poId, reason, lines, idempotencyKey = null, actorId = null }) {
  const why = clean(reason);
  if (!why) throw new HttpError(400, 'reason_required', 'A supplier return needs a reason.');
  if (!Array.isArray(lines) || lines.length === 0) throw new HttpError(400, 'lines_required', 'A return needs at least one line.');

  return withTx(db, () => {
    const po = db.prepare('select * from purchase_order where id = ?').get(Number(poId));
    if (!po) throw new HttpError(404, 'po_not_found', 'No such purchase order.');

    if (idempotencyKey) {
      const existing = db.prepare('select * from supplier_return where idempotency_key = ?').get(String(idempotencyKey));
      if (existing) {
        // Same key, same request: replay. Same key, different request: refuse — otherwise a retry with other lines is
        // acknowledged with a return it never asked for.
        const stored = db.prepare('select receipt_line_id, qty from supplier_return_line where return_id = ? order by receipt_line_id')
          .all(existing.id).map((r) => `${r.receipt_line_id}:${r.qty}`).join(',');
        const asked = [...lines].map((l) => `${Number(l.receiptLineId)}:${Number(l.qty)}`).sort().join(',');
        const same = Number(existing.po_id) === Number(poId) && clean(existing.reason) === why
          && stored === [...lines].map((l) => `${Number(l.receiptLineId)}:${Number(l.qty)}`)
            .sort((a, b) => Number(a.split(':')[0]) - Number(b.split(':')[0])).join(',');
        if (!same) throw new HttpError(409, 'idempotency_conflict', 'That idempotency key was used for a different return.');
        return { ...getReturn(db, { id: existing.id }), idempotentReplay: true };
      }
    }

    const receipts = db.prepare('select id from goods_receipt where po_id = ? order by id desc').all(Number(poId));
    if (!receipts.length) throw new HttpError(409, 'nothing_received', 'Nothing has been received against this order, so nothing can be returned.');
    const receiptId = receipts[0].id;

    let credit = 0;
    const planned = [];
    for (const l of lines) {
      const row = db.prepare(`select grl.*, gr.id as receipt, pl.item_code, pl.unit_cost_cents
                              from goods_receipt_line grl
                              join goods_receipt gr on gr.id = grl.receipt_id
                              join po_line pl on pl.id = grl.po_line_id
                              where grl.id = ? and gr.po_id = ?`).get(Number(l.receiptLineId), Number(poId));
      if (!row) throw new HttpError(404, 'line_not_received', `Receipt line ${l.receiptLineId} does not belong to this order.`);
      const qty = Number(l.qty);
      if (!Number.isInteger(qty) || qty <= 0) throw new HttpError(400, 'bad_qty', 'A return quantity is a positive whole number.');
      const already = db.prepare('select coalesce(sum(qty), 0) n from supplier_return_line where receipt_line_id = ?').get(row.id).n;
      const eligible = row.qty - already;
      if (qty > eligible) {
        throw new HttpError(409, 'over_return',
          `Line ${l.receiptLineId} can return ${eligible} of ${row.qty} received (${already} already returned).`,
          { eligible, received: row.qty, alreadyReturned: already });
      }
      if (!row.batch_id) throw new HttpError(409, 'batch_missing', 'That receipt line has no batch, so its identity cannot be returned.');
      const batch = db.prepare('select qty, unit_cost_cents from stock_batch where id = ?').get(row.batch_id);
      if (!batch) throw new HttpError(409, 'batch_missing', 'The batch behind that receipt line no longer exists.');
      if (batch.qty < qty) {
        throw new HttpError(409, 'batch_short',
          `Only ${batch.qty} of that lot is still on hand — ${row.qty - batch.qty} has already been dispensed.`,
          { lotQty: batch.qty, requested: qty });
      }
      const cost = batch.unit_cost_cents ?? row.unit_cost_cents ?? 0;
      planned.push({ receiptLineId: row.id, batchId: row.batch_id, drugCode: row.item_code, qty, unitCostCents: cost });
      credit += qty * cost;
    }

    const id = Number(db.prepare(`insert into supplier_return (reference, po_id, receipt_id, supplier_id, reason, credit_cents, idempotency_key, created_by)
                                  values (?,?,?,?,?,?,?,?)`)
      .run(reference(db), po.id, receiptId, po.supplier_id, why, credit, idempotencyKey ? String(idempotencyKey) : null, actorId ?? null).lastInsertRowid);

    for (const p of planned) {
      // one movement per line through the batch-specific helper, so the lot falls and the balance falls together
      returnToSupplierBatch(db, { batchId: p.batchId, units: p.qty, reason: `supplier return ${why}`, actorId });
      db.prepare(`insert into supplier_return_line (return_id, receipt_line_id, batch_id, drug_code, qty, unit_cost_cents)
                  values (?,?,?,?,?,?)`).run(id, p.receiptLineId, p.batchId, p.drugCode, p.qty, p.unitCostCents);
    }

    db.prepare(`insert into audit_event (actor_id, action, entity, entity_id, detail) values (?,?,?,?,?)`)
      .run(actorId ?? null, 'supplier_return.create', 'supplier_return', id,
        JSON.stringify({ poId: po.id, lines: planned.length, creditCents: credit, reason: why }));
    return getReturn(db, { id });
  });
}
