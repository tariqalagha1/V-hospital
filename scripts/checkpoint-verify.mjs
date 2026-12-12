/**
 * Checkpoint recovery completeness.
 *
 * A backup nobody has opened is a guess. This extracts a checkpoint into a scratch directory, checks that every path
 * the product needs to start is present, compares the extracted bytes against the working tree for those paths, and
 * confirms the archive's recorded digest. Run: node scripts/checkpoint-verify.mjs <archive.tar.gz> [expected.sha256]
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const archive = process.argv[2];
if (!archive) {
  console.error('usage: node scripts/checkpoint-verify.mjs <archive.tar.gz> [expected.sha256]');
  process.exit(2);
}

const REQUIRED = [
  'package.json',
  'server/index.mjs',
  'db/lib.mjs',
  'web/app.js',
  'desktop/main.cjs',
  'desktop/verify.cjs',
  'scripts/run-tests.mjs',
  'scripts/acceptance-gate.mjs',
  'scripts/reverify-all.mjs',
  'test/helpers.mjs',
  'docs/parity.json',
  'docs/original-requirements.json',
];

const problems = [];

// 1. the archive's own digest
const actual = createHash('sha256').update(readFileSync(archive)).digest('hex');
const expected = process.argv[3] ? readFileSync(process.argv[3], 'utf8').trim().split(/\s+/)[0] : null;
if (expected && expected !== actual) problems.push(`archive digest ${actual.slice(0, 16)} ≠ recorded ${expected.slice(0, 16)}`);

// 2. extract somewhere disposable and look inside
const dir = mkdtempSync(path.join(os.tmpdir(), 'vh-checkpoint-'));
try {
  execFileSync('tar', ['--force-local', '-xzf', path.resolve(archive)], { cwd: dir, stdio: 'pipe' });
  const base = readdirSync(dir).find((n) => statSync(path.join(dir, n)).isDirectory());
  if (!base) throw new Error('the archive contains no top-level directory');
  const tree = path.join(dir, base);

  for (const rel of REQUIRED) {
    try { statSync(path.join(tree, rel)); }
    catch { problems.push(`missing ${rel}`); }
  }

  // 3. the latest schema version must be in the checkpoint: a backup that predates the schema cannot restore it
  let newest = 0;
  try {
    for (const f of readdirSync(path.join(tree, 'db/schema'))) {
      const m = f.match(/^v(\d+)\.sql$/);
      if (m) newest = Math.max(newest, Number(m[1]));
    }
  } catch { problems.push('no db/schema directory'); }
  let liveNewest = 0;
  try {
    for (const f of readdirSync(path.join(root, 'db/schema'))) {
      const m = f.match(/^v(\d+)\.sql$/);
      if (m) liveNewest = Math.max(liveNewest, Number(m[1]));
    }
  } catch { /* the working tree is the reference; if it is broken that is a different failure */ }
  if (newest < liveNewest) problems.push(`checkpoint schema v${newest} is behind the working tree v${liveNewest}`);

  // 4. same bytes for the files that matter, not merely present ones
  let compared = 0;
  for (const rel of REQUIRED) {
    try {
      const a = readFileSync(path.join(tree, rel));
      const b = readFileSync(path.join(root, rel));
      compared++;
      if (!a.equals(b)) problems.push(`${rel} differs from the working tree`);
    } catch { /* already reported as missing, or the live file is absent */ }
  }

  const files = Number(execFileSync('tar', ['--force-local', '-tzf', archive], { encoding: 'utf8' }).trim().split('\n').length);
  console.log(`checkpoint ${path.basename(archive)} · ${files} entries · schema v${newest} · ${compared} key files compared · digest ${actual.slice(0, 16)}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (problems.length) {
  for (const p of problems) console.log(`  FAIL ${p}`);
  process.exit(1);
}
console.log('  PASS every required path present, schema current, bytes match the working tree');
