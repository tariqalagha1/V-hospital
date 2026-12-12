/**
 * Pharmacy stock.
 *
 * Every deduction runs inside the caller's transaction, guarded by `on_hand >= ?` in the WHERE
 * clause — a read-then-check would let two processes both pass while only one can satisfy the
 * write. Batches are consumed first-expiry-first-out; the movement ledger is append-only and
 * `on_hand` must equal the sum of its rows.
 */

import { audit, now } from '../db/lib.mjs';
import { HttpError } from './errors.mjs';
import { hit } from './failpoint.mjs';
import { withTx } from '../db/tx.mjs';

const label = (db, id) => (id == null ? 'system'
  : db.prepare('select display_name from app_user where id = ?').get(id)?.display_name ?? 'system');

function ensureItem(db, drugCode) {
  db.prepare(`insert into stock_item(drug_code, on_hand, reorder_level, updated_at)
              values (?, 0, 0, ?) on conflict(drug_code) do nothing`).run(drugCode, now());
  // the unit the pharmacy holds this in: derived from the form once, then explicit for every later reader
  db.prepare(`update drug_catalogue set
                dispense_unit = coalesce(dispense_unit, case
                  when lower(coalesce(form,'')) like '%tablet%' then 'TABLET'
                  when lower(coalesce(form,'')) like '%capsule%' then 'CAPSULE'
                  when lower(coalesce(form,'')) like '%syrup%' or lower(coalesce(form,'')) like '%suspension%'
                    or lower(coalesce(form,'')) like '%solution%' or lower(coalesce(form,'')) like '%liquid%' then 'ML'
                  when lower(coalesce(form,'')) like '%vial%' then 'VIAL'
                  when lower(coalesce(form,'')) like '%ampoule%' or lower(coalesce(form,'')) like '%inject%' then 'AMPOULE'
                  when lower(coalesce(form,'')) like '%sachet%' or lower(coalesce(form,'')) like '%powder%' then 'SACHET'
                  when lower(coalesce(form,'')) like '%cream%' or lower(coalesce(form,'')) like '%ointment%'
                    or lower(coalesce(form,'')) like '%gel%' then 'TUBE'
                  when lower(coalesce(form,'')) like '%suppositor%' then 'SUPPOSITORY'
                  else 'UNIT' end),
                inventory_unit = coalesce(inventory_unit, dispense_unit),
                units_per_pack = coalesce(units_per_pack, 1),
                billing_unit = coalesce(billing_unit, dispense_unit)
              where code = ?`).run(drugCode);
}

export function stockLevels(db, { lowOnly = false } = {}) {
  const rows = db.prepare(`
    select s.drug_code, d.name, d.form, s.on_hand, s.reorder_level, s.updated_at,
           (select coalesce(sum(qty), 0) from stock_batch b where b.drug_code = s.drug_code) as batch_qty,
           (select min(expires_on) from stock_batch b where b.drug_code = s.drug_code and b.qty > 0) as next_expiry
    from stock_item s join drug_catalogue d on d.code = s.drug_code
    order by d.name`).all();
  return lowOnly ? rows.filter((r) => r.on_hand <= r.reorder_level) : rows;
}

export function movements(db, { drugCode = null, limit = 100 } = {}) {
  const sql = `select m.*, u.display_name as actor_name from stock_movement m
               left join app_user u on u.id = m.actor_id
               ${drugCode ? 'where m.drug_code = ?' : ''} order by m.id desc limit ?`;
  return drugCode ? db.prepare(sql).all(drugCode, limit) : db.prepare(sql).all(limit);
}

/**
 * Convert a quantity expressed in another unit into the unit the pharmacy holds.
 * A pack is the only unit that can be converted, and only by the drug's own pack size; anything else that
 * does not match is refused rather than guessed.
 */
export function convertToUnits(db, { drugCode, qty, unit = null }) {
  const amount = Number(qty);
  if (!Number.isInteger(amount) || amount <= 0) throw new HttpError(400, 'bad_units', 'Quantity must be a positive integer.');
  if (!unit) return { units: amount, unit: null };
  const drug = db.prepare('select dispense_unit, inventory_unit, units_per_pack from drug_catalogue where code = ?').get(drugCode);
  const held = drug?.inventory_unit ?? drug?.dispense_unit ?? null;
  const label = String(unit).toUpperCase();
  if (held && label === String(held).toUpperCase()) return { units: amount, unit: held };
  if (drug?.dispense_unit && label === String(drug.dispense_unit).toUpperCase()) return { units: amount, unit: drug.dispense_unit };
  if (label === 'PACK') {
    const per = drug?.units_per_pack ?? 1;
    if (!Number.isInteger(per) || per <= 0) throw new HttpError(409, 'no_pack_size', `${drugCode} has no pack size recorded.`);
    return { units: amount * per, unit: held, packs: amount, unitsPerPack: per };
  }
  throw new HttpError(400, 'unit_mismatch',
    `${drugCode} is held in ${held ?? 'an unknown unit'}, not ${unit}.`, { drugCode, held, requested: unit });
}

export function receive(db, { drugCode, units, lot, expiresOn, unit = null, reason = null, unitCostCents = null, actorId }) {
  const qty = Number(units);
  if (!Number.isInteger(qty) || qty <= 0) throw new HttpError(400, 'bad_units', 'Receipt quantity must be a positive integer.');
  if (!lot || !String(lot).trim()) throw new HttpError(400, 'lot_required', 'A receipt needs a lot number.');
  if (!expiresOn || !/^\d{4}-\d{2}-\d{2}$/.test(String(expiresOn))) throw new HttpError(400, 'expiry_required', 'A receipt needs an expiry date (YYYY-MM-DD).');
  const drug = db.prepare('select code from drug_catalogue where code = ?').get(String(drugCode));
  if (!drug) throw new HttpError(400, 'unknown_drug', `"${drugCode}" is not in the drug catalogue.`);

  ensureItem(db, drug.code);
  const converted = convertToUnits(db, { drugCode: drug.code, qty: units, unit });
  const count = converted.units;
  // Acquisition cost travels with the delivery. An unknown cost stays NULL — valuing unknown stock at zero is how
  // an inventory report quietly understates the balance sheet.
  const cost = unitCostCents === null || unitCostCents === undefined ? null : Math.round(Number(unitCostCents));
  if (cost !== null && (!Number.isInteger(cost) || cost < 0)) throw new HttpError(400, 'bad_cost', 'A unit cost is whole cents, zero or more.');
  const batch = db.prepare(`insert into stock_batch(drug_code, lot, expires_on, qty, unit_cost_cents) values (?,?,?,?,?)
                            on conflict(drug_code, lot) do update set qty = qty + excluded.qty, expires_on = excluded.expires_on,
                              unit_cost_cents = coalesce(excluded.unit_cost_cents, stock_batch.unit_cost_cents)
                            returning id, qty`).get(drug.code, String(lot).trim(), String(expiresOn), count, cost);
  hit('stock.receive.after_batch');
  db.prepare('update stock_item set on_hand = on_hand + ?, updated_at = ? where drug_code = ?').run(count, now(), drug.code);
  db.prepare(`insert into stock_movement(drug_code, batch_id, kind, qty, reference, actor_id, reason, at)
              values (?,?,?,?,?,?,?,?)`).run(drug.code, batch.id, 'receipt', qty, `lot:${lot}`, actorId ?? null, reason, now());
  audit(db, { actorId, actorLabel: label(db, actorId), action: 'stock.receipt', entity: 'stock_item', entityId: drug.code,
    detail: { units: count, requested: Number(units), unit: converted.unit ?? null, lot: String(lot).trim(), expiresOn, unitCostCents: cost } });
  return { ...stockLevels(db).find((r) => r.drug_code === drug.code), batchId: batch.id, unitCostCents: cost };
}

/**
 * Return units to a supplier out of one named batch, not FEFO.
 *
 * A return names the delivery being sent back, so the batch must match the drug, must still hold the units, and the
 * balance must fall by exactly that much. Taking the units off whichever lot expires first would send back a
 * different delivery from the one the credit is claimed against.
 */
export function returnToSupplierBatch(db, { batchId, units, reason, actorId = null, locationId = null }) {
  const qty = Number(units);
  if (!Number.isInteger(qty) || qty <= 0) throw new HttpError(400, 'bad_units', 'A return needs a positive whole number of units.');
  const batch = db.prepare('select * from stock_batch where id = ?').get(Number(batchId));
  if (!batch) throw new HttpError(404, 'batch_not_found', 'That batch does not exist.');
  // A return leaves the location the goods actually sit in. When none is named it leaves the main store, and it may not
  // reach into units already allocated to a ward — that allocation belongs to the ward, not to purchasing.
  const from = locationId == null ? 1 : Number(locationId);
  const held = locationQty(db, batch.id, from);
  if (held < qty) {
    throw new HttpError(409, 'batch_short', `Lot ${batch.lot} holds ${held} at that location, not ${qty}.`,
      { lot: batch.lot, locationId: from, available: held, requested: qty });
  }
  takeFromLot(db, { batchId: batch.id, locationId: from, units: qty });
  const changed = db.prepare('update stock_item set on_hand = on_hand - ?, updated_at = ? where drug_code = ? and on_hand >= ?')
    .run(qty, now(), batch.drug_code, qty).changes;
  if (changed !== 1) throw new HttpError(409, 'insufficient_stock', `The balance cannot cover a return of ${qty}.`, { drugCode: batch.drug_code });
  db.prepare(`insert into stock_movement(drug_code, batch_id, kind, qty, reference, actor_id, reason, at, location_id)
              values (?,?,?,?,?,?,?,?,?)`).run(batch.drug_code, batch.id, 'return', -qty, `lot:${batch.lot}`, actorId ?? null, reason, now(), from);
  audit(db, { actorId, actorLabel: label(db, actorId), action: 'stock.return_supplier', entity: 'stock_batch', entityId: String(batch.id),
    detail: { drugCode: batch.drug_code, lot: batch.lot, units: qty, reason } });
  return { batchId: batch.id, lot: batch.lot, drugCode: batch.drug_code, units: qty,
    unitCostCents: batch.unit_cost_cents, locationId: from };
}

/**
 * Deduct `units` of a drug. Caller must already be inside a transaction: the deduction and the
 * dispense row have to commit or roll back together.
 */
/**
 * Remove units from the item and its lots (first-expiry-first-out), posting one movement per lot.
 * The caller must already be inside a transaction. Returns the units that no lot could cover —
 * loose stock, which the item balance still accounts for.
 */


/** How many of this lot sit at a named location (MAIN is implicit: total less every other location). */
export function locationQty(db, batchId, locationId) {
  const lot = db.prepare('select qty from stock_batch where id = ?').get(Number(batchId));
  if (!lot) return 0;
  if (Number(locationId) === 1) return lotRemainderAtMain(db, Number(batchId));
  return db.prepare('select coalesce(qty,0) q from stock_batch_location where batch_id = ? and location_id = ?')
    .get(Number(batchId), Number(locationId))?.q ?? 0;
}

/** Take units out of one location's holding of one lot, keeping both sides in step. */
function takeFromLot(db, { batchId, locationId, units }) {
  const at = locationQty(db, batchId, locationId);
  if (at < units) {
    throw new HttpError(409, 'insufficient_location_stock',
      `That location holds ${at} unit(s) of lot ${batchId}; ${units} requested.`,
      { batchId: Number(batchId), locationId: Number(locationId), available: at, requested: units });
  }
  db.prepare('update stock_batch set qty = qty - ? where id = ?').run(units, Number(batchId));
  if (Number(locationId) !== 1) {
    const changed = db.prepare(`update stock_batch_location set qty = qty - ?, updated_at = ?
                                where batch_id = ? and location_id = ? and qty >= ?`)
      .run(units, now(), Number(batchId), Number(locationId), units).changes;
    if (!changed) throw new HttpError(409, 'insufficient_location_stock', 'the location holding moved underneath you');
  }
}

/**
 * MAIN availability is the lot total less everything already allocated to another location. Every writer that does not
 * name a location is drawing from the main store, so it must be refused when only ward stock remains — otherwise a
 * supplier return or a stocktake could quietly consume a ward's shelf and the location split would stop meaning
 * anything.
 */
function mainAvailable(db, drugCode) {
  const total = db.prepare('select on_hand from stock_item where drug_code = ?').get(drugCode)?.on_hand ?? 0;
  const elsewhere = db.prepare(`select coalesce(sum(bl.qty),0) n from stock_batch_location bl
                                join stock_batch b on b.id = bl.batch_id
                                where b.drug_code = ? and bl.location_id <> 1`).get(drugCode).n;
  return total - elsewhere;
}

function lotRemainderAtMain(db, batchId) {
  const lot = db.prepare('select qty from stock_batch where id = ?').get(batchId);
  if (!lot) return 0;
  const elsewhere = db.prepare('select coalesce(sum(qty),0) n from stock_batch_location where batch_id = ?').get(batchId).n;
  return lot.qty - elsewhere;
}

function removeUnits(db, { drugCode, units, kind, reference = null, actorId = null, reason = null }) {
  const available = mainAvailable(db, drugCode);
  if (available < units) {
    throw new HttpError(409, 'insufficient_main_stock',
      `The main store holds ${available} unit(s) of ${drugCode}; ${units} requested.`,
      { drugCode, available, requested: units });
  }
  db.prepare('update stock_item set on_hand = on_hand - ?, updated_at = ? where drug_code = ? and on_hand >= ?')
    .run(units, now(), drugCode, units);
  let remaining = units;
  const batches = db.prepare('select id, qty from stock_batch where drug_code = ? and qty > 0 order by expires_on asc, id asc').all(drugCode);
  for (const batch of batches) {
    if (remaining === 0) break;
    // a lot's MAIN remainder is what a main-store removal may take; the ward's share of it is not ours to spend
    const take = Math.min(lotRemainderAtMain(db, batch.id), remaining);
    if (take <= 0) continue;
    const taken = db.prepare('update stock_batch set qty = qty - ? where id = ? and qty >= ?').run(take, batch.id, take).changes;
    if (!taken) continue; // another writer took from this lot first
    db.prepare(`insert into stock_movement(drug_code, batch_id, kind, qty, reference, actor_id, reason, at)
                values (?,?,?,?,?,?,?,?)`).run(drugCode, batch.id, kind, -take, reference, actorId, reason, now());
    remaining -= take;
  }
  return remaining;
}

export function deduct(db, { drugCode, units, reference = null, actorId = null, locationId = 1 }) {
  const qty = Number(units);
  if (!Number.isInteger(qty) || qty <= 0) throw new HttpError(400, 'bad_units', 'Dispense units must be a positive integer.');

  ensureItem(db, drugCode);
  const at = locationId == null ? 1 : Number(locationId);
  const available = at === 1 ? mainAvailable(db, drugCode)
    : db.prepare('select on_hand from stock_location_balance where drug_code = ? and location_id = ?')
      .get(drugCode, at)?.on_hand ?? 0;
  // Checked before anything is written, for the location that is actually being drawn from. An unnamed deduction is a
  // main-store deduction: the hospital total is not the authority, because part of it may already belong to a ward.
  if (available < qty) {
    // MAIN keeps the original code so existing callers and contracts are unchanged; the location is in the detail.
    throw new HttpError(409, at === 1 ? 'insufficient_stock' : 'insufficient_location_stock',
      at === 1 ? `The main store holds ${available} unit(s) of ${drugCode}; ${qty} requested.`
        : `That location holds ${available} unit(s) of ${drugCode}; ${qty} requested.`,
      { drugCode, locationId: at, onHand: available, requested: qty });
  }

  // Guarded in the WHERE clause: two processes cannot both satisfy `on_hand >= qty` at the moment they write.
  const moved = db.prepare('update stock_item set on_hand = on_hand - ?, updated_at = ? where drug_code = ? and on_hand >= ?')
    .run(qty, now(), drugCode, qty).changes;
  if (!moved) {
    const fresh = db.prepare('select on_hand from stock_item where drug_code = ?').get(drugCode)?.on_hand ?? 0;
    throw new HttpError(409, 'insufficient_stock',
      `Only ${fresh} unit(s) of ${drugCode} in stock; ${qty} requested.`, { drugCode, onHand: fresh, requested: qty });
  }

  let remaining = qty;
  const today = new Date().toISOString().slice(0, 10);
  // FEFO inside the authorised location only, and expired stock is never dispensable.
  const candidates = db.prepare(`select id, qty, lot, expires_on, unit_cost_cents from stock_batch
                                 where drug_code = ? and qty > 0 and (expires_on is null or expires_on >= ?)
                                 order by expires_on asc, id asc`).all(drugCode, today);
  const draws = [];
  for (const batch of candidates) {
    if (remaining === 0) break;
    const here = locationQty(db, batch.id, at);
    if (here <= 0) continue;
    const take = Math.min(here, remaining);
    try {
      takeFromLot(db, { batchId: batch.id, locationId: at, units: take });
    } catch (err) {
      if (err?.code) throw err;      // a real refusal
      continue;                      // another writer took this lot first
    }
    db.prepare(`insert into stock_movement(drug_code, batch_id, kind, qty, reference, actor_id, at, location_id)
                values (?,?,?,?,?,?,?,?)`).run(drugCode, batch.id, 'dispense', -take, reference, actorId, now(), at);
    draws.push({ batchId: batch.id, lot: batch.lot ?? null, expiresOn: batch.expires_on ?? null, qty: take,
      unitCostCents: batch.unit_cost_cents ?? null, locationId: at });
    remaining -= take;
  }
  hit('stock.deduct.after_item_update');

  if (remaining !== 0) {
    // Everything dispensable was consumed but the balance still shows units: if those units are expired stock, say so
    // rather than blaming the lots — the shelf needs a write-off, not a recount.
    const expiredLeft = db.prepare(`select coalesce(sum(qty),0) q from stock_batch
                                    where drug_code = ? and qty > 0 and expires_on is not null and expires_on < ?`)
      .get(drugCode, today).q;
    if (expiredLeft >= remaining) {
      db.prepare('update stock_item set on_hand = on_hand + ?, updated_at = ? where drug_code = ?')
        .run(remaining, now(), drugCode);
      throw new HttpError(409, 'expired_batch',
        `All ${drugCode} remaining in stock is expired; ${expiredLeft} unit(s) must be written off.`,
        { drugCode, expiredUnits: expiredLeft });
    }
    // Units that belong to no lot: legitimate only when the balance says so (see adjust()).
    const batched = db.prepare('select coalesce(sum(qty), 0) as n from stock_batch where drug_code = ?').get(drugCode).n;
    const balance = db.prepare('select on_hand from stock_item where drug_code = ?').get(drugCode).on_hand;
    if (batched > balance) {
      throw new HttpError(409, 'batch_mismatch',
        `Stock records for ${drugCode} are out of step: lots hold ${batched} but the balance is ${balance}.`,
        { drugCode, batched, balance });
    }
    db.prepare(`insert into stock_movement(drug_code, batch_id, kind, qty, reference, actor_id, at)
                values (?,?,?,?,?,?,?)`).run(drugCode, null, 'dispense', -remaining, reference, actorId, now());
  }
  // the location view and the authoritative total move together: catch a drift here rather than in a report later
  if (at !== 1) {
    const changed = db.prepare(`update stock_location_balance set on_hand = on_hand - ?, updated_at = ?
                                where drug_code = ? and location_id = ? and on_hand >= ?`)
      .run(qty, now(), drugCode, at, qty).changes;
    if (!changed) throw new HttpError(409, 'insufficient_location_stock', 'the location balance moved underneath you');
  }
  return { drugCode, units: qty, draws };
}

export function returnStock(db, { drugCode, units, reason, actorId }) {
  const qty = Number(units);
  if (!Number.isInteger(qty) || qty <= 0) throw new HttpError(400, 'bad_units', 'Return quantity must be a positive integer.');
  if (!reason || !String(reason).trim()) throw new HttpError(400, 'reason_required', 'A stock return needs a reason.');
  ensureItem(db, drugCode);
  db.prepare('update stock_item set on_hand = on_hand + ?, updated_at = ? where drug_code = ?').run(qty, now(), drugCode);
  db.prepare(`insert into stock_movement(drug_code, kind, qty, actor_id, reason, at)
              values (?,?,?,?,?,?)`).run(drugCode, 'return', qty, actorId ?? null, String(reason).trim(), now());
  audit(db, { actorId, actorLabel: label(db, actorId), action: 'stock.return', entity: 'stock_item', entityId: drugCode,
    detail: { units: qty, reason: String(reason).trim() } });
  return stockLevels(db).find((r) => r.drug_code === drugCode);
}

/**
 * Write off expired stock. The units leave the shelf and the ledger, with the batch lot preserved so the
 * destroy record can be traced back to what arrived and when. A reason is mandatory: an unexplained
 * write-off is indistinguishable from theft.
 */
export function writeOffExpired(db, { drugCode, lot = null, reason, actorId = null, locationId = null }) {
  const why = String(reason ?? '').trim();
  if (!why) throw new HttpError(400, 'reason_required', 'A write-off needs a reason.');
  const today = new Date().toISOString().slice(0, 10);

  return withTx(db, () => {
    const expired = db.prepare(`select id, lot, qty, expires_on from stock_batch
                                where drug_code = ? and qty > 0 and expires_on < ?
                                  ${lot ? 'and lot = ?' : ''}
                                order by expires_on asc`).all(drugCode, today, ...(lot ? [lot] : []));
    if (!expired.length) {
      throw new HttpError(409, 'nothing_expired', `No expired stock on hand for ${drugCode}.`, { drugCode });
    }
    // Expired units are destroyed where they lie. Only the MAIN share is written off by default: a ward's allocation is
    // that ward's to write off (or to return), and reaching into it here would break the location split silently.
    const at = locationId == null ? 1 : Number(locationId);
    const batches = expired.map((b) => ({ ...b, take: locationQty(db, b.id, at) })).filter((b) => b.take > 0);
    if (!batches.length) {
      throw new HttpError(409, 'nothing_expired_here',
        `Expired ${drugCode} is allocated to another location; write it off there.`, { drugCode, locationId: at });
    }
    const units = batches.reduce((s, b) => s + b.take, 0);
    for (const b of batches) {
      takeFromLot(db, { batchId: b.id, locationId: at, units: b.take });
    }
    db.prepare('update stock_item set on_hand = max(0, on_hand - ?), updated_at = ? where drug_code = ?')
      .run(units, now(), drugCode);
    db.prepare(`insert into stock_movement(drug_code, kind, qty, actor_id, reason, at)
                values (?,?,?,?,?,?)`)
      .run(drugCode, 'expiry', -units, actorId ?? null,
        `${why} [lots: ${batches.map((b) => `${b.lot} exp ${b.expires_on}`).join('; ')}]`, now());
    audit(db, { actorId, actorLabel: label(db, actorId), action: 'stock.writeoff', entity: 'stock_item',
      entityId: drugCode, detail: { units, reason: why, lots: batches.map((b) => b.lot) } });
    return { drugCode, units, lots: batches.map((b) => ({ lot: b.lot, units: b.qty, expiresOn: b.expires_on })) };
  });
}

export function expiredBatches(db, { drugCode = null } = {}) {
  const today = new Date().toISOString().slice(0, 10);
  return db.prepare(`select b.drug_code, d.name as drug_name, b.lot, b.expires_on, b.qty
                     from stock_batch b join drug_catalogue d on d.code = b.drug_code
                     where b.qty > 0 and b.expires_on < ?
                       ${drugCode ? 'and b.drug_code = ?' : ''}
                     order by b.expires_on asc`).all(today, ...(drugCode ? [drugCode] : []));
}

export function adjust(db, { drugCode, units, reason, actorId }) {
  const qty = Number(units);
  if (!Number.isInteger(qty) || qty === 0) throw new HttpError(400, 'bad_units', 'An adjustment needs a non-zero integer.');
  if (!reason || !String(reason).trim()) throw new HttpError(400, 'reason_required', 'An adjustment needs a reason.');
  ensureItem(db, drugCode);
  const current = db.prepare('select on_hand from stock_item where drug_code = ?').get(drugCode).on_hand;
  if (current + qty < 0) throw new HttpError(409, 'insufficient_stock',
    `Adjustment would leave ${current + qty} units of ${drugCode}.`, { drugCode, onHand: current, requested: qty });

  if (qty < 0) {
    // A write-off has to come off the lots too, or the lots would claim stock the balance no longer
    // has. Whatever no lot covers (loose stock) is posted as an unallocated movement.
    // removeUnits moves the balance itself; touching it here too would deduct twice.
    const uncovered = removeUnits(db, { drugCode, units: -qty, kind: 'adjustment', actorId, reason: String(reason).trim() });
    if (uncovered > 0) {
      db.prepare(`insert into stock_movement(drug_code, batch_id, kind, qty, actor_id, reason, at)
                  values (?,?,?,?,?,?,?)`).run(drugCode, null, 'adjustment', -uncovered, actorId ?? null, String(reason).trim(), now());
    }
  } else {
    db.prepare('update stock_item set on_hand = on_hand + ?, updated_at = ? where drug_code = ?').run(qty, now(), drugCode);
    db.prepare(`insert into stock_movement(drug_code, batch_id, kind, qty, actor_id, reason, at)
                values (?,?,?,?,?,?,?)`).run(drugCode, null, 'adjustment', qty, actorId ?? null, String(reason).trim(), now());
  }

  audit(db, { actorId, actorLabel: label(db, actorId), action: 'stock.adjust', entity: 'stock_item', entityId: drugCode,
    detail: { units: qty, reason: String(reason).trim(), from: current, to: current + qty } });
  return stockLevels(db).find((r) => r.drug_code === drugCode);
}

export function expiringSoon(db, { days = 60 } = {}) {
  return db.prepare(`select b.*, d.name from stock_batch b join drug_catalogue d on d.code = b.drug_code
                     where b.qty > 0 and b.expires_on <= date('now', ?)
                     order by b.expires_on asc`).all(`+${Number(days)} days`);
}

/* ---------------------------------------------------------------- opening stock (HM7-31) */

/**
 * The reference states a location's opening quantities once (`VS_ItemLocation`), with a price per location
 * (`VS_ItemLocationPrice`). That is a statement about stock that already existed when the system was adopted, so it is
 * recorded once and never edited — and it is only accepted into an empty shelf, because "opening" stock added on top of
 * live stock would silently invent quantity.
 */
export const openingStock = (db, { lines = [], location = null, note = null, actorId }) => withTx(db, () => {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new HttpError(400, 'no_lines', 'Name at least one drug, lot and quantity.');
  }
  const seen = new Set();
  const prepared = lines.map((line) => {
    const code = String(line?.drugCode ?? '').trim();
    if (!code) throw new HttpError(400, 'drug_required', 'Every opening line needs a drug code.');
    const drug = db.prepare('select code from drug_catalogue where code = ?').get(code);
    if (!drug) throw new HttpError(400, 'unknown_drug', `"${code}" is not in the drug catalogue.`);
    const qty = Number(line.qty);
    if (!Number.isInteger(qty) || qty <= 0) throw new HttpError(400, 'bad_qty', 'Opening quantity must be a positive integer.');
    const cost = Number(line.unitCostCents);
    if (!Number.isInteger(cost) || cost < 0) throw new HttpError(400, 'bad_cost', 'Opening cost must be integer cents ≥ 0.');
    const lot = String(line.lot ?? '').trim();
    if (!lot) throw new HttpError(400, 'lot_required', 'Opening stock needs a lot number.');
    const expires = line.expiresOn == null ? '' : String(line.expiresOn).trim();
    // every batch carries an expiry: stock without one cannot be rotated by FEFO and would silently never expire
    if (!expires) throw new HttpError(400, 'expiry_required', 'Opening stock needs an expiry date for its lot.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expires)) throw new HttpError(400, 'bad_expiry', 'Expiry must be YYYY-MM-DD.');
    // Opening stock is a one-off statement about what existed before the system was used. It is accepted only for a
    // drug the system has never held: a live batch, an exhausted batch or an earlier opening all disqualify it.
    // Checking only live quantity was the hole — dispensing the opening down to zero would have made the drug
    // "empty" again and let the same stock be declared a second time.
    const everHeld = db.prepare('select count(*) as n from stock_batch where drug_code = ?').get(code).n;
    const openedBefore = db.prepare('select count(*) as n from stock_opening where drug_code = ?').get(code).n;
    if (everHeld > 0 || openedBefore > 0) {
      throw new HttpError(409, 'opening_not_empty', `${code} has been held before: record a receipt, not a second opening.`);
    }
    const key = code + ' ' + lot;
    if (seen.has(key)) throw new HttpError(400, 'duplicate_lot', `${code} lot ${lot} appears twice in the opening.`);
    seen.add(key);
    return { code, qty, cost, lot, expires };
  });

  let totalCost = 0;
  for (const line of prepared) {
    db.prepare(`insert into stock_opening (drug_code, lot, expires_on, qty, unit_cost_cents, location, note, actor_id)
                values (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(line.code, line.lot, line.expires, line.qty, line.cost,
        location == null ? null : String(location).trim() || null,
        note == null ? null : String(note).trim() || null, actorId);
    db.prepare('insert into stock_batch (drug_code, lot, expires_on, qty, unit_cost_cents) values (?, ?, ?, ?, ?)')
      .run(line.code, line.lot, line.expires, line.qty, line.cost);
    db.prepare(`insert into stock_item (drug_code, on_hand, updated_at) values (?, ?, ?)
                on conflict(drug_code) do update set on_hand = on_hand + ?, updated_at = ?`)
      .run(line.code, line.qty, now(), line.qty, now());
    totalCost += line.qty * line.cost;
  }
  audit(db, { actorId, action: 'stock.opening', entity: 'stock_opening', entityId: null,
    detail: { lines: prepared.length, totalCost, location } });
  return { lines: prepared.length, totalCostCents: totalCost, location };
});

export function openingStockRecords(db, { drugCode = null, limit = 100 } = {}) {
  const where = drugCode ? 'where o.drug_code = ?' : '';
  const params = drugCode ? [drugCode, Math.min(Number(limit) || 100, 500)] : [Math.min(Number(limit) || 100, 500)];
  return db.prepare(`select o.*, d.name as drug_name, u.display_name as actor
                     from stock_opening o
                     join drug_catalogue d on d.code = o.drug_code
                     join app_user u on u.id = o.actor_id
                     ${where} order by o.at desc, o.id desc limit ?`).all(...params);
}

/**
 * Put units back into the exact lot they came from. A return that cannot name its batch would have to guess a lot, and
 * a guess is how the wrong expiry ends up on a shelf.
 */
export function restockBatch(db, { batchId, units, actorId = null, reference = null }) {
  const qty = Number(units);
  if (!Number.isInteger(qty) || qty <= 0) throw new HttpError(400, 'bad_units', 'Restock units must be a positive integer.');
  const batch = db.prepare('select * from stock_batch where id = ?').get(batchId);
  if (!batch) throw new HttpError(404, 'batch_not_found', 'No such batch.');
  db.prepare('update stock_batch set qty = qty + ? where id = ?').run(qty, batchId);
  db.prepare(`insert into stock_item (drug_code, on_hand, updated_at) values (?, ?, ?)
              on conflict(drug_code) do update set on_hand = on_hand + ?, updated_at = ?`)
    .run(batch.drug_code, qty, now(), qty, now());
  audit(db, { actorId, action: 'stock.restock', entity: 'stock_batch', entityId: batchId,
    detail: { drugCode: batch.drug_code, units: qty, lot: batch.lot, reference } });
  return { batchId, drugCode: batch.drug_code, units: qty };
}
