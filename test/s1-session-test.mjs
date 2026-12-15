/** S1-06 (F-04) — session idle timeout, rotation on login, revocation on disable, expired cleanup. */

process.env.VH_KEY_PASSPHRASE = process.env.VH_KEY_PASSPHRASE || 's1-session-test-passphrase-0001';
process.env.VH_SCRYPT_N = process.env.VH_SCRYPT_N || '16384';

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import * as auth from '../server/auth.mjs';
import { createServer } from '../server/index.mjs';
import { makeClient } from './helpers.mjs';

const { purgeExpiredSessions, disableUser } = auth;
const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-session-'));
const app = await createServer({ dbFile: path.join(tmp, 'vh.db'), allowInsecureConfig: true, env: { ...process.env, VH_MODE: 'test', VH_SCRYPT_N: '16384', VH_LOG_LEVEL: 'error' } });
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}`;
const cred = app.credentials.find((c) => c.role === 'physician');
const uid = app.db.prepare('select id from app_user where username = ?').get(cred.username).id;
const rawMe = (token) => fetch(base + '/api/patients', { headers: { cookie: `vh_session=${encodeURIComponent(token)}` } }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

try {
  await check('idle sessions expire and are revoked with reason idle_timeout', async () => {
    const client = makeClient(base);
    eq((await client.login(cred.username, cred.password)).status, 200, 'login');
    const old = new Date(Date.now() - 31 * 60_000).toISOString();
    app.db.prepare('update auth_session set last_seen_at = ? where user_id = ? and revoked_at is null').run(old, uid);
    const me = await client.get('/api/patients');
    eq(me.status, 401, 'idle session must be refused');
    eq(me.body.error, 'session_idle_expired', 'idle error code');
    const row = app.db.prepare('select revoke_reason, revoked_at from auth_session where user_id = ? order by id desc limit 1').get(uid);
    eq(row.revoke_reason, 'idle_timeout', 'revoke reason');
    assert(row.revoked_at, 'revoked_at missing');
    return 'idle_timeout after >30 min';
  });

  await check('login rotates the session: the previous token is revoked and a new one issued', async () => {
    const client = makeClient(base);
    eq((await client.login(cred.username, cred.password)).status, 200, 'first login');
    const oldToken = decodeURIComponent(client.jar.get('vh_session'));
    eq((await client.login(cred.username, cred.password)).status, 200, 'second login with existing cookie');
    const newToken = decodeURIComponent(client.jar.get('vh_session'));
    assert(oldToken !== newToken, 'token did not change on re-login');
    const old = await rawMe(oldToken);
    eq(old.status, 401, 'old token status');
    eq(old.body.error, 'session_revoked', 'old token error');
    const fresh = await rawMe(newToken);
    eq(fresh.status, 200, 'new token works');
    return 'old token revoked (rotated), new token accepted';
  });

  await check('account disable revokes live sessions server-side', async () => {
    const client = makeClient(base);
    eq((await client.login(cred.username, cred.password)).status, 200, 'login');
    const res = disableUser(app.db, { userId: uid, actorId: uid, actorLabel: 'test' });
    assert(res.revokedSessions >= 1, 'no sessions revoked');
    const me = await client.get('/api/patients');
    eq(me.status, 401, 'disabled session status');
    assert(['session_revoked', 'account_disabled'].includes(me.body.error), `disabled error: ${me.body.error}`);
    eq(app.db.prepare('select revoke_reason from auth_session where user_id = ? order by id desc limit 1').get(uid).revoke_reason, 'account_disabled', 'reason');
    app.db.prepare('update app_user set disabled_at = null where id = ?').run(uid);
    return `disabled, ${res.revokedSessions} session(s) revoked`;
  });

  await check('expired and stale revoked sessions are cleaned up; active rows are protected', async () => {
    const hash = (t) => createHash('sha256').update(t).digest('hex');
    const ins = app.db.prepare(`insert into auth_session(token_hash, user_id, expires_at, revoked_at, revoke_reason) values (?,?,?,?,?)`);
    const expired = 'expired-' + randomBytes(8).toString('hex');
    const staleRevoked = 'revoked-' + randomBytes(8).toString('hex');
    const active = 'active-' + randomBytes(8).toString('hex');
    const past = new Date(Date.now() - 3600_000).toISOString();
    const longAgo = new Date(Date.now() - 10 * 24 * 3600_000).toISOString();
    const future = new Date(Date.now() + 3600_000).toISOString();
    ins.run(hash(expired), uid, past, null, null);
    ins.run(hash(staleRevoked), uid, future, longAgo, 'logout');
    ins.run(hash(active), uid, future, null, null);
    const purged = purgeExpiredSessions(app.db);
    assert(purged >= 2, `purged only ${purged}`);
    eq(app.db.prepare('select count(*) c from auth_session where token_hash = ?').get(hash(expired)).c, 0, 'expired row remains');
    eq(app.db.prepare('select count(*) c from auth_session where token_hash = ?').get(hash(staleRevoked)).c, 0, 'stale revoked row remains');
    eq(app.db.prepare('select count(*) c from auth_session where token_hash = ?').get(hash(active)).c, 1, 'active row must remain');
    let blocked = false;
    try { app.db.prepare('delete from auth_session where token_hash = ?').run(hash(active)); }
    catch { blocked = true; }
    assert(blocked, 'trigger no longer protects an active session');
    return `purged ${purged} rows; active delete blocked by trigger`;
  });
} finally {
  await app.close();
}

for (const r of results) console.log(`${r.ok ? 'ok' : 'FAIL'} ${r.name}${r.ok ? '' : ' — ' + r.detail}`);
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
