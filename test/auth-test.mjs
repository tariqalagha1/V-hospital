/**
 * Authentication, session, CSRF and authorisation suite.
 *
 *   node test/auth-test.mjs
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/index.mjs';
import { KeyVault, VHAgent } from '../ai/src/index.mjs';
import { startMock } from '../ai/test/mock-providers.mjs';
import { createSession, hashPassword, resetRateLimiterForTests } from '../server/auth.mjs';
import { makeClient } from './helpers.mjs';

const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-auth-'));
const dbFile = path.join(tmp, 'vh.db');

const mock = await startMock();
const vault = new KeyVault({ path: path.join(tmp, 'v.vault'), passphrase: 'test-pass' });
await vault.init();
await vault.setKey('openai', 'sk-test-0000000000000000');
const baseUrls = { openai: `${mock.url}/openai` };
const ai = { agent: new VHAgent({ vault, defaultProvider: 'openai', baseUrls }), vault, config: { provider: 'openai', model: null, baseUrls }, model: null };

const app = await createServer({ dbFile, ai, allowInsecureConfig: true });
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}`;

const cred = (role) => app.credentials.find((c) => c.role === role);
const clients = new Map();
async function signedIn(role) {
  if (clients.has(role)) return clients.get(role);
  const c = cred(role);
  const client = makeClient(base);
  const res = await client.login(c.username, c.password);
  eq(res.status, 200, `${role} sign-in`);
  clients.set(role, client);
  return client;
}

/* ---------------------------------------------------------------- passwords */

await check('password hashing is salted and verifiable', async () => {
  const a = await hashPassword('correct horse battery staple');
  const b = await hashPassword('correct horse battery staple');
  assert(a.hash !== b.hash, 'same password produced the same hash (no salt?)');
  assert(/^[0-9a-f]{32}$/.test(a.salt), 'salt is not 16 random bytes');
  eq(a.hash.length, 128, 'hash length');
  return 'scrypt, 16-byte salt, distinct per call';
});

await check('short passwords are refused at creation', async () => {
  let threw = null;
  try { await hashPassword('short'); } catch (e) { threw = e; }
  eq(threw?.code, 'weak_password', 'error code');
  return 'min 12 characters enforced';
});

await check('the database holds no plaintext password', async () => {
  const c = cred('physician');
  const dump = JSON.stringify(app.db.prepare('select * from app_user').all());
  assert(!dump.includes(c.password), 'a plaintext password is stored in app_user');
  return `${app.db.prepare('select count(*) c from app_user').get().c} users, hashes only`;
});

/* ---------------------------------------------------------------- login */

await check('wrong password is rejected without revealing which field failed', async () => {
  const c = cred('registrar');
  const client = makeClient(base);
  const { status, body } = await client.login(c.username, 'definitely-wrong-pass');
  eq(status, 401, 'status');
  eq(body.error, 'invalid_credentials', 'error code');
  assert(!/no such user|unknown user/i.test(body.message), 'message leaks account existence');
  return body.message;
});

await check('unknown username looks identical to a wrong password', async () => {
  const client = makeClient(base);
  const { status, body } = await client.login('nobody-here', 'x');
  eq(status, 401, 'status');
  eq(body.message, 'Invalid username or password.', 'generic message');
  return 'generic message';
});

await check('five failures lock the account, and the lock survives a correct password', async () => {
  const { hash, salt, algo } = await hashPassword('lockout-test-password');
  app.db.prepare(`insert into app_user(username, display_name, role, password_hash, password_salt, password_algo)
                  values ('lock.me','Lock Test','billing',?,?,?)`).run(hash, salt, algo);
  const client = makeClient(base);
  let last = null;
  for (let i = 0; i < 5; i++) last = await client.login('lock.me', 'wrong-password-1');
  eq(last.status, 423, 'fifth attempt status');
  eq(last.body.error, 'account_locked', 'error code');
  const good = await client.login('lock.me', 'lockout-test-password');
  eq(good.status, 423, 'correct password during lockout must still be refused');
  const locks = app.db.prepare("select action from audit_event where action in ('auth.lockout','auth.login_failed')").all();
  assert(locks.some((l) => l.action === 'auth.lockout'), 'lockout not audited');
  resetRateLimiterForTests();
  return `${locks.length} failed/lockout audit rows`;
});

await check('successful login issues HttpOnly and CSRF cookies', async () => {
  const client = makeClient(base);
  const c = cred('nurse');
  const res = await client.login(c.username, c.password);
  const sc = res.setCookies.join(' | ');
  assert(/vh_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax/.test(sc), `session cookie flags wrong: ${sc}`);
  assert(/vh_csrf=/.test(sc), 'no CSRF cookie issued');
  assert(!/Secure/.test(sc), 'loopback dev cookies should not claim Secure');
  eq(client.csrf()?.length > 10, true, 'csrf token not stored client-side');
  return 'session HttpOnly + csrf readable';
});

/* ---------------------------------------------------------------- CSRF */

await check('a mutating call without the CSRF header is refused', async () => {
  const client = await signedIn('physician');
  const bare = await client.call('/api/encounters/1/notes', { method: 'POST', body: { body: 'no token' }, withCsrf: false });
  eq(bare.status, 403, 'status');
  eq(bare.body.error, 'csrf_missing', 'error code');
  return '403 csrf_missing';
});

await check('a wrong CSRF token is refused', async () => {
  const client = await signedIn('physician');
  const bad = await client.call('/api/encounters/1/notes', {
    method: 'POST', body: { body: 'wrong token' }, headers: { 'x-csrf-token': 'not-the-real-token' },
  });
  eq(bad.status, 403, 'status');
  eq(bad.body.error, 'csrf_mismatch', 'error code');
  return '403 csrf_mismatch';
});

await check('the same call succeeds with the issued token', async () => {
  const client = await signedIn('physician');
  const ok = await client.post('/api/encounters/1/notes', { body: 'with token' });
  eq(ok.status, 201, 'status');
  return `note #${ok.body.id}`;
});

/* ---------------------------------------------------------------- roles */

await check('registrar can read the chart but not write to it', async () => {
  const c = await signedIn('registrar');
  eq((await c.get('/api/patients')).status, 200, 'patient search');
  const note = await c.post('/api/encounters/1/notes', { body: 'registrar note' });
  eq(note.status, 403, 'note.create must be forbidden');
  eq(note.body.error, 'forbidden', 'error code');
  eq((await c.post('/api/encounters/1/summary', {})).status, 403, 'ai.suggest must be forbidden');
  eq((await c.post('/api/encounters/1/orders', { kind: 'lab', code: 'X', label: 'Y' })).status, 403, 'order.create must be forbidden');
  return 'read ok, writes refused';
});

await check('nurse can draft but cannot sign a suggestion', async () => {
  const c = await signedIn('nurse');
  const draft = await c.post('/api/encounters/3/summary', {});
  eq(draft.status, 201, 'nurse should be able to draft');
  const decide = await c.post(`/api/suggestions/${draft.body.suggestion.id}/decision`, { decision: 'accepted' });
  eq(decide.status, 403, 'nurse must not be able to accept');
  const enc = await c.get('/api/encounters/3');
  eq(enc.body.suggestions.find((x) => x.id === draft.body.suggestion.id).status, 'proposed', 'acceptance must not have landed');
  return 'draft 201, decide 403, still proposed';
});

await check('physician can sign, and the signature is the session user', async () => {
  const c = await signedIn('physician');
  const me = (await c.get('/api/auth/me')).body.user;
  const draft = await c.post('/api/encounters/3/summary', {});
  eq(draft.status, 201, 'draft');
  const dec = await c.post(`/api/suggestions/${draft.body.suggestion.id}/decision`, { decision: 'accepted', actorId: 1 });
  eq(dec.status, 200, 'decide');
  eq(dec.body.decided_by, me.id, 'decided_by must be the session user');
  return `note #${dec.body.note_id} signed by ${me.display_name}`;
});

await check('denied attempts are audited with the acting user', async () => {
  const rows = app.db.prepare("select action, actor_label from audit_event where action = 'auth.denied'").all();
  assert(rows.length >= 3, `expected >= 3 denials, got ${rows.length}`);
  const known = app.db.prepare('select display_name from app_user').all().map((r) => r.display_name);
  assert(rows.every((r) => r.actor_label && known.includes(r.actor_label)), 'denial rows lack a real actor label');
  return `${rows.length} auth.denied rows by ${[...new Set(rows.map((r) => r.actor_label))].join(', ')}`;
});

/* ---------------------------------------------------------------- sessions */

await check('logout revokes the session immediately', async () => {
  const c = await signedIn('admin');
  eq((await c.get('/api/patients')).status, 200, 'before logout');
  eq((await c.post('/api/auth/logout', {})).status, 200, 'logout status');
  eq((await c.get('/api/patients')).status, 401, 'session must be dead after logout');
  clients.delete('admin');
  const audit = app.db.prepare("select action from audit_event where action = 'auth.logout'").all();
  assert(audit.length >= 1, 'logout not audited');
  return 'revoked + audited';
});

await check('an expired session reports session_expired', async () => {
  const c = cred('physician');
  const user = app.db.prepare('select id from app_user where username = ?').get(c.username);
  const { token } = createSession(app.db, { userId: user.id, ttlMs: -1000 });
  const r = await makeClient(base).call('/api/patients', { headers: { cookie: `vh_session=${token}` } });
  eq(r.status, 401, 'status');
  eq(r.body.error, 'session_expired', 'error code');
  return 'expired rejected distinctly';
});

await check('a forged token grants nothing', async () => {
  const r = await makeClient(base).call('/api/patients', { headers: { cookie: 'vh_session=not-a-real-token' } });
  eq(r.status, 401, 'status');
  return '401';
});

await check('sessions are retained, not deleted, on logout', async () => {
  const rows = app.db.prepare('select count(*) c from auth_session where revoked_at is not null').get().c;
  assert(rows >= 1, 'no revoked session rows retained');
  let threw = false;
  try { app.db.exec('delete from auth_session'); } catch { threw = true; }
  assert(threw, 'auth_session rows are deletable; history is not retained');
  return `${rows} revoked session(s) retained`;
});

await check('public health leaks no counts before sign-in', async () => {
  const { status, body } = await makeClient(base).get('/api/health');
  eq(status, 200, 'status');
  assert(body.counts === undefined, 'counts exposed without a session');
  return 'counts withheld';
});

/* ---------------------------------------------------------------- password rotation */

await check('self-service password change requires the current password', async () => {
  const { hash, salt, algo } = await hashPassword('original-password-1');
  app.db.prepare(`insert into app_user(username, display_name, role, password_hash, password_salt, password_algo)
                  values ('rotate.me','Rotate Test','nurse',?,?,?)`).run(hash, salt, algo);
  const c = makeClient(base);
  eq((await c.login('rotate.me', 'original-password-1')).status, 200, 'sign in');
  const wrong = await c.post('/api/auth/password', { currentPassword: 'nope', newPassword: 'brand-new-password-2' });
  eq(wrong.status, 401, 'wrong current password');
  const weak = await c.post('/api/auth/password', { currentPassword: 'original-password-1', newPassword: 'short' });
  eq(weak.status, 400, 'short new password');
  const ok = await c.post('/api/auth/password', { currentPassword: 'original-password-1', newPassword: 'brand-new-password-2' });
  eq(ok.status, 200, 'change');
  eq(ok.body.reauthRequired, true, 'client must be told to sign in again');
  eq((await c.get('/api/patients')).status, 401, 'sessions must die on password change');
  const oldPw = await makeClient(base).login('rotate.me', 'original-password-1');
  eq(oldPw.status, 401, 'old password still works');
  const newPw = await makeClient(base).login('rotate.me', 'brand-new-password-2');
  eq(newPw.status, 200, 'new password rejected');
  return 'rotated, sessions revoked';
});

await check('an admin reset forces a password change before any chart access', async () => {
  const admin = await signedIn('admin');
  const target = app.db.prepare("select id, username from app_user where username = 'reg.ali'").get();
  const reset = await admin.post(`/api/users/${target.id}/password-reset`, {});
  eq(reset.status, 200, 'reset status');
  assert(reset.body.password?.length >= 12, 'no generated password returned');
  const c = makeClient(base);
  eq((await c.login(target.username, reset.body.password)).status, 200, 'sign in with the reset password');
  const blocked = await c.get('/api/patients');
  eq(blocked.status, 403, 'chart access before changing password');
  eq(blocked.body.error, 'password_change_required', 'error code');
  const changed = await c.post('/api/auth/password', { currentPassword: reset.body.password, newPassword: 'registrar-chosen-pw-9' });
  eq(changed.status, 200, 'password change');
  const c2 = makeClient(base);
  eq((await c2.login(target.username, 'registrar-chosen-pw-9')).status, 200, 're-sign-in');
  eq((await c2.get('/api/patients')).status, 200, 'chart access after rotation');
  clients.delete('registrar');
  return 'gate held, then cleared';
});

/* ---------------------------------------------------------------- throttling */

await check('per-IP throttling kicks in after repeated failures', async () => {
  resetRateLimiterForTests();
  const c = makeClient(base);
  let last = null;
  for (let i = 0; i < 11; i++) last = await c.login('some.user.that.does.not.exist', 'wrong');
  eq(last.status, 429, 'expected a 429 from the source limiter');
  eq(last.body.error, 'rate_limited', 'error code');
  const blocked = await c.login(cred('physician').username, cred('physician').password);
  eq(blocked.status, 429, 'a blocked address must not be able to sign in at all');
  resetRateLimiterForTests();
  return '429 after 10 attempts, then reset';
});

/* ---------------------------------------------------------------- transport hardening */

await check('security headers are present on the app and the API', async () => {
  const page = await fetch(base + '/');
  const csp = page.headers.get('content-security-policy') ?? '';
  assert(/default-src 'self'/.test(csp), 'CSP missing');
  assert(/frame-ancestors 'none'/.test(csp), 'CSP frame-ancestors missing');
  eq(page.headers.get('x-content-type-options'), 'nosniff', 'nosniff');
  eq(page.headers.get('x-frame-options'), 'DENY', 'frame options');
  eq(page.headers.get('referrer-policy'), 'no-referrer', 'referrer policy');
  const api = await fetch(base + '/api/health');
  assert(/default-src 'self'/.test(api.headers.get('content-security-policy') ?? ''), 'API lacks CSP');
  return 'CSP, nosniff, DENY, no-referrer';
});

await check('readiness reports the applied schema version', async () => {
  const r = await makeClient(base).get('/api/ready');
  eq(r.status, 200, 'status');
  eq(r.body.ready, true, 'ready flag');
  const actual = app.db.prepare('select max(version) v from schema_migration').get().v;
  eq(r.body.migration, actual, 'schema version matches the database');
  assert(actual >= 3, `schema should be at least v3, saw v${actual}`);
  return `schema v${r.body.migration}`;
});

await mock.close();
await app.close();
try { await fs.rm(tmp, { recursive: true, force: true }); } catch { /* WAL may linger */ }

const width = Math.max(...results.map((r) => r.name.length));
console.log('\nVH auth, authorisation & hardening suite\n' + '─'.repeat(width + 14));
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(width)}  ${r.ok ? r.detail : '← ' + r.detail}`);
console.log('─'.repeat(width + 14));
console.log(`${results.length - failed}/${results.length} passed${failed ? `, ${failed} FAILED` : ''}\n`);
process.exit(failed ? 1 : 0);
