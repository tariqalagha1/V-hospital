/**
 * The baseline guard — the rule that an unmeasured suite cannot look like a green one.
 *
 * This suite exists because the failure it prevents actually happened: a suite whose summary line lacked the
 * word "passed" was dropped from the totals, and the run printed "540/540 assertions" — a green-looking
 * number that was 10 assertions short. The runner now computes its totals from the registry and names what
 * is missing; the gate refuses a baseline that does not cover every registered suite.
 */

import { SUITES, summarise, baselineIntegrity } from '../scripts/suite-registry.mjs';

const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const registry = [['alpha', 'a'], ['beta', 'b'], ['gamma', 'c']];

await check('a suite that prints no summary fails the run and is named', async () => {
  const out = summarise([
    { suite: 'alpha', verdict: 'PASS', passed: 5, total: 5 },
    { suite: 'beta', verdict: 'UNPARSED', passed: null, total: null },
    { suite: 'gamma', verdict: 'PASS', passed: 3, total: 3 },
  ], registry);
  eq(out.ok, false, 'the run is not green');
  assert(out.line.includes('INCOMPLETE'), `the line says so (${out.line})`);
  assert(out.line.includes('no summary: beta'), 'the unparsed suite is named');
  eq(out.suites, 3, 'the denominator is the registered count, not the parsed count');
  eq(out.suitesPassed, 2, 'only two suites passed');
  assert(!/3\/3 suites/.test(out.line), 'nothing can read as 3/3');
  return out.line;
});

await check('the assertion count cannot hide the missing suite', async () => {
  const out = summarise([
    { suite: 'alpha', verdict: 'PASS', passed: 5, total: 5 },
    { suite: 'beta', verdict: 'UNPARSED', passed: null, total: null },
    { suite: 'gamma', verdict: 'PASS', passed: 3, total: 3 },
  ], registry);
  eq(out.assertions, 8, 'only the measured assertions are counted');
  assert(out.line.includes('covers 2 of 3 registered suites'),
    `and the line says the count is not the whole baseline (${out.line})`);
  return out.line;
});

await check('a registered suite that did not run fails the run', async () => {
  const out = summarise([
    { suite: 'alpha', verdict: 'PASS', passed: 5, total: 5 },
    { suite: 'gamma', verdict: 'PASS', passed: 3, total: 3 },
  ], registry);
  eq(out.ok, false, 'not green');
  assert(out.line.includes('not run: beta'), `named (${out.line})`);
  return out.line;
});

await check('a baseline that does not cover the registry is rejected', async () => {
  const verdict = baselineIntegrity({
    allGreen: true, suites: 2, assertions: 8, assertionsPassed: 8,
    results: [
      { suite: 'alpha', verdict: 'PASS' },
      { suite: 'gamma', verdict: 'PASS' },
    ],
  }, registry);
  eq(verdict.ok, false, 'rejected');
  assert(verdict.problems.some((p) => p.includes('not in the baseline: beta')), `names the gap (${verdict.problems})`);
  return verdict.problems.join('; ');
});

await check('a baseline containing an unparsed suite is rejected even if it claims allGreen', async () => {
  const verdict = baselineIntegrity({
    allGreen: true, suites: 3,
    results: [
      { suite: 'alpha', verdict: 'PASS' },
      { suite: 'beta', verdict: 'UNPARSED' },
      { suite: 'gamma', verdict: 'PASS' },
    ],
  }, registry);
  eq(verdict.ok, false, 'rejected');
  assert(verdict.problems.some((p) => p.includes('no summary recorded: beta')), `named (${verdict.problems})`);
  return verdict.problems.join('; ');
});

await check('a complete green baseline is accepted', async () => {
  const verdict = baselineIntegrity({
    allGreen: true, suites: 3, assertions: 8, assertionsPassed: 8,
    results: [
      { suite: 'alpha', verdict: 'PASS' },
      { suite: 'beta', verdict: 'PASS' },
      { suite: 'gamma', verdict: 'PASS' },
    ],
  }, registry);
  assert(verdict.ok, `accepted (${verdict.problems})`);
  return 'accepted';
});

await check('the registry itself lists every suite exactly once', async () => {
  const names = SUITES.map((s) => s[0]);
  eq(new Set(names).size, names.length, 'no duplicate names');
  for (const [name, file] of SUITES) {
    assert(name && file, 'each row names its file');
    assert(file.startsWith('test/') || file.startsWith('ai/'), `${name} points at a suite file`);
  }
  return `${SUITES.length} suites registered`;
});

const passed = results.length - failed;
console.log(`\nbaseline guard suite: ${passed}/${results.length} passed`);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? ` — ${r.detail}` : ` — ${r.detail}`}`);
if (failed) { console.log(`\n${failed} failing`); process.exitCode = 1; }
process.exit(failed ? 1 : 0);
