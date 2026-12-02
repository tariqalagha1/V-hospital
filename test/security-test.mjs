/**
 * Security controls suite: encryption-at-rest policy, data-directory permissions, and a
 * repository secret scan that fails on anything that looks like a live credential.
 *
 *   node test/security-test.mjs
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { evaluateDiskPolicy, diskEncryptionStatus, dataDirPermissions } from '../server/diskcheck.mjs';
import { loadConfig } from '../server/config.mjs';

const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

/* ---------------------------------------------------------------- policy matrix */

await check('development never requires disk encryption', async () => {
  for (const status of [{ encrypted: true }, { encrypted: false }, { encrypted: null }]) {
    const p = evaluateDiskPolicy({ status, production: false });
    eq(p.ok, true, `dev with ${JSON.stringify(status)}`);
  }
  return 'dev always allowed';
});

await check('production requires proven encryption', async () => {
  const on = evaluateDiskPolicy({ status: { encrypted: true, method: 'BitLocker', detail: 'C: on' }, production: true });
  const off = evaluateDiskPolicy({ status: { encrypted: false, method: 'BitLocker', detail: 'C: off' }, production: true });
  const unknown = evaluateDiskPolicy({ status: { encrypted: null, method: 'BitLocker', detail: 'access denied' }, production: true });
  eq(on.ok, true, 'encrypted volume allowed');
  eq(off.ok, false, 'unencrypted volume refused');
  eq(unknown.ok, false, 'unknown state must be treated as unsafe');
  assert(/not encrypted/.test(off.reason), 'reason should explain the volume');
  assert(/could not prove/.test(unknown.reason), 'unknown reason should say so');
  return 'on → ok, off → refuse, unknown → refuse';
});

await check('an explicit override is possible and is labelled', async () => {
  const p = evaluateDiskPolicy({ status: { encrypted: false }, production: true, allowUnencrypted: true });
  eq(p.ok, true, 'override');
  eq(p.level, 'override', 'level must be visible in logs');
  return 'override logged as level=override';
});

await check('the hosted volume is reported with a defensible state', async () => {
  const status = await diskEncryptionStatus(path.resolve('data/vh.db'));
  assert(['BitLocker', 'EFS', 'LUKS', 'unknown'].includes(status.method), `unexpected method ${status.method}`);
  assert([true, false, null].includes(status.encrypted), 'encrypted must be true/false/null');
  assert(typeof status.detail === 'string' && status.detail.length > 0, 'no detail');
  return `${status.method}: encrypted=${status.encrypted} (${status.detail.slice(0, 60)})`;
});

/* ---------------------------------------------------------------- production config gate */

await check('production config refuses when the vault passphrase is absent', async () => {
  const { problems } = loadConfig({ NODE_ENV: 'production', VH_COOKIE_SECURE: '1' });
  assert(problems.some((p) => /VH_KEY_PASSPHRASE/.test(p)), `expected a passphrase problem, got ${JSON.stringify(problems)}`);
  return problems.join('; ');
});

await check('production config refuses insecure cookies', async () => {
  const { problems } = loadConfig({ NODE_ENV: 'production', VH_COOKIE_SECURE: '0', VH_KEY_PASSPHRASE: 'x' });
  assert(problems.some((p) => /COOKIE_SECURE/.test(p)), 'expected a cookie problem');
  return problems.join('; ');
});

/* ---------------------------------------------------------------- data directory */

await check('data directory holds no broadly-readable secret file', async () => {
  const dir = await dataDirPermissions(path.resolve('data'));
  assert(dir.exists, 'data directory missing');
  const names = dir.files.map((f) => f.name);
  assert(names.includes('vh.db'), 'database not in data/');
  if (process.platform === 'win32') {
    // NTFS: judge the ACL, not a POSIX mode that does not exist here
    assert(Array.isArray(dir.broadAclGrant), 'no ACL assessment performed');
    assert(dir.broadAclGrant.length === 0,
      `files readable by Everyone/BUILTIN\\Users: ${dir.broadAclGrant.join(', ')}`);
    return `${dir.files.length} files, ACLs checked, no broad grant`;
  }
  const credentials = dir.files.find((f) => f.name === 'dev-credentials.txt');
  if (credentials) eq(credentials.mode, '600', 'dev credentials must be mode 600');
  eq(dir.worldReadable, false, 'data directory must not be world-readable');
  return `${dir.files.length} files, mode 600, not world-readable`;
});

/* ---------------------------------------------------------------- repo secret scan */

const SECRET_PATTERNS = [
  { name: 'openai-style key', re: /\bsk-[A-Za-z0-9]{20,}/ },
  { name: 'google key', re: /\bAIza[0-9A-Za-z_\-]{30,}/ },
  { name: 'anthropic key', re: /\bsk-ant-[A-Za-z0-9\-_]{20,}/ },
  { name: 'private key block', re: /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: 'aws access key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'hardcoded password', re: /(password|passwd|secret)\s*[:=]\s*['"][^'"\n]{12,}['"]/i },
];
// fixtures that exist only to prove detection works, or placeholders in docs
const ALLOW = [
  /^data\//,
  /^ai\/test\//,
  /^test\//,
  /^docs\//,
  /^node_modules\//,
];

async function walk(dir, out = []) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(p, out);
    else if (/\.(mjs|js|sql|json|md|html|css|txt|ps1)$/.test(entry.name)) out.push(p);
  }
  return out;
}

await check('no live-looking credential is committed outside fixtures', async () => {
  const files = await walk('.');
  const hits = [];
  for (const file of files) {
    const rel = file.replace(/\\/g, '/').replace(/^\.\//, '');
    if (ALLOW.some((r) => r.test(rel))) continue;
    const text = await fs.readFile(file, 'utf8').catch(() => '');
    for (const { name, re } of SECRET_PATTERNS) {
      const m = text.match(re);
      if (m) hits.push(`${rel}: ${name} → ${m[0].slice(0, 12)}…`);
    }
  }
  assert(hits.length === 0, `possible secrets:\n  ${hits.join('\n  ')}`);
  return `${files.length} files scanned, 0 hits outside fixtures`;
});

await check('the detector would catch a key if one were pasted in', async () => {
  const samples = [
    'const k = "sk-abcdefghijklmnopqrstuvwxyz123456";',
    'key: AIza' + 'A'.repeat(35),
    '-----BEGIN RSA PRIVATE KEY-----',
    'password = "hunter2hunter2"',
  ];
  const caught = samples.map((s) => SECRET_PATTERNS.some(({ re }) => re.test(s)));
  assert(caught.every(Boolean), `detector missed: ${samples.filter((_, i) => !caught[i]).join(' | ')}`);
  return `${samples.length}/${samples.length} sample secrets detected`;
});

const width = Math.max(...results.map((r) => r.name.length));
console.log('\nVH security controls suite\n' + '─'.repeat(width + 14));
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(width)}  ${r.ok ? r.detail : '← ' + r.detail}`);
console.log('─'.repeat(width + 14));
console.log(`${results.length - failed}/${results.length} passed${failed ? `, ${failed} FAILED` : ''}\n`);
process.exit(failed ? 1 : 0);
