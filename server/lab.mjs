/**
 * Laboratory and imaging worklists.
 *
 * Orders, specimens and results already exist, so this module adds interpretation and process rather
 * than a second data model: results are flagged against the catalogue reference range, critical values
 * raise an alert that is audited, the specimen trail is append-only, and an imaging order carries a
 * structured report with findings, impression and severity.
 *
 * A result written without a flag is not trusted: the flag is computed here from `test_catalogue`, so a
 * client cannot mark a critical sodium as normal.
 */

import { audit, now } from '../db/lib.mjs';
import { withTx } from '../db/tx.mjs';
import { HttpError } from './errors.mjs';

/** Grade a numeric result against the catalogue range. Pure, exported for tests. */
export function grade({ value, low, high, criticalLow = null, criticalHigh = null }) {
  if (value == null || low == null || high == null) return { flag: 'unknown', critical: false };
  // a critical limit is data, not an inference: halving the reference range would invent a threshold
  if (criticalLow != null && value < criticalLow) return { flag: 'critical', detail: 'critical_low', critical: true };
  if (criticalHigh != null && value > criticalHigh) return { flag: 'critical', detail: 'critical_high', critical: true };
  if (value < low) return { flag: 'low', critical: false };
  if (value > high) return { flag: 'high', critical: false };
  return { flag: 'normal', critical: false };
}

export function labWorklist(db, { kind = null, status = null, specimenStatus = null } = {}) {
  const where = ["o.kind in ('lab','imaging')"], params = [];
  if (kind) { where.push('o.kind = ?'); params.push(kind); }
  if (status) { where.push('o.status = ?'); params.push(status); }
  if (specimenStatus) { where.push('s.status = ?'); params.push(specimenStatus); }
  return db.prepare(`select o.id, o.kind, o.code, o.label, o.priority, o.status, o.ordered_at,
                            e.id as encounter_id, p.mrn, p.given_name || ' ' || p.family_name as patient_name,
                            s.id as specimen_id, s.accession, s.status as specimen_status,
                            (select count(*) from result r where r.order_id = o.id and r.status = 'final') results,
                            (select r.flag from result r where r.order_id = o.id order by r.id desc limit 1) last_flag,
                            (select count(*) from radiology_report rr where rr.order_id = o.id and rr.status = 'final') reports
                     from clinical_order o
                     join encounter e on e.id = o.encounter_id
                     join patient p on p.id = e.patient_id
                     left join specimen s on s.order_id = o.id
                     where ${where.join(' and ')}
                     order by case o.priority when 'stat' then 0 when 'urgent' then 1 else 2 end, o.ordered_at`).all(...params);
}

export const recordSpecimenEvent = (db, { specimenId, kind, note = null, actorId = null }) => withTx(db, () => {
  if (!['collected', 'received', 'rejected', 'processed', 'cancelled'].includes(kind)) {
    throw new HttpError(400, 'invalid_kind', 'unknown specimen event');
  }
  const sp = db.prepare('select * from specimen where id = ?').get(specimenId);
  if (!sp) throw new HttpError(404, 'specimen_not_found', 'no such specimen');
  if (kind === 'rejected' && !note) throw new HttpError(400, 'reason_required', 'a rejection needs a reason');
  db.prepare('insert into specimen_event(specimen_id, kind, note, at, actor_id) values (?, ?, ?, ?, ?)')
    .run(specimenId, kind, note, now(), actorId);
  const status = kind === 'rejected' ? 'rejected' : kind === 'collected' ? 'collected'
    : kind === 'received' ? 'received' : kind === 'processed' ? 'processed' : sp.status;
  db.prepare('update specimen set status = ?, reject_reason = ? where id = ?')
    .run(status, kind === 'rejected' ? String(note).trim() : sp.reject_reason ?? null, specimenId);
  audit(db, { actorId, action: `specimen.${kind}`, entity: 'specimen', entityId: specimenId });
  return { specimenId, status, events: specimenEvents(db, { specimenId }) };
});

export function specimenEvents(db, { specimenId }) {
  return db.prepare(`select se.*, u.display_name as actor from specimen_event se
                     left join app_user u on u.id = se.actor_id
                     where se.specimen_id = ? order by se.id`).all(specimenId);
}

/** Enter a numeric result and let the catalogue decide the flag. */
export const enterResult = (db, { orderId, value, unit = null, comment = null, actorId = null }) =>
  withTx(db, () => {
    const order = db.prepare('select * from clinical_order where id = ?').get(orderId);
    if (!order) throw new HttpError(404, 'order_not_found', 'no such order');
    if (order.status === 'cancelled') throw new HttpError(409, 'order_cancelled', 'this order was cancelled');
    if (order.kind === 'lab' && order.status === 'ordered') {
      throw new HttpError(409, 'not_collected', 'collect a specimen before resulting a lab order');
    }
    const test = db.prepare('select * from test_catalogue where code = ?').get(order.code);
    const numeric = value == null ? null : Number(value);
    if (numeric != null && !Number.isFinite(numeric)) throw new HttpError(400, 'invalid_value', 'value must be a number');
    const graded = grade({ value: numeric, low: test?.ref_low ?? null, high: test?.ref_high ?? null,
      criticalLow: test?.critical_low ?? null, criticalHigh: test?.critical_high ?? null });

    const previous = db.prepare("select id from result where order_id = ? and status in ('final','amended') order by id desc").get(orderId);
    const res = db.prepare(`insert into result(order_id, reported_by, reported_at, value_num, unit, ref_range,
                                              flag, flag_detail, comment, status, supersedes_id)
                            values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(orderId, actorId, now(), numeric, unit ?? test?.unit ?? null,
        test?.ref_text ?? (test ? `${test.ref_low}-${test.ref_high}` : null), graded.flag, graded.detail ?? null,
        comment, previous ? 'amended' : 'final', previous?.id ?? null);
    db.prepare("update clinical_order set status = 'resulted' where id = ?").run(orderId);
    audit(db, { actorId, action: 'result.enter', entity: 'clinical_order', entityId: orderId,
      detail: { flag: graded.flag, critical: graded.critical } });
    return { resultId: Number(res.lastInsertRowid), flag: graded.flag, detail: graded.detail ?? null, critical: graded.critical,
      reference: test?.ref_text ?? null, alert: graded.critical
        ? 'CRITICAL VALUE: notify the responsible clinician now' : null };
  });

export const createRadiologyReport = (db, { orderId, findings = null, impression, severity = 'routine',
  documentId = null, actorId = null }) => withTx(db, () => {
  const order = db.prepare("select * from clinical_order where id = ? and kind = 'imaging'").get(orderId);
  if (!order) throw new HttpError(404, 'imaging_order_not_found', 'no imaging order with that id');
  if (!impression || !String(impression).trim()) throw new HttpError(400, 'impression_required', 'a report needs an impression');
  if (!['routine', 'urgent', 'critical'].includes(severity)) throw new HttpError(400, 'invalid_severity', 'severity must be routine, urgent or critical');
  try {
    const res = db.prepare(`insert into radiology_report(order_id, findings, impression, severity, document_id, reported_by, reported_at)
                            values (?, ?, ?, ?, ?, ?, ?)`)
      .run(orderId, findings, String(impression).trim(), severity, documentId, actorId, now());
    audit(db, { actorId, action: 'radiology.report', entity: 'clinical_order', entityId: orderId, detail: { severity } });
    return db.prepare('select * from radiology_report where id = ?').get(Number(res.lastInsertRowid));
  } catch (err) {
    if (/UNIQUE/.test(err?.message ?? '')) throw new HttpError(409, 'draft_exists', 'this order already has a draft report');
    throw err;
  }
});

export const finalizeRadiologyReport = (db, { reportId, actorId = null }) => withTx(db, () => {
  const rep = db.prepare('select * from radiology_report where id = ?').get(reportId);
  if (!rep) throw new HttpError(404, 'report_not_found', 'no such report');
  if (rep.status === 'final') throw new HttpError(409, 'already_final', 'the report is already final');
  const changed = db.prepare("update radiology_report set status = 'final', version = version + 1 where id = ? and version = ?")
    .run(reportId, rep.version).changes;
  if (changed !== 1) throw new HttpError(409, 'stale_version', 'the report changed underneath you');
  db.prepare("update clinical_order set status = 'resulted' where id = ?").run(rep.order_id);
  audit(db, { actorId, action: 'radiology.finalize', entity: 'clinical_order', entityId: rep.order_id });
  return db.prepare('select * from radiology_report where id = ?').get(reportId);
});

export function reportsForOrder(db, { orderId }) {
  return db.prepare(`select rr.*, u.display_name as reporter from radiology_report rr
                     left join app_user u on u.id = rr.reported_by
                     where rr.order_id = ? order by rr.id`).all(orderId);
}
