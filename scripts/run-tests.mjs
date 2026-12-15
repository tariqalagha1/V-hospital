#!/usr/bin/env node
/**
 * Structured test aggregation.
 *
 * The previous baseline was produced by grepping suite output with `^[0-9]+/[0-9]+ passed`, which
 * silently dropped any suite that words its summary differently (the scheduling suite prints
 * "Scheduling suite: 12/12 passed") and produced an undercount of 217 instead of 229. This runner
 * executes every suite, parses a per-suite result with an explicit pattern list, and writes machine
 * readable results. A suite that produces no parseable summary is recorded as UNPARSED and fails the
 * run — an unmeasured suite is not a passing suite.
 */

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'docs', 'baseline', 'test-results.json');

import { SUITES, summarise } from './suite-registry.mjs';


// every wording the suites actually use, most specific first
const PATTERNS = [
  /(\d+)\/(\d+)\s+passed/g,                 // "19/19 passed"
  /suite:\s*(\d+)\/(\d+)\s+passed/gi,       // "Scheduling suite: 12/12 passed"
  /(\d+)\s+of\s+(\d+)\s+passed/gi,          // "11 of 11 passed"
];

function parse(output) {
  for (const re of PATTERNS) {
    const hits = [...output.matchAll(re)];
    if (hits.length) {
      const last = hits[hits.length - 1];
      return { passed: Number(last[1]), total: Number(last[2]), raw: last[0] };
    }
  }
  return null;
}

const run = (file) => new Promise((resolve) => {
  execFile(process.execPath, [file], { cwd: ROOT, maxBuffer: 32 * 1024 * 1024, timeout: 600_000,
    env: { ...process.env, VH_SCRYPT_N: process.env.VH_SCRYPT_N || '16384' } },
    (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout: stdout ?? '', stderr: stderr ?? '' }));
});

const started = new Date().toISOString();
const results = [];
for (const [name, file] of SUITES) {
  process.stdout.write(`${name.padEnd(12)} `);
  const { code, stdout, stderr } = await run(file);
  const parsed = parse(stdout) ?? parse(stderr);
  const failures = [...(stdout + stderr).matchAll(/^FAIL\s+(.+)$/gm)].map((m) => m[1].trim());
  // cleanup problems are warnings, not verdicts — but they are never swallowed
  const warnings = [...(stdout + stderr).matchAll(/^WARN\s+(.+)$/gm)].map((m) => m[1].trim());
  const verdict = parsed === null ? 'UNPARSED'
    : (parsed.passed === parsed.total && code === 0 && failures.length === 0) ? 'PASS' : 'FAIL';
  results.push({ suite: name, file, exitCode: code, ...(parsed ?? { passed: null, total: null }),
    failures, warnings, verdict });
  console.log(`${verdict}  ${parsed ? `${parsed.passed}/${parsed.total}` : 'no summary'}${failures.length ? `  ${failures.length} FAIL line(s)` : ''}${warnings.length ? `  ${warnings.length} warning(s): ${warnings[0]}` : ''}`);
}

const summary = summarise(results);
const report = {
  startedAt: started,
  finishedAt: new Date().toISOString(),
  suites: summary.suites,
  suitesPassed: summary.suitesPassed,
  suitesUnparsed: summary.suitesUnparsed,
  suitesMissing: summary.suitesMissing,
  assertions: summary.assertions,
  assertionsPassed: summary.assertionsPassed,
  allGreen: summary.ok,
  results,
};
await fs.mkdir(path.dirname(OUT), { recursive: true });
await fs.writeFile(OUT, JSON.stringify(report, null, 2) + '\n', 'utf-8');

console.log('\n' + summary.line);
if (!summary.ok) {
  for (const r of results.filter((x) => x.verdict !== 'PASS')) {
    console.log(`  ${r.suite}: ${r.verdict} (exit ${r.exitCode})${r.failures.length ? ' :: ' + r.failures.join(' | ') : ''}`);
  }
}
console.log('written', path.relative(ROOT, OUT));
process.exit(summary.ok ? 0 : 1);
