/**
 * Orders → specimen → result.
 *
 * State machine (enforced here, not just in the UI):
 *   ordered ─ collectSpecimen ─▶ collected ─ addResult(final) ─▶ resulted
 *      │                                                          │
 *      └──────── cancelOrder (physician, reason required) ─────────┘  (not after resulted)
 *
 * Results are append-only revisions; `result` rows are never deleted (trigger in v3).
 */

import { audit } from '../db/lib.mjs';
import { HttpError } from './auth.mjs';
import { withTx } from '../db/tx.mjs';
import { hit } from './failpoint.mjs';

const label = (db, id) => (id == null ? null : db.prepare('select display_name from app_user where id = ?').get(id)?.display_name ?? null);

export function listOrders(db, encounterId) {
  const orders = db.prepare(`
    select o.*, u.display_name as ordered_by_name
    from clinical_order o left join app_user u on u.id = o.ordered_by
    where o.encounter_id = ? order by o.ordered_at desc`).all(encounterId);
  if (!orders.length) return [];
  const ids = orders.map((o) => o.id);
  const placeholders = ids.map(() => '?').join(',');
  const specimens = db.prepare(`
    select s.*, u.display_name as collected_by_name
    from specimen s left join app_user u on u.id = s.collected_by
    where s.order_id in (${placeholders})`).all(...ids);
  const results = db.prepare(`
    select r.*, u.display_name as reported_by_name
    from result r left join app_user u on u.id = r.reported_by
    where r.order_id in (${placeholders}) order by r.id`).all(...ids);
  return orders.map((o) => ({
    ...o,
    specimens: specimens.filter((s) => s.order_id === o.id),
    results: results.filter((r) => r.order_id === o.id),
    latest_result: results.filter((r) => r.order_id === o.id).at(-1) ?? null,
  }));
}

function createOrderTx(db, { encounterId, actorId, kind, code, label: name, priority = 'routine', clinicalNote = null }) {
  if (!['lab', 'imaging', 'medication', 'procedure'].includes(kind)) throw new HttpError(400, 'bad_kind', 'Unknown order kind.');
  if (!code || !name) throw new HttpError(400, 'missing_fields', 'An order needs a code and a label.');
  if (!['routine', 'urgent', 'stat'].includes(priority)) throw new HttpError(400, 'bad_priority', 'Unknown priority.');
  const enc = db.prepare('select id, status from encounter where id = ?').get(encounterId);
  if (!enc) throw new HttpError(404, 'encounter_not_found', 'No such encounter.');
  if (enc.status !== 'open') throw new HttpError(409, 'encounter_closed', 'The encounter is closed.');

  const res = db.prepare(`insert into clinical_order(encounter_id, ordered_by, kind, code, label, priority, clinical_note)
                          values (?,?,?,?,?,?,?)`).run(encounterId, actorId, kind, code, name, priority, clinicalNote);
  const id = Number(res.lastInsertRowid);
  hit('order.create.after_insert');
  audit(db, { actorId, actorLabel: label(db, actorId), action: 'order.create', entity: 'clinical_order', entityId: id, detail: { encounterId, kind, code, priority } });
  return db.prepare('select * from clinical_order where id = ?').get(id);
}
export function createOrder(...args) { return withTx(args[0], () => createOrderTx(...args)); }

function cancelOrderTx(db, { orderId, actorId, reason }) {
  if (!reason || !String(reason).trim()) throw new HttpError(400, 'reason_required', 'Cancelling an order requires a reason.');
  const order = db.prepare('select * from clinical_order where id = ?').get(orderId);
  if (!order) throw new HttpError(404, 'order_not_found', 'No such order.');
  if (order.status === 'cancelled') throw new HttpError(409, 'already_cancelled', 'That order is already cancelled.');
  if (order.status === 'resulted') throw new HttpError(409, 'already_resulted', 'A resulted order cannot be cancelled.');

  db.prepare(`update clinical_order set status = 'cancelled',
              cancelled_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), cancelled_by = ?, cancel_reason = ?
              where id = ?`).run(actorId, String(reason).trim(), orderId);
  audit(db, { actorId, actorLabel: label(db, actorId), action: 'order.cancel', entity: 'clinical_order', entityId: orderId, detail: { reason } });
  return db.prepare('select * from clinical_order where id = ?').get(orderId);
}
export function cancelOrder(...args) { return withTx(args[0], () => cancelOrderTx(...args)); }

function collectSpecimenTx(db, { orderId, actorId, container = null }) {
  const order = db.prepare('select * from clinical_order where id = ?').get(orderId);
  if (!order) throw new HttpError(404, 'order_not_found', 'No such order.');
  if (order.status !== 'ordered') throw new HttpError(409, 'not_collectable', `Order is ${order.status}, not awaiting collection.`);
  if (order.kind !== 'lab') throw new HttpError(409, 'not_a_lab_order', 'Only lab orders are collected as specimens.');

  // Accession numbers come from a per-day sequence, not from a random draw: 9,000 random values a
  // day collided under load. Atomic in one statement, so several processes cannot pick the same one;
  // the retry covers accessions written outside the sequence (imports, seeds).
  let accession = null;
  for (let attempt = 0; attempt < 50 && !accession; attempt++) {
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const row = db.prepare(`insert into accession_sequence(day, seq) values (?, 1)
                            on conflict(day) do update set seq = seq + 1
                            returning seq`).get(day);
    const candidate = `ACC-${day}-${String(row.seq).padStart(5, '0')}`;
    if (!db.prepare('select 1 as x from specimen where accession = ?').get(candidate)) accession = candidate;
  }
  if (!accession) throw new HttpError(503, 'accession_exhausted', 'Could not allocate an accession number.');

  let res;
  try {
    res = db.prepare(`insert into specimen(order_id, accession, container, collected_by) values (?,?,?,?)`)
      .run(orderId, accession, container, actorId);
  } catch (err) {
    if (/UNIQUE constraint failed: specimen.accession/.test(err.message)) {
      throw new HttpError(409, 'accession_conflict', 'Another collector took that accession; retry.');
    }
    throw err;
  }
  const id = Number(res.lastInsertRowid);
  hit('specimen.collect.after_insert');
  // the specimen trail starts at collection: without this row the processing history has a gap
  db.prepare(`insert into specimen_event(specimen_id, kind, note, at, actor_id)
              values (?, 'collected', ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'), ?)`)
    .run(id, container ? `container ${container}` : null, actorId);
  db.prepare("update clinical_order set status = 'collected' where id = ?").run(orderId);
  audit(db, { actorId, actorLabel: label(db, actorId), action: 'specimen.collect', entity: 'specimen', entityId: id, detail: { orderId, accession, container } });
  return db.prepare('select * from specimen where id = ?').get(id);
}
export function collectSpecimen(...args) { return withTx(args[0], () => collectSpecimenTx(...args)); }

function addResultTx(db, { orderId, actorId, valueNum = null, valueText = null, unit = null, refRange = null, flag = null, comment = null, finalize = false }) {
  const order = db.prepare('select * from clinical_order where id = ?').get(orderId);
  if (!order) throw new HttpError(404, 'order_not_found', 'No such order.');
  if (order.status === 'cancelled') throw new HttpError(409, 'order_cancelled', 'That order was cancelled.');
  if (order.kind === 'lab' && order.status === 'ordered') throw new HttpError(409, 'not_collected', 'Collect a specimen before resulting a lab order.');
  if (valueNum == null && valueText == null) throw new HttpError(400, 'missing_value', 'A result needs a numeric or text value.');
  if (flag && !['normal', 'low', 'high', 'critical'].includes(flag)) throw new HttpError(400, 'bad_flag', 'Unknown result flag.');

  // Results are append-only revisions: a corrected value becomes an 'amended' row that
  // supersedes the previous final one. An identical re-submission is a duplicate, not a change.
  const previousFinal = db.prepare(`select * from result where order_id = ? and status in ('final','amended') order by id desc`).get(orderId);
  if (finalize && previousFinal
    && String(previousFinal.value_num ?? '') === String(valueNum ?? '')
    && String(previousFinal.value_text ?? '') === String(valueText ?? '')) {
    throw new HttpError(409, 'duplicate_result', 'An identical final result is already recorded for this order.');
  }

  const status = finalize ? (previousFinal ? 'amended' : 'final') : 'draft';
  const res = db.prepare(`insert into result(order_id, reported_by, value_num, value_text, unit, ref_range, flag, comment, status, supersedes_id)
                          values (?,?,?,?,?,?,?,?,?,?)`)
    .run(orderId, actorId, valueNum, valueText, unit, refRange, flag, comment, status, previousFinal?.id ?? null);
  const id = Number(res.lastInsertRowid);
  hit('result.add.after_insert');

  if (finalize) db.prepare("update clinical_order set status = 'resulted' where id = ?").run(orderId);
  else if (order.status === 'collected') db.prepare("update clinical_order set status = 'in_progress' where id = ?").run(orderId);

  audit(db, {
    actorId, actorLabel: label(db, actorId),
    action: finalize ? 'result.finalize' : 'result.enter',
    entity: 'result', entityId: id,
    detail: { orderId, flag, unit, status, supersedesId: previousFinal?.id ?? null },
  });
  return db.prepare('select * from result where id = ?').get(id);
}
export function addResult(...args) { return withTx(args[0], () => addResultTx(...args)); }

/** Condition the UI highlights; kept server-side so every client agrees. */
export function criticalResults(db, encounterId) {
  return db.prepare(`
    select r.id, r.order_id, r.value_num, r.value_text, r.unit, r.flag, r.reported_at, o.label
    from result r join clinical_order o on o.id = r.order_id
    where o.encounter_id = ? and r.status in ('final','amended') and r.flag = 'critical'
    order by r.reported_at desc`).all(encounterId);
}
