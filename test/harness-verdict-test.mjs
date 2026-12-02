// Negative controls for the verification harness: prove it refuses every kind of failure.
// A harness that only ever prints descriptive strings cannot be trusted, so each rule below feeds it a
// failure and requires a refusal, plus the positive case it must still accept.
import { check, summarise } from '../desktop/verdict.cjs';

let pass = 0; let fail = 0;
const eq = (label, got, want) => {
  if (got === want) { console.log(`PASS  ${label}`); pass++; }
  else { console.log(`FAIL  ${label} — got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`); fail++; }
};

// --- single-step verdicts -------------------------------------------------------------------------
eq('a self-declared FAIL fails even when the step is not required',
  check({ name: 'x' }, 'FAIL expected a slot conflict, got: Could not book').ok, false);
eq('a non-required step returning a normal value passes', check({ name: 'x' }, 'PASS book=12').ok, true);
eq('a required step returning "no-button" fails', check({ name: 'x', require: true }, 'no-button').ok, false);
eq('a required step returning undefined fails', check({ name: 'x', require: true }, undefined).ok, false);
eq('a required step returning null fails', check({ name: 'x', require: true }, null).ok, false);
eq('a required step returning false fails', check({ name: 'x', require: true }, false).ok, false);
eq('a required step returning "PASS …" passes', check({ name: 'x', require: true }, 'PASS rows=3').ok, true);
eq('a lowercase "fail" is not mistaken for a verdict', check({ name: 'x' }, 'fail-safe installed').ok, true);

// --- whole-scenario verdicts ----------------------------------------------------------------------
const steps = [{ name: 'a', require: true }, { name: 'b' }, { name: 'c', require: true }];

const allRun = summarise(steps, [
  { step: 'a', value: 'PASS a' }, { step: 'b', value: 'FAIL b went wrong' }, { step: 'c', value: 'PASS c' }]);
eq('one failing step fails the scenario', allRun.ok, false);
eq('the failing step is named', allRun.failed.map((f) => f.step).join(','), 'b');

const missing = summarise(steps, [{ step: 'a', value: 'PASS a' }]);
eq('steps that never ran fail the scenario', missing.ok, false);
eq('the missing steps are named', missing.failed.map((f) => f.step).join(','), 'b,c');
eq('a missing step says it did not run', /did not run/.test(missing.failed[0].reason), true);

const timedOut = summarise(steps, [
  { step: 'a', value: 'PASS a' }, { step: 'b', value: 'timeout' }, { step: 'c', value: 'PASS c' }]);
eq('a timed-out step fails the scenario', timedOut.ok, false);
eq('a timed-out step is reported as a timeout', /timed out/.test(timedOut.failed[0].reason), true);

const clean = summarise(steps, [
  { step: 'a', value: 'PASS a' }, { step: 'b', value: 'ok' }, { step: 'c', value: 'PASS c' }]);
eq('an all-green scenario passes', clean.ok, true);

console.log(`\nHarness verdict suite: ${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
