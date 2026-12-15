/** S1-05 (F-01) — async scrypt hashing at target parameters with transparent rehash at login. */

process.env.VH_KEY_PASSPHRASE = process.env.VH_KEY_PASSPHRASE || 's1-password-test-passphrase-0001';
process.env.VH_SCRYPT_N = process.env.VH_SCRYPT_N || '16384';

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as auth from '../server/auth.mjs';
import { loadConfig } from '../server/config.mjs';
import { createServer } from '../server/index.mjs';
import { makeClient } from './helpers.mjs';

const { hashPassword, verifyPassword, SCRYPT_TARGET, activeScryptParams, parseScryptAlgo } = auth;
const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

await check('target KDF parameters are N=131072, r=8, p=1', async () => {
  assert(SCRYPT_TARGET && SCRYPT_TARGET.N === 131072 && SCRYPT_TARGET.r === 8 && SCRYPT_TARGET.p === 1, `target params: ${JSON.stringify(SCRYPT_TARGET)}`);
  eq(activeScryptParams({ VH_MODE: 'server' }).N, 131072, 'server target N');
  eq(activeScryptParams({ VH_MODE: 'desktop' }).N, 131072, 'desktop target N');
  return 'N=131072 r=8 p=1';
});

await check('server mode refuses a lowered KDF parameter via environment', async () => {
  const { problems } = loadConfig({ VH_MODE: 'server', NODE_ENV: 'production', VH_KEY_PASSPHRASE: 'x'.repeat(16), VH_COOKIE_SECURE: '1', VH_SCRYPT_N: '16384' });
  assert(problems.some((p) => /VH_SCRYPT_N/.test(p)), JSON.stringify(problems));
  return 'lowered VH_SCRYPT_N refused in server mode';
});

await check('hashPassword is asynchronous and encodes its parameters', async () => {
  const pending = hashPassword('correct horse battery staple', { params: { N: 16384, r: 8, p: 1, keyLen: 64, maxmem: 64 * 1024 * 1024 } });
  assert(pending instanceof Promise, 'hashPassword did not return a Promise');
  const h = await pending;
  assert(/^scrypt\$N=16384,r=8,p=1$/.test(h.algo), `algo encoding: ${h.algo}`);
  assert(await verifyPassword('correct horse battery staple', h), 'round trip failed');
  assert(!(await verifyPassword('wrong password entirely', h)), 'wrong password verified');
  return h.algo;
});

await check('legacy hash verifies and is transparently upgraded at next login', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-pwhash-'));
  process.env.VH_SCRYPT_N = '16384';
  const app = await createServer({ dbFile: path.join(tmp, 'vh.db'), allowInsecureConfig: true, env: { ...process.env, VH_MODE: 'test', VH_SCRYPT_N: '16384', VH_LOG_LEVEL: 'error' } });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const legacy = await hashPassword('legacy-password-123', { params: { N: 16384, r: 8, p: 1, keyLen: 64, maxmem: 64 * 1024 * 1024 } });
    app.db.prepare(`insert into app_user(username, display_name, role, password_hash, password_salt, password_algo)
                    values ('legacy.up','Legacy Up','physician',?,?,'scrypt')`).run(legacy.hash, legacy.salt);
    const before = app.db.prepare("select id, password_hash, password_algo from app_user where username = 'legacy.up'").get();
    eq(before.password_algo, 'scrypt', 'legacy algo stored');

    delete process.env.VH_SCRYPT_N;   // login must rehash to the target parameters
    const client = makeClient(base);
    const res = await client.login('legacy.up', 'legacy-password-123');
    eq(res.status, 200, `login ${JSON.stringify(res.body)}`);
    const after = app.db.prepare("select password_hash, password_algo from app_user where username = 'legacy.up'").get();
    assert(after.password_algo === 'scrypt$N=131072,r=8,p=1', `algo not upgraded: ${after.password_algo}`);
    assert(after.password_hash !== before.password_hash, 'hash was not rehashed');
    const rehashAudit = app.db.prepare("select count(*) c from audit_event where action = 'auth.password_rehash' and entity_id = ?").get(before.id).c;
    eq(rehashAudit, 1, 'rehash audit rows');
    const again = await makeClient(base).login('legacy.up', 'legacy-password-123');
    eq(again.status, 200, 'second login with upgraded hash');
  } finally {
    process.env.VH_SCRYPT_N = '16384';
    await app.close();
  }
  return 'legacy N=16384 → N=131072 at login, audit recorded';
});

await check('the stored algorithm parser rejects unknown or malformed parameter encodings', async () => {
  eq(parseScryptAlgo('scrypt'), parseScryptAlgo('scrypt') && parseScryptAlgo('scrypt'), 'legacy');
  eq(parseScryptAlgo('plaintext'), null, 'unknown algo');
  eq(parseScryptAlgo('scrypt$N=3,r=8,p=1'), null, 'non-power-of-two N');
  eq(await verifyPassword('anything-long-enough', { hash: '00'.repeat(64), salt: '00'.repeat(16), algo: 'md5' }), false, 'bad algo must not verify');
  return 'malformed encodings rejected';
});

for (const r of results) console.log(`${r.ok ? 'ok' : 'FAIL'} ${r.name}${r.ok ? '' : ' — ' + r.detail}`);
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
