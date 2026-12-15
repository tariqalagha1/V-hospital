/**
 * Authentication and authorisation.
 *
 * Passwords: scrypt with a per-user random salt, compared in constant time.
 * Sessions: random 256-bit token handed to the client, stored only as SHA-256.
 * Authorisation: an explicit role → permission table below, checked per route.
 *
 * The rule this module exists to enforce: request bodies never name the actor.
 */

import { randomBytes, scrypt as scryptCb, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { audit } from '../db/lib.mjs';
import { decryptSecret } from './secrets.mjs';
import { HttpError } from './errors.mjs';
import { createChallenge, consumeChallenge, readChallenge, registerChallengeFailure, verifyTotp, consumeRecoveryCode, clearMfa } from './mfa.mjs';

export { HttpError };

const scrypt = promisify(scryptCb);

export const SCRYPT_TARGET = Object.freeze({ N: 131072, r: 8, p: 1, keyLen: 64, maxmem: 256 * 1024 * 1024 });
const LEGACY_SCRYPT = Object.freeze({ N: 16384, r: 8, p: 1, keyLen: 64, maxmem: 64 * 1024 * 1024 });

/** Target parameters in production modes; lower N is permitted only in development/test via VH_SCRYPT_N. */
export function activeScryptParams(env = process.env) {
  const prod = env.VH_MODE === 'server' || env.VH_MODE === 'desktop' || (env.NODE_ENV === 'production' && !env.VH_MODE);
  if (!prod && env.VH_SCRYPT_N) {
    const n = Number(env.VH_SCRYPT_N);
    if (Number.isInteger(n) && n >= 1024 && n <= SCRYPT_TARGET.N && (n & (n - 1)) === 0) {
      return { ...SCRYPT_TARGET, N: n, maxmem: Math.max(64 * 1024 * 1024, 128 * n * 8 * 2) };
    }
  }
  return SCRYPT_TARGET;
}

export function parseScryptAlgo(algo) {
  if (algo == null || algo === 'scrypt') return LEGACY_SCRYPT;
  const m = /^scrypt\$N=(\d+),r=(\d+),p=(\d+)$/.exec(String(algo));
  if (!m) return null;
  const N = Number(m[1]);
  const r = Number(m[2]);
  const p = Number(m[3]);
  if (!Number.isInteger(N) || N < 1024 || N > (1 << 20) || (N & (N - 1)) !== 0) return null;
  if (!Number.isInteger(r) || r < 1 || r > 32 || !Number.isInteger(p) || p < 1 || p > 16) return null;
  return { N, r, p, keyLen: 64, maxmem: Math.max(64 * 1024 * 1024, 256 * N * r) };
}

export const SESSION_COOKIE = 'vh_session';
export const SESSION_TTL_MS = Number(process.env.VH_SESSION_TTL_MS ?? 8 * 3600_000);
export const SESSION_IDLE_MS = Number(process.env.VH_SESSION_IDLE_MS ?? 30 * 60_000);
const SESSION_REVOKED_RETENTION_MS = 7 * 24 * 3600_000;
const MAX_FAILED = 5;
const LOCK_MS = 15 * 60_000;

/** role → permissions. Explicit beats clever: this table is the whole policy. */
export const ROLE_PERMISSIONS = Object.freeze({
  physician: [
    'patient.search', 'patient.read', 'note.create', 'ai.suggest', 'ai.decide', 'audit.read',
    'order.create', 'order.cancel', 'specimen.collect', 'result.enter', 'result.finalize',
    'diagnosis.create', 'document.upload', 'document.delete', 'prescribe', 'dispense', 'encounter.create',
    'stock.read', 'stock.manage', 'appointment.read', 'appointment.book',
    'admit.read', 'admit.manage', 'admit.approve', 'biometric.enroll', 'biometric.identify', 'biometric.manage', 'nursing.record', 'nursing.task',
    'form.read', 'form.write', 'form.manage', 'specimen.process', 'purchase.read', 'purchase.manage',
    'task.read', 'task.manage', 'comms.read', 'comms.write', 'optical.read', 'optical.manage',
  ],
  pharmacist: ['patient.search', 'patient.read', 'pharmacy.verify', 'dispense', 'stock.read',
    'stock.manage', 'comms.read', 'task.read'],
  nurse: ['patient.search', 'biometric.enroll', 'biometric.identify', 'patient.read', 'note.create', 'ai.suggest', 'specimen.collect', 'document.upload', 'dispense', 'encounter.create', 'stock.read', 'appointment.read', 'admit.read', 'admit.manage', 'nursing.record', 'nursing.task', 'specimen.process', 'form.read', 'form.write', 'task.read', 'task.manage', 'comms.read', 'comms.write', 'optical.read', 'optical.manage'],
  lab: ['patient.search', 'patient.read', 'result.enter', 'result.finalize', 'specimen.process', 'comms.read', 'comms.write'],
  registrar: ['patient.search', 'patient.read', 'patient.create', 'biometric.enroll', 'biometric.identify', 'encounter.create', 'appointment.read', 'appointment.book', 'form.read', 'form.write', 'task.read', 'task.manage', 'comms.read', 'comms.write', 'optical.read', 'optical.manage'],
  billing: ['patient.search', 'patient.read', 'audit.read', 'invoice.create', 'invoice.edit', 'price.override', 'payment.take', 'invoice.void',
    'payment.reverse', 'refund.issue', 'creditnote.issue', 'shift.open', 'shift.close', 'shift.read', 'report.read', 'report.manage', 'claim.read', 'claim.manage', 'optical.read', 'optical.manage', 'banking.read', 'banking.manage', 'payables.read', 'payables.manage', 'purchase.read',
    'gl.read', 'gl.post', 'gl.close', 'company.read', 'company.manage'],
  admin: ['patient.search', 'patient.read', 'patient.create', 'patient.override', 'audit.read', 'user.manage', 'password.reset', 'invoice.void', 'biometric.enroll', 'biometric.identify', 'biometric.manage', 'stock.read', 'stock.manage',
    'payment.reverse', 'refund.issue', 'creditnote.issue', 'shift.open', 'shift.close', 'shift.read', 'report.read', 'report.manage', 'tariff.manage', 'appointment.read', 'appointment.book', 'resource.manage', 'claim.read', 'claim.manage', 'form.read', 'form.write', 'form.manage', 'purchase.read', 'purchase.manage', 'task.read', 'task.manage', 'comms.read', 'comms.write', 'optical.read', 'optical.manage', 'banking.read', 'banking.manage', 'payables.read', 'payables.manage',
    'gl.read', 'gl.post', 'gl.close', 'company.read', 'company.manage', 'administration.read', 'administration.manage', 'admit.read', 'admit.manage',
    'stock.transfer', 'stock.approve', 'price.override', 'price.override.approve'],
});

// authorisation follows the permission profile when one is set (a pharmacist is not a physician with stock rights),
// and falls back to the legacy role label otherwise
export const can = (user, permission) =>
  !!user && (ROLE_PERMISSIONS[user.profile ?? user.role] ?? []).includes(permission);

/* HttpError lives in ./errors.mjs and is re-exported above. */

/* ---------------------------------------------------------------- passwords */

export async function hashPassword(password, { params = activeScryptParams() } = {}) {
  if (typeof password !== 'string' || password.length < 12) {
    throw new HttpError(400, 'weak_password', 'Password must be at least 12 characters.');
  }
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, params.keyLen, { N: params.N, r: params.r, p: params.p, maxmem: params.maxmem });
  return { algo: `scrypt$N=${params.N},r=${params.r},p=${params.p}`, salt: salt.toString('hex'), hash: hash.toString('hex') };
}

/**
 * Verify a password asynchronously. The algorithm/parameters are read from the stored encoding so a
 * legacy hash (algo 'scrypt' = N 16384) still verifies and can be transparently upgraded at login.
 */
export async function verifyPassword(password, { hash, salt, algo = 'scrypt' }) {
  if (!hash || !salt) return false;
  const params = parseScryptAlgo(algo);
  if (!params) return false;
  const expected = Buffer.from(hash, 'hex');
  const actual = await scrypt(String(password ?? ''), Buffer.from(salt, 'hex'), expected.length,
    { N: params.N, r: params.r, p: params.p, maxmem: params.maxmem });
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** A readable but high-entropy dev password: no dictionary word, no pattern to guess. */
export function generatePassword(bytes = 12) {
  return randomBytes(bytes).toString('base64url');
}

/* ---------------------------------------------------------------- sessions */

const digest = (token) => createHash('sha256').update(token).digest('hex');

/** Remove expired sessions and revoked sessions older than the retention window. */
export function purgeExpiredSessions(db, { nowMs = Date.now(), revokedRetentionMs = SESSION_REVOKED_RETENTION_MS } = {}) {
  const nowIso = new Date(nowMs).toISOString();
  const revokedCutoff = new Date(nowMs - revokedRetentionMs).toISOString();
  const res = db.prepare(`delete from auth_session
                          where expires_at <= ? or (revoked_at is not null and revoked_at <= ?)`)
    .run(nowIso, revokedCutoff);
  return res.changes ?? 0;
}

export function createSession(db, { userId, ip = null, userAgent = null, ttlMs = SESSION_TTL_MS }) {
  purgeExpiredSessions(db);
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  db.prepare(`insert into auth_session(token_hash, user_id, expires_at, ip, user_agent, last_seen_at)
              values (?,?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`).run(digest(token), userId, expiresAt, ip, userAgent?.slice(0, 300) ?? null);
  return { token, expiresAt };
}

export function resolveSession(db, token) {
  if (!token) return null;
  const row = db.prepare(`
    select s.id as session_id, s.expires_at, s.revoked_at, s.last_seen_at, u.id, u.username, u.display_name, u.role,
           p.profile, u.disabled_at, u.must_change_password, u.totp_confirmed_at
    from auth_session s join app_user u on u.id = s.user_id
    left join staff_profile p on p.user_id = u.id
    where s.token_hash = ?`).get(digest(token));
  if (!row) return null;
  if (row.revoked_at) return { error: 'revoked' };
  if (row.disabled_at) return { error: 'disabled' };
  const now = Date.now();
  if (new Date(row.expires_at).getTime() <= now) return { error: 'expired' };
  const idleMs = Number(process.env.VH_SESSION_IDLE_MS ?? SESSION_IDLE_MS);
  if (idleMs > 0 && row.last_seen_at && now - new Date(row.last_seen_at).getTime() > idleMs) {
    db.prepare(`update auth_session set revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), revoke_reason = 'idle_timeout'
                where id = ? and revoked_at is null`).run(row.session_id);
    return { error: 'idle_expired' };
  }
  db.prepare(`update auth_session set last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') where id = ?`)
    .run(row.session_id);
  return {
    id: row.id, username: row.username, display_name: row.display_name, role: row.role,
    profile: row.profile ?? null,
    sessionId: row.session_id, must_change_password: !!row.must_change_password,
    mfaEnabled: !!row.totp_confirmed_at,
  };
}

/** Revoke every live session for a user (password change, reset, account disable, privilege change). */
export function revokeUserSessions(db, userId, reason = 'revoked', { exceptSessionId = null } = {}) {
  const res = exceptSessionId == null
    ? db.prepare(`update auth_session set revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), revoke_reason = ?
                  where user_id = ? and revoked_at is null`).run(reason, userId)
    : db.prepare(`update auth_session set revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), revoke_reason = ?
                  where user_id = ? and revoked_at is null and id <> ?`).run(reason, userId, exceptSessionId);
  return res.changes ?? 0;
}

/** Administrative account disable: disables the account and revokes its live sessions. */
export function disableUser(db, { userId, actorId = null, actorLabel = null, reason = 'account_disabled' }) {
  const user = db.prepare('select id, username, display_name, disabled_at from app_user where id = ?').get(userId);
  if (!user) throw new HttpError(404, 'user_not_found', 'No such user.');
  db.prepare(`update app_user set disabled_at = coalesce(disabled_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')) where id = ?`).run(user.id);
  const revoked = revokeUserSessions(db, user.id, reason);
  audit(db, { actorId, actorLabel, action: 'auth.user_disabled', entity: 'app_user', entityId: user.id, detail: { username: user.username, revokedSessions: revoked } });
  return { userId: user.id, revokedSessions: revoked };
}

export function revokeSession(db, token, reason = 'logout') {
  if (!token) return false;
  const res = db.prepare(`update auth_session set revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), revoke_reason = ?
                          where token_hash = ? and revoked_at is null`).run(reason, digest(token));
  return res.changes > 0;
}

/* ---------------------------------------------------------------- login */

export async function login(db, { username, password, ip = null, userAgent = null, previousToken = null }) {
  const user = db.prepare('select * from app_user where username = ?').get(String(username ?? '').trim().toLowerCase());
  const fail = (code, message, status = 401) => {
    audit(db, { actorLabel: String(username ?? '').slice(0, 60), action: 'auth.login_failed', entity: 'auth', detail: { code, ip } });
    throw new HttpError(status, code, message);
  };

  if (!user) fail('invalid_credentials', 'Invalid username or password.');
  if (user.disabled_at) fail('account_disabled', 'This account is disabled.');
  if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
    fail('account_locked', `Too many failed attempts. Try again after ${user.locked_until}.`, 423);
  }

  if (!(await verifyPassword(password, { hash: user.password_hash, salt: user.password_salt, algo: user.password_algo }))) {
    const attempts = (user.failed_attempts ?? 0) + 1;
    const lockedUntil = attempts >= MAX_FAILED ? new Date(Date.now() + LOCK_MS).toISOString() : null;
    db.prepare('update app_user set failed_attempts = ?, locked_until = ? where id = ?').run(attempts, lockedUntil, user.id);
    if (lockedUntil) {
      audit(db, { actorId: user.id, actorLabel: user.display_name, action: 'auth.lockout', entity: 'app_user', entityId: user.id, detail: { attempts } });
      throw new HttpError(423, 'account_locked', `Account locked for 15 minutes after ${attempts} failed attempts.`);
    }
    fail('invalid_credentials', 'Invalid username or password.');
  }

  // Transparent hash upgrade: a legacy or weaker hash is re-hashed with the current parameters at
  // the next successful sign-in, so existing accounts improve without a password reset.
  const targetParams = activeScryptParams();
  const currentParams = parseScryptAlgo(user.password_algo);
  if (!currentParams || currentParams.N !== targetParams.N || currentParams.r !== targetParams.r || currentParams.p !== targetParams.p) {
    const fresh = await hashPassword(password, { params: targetParams });
    db.prepare('update app_user set password_hash = ?, password_salt = ?, password_algo = ? where id = ?')
      .run(fresh.hash, fresh.salt, fresh.algo, user.id);
    audit(db, { actorId: user.id, actorLabel: user.display_name, action: 'auth.password_rehash', entity: 'app_user', entityId: user.id,
      detail: { from: user.password_algo ?? 'scrypt', to: fresh.algo } });
  }

  db.prepare(`update app_user set failed_attempts = 0, locked_until = null, last_login_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
              where id = ?`).run(user.id);

  // A password alone is not a session when a second factor is enrolled.
  if (user.totp_confirmed_at) {
    const challenge = createChallenge(db, { userId: user.id, ip, userAgent });
    audit(db, { actorId: user.id, actorLabel: user.display_name, action: 'auth.mfa_challenge', entity: 'app_user', entityId: user.id });
    return { mfaRequired: true, challenge: challenge.token, expiresAt: challenge.expiresAt };
  }

  if (previousToken) revokeSession(db, previousToken, 'rotated');
  const session = createSession(db, { userId: user.id, ip, userAgent });
  audit(db, { actorId: user.id, actorLabel: user.display_name, action: 'auth.login', entity: 'app_user', entityId: user.id, detail: { sessionId: session.sessionId } });
  return { ...session, user: { id: user.id, username: user.username, display_name: user.display_name, role: user.role, must_change_password: !!user.must_change_password } };
}

/**
 * Second step of sign-in: challenge token + TOTP code (or a recovery code).
 * On success the challenge is consumed and a normal session is issued.
 */
export function completeMfaLogin(db, { challengeToken, code, recoveryCode = null, ip = null, userAgent = null, previousToken = null }) {
  const challenge = readChallenge(db, challengeToken);
  if (!challenge || challenge.error) {
    const code2 = challenge?.error ?? 'challenge_invalid';
    throw new HttpError(401, code2, 'Sign in again to get a new verification prompt.');
  }
  const user = db.prepare('select * from app_user where id = ?').get(challenge.user_id);
  if (!user || user.disabled_at || !user.totp_confirmed_at) {
    throw new HttpError(401, 'challenge_invalid', 'This sign-in can no longer be completed.');
  }

  let accepted = false;
  let via = null;

  if (recoveryCode) {
    accepted = consumeRecoveryCode(db, { userId: user.id, code: recoveryCode });
    via = 'recovery_code';
    if (accepted) audit(db, { actorId: user.id, actorLabel: user.display_name, action: 'auth.mfa_recovery_used', entity: 'app_user', entityId: user.id });
  } else {
    const step = verifyTotp(decryptSecret(user.totp_secret), code, { lastStep: user.totp_last_step });
    if (step != null) {
      db.prepare('update app_user set totp_last_step = ? where id = ?').run(step, user.id);
      accepted = true;
      via = 'totp';
    }
  }

  if (!accepted) {
    const state = registerChallengeFailure(db, challenge);
    audit(db, { actorId: user.id, actorLabel: user.display_name, action: 'auth.mfa_failed', entity: 'app_user', entityId: user.id, detail: { attempts: state.attempts, exhausted: state.exhausted } });
    if (state.exhausted) throw new HttpError(429, 'challenge_exhausted', 'Too many incorrect codes. Sign in again.');
    throw new HttpError(401, 'invalid_code', `Incorrect code. ${state.remaining} attempt(s) left.`);
  }

  consumeChallenge(db, challenge);
  if (previousToken) revokeSession(db, previousToken, 'rotated');
  const session = createSession(db, { userId: user.id, ip, userAgent });
  audit(db, { actorId: user.id, actorLabel: user.display_name, action: 'auth.login', entity: 'app_user', entityId: user.id, detail: { sessionId: session.sessionId, secondFactor: via } });
  return {
    ...session, secondFactor: via,
    user: { id: user.id, username: user.username, display_name: user.display_name, role: user.role, must_change_password: !!user.must_change_password },
  };
}

/* ---------------------------------------------------------------- cookies */

export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k) continue;
    out[k] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function sessionCookie(token, { ttlMs = SESSION_TTL_MS, secure = false } = {}) {
  const maxAge = Math.floor(ttlMs / 1000);
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}; Max-Age=${maxAge}`;
}

export function clearSessionCookie({ secure = false } = {}) {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}; Max-Age=0`;
}

/* ---------------------------------------------------------------- CSRF */

export const CSRF_COOKIE = 'vh_csrf';
export const CSRF_HEADER = 'x-csrf-token';

export function newCsrfToken() {
  return randomBytes(24).toString('base64url');
}

/** Readable by our own JavaScript (not HttpOnly) so it can be echoed in a header. */
export function csrfCookie(token, { secure = false } = {}) {
  return `${CSRF_COOKIE}=${encodeURIComponent(token)}; Path=/; SameSite=Lax${secure ? '; Secure' : ''}`;
}

/**
 * Double-submit check: the header must match the cookie. A cross-site form post
 * can send the cookie but cannot set a custom header, so it fails here.
 * Server-side callers (the test harness) may set the header explicitly.
 */
export function requireCsrf(req) {
  const method = (req.method ?? 'GET').toUpperCase();
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return;
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[CSRF_COOKIE];
  const headerToken = req.headers[CSRF_HEADER];
  if (!cookieToken || !headerToken) {
    throw new HttpError(403, 'csrf_missing', 'Missing CSRF token. Reload and try again.');
  }
  const a = Buffer.from(String(cookieToken));
  const b = Buffer.from(String(headerToken));
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new HttpError(403, 'csrf_mismatch', 'CSRF token did not match.');
  }
}

/* ---------------------------------------------------------------- login rate limiting */

const RATE = { windowMs: 15 * 60_000, max: 10, blockMs: 15 * 60_000 };
const attempts = new Map();     // ip → { count, first, blockedUntil }

/** Per-source throttle. Complements the per-account lockout in login(). */
export function checkLoginRate(ip) {
  if (!ip) return;
  const now = Date.now();
  const rec = attempts.get(ip);
  if (!rec) return;
  if (rec.blockedUntil && rec.blockedUntil > now) {
    throw new HttpError(429, 'rate_limited', 'Too many attempts from this address. Try again later.');
  }
  if (rec.first + RATE.windowMs < now) attempts.delete(ip);
}

export function noteLoginAttempt(ip, { success = false } = {}) {
  if (!ip) return;
  if (success) { attempts.delete(ip); return; }
  const now = Date.now();
  const rec = attempts.get(ip) ?? { count: 0, first: now, blockedUntil: null };
  if (rec.first + RATE.windowMs < now) { rec.count = 0; rec.first = now; rec.blockedUntil = null; }
  rec.count += 1;
  if (rec.count >= RATE.max) rec.blockedUntil = now + RATE.blockMs;
  attempts.set(ip, rec);
  if (attempts.size > 5000) attempts.clear();   // bounded memory for a single-process server
}

export function rateLimitSnapshot() {
  return { tracked: attempts.size, windowMs: RATE.windowMs, max: RATE.max };
}

/** Test seam: clears per-IP attempt counters between suites. */
export function resetRateLimiterForTests() {
  attempts.clear();
}

/* ---------------------------------------------------------------- guards */

/** Throws HttpError(401) unless the request carries a live session. */
export function requireUser(db, req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  const session = resolveSession(db, token);
  // resolveSession returns {error} rather than null for revoked/expired/disabled rows;
  // treating that object as a user would let a dead session through with no role.
  if (!session || session.error) {
    const code = session?.error === 'expired' ? 'session_expired'
      : session?.error === 'revoked' ? 'session_revoked'
        : session?.error === 'disabled' ? 'account_disabled'
          : session?.error === 'idle_expired' ? 'session_idle_expired'
            : 'unauthenticated';
    throw new HttpError(401, code, 'Sign in to continue.');
  }
  return session;
}

export function requirePermission(db, req, permission) {
  const user = requireUser(db, req);
  if (user.must_change_password) {
    throw new HttpError(403, 'password_change_required', 'Set a new password before continuing.');
  }
  if (!can(user, permission)) {
    audit(db, { actorId: user.id, actorLabel: user.display_name, action: 'auth.denied', entity: 'route', detail: { permission, path: req.url } });
    const denied = new HttpError(403, 'forbidden', `Your role (${user.role}) cannot ${permission}.`);
    denied.audited = true;
    throw denied;
  }
  return user;
}

/* ---------------------------------------------------------------- password rotation */

/** Self-service change. Requires the current password and kills every other session. */
export async function changePassword(db, { userId, currentPassword, newPassword }) {
  const user = db.prepare('select * from app_user where id = ?').get(userId);
  if (!user) throw new HttpError(404, 'user_not_found', 'No such user.');
  if (!(await verifyPassword(currentPassword, { hash: user.password_hash, salt: user.password_salt, algo: user.password_algo }))) {
    audit(db, { actorId: user.id, actorLabel: user.display_name, action: 'auth.password_change_failed', entity: 'app_user', entityId: user.id });
    throw new HttpError(401, 'invalid_credentials', 'Current password is wrong.');
  }
  if (String(newPassword ?? '').length < 12) {
    throw new HttpError(400, 'weak_password', 'Password must be at least 12 characters.');
  }
  if (String(newPassword) === String(currentPassword)) {
    throw new HttpError(400, 'password_unchanged', 'Choose a password you have not used here.');
  }
  const { hash, salt, algo } = await hashPassword(newPassword);
  db.prepare(`update app_user set password_hash = ?, password_salt = ?, password_algo = ?,
              must_change_password = 0, password_changed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
              where id = ?`).run(hash, salt, algo, user.id);
  // every other session dies; the caller's own session is revoked too, forcing a fresh sign-in
  db.prepare(`update auth_session set revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), revoke_reason = 'password_change'
              where user_id = ? and revoked_at is null`).run(user.id);
  audit(db, { actorId: user.id, actorLabel: user.display_name, action: 'auth.password_change', entity: 'app_user', entityId: user.id });
  return true;
}

/** Administrative reset: returns the generated password exactly once. */
export async function resetPassword(db, { userId, actorId, actorLabel }) {
  const user = db.prepare('select * from app_user where id = ?').get(userId);
  if (!user) throw new HttpError(404, 'user_not_found', 'No such user.');
  const password = generatePassword();
  const { hash, salt, algo } = await hashPassword(password);
  db.prepare(`update app_user set password_hash = ?, password_salt = ?, password_algo = ?,
              must_change_password = 1, failed_attempts = 0, locked_until = null
              where id = ?`).run(hash, salt, algo, user.id);
  db.prepare(`update auth_session set revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), revoke_reason = 'password_reset'
              where user_id = ? and revoked_at is null`).run(user.id);
  // a helpdesk reset must be usable by someone who lost their authenticator
  clearMfa(db, user.id);
  audit(db, { actorId, actorLabel, action: 'auth.password_reset', entity: 'app_user', entityId: user.id, detail: { username: user.username } });
  return { username: user.username, password };
}
