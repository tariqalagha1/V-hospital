/**
 * Clinical catalogues (diagnoses, tests) and patient documents.
 *
 * Documents are stored content-addressed on disk (filename = SHA-256 + extension) with the
 * metadata in SQLite. That keeps filenames free of patient data and makes duplicate uploads
 * free, at the cost of having to keep the directory next to the database in backups — noted in
 * docs/SECRETS.md and the backup script.
 */

import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { audit } from '../db/lib.mjs';
import { repoRoot } from '../db/lib.mjs';
import { HttpError } from './errors.mjs';
import { withTx } from '../db/tx.mjs';
import { hit } from './failpoint.mjs';

export const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
export const ALLOWED_MIME = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'text/plain': 'txt',
};

export function documentsDir(env = process.env) {
  return env.VH_DOCUMENTS_DIR ?? path.join(repoRoot, 'data', 'documents');
}

const actorLabel = (db, id) => (id == null ? 'system'
  : db.prepare('select display_name from app_user where id = ?').get(id)?.display_name ?? 'system');

/* ---------------------------------------------------------------- catalogues */

export function searchDiagnoses(db, q = '', limit = 25) {
  const term = String(q ?? '').trim();
  if (!term) {
    return db.prepare('select code, label, chapter, system from diagnosis_catalogue where is_active = 1 order by code limit ?').all(limit);
  }
  const like = `%${term.replace(/[%_]/g, (m) => '\\' + m)}%`;
  return db.prepare(`select code, label, chapter, system from diagnosis_catalogue
                     where is_active = 1 and (code like ? escape '\\' or label like ? escape '\\' or chapter like ? escape '\\')
                     order by code limit ?`).all(like, like, like, limit);
}

export function searchTests(db, q = '', limit = 25) {
  const term = String(q ?? '').trim();
  if (!term) {
    return db.prepare('select code, label, unit, ref_low, ref_high, ref_text, specimen, kind, turnaround_hrs from test_catalogue where is_active = 1 order by code limit ?').all(limit);
  }
  const like = `%${term.replace(/[%_]/g, (m) => '\\' + m)}%`;
  return db.prepare(`select code, label, unit, ref_low, ref_high, ref_text, specimen, kind, turnaround_hrs from test_catalogue
                     where is_active = 1 and (code like ? escape '\\' or label like ? escape '\\')
                     order by code limit ?`).all(like, like, limit);
}

export function getTest(db, code) {
  return db.prepare('select * from test_catalogue where code = ? and is_active = 1').get(String(code));
}

function addDiagnosisTx(db, { encounterId, code, certainty = null, isPrimary = false, actorId }) {
  const encounter = db.prepare('select id, patient_id, status from encounter where id = ?').get(encounterId);
  if (!encounter) throw new HttpError(404, 'encounter_not_found', 'No such encounter.');

  const entry = db.prepare('select * from diagnosis_catalogue where code = ?').get(String(code));
  if (!entry) throw new HttpError(400, 'unknown_code', `"${code}" is not in the diagnosis catalogue.`);

  const duplicate = db.prepare('select id from diagnosis where encounter_id = ? and code = ?').get(encounterId, entry.code);
  if (duplicate) throw new HttpError(409, 'already_recorded', 'That diagnosis is already on this encounter.');

  if (isPrimary) db.prepare('update diagnosis set is_primary = 0 where encounter_id = ?').run(encounterId);

  let res;
  try {
    res = db.prepare(`insert into diagnosis(encounter_id, system, code, label, is_primary, certainty, recorded_by)
                      values (?,?,?,?,?,?,?)`)
      .run(encounterId, entry.system, entry.code, entry.label, isPrimary ? 1 : 0, certainty, actorId);
  } catch (err) {
    // ux_diagnosis_encounter_code: two processes can both pass the duplicate check above
    if (/UNIQUE constraint failed: diagnosis/.test(err.message)) {
      throw new HttpError(409, 'already_recorded', 'That diagnosis is already on this encounter.');
    }
    throw err;
  }
  const id = Number(res.lastInsertRowid);
  hit('diagnosis.add.after_insert');
  audit(db, {
    actorId, actorLabel: actorLabel(db, actorId), action: 'diagnosis.create',
    entity: 'diagnosis', entityId: id, detail: { encounterId, code: entry.code, isPrimary, certainty },
  });
  return db.prepare('select * from diagnosis where id = ?').get(id);
}
export function addDiagnosis(...args) { return withTx(args[0], () => addDiagnosisTx(...args)); }

/* ---------------------------------------------------------------- documents */

export function listDocuments(db, patientId) {
  return db.prepare(`select d.id, d.title, d.kind, d.mime, d.bytes, d.sha256, d.created_at, d.encounter_id,
                            u.display_name as uploaded_by_name
                     from patient_document d left join app_user u on u.id = d.uploaded_by
                     where d.patient_id = ? and d.deleted_at is null
                     order by d.created_at desc`).all(patientId);
}

export async function saveDocument(db, { patientId, encounterId = null, title, kind, mime, contentBase64, actorId, dir }) {
  const patient = db.prepare('select id from patient where id = ? and deleted_at is null').get(patientId);
  if (!patient) throw new HttpError(404, 'patient_not_found', 'No such patient.');

  const ext = ALLOWED_MIME[String(mime ?? '').toLowerCase()];
  if (!ext) throw new HttpError(415, 'unsupported_type', `Allowed types: ${Object.keys(ALLOWED_MIME).join(', ')}`);
  if (!title || !String(title).trim()) throw new HttpError(400, 'title_required', 'A document needs a title.');
  if (!['referral', 'consent', 'imaging', 'lab_report', 'discharge', 'other'].includes(kind)) {
    throw new HttpError(400, 'bad_kind', 'Unknown document kind.');
  }

  let buffer;
  try {
    buffer = Buffer.from(String(contentBase64 ?? ''), 'base64');
  } catch {
    throw new HttpError(400, 'bad_payload', 'Content is not valid base64.');
  }
  if (!buffer.length) throw new HttpError(400, 'empty_document', 'The document is empty.');
  if (buffer.length > MAX_DOCUMENT_BYTES) {
    throw new HttpError(413, 'document_too_large', `Limit is ${MAX_DOCUMENT_BYTES} bytes.`);
  }

  const sha256 = createHash('sha256').update(buffer).digest('hex');
  const storedName = `${sha256}.${ext}`;
  const target = path.join(dir ?? documentsDir(), storedName);
  await fs.mkdir(path.dirname(target), { recursive: true });

  // content-addressed: identical bytes are written once
  const exists = await fs.stat(target).then(() => true, () => false);
  if (!exists) {
    const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    await fs.writeFile(tmp, buffer, { mode: 0o600 });
    await fs.rename(tmp, target);
  }
  const wroteFile = !exists;

  let id;
  try {
    id = withTx(db, () => {
      const dup = db.prepare('select id from patient_document where sha256 = ? and patient_id = ? and deleted_at is null').get(sha256, patientId);
      if (dup) throw new HttpError(409, 'duplicate_document', `That file is already attached to this patient (document #${dup.id}).`);

      const res = db.prepare(`insert into patient_document(patient_id, encounter_id, title, kind, mime, bytes, sha256, stored_name, uploaded_by)
                              values (?,?,?,?,?,?,?,?,?)`)
        .run(patientId, encounterId, String(title).trim(), kind, mime, buffer.length, sha256, storedName, actorId);
      const newId = Number(res.lastInsertRowid);
      hit('document.upload.after_insert');
      audit(db, {
        actorId, actorLabel: actorLabel(db, actorId), action: 'document.upload',
        entity: 'patient_document', entityId: newId, detail: { patientId, kind, bytes: buffer.length, sha256: sha256.slice(0, 16) },
      });
      return newId;
    });
  } catch (err) {
    // The blob is written before the row exists. If this call created it, a failed insert must not
    // leave it behind; a blob another document already shares is left alone.
    if (wroteFile) await fs.unlink(target).catch(() => {});
    throw err;
  }
  return db.prepare('select * from patient_document where id = ?').get(id);
}

export async function readDocument(db, { id, actorId, dir }) {
  const row = db.prepare('select * from patient_document where id = ? and deleted_at is null').get(id);
  if (!row) throw new HttpError(404, 'document_not_found', 'No such document.');
  const file = path.join(dir ?? documentsDir(), row.stored_name);
  const bytes = await fs.readFile(file).catch(() => null);
  if (!bytes) throw new HttpError(410, 'document_missing', 'The stored file is missing from disk.');
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== row.sha256) throw new HttpError(500, 'integrity_failure', 'Stored document does not match its recorded hash.');
  audit(db, { actorId, actorLabel: actorLabel(db, actorId), action: 'document.read', entity: 'patient_document', entityId: id, detail: { patientId: row.patient_id } });
  return { row, bytes };
}

function softDeleteDocumentTx(db, { id, actorId }) {
  const row = db.prepare('select * from patient_document where id = ? and deleted_at is null').get(id);
  if (!row) throw new HttpError(404, 'document_not_found', 'No such document.');
  db.prepare("update patient_document set deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') where id = ?").run(id);
  audit(db, { actorId, actorLabel: actorLabel(db, actorId), action: 'document.delete', entity: 'patient_document', entityId: id, detail: { patientId: row.patient_id } });
  return true;
}
export function softDeleteDocument(...args) { return withTx(args[0], () => softDeleteDocumentTx(...args)); }
