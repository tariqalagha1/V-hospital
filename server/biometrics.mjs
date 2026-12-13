/**
 * Biometrics — HM7-26, service layer with a device adapter.
 *
 * What this is: enrolment, consent, revocation and identification against a pluggable sensor. The shipped adapter is
 * simulated and produces synthetic templates; a ZKTeco adapter is expected to implement the same three methods, and
 * device certification is explicitly not claimed here.
 *
 * What this deliberately is not: an authentication factor. Identification returns a candidate and a score so a clerk can
 * find the right record; no session, token or permission is granted from it, so a false match cannot open a record that
 * the caller was not already allowed to open.
 */

import { randomBytes, createHash } from 'node:crypto';
import { withTx } from '../db/tx.mjs';
import { HttpError } from './errors.mjs';
import { audit, now } from '../db/lib.mjs';
import { encryptSecret, decryptSecret } from './secrets.mjs';

const PURPOSE = 'biometric';

/* ------------------------------------------------------------------ device adapters */

/**
 * A simulated sensor. `capture` returns a synthetic template derived from a seed, so tests are deterministic; `match`
 * compares two templates by shared-block overlap, which is enough to exercise the real control flow (quality gate,
 * threshold, 1:N ordering) without pretending to be fingerprint matching.
 */
export function createSimulatedAdapter({ seed = null, quality = 90 } = {}) {
  return {
    kind: 'simulated',
    certified: false,
    capture() {
      const s = seed ?? randomBytes(16).toString('hex');
      return { template: Buffer.from(`SIM1:${s}`), quality };
    },
    match(a, b) {
      const x = Buffer.from(String(a));
      const y = Buffer.from(String(b));
      if (!x.length || !y.length) return 0;
      let shared = 0;
      for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] === y[i]) shared++;
      return Math.round((shared / Math.max(x.length, y.length)) * 100);
    },
  };
}

/* ------------------------------------------------------------------ consent */

export function grantConsent(db, { subjectKind, subjectId, note = null, actorId }) {
  if (!['patient', 'staff'].includes(subjectKind)) throw new HttpError(400, 'bad_subject', 'Subject must be patient or staff.');
  if (!Number.isInteger(Number(subjectId))) throw new HttpError(400, 'bad_subject', 'A subject id is required.');
  const exists = subjectKind === 'patient'
    ? db.prepare('select id from patient where id = ?').get(Number(subjectId))
    : db.prepare('select id from app_user where id = ?').get(Number(subjectId));
  if (!exists) throw new HttpError(404, 'subject_not_found', `No such ${subjectKind}.`);
  if (!String(note ?? '').trim()) {
    // consent that nobody can explain later is not consent; the note is where the clerk records how it was given
    throw new HttpError(400, 'note_required', 'Record how consent was given (verbal, written, guardian).');
  }
  return withTx(db, () => {
    const open = db.prepare('select id from biometric_consent where subject_kind = ? and subject_id = ? and withdrawn_at is null')
      .get(subjectKind, Number(subjectId));
    if (open) throw new HttpError(409, 'consent_exists', 'That subject has active biometric consent.');
    const id = Number(db.prepare(`insert into biometric_consent(subject_kind, subject_id, granted_by, granted_at, note)
                                  values (?,?,?,?,?)`).run(subjectKind, Number(subjectId), actorId, now(), String(note).trim())
      .lastInsertRowid);
    audit(db, { actorId, action: 'biometric.consent.grant', entity: 'biometric_consent', entityId: id,
      detail: { subjectKind, subjectId: Number(subjectId) } });
    return db.prepare('select * from biometric_consent where id = ?').get(id);
  });
}

export function withdrawConsent(db, { subjectKind, subjectId, reason, actorId }) {
  const why = String(reason ?? '').trim();
  if (!why) throw new HttpError(400, 'reason_required', 'Withdrawing consent needs a reason.');
  return withTx(db, () => {
    const row = db.prepare(`select * from biometric_consent
                            where subject_kind = ? and subject_id = ? and withdrawn_at is null`).get(subjectKind, Number(subjectId));
    if (!row) throw new HttpError(404, 'no_consent', 'That subject has no active biometric consent.');
    db.prepare('update biometric_consent set withdrawn_at = ?, withdrawn_by = ?, withdraw_reason = ? where id = ?')
      .run(now(), actorId, why, row.id);
    // consent withdrawn means the templates go too, in the same transaction: keeping them "for later" would be a lie
    const revoked = db.prepare(`update biometric_enrollment set status = 'revoked', revoked_at = ?, revoked_by = ?,
                                revoke_reason = ? where consent_id = ? and status = 'active'`)
      .run(now(), actorId, `consent withdrawn: ${why}`, row.id).changes;
    audit(db, { actorId, action: 'biometric.consent.withdraw', entity: 'biometric_consent', entityId: row.id,
      detail: { revoked } });
    return { consentId: row.id, revoked };
  });
}

/* ------------------------------------------------------------------ enrolment */

function activeConsent(db, subjectKind, subjectId) {
  return db.prepare(`select * from biometric_consent
                     where subject_kind = ? and subject_id = ? and withdrawn_at is null`).get(subjectKind, Number(subjectId));
}

export function enroll(db, { subjectKind = 'patient', subjectId, sample = null, adapter = null, actorId }) {
  const consent = activeConsent(db, subjectKind, subjectId);
  if (!consent) throw new HttpError(409, 'consent_required', 'Record biometric consent before enrolling a template.');
  const device = adapter ?? createSimulatedAdapter();
  const capture = sample ?? device.capture();
  if (!capture?.template) throw new HttpError(400, 'no_sample', 'The sensor returned no template.');
  if (Number(capture.quality ?? 0) < 60) {
    throw new HttpError(409, 'poor_quality', `Sample quality ${capture.quality} is below 60.`);
  }
  const sha = createHash('sha256').update(capture.template).digest('hex');
  return withTx(db, () => {
    const current = db.prepare(`select id from biometric_enrollment
                                where subject_kind = ? and subject_id = ? and status = 'active'`).get(subjectKind, Number(subjectId));
    if (current) throw new HttpError(409, 'already_enrolled', 'That subject already has an active template; revoke it first.');
    const id = Number(db.prepare(`insert into biometric_enrollment
        (subject_kind, subject_id, consent_id, algorithm, template_enc, template_sha256, quality, enrolled_by, enrolled_at)
        values (?,?,?,?,?,?,?,?,?)`)
      .run(subjectKind, Number(subjectId), consent.id, device.kind === 'simulated' ? 'SIM-MINUTIAE-V1' : device.kind,
        encryptSecret(capture.template.toString('base64'), { purpose: PURPOSE }), sha, Number(capture.quality ?? 0),
        actorId, now()).lastInsertRowid);
    audit(db, { actorId, action: 'biometric.enroll', entity: 'biometric_enrollment', entityId: id,
      detail: { subjectKind, subjectId: Number(subjectId), device: device.kind, certified: Boolean(device.certified) } });
    return publicRow(db.prepare('select * from biometric_enrollment where id = ?').get(id));
  });
}

export function revoke(db, { enrollmentId, reason, actorId }) {
  const why = String(reason ?? '').trim();
  if (!why) throw new HttpError(400, 'reason_required', 'Revoking a template needs a reason.');
  return withTx(db, () => {
    const row = db.prepare('select * from biometric_enrollment where id = ?').get(Number(enrollmentId));
    if (!row) throw new HttpError(404, 'not_enrolled', 'No such enrolment.');
    if (row.status === 'revoked') throw new HttpError(409, 'already_revoked', 'That template is already revoked.');
    db.prepare(`update biometric_enrollment set status = 'revoked', revoked_at = ?, revoked_by = ?, revoke_reason = ?
                where id = ?`).run(now(), actorId, why, row.id);
    audit(db, { actorId, action: 'biometric.revoke', entity: 'biometric_enrollment', entityId: row.id, detail: { reason: why } });
    return publicRow(db.prepare('select * from biometric_enrollment where id = ?').get(row.id));
  });
}

/* ------------------------------------------------------------------ identification */

/**
 * 1:N identification. Returns candidates with a score; it does not authenticate. The caller still has to act through the
 * ordinary authorised endpoints, which is what keeps a bad match from becoming access.
 */
export function identify(db, { sample = null, adapter = null, threshold = 85, limit = 3, subjectKind = null }) {
  const device = adapter ?? createSimulatedAdapter();
  const probe = sample ?? device.capture();
  if (!probe?.template) throw new HttpError(400, 'no_sample', 'The sensor returned no template.');
  const rows = db.prepare(`select id, subject_kind, subject_id, template_enc, algorithm from biometric_enrollment
                           where status = 'active' ${subjectKind ? 'and subject_kind = ?' : ''}`)
    .all(...(subjectKind ? [subjectKind] : []));
  const hits = [];
  for (const row of rows) {
    let stored = null;
    try { stored = Buffer.from(decryptSecret(row.template_enc, { purpose: PURPOSE }), 'base64'); }
    catch { continue; }        // an unreadable template is skipped, never treated as a match
    const score = device.match(probe.template, stored);
    if (score >= threshold) hits.push({ enrollmentId: row.id, subjectKind: row.subject_kind, subjectId: row.subject_id, score });
  }
  hits.sort((a, b) => b.score - a.score);
  return { device: device.kind, certified: Boolean(device.certified), threshold, matches: hits.slice(0, Number(limit)) };
}

/* ------------------------------------------------------------------ reads */

/** Templates never leave the server: the listing carries metadata and a hash, which is enough to prove identity of a row. */
export function publicRow(row) {
  if (!row) return null;
  return {
    id: row.id, subjectKind: row.subject_kind, subjectId: row.subject_id, algorithm: row.algorithm,
    templateSha256: row.template_sha256, quality: row.quality, status: row.status,
    enrolledAt: row.enrolled_at, enrolledBy: row.enrolled_by,
    revokedAt: row.revoked_at, revokeReason: row.revoke_reason,
    hasTemplate: Boolean(row.template_enc),
  };
}

export function enrollments(db, { subjectKind = null, subjectId = null, limit = 50 } = {}) {
  const where = [];
  const args = [];
  if (subjectKind) { where.push('subject_kind = ?'); args.push(subjectKind); }
  if (subjectId) { where.push('subject_id = ?'); args.push(Number(subjectId)); }
  return db.prepare(`select * from biometric_enrollment ${where.length ? 'where ' + where.join(' and ') : ''}
                     order by enrolled_at desc limit ?`).all(...args, Number(limit)).map(publicRow);
}

export function consents(db, { subjectKind = null, subjectId = null, limit = 50 } = {}) {
  const where = [];
  const args = [];
  if (subjectKind) { where.push('subject_kind = ?'); args.push(subjectKind); }
  if (subjectId) { where.push('subject_id = ?'); args.push(Number(subjectId)); }
  return db.prepare(`select * from biometric_consent ${where.length ? 'where ' + where.join(' and ') : ''}
                     order by granted_at desc limit ?`).all(...args, Number(limit));
}
