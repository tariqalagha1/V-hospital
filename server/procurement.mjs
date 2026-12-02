/**
 * Procurement: suppliers, purchase orders and goods receipts.
 *
 * Receiving is the only path that increases stock, and it runs in one transaction with the stock
 * deduction helper: the line's qty_received is advanced by a conditional update guarded by
 * `qty_received + ? <= qty_ordered`, so two receivers racing for the last unit cannot both win, and the
 * CHECK on the table refuses an over-receipt even if the guard were bypassed.
 *
 * The order's status is derived from its lines on every receipt — never set by the client.
 */

import { audit, now } from '../db/lib.mjs';
import { withTx } from '../db/tx.mjs';
import { HttpError } from './errors.mjs';
import { receive as receiveStock } from './stock.mjs';

export const createSupplier = (db, { code, name, contact = null, termsDays = 30, actorId = null }) => withTx(db, () => {
  if (!code || !name) throw new HttpError(400, 'name_required', 'a supplier needs a code and a name');
  try {
    const id = Number(db.prepare('insert into supplier(code, name, contact, terms_days, created_at) values (?, ?, ?, ?, ?)')
      .run(code, name, contact, termsDays, now()).lastInsertRowid);
    audit(db, { actorId, action: 'supplier.create', entity: 'supplier', entityId: id });
    return db.prepare('select * from supplier where id = ?').get(id);
  } catch (err) {
    if (/UNIQUE/.test(err?.message ?? '')) throw new HttpError(409, 'supplier_exists', 'that supplier code already exists');
    throw err;
  }
});

export function listSuppliers(db) {
  return db.prepare('select s.*, (select count(*) from purchase_order p where p.supplier_id = s.id) orders from supplier s order by s.name').all();
}

export const createOrder = (db, { supplierId, lines, expectedAt = null, note = null, actorId = null }) => withTx(db, () => {
  if (!db.prepare('select 1 as x from supplier where id = ? and is_active = 1').get(supplierId)) {
    throw new HttpError(404, 'supplier_not_found', 'no active supplier with that id');
  }
  if (!Array.isArray(lines) || lines.length === 0) throw new HttpError(400, 'lines_required', 'a purchase order needs at least one line');
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const seq = db.prepare(`insert into accession_sequence(day, seq) values (?, 1)
                          on conflict(day) do update set seq = seq + 1 returning seq`).get('PO' + day).seq;
  const number = 'PO-' + day + '-' + String(seq).padStart(4, '0');
  const id = Number(db.prepare(`insert into purchase_order(number, supplier_id, expected_at, note, created_at, created_by)
                                values (?, ?, ?, ?, ?, ?)`).run(number, supplierId, expectedAt, note, now(), actorId).lastInsertRowid);
  const ins = db.prepare(`insert into po_line(po_id, line_no, item_code, description, qty_ordered, unit_cost_cents)
                          values (?, ?, ?, ?, ?, ?)`);
  lines.forEach((l, i) => {
    if (!l.itemCode || !(l.qty > 0)) throw new HttpError(400, 'invalid_line', 'every line needs an item code and a positive quantity');
    ins.run(id, i + 1, l.itemCode, l.description ?? null, l.qty, l.unitCostCents ?? 0);
  });
  audit(db, { actorId, action: 'po.create', entity: 'purchase_order', entityId: id, detail: { number } });
  return getOrder(db, { poId: id });
});

export function getOrder(db, { poId }) {
  const po = db.prepare(`select p.*, s.name as supplier_name, s.code as supplier_code
                         from purchase_order p join supplier s on s.id = p.supplier_id where p.id = ?`).get(poId);
  if (!po) throw new HttpError(404, 'po_not_found', 'no such purchase order');
  po.lines = db.prepare('select * from po_line where po_id = ? order by line_no').all(poId);
  po.receipts = db.prepare(`select r.*, (select count(*) from goods_receipt_line g where g.receipt_id = r.id) lines
                            from goods_receipt r where r.po_id = ? order by r.id`).all(poId);
  po.total_cents = po.lines.reduce((s, l) => s + l.qty_ordered * l.unit_cost_cents, 0);
  return po;
}

export const markOrdered = (db, { poId, actorId = null }) => withTx(db, () => {
  const po = db.prepare('select * from purchase_order where id = ?').get(poId);
  if (!po) throw new HttpError(404, 'po_not_found', 'no such purchase order');
  if (po.status !== 'draft') throw new HttpError(409, 'not_draft', `order is ${po.status}`);
  db.prepare("update purchase_order set status = 'ordered', ordered_at = ?, version = version + 1 where id = ?").run(now(), poId);
  audit(db, { actorId, action: 'po.order', entity: 'purchase_order', entityId: poId });
  return getOrder(db, { poId });
});

const deriveStatus = (db, poId) => {
  const lines = db.prepare('select qty_ordered, qty_received from po_line where po_id = ?').all(poId);
  const anyReceived = lines.some((l) => l.qty_received > 0);
  const allReceived = lines.every((l) => l.qty_received >= l.qty_ordered);
  const status = allReceived ? 'received' : anyReceived ? 'partially_received' : 'ordered';
  db.prepare('update purchase_order set status = ?, version = version + 1 where id = ?').run(status, poId);
  return status;
};

/** Receive goods against an order. Each line is capped by what is still outstanding. */
export const receiveGoods = (db, { poId, lines, note = null, actorId = null }) => withTx(db, () => {
  const po = db.prepare('select * from purchase_order where id = ?').get(poId);
  if (!po) throw new HttpError(404, 'po_not_found', 'no such purchase order');
  if (['draft', 'cancelled', 'received'].includes(po.status)) {
    throw new HttpError(409, 'not_receivable', `order is ${po.status}`);
  }
  if (!Array.isArray(lines) || lines.length === 0) throw new HttpError(400, 'lines_required', 'a receipt needs at least one line');

  const receiptId = Number(db.prepare('insert into goods_receipt(po_id, note, received_at, received_by) values (?, ?, ?, ?)')
    .run(poId, note, now(), actorId).lastInsertRowid);

  for (const l of lines) {
    const line = db.prepare('select * from po_line where id = ? and po_id = ?').get(l.poLineId, poId);
    if (!line) throw new HttpError(404, 'line_not_found', 'that line does not belong to this order');
    const qty = Number(l.qty);
    if (!Number.isInteger(qty) || qty <= 0) throw new HttpError(400, 'invalid_qty', 'quantity must be a positive whole number');
    const changed = db.prepare(`update po_line set qty_received = qty_received + ?
                                where id = ? and qty_received + ? <= qty_ordered`)
      .run(qty, line.id, qty).changes;
    if (changed !== 1) {
      throw new HttpError(409, 'over_receipt', 'more was received than was ordered on line ' + line.line_no);
    }
    const receiptLineId = Number(db.prepare('insert into goods_receipt_line(receipt_id, po_line_id, qty, lot, expiry) values (?, ?, ?, ?, ?)')
      .run(receiptId, line.id, qty, l.lot ?? null, l.expiry ?? null).lastInsertRowid);
    // stock.receive requires a lot and an expiry; goods receipts must therefore carry both
    if (!l.lot || !l.expiry) throw new HttpError(400, 'lot_required', 'a receipt line needs a lot number and an expiry date');
    const stocked = receiveStock(db, { drugCode: line.item_code, units: qty, lot: l.lot, expiresOn: l.expiry,
      unitCostCents: l.unitCostCents ?? line.unit_cost_cents, reason: 'PO ' + po.number + ' receipt ' + receiptId, actorId });
    // the batch is the identity a supplier return is made against, so the receipt line records it
    db.prepare('update goods_receipt_line set batch_id = ? where id = ?').run(stocked.batchId ?? null, receiptLineId);
  }

  const status = deriveStatus(db, poId);
  audit(db, { actorId, action: 'po.receive', entity: 'purchase_order', entityId: poId,
    detail: { receiptId, lines: lines.length, status } });
  return { receiptId, status, order: getOrder(db, { poId }) };
});

export function listOrders(db, { status = null, limit = 100 } = {}) {
  const where = [], params = [];
  if (status) { where.push('p.status = ?'); params.push(status); }
  return db.prepare(`select p.*, s.name as supplier_name,
                            (select coalesce(sum(l.qty_ordered * l.unit_cost_cents), 0) from po_line l where l.po_id = p.id) total_cents
                     from purchase_order p join supplier s on s.id = p.supplier_id
                     ${where.length ? 'where ' + where.join(' and ') : ''}
                     order by p.created_at desc limit ?`).all(...params, limit);
}
