/** S1-02 (F-02) — explicit validated deployment mode; dev-account surfaces and seeds impossible in production modes. */

process.env.VH_KEY_PASSPHRASE = process.env.VH_KEY_PASSPHRASE || 's1-mode-test-passphrase-0001';

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../server/config.mjs';
import { createServer } from '../server/index.mjs';

const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

await check('production refuses to start without an explicit VH_MODE', async () => {
  const { problems } = loadConfig({ NODE_ENV: 'production', VH_KEY_PASSPHRASE: 'x'.repeat(16), VH_COOKIE_SECURE: '1' });
  assert(problems.some((p) => /VH_MODE/.test(p)), `expected a VH_MODE problem, got ${JSON.stringify(problems)}`);
  return problems.find((p) => /VH_MODE/.test(p));
});

await check('invalid mode is rejected', async () => {
  const { problems } = loadConfig({ VH_MODE: 'prod', VH_KEY_PASSPHRASE: 'x'.repeat(16), VH_COOKIE_SECURE: '1' });
  assert(problems.some((p) => /VH_MODE must be one of/.test(p)), JSON.stringify(problems));
  return 'invalid VH_MODE refused';
});

await check('server mode refuses any dev flag', async () => {
  const { problems } = loadConfig({ VH_MODE: 'server', NODE_ENV: 'production', VH_KEY_PASSPHRASE: 'x'.repeat(16), VH_COOKIE_SECURE: '1', VH_DEV: '1' });
  assert(problems.some((p) => /VH_DEV/.test(p)), JSON.stringify(problems));
  let threw = false;
  try { await createServer({ dbFile: path.join(os.tmpdir(), 'vh-mode-nope-' + Date.now() + '.db'), env: { VH_MODE: 'server', NODE_ENV: 'production', VH_KEY_PASSPHRASE: 'x'.repeat(16), VH_COOKIE_SECURE: '1', VH_DEV: '1' } }); }
  catch (err) { threw = /Refusing to start/.test(err.message); }
  assert(threw, 'createServer accepted server mode with VH_DEV set');
  return 'server + VH_DEV refused';
});

await check('desktop mode binds loopback only and defaults to non-Secure loopback cookies', async () => {
  const good = loadConfig({ VH_MODE: 'desktop', NODE_ENV: 'production', VH_KEY_PASSPHRASE: 'x'.repeat(16), VH_HOST: '127.0.0.1' });
  eq(good.problems.length, 0, 'desktop loopback problems');
  eq(good.config.cookieSecure, false, 'desktop default cookieSecure');
  const bad = loadConfig({ VH_MODE: 'desktop', NODE_ENV: 'production', VH_KEY_PASSPHRASE: 'x'.repeat(16), VH_HOST: '0.0.0.0' });
  assert(bad.problems.some((p) => /loopback only/.test(p)), JSON.stringify(bad.problems));
  return 'desktop loopback enforced';
});

await check('desktop mode runs without seed, credentials or dev-account routes', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-mode-desktop-'));
  const dbFile = path.join(tmp, 'vh.db');
  const app = await createServer({
    dbFile, allowInsecureConfig: true,
    env: { ...process.env, VH_MODE: 'desktop', NODE_ENV: 'production', VH_HOST: '127.0.0.1', VH_KEY_PASSPHRASE: 'x'.repeat(16), VH_LOG_LEVEL: 'error' },
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    eq(app.config.mode, 'desktop', 'config.mode');
    eq(app.credentials.length, 0, 'no seeded credentials');
    eq(app.db.prepare('select count(*) c from patient').get().c, 0, 'no seeded patients');
    const acc = await fetch(base + '/api/auth/dev-accounts');
    eq(acc.status, 404, 'dev-accounts status');
    const login = await fetch(base + '/api/auth/dev-login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'admin' }) });
    eq(login.status, 404, 'dev-login status');
  } finally { await app.close(); }
  return 'no seed, dev-accounts 404, dev-login 404';
});

await check('development mode still seeds and exposes dev-accounts for local tooling', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-mode-dev-'));
  const app = await createServer({
    dbFile: path.join(tmp, 'vh.db'), allowInsecureConfig: true,
    env: { ...process.env, VH_MODE: 'development', VH_KEY_PASSPHRASE: 'x'.repeat(16), VH_LOG_LEVEL: 'error' },
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    eq(app.config.mode, 'development', 'mode');
    assert(app.credentials.length > 0, 'dev mode should seed credentials');
    const acc = await fetch(base + '/api/auth/dev-accounts');
    eq(acc.status, 200, 'dev-accounts status in development');
  } finally { await app.close(); }
  return `development seeded ${app.credentials.length} accounts`;
});

for (const r of results) console.log(`${r.ok ? 'ok' : 'FAIL'} ${r.name}${r.ok ? '' : ' — ' + r.detail}`);
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
