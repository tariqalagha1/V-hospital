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

const SUITES = [
  ['ai', 'ai/test/self-test.mjs'],
  ['auth', 'test/auth-test.mjs'],
  ['mfa', 'test/mfa-test.mjs'],
  ['security', 'test/security-test.mjs'],
  ['orders', 'test/orders-test.mjs'],
  ['hl7', 'test/hl7-test.mjs'],
  ['parity-c4', 'test/parity-c4.mjs'],
  ['pharmacy', 'test/pharmacy-test.mjs'],
  ['billing', 'test/billing-test.mjs'],
  ['finance', 'test/finance-test.mjs'],
  ['stock', 'test/stock-test.mjs'],
  ['scheduling', 'test/scheduling-test.mjs'],
  ['harness-verdict', 'test/harness-verdict-test.mjs'],
  ['scheduling-zone', 'test/scheduling-zone-test.mjs'],
  ['insurance', 'test/insurance-test.mjs'],
  ['wards', 'test/wards-test.mjs'],
  ['nursing', 'test/nursing-test.mjs'],
  ['lab', 'test/lab-test.mjs'],
  ['forms', 'test/forms-test.mjs'],
  ['registration', 'test/registration-test.mjs'],
  ['tasks', 'test/tasks-test.mjs'],
  ['comms', 'test/comms-test.mjs'],
  ['reports', 'test/reports-test.mjs'],
  ['stocktake', 'test/stocktake-test.mjs'],
  ['returns', 'test/returns-test.mjs'],
  ['credits', 'test/credits-test.mjs'],
  ['general ledger', 'test/gl-test.mjs'],
  ['company', 'test/company-test.mjs'],
  ['medical A', 'test/medical-a-test.mjs'],
  ['optical', 'test/optical-test.mjs'],
  ['dispensing', 'test/dispensing-test.mjs'],
  ['banking', 'test/banking-test.mjs'],
  ['payables', 'test/payables-test.mjs'],
  ['revenue', 'test/revenue-integrity-test.mjs'],
  ['medunits', 'test/medunits-test.mjs'],
  ['deposits', 'test/deposits-test.mjs'],
  ['procurement', 'test/procurement-test.mjs'],
  ['exports', 'test/exports-test.mjs'],
  ['secrets', 'test/secrets-test.mjs'],
  ['atomicity', 'test/atomicity-test.mjs'],
  ['api', 'test/api-test.mjs'],
];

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
  execFile(process.execPath, [file], { cwd: ROOT, maxBuffer: 32 * 1024 * 1024, timeout: 600_000 },
    (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout: stdout ?? '', stderr: stderr ?? '' }));
});

const started = new Date().toISOString();
const results = [];
for (const [name, file] of SUITES) {
  process.stdout.write(`${name.padEnd(12)} `);
  const { code, stdout, stderr } = await run(file);
  const parsed = parse(stdout) ?? parse(stderr);
  const failures = [...(stdout + stderr).matchAll(/^FAIL\s+(.+)$/gm)].map((m) => m[1].trim());
  const verdict = parsed === null ? 'UNPARSED'
    : (parsed.passed === parsed.total && code === 0 && failures.length === 0) ? 'PASS' : 'FAIL';
  results.push({ suite: name, file, exitCode: code, ...(parsed ?? { passed: null, total: null }),
    failures, verdict });
  console.log(`${verdict}  ${parsed ? `${parsed.passed}/${parsed.total}` : 'no summary'}${failures.length ? `  ${failures.length} FAIL line(s)` : ''}`);
}

const counted = results.filter((r) => r.verdict !== 'UNPARSED');
const totalPassed = counted.reduce((s, r) => s + (r.passed ?? 0), 0);
const totalAssertions = counted.reduce((s, r) => s + (r.total ?? 0), 0);
const ok = results.every((r) => r.verdict === 'PASS');

const report = {
  startedAt: started,
  finishedAt: new Date().toISOString(),
  suites: results.length,
  suitesPassed: results.filter((r) => r.verdict === 'PASS').length,
  suitesUnparsed: results.filter((r) => r.verdict === 'UNPARSED').map((r) => r.suite),
  assertions: totalAssertions,
  assertionsPassed: totalPassed,
  allGreen: ok,
  results,
};
await fs.mkdir(path.dirname(OUT), { recursive: true });
await fs.writeFile(OUT, JSON.stringify(report, null, 2) + '\n', 'utf-8');

console.log(`\n${report.suitesPassed}/${report.suites} suites passing · ${totalPassed}/${totalAssertions} assertions`);
if (!ok) {
  for (const r of results.filter((x) => x.verdict !== 'PASS')) {
    console.log(`  ${r.suite}: ${r.verdict} (exit ${r.exitCode})${r.failures.length ? ' :: ' + r.failures.join(' | ') : ''}`);
  }
}
console.log('written', path.relative(ROOT, OUT));
process.exit(ok ? 0 : 1);
