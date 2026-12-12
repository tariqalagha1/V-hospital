/**
 * Location-level stock (HM7-21) and reasoned removals (HM7-22).
 *
 * The invariant that matters is conservation: a transfer moves the same units and the same lot, so the total on hand
 * never changes; a removal is the only path that reduces the total, and above a threshold it needs a decision first.
 * Every function here is written to fail loudly rather than adjust a balance it cannot explain.
 */

import { audit, now } from '../db/lib.mjs';
import { withTx } from '../db/tx.mjs';
import { HttpError } from './errors.mjs';

export const MAIN = 1;

const requireLocation = (db, id) => {
  const loc = db.prepare('select * from stock_location where id = ? and active = 1').get(Number(id));
  if (!loc) throw new HttpError(404, 'location_not_found', 'no such stock location');
  return loc;
};

export function locations(db) {
  return db.prepare(`select l.*, (select coalesce(sum(on_hand), 0) from stock_location_balance b where b.location_id = l.id) as units,
                            (select count(*) from stock_location_balance b where b.location_id = l.id and b.on_hand > 0) as lines
                     from stock_location l where l.active = 1 order by l.id`).all();
}

export const createLocation = (db, { code, name, kind = 'ward', wardId = null, actorId = null }) => withTx(db, () => {
  const c = String(code ?? '').trim().toUpperCase();
  if (!c) throw new HttpError(400, 'code_required', 'a location needs a code');
  if (!String(name ?? '').trim()) throw new HttpError(400, 'name_required', 'a location needs a name');
  if (!['main', 'ward', 'theatre', 'satellite'].includes(kind)) throw new HttpError(400, 'bad_kind', 'unknown location kind');
  try {
    const r = db.prepare('insert into stock_location (code, name, kind, ward_id, created_at) values (?, ?, ?, ?, ?)')
      .run(c, String(name).trim(), kind, wardId, now());
    audit(db, { actorId, action: 'stock.location.create', entity: 'stock_location', entityId: Number(r.lastInsertRowid) });
    return db.prepare('select * from stock_location where id = ?').get(Number(r.lastInsertRowid));
  } catch (err) {
    if (/UNIQUE/.test(err?.message ?? '')) throw new HttpError(409, 'location_exists', 'that location code already exists');
    throw err;
  }
});

/** Restrict a user to a set of locations. Replacing the set is a decision, so it is audited as a set, not a delta. */
export const setLocationAccess = (db, { userId, locationIds, actorId = null }) => withTx(db, () => {
  if (!db.prepare('select 1 as x from app_user where id = ?').get(Number(userId))) {
    throw new HttpError(404, 'user_not_found', 'no such user');
  }
  const ids = [...new Set((locationIds ?? []).map(Number))];
  for (const id of ids) requireLocation(db, id);
  db.prepare('delete from location_access where user_id = ?').run(Number(userId));
  for (const id of ids) {
    db.prepare('insert into location_access (user_id, location_id, created_at) values (?, ?, ?)').run(Number(userId), id, now());
  }
  audit(db, { actorId, action: 'stock.location.access', entity: 'app_user', entityId: Number(userId), detail: { locationIds: ids } });
  return { userId: Number(userId), locationIds: ids };
});

export function locationAccessFor(db, userId) {
  return db.prepare(`select l.id, l.code, l.name from location_access a join stock_location l on l.id = a.location_id
                     where a.user_id = ? order by l.id`).all(Number(userId));
}

/** Throws unless the user may draw from that location. No rows at all means unrestricted. */
export function assertAccess(db, userId, locationId) {
  const rows = locationAccessFor(db, userId);
  if (!rows.length) return;
  if (!rows.some((r) => r.id === Number(locationId))) {
    throw new HttpError(403, 'location_forbidden', 'you are not authorised for that stock location');
  }
}

function balance(db, drugCode, locationId) {
  // MAIN is the remainder: what the hospital holds less what the wards are already holding
  if (Number(locationId) === MAIN) {
    const total = db.prepare('select on_hand from stock_item where drug_code = ?').get(drugCode)?.on_hand ?? 0;
    const elsewhere = db.prepare(`select coalesce(sum(bl.qty),0) n from stock_batch_location bl
                                  join stock_batch b on b.id = bl.batch_id
                                  where b.drug_code = ? and bl.location_id <> 1`).get(drugCode).n;
    return total - elsewhere;
  }
  return db.prepare(`select coalesce(sum(bl.qty),0) n from stock_batch_location bl
                     join stock_batch b on b.id = bl.batch_id
                     where b.drug_code = ? and bl.location_id = ?`).get(drugCode, Number(locationId)).n;
}

function moveBalance(db, drugCode, locationId, delta) {
  const existing = db.prepare('select id, on_hand from stock_location_balance where drug_code = ? and location_id = ?')
    .get(drugCode, Number(locationId));
  const next = (existing?.on_hand ?? 0) + delta;
  if (next < 0) throw new HttpError(409, 'insufficient_location_stock', 'that location does not hold enough of this drug');
  if (!existing) {
    db.prepare('insert into stock_location_balance (drug_code, location_id, on_hand, updated_at) values (?, ?, ?, ?)')
      .run(drugCode, Number(locationId), next, now());
  } else {
    db.prepare('update stock_location_balance set on_hand = ?, updated_at = ? where id = ?').run(next, now(), existing.id);
  }
}

/**
 * Move units between locations. Lots are consumed FEFO at the source and re-created at the destination with the same
 * lot number, expiry and acquisition cost — the lot's identity is what the reference tracks, and splitting it into a
 * new costing bucket would quietly rewrite history.
 */
export const transfer = (db, { drugCode, units, fromLocationId, toLocationId, reason = null, actorId = null }) =>
  withTx(db, () => {
    const code = String(drugCode ?? '').trim().toUpperCase();
    const qty = Number(units);
    if (!Number.isInteger(qty) || qty <= 0) throw new HttpError(400, 'bad_units', 'units must be a positive integer');
    const from = requireLocation(db, fromLocationId);
    const to = requireLocation(db, toLocationId);
    if (from.id === to.id) throw new HttpError(400, 'same_location', 'source and destination are the same location');
    assertAccess(db, actorId, from.id);
    assertAccess(db, actorId, to.id);
    if (balance(db, code, from.id) < qty) {
      throw new HttpError(409, 'insufficient_location_stock', `${from.name} holds ${balance(db, code, from.id)} of ${code}`);
    }

    // FEFO reads the batch for expiry and the batch_location row for how much of it is actually here
    // FEFO reads the batch for expiry and the location for how much of it is actually here; at MAIN the quantity is
    // the lot total less whatever other locations hold.
    const atMain = from.id === MAIN;
    const lots = db.prepare(`select b.*,
                                    ${atMain ? 'b.qty - (select coalesce(sum(bl2.qty),0) from stock_batch_location bl2 where bl2.batch_id = b.id)' : 'coalesce(bl.qty,0)'} as here,
                                    bl.id as bl_id
                             from stock_batch b
                             left join stock_batch_location bl on bl.batch_id = b.id and bl.location_id = ?
                             where b.drug_code = ?
                             order by b.expires_on asc, b.id asc`).all(from.id, code).filter((l) => l.here > 0);
    let remaining = qty;
    const moved = [];
    for (const lot of lots) {
      if (remaining === 0) break;
      const take = Math.min(remaining, lot.here);
      if (!atMain) {
        db.prepare('update stock_batch_location set qty = qty - ?, updated_at = ? where id = ?').run(take, now(), lot.bl_id);
      }
      if (to.id !== MAIN) {
        const dest = db.prepare('select id from stock_batch_location where batch_id = ? and location_id = ?').get(lot.id, to.id);
        if (dest) {
          db.prepare('update stock_batch_location set qty = qty + ?, updated_at = ? where id = ?').run(take, now(), dest.id);
        } else {
          db.prepare('insert into stock_batch_location (batch_id, location_id, qty, updated_at) values (?, ?, ?, ?)')
            .run(lot.id, to.id, take, now());
        }
      }
      const destLot = lot.id;
      const out = Number(db.prepare(`insert into stock_movement (drug_code, batch_id, kind, qty, reference, actor_id, reason, at, location_id)
                                     values (?, ?, 'transfer_out', ?, ?, ?, ?, ?, ?)`)
        .run(code, lot.id, -take, `T-${from.code}-${to.code}`, actorId, reason, now(), from.id).lastInsertRowid);
      const into = Number(db.prepare(`insert into stock_movement (drug_code, batch_id, kind, qty, reference, actor_id, reason, at, location_id)
                                      values (?, ?, 'transfer_in', ?, ?, ?, ?, ?, ?)`)
        .run(code, destLot, take, `T-${from.code}-${to.code}`, actorId, reason, now(), to.id).lastInsertRowid);
      db.prepare('update stock_movement set counterpart_movement_id = ? where id = ?').run(into, out);
      db.prepare('update stock_movement set counterpart_movement_id = ? where id = ?').run(out, into);
      moved.push({ lot: lot.lot, units: take, expiresOn: lot.expires_on, costCents: lot.unit_cost_cents });
      remaining -= take;
    }
    if (remaining !== 0) throw new HttpError(409, 'lot_shortfall', 'the lots at that location do not cover the transfer');

    // MAIN's balance is implicit (lot total less other locations), so only a named store has a row to move
    if (from.id !== MAIN) moveBalance(db, code, from.id, -qty);
    if (to.id !== MAIN) moveBalance(db, code, to.id, qty);
    audit(db, { actorId, action: 'stock.transfer', entity: 'stock_location', entityId: from.id,
      detail: { drugCode: code, units: qty, from: from.code, to: to.code, lots: moved.length } });
    return { drugCode: code, units: qty, from: from.code, to: to.code, lots: moved };
  });

// Read per call, not at import: a test or a hospital must be able to change the threshold without a restart, and a
// cached constant would silently keep the old one.
const thresholdCents = () => Number(process.env.VH_REMOVAL_APPROVAL_CENTS ?? 5000);

function averageCost(db, drugCode) {
  const row = db.prepare(`select sum(qty * unit_cost_cents) as value, sum(qty) as units from stock_batch
                          where drug_code = ? and qty > 0`).get(drugCode);
  if (!row?.units) return 0;
  return Math.round(row.value / row.units);
}

/** Draw units from a location's lots, FEFO, and reduce both the location balance and the authoritative total. */
function consume(db, { drugCode, units, locationId, reference, reason, actorId }) {
  const atMain = Number(locationId) === MAIN;
  const lots = db.prepare(`select b.*,
                                  ${atMain ? 'b.qty - (select coalesce(sum(bl2.qty),0) from stock_batch_location bl2 where bl2.batch_id = b.id)' : 'coalesce(bl.qty,0)'} as here,
                                  bl.id as bl_id
                           from stock_batch b
                           left join stock_batch_location bl on bl.batch_id = b.id and bl.location_id = ?
                           where b.drug_code = ? and b.qty > 0
                           order by b.expires_on asc, b.id asc`).all(Number(locationId), drugCode).filter((l) => l.here > 0);
  let remaining = units;
  for (const lot of lots) {
    if (remaining === 0) break;
    const take = Math.min(remaining, lot.here);
    if (!atMain) {
      db.prepare('update stock_batch_location set qty = qty - ?, updated_at = ? where id = ?').run(take, now(), lot.bl_id);
    }
    db.prepare('update stock_batch set qty = qty - ? where id = ?').run(take, lot.id);
    db.prepare(`insert into stock_movement (drug_code, batch_id, kind, qty, reference, actor_id, reason, at, location_id)
                values (?, ?, 'writeoff', ?, ?, ?, ?, ?, ?)`)
      .run(drugCode, lot.id, -take, reference, actorId, reason, now(), Number(locationId));
    remaining -= take;
  }
  if (remaining !== 0) throw new HttpError(409, 'lot_shortfall', 'the lots at that location do not cover the removal');
  moveBalance(db, drugCode, Number(locationId), -units);
  db.prepare('update stock_item set on_hand = on_hand - ?, updated_at = ? where drug_code = ? and on_hand >= ?')
    .run(units, now(), drugCode, units);
}

/**
 * A removal below the threshold applies immediately; above it the document waits for a decision. The stock does not
 * move until the decision is made, so a pending removal cannot be double-counted by approving it twice.
 */
export const requestRemoval = (db, { drugCode, units, locationId = MAIN, reason, kind = 'writeoff', actorId = null }) =>
  withTx(db, () => {
    const code = String(drugCode ?? '').trim().toUpperCase();
    const qty = Number(units);
    if (!Number.isInteger(qty) || qty <= 0) throw new HttpError(400, 'bad_units', 'units must be a positive integer');
    if (!String(reason ?? '').trim()) throw new HttpError(400, 'reason_required', 'a removal needs a reason');
    if (!['writeoff', 'return'].includes(kind)) throw new HttpError(400, 'bad_kind', 'unknown removal kind');
    const loc = requireLocation(db, locationId);
    assertAccess(db, actorId, loc.id);
    if (balance(db, code, loc.id) < qty) {
      throw new HttpError(409, 'insufficient_location_stock', `${loc.name} holds ${balance(db, code, loc.id)} of ${code}`);
    }
    const value = qty * averageCost(db, code);
    const reference = `RM-${Date.now().toString(36).toUpperCase()}`;
    const needsApproval = value > thresholdCents();
    const id = Number(db.prepare(`insert into stock_removal_document
        (reference, kind, drug_code, location_id, units, reason, value_cents, status, requested_by, created_at)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(reference, kind, code, loc.id, qty, String(reason).trim(), value,
        needsApproval ? 'pending' : 'applied', actorId, now()).lastInsertRowid);

    if (!needsApproval) {
      consume(db, { drugCode: code, units: qty, locationId: loc.id, reference, reason, actorId });
      db.prepare('update stock_removal_document set applied_at = ? where id = ?').run(now(), id);
    }
    audit(db, { actorId, action: needsApproval ? 'stock.removal.pending' : 'stock.removal.applied',
      entity: 'stock_removal_document', entityId: id, detail: { code, units: qty, value, location: loc.code } });
    return db.prepare('select * from stock_removal_document where id = ?').get(id);
  });

export const decideRemoval = (db, { id, approve, note = null, actorId = null }) => withTx(db, () => {
  const doc = db.prepare('select * from stock_removal_document where id = ?').get(Number(id));
  if (!doc) throw new HttpError(404, 'removal_not_found', 'no such removal document');
  if (doc.status !== 'pending') throw new HttpError(409, 'already_decided', `removal is ${doc.status}`);
  const status = approve ? 'approved' : 'rejected';
  const changed = db.prepare(`update stock_removal_document set status = ?, decided_by = ?, decided_at = ?
                              where id = ? and status = 'pending'`).run(status, actorId, now(), Number(id)).changes;
  if (changed !== 1) throw new HttpError(409, 'already_decided', 'the removal was decided concurrently');
  if (approve) {
    consume(db, { drugCode: doc.drug_code, units: doc.units, locationId: doc.location_id,
      reference: doc.reference, reason: doc.reason, actorId });
    db.prepare('update stock_removal_document set applied_at = ? where id = ?').run(now(), Number(id));
  }
  audit(db, { actorId, action: approve ? 'stock.removal.approve' : 'stock.removal.reject',
    entity: 'stock_removal_document', entityId: Number(id), detail: note ? { note } : null });
  return db.prepare('select * from stock_removal_document where id = ?').get(Number(id));
});

export function removals(db, { status = null, limit = 100 } = {}) {
  const where = [], params = [];
  if (status) { where.push('status = ?'); params.push(status); }
  return db.prepare(`select * from stock_removal_document ${where.length ? 'where ' + where.join(' and ') : ''}
                     order by id desc limit ?`).all(...params, Math.min(Number(limit) || 100, 500));
}

/** Wastage by reason: what left the shelf, why, what it was worth, and how much of it was approved. */
export function wastage(db, { from = null, to = null } = {}) {
  const where = ["status in ('applied','approved')"], params = [];
  if (from) { where.push('created_at >= ?'); params.push(from); }
  if (to) { where.push('created_at <= ?'); params.push(to); }
  const rows = db.prepare(`select reason, kind, count(*) as documents, sum(units) as units, sum(value_cents) as value_cents
                           from stock_removal_document where ${where.join(' and ')}
                           group by reason, kind order by value_cents desc`).all(...params);
  return rows.map((r) => ({ ...r, value: Number(r.value_cents) / 100 }));
}
