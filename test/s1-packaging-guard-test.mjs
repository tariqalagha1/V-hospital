/** S1-01 (F-03 / DH-01) — packaging guard: packaged builds must never ship dev entry, dev credentials or mock data. */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = process.cwd();
const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const guard = path.join(root, 'scripts', 'check-package-integrity.mjs');

await check('packaging guard script exists', async () => {
  await fs.access(guard);
  return 'scripts/check-package-integrity.mjs';
});

await check('repository packaging configuration passes the guard', async () => {
  const { stdout } = await run(process.execPath, [guard], { cwd: root });
  assert(/PASS/.test(stdout), `unexpected output: ${stdout}`);
  return stdout.trim().split(/\r?\n/)[0];
});

await check('build files exclude dev.mjs, dev credentials and mock providers', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const files = pkg.build?.files ?? [];
  assert(!files.includes('dev.mjs'), 'dev.mjs is listed in build.files');
  assert(!files.some((f) => /dev-credentials|dev\.vault|mock-providers|ai\/\*\*/.test(f)), `forbidden build.files entry: ${files.filter((f) => /dev-credentials|dev\.vault|mock-providers|ai\/\*\*/.test(f)).join(', ')}`);
  assert(files.includes('start.mjs'), 'start.mjs missing from build.files');
  return `${files.length} build file patterns checked`;
});

await check('desktop shell spawns the production entry with no insecure cookie override', async () => {
  const main = await fs.readFile(path.join(root, 'desktop', 'main.cjs'), 'utf8');
  assert(!/['"]dev\.mjs['"]/.test(main), 'desktop/main.cjs still references dev.mjs');
  assert(/['"]start\.mjs['"]/.test(main), 'desktop/main.cjs does not reference start.mjs');
  assert(!/VH_COOKIE_SECURE\s*:\s*['"]0['"]/.test(main), 'desktop/main.cjs forces VH_COOKIE_SECURE=0');
  assert(/VH_MODE\s*:\s*['"]desktop['"]/.test(main), 'desktop/main.cjs does not select desktop mode');
  return 'entry=start.mjs mode=desktop';
});

await check('guard rejects a package directory carrying dev artefacts', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-pkgbad-'));
  await fs.mkdir(path.join(tmp, 'data'), { recursive: true });
  await fs.writeFile(path.join(tmp, 'dev.mjs'), '// dev launcher\n');
  await fs.writeFile(path.join(tmp, 'data', 'dev-credentials.txt'), 'x\ty\tz\n');
  await fs.writeFile(path.join(tmp, 'data', 'dev.vault'), 'vault');
  let code = 0; let stderr = '';
  try { await run(process.execPath, [guard, '--dir', tmp], { cwd: root }); }
  catch (err) { code = err.code; stderr = String(err.stdout || '') + String(err.stderr || ''); }
  assert(code !== 0, 'guard accepted a directory containing dev artefacts');
  assert(/dev\.mjs/.test(stderr) && /dev-credentials\.txt/.test(stderr) && /dev\.vault/.test(stderr), `missing violation names: ${stderr.slice(0, 400)}`);
  return 'dev.mjs, dev-credentials.txt, dev.vault rejected';
});

await check('guard accepts a clean package directory', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-pkggood-'));
  await fs.writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'vh', main: 'desktop/main.cjs' }));
  await fs.mkdir(path.join(tmp, 'desktop'), { recursive: true });
  await fs.writeFile(path.join(tmp, 'desktop', 'main.cjs'), "const entry = path.join(ROOT, 'start.mjs');\n");
  const { stdout } = await run(process.execPath, [guard, '--dir', tmp], { cwd: root });
  assert(/PASS/.test(stdout), stdout);
  return stdout.trim().split(/\r?\n/)[0];
});

for (const r of results) console.log(`${r.ok ? 'ok' : 'FAIL'} ${r.name}${r.ok ? '' : ' — ' + r.detail}`);
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
