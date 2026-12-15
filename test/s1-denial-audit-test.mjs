/** S1-10 (F-07) — authorisation denials are audited (including 401/CSRF paths), once per denial. */

process.env.VH_KEY_PASSPHRASE = process.env.VH_KEY_PASSPHRASE || 's1-denial-test-passphrase-0001';
process.env.VH_SCRYPT_N = process.env.VH_SCRYPT_N || '16384';

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/index.mjs';
import { makeClient } from './helpers.mjs';

const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-denial-'));
const app = await createServer({ dbFile: path.join(tmp, 'vh.db'), allowInsecureConfig: true, env: { ...process.env, VH_MODE: 'test', VH_SCRYPT_N: '16384', VH_LOG_LEVEL: 'error' } });
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}`;
const rows = (sql, ...a) => app.db.prepare(sql).all(...a);

try {
  await check('unauthenticated access to a protected API is audited as auth.denied', async () => {
    const before = app.db.prepare("select count(*) c from audit_event where action = 'auth.denied'").get().c;
    const r = await fetch(base + '/api/patients');
    eq(r.status, 401, 'status');
    const after = rows("select * from audit_event where action = 'auth.denied' order by id desc limit 1");
    assert(after.length === 1 && app.db.prepare("select count(*) c from audit_event where action = 'auth.denied'").get().c === before + 1, 'no audit row written');
    const detail = JSON.parse(after[0].detail);
    eq(detail.code, 'unauthenticated', 'code');
    eq(detail.path, '/api/patients', 'path');
    eq(detail.authenticated, false, 'authenticated flag');
    return '401 unauthenticated audited';
  });

  await check('CSRF rejection is audited with the authenticated actor', async () => {
    const cred = app.credentials.find((c) => c.role === 'registrar');
    const client = makeClient(base);
    eq((await client.login(cred.username, cred.password)).status, 200, 'login');
    const cookie = [...client.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const r = await fetch(base + '/api/patients', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ givenName: 'X', familyName: 'Y', dateOfBirth: '1990-01-01', sex: 'male' }) });
    eq(r.status, 403, 'status');
    const body = await r.json();
    eq(body.error, 'csrf_missing', 'error code');
    const row = app.db.prepare("select actor_id, actor_label, detail from audit_event where action = 'auth.denied' order by id desc limit 1").get();
    const detail = JSON.parse(row.detail);
    eq(detail.code, 'csrf_missing', 'audit code');
    eq(detail.path, '/api/patients', 'audit path');
    eq(detail.authenticated, true, 'authenticated');
    assert(row.actor_id != null && row.actor_label, 'actor not recorded');
    return `csrf_missing audited for ${row.actor_label}`;
  });

  await check('permission denial is audited exactly once (no duplicate from the catch handler)', async () => {
    const cred = app.credentials.find((c) => c.role === 'nurse');
    const client = makeClient(base);
    eq((await client.login(cred.username, cred.password)).status, 200, 'login');
    const before = app.db.prepare("select count(*) c from audit_event where action = 'auth.denied'").get().c;
    const r = await client.get('/api/audit');
    eq(r.status, 403, 'status');
    eq(r.body.error, 'forbidden', 'error');
    const after = app.db.prepare("select count(*) c from audit_event where action = 'auth.denied'").get().c;
    eq(after, before + 1, 'denial must write exactly one audit row');
    const detail = JSON.parse(rows("select detail from audit_event where action = 'auth.denied' order by id desc limit 1")[0].detail);
    eq(detail.permission, 'audit.read', 'permission recorded');
    return 'one auth.denied row for forbidden';
  });
} finally {
  await app.close();
}

for (const r of results) console.log(`${r.ok ? 'ok' : 'FAIL'} ${r.name}${r.ok ? '' : ' — ' + r.detail}`);
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
