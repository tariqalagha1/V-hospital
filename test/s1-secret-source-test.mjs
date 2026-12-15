/** S1-03 (F-14) — no hardcoded vault passphrase in shared code; secret supplied at runtime (env or protected file). */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/index.mjs';
import { encryptSecret, decryptSecret } from '../server/secrets.mjs';

const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

await check('shared source contains no hardcoded vault passphrase constant', async () => {
  const files = ['server/index.mjs', 'server/config.mjs', 'server/auth.mjs', 'server/mfa.mjs', 'server/secrets.mjs', 'server/biometrics.mjs'];
  for (const f of files) {
    const text = await fs.readFile(path.join(process.cwd(), f), 'utf8');
    assert(!/vh-insecure-test-passphrase/.test(text), `${f} still contains the hardcoded passphrase`);
  }
  return `${files.length} shared modules clean`;
});

await check('allowInsecureConfig fallback is an ephemeral random passphrase, not a public constant', async () => {
  const saved = process.env.VH_KEY_PASSPHRASE;
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-secret-ephemeral-'));
  delete process.env.VH_KEY_PASSPHRASE;
  let first = null;
  try {
    const app = await createServer({ dbFile: path.join(tmp, 'a.db'), allowInsecureConfig: true, env: { ...process.env, VH_MODE: 'test', VH_LOG_LEVEL: 'error' } });
    first = process.env.VH_KEY_PASSPHRASE;
    await app.close();
    assert(first && first !== 'vh-insecure-test-passphrase', 'fallback still uses the public constant');
    assert(first.length >= 32, `fallback too short: ${first.length}`);
    delete process.env.VH_KEY_PASSPHRASE;
    const app2 = await createServer({ dbFile: path.join(tmp, 'b.db'), allowInsecureConfig: true, env: { ...process.env, VH_MODE: 'test', VH_LOG_LEVEL: 'error' } });
    const second = process.env.VH_KEY_PASSPHRASE;
    await app2.close();
    assert(second !== first, 'ephemeral passphrase repeated across runs');
  } finally {
    if (saved == null) delete process.env.VH_KEY_PASSPHRASE; else process.env.VH_KEY_PASSPHRASE = saved;
  }
  return `ephemeral ${first.slice(0, 4)}… (${first.length} chars), distinct per run`;
});

await check('protected passphrase file is accepted at runtime and encrypts/decrypts secrets', async () => {
  const saved = process.env.VH_KEY_PASSPHRASE;
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-secret-file-'));
  const keyFile = path.join(tmp, 'vh.key');
  await fs.writeFile(keyFile, 'file-supplied-passphrase-0123456789\n', { mode: 0o600 });
  delete process.env.VH_KEY_PASSPHRASE;
  try {
    const app = await createServer({
      dbFile: path.join(tmp, 'vh.db'), allowInsecureConfig: false,
      env: { ...process.env, VH_MODE: 'server', NODE_ENV: 'production', VH_COOKIE_SECURE: '1', VH_HOST: '127.0.0.1', VH_SCRYPT_N: '131072', VH_KEY_PASSPHRASE_FILE: keyFile, VH_LOG_LEVEL: 'error' },
    });
    await app.close();
    eq(process.env.VH_KEY_PASSPHRASE.trim(), 'file-supplied-passphrase-0123456789', 'loaded passphrase');
    const sealed = encryptSecret('JBSWY3DPEHPK3PXP');
    assert(sealed.startsWith('v1:'), 'not sealed');
    eq(decryptSecret(sealed), 'JBSWY3DPEHPK3PXP', 'round trip');
  } finally {
    if (saved == null) delete process.env.VH_KEY_PASSPHRASE; else process.env.VH_KEY_PASSPHRASE = saved;
  }
  return 'VH_KEY_PASSPHRASE_FILE loaded';
});

await check('server mode refuses without a passphrase or file', async () => {
  const saved = process.env.VH_KEY_PASSPHRASE;
  delete process.env.VH_KEY_PASSPHRASE;
  let threw = null;
  try {
    await createServer({
      dbFile: path.join(os.tmpdir(), 'vh-secret-none-' + Date.now() + '.db'),
      env: { ...process.env, VH_MODE: 'server', NODE_ENV: 'production', VH_COOKIE_SECURE: '1', VH_HOST: '127.0.0.1', VH_LOG_LEVEL: 'error' },
    });
  } catch (err) { threw = err; } finally {
    if (saved == null) delete process.env.VH_KEY_PASSPHRASE; else process.env.VH_KEY_PASSPHRASE = saved;
  }
  assert(threw && /Refusing to start/.test(threw.message), 'server started without a passphrase');
  return 'refused without secret source';
});

await check('a short passphrase file is refused', async () => {
  const saved = process.env.VH_KEY_PASSPHRASE;
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-secret-short-'));
  const keyFile = path.join(tmp, 'vh.key');
  await fs.writeFile(keyFile, 'short\n', { mode: 0o600 });
  delete process.env.VH_KEY_PASSPHRASE;
  let threw = null;
  try {
    await createServer({
      dbFile: path.join(tmp, 'vh.db'),
      env: { ...process.env, VH_MODE: 'server', NODE_ENV: 'production', VH_COOKIE_SECURE: '1', VH_HOST: '127.0.0.1', VH_SCRYPT_N: '131072', VH_KEY_PASSPHRASE_FILE: keyFile, VH_LOG_LEVEL: 'error' },
    });
  } catch (err) { threw = err; } finally {
    if (saved == null) delete process.env.VH_KEY_PASSPHRASE; else process.env.VH_KEY_PASSPHRASE = saved;
  }
  assert(threw, 'accepted a too-short passphrase file');
  return 'short passphrase refused';
});

for (const r of results) console.log(`${r.ok ? 'ok' : 'FAIL'} ${r.name}${r.ok ? '' : ' — ' + r.detail}`);
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
