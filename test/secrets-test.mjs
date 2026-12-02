/**
 * Secrets at rest: TOTP secrets must be unreadable in the database file, and rotatable.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from '../server/index.mjs';
import { KeyVault, VHAgent } from '../ai/src/index.mjs';
import { startMock } from '../ai/test/mock-providers.mjs';
import { makeClient } from './helpers.mjs';
import { totp, base32Decode } from '../server/mfa.mjs';
import { decryptSecret } from '../server/secrets.mjs';

const run = promisify(execFile);
const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-secrets-'));
process.env.VH_DOCUMENTS_DIR = path.join(tmp, 'documents');
const dbFile = path.join(tmp, 'vh.db');
const PASSPHRASE = 'correct horse battery staple';
process.env.VH_KEY_PASSPHRASE = PASSPHRASE;

const mock = await startMock();
const vault = new KeyVault({ path: path.join(tmp, 'v.vault'), passphrase: PASSPHRASE });
await vault.init();
const app = await createServer({
  dbFile,
  ai: { agent: new VHAgent({ vault, defaultProvider: 'openai', baseUrls: { openai: `${mock.url}/openai` } }), vault,
    config: { provider: 'openai', model: null, baseUrls: { openai: `${mock.url}/openai` } }, model: null },
  allowInsecureConfig: true,
});
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}`;

const inspect = () => new DatabaseSync(dbFile, { readOnly: true });
const q = (sql, ...a) => { const d = inspect(); try { return d.prepare(sql).get(...a); } finally { d.close(); } };

const creds = app.credentials.find((c) => c.role === 'physician');
const client = makeClient(base);
assert((await client.login(creds.username, creds.password)).status === 200, 'login');

let enrolledSecret = null;
let userId = null;

await check('enrolment stores the secret encrypted, never in the clear', async () => {
  userId = q('select id from app_user where username = ?', creds.username).id;
  const r = await client.post('/api/auth/mfa/enroll', {});
  eq(r.status, 200, `enroll ${JSON.stringify(r.body).slice(0, 120)}`);
  enrolledSecret = r.body.secret;
  assert(/^[A-Z2-7]+$/.test(enrolledSecret), `secret looks odd: ${enrolledSecret}`);

  const row = q('select totp_secret from app_user where id = ?', userId);
  assert(row.totp_secret.startsWith('v1:'), `stored value is not an envelope: ${row.totp_secret?.slice(0, 20)}`);
  assert(!row.totp_secret.includes(enrolledSecret), 'stored value contains the raw secret');
  return `stored ${row.totp_secret.length} chars of ciphertext`;
});

await check('the encrypted secret still verifies a real code', async () => {
  const code = totp(enrolledSecret);
  const r = await client.post('/api/auth/mfa/confirm', { code });
  eq(r.status, 200, `confirm ${JSON.stringify(r.body).slice(0, 120)}`);
  const row = q('select totp_confirmed_at, totp_secret from app_user where id = ?', userId);
  assert(row.totp_confirmed_at, 'not confirmed');
  eq(decryptSecret(row.totp_secret), enrolledSecret, 'decrypts to the enrolled secret');
  return 'code accepted, secret round-trips';
});

await check('a wrong passphrase cannot decrypt the stored secret', async () => {
  const row = q('select totp_secret from app_user where id = ?', userId);
  let threw = null;
  try { decryptSecret(row.totp_secret, { passphrase: 'a different passphrase entirely' }); }
  catch (err) { threw = err; }
  assert(threw, 'decryption succeeded with the wrong passphrase');
  eq(threw.code, 'secret_unreadable', 'error code');
  return 'GCM tag rejects the wrong key';
});

await check('the raw database bytes do not contain the base32 secret', async () => {
  await new Promise((r) => setTimeout(r, 300));                  // let the WAL settle
  const bytes = Buffer.concat(await Promise.all(['', '-wal'].map((suf) => fs.readFile(dbFile + suf).catch(() => Buffer.alloc(0)))));
  const needle = Buffer.from(base32Decode(enrolledSecret).toString('latin1'), 'latin1');
  assert(!bytes.includes(Buffer.from(enrolledSecret)) && !bytes.includes(needle), 'the secret is visible in the file');
  return `${bytes.length} bytes scanned, no plaintext secret`;
});

await check('the migration script encrypts a legacy plaintext row', async () => {
  // write a legacy row directly, exactly like a pre-v12 database would hold
  const legacySecret = 'JBSWY3DPEHPK3PXP';
  const d = new DatabaseSync(dbFile);
  d.prepare("insert into app_user(username, display_name, role, password_hash, password_salt, password_algo, must_change_password) values (?,?,?,?,?,?,0)")
    .run('legacy.totp', 'Legacy TOTP', 'nurse', 'x', 'y', 'scrypt');
  const legacyId = d.prepare("select id from app_user where username = 'legacy.totp'").get().id;
  d.prepare('update app_user set totp_secret = ? where id = ?').run(legacySecret, legacyId);
  d.close();

  const { stdout } = await run(process.execPath, ['scripts/encrypt-secrets.mjs', '--db', dbFile], {
    cwd: process.cwd(), env: { ...process.env, VH_KEY_PASSPHRASE: PASSPHRASE },
  });
  assert(/encrypted legacy\.totp/.test(stdout), `script output: ${stdout}`);
  const row = q('select totp_secret from app_user where id = ?', legacyId);
  assert(row.totp_secret.startsWith('v1:'), 'still plaintext');
  eq(decryptSecret(row.totp_secret), legacySecret, 'round trip');
  return 'plaintext row sealed, value preserved';
});

await check('key rotation re-encrypts everything and the old key stops working', async () => {
  const NEW = 'a brand new passphrase for rotation';
  const { stdout } = await run(process.execPath, ['scripts/rotate-keys.mjs', '--db', dbFile], {
    cwd: process.cwd(), env: { ...process.env, VH_KEY_PASSPHRASE: PASSPHRASE, VH_KEY_PASSPHRASE_NEW: NEW },
  });
  assert(/rotated/.test(stdout), `script output: ${stdout}`);
  const rows = inspect();
  const all = rows.prepare('select username, totp_secret from app_user where totp_secret is not null').all();
  rows.close();
  for (const row of all) {
    eq(decryptSecret(row.totp_secret, { passphrase: NEW }).length > 0, true, `${row.username} under new key`);
    let oldFails = false;
    try { decryptSecret(row.totp_secret, { passphrase: PASSPHRASE }); } catch { oldFails = true; }
    eq(oldFails, true, `${row.username} still readable under the old key`);
  }
  return `${all.length} secrets only readable under the new passphrase`;
});

await check('rotation refuses when the new passphrase is missing or too short', async () => {
  for (const env of [
    { VH_KEY_PASSPHRASE: PASSPHRASE },
    { VH_KEY_PASSPHRASE: PASSPHRASE, VH_KEY_PASSPHRASE_NEW: 'short' },
    { VH_KEY_PASSPHRASE: PASSPHRASE, VH_KEY_PASSPHRASE_NEW: PASSPHRASE },
  ]) {
    let code = 0;
    try { await run(process.execPath, ['scripts/rotate-keys.mjs', '--db', dbFile], { cwd: process.cwd(), env: { ...process.env, ...env } }); }
    catch (err) { code = err.code; }
    eq(code, 78, `refused with ${JSON.stringify(Object.keys(env))}`);
  }
  return 'exit 78 in all three cases';
});

await new Promise((resolve) => app.server.close(resolve));
await mock.close?.();
await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
const passed = results.length - failed;
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? '' : `  <-- ${r.detail}`}`);
console.log(`\n${passed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
