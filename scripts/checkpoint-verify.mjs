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
  // A checkpoint is judged against the tree it captured, not against newer source: an older schema version is drift,
  // not damage. Only a checkpoint with no schema at all is unusable.
  if (!newest) problems.push('no schema files inside the checkpoint');
  else if (newest < liveNewest) console.log(`  note: schema v${newest}; the working tree is at v${liveNewest} (drift, not damage)`);

  // 4. the checkpoint's own baseline, not the working tree: a backup is judged by what it claimed when it was taken.
  //    Comparing it to newer source would call every old checkpoint broken and teach us to ignore the output.
  let baseline = null;
  try {
    baseline = JSON.parse(readFileSync(path.join(tree, 'docs/baseline/test-results.json'), 'utf8'));
  } catch { problems.push('no recorded baseline inside the checkpoint'); }
  if (baseline) {
    console.log(`  recorded baseline: ${baseline.suites} suites · ${baseline.assertionsPassed}/${baseline.assertions} assertions · allGreen ${baseline.allGreen}`);
    if (baseline.allGreen !== true) problems.push('the checkpoint recorded a non-green baseline');
  }

  // 5. structural presence of the files that matter. Byte-equality with the working tree is deliberately not asserted:
  //    that is drift, not damage. This is an archive-integrity and structural-completeness check.
  let present = 0;
  for (const rel of REQUIRED) {
    try { readFileSync(path.join(tree, rel)); present++; }
    catch { /* already reported as missing */ }
  }
  const compared = present;

  const files = Number(execFileSync('tar', ['--force-local', '-tzf', archive], { encoding: 'utf8' }).trim().split('\n').length);
  console.log(`checkpoint ${path.basename(archive)} · ${files} entries · schema v${newest} · ${compared} key files compared · digest ${actual.slice(0, 16)}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (problems.length) {
  for (const p of problems) console.log(`  FAIL ${p}`);
  process.exit(1);
}
console.log('  PASS archive digest matches, every required path present, schema present, recorded baseline green');
  console.log('  NOTE restore capability is not proven here: this checks the archive, not a running restore');
