/**
 * MFA suite: RFC 6238 vectors, enrolment, challenge flow, replay, recovery codes,
 * disable, and the interaction with an administrative password reset.
 *
 *   node test/mfa-test.mjs
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/index.mjs';
import { createServer as _unused } from 'node:http';
import { hotp, totp, verifyTotp, base32Encode, base32Decode, generateSecret } from '../server/mfa.mjs';
import { makeClient } from './helpers.mjs';

const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-mfa-'));
const dbFile = path.join(tmp, 'vh.db');
const app = await createServer({ dbFile, allowInsecureConfig: true, env: { ...process.env, VH_LOG_LEVEL: 'error' } });
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}`;
const cred = (role) => app.credentials.find((c) => c.role === role);

/**
 * TOTP codes are single-use per 30 s step (replay guard). Tests that need a fresh code
 * for the same user simulate the next window by clearing the recorded step, rather than
 * sleeping 30 s or weakening production behaviour.
 */
const nextWindow = (username) => app.db.prepare('update app_user set totp_last_step = null where username = ?').run(username);

/* ---------------------------------------------------------------- RFC vectors */

await check('hotp matches the RFC 4226 appendix D vectors', async () => {
  // secret "12345678901234567890" (ASCII) in base32
  const secret = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
  const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
  const got = expected.map((_, i) => hotp(secret, i));
  eq(got.join(','), expected.join(','), 'counter 0..9');
  return `${expected.length} vectors match`;
});

await check('totp matches the RFC 6238 SHA-1 vectors', async () => {
  const secret = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
  const cases = [
    [59, '287082'],
    [1111111109, '081804'],
    [1111111111, '050471'],
    [1234567890, '005924'],
    [2000000000, '279037'],
    [20000000000, '353130'],
  ];
  for (const [seconds, expected] of cases) {
    eq(totp(secret, seconds * 1000), expected, `t=${seconds}`);
  }
  return `${cases.length} vectors match`;
});

await check('base32 round-trips and rejects junk', async () => {
  const buf = Buffer.from([0, 1, 2, 250, 251, 252]);
  eq(base32Decode(base32Encode(buf)).toString('hex'), buf.toString('hex'), 'round trip');
  let threw = false;
  try { base32Decode('!!!!'); } catch { threw = true; }
  assert(threw, 'invalid base32 was accepted');
  const s = generateSecret();
  eq(s.length >= 32, true, `secret too short: ${s.length}`);
  return `${s.length} chars, 160-bit`;
});

await check('replay guard rejects a code already used', async () => {
  const secret = generateSecret();
  const now = Date.now();
  const step = verifyTotp(secret, totp(secret, now), { now });
  assert(step != null, 'fresh code rejected');
  const replay = verifyTotp(secret, totp(secret, now), { now, lastStep: step });
  eq(replay, null, 'replayed code was accepted');
  return `step ${step} accepted once`;
});

/* ---------------------------------------------------------------- enrolment */

const physician = cred('physician');
const client = makeClient(base);
let secret = null;
let recoveryCodes = [];

await check('sign-in without MFA works before enrolment', async () => {
  const r = await client.login(physician.username, physician.password);
  eq(r.status, 200, 'status');
  assert(r.body.user, 'no user returned');
  assert(!r.body.mfaRequired, 'unexpected MFA requirement');
  const status = await client.get('/api/auth/mfa/status');
  eq(status.body.enabled, false, 'MFA should be off');
  return 'session issued directly';
});

await check('enrolment returns a secret and an otpauth URI', async () => {
  const r = await client.post('/api/auth/mfa/enroll', {});
  eq(r.status, 200, 'status');
  assert(/^[A-Z2-7]{20,}$/.test(r.body.secret), `bad secret: ${r.body.secret}`);
  assert(r.body.otpauthUri.startsWith('otpauth://totp/'), 'bad otpauth uri');
  assert(r.body.otpauthUri.includes(`secret=${r.body.secret}`), 'uri lacks the secret');
  secret = r.body.secret;
  return r.body.secret.slice(0, 6) + '…';
});

await check('a wrong code does not complete enrolment', async () => {
  const r = await client.post('/api/auth/mfa/confirm', { code: '000000' });
  eq(r.status, 401, 'status');
  eq(r.body.error, 'invalid_code', 'error code');
  const status = await client.get('/api/auth/mfa/status');
  eq(status.body.enabled, false, 'MFA became enabled on a wrong code');
  return 'still disabled';
});

await check('confirming with the right code enables MFA and returns recovery codes', async () => {
  const r = await client.post('/api/auth/mfa/confirm', { code: totp(secret) });
  eq(r.status, 200, 'status');
  eq(r.body.recoveryCodes.length, 10, 'recovery code count');
  assert(r.body.recoveryCodes.every((c) => /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(c)), 'bad recovery code format');
  recoveryCodes = r.body.recoveryCodes;
  const status = await client.get('/api/auth/mfa/status');
  eq(status.body.enabled, true, 'MFA not enabled');
  eq(status.body.recoveryCodesRemaining, 10, 'remaining codes');
  return `10 codes, e.g. ${recoveryCodes[0].slice(0, 4)}-…`;
});

/* ---------------------------------------------------------------- challenge flow */

await check('password alone now yields a challenge, not a session', async () => {
  const fresh = makeClient(base);
  const r = await fresh.login(physician.username, physician.password);
  eq(r.status, 200, 'status');
  eq(r.body.mfaRequired, true, 'mfaRequired');
  assert(r.body.challenge, 'no challenge token');
  eq(fresh.jar.has('vh_session'), false, 'a session cookie was issued before the second factor');
  return `challenge expires ${r.body.expiresAt}`;
});

await check('a wrong code is rejected and counted', async () => {
  const fresh = makeClient(base);
  const login = await fresh.login(physician.username, physician.password);
  const bad = await fresh.call('/api/auth/mfa/verify', { method: 'POST', body: { challenge: login.body.challenge, code: '111111' }, withCsrf: false });
  eq(bad.status, 401, 'status');
  eq(bad.body.error, 'invalid_code', 'error code');
  assert(/attempt\(s\) left/.test(bad.body.message), 'no attempt count in the message');
  return bad.body.message;
});

await check('the right code completes sign-in', async () => {
  const fresh = makeClient(base);
  const login = await fresh.login(physician.username, physician.password);
  nextWindow(physician.username);            // enrolment consumed the current step
  const code = totp(secret);
  const ok = await fresh.call('/api/auth/mfa/verify', { method: 'POST', body: { challenge: login.body.challenge, code }, withCsrf: false });
  eq(ok.status, 200, `status (${ok.body?.error ?? ''})`);
  eq(ok.body.secondFactor, 'totp', 'second factor recorded');
  assert(fresh.jar.get('vh_session'), 'no session cookie after MFA');
  const chart = await fresh.get('/api/patients');
  eq(chart.status, 200, 'chart access after MFA');
  return `session for ${ok.body.user.display_name}`;
});

await check('a consumed challenge cannot be reused', async () => {
  const fresh = makeClient(base);
  const login = await fresh.login(physician.username, physician.password);
  nextWindow(physician.username);
  const code = totp(secret);
  const first = await fresh.call('/api/auth/mfa/verify', { method: 'POST', body: { challenge: login.body.challenge, code }, withCsrf: false });
  eq(first.status, 200, 'first use');
  const second = await fresh.call('/api/auth/mfa/verify', { method: 'POST', body: { challenge: login.body.challenge, code }, withCsrf: false });
  eq(second.status, 401, 'reuse status');
  eq(second.body.error, 'challenge_consumed', 'reuse error');
  return 'challenge is single-use';
});

await check('five wrong codes burn the challenge', async () => {
  const fresh = makeClient(base);
  const login = await fresh.login(physician.username, physician.password);
  let last = null;
  for (let i = 0; i < 5; i++) {
    last = await fresh.call('/api/auth/mfa/verify', { method: 'POST', body: { challenge: login.body.challenge, code: '999999' }, withCsrf: false });
  }
  eq(last.status, 429, 'fifth attempt status');
  eq(last.body.error, 'challenge_exhausted', 'error code');
  nextWindow(physician.username);
  const after = await fresh.call('/api/auth/mfa/verify', { method: 'POST', body: { challenge: login.body.challenge, code: totp(secret) }, withCsrf: false });
  eq(after.status, 401, 'a correct code must not revive a burned challenge');
  return 'burned after 5';
});

await check('an unknown challenge token is refused', async () => {
  const fresh = makeClient(base);
  const r = await fresh.call('/api/auth/mfa/verify', { method: 'POST', body: { challenge: 'not-a-token', code: '123456' }, withCsrf: false });
  eq(r.status, 401, 'status');
  return '401';
});

/* ---------------------------------------------------------------- recovery codes */

await check('a recovery code signs you in, exactly once', async () => {
  const fresh = makeClient(base);
  const login = await fresh.login(physician.username, physician.password);
  const r = await fresh.call('/api/auth/mfa/verify', { method: 'POST', body: { challenge: login.body.challenge, recoveryCode: recoveryCodes[0] }, withCsrf: false });
  eq(r.status, 200, 'status');
  eq(r.body.secondFactor, 'recovery_code', 'second factor');
  const status = await fresh.get('/api/auth/mfa/status');
  eq(status.body.recoveryCodesRemaining, 9, 'remaining after use');

  const again = makeClient(base);
  const login2 = await again.login(physician.username, physician.password);
  const reuse = await again.call('/api/auth/mfa/verify', { method: 'POST', body: { challenge: login2.body.challenge, recoveryCode: recoveryCodes[0] }, withCsrf: false });
  eq(reuse.status, 401, 'reused recovery code status');
  return 'consumed once, 9 left';
});

/* ---------------------------------------------------------------- lifecycle */

await check('disabling MFA requires the password', async () => {
  const fresh = makeClient(base);
  const login = await fresh.login(physician.username, physician.password);
  nextWindow(physician.username);
  const ok = await fresh.call('/api/auth/mfa/verify', { method: 'POST', body: { challenge: login.body.challenge, code: totp(secret) }, withCsrf: false });
  eq(ok.status, 200, 'sign in');

  const wrong = await fresh.post('/api/auth/mfa/disable', { password: 'not-the-password' });
  eq(wrong.status, 401, 'wrong password');
  const right = await fresh.post('/api/auth/mfa/disable', { password: physician.password });
  eq(right.status, 200, 'disable');
  const status = await fresh.get('/api/auth/mfa/status');
  eq(status.body.enabled, false, 'still enabled');

  const plain = makeClient(base);
  const r = await plain.login(physician.username, physician.password);
  eq(r.status, 200, 'login after disable');
  assert(r.body.user, 'password login should work again without a challenge');
  return 'disabled with password';
});

await check('an admin reset clears MFA so a lost device is recoverable', async () => {
  // re-enrol, then have an admin reset the password
  const reEnrol = makeClient(base);
  await reEnrol.login(physician.username, physician.password);
  const started = await reEnrol.post('/api/auth/mfa/enroll', {});
  assert(started.status === 200, `re-enrol failed: ${started.status} ${started.body?.error ?? ''}`);
  const secret2 = started.body.secret;
  const confirmed = await reEnrol.post('/api/auth/mfa/confirm', { code: totp(secret2) });
  eq(confirmed.status, 200, 're-enrol');

  const admin = makeClient(base);
  const adminUser = app.credentials.find((c) => c.role === 'admin');
  eq((await admin.login(adminUser.username, adminUser.password)).status, 200, 'admin sign-in');
  const target = app.db.prepare('select id from app_user where username = ?').get(physician.username);
  const reset = await admin.post(`/api/users/${target.id}/password-reset`, {});
  eq(reset.status, 200, 'reset');

  const after = makeClient(base);
  const login = await after.login(physician.username, reset.body.password);
  eq(login.status, 200, 'login with reset password');
  assert(!login.body.mfaRequired, 'MFA survived an administrative reset — user would be locked out');
  const status = app.db.prepare('select totp_secret, totp_confirmed_at from app_user where id = ?').get(target.id);
  eq(status.totp_secret, null, 'secret not cleared');
  eq(status.totp_confirmed_at, null, 'confirmation not cleared');
  return 'MFA cleared by reset';
});

await check('MFA events are audited', async () => {
  const rows = app.db.prepare(`select action from audit_event where action like 'auth.mfa%' or action like 'auth.login'`).all();
  const kinds = new Set(rows.map((r) => r.action));
  for (const expected of ['auth.mfa_challenge', 'auth.mfa_enabled', 'auth.mfa_failed', 'auth.mfa_recovery_used', 'auth.mfa_disabled']) {
    assert(kinds.has(expected), `missing audit action ${expected}`);
  }
  const logins = app.db.prepare(`select detail from audit_event where action='auth.login' and detail like '%secondFactor%'`).all();
  assert(logins.length >= 1, 'no login row records the second factor used');
  return `${rows.length} auth rows, ${kinds.size} distinct actions`;
});

await app.close();
try { await fs.rm(tmp, { recursive: true, force: true }); } catch { /* WAL may linger */ }

const width = Math.max(...results.map((r) => r.name.length));
console.log('\nVH MFA (TOTP) suite\n' + '─'.repeat(width + 14));
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(width)}  ${r.ok ? r.detail : '← ' + r.detail}`);
console.log('─'.repeat(width + 14));
console.log(`${results.length - failed}/${results.length} passed${failed ? `, ${failed} FAILED` : ''}\n`);
process.exit(failed ? 1 : 0);
