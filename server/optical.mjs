/**
 * Optical retail — prescriptions, measurements, orders, workshop and dispensing.
 *
 * The prescription is clinical and per eye; the order is commercial and priced from the existing
 * `price_item` tariffs. Nothing here re-implements billing: an order is invoiced through the billing
 * service and stores the invoice id, and dispensing is the point where the item leaves the shop.
 */

import { withTx } from '../db/tx.mjs';
import { HttpError } from './errors.mjs';
import { createInvoice } from './billing.mjs';
import { audit } from '../db/lib.mjs';

const clean = (v) => (typeof v === 'string' ? v.trim() : v);
const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new HttpError(400, 'invalid_number', 'optical values must be numbers');
  return n;
};

function record(db, { orderId, action, actorId = null, detail = null }) {
  db.prepare('insert into optical_order_event (order_id, action, actor_id, detail) values (?,?,?,?)')
    .run(Number(orderId), action, actorId, detail ? JSON.stringify(detail) : null);
}

/* ------------------------------------------------------------------ prescriptions */

export function createPrescription(db, { patientId, prescriberId = null, encounterId = null,
  notes = null, eyes = {}, actorId = null }) {
  if (!db.prepare('select 1 as x from patient where id = ?').get(Number(patientId))) {
    throw new HttpError(400, 'unknown_patient', 'no such patient');
  }
  const right = eyes.right ?? {};
  const left = eyes.left ?? {};
  for (const [side, eye] of [['right', right], ['left', left]]) {
    const axis = num(eye.axis);
    if (axis !== null && (!Number.isInteger(axis) || axis < 1 || axis > 180)) {
      throw new HttpError(400, 'invalid_axis', `${side} axis must be a whole number between 1 and 180`);
    }
    if (eye.cylinder != null && Number(eye.cylinder) !== 0 && axis === null) {
      throw new HttpError(400, 'axis_required', `${side} cylinder needs an axis`);
    }
    const pd = num(eye.pdMm);
    if (pd !== null && pd <= 0) throw new HttpError(400, 'invalid_pd', `${side} pupillary distance must be positive`);
  }
  if (right.sphere == null && left.sphere == null) {
    throw new HttpError(400, 'sphere_required', 'a prescription needs a sphere for at least one eye');
  }

  return withTx(db, () => {
    const info = db.prepare(`insert into optical_prescription (patient_id, prescriber_id, encounter_id, notes, created_by)
                             values (?,?,?,?,?)`)
      .run(Number(patientId), prescriberId ? Number(prescriberId) : null,
        encounterId ? Number(encounterId) : null, clean(notes) || null, actorId ?? null);
    const id = Number(info.lastInsertRowid);
    const stmt = db.prepare(`insert into optical_rx_eye (prescription_id, eye, sphere, cylinder, axis, add_power, prism, pd_mm)
                             values (?,?,?,?,?,?,?,?)`);
    for (const [side, eye] of [['right', right], ['left', left]]) {
      if (eye.sphere == null && eye.cylinder == null && eye.axis == null) continue;
      stmt.run(id, side, num(eye.sphere), num(eye.cylinder), num(eye.axis),
        num(eye.addPower), num(eye.prism), num(eye.pdMm));
    }
    audit(db, { actorId: actorId ?? null, action: 'optical.prescription.create', entity: 'optical_prescription', entityId: id,
      detail: { patientId: Number(patientId) } });
    return getPrescription(db, { id });
  });
}

export function getPrescription(db, { id }) {
  const rx = db.prepare(`select r.*, p.mrn, p.given_name || ' ' || p.family_name as patient_name,
                                u.display_name as prescriber_name
                         from optical_prescription r
                         join patient p on p.id = r.patient_id
                         left join app_user u on u.id = r.prescriber_id
                         where r.id = ?`).get(Number(id));
  if (!rx) throw new HttpError(404, 'prescription_not_found', 'no such prescription');
  rx.eyes = db.prepare('select * from optical_rx_eye where prescription_id = ? order by eye').all(Number(id));
  return rx;
}

export function listPrescriptions(db, { patientId = null, limit = 50 } = {}) {
  const where = patientId ? 'where r.patient_id = ?' : '';
  const params = patientId ? [Number(patientId)] : [];
  return db.prepare(`select r.*, p.mrn, p.given_name || ' ' || p.family_name as patient_name,
                            (select count(*) from optical_rx_eye e where e.prescription_id = r.id) as eyes
                     from optical_prescription r join patient p on p.id = r.patient_id
                     ${where} order by r.prescribed_at desc limit ?`)
    .all(...params, Math.min(Number(limit) || 50, 200));
}

/* ------------------------------------------------------------------ orders */

function priceFor(db, code) {
  if (!code) return 0;
  const item = db.prepare('select code, description, unit_cents, active from price_item where code = ?').get(String(code));
  if (!item) throw new HttpError(400, 'unknown_price_item', 'no such tariff: ' + code);
  if (!item.active) throw new HttpError(400, 'inactive_price_item', 'tariff is inactive: ' + code);
  return item.unit_cents;
}

export function createOrder(db, { patientId, prescriptionId = null, kind = 'spectacles', frameCode = null,
  lensCode = null, lensOption = null, quantity = 1, depositCents = 0, actorId = null }) {
  const k = clean(kind) || 'spectacles';
  if (!['spectacles', 'contact_lens', 'repair'].includes(k)) throw new HttpError(400, 'invalid_kind', 'unknown order kind');
  const qty = Number(quantity);
  if (!Number.isInteger(qty) || qty <= 0) throw new HttpError(400, 'invalid_quantity', 'quantity must be a positive whole number');
  if (!db.prepare('select 1 as x from patient where id = ?').get(Number(patientId))) {
    throw new HttpError(400, 'unknown_patient', 'no such patient');
  }
  if (prescriptionId) {
    const rx = db.prepare('select patient_id from optical_prescription where id = ?').get(Number(prescriptionId));
    if (!rx) throw new HttpError(400, 'unknown_prescription', 'no such prescription');
    if (rx.patient_id !== Number(patientId)) {
      throw new HttpError(400, 'prescription_mismatch', 'that prescription belongs to another patient');
    }
  }
  if ((k === 'spectacles' || k === 'contact_lens') && !frameCode && !lensCode) {
    throw new HttpError(400, 'item_required', 'an order needs a frame or a lens');
  }

  const total = (priceFor(db, frameCode) + priceFor(db, lensCode)) * qty;
  const deposit = Number(depositCents) || 0;
  if (deposit < 0) throw new HttpError(400, 'invalid_deposit', 'a deposit cannot be negative');
  if (deposit > total) throw new HttpError(400, 'deposit_exceeds_total', 'the deposit exceeds the order total');

  return withTx(db, () => {
    const info = db.prepare(`insert into optical_order
      (patient_id, prescription_id, kind, frame_code, lens_code, lens_option, quantity, status, total_cents, deposit_cents, created_by)
      values (?,?,?,?,?,?,?, 'ordered', ?,?,?)`)
      .run(Number(patientId), prescriptionId ? Number(prescriptionId) : null, k, clean(frameCode) || null,
        clean(lensCode) || null, clean(lensOption) || null, qty, total, deposit, actorId ?? null);
    const id = Number(info.lastInsertRowid);
    record(db, { orderId: id, action: 'created', actorId, detail: { kind: k, total } });
    if (deposit > 0) record(db, { orderId: id, action: 'note', actorId, detail: { deposit } });
    audit(db, { actorId: actorId ?? null, action: 'optical.order.create', entity: 'optical_order', entityId: id,
      detail: { patientId: Number(patientId), kind: k, totalCents: total } });
    return getOrder(db, { id });
  });
}

export function getOrder(db, { id }) {
  const order = db.prepare(`select o.*, p.mrn, p.given_name || ' ' || p.family_name as patient_name,
                                   f.description as frame_description, l.description as lens_description
                            from optical_order o
                            join patient p on p.id = o.patient_id
                            left join price_item f on f.code = o.frame_code
                            left join price_item l on l.code = o.lens_code
                            where o.id = ?`).get(Number(id));
  if (!order) throw new HttpError(404, 'order_not_found', 'no such optical order');
  order.history = db.prepare(`select e.id, e.at, e.action, e.detail, u.display_name as actor
                              from optical_order_event e left join app_user u on u.id = e.actor_id
                              where e.order_id = ? order by e.id`).all(Number(id));
  if (order.prescription_id) order.prescription = getPrescription(db, { id: order.prescription_id });
  return order;
}

export function listOrders(db, { status = null, patientId = null, limit = 100 } = {}) {
  const where = [];
  const params = [];
  if (status === 'open') where.push("o.status in ('ordered','in_workshop','ready')");
  else if (status) { where.push('o.status = ?'); params.push(status); }
  if (patientId) { where.push('o.patient_id = ?'); params.push(Number(patientId)); }
  return db.prepare(`select o.*, p.mrn, p.given_name || ' ' || p.family_name as patient_name
                     from optical_order o join patient p on p.id = o.patient_id
                     ${where.length ? 'where ' + where.join(' and ') : ''}
                     order by o.created_at desc, o.id desc limit ?`)
    .all(...params, Math.min(Number(limit) || 100, 300));
}

const ALLOWED = {
  ordered: ['in_workshop', 'cancelled'],
  in_workshop: ['ready', 'cancelled'],
  ready: ['dispensed', 'cancelled'],
  dispensed: [],
  cancelled: [],
};

export function advanceOrder(db, { id, to, actorId = null, reason = null }) {
  const target = clean(to);
  return withTx(db, () => {
    const order = db.prepare('select * from optical_order where id = ?').get(Number(id));
    if (!order) throw new HttpError(404, 'order_not_found', 'no such optical order');
    const allowed = ALLOWED[order.status] ?? [];
    if (!allowed.includes(target)) {
      throw new HttpError(409, 'invalid_transition', `cannot go from ${order.status} to ${target}`);
    }
    if (target === 'cancelled' && !clean(reason)) {
      throw new HttpError(400, 'reason_required', 'a cancellation needs a reason');
    }
    const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
    if (target === 'ready') {
      db.prepare(`update optical_order set status = 'ready', ready_at = ${now}, updated_at = ${now} where id = ?`).run(Number(id));
      record(db, { orderId: id, action: 'ready', actorId });
    } else if (target === 'dispensed') {
      // dispensing is the point of no return: it names who handed the item over
      db.prepare(`update optical_order set status = 'dispensed', dispensed_at = ${now}, dispensed_by = ?, updated_at = ${now} where id = ?`)
        .run(actorId ?? null, Number(id));
      record(db, { orderId: id, action: 'dispensed', actorId });
    } else if (target === 'cancelled') {
      db.prepare(`update optical_order set status = 'cancelled', cancel_reason = ?, updated_at = ${now} where id = ?`)
        .run(clean(reason), Number(id));
      record(db, { orderId: id, action: 'cancelled', actorId, detail: { reason: clean(reason) } });
    } else {
      db.prepare(`update optical_order set status = ?, updated_at = ${now} where id = ?`).run(target, Number(id));
      record(db, { orderId: id, action: 'workshop', actorId, detail: { to: target } });
    }
    audit(db, { actorId: actorId ?? null, action: 'optical.order.advance', entity: 'optical_order', entityId: Number(id),
      detail: { from: order.status, to: target, reason: clean(reason) || null } });
    return getOrder(db, { id });
  });
}

/**
 * Invoice an optical order through the existing billing service and remember the invoice, so the shop
 * never keeps a second set of books.
 */
export function invoiceOrder(db, { id, actorId = null, priceOverrides = null }) {
  return withTx(db, () => {
    const order = db.prepare('select * from optical_order where id = ?').get(Number(id));
    if (!order) throw new HttpError(404, 'order_not_found', 'no such optical order');
    if (order.invoice_id) throw new HttpError(409, 'already_invoiced', 'that order already carries invoice ' + order.invoice_id);
    if (order.status === 'cancelled') throw new HttpError(409, 'cancelled_order', 'a cancelled order cannot be invoiced');

    const lines = [];
    if (order.frame_code) lines.push({ priceCode: order.frame_code, qty: order.quantity });
    if (order.lens_code) lines.push({ priceCode: order.lens_code, qty: order.quantity });
    if (!lines.length) throw new HttpError(400, 'nothing_to_invoice', 'this order has no priced items');

    const invoice = createInvoice(db, {
      patientId: order.patient_id, encounterId: null, lines, actorId,
    });
    db.prepare("update optical_order set invoice_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') where id = ?")
      .run(invoice.id, Number(id));
    record(db, { orderId: id, action: 'invoiced', actorId, detail: { invoiceId: invoice.id } });
    audit(db, { actorId: actorId ?? null, action: 'optical.order.invoice', entity: 'optical_order', entityId: Number(id),
      detail: { invoiceId: invoice.id } });
    return getOrder(db, { id });
  });
}
