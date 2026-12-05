/**
 * Stock take — a count document, not a bigger adjustment button.
 *
 * Opening a take snapshots the expected balance of every item the caller names (or of everything on hand), so the
 * variance is measured against the balance at the moment the count started rather than against whatever the
 * balance happens to be when it is posted. Posting applies each variance once through `stock.adjust`, marks the
 * document posted, and a trigger refuses any later edit of its lines.
 */

import { withTx } from '../db/tx.mjs';
import { syncLedger } from './gl-sync.mjs';
import { HttpError } from './errors.mjs';
import { adjust } from './stock.mjs';

const now = () => new Date().toISOString();

function series(db) {
  const day = now().slice(0, 10).replace(/-/g, '');
  const n = db.prepare(`select count(*) c from stock_take where reference like ?`).get(`ST-${day}-%`).c + 1;
  return `ST-${day}-${String(n).padStart(4, '0')}`;
}

const shape = (t) => ({
  id: t.id, reference: t.reference, status: t.status, note: t.note,
  countedBy: t.counted_by, postedBy: t.posted_by, createdAt: t.created_at, postedAt: t.posted_at,
});

function takeRow(db, id) {
  const t = db.prepare('select * from stock_take where id = ?').get(Number(id));
  if (!t) throw new HttpError(404, 'take_not_found', 'No such stock take.');
  return t;
}

export function listTakes(db) {
  return db.prepare("select * from stock_take order by id desc limit 50").all().map(shape);
}

export function getTake(db, { id }) {
  const t = takeRow(db, id);
  const lines = db.prepare(`select l.*, d.name from stock_take_line l join drug_catalogue d on d.code = l.drug_code
                            where l.take_id = ? order by d.name`).all(Number(id));
  return {
    ...shape(t),
    lines: lines.map((l) => ({
      drugCode: l.drug_code, name: l.name, expectedUnits: l.expected_units,
      countedUnits: l.counted_units, unitCostCents: l.unit_cost_cents, varianceUnits: l.variance_units,
    })),
    varianceUnits: lines.reduce((s, l) => s + (l.variance_units ?? 0), 0),
    counted: lines.filter((l) => l.counted_units !== null).length,
    total: lines.length,
  };
}

export function openTake(db, { note = null, drugCodes = null, actorId = null }) {
  return withTx(db, () => {
    const items = drugCodes?.length
      ? drugCodes.map((c) => db.prepare('select drug_code, on_hand from stock_item where drug_code = ?').get(String(c)))
          .filter(Boolean)
      : db.prepare('select drug_code, on_hand from stock_item order by drug_code').all();
    if (!items.length) throw new HttpError(400, 'nothing_to_count', 'There is no stock to count.');

    const reference = series(db);
    const { lastInsertRowid } = db.prepare('insert into stock_take (reference, note, counted_by) values (?,?,?)')
      .run(reference, note, actorId ?? null);
    const id = Number(lastInsertRowid);
    const insert = db.prepare('insert into stock_take_line (take_id, drug_code, expected_units, unit_cost_cents) values (?,?,?,?)');
    for (const i of items) {
      const cost = db.prepare(`select coalesce(avg(unit_cost_cents), 0) c from stock_batch
                               where drug_code = ? and qty > 0 and unit_cost_cents is not null`).get(i.drug_code).c;
      insert.run(id, i.drug_code, i.on_hand, Math.round(cost) || null);
    }
    db.prepare(`insert into audit_event (actor_id, action, entity, entity_id, detail) values (?,?,?,?,?)`)
      .run(actorId ?? null, 'stock_take.open', 'stock_take', id, JSON.stringify({ reference, lines: items.length }));
    return getTake(db, { id });
  });
}

export function recordCount(db, { id, drugCode, countedUnits, unitCostCents = null }) {
  return withTx(db, () => {
    const t = takeRow(db, id);
    if (t.status !== 'counting') throw new HttpError(409, 'take_closed', `This take is ${t.status}.`);
    const n = Number(countedUnits);
    if (!Number.isInteger(n) || n < 0) throw new HttpError(400, 'bad_count', 'A count is a whole number, zero or more.');
    const line = db.prepare('select * from stock_take_line where take_id = ? and drug_code = ?').get(Number(id), String(drugCode));
    if (!line) throw new HttpError(404, 'line_not_found', `${drugCode} is not on this take.`);
    db.prepare('update stock_take_line set counted_units = ?, unit_cost_cents = coalesce(?, unit_cost_cents) where id = ?')
      .run(n, unitCostCents === null ? null : Number(unitCostCents), line.id);
    return getTake(db, { id });
  });
}

/**
 * Post the variances. Every count must be entered first: posting a half-counted sheet would silently treat the
 * uncounted items as correct, which is the failure mode a stock take exists to prevent.
 */
export function postTake(db, { id, actorId = null }) {
  return withTx(db, () => {
    const t = takeRow(db, id);
    if (t.status !== 'counting') throw new HttpError(409, 'take_closed', `This take is already ${t.status}.`);
    const lines = db.prepare('select * from stock_take_line where take_id = ?').all(Number(id));
    const uncounted = lines.filter((l) => l.counted_units === null);
    if (uncounted.length) {
      throw new HttpError(422, 'count_incomplete',
        `${uncounted.length} item${uncounted.length === 1 ? '' : 's'} still uncounted.`,
        { uncounted: uncounted.slice(0, 5).map((l) => l.drug_code) });
    }

    // A count is only meaningful against the balance it started from. If stock moved in between (a
    // receipt, a dispense, a return), posting the old variance would apply a correction to a number
    // nobody counted. Refuse and let the counter resync or open a new sheet.
    const drifted = [];
    for (const l of lines) {
      const now = db.prepare('select on_hand from stock_item where drug_code = ?').get(l.drug_code)?.on_hand ?? 0;
      if (now !== l.expected_units) drifted.push({ drugCode: l.drug_code, expected: l.expected_units, now });
    }
    if (drifted.length) {
      throw new HttpError(409, 'count_stale',
        `${drifted.length} item${drifted.length === 1 ? '' : 's'} moved since the count started; resync or recount before posting.`,
        { drifted: drifted.slice(0, 5) });
    }

    let moved = 0;
    for (const l of lines) {
      const variance = l.counted_units - l.expected_units;
      if (variance === 0) continue;
      adjust(db, {
        drugCode: l.drug_code, units: variance, actorId,
        reason: `stock take ${t.reference}${t.note ? ' — ' + t.note : ''}`,
      });
      moved += 1;
    }
    db.prepare("update stock_take set status = 'posted', posted_by = ?, posted_at = ? where id = ?")
      .run(actorId ?? null, now(), Number(id));
    db.prepare(`insert into audit_event (actor_id, action, entity, entity_id, detail) values (?,?,?,?,?)`)
      .run(actorId ?? null, 'stock_take.post', 'stock_take', Number(id),
        JSON.stringify({ reference: t.reference, adjusted: moved, variance: lines.reduce((s, l) => s + (l.counted_units - l.expected_units), 0) }));
    // the variances have just moved stock: the ledger recognises them at the lots' cost, in this transaction
    syncLedger(db);
    return getTake(db, { id });
  });
}

/**
 * Resync a counting sheet with reality: every line's expectation becomes the current balance, so the only
 * variance left is what was genuinely counted wrong. Used after a receipt or dispense while counting.
 */
/**
 * Re-baseline a counting sheet after stock moved under it — without destroying the count.
 *
 * The physical count is evidence: it is what somebody found on the shelf, and overwriting it with the system
 * balance makes a genuine discrepancy disappear. So the figures being replaced are written to
 * `stock_take_line_history`, the expectation becomes the current balance, and the drifted line goes back to
 * **uncounted**. The sheet then refuses to post (`count_incomplete`) until a human recounts those lines, which is
 * the only honest way to decide whether the variance was real.
 */
export function resyncTake(db, { id, reason, actorId = null }) {
  const why = typeof reason === 'string' ? reason.trim() : '';
  if (!why) throw new HttpError(400, 'reason_required', 'Say why the sheet is being re-baselined.');
  return withTx(db, () => {
    const t = takeRow(db, id);
    if (t.status !== 'counting') throw new HttpError(409, 'take_closed', `This take is ${t.status}.`);
    const lines = db.prepare('select * from stock_take_line where take_id = ?').all(Number(id));
    const drifted = [];
    for (const l of lines) {
      const now = db.prepare('select on_hand from stock_item where drug_code = ?').get(l.drug_code)?.on_hand ?? 0;
      if (now === l.expected_units) continue;
      db.prepare(`insert into stock_take_line_history
          (take_id, line_id, drug_code, expected_units, counted_units, new_expected_units, reason, actor_id)
          values (?,?,?,?,?,?,?,?)`)
        .run(Number(id), l.id, l.drug_code, l.expected_units, l.counted_units, now, why, actorId ?? null);
      // the count is dropped back to uncounted on purpose: it was measured against a balance that no longer exists
      db.prepare('update stock_take_line set expected_units = ?, counted_units = null where id = ?').run(now, l.id);
      drifted.push({ drugCode: l.drug_code, wasExpected: l.expected_units, wasCounted: l.counted_units, now });
    }
    db.prepare(`insert into audit_event (actor_id, action, entity, entity_id, detail) values (?,?,?,?,?)`)
      .run(actorId ?? null, 'stock_take.resync', 'stock_take', Number(id),
        JSON.stringify({ reference: t.reference, reason: why, changed: drifted.length, drifted: drifted.slice(0, 5) }));
    return { ...getTake(db, { id }), resynced: drifted, needsRecount: drifted.map((d) => d.drugCode) };
  });
}

/** Valuation: count value from lot cost where known, balance times last known cost otherwise. */
export function valuation(db) {
  const rows = db.prepare(`select s.drug_code, d.name, s.on_hand,
                                  (select coalesce(round(avg(unit_cost_cents)), 0) from stock_batch b
                                    where b.drug_code = s.drug_code and b.qty > 0 and b.unit_cost_cents is not null) as cost
                           from stock_item s join drug_catalogue d on d.code = s.drug_code
                           order by d.name`).all();
  const items = rows.map((r) => ({
    drugCode: r.drug_code, name: r.name, onHand: r.on_hand,
    unitCostCents: r.cost || 0, valueCents: (r.cost || 0) * r.on_hand,
    costed: Boolean(r.cost),
  }));
  return {
    items,
    totalValueCents: items.reduce((s, i) => s + i.valueCents, 0),
    uncostedItems: items.filter((i) => !i.costed).length,
  };
}
