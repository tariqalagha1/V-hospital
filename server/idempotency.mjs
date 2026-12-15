/** S1-12 (F-12) — mandatory idempotency keys and replay for financial / stock postings. */

import { createHash } from 'node:crypto';
import { HttpError } from './errors.mjs';
import { now } from '../db/lib.mjs';

export function requireIdempotencyKey(req, payload = null) {
  const h = req?.headers?.['idempotency-key'];
  const fromHeader = typeof h === 'string' ? h.trim() : '';
  const fromBody = payload && typeof payload.idempotencyKey === 'string' ? payload.idempotencyKey.trim() : '';
  const key = fromHeader || fromBody;
  if (!key) {
    throw new HttpError(400, 'idempotency_key_required',
      'This posting must carry an Idempotency-Key header or an idempotencyKey field so a retry cannot post twice.');
  }
  if (key.length > 200) throw new HttpError(400, 'bad_idempotency_key', 'Idempotency key is too long (max 200 characters).');
  return key;
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter((k) => k !== 'idempotencyKey')
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function hashRequest(scope, payload) {
  return createHash('sha256').update(`${scope}|${canonical(payload ?? {})}`).digest('hex');
}

/**
 * Run a posting once per (scope, idempotency key). A replay with the same key and payload returns the
 * stored outcome; the same key with a different payload is a 409 conflict, never a silent success.
 */
export function idempotentPost(db, req, { scope, actorId = null, payload = null, status = 201, run }) {
  const key = requireIdempotencyKey(req, payload);
  const requestHash = hashRequest(scope, payload);
  const lookup = () => db.prepare('select * from idempotency_record where scope = ? and key = ?').get(scope, key);
  const existing = lookup();
  if (existing) {
    if (existing.request_hash !== requestHash) {
      throw new HttpError(409, 'idempotency_conflict', 'This Idempotency-Key was already used for a different request payload.');
    }
    const stored = JSON.parse(existing.response_json);
    return { status: existing.response_status, body: { ...stored, idempotentReplay: true } };
  }
  const body = run();
  db.prepare(`insert or ignore into idempotency_record(scope, key, actor_id, request_hash, response_status, response_json, created_at)
              values (?,?,?,?,?,?,?)`)
    .run(scope, key, actorId ?? null, requestHash, status, JSON.stringify(body ?? null), now());
  const raced = lookup();
  if (raced && raced.request_hash !== requestHash) {
    throw new HttpError(409, 'idempotency_conflict', 'This Idempotency-Key was already used for a different request payload.');
  }
  return { status, body };
}
