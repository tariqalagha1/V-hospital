/**
 * TOTP (RFC 6238) and single-use recovery codes.
 *
 * Deliberate properties:
 *  - 160-bit secrets (RFC 4226 recommendation), base32 for authenticator apps
 *  - ±1 step (30 s) tolerance for clock drift, and a stored last-accepted step so a
 *    code cannot be replayed inside its window
 *  - recovery codes are stored only as SHA-256 digests and consumed once
 *  - a password reset clears MFA, so a helpdesk reset is a real recovery path
 */

import { createHmac, randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { encryptSecret, decryptSecret } from './secrets.mjs';
import { HttpError } from './errors.mjs';
import { audit } from '../db/lib.mjs';

export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
const WINDOW = 1;
const CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_CHALLENGE_ATTEMPTS = 5;

/* ---------------------------------------------------------------- base32 */

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  const raw = String(str ?? '').toUpperCase();
  // separators are tolerated (users paste "abcd efgh" or "abcd-efgh"), anything else is a hard error
  if (/[^A-Z2-7\s=-]/.test(raw)) throw new Error('invalid base32 character');
  const clean = raw.replace(/[^A-Z2-7]/g, '');
  if (!clean) throw new Error('empty base32 string');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error('invalid base32 character');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/* ---------------------------------------------------------------- TOTP */

export function generateSecret(bytes = 20) {
  return base32Encode(randomBytes(bytes));
}

export function hotp(secretBase32, counter, digits = TOTP_DIGITS) {
  const key = typeof secretBase32 === 'string' ? base32Decode(secretBase32) : secretBase32;
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const hmac = createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin = ((hmac[offset] & 0x7f) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

export const timeStep = (ms = Date.now()) => Math.floor(ms / 1000 / TOTP_STEP_SECONDS);
export const totp = (secretBase32, ms = Date.now()) => hotp(secretBase32, timeStep(ms));

/**
 * Verify a code against a secret. Returns the accepted step, or null.
 * `lastStep` (from the DB) blocks replay of an already-consumed step.
 */
export function verifyTotp(secretBase32, code, { now = Date.now(), lastStep = null } = {}) {
  const clean = String(code ?? '').replace(/\D/g, '');
  if (clean.length !== TOTP_DIGITS) return null;
  const current = timeStep(now);
  for (let offset = -WINDOW; offset <= WINDOW; offset++) {
    const step = current + offset;
    if (lastStep != null && step <= lastStep) continue;      // replay guard
    const expected = hotp(secretBase32, step);
    const a = Buffer.from(expected);
    const b = Buffer.from(clean);
    if (a.length === b.length && timingSafeEqual(a, b)) return step;
  }
  return null;
}

export function otpauthUri({ secret, account, issuer = 'VH Hospital Manager' }) {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: String(TOTP_DIGITS), period: String(TOTP_STEP_SECONDS) });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/* ---------------------------------------------------------------- recovery codes */

const hash = (v) => createHash('sha256').update(String(v)).digest('hex');
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no 0/O/1/I

function recoveryCode() {
  const bytes = randomBytes(8);
  let out = '';
  for (const b of bytes) out += RECOVERY_ALPHABET[b % RECOVERY_ALPHABET.length];
  return `${out.slice(0, 4)}-${out.slice(4, 8)}`;
}

export function issueRecoveryCodes(db, { userId, count = 10 }) {
  db.prepare('delete from mfa_recovery_code where user_id = ?').run(userId);
  const codes = [];
  const stmt = db.prepare('insert into mfa_recovery_code(user_id, code_hash) values (?,?)');
  for (let i = 0; i < count; i++) {
    const code = recoveryCode();
    stmt.run(userId, hash(code));
    codes.push(code);
  }
  return codes;
}

export function consumeRecoveryCode(db, { userId, code }) {
  const normalised = String(code ?? '').trim().toUpperCase();
  const row = db.prepare('select id from mfa_recovery_code where user_id = ? and code_hash = ? and used_at is null')
    .get(userId, hash(normalised));
  if (!row) return false;
  db.prepare("update mfa_recovery_code set used_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') where id = ?").run(row.id);
  return true;
}

export function remainingRecoveryCodes(db, userId) {
  return db.prepare('select count(*) c from mfa_recovery_code where user_id = ? and used_at is null').get(userId).c;
}

/* ---------------------------------------------------------------- challenges */

export function createChallenge(db, { userId, ip = null, userAgent = null }) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS).toISOString();
  // one live challenge per user: a newer sign-in invalidates the older prompt
  db.prepare(`update mfa_challenge set consumed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
              where user_id = ? and consumed_at is null`).run(userId);
  db.prepare(`insert into mfa_challenge(token_hash, user_id, expires_at, ip, user_agent) values (?,?,?,?,?)`)
    .run(hash(token), userId, expiresAt, ip, userAgent?.slice(0, 300) ?? null);
  return { token, expiresAt };
}

export function readChallenge(db, token) {
  if (!token) return null;
  const row = db.prepare('select * from mfa_challenge where token_hash = ?').get(hash(token));
  if (!row) return null;
  if (row.consumed_at) return { error: 'challenge_consumed' };
  if (new Date(row.expires_at).getTime() <= Date.now()) return { error: 'challenge_expired' };
  return row;
}

export function registerChallengeFailure(db, challenge) {
  const attempts = (challenge.attempts ?? 0) + 1;
  const consumed = attempts >= MAX_CHALLENGE_ATTEMPTS;
  db.prepare('update mfa_challenge set attempts = ?, consumed_at = ? where id = ?')
    .run(attempts, consumed ? new Date().toISOString() : null, challenge.id);
  return { attempts, exhausted: consumed, remaining: Math.max(0, MAX_CHALLENGE_ATTEMPTS - attempts) };
}

export function consumeChallenge(db, challenge) {
  db.prepare("update mfa_challenge set consumed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') where id = ?").run(challenge.id);
}

/* ---------------------------------------------------------------- enrolment */

export function beginEnrollment(db, { userId }) {
  const user = db.prepare('select id, username, totp_confirmed_at from app_user where id = ?').get(userId);
  if (!user) throw new HttpError(404, 'user_not_found', 'No such user.');
  if (user.totp_confirmed_at) throw new HttpError(409, 'mfa_already_enabled', 'Two-factor is already enabled.');
  const secret = generateSecret();
  // Encrypted at rest: a copy of the database must not yield working codes.
  db.prepare('update app_user set totp_secret = ?, totp_last_step = null where id = ?').run(encryptSecret(secret), userId);
  return { secret, otpauthUri: otpauthUri({ secret, account: user.username }), digits: TOTP_DIGITS, period: TOTP_STEP_SECONDS };
}

export function confirmEnrollment(db, { userId, code }) {
  const user = db.prepare('select * from app_user where id = ?').get(userId);
  if (!user?.totp_secret) throw new HttpError(400, 'no_enrollment', 'Start enrolment first.');
  const step = verifyTotp(decryptSecret(user.totp_secret), code);
  if (step == null) {
    audit(db, { actorId: userId, actorLabel: user.display_name, action: 'auth.mfa_confirm_failed', entity: 'app_user', entityId: userId });
    throw new HttpError(401, 'invalid_code', 'That code is not valid. Check the clock on your device.');
  }
  db.prepare(`update app_user set totp_confirmed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), totp_last_step = ?
              where id = ?`).run(step, userId);
  const recoveryCodes = issueRecoveryCodes(db, { userId });
  audit(db, { actorId: userId, actorLabel: user.display_name, action: 'auth.mfa_enabled', entity: 'app_user', entityId: userId });
  return { recoveryCodes };
}

export async function disableMfa(db, { userId, verifyPassword }) {
  const user = db.prepare('select * from app_user where id = ?').get(userId);
  if (!user) throw new HttpError(404, 'user_not_found', 'No such user.');
  if (!(await verifyPassword())) throw new HttpError(401, 'invalid_credentials', 'Password is wrong.');
  db.prepare('update app_user set totp_secret = null, totp_confirmed_at = null, totp_last_step = null where id = ?').run(userId);
  db.prepare('delete from mfa_recovery_code where user_id = ?').run(userId);
  audit(db, { actorId: userId, actorLabel: user.display_name, action: 'auth.mfa_disabled', entity: 'app_user', entityId: userId });
  return true;
}

/** Called by the admin password reset: a reset must not be blocked by MFA. */
export function clearMfa(db, userId) {
  db.prepare('update app_user set totp_secret = null, totp_confirmed_at = null, totp_last_step = null where id = ?').run(userId);
  db.prepare('delete from mfa_recovery_code where user_id = ?').run(userId);
}
