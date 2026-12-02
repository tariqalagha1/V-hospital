/**
 * HL7 v2 inbound ingestion.
 *
 * Supported: ADT^A01/A04/A08 (patient), ORM^O01 (order), ORU^R01 (result).
 * Everything else is rejected with an application error ACK, never silently dropped.
 *
 * Duplicate protection is by MSH-10 (message control id): the sender's retry gets an ACK
 * (accepted) but the message is not applied twice.
 */

import { withTx } from '../../db/tx.mjs';
import { hit } from '../failpoint.mjs';
import { audit } from '../../db/lib.mjs';
import { parseMessage, field as f, component as c, messageType, parseHl7Date, parseTimestamp, unescape } from './parser.mjs';
import { addResult } from '../orders.mjs';

const SUPPORTED_VERSION = /^2\.[3-7]/;
const SEX = { M: 'male', F: 'female', O: 'other', U: 'unknown', A: 'unknown', N: 'unknown' };
const ABNORMAL = { H: 'high', L: 'low', HH: 'critical', LL: 'critical', N: 'normal', A: 'high' };

const nowIso = () => new Date().toISOString();

function systemUserId(db) {
  const row = db.prepare("select id from app_user where username = 'system.hl7'").get();
  if (!row) throw new Error('HL7 interface account is missing (schema v5 should have created it)');
  return row.id;
}

/* ---------------------------------------------------------------- ACK */

export function buildAck({ controlId, ackId, code, text = null, version = '2.5', inbound = null }) {
  const msh = inbound?.segments?.[0] ?? null;
  const theirApp = msh ? (f(msh, 3) ?? '') : '';
  const theirFac = msh ? (f(msh, 4) ?? '') : '';
  const ourApp = msh ? (f(msh, 5) ?? 'VH') : 'VH';
  const ourFac = msh ? (f(msh, 6) ?? 'ED') : 'ED';
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const fields = [
    'MSH', '^~\\&', ourApp, ourFac, theirApp, theirFac, ts, '', `ACK^${inbound?.trigger ?? 'A08'}`, ackId, 'P', version,
  ];
  const lines = [fields.join('|')];
  const msa = ['MSA', code, controlId ?? ''];
  if (text) msa.push(text.replace(/[|\r\n]/g, ' ').slice(0, 200));
  lines.push(msa.join('|'));
  return lines.join('\r');
}

/* ---------------------------------------------------------------- validation */

function validate(msg) {
  const msh = msg.segments[0];
  const controlId = f(msh, 10);
  if (!controlId) return { error: 'MSH-10 message control id is required', code: 'AR' };
  const version = f(msh, 12);
  if (!version) return { error: 'MSH-12 version is required', code: 'AR' };
  if (!SUPPORTED_VERSION.test(version)) return { error: `unsupported HL7 version ${version} (expected 2.3–2.7)`, code: 'AR' };
  const { messageType: type } = messageType(msg);
  if (!type) return { error: 'MSH-9 message type is required', code: 'AR' };
  if (!['ADT', 'ORM', 'ORU'].includes(type)) return { error: `unsupported message type ${type}`, code: 'AR' };
  return { controlId, version, type };
}

/* ---------------------------------------------------------------- handlers */

function upsertPatient(db, msg, actorId) {
  const pid = msg.get('PID');
  if (!pid) throw Object.assign(new Error('PID segment is required for ADT messages'), { ackCode: 'AE' });
  const mrn = c(f(pid, 3), 1);
  if (!mrn) throw Object.assign(new Error('PID-3 patient identifier is required'), { ackCode: 'AE' });

  const name = f(pid, 5) ?? '';
  const family = c(name, 1) ?? 'Unknown';
  const given = c(name, 2) ?? 'Unknown';
  const dob = parseHl7Date(f(pid, 7));
  const sex = SEX[String(f(pid, 8) ?? '').toUpperCase()] ?? 'unknown';
  const phone = c(f(pid, 13), 1) ?? null;

  const existing = db.prepare('select * from patient where mrn = ?').get(mrn);
  if (existing) {
    db.prepare(`update patient set given_name = coalesce(?, given_name), family_name = coalesce(?, family_name),
                date_of_birth = coalesce(?, date_of_birth), sex = coalesce(?, sex), phone = coalesce(?, phone),
                updated_at = ?
                where id = ?`)
      .run(given !== 'Unknown' ? given : null, family !== 'Unknown' ? family : null, dob, sex === 'unknown' ? null : sex, phone, nowIso(), existing.id);
    audit(db, { actorId, actorLabel: 'HL7 interface', action: 'hl7.patient_update', entity: 'patient', entityId: existing.id, detail: { mrn } });
    return existing.id;
  }

  const res = db.prepare(`insert into patient(mrn, given_name, family_name, date_of_birth, sex, phone)
                          values (?,?,?,?,?,?)`).run(mrn, given, family, dob, sex, phone);
  const id = Number(res.lastInsertRowid);
  audit(db, { actorId, actorLabel: 'HL7 interface', action: 'hl7.patient_create', entity: 'patient', entityId: id, detail: { mrn } });
  return id;
}

function findPatient(db, msg) {
  const pid = msg.get('PID');
  const mrn = pid ? c(f(pid, 3), 1) : null;
  if (!mrn) throw Object.assign(new Error('PID-3 patient identifier is required'), { ackCode: 'AE' });
  const patient = db.prepare('select id from patient where mrn = ? and deleted_at is null').get(mrn);
  if (!patient) throw Object.assign(new Error(`unknown patient ${mrn}`), { ackCode: 'AE' });
  return { patientId: patient.id, mrn };
}

function createOrderFromOrm(db, msg, actorId) {
  const { patientId, mrn } = findPatient(db, msg);
  const orc = msg.get('ORC');
  const obr = msg.get('OBR');
  if (!obr) throw Object.assign(new Error('OBR segment is required for ORM messages'), { ackCode: 'AE' });

  const externalRef = c(f(orc, 2), 1) ?? c(f(obr, 2), 1);
  if (!externalRef) throw Object.assign(new Error('ORC-2 / OBR-2 placer order number is required'), { ackCode: 'AE' });

  const existing = db.prepare('select id from clinical_order where external_ref = ?').get(externalRef);
  if (existing) return { orderId: existing.id, patientId, externalRef, duplicateOrder: true };

  const service = f(obr, 4) ?? '';
  const code = c(service, 1) ?? 'UNKNOWN';
  const label = c(service, 2) ?? code;
  const priorityRaw = String(c(f(obr, 27), 1) ?? 'R').toUpperCase();
  const priority = priorityRaw.startsWith('S') ? 'stat' : priorityRaw.startsWith('U') ? 'urgent' : 'routine';

  // an inbound order needs an encounter; attach to the patient's open encounter or create one
  let encounter = db.prepare(`select id from encounter where patient_id = ? and status = 'open' order by arrived_at desc limit 1`).get(patientId);
  if (!encounter) {
    const res = db.prepare(`insert into encounter(patient_id, practitioner_id, kind, status, chief_complaint)
                            values (?,?,?,?,?)`).run(patientId, actorId, 'outpatient', 'open', 'Created by HL7 interface');
    encounter = { id: Number(res.lastInsertRowid) };
    audit(db, { actorId, actorLabel: 'HL7 interface', action: 'encounter.create', entity: 'encounter', entityId: encounter.id, detail: { mrn, via: 'hl7' } });
  }

  const res = db.prepare(`insert into clinical_order(encounter_id, ordered_by, kind, code, label, priority, status, external_ref)
                          values (?,?,?,?,?,?,?,?)`)
    .run(encounter.id, actorId, 'lab', code, label, priority, 'ordered', externalRef);
  const orderId = Number(res.lastInsertRowid);
  audit(db, { actorId, actorLabel: 'HL7 interface', action: 'order.create', entity: 'clinical_order', entityId: orderId, detail: { externalRef, code, via: 'hl7' } });
  return { orderId, patientId, externalRef, encounterId: encounter.id };
}

function ensureSpecimen(db, order, actorId, obr) {
  const existing = db.prepare('select id from specimen where order_id = ?').get(order.id);
  if (existing) return existing.id;
  const accession = c(f(obr, 3), 1) ?? `ACC-HL7-${Date.now()}`;
  const res = db.prepare(`insert into specimen(order_id, accession, container, collected_by, status)
                          values (?,?,?,?,?)`).run(order.id, accession, 'received from interface', actorId, 'received');
  db.prepare("update clinical_order set status = 'collected' where id = ? and status = 'ordered'").run(order.id);
  audit(db, { actorId, actorLabel: 'HL7 interface', action: 'specimen.collect', entity: 'specimen', entityId: Number(res.lastInsertRowid), detail: { orderId: order.id, accession } });
  return Number(res.lastInsertRowid);
}

function applyResult(db, msg, actorId) {
  const { patientId, mrn } = findPatient(db, msg);
  const obr = msg.get('OBR');
  const obxSegments = msg.all('OBX');
  if (!obr) throw Object.assign(new Error('OBR segment is required for ORU messages'), { ackCode: 'AE' });
  if (!obxSegments.length) throw Object.assign(new Error('at least one OBX segment is required'), { ackCode: 'AE' });

  const externalRef = c(f(obr, 2), 1) ?? c(f(obr, 3), 1);
  let order = externalRef ? db.prepare('select * from clinical_order where external_ref = ?').get(externalRef) : null;

  // unsolicited result: create the order so the result has somewhere to live
  if (!order) {
    const created = createOrderFromOrm(db, msg, actorId);
    order = db.prepare('select * from clinical_order where id = ?').get(created.orderId);
  }
  if (order.status === 'cancelled') throw Object.assign(new Error(`order ${order.external_ref ?? order.id} was cancelled`), { ackCode: 'AE' });

  ensureSpecimen(db, order, actorId, obr);

  let lastResultId = null;
  let anyFinal = false;
  for (const obx of obxSegments) {
    const valueType = String(f(obx, 2) ?? 'ST').toUpperCase();
    const codeParts = f(obx, 3) ?? '';
    const code = c(codeParts, 1) ?? 'OBX';
    const label = c(codeParts, 2) ?? code;
    const rawValue = f(obx, 5);
    if (rawValue == null) continue;
    const numeric = valueType === 'NM' || valueType === 'SN' ? Number(rawValue) : null;
    const flag = ABNORMAL[String(f(obx, 8) ?? '').trim().toUpperCase()] ?? null;
    const statusRaw = String(f(obx, 11) ?? 'F').toUpperCase();
    const finalize = statusRaw === 'F';

    const result = addResult(db, {
      orderId: order.id,
      actorId,
      valueNum: Number.isFinite(numeric) ? numeric : null,
      valueText: Number.isFinite(numeric) ? null : unescape(String(rawValue)),
      unit: c(f(obx, 6), 1) ?? f(obx, 6),
      refRange: f(obx, 7) ?? null,
      flag,
      comment: f(obx, 9) ? unescape(String(f(obx, 9))) : `Received from HL7 as ${code} (${label})`,
      finalize,
    });
    lastResultId = result.id;
    if (finalize) anyFinal = true;
  }

  if (!lastResultId) throw Object.assign(new Error('no OBX segment carried a value'), { ackCode: 'AE' });
  audit(db, { actorId, actorLabel: 'HL7 interface', action: 'hl7.result_applied', entity: 'clinical_order', entityId: order.id, detail: { mrn, results: obxSegments.length, final: anyFinal } });
  return { patientId, orderId: order.id, resultId: lastResultId };
}

/* ---------------------------------------------------------------- entry point */

function ingestMessageInner(db, raw, { source = 'mllp' } = {}) {
  const msg = parseMessage(raw);
  const controlIdFromRaw = msg.ok ? f(msg.segments[0], 10) : null;
  const ackId = `ACK${Date.now().toString(36).toUpperCase()}`;

  if (!msg.ok) {
    const ack = buildAck({ controlId: controlIdFromRaw, ackId, code: 'AR', text: msg.error, inbound: null });
    audit(db, { actorLabel: 'HL7 interface', action: 'hl7.rejected', entity: 'hl7_message', detail: { error: msg.error, source } });
    return { status: 'rejected', ack, error: msg.error, controlId: controlIdFromRaw };
  }

  const validation = validate(msg);
  if (validation.error) {
    const ack = buildAck({ controlId: controlIdFromRaw, ackId, code: validation.code, text: validation.error, version: f(msg.segments[0], 12) ?? '2.5', inbound: msg });
    audit(db, { actorLabel: 'HL7 interface', action: 'hl7.rejected', entity: 'hl7_message', detail: { error: validation.error, source } });
    return { status: 'rejected', ack, error: validation.error, controlId: controlIdFromRaw };
  }

  const { controlId, version, type } = validation;

  // duplicate protection by control id
  const seen = db.prepare('select * from hl7_inbound where control_id = ?').get(controlId);
  if (seen) {
    db.prepare(`update hl7_inbound set duplicates = duplicates + 1, last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                where id = ?`).run(seen.id);
    audit(db, { actorLabel: 'HL7 interface', action: 'hl7.duplicate', entity: 'hl7_message', entityId: seen.id, detail: { controlId, duplicates: seen.duplicates + 1, source } });
    const ack = buildAck({ controlId, ackId, code: 'AA', text: 'duplicate, already processed', version, inbound: msg });
    return { status: 'duplicate', ack, controlId, messageType: type, existingStatus: seen.status };
  }

  const actorId = systemUserId(db);
  const { triggerEvent } = messageType(msg);

  {
    let outcome = {};
    if (type === 'ADT') {
      const patientId = upsertPatient(db, msg, actorId);
      outcome = { patientId };
    } else if (type === 'ORM') {
      const created = createOrderFromOrm(db, msg, actorId);
      outcome = { patientId: created.patientId, orderId: created.orderId };
    } else if (type === 'ORU') {
      outcome = applyResult(db, msg, actorId);
    }

    const res = db.prepare(`insert into hl7_inbound(control_id, message_type, trigger_event, version, sending_app, sending_fac,
                                                    status, patient_id, order_id, result_id, raw)
                            values (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(controlId, type, triggerEvent ?? null, version, f(msg.segments[0], 3), f(msg.segments[0], 4),
        'processed', outcome.patientId ?? null, outcome.orderId ?? null, outcome.resultId ?? null, raw);
    const id = Number(res.lastInsertRowid);
    audit(db, { actorId, actorLabel: 'HL7 interface', action: 'hl7.processed', entity: 'hl7_message', entityId: id, detail: { controlId, type, trigger: triggerEvent, source } });

    const ack = buildAck({ controlId, ackId, code: 'AA', version, inbound: msg });
    return { status: 'processed', ack, controlId, messageType: type, triggerEvent, ...outcome, id };
    hit('hl7.before_inbound_row');
  }
}

/**
 * One message, one transaction. A half-applied ADT (patient created, encounter not) or an ORU whose
 * result landed without the inbound row would be worse than a rejection: the sender would resend and
 * create a second patient. The rejection itself is written outside the rolled-back transaction,
 * because recording that a message failed is not part of the failed work.
 */
export function ingestMessage(db, raw, opts = {}) {
  try {
    return withTx(db, () => ingestMessageInner(db, raw, opts));
  } catch (err) {
    const msg = parseMessage(raw);
    const ok = msg.ok;
    const controlId = ok ? f(msg.segments[0], 10) : null;
    const version = ok ? (f(msg.segments[0], 12) ?? '2.5') : '2.5';
    const type = ok ? messageType(msg).messageType : null;
    const triggerEvent = ok ? messageType(msg).triggerEvent ?? null : null;
    const ackId = `ACK${Date.now().toString(36).toUpperCase()}`;
    try {
      db.prepare(`insert into hl7_inbound(control_id, message_type, trigger_event, version, sending_app, sending_fac, status, error, raw)
                  values (?,?,?,?,?,?,?,?,?)`)
        .run(controlId, type, triggerEvent, version, ok ? f(msg.segments[0], 3) : null,
          ok ? f(msg.segments[0], 4) : null, 'rejected', err.message, raw);
    } catch { /* a duplicate control id can already hold the rejection */ }
    audit(db, {
      actorLabel: 'HL7 interface', action: 'hl7.rejected', entity: 'hl7_message',
      detail: { controlId, type, error: err.message, source: opts.source ?? 'mllp', rolledBack: true },
    });
    const ack = buildAck({ controlId, ackId, code: err.ackCode ?? 'AE', text: err.message, version, inbound: ok ? msg : null });
    return { status: 'rejected', ack, controlId, messageType: type, error: err.message, rolledBack: true };
  }
}
