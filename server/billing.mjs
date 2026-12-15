/**
 * Billing: invoices, lines, payments.
 *
 * Every mutation is a single guarded statement or an explicit transaction, so the guarantees hold
 * when several processes write to the same database file at once. Nothing is computed from a
 * client-supplied total: totals are always re-derived from the lines.
 */

import { audit, now } from '../db/lib.mjs';
import { HttpError } from './errors.mjs';
import { withTx } from '../db/tx.mjs';
import { syncLedger } from './gl-sync.mjs';
import { hit } from './failpoint.mjs';
import { depositPatientPayment } from './banking.mjs';
import { can } from './auth.mjs';

const label = (db, id) => (id == null ? 'system'
  : db.prepare('select display_name from app_user where id = ?').get(id)?.display_name ?? 'system');

const MONEY = (cents) => (cents / 100).toFixed(2);

/* ------------------------------------------------------------------ helpers */

function nextNumber(db, day) {
  // One statement: atomic across processes. A read-then-update would hand the same number to two
  // writers the moment two processes start an invoice at the same instant.
  //
  // The retry loop matters for imported or seeded invoices: those numbers were written outside
  // this sequence, so the first candidates can collide. The sequence stays the authority; the
  // unique index stays the last line of defence.
  for (let attempt = 0; attempt < 50; attempt++) {
    const row = db.prepare(`insert into invoice_sequence(day, seq) values (?, 1)
                            on conflict(day) do update set seq = seq + 1
                            returning seq`).get(day);
    const candidate = `INV-${day}-${String(row.seq).padStart(5, '0')}`;
    if (!db.prepare('select 1 as x from invoice where number = ?').get(candidate)) return candidate;
  }
  throw new HttpError(503, 'numbering_exhausted', 'Could not allocate an invoice number; the sequence is out of step with existing invoices.');
}

function lineAmount(qty, unitCents) {
  return Number(qty) * Number(unitCents);
}

/**
 * Resolve a line the same way wherever it is added: a tariff code supplies the price and the
 * description, an explicit unit price wins over the tariff, and a discount can never exceed the
 * line. Returns integers only — money is cents.
 */
function resolveLine(db, line) {
  const qty = Number(line.qty ?? 1);
  let unit = line.unitCents == null ? null : Number(line.unitCents);
  let text = line.description ?? null;
  let priceCode = line.priceCode == null ? null : String(line.priceCode);

  if (priceCode) {
    const tariff = db.prepare('select * from price_item where code = ? and active = 1').get(priceCode);
    if (!tariff) throw new HttpError(400, 'unknown_tariff', `"${priceCode}" is not on the price list.`);
    if (unit == null) unit = tariff.unit_cents;
    if (text == null) text = tariff.description;
  }
  if (unit == null) throw new HttpError(400, 'missing_price', 'A line needs a tariff code or a unit price.');

  const discount = Number(line.discountCents ?? 0);
  if (!Number.isInteger(qty) || qty <= 0) throw new HttpError(400, 'bad_qty', 'Quantity must be a positive integer.');
  if (!Number.isInteger(unit) || unit < 0) throw new HttpError(400, 'bad_price', 'Unit price must be integer cents ≥ 0.');
  if (!Number.isInteger(discount) || discount < 0) throw new HttpError(400, 'bad_discount', 'Discount must be integer cents ≥ 0.');
  if (discount > qty * unit) throw new HttpError(400, 'discount_too_large', 'The discount cannot exceed the line amount.');

  return { qty, unit, discount, text: String(text ?? 'Item'), priceCode, amount: qty * unit - discount };
}

export function priceOverrideThresholdCents(env = process.env) {
  const n = Number(env.VH_PRICE_OVERRIDE_THRESHOLD_CENTS ?? 1000000);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 1000000;
}

/** Is this add-line price different from the tariff (or a manual price)? How large is the exposure? */
export function inspectPriceOverride(db, { priceCode = null, unitCents = null, qty = 1 }) {
  if (unitCents == null) return { isOverride: false, exposureCents: 0, tariffCents: null };
  const unit = Number(unitCents);
  const q = Math.max(1, Number(qty) || 1);
  let tariffCents = null;
  if (priceCode) {
    const t = db.prepare('select unit_cents from price_item where code = ?').get(String(priceCode));
    if (t) tariffCents = t.unit_cents;
  }
  if (tariffCents != null && unit === tariffCents) return { isOverride: false, exposureCents: 0, tariffCents };
  const per = tariffCents != null ? Math.abs(unit - tariffCents) : unit;
  return { isOverride: true, exposureCents: per * q, tariffCents };
}

function enforcePriceOverride(db, { actorId, info, approvedOverrideRequestId = null }) {
  if (!info.isOverride) return info;
  const user = actorId == null ? null : db.prepare('select * from app_user where id = ?').get(actorId);
  if (!user || !can(user, 'price.override')) {
    throw new HttpError(403, 'price_override_forbidden', 'Changing a unit price requires the price.override permission.');
  }
  const thresholdCents = priceOverrideThresholdCents();
  if (info.exposureCents > thresholdCents && !approvedOverrideRequestId) {
    throw new HttpError(428, 'price_override_approval_required',
      'This price override exceeds the approval threshold and needs a second approver.',
      { exposureCents: info.exposureCents, thresholdCents });
  }
  if (approvedOverrideRequestId != null) {
    const req = db.prepare('select * from price_override_request where id = ?').get(Number(approvedOverrideRequestId));
    if (!req || req.status !== 'approved') {
      throw new HttpError(409, 'override_not_approved', 'The referenced price-override approval does not exist or is not approved.');
    }
  }
  return { ...info, thresholdCents, approvedOverrideRequestId };
}

function recomputeTotals(db, invoiceId) {
  const { total } = db.prepare('select coalesce(sum(amount_cents), 0) as total from invoice_line where invoice_id = ?')
    .get(invoiceId);
  const { paid } = db.prepare('select coalesce(sum(amount_cents), 0) as paid from payment where invoice_id = ?')
    .get(invoiceId);
  const status = db.prepare('select status from invoice where id = ?').get(invoiceId).status;
  if (paid > total) {
    // Should be unreachable once guardPaid() is in the way; failing loudly beats writing an
    // invoice whose paid amount exceeds its total.
    throw new HttpError(409, 'below_paid_amount', `Invoice ${invoiceId} would have paid ${MONEY(paid)} against a total of ${MONEY(total)}.`,
      { paidCents: paid, totalCents: total });
  }
  const next = status === 'void' ? 'void' : (paid >= total && total > 0 ? 'paid' : 'open');
  db.prepare(`update invoice set total_cents = ?, paid_cents = ?, status = ?, updated_at = ? where id = ?`)
    .run(total, paid, next, now(), invoiceId);
  return { total, paid, status: next };
}

function requireOpen(db, invoiceId) {
  const inv = db.prepare('select * from invoice where id = ?').get(invoiceId);
  if (!inv) throw new HttpError(404, 'invoice_not_found', 'No such invoice.');
  if (inv.status === 'void') throw new HttpError(409, 'invoice_void', 'This invoice is void.');
  if (inv.status === 'paid') throw new HttpError(409, 'invoice_paid', 'This invoice is already paid in full.');
  return inv;
}

/* ------------------------------------------------------------------ invoices */

export function createInvoice(db, { patientId, encounterId = null, actorId, lines = [], internalPricing = false }) {
  const patient = db.prepare('select id from patient where id = ? and deleted_at is null').get(patientId);
  if (!patient) throw new HttpError(404, 'patient_not_found', 'No such patient.');
  if (encounterId != null) {
    const enc = db.prepare('select id, patient_id from encounter where id = ?').get(encounterId);
    if (!enc) throw new HttpError(404, 'encounter_not_found', 'No such encounter.');
    if (enc.patient_id !== patientId) throw new HttpError(400, 'encounter_mismatch', 'That encounter belongs to another patient.');
  }

  // Number allocation, header, every line, the totals and the audit row are one unit: a failure
  // halfway leaves no invoice, no orphaned lines and no burned number.
  const id = withTx(db, () => {
    const day = now().slice(0, 10).replaceAll('-', '');
    const number = nextNumber(db, day);
    const res = db.prepare(`insert into invoice(number, patient_id, encounter_id, created_by)
                            values (?,?,?,?)`).run(number, patientId, encounterId, actorId);
    const newId = Number(res.lastInsertRowid);
    for (const line of lines) {
      const r = resolveLine(db, line);
      const override = internalPricing ? { isOverride: false } : enforcePriceOverride(db, { actorId, info: inspectPriceOverride(db, { priceCode: r.priceCode, unitCents: r.unit, qty: r.qty }) });
      const lineRes = db.prepare(`insert into invoice_line(invoice_id, kind, ref_id, description, qty, unit_cents, amount_cents, price_code, discount_cents)
                  values (?,?,?,?,?,?,?,?,?)`)
        .run(newId, line.kind ?? 'service', line.refId ?? null, r.text, r.qty, r.unit, r.amount, r.priceCode, r.discount);
      if (override.isOverride) {
        audit(db, {
          actorId, actorLabel: label(db, actorId), action: 'price.override.use', entity: 'invoice', entityId: newId,
          detail: { lineId: Number(lineRes.lastInsertRowid), description: r.text, priceCode: r.priceCode, unitCents: r.unit,
            tariffCents: override.tariffCents, exposureCents: override.exposureCents, thresholdCents: override.thresholdCents,
            approvedRequestId: override.approvedOverrideRequestId ?? null },
        });
      }
    }
    hit('invoice.create.after_lines');
    const totals = recomputeTotals(db, newId);
    audit(db, {
      actorId, actorLabel: label(db, actorId), action: 'invoice.create', entity: 'invoice', entityId: newId,
      detail: { number, patientId, encounterId, lines: lines.length, total: MONEY(totals.total) },
    });
    return newId;
  });
  return getInvoice(db, id);
}

export function getInvoice(db, id) {
  const inv = db.prepare(`select i.*, p.mrn, (p.given_name || ' ' || p.family_name) as patient_name,
                                 u.display_name as created_by_name, v.display_name as voided_by_name
                          from invoice i
                          join patient p on p.id = i.patient_id
                          left join app_user u on u.id = i.created_by
                          left join app_user v on v.id = i.voided_by
                          where i.id = ?`).get(id);
  if (!inv) throw new HttpError(404, 'invoice_not_found', 'No such invoice.');
  inv.lines = db.prepare('select * from invoice_line where invoice_id = ? order by id').all(id);
  inv.payments = db.prepare(`select p.*, u.display_name as taken_by_name from payment p
                             left join app_user u on u.id = p.taken_by
                             where p.invoice_id = ? order by p.id`).all(id);
  inv.balance_cents = inv.total_cents - inv.paid_cents;
  return inv;
}

export function listInvoices(db, { patientId = null, encounterId = null, limit = 50 }) {
  const where = [];
  const args = [];
  if (patientId != null) { where.push('i.patient_id = ?'); args.push(patientId); }
  if (encounterId != null) { where.push('i.encounter_id = ?'); args.push(encounterId); }
  const sql = `select i.id, i.number, i.status, i.total_cents, i.paid_cents, i.version, i.created_at,
                      i.encounter_id, (select count(*) from invoice_line l where l.invoice_id = i.id) as lines
               from invoice i ${where.length ? 'where ' + where.join(' and ') : ''}
               order by i.id desc limit ?`;
  return db.prepare(sql).all(...args, limit);
}

/* ------------------------------------------------------------------ lines */

function applyVersion(db, invoiceId, expectedVersion) {
  const res = db.prepare(`update invoice set version = version + 1, updated_at = ? where id = ? and version = ?`)
    .run(now(), invoiceId, Number(expectedVersion));
  if (res.changes === 0) {
    const current = db.prepare('select version from invoice where id = ?').get(invoiceId);
    throw new HttpError(409, 'stale_version',
      `Someone else changed this invoice (you have v${expectedVersion}, it is v${current?.version}). Reload and reapply.`,
      { expectedVersion, currentVersion: current?.version ?? null });
  }
}

/** Refuse a change that would drop the total below money already taken. */
function guardPaid(db, invoiceId, prospectiveTotal) {
  const inv = db.prepare('select paid_cents, number from invoice where id = ?').get(invoiceId);
  if (inv && prospectiveTotal < inv.paid_cents) {
    throw new HttpError(409, 'below_paid_amount',
      `That would leave the total (${MONEY(prospectiveTotal)}) below the ${MONEY(inv.paid_cents)} already paid on ${inv.number}. Reverse the payment first.`,
      { paidCents: inv.paid_cents, prospectiveTotalCents: prospectiveTotal });
  }
}

export function addLine(db, { invoiceId, kind = 'service', refId = null, description = null, qty = 1, unitCents = null, priceCode = null, discountCents = 0, expectedVersion, actorId, approvedOverrideRequestId = null, internalPricing = false }) {
  const inv = requireOpen(db, invoiceId);
  if (!['order', 'drug', 'service'].includes(kind)) throw new HttpError(400, 'bad_kind', 'Unknown line kind.');
  const r = resolveLine(db, { qty, unitCents, description, priceCode, discountCents });
  const override = internalPricing ? { isOverride: false } : enforcePriceOverride(db, { actorId, info: inspectPriceOverride(db, { priceCode: r.priceCode, unitCents: r.unit, qty: r.qty }), approvedOverrideRequestId });

  return withTx(db, () => {
    const lineRes = db.prepare(`insert into invoice_line(invoice_id, kind, ref_id, description, qty, unit_cents, amount_cents, price_code, discount_cents)
                values (?,?,?,?,?,?,?,?,?)`)
      .run(invoiceId, kind, refId, r.text, r.qty, r.unit, r.amount, r.priceCode, r.discount);
    applyVersion(db, invoiceId, expectedVersion ?? inv.version);
    hit('invoice.line_add.after_insert');
    const totals = recomputeTotals(db, invoiceId);
    audit(db, {
      actorId, actorLabel: label(db, actorId), action: 'invoice.line_add', entity: 'invoice', entityId: invoiceId,
      detail: { description: r.text, qty: r.qty, unitCents: r.unit, discountCents: r.discount, total: MONEY(totals.total) },
    });
    if (override.isOverride) {
      audit(db, {
        actorId, actorLabel: label(db, actorId), action: 'price.override.use', entity: 'invoice', entityId: invoiceId,
        detail: { lineId: Number(lineRes.lastInsertRowid), description: r.text, priceCode: r.priceCode, unitCents: r.unit,
          tariffCents: override.tariffCents, exposureCents: override.exposureCents, thresholdCents: override.thresholdCents,
          approvedRequestId: override.approvedOverrideRequestId ?? null },
      });
    }
    return getInvoice(db, invoiceId);
  });
}

export function updateLine(db, { invoiceId, lineId, qty, unitCents, expectedVersion, actorId, approvedOverrideRequestId = null }) {
  requireOpen(db, invoiceId);
  const line = db.prepare('select * from invoice_line where id = ? and invoice_id = ?').get(lineId, invoiceId);
  if (!line) throw new HttpError(404, 'line_not_found', 'No such line on that invoice.');

  const q = qty == null ? line.qty : Number(qty);
  const unit = unitCents == null ? line.unit_cents : Number(unitCents);
  if (!Number.isInteger(q) || q <= 0) throw new HttpError(400, 'bad_qty', 'Quantity must be a positive integer.');
  if (!Number.isInteger(unit) || unit < 0) throw new HttpError(400, 'bad_price', 'Unit price must be integer cents ≥ 0.');

  let override = { isOverride: false };
  if (unitCents != null && unit !== line.unit_cents) {
    const tariff = line.price_code ? db.prepare('select unit_cents from price_item where code = ?').get(line.price_code) : null;
    const per = tariff ? Math.abs(unit - tariff.unit_cents) : Math.abs(unit - line.unit_cents);
    override = enforcePriceOverride(db, {
      actorId,
      info: { isOverride: per !== 0 || !tariff, exposureCents: per * q, tariffCents: tariff ? tariff.unit_cents : null },
      approvedOverrideRequestId,
    });
  }

  return withTx(db, () => {
    const { others } = db.prepare('select coalesce(sum(amount_cents), 0) as others from invoice_line where invoice_id = ? and id <> ?')
      .get(invoiceId, lineId);
    guardPaid(db, invoiceId, others + lineAmount(q, unit));
    db.prepare('update invoice_line set qty = ?, unit_cents = ?, amount_cents = ? where id = ?')
      .run(q, unit, lineAmount(q, unit), lineId);
    applyVersion(db, invoiceId, expectedVersion ?? null);
    hit('invoice.line_update.after_update');
    const totals = recomputeTotals(db, invoiceId);
    audit(db, {
      actorId, actorLabel: label(db, actorId), action: 'invoice.line_update', entity: 'invoice', entityId: invoiceId,
      detail: { lineId, from: { qty: line.qty, unitCents: line.unit_cents }, to: { qty: q, unitCents: unit }, total: MONEY(totals.total) },
    });
    if (override.isOverride) {
      audit(db, {
        actorId, actorLabel: label(db, actorId), action: 'price.override.use', entity: 'invoice', entityId: invoiceId,
        detail: { lineId, fromUnitCents: line.unit_cents, unitCents: unit, qty: q, exposureCents: override.exposureCents,
          thresholdCents: override.thresholdCents, approvedRequestId: override.approvedOverrideRequestId ?? null },
      });
    }
    return getInvoice(db, invoiceId);
  });
}

/* ----------------------------------------------------- price-override approval */

export function requestPriceOverride(db, { invoiceId, lineId = null, kind = 'add_line', description = null, qty = 1, unitCents = null, priceCode = null, discountCents = 0, reason = null, actorId }) {
  requireOpen(db, invoiceId);
  const user = actorId == null ? null : db.prepare('select * from app_user where id = ?').get(actorId);
  if (!user || !can(user, 'price.override')) {
    throw new HttpError(403, 'price_override_forbidden', 'Requesting a price override requires the price.override permission.');
  }
  const clean = typeof reason === 'string' ? reason.trim() : '';
  if (clean.length < 3) throw new HttpError(400, 'reason_required', 'A reason is required for a price-override approval request.');
  let payload;
  let exposureCents;
  if (kind === 'add_line') {
    const r = resolveLine(db, { qty, unitCents, description, priceCode, discountCents });
    const info = inspectPriceOverride(db, { priceCode: r.priceCode, unitCents: r.unit, qty: r.qty });
    if (!info.isOverride) throw new HttpError(400, 'not_an_override', 'This price matches the tariff; no override approval is needed.');
    payload = { kind: 'service', description: r.text, qty: r.qty, unitCents: r.unit, priceCode: r.priceCode, discountCents: r.discount };
    exposureCents = info.exposureCents;
  } else if (kind === 'update_line') {
    if (lineId == null) throw new HttpError(400, 'line_required', 'lineId is required for a line update override.');
    const line = db.prepare('select * from invoice_line where id = ? and invoice_id = ?').get(Number(lineId), invoiceId);
    if (!line) throw new HttpError(404, 'line_not_found', 'No such line on that invoice.');
    const unit = unitCents == null ? line.unit_cents : Number(unitCents);
    const q = qty == null ? line.qty : Number(qty);
    if (!Number.isInteger(unit) || unit < 0) throw new HttpError(400, 'bad_price', 'Unit price must be integer cents ≥ 0.');
    if (!Number.isInteger(q) || q <= 0) throw new HttpError(400, 'bad_qty', 'Quantity must be a positive integer.');
    const tariff = line.price_code ? db.prepare('select unit_cents from price_item where code = ?').get(line.price_code) : null;
    const per = tariff ? Math.abs(unit - tariff.unit_cents) : Math.abs(unit - line.unit_cents);
    payload = { lineId: Number(lineId), qty: q, unitCents: unit };
    exposureCents = per * q;
    if (unit === line.unit_cents && per === 0) throw new HttpError(400, 'not_an_override', 'This price is unchanged.');
  } else {
    throw new HttpError(400, 'bad_kind', 'Unknown override request kind.');
  }
  const thresholdCents = priceOverrideThresholdCents();
  if (exposureCents <= thresholdCents) {
    throw new HttpError(400, 'approval_not_required', `This override is within the approval threshold (${MONEY(thresholdCents)}); it can be applied directly with price.override.`);
  }
  return withTx(db, () => {
    const nowIso = now();
    const res = db.prepare(`insert into price_override_request(invoice_id, line_id, kind, payload_json, exposure_cents, threshold_cents, reason, requested_by, requested_at)
                            values (?,?,?,?,?,?,?,?,?)`)
      .run(invoiceId, lineId ?? null, kind, JSON.stringify(payload), exposureCents, thresholdCents, clean, actorId, nowIso);
    const id = Number(res.lastInsertRowid);
    audit(db, {
      actorId, actorLabel: label(db, actorId), action: 'price.override.request', entity: 'price_override_request', entityId: id,
      detail: { invoiceId, lineId: lineId ?? null, kind, exposureCents, thresholdCents, reason: clean },
    });
    return db.prepare('select * from price_override_request where id = ?').get(id);
  });
}

export function decidePriceOverride(db, { requestId, decision, note = null, actorId }) {
  const req = db.prepare('select * from price_override_request where id = ?').get(Number(requestId));
  if (!req) throw new HttpError(404, 'override_not_found', 'No such price-override request.');
  if (req.status !== 'pending') throw new HttpError(409, 'override_already_decided', `This request is already ${req.status}.`);
  const cleanNote = typeof note === 'string' ? note.trim().slice(0, 500) : null;
  if (!['approve', 'reject'].includes(decision)) throw new HttpError(400, 'bad_decision', 'Decision must be approve or reject.');
  if (Number(actorId) === req.requested_by) {
    throw new HttpError(409, 'second_approver_required', 'The approver must be a different person from the requester.');
  }
  const approver = actorId == null ? null : db.prepare('select * from app_user where id = ?').get(actorId);
  if (!approver || !can(approver, 'price.override.approve')) {
    throw new HttpError(403, 'forbidden', 'Deciding a price-override request requires price.override.approve.');
  }
  return withTx(db, () => {
    const nowIso = now();
    if (decision === 'reject') {
      db.prepare("update price_override_request set status = 'rejected', decided_by = ?, decided_at = ?, decision_note = ? where id = ?")
        .run(actorId, nowIso, cleanNote, req.id);
      audit(db, {
        actorId, actorLabel: label(db, actorId), action: 'price.override.reject', entity: 'price_override_request', entityId: req.id,
        detail: { invoiceId: req.invoice_id, exposureCents: req.exposure_cents, note: cleanNote },
      });
      return { request: db.prepare('select * from price_override_request where id = ?').get(req.id) };
    }
    const payload = JSON.parse(req.payload_json);
    // The approver becomes the actor of the applied line change; the approval row is marked
    // approved first so enforcePriceOverride's check passes inside the same transaction.
    db.prepare("update price_override_request set status = 'approved', decided_by = ?, decided_at = ?, decision_note = ? where id = ?")
      .run(actorId, nowIso, cleanNote, req.id);
    let invoice;
    if (req.kind === 'add_line') {
      invoice = addLine(db, { invoiceId: req.invoice_id, ...payload, actorId, approvedOverrideRequestId: req.id });
    } else {
      invoice = updateLine(db, { invoiceId: req.invoice_id, lineId: payload.lineId, qty: payload.qty, unitCents: payload.unitCents, actorId, approvedOverrideRequestId: req.id });
    }
    audit(db, {
      actorId, actorLabel: label(db, actorId), action: 'price.override.approve', entity: 'price_override_request', entityId: req.id,
      detail: { invoiceId: req.invoice_id, kind: req.kind, exposureCents: req.exposure_cents, requestedBy: req.requested_by, note: cleanNote },
    });
    return { request: db.prepare('select * from price_override_request where id = ?').get(req.id), invoice };
  });
}

export function removeLine(db, { invoiceId, lineId, expectedVersion, actorId }) {
  const inv = requireOpen(db, invoiceId);
  return withTx(db, () => {
    // Concurrency contract first: a writer holding a stale version is told so, instead of being
    // told "no such line" just because another writer already deleted it.
    applyVersion(db, invoiceId, expectedVersion ?? inv.version);
    const line = db.prepare('select * from invoice_line where id = ? and invoice_id = ?').get(lineId, invoiceId);
    if (!line) throw new HttpError(404, 'line_not_found', 'No such line on that invoice.');
    const { others } = db.prepare('select coalesce(sum(amount_cents), 0) as others from invoice_line where invoice_id = ? and id <> ?')
      .get(invoiceId, lineId);
    guardPaid(db, invoiceId, others);
    db.prepare('delete from invoice_line where id = ?').run(lineId);
    hit('invoice.line_remove.after_delete');
    const totals = recomputeTotals(db, invoiceId);
    audit(db, {
      actorId, actorLabel: label(db, actorId), action: 'invoice.line_remove', entity: 'invoice', entityId: invoiceId,
      detail: { lineId, description: line.description, amount: MONEY(line.amount_cents), total: MONEY(totals.total) },
    });
    return getInvoice(db, invoiceId);
  });
}

/* ------------------------------------------------------------------ payments */

export function takePayment(db, { invoiceId, amountCents, method = 'cash', note = null, actorId, idempotencyKey = null, shiftId = null }) {
  let unbanked = null;
  let deposit = null;
  if (idempotencyKey == null || String(idempotencyKey).trim() === '') {
    throw new HttpError(400, 'idempotency_key_required', 'Taking a payment requires an idempotencyKey so a retry cannot take the money twice.');
  }
  const inv = db.prepare('select * from invoice where id = ?').get(invoiceId);
  if (!inv) throw new HttpError(404, 'invoice_not_found', 'No such invoice.');
  if (!['cash', 'card', 'transfer', 'insurance'].includes(method)) throw new HttpError(400, 'bad_method', 'Unknown payment method.');

  const amount = Number(amountCents);
  if (!Number.isInteger(amount) || amount <= 0) throw new HttpError(400, 'bad_amount', 'Payment must be positive integer cents.');

  // A retried request must return the payment it already made, not take the money again — even
  // when the first call made the invoice fully paid. The unique index is the real guard; this
  // lookup just avoids the round trip in the common case.
  {
    const existing = db.prepare('select * from payment where invoice_id = ? and idempotency_key = ?').get(invoiceId, String(idempotencyKey));
    if (existing) {
      // the same key with a different payload is a client error, not a replay: replaying it would take
      // money that the caller did not ask for, or acknowledge money that was never taken
      if (existing.amount_cents !== amount || existing.method !== method) {
        throw new HttpError(409, 'idempotency_conflict',
          `key was already used for ${existing.amount_cents} cents (${existing.method}) on this invoice`);
      }
      return { ...getInvoice(db, invoiceId), idempotentReplay: true, paymentId: existing.id };
    }
  }
  if (inv.status === 'void') throw new HttpError(409, 'invoice_void', 'This invoice is void.');
  if (inv.status === 'paid') throw new HttpError(409, 'invoice_paid', 'This invoice is already paid in full.');

  // The overpayment guard lives in the WHERE clause: two payments arriving together cannot both
  // pass a read-then-check, but only one can satisfy `paid_cents + amount <= total_cents` at the
  // moment it writes.
  const changed = (() => {
   try {
    return withTx(db, () => {
    const updated = db.prepare(`update invoice
                          set paid_cents = paid_cents + ?, updated_at = ?
                          where id = ? and status = 'open' and paid_cents + ? <= total_cents`)
      .run(amount, now(), invoiceId, amount).changes;
    if (!updated) return 0;
    const inserted = db.prepare(`insert into payment(invoice_id, amount_cents, method, taken_by, note, idempotency_key, shift_id)
                values (?,?,?,?,?,?,?)`)
      .run(invoiceId, amount, method, actorId, note,
        idempotencyKey == null ? null : String(idempotencyKey), shiftId == null ? null : Number(shiftId));
    hit('payment.take.after_insert');

    // the money is banked as part of taking it: a payment that exists but never reached an account would
    // make the day's takings and the bank statement disagree, and this is the only place that can prevent it
    try {
      deposit = depositPatientPayment(db, { paymentId: Number(inserted.lastInsertRowid), actorId });
    } catch (err) {
      if (err?.code !== 'no_deposit_account') throw err;
      // no cash desk open yet: the payment stands, and the gap is reported rather than hidden
      deposit = null;
      unbanked = err.message;
    }
    const { paid, total } = db.prepare('select paid_cents as paid, total_cents as total from invoice where id = ?').get(invoiceId);
    db.prepare(`update invoice set status = case when ? >= ? and ? > 0 then 'paid' else status end where id = ?`)
      .run(paid, total, total, invoiceId);
    audit(db, {
      actorId, actorLabel: label(db, actorId), action: 'payment.take', entity: 'invoice', entityId: invoiceId,
      detail: { amount: MONEY(amount), method },
    });
    // the ledger posting is part of taking the money: if it cannot be posted, the payment does not stand
    syncLedger(db);
    return updated;
   });
   } catch (err) {
    // Two identical requests raced: the loser's insert hit the unique index. Return the winner.
    if (idempotencyKey && /UNIQUE constraint failed: payment/.test(err.message)) {
      const existing = db.prepare('select * from payment where invoice_id = ? and idempotency_key = ?').get(invoiceId, String(idempotencyKey));
      if (existing) return { ...getInvoice(db, invoiceId), idempotentReplay: true, paymentId: existing.id };
    }
    throw err;
   }
  })();

  if (!changed) {
    const fresh = db.prepare('select total_cents, paid_cents from invoice where id = ?').get(invoiceId);
    throw new HttpError(409, 'payment_exceeds_balance',
      `Payment of ${MONEY(amount)} exceeds the outstanding ${MONEY(fresh.total_cents - fresh.paid_cents)}.`,
      { balanceCents: fresh.total_cents - fresh.paid_cents });
  }

  const invoice = getInvoice(db, invoiceId);
  return { ...invoice, deposit: deposit ?? null, ...(unbanked ? { unbanked_reason: unbanked } : {}) };
}

/* ------------------------------------------------------------------ void */

export function voidInvoice(db, { invoiceId, reason, actorId }) {
  const inv = db.prepare('select * from invoice where id = ?').get(invoiceId);
  if (!inv) throw new HttpError(404, 'invoice_not_found', 'No such invoice.');
  if (!reason || !String(reason).trim()) throw new HttpError(400, 'reason_required', 'Voiding an invoice needs a reason.');
  if (inv.status === 'void') throw new HttpError(409, 'already_void', 'That invoice is already void.');
  if (inv.paid_cents > 0) throw new HttpError(409, 'has_payments', 'Reverse the payments before voiding.');

  return withTx(db, () => {
    const res = db.prepare(`update invoice set status = 'void', voided_by = ?, void_reason = ?,
                                   version = version + 1, updated_at = ?
                            where id = ? and status <> 'void'`)
      .run(actorId, String(reason).trim(), now(), invoiceId);
    if (res.changes === 0) throw new HttpError(409, 'already_void', 'That invoice is already void.');
    hit('invoice.void.after_update');
    audit(db, {
      actorId, actorLabel: label(db, actorId), action: 'invoice.void', entity: 'invoice', entityId: invoiceId,
      detail: { reason: String(reason).trim(), total: MONEY(inv.total_cents) },
    });
    return getInvoice(db, invoiceId);
  });
}



/**
 * Adjust the charge for a partially returned dispense: the invoice line for that dispensing transaction is
 * reduced to the units actually kept, so the patient is billed for what they still have.
 */
export function adjustChargeForReturn(db, { dispenseId, returnedUnits, actorId = null }) {
  return withTx(db, () => {
    const line = db.prepare("select * from invoice_line where kind = 'drug' and ref_id = ? order by id desc limit 1")
      .get(Number(dispenseId));
    if (!line) return { adjusted: false, reason: 'nothing charged for that dispense' };
    const rx = db.prepare('select prescription_id, units from prescription_dispense where id = ?').get(Number(dispenseId));
    const kept = Math.max(0, (rx?.units ?? 0) - Number(returnedUnits));
    if (kept === line.qty) return { adjusted: false, reason: 'already reflects the return' };
    const inv = db.prepare('select * from invoice where id = ?').get(line.invoice_id);
    if (!inv || inv.status === 'void') return { adjusted: false, reason: 'invoice is closed' };
    if (kept === 0) {
      removeLine(db, { invoiceId: line.invoice_id, lineId: line.id, expectedVersion: inv.version, actorId });
    } else {
      updateLine(db, { invoiceId: line.invoice_id, lineId: line.id, qty: kept, unitCents: line.unit_cents,
        expectedVersion: inv.version, actorId });
    }
    audit(db, { actorId, actorLabel: label(db, actorId), action: 'billing.return_adjustment',
      entity: 'invoice', entityId: line.invoice_id,
      detail: { dispenseId: Number(dispenseId), kept, returned: Number(returnedUnits) } });
    return { adjusted: true, kept, invoiceId: line.invoice_id };
  });
}

/**
 * Charge what was actually dispensed, once.
 *
 * The invoice is the only place money is recognised, and a dispensed prescription may only appear on it
 * a single time. The guard is the existing line, not a flag: a reconcile run twice adds nothing, which is
 * what makes it safe to call after every dispense or from a repair job.
 */
export function reconcileTx(db, { encounterId, actorId = null }) {
  {
    const enc = db.prepare('select * from encounter where id = ?').get(Number(encounterId));
    if (!enc) throw new HttpError(404, 'encounter_not_found', 'No such encounter.');

    let inv = db.prepare(`select * from invoice where encounter_id = ? and status not in ('void','paid')
                          order by id desc limit 1`).get(Number(encounterId));
    if (!inv) {
      inv = createInvoice(db, { patientId: enc.patient_id, encounterId: Number(encounterId), actorId, lines: [] });
    }

    // one line per dispensing transaction, not per prescription: a prescription dispensed 4 then 6 must be
    // charged 4 then 6, and the guard has to be the dispense id or the second partial is silently dropped
    const dispensed = db.prepare(`select pd.id as dispense_id, pd.units, pd.prescription_id, p.drug_code,
                                         d.name, d.billing_unit, d.dispense_unit
                                    from prescription_dispense pd
                                    join prescription p on p.id = pd.prescription_id
                                    join drug_catalogue d on d.code = p.drug_code
                                   where p.encounter_id = ?
                                     and d.billable = 1
                                     and p.status in ('partially_dispensed','dispensed')`).all(Number(encounterId));

    const added = [];
    for (const d of dispensed) {
      const already = db.prepare("select 1 as x from invoice_line where invoice_id = ? and kind = 'drug' and ref_id = ?")
        .get(inv.id, d.dispense_id);
      if (already) continue;
      const price = db.prepare("select code, unit_cents from price_item where kind = 'drug' and code = ? and active = 1")
        .get(d.drug_code);
      const unit = d.billing_unit ?? d.dispense_unit ?? 'UNIT';
      const line = addLine(db, { invoiceId: inv.id, kind: 'drug', refId: d.dispense_id,
        description: `${d.name} — ${d.units} ${unit} dispensed`,
        qty: d.units, unitCents: price ? price.unit_cents : 0, priceCode: price ? price.code : null,
        actorId, expectedVersion: null, internalPricing: true });
      added.push({ dispenseId: d.dispense_id, units: d.units, amount: line?.total_cents ?? null });
    }

    audit(db, { actorId, actorLabel: label(db, actorId), action: 'billing.reconcile_dispensing',
      entity: 'invoice', entityId: inv.id, detail: { encounterId: Number(encounterId), added: added.length } });
    return { invoiceId: inv.id, added, totalCents: getInvoice(db, inv.id).total_cents };
  }
}

export function reconcileDispensedItems(db, args) {
  return withTx(db, () => reconcileTx(db, args));
}

/** Items that are billable on an encounter: orders and prescriptions not yet on this invoice. */
export function billableItems(db, encounterId) {
  return db.prepare(`
    select 'order' as kind, o.id as ref_id, co.label as description, 1 as qty
    from clinical_order o join test_catalogue co on co.code = o.code
    where o.encounter_id = ?
    union all
    select 'drug' as kind, p.id as ref_id, d.name || ' ' || p.dose as description, 1 as qty
    from prescription p join drug_catalogue d on d.code = p.drug_code
    where p.encounter_id = ? and d.billable = 1 and p.status in ('dispensed','active')
    order by kind, ref_id`).all(encounterId, encounterId);
}

/* ---------------------------------------------------------------- tariffs */

/**
 * The price list as a list. The reference keeps `VS_PriceList` / `VS_PriceListMember` over `VS_Item.DefaultSalePrice`;
 * here the catalogue is `price_item`, and what the screen needs is simply what may be billed and for how much.
 */
export function tariffs(db, { kind = null, q = null } = {}) {
  const where = ['active = 1'];
  const params = [];
  if (kind) { where.push('kind = ?'); params.push(String(kind)); }
  if (q) { where.push('(code like ? or description like ?)'); params.push(`%${q}%`, `%${q}%`); }
  return db.prepare(`select code, description, kind, unit_cents from price_item
                     where ${where.join(' and ')} order by kind, description`).all(...params);
}

/**
 * Bill an encounter from the tariff list.
 *
 * The invoice lines carry the tariff code, so a later price change cannot rewrite what the patient was billed and
 * the same item cannot be quietly billed twice on one encounter: a second attempt names the line that is already
 * there. Repeat quantities belong in `qty`, not in a second line.
 */
export function invoiceForEncounter(db, { encounterId, items = [], actorId }) {
  const enc = db.prepare('select id, patient_id from encounter where id = ?').get(encounterId);
  if (!enc) throw new HttpError(404, 'encounter_not_found', 'No such encounter.');
  if (!Array.isArray(items) || items.length === 0) {
    throw new HttpError(400, 'no_items', 'Name at least one tariff to bill.');
  }

  const billed = new Set(db.prepare(`select l.price_code from invoice_line l
                                     join invoice i on i.id = l.invoice_id
                                     where i.encounter_id = ? and i.status <> 'void' and l.price_code is not null`)
    .all(encounterId).map((r) => r.price_code));

  const lines = [];
  for (const item of items) {
    const code = item?.code == null ? null : String(item.code).trim();
    if (!code) throw new HttpError(400, 'tariff_required', 'Every billed item needs a tariff code.');
    const tariff = db.prepare('select * from price_item where code = ? and active = 1').get(code);
    if (!tariff) throw new HttpError(400, 'unknown_tariff', `"${code}" is not on the price list.`);
    if (billed.has(code)) {
      throw new HttpError(409, 'already_billed', `${tariff.description} is already on an invoice for this encounter.`);
    }
    const qty = item.qty == null ? 1 : Number(item.qty);
    if (!Number.isInteger(qty) || qty <= 0) throw new HttpError(400, 'bad_qty', 'Quantity must be a positive integer.');
    lines.push({ kind: tariff.kind, priceCode: code, qty, description: tariff.description,
      discountCents: item.discountCents == null ? 0 : Number(item.discountCents) });
  }

  // createInvoice opens its own transaction: the guard above reads committed state, and the write below is atomic
  return createInvoice(db, { patientId: enc.patient_id, encounterId, actorId, lines });
}

/**
 * Put an item on the price list, or move its price. The reference keeps its catalogue in `VS_Item`/`VS_PriceList`;
 * prices are owner configuration, so nothing is invented here — the operator states the price and it is recorded with
 * who stated it. A dispensed drug is billed from this list (kind 'drug', code = the drug code), which is what makes a
 * drug billable at a price rather than at zero.
 */
export const upsertTariff = (db, { code, description = null, kind = 'service', unitCents, active = true, actorId }) => withTx(db, () => {
  const clean = String(code ?? '').trim();
  if (!clean) throw new HttpError(400, 'code_required', 'A tariff needs a code.');
  if (!['service', 'order', 'drug'].includes(kind)) {
    throw new HttpError(400, 'bad_kind', 'A tariff is a service, an order or a drug.');
  }
  const price = Number(unitCents);
  if (!Number.isInteger(price) || price < 0) throw new HttpError(400, 'bad_price', 'Price must be integer cents ≥ 0.');
  const text = description == null || String(description).trim() === '' ? clean : String(description).trim();
  const existing = db.prepare('select * from price_item where code = ?').get(clean);
  if (existing) {
    db.prepare('update price_item set description = ?, kind = ?, unit_cents = ?, active = ? where code = ?')
      .run(text, kind, price, active ? 1 : 0, clean);
  } else {
    db.prepare('insert into price_item (code, description, kind, unit_cents, active) values (?, ?, ?, ?, ?)')
      .run(clean, text, kind, price, active ? 1 : 0);
  }
  audit(db, { actorId, action: 'tariff.upsert', entity: 'price_item', entityId: null,
    detail: { code: clean, kind, unitCents: price, created: !existing } });
  return db.prepare('select code, description, kind, unit_cents, active from price_item where code = ?').get(clean);
});
