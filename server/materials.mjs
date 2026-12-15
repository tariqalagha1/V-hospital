/**
 * Patient materials — the reference's bill of materials, issued.
 *
 * `VS_BillOfMaterials` names a final item and lists the components it is made of; `VS_PatientTreatment` records what
 * was actually given to a patient against a code, with its cost and whether it is billable. Reproduced here as: a kit
 * definition, an issue that consumes stock and writes one row per component, and a return that puts stock back.
 *
 * Cost comes from the lots that were actually drawn (FEFO), so the material carries the price the pharmacy paid rather
 * than a catalogue guess; billing uses the drug's tariff when the owner has set one.
 */

import { updateLine, removeLine } from './billing.mjs';
import { withTx } from '../db/tx.mjs';
import { audit, now } from '../db/lib.mjs';
import { HttpError } from './errors.mjs';
import { deduct, restockBatch } from './stock.mjs';
import { createInvoice, addLine } from './billing.mjs';

const clean = (v) => (v == null ? null : String(v).trim() || null);

export function listBoms(db) {
  return db.prepare(`select b.*, (select count(*) from bom_line l where l.bom_code = b.code) as lines
                     from bill_of_materials b where b.active = 1 order by b.name`).all();
}

export function bomDetail(db, code) {
  const bom = db.prepare('select * from bill_of_materials where code = ?').get(code);
  if (!bom) throw new HttpError(404, 'bom_not_found', 'No such bill of materials.');
  bom.lines = db.prepare(`select l.*, d.name as item_name from bom_line l
                          join drug_catalogue d on d.code = l.item_code where l.bom_code = ? order by l.id`).all(code);
  return bom;
}

export const addBom = (db, { code, name, finalItemCode = null, note = null, lines = [], actorId }) => withTx(db, () => {
  const key = clean(code);
  if (!key) throw new HttpError(400, 'code_required', 'A kit needs a code.');
  if (!clean(name)) throw new HttpError(400, 'name_required', 'A kit needs a name.');
  if (db.prepare('select code from bill_of_materials where code = ?').get(key)) {
    throw new HttpError(409, 'bom_exists', `${key} already exists.`);
  }
  if (!Array.isArray(lines) || lines.length === 0) throw new HttpError(400, 'no_lines', 'A kit needs at least one component.');
  db.prepare('insert into bill_of_materials (code, name, final_item_code, note) values (?, ?, ?, ?)')
    .run(key, clean(name), clean(finalItemCode), clean(note));
  for (const line of lines) {
    const item = clean(line?.itemCode);
    if (!item) throw new HttpError(400, 'item_required', 'Every kit line names an item.');
    if (!db.prepare('select code from drug_catalogue where code = ?').get(item)) {
      throw new HttpError(400, 'unknown_item', `"${item}" is not in the catalogue.`);
    }
    const qty = Number(line.qty);
    if (!Number.isInteger(qty) || qty <= 0) throw new HttpError(400, 'bad_qty', 'Kit quantities are positive integers.');
    db.prepare('insert into bom_line (bom_code, item_code, qty) values (?, ?, ?)').run(key, item, qty);
  }
  audit(db, { actorId, action: 'bom.create', entity: 'bill_of_materials', entityId: null,
    detail: { code: key, lines: lines.length } });
  return bomDetail(db, key);
});

/** The invoice for this encounter, created on demand so materials are billed where they are issued. */
function invoiceFor(db, encounterId, actorId) {
  const existing = db.prepare("select id from invoice where encounter_id = ? and status <> 'void' order by id desc limit 1")
    .get(encounterId);
  if (existing) return existing.id;
  const enc = db.prepare('select patient_id from encounter where id = ?').get(encounterId);
  const inv = createInvoice(db, { patientId: enc.patient_id, encounterId, actorId, lines: [] });
  return inv.id;
}

export const issueMaterials = (db, { encounterId, bomCode = null, items = [], note = null, actorId }) => withTx(db, () => {
  const enc = db.prepare('select id, patient_id from encounter where id = ?').get(encounterId);
  if (!enc) throw new HttpError(404, 'encounter_not_found', 'No such encounter.');

  let wanted = items;
  if (bomCode) wanted = bomDetail(db, bomCode).lines.map((l) => ({ drugCode: l.item_code, qty: l.qty }));
  if (!Array.isArray(wanted) || wanted.length === 0) throw new HttpError(400, 'no_items', 'Name a kit or at least one item.');

  // stock is checked and drawn per line, then billed once per issued material
  const issued = [];
  for (const item of wanted) {
    const code = clean(item?.drugCode);
    if (!code) throw new HttpError(400, 'item_required', 'Every issued material names an item.');
    const qty = Number(item.qty ?? item.units);
    if (!Number.isInteger(qty) || qty <= 0) throw new HttpError(400, 'bad_qty', 'Issued quantities are positive integers.');
    const moved = deduct(db, { drugCode: code, units: qty, reference: `material:${encounterId}`, actorId });
    // cost is what the lots actually cost; an uncosted lot is unknown, not free, so it is reported rather than
    // silently averaged in as zero
    const costedDraws = (moved.draws ?? []).filter((d) => d.unitCostCents != null);
    const unitCost = costedDraws.length
      ? Math.round(costedDraws.reduce((s, d) => s + d.qty * d.unitCostCents, 0) / Math.max(costedDraws.reduce((s, d) => s + d.qty, 0), 1))
      : 0;
    const uncosted = (moved.draws ?? []).some((d) => d.unitCostCents == null);
    const info = db.prepare(`insert into patient_material (encounter_id, bom_code, item_code, qty, unit_cost_cents, actor_id)
                             values (?, ?, ?, ?, ?, ?)`)
      .run(encounterId, clean(bomCode), code, moved.units, unitCost, actorId);
    const materialId = Number(info.lastInsertRowid);
    for (const d of moved.draws ?? []) {
      db.prepare('insert into patient_material_batch (material_id, batch_id, qty) values (?, ?, ?)')
        .run(materialId, d.batchId, d.qty);
    }
    issued.push({ id: materialId, code, qty: moved.units, unitCost, uncostedCost: uncosted });
  }

  // billed from the tariff where the owner has priced the item; the line names the material row, so it cannot be
  // charged twice for the same issue
  const invoiceId = invoiceFor(db, encounterId, actorId);
  const tariff = db.prepare("select code, unit_cents from price_item where kind = 'drug' and code = ? and active = 1");
  let charged = 0;
  for (const row of issued) {
    const price = tariff.get(row.code);
    const amount = price ? price.unit_cents * row.qty : 0;
    addLine(db, { invoiceId, kind: 'drug', refId: row.id, description: `${row.code} issued`,
      qty: row.qty, unitCents: price ? price.unit_cents : 0, priceCode: price ? price.code : null, internalPricing: true });
    db.prepare('update patient_material set charged_cents = ? where id = ?').run(amount, row.id);
    charged += amount;
  }

  audit(db, { actorId, action: 'material.issue', entity: 'patient_material', entityId: null,
    detail: { encounterId, bomCode, items: issued.length, charged } });
  return { encounterId, issued, chargedCents: charged, invoiceId };
});

export function materialsFor(db, { encounterId }) {
  return db.prepare(`select m.*, d.name as item_name, u.display_name as actor, b.name as bom_name
                     from patient_material m
                     join drug_catalogue d on d.code = m.item_code
                     join app_user u on u.id = m.actor_id
                     left join bill_of_materials b on b.code = m.bom_code
                     where m.encounter_id = ? order by m.at desc, m.id desc`).all(encounterId);
}

/**
 * Returning issued material puts the units back and reverses the charge. It does not delete the issue: the row stays
 * with its reason, because what left the pharmacy is part of the record.
 */
export const returnMaterial = (db, { materialId, units = null, reason, actorId }) => withTx(db, () => {
  const row = db.prepare('select * from patient_material where id = ?').get(materialId);
  if (!row) throw new HttpError(404, 'material_not_found', 'No such issued material.');
  const alreadyBack = Number(row.returned_units ?? 0);
  if (row.status === 'returned' || alreadyBack >= row.qty) {
    throw new HttpError(409, 'already_returned', 'Every unit from that issue has been returned.');
  }
  const why = clean(reason);
  if (!why) throw new HttpError(400, 'reason_required', 'Returning material needs a reason.');
  const qty = units == null ? row.qty : Number(units);
  if (!Number.isInteger(qty) || qty <= 0 || qty > row.qty - alreadyBack) {
    throw new HttpError(400, 'bad_units', `Return between 1 and ${row.qty - alreadyBack} units.`);
  }
  // put the units back into the lots they came from, proportionally — never into a guessed batch
  const lots = db.prepare('select * from patient_material_batch where material_id = ? order by id').all(materialId);
  let left = qty;
  for (const lot of lots) {
    if (left <= 0) break;
    const share = Math.min(lot.qty, left);
    restockBatch(db, { batchId: lot.batch_id, units: share, actorId, reference: `material-return:${materialId}` });
    left -= share;
  }
  if (left > 0) {
    throw new HttpError(409, 'batch_missing', 'The lots this material came from are no longer available; restock manually.');
  }
  // The invoice must follow the return, or the patient pays for material that is back on the shelf. The line is found
  // by the material row it names, so this can only ever adjust its own charge.
  const refund = Math.round(row.charged_cents * (qty / row.qty));
  try {
    const line = db.prepare("select * from invoice_line where kind = 'drug' and ref_id = ? order by id desc limit 1").get(materialId);
    if (line) {
      const inv = db.prepare('select * from invoice where id = ?').get(line.invoice_id);
      if (inv && inv.status !== 'void') {
        const returnedSoFar = Number(row.returned_units ?? 0);
        const kept = Math.max(0, row.qty - (returnedSoFar + qty));
        if (kept === 0) removeLine(db, { invoiceId: line.invoice_id, lineId: line.id, expectedVersion: inv.version, actorId });
        else updateLine(db, { invoiceId: line.invoice_id, lineId: line.id, qty: kept, unitCents: line.unit_cents, expectedVersion: inv.version, actorId });
      }
    }
  } catch (err) {
    if (!err?.code) throw err;
    // an invoice that has already moved (paid/void) is not silently edited; the refund stands as a credit to be reconciled
  }
  const nowReturned = Number(row.returned_units ?? 0) + qty;
  db.prepare(`update patient_material set returned_units = ?, return_reason = ?, returned_at = ?,
              status = case when ? >= qty then 'returned' else status end,
              charged_cents = charged_cents - ? where id = ?`)
    .run(nowReturned, why, now(), nowReturned, refund, materialId);
  audit(db, { actorId, action: 'material.return', entity: 'patient_material', entityId: materialId,
    detail: { units: qty, refund, reason: why } });
  return db.prepare('select * from patient_material where id = ?').get(materialId);
});
