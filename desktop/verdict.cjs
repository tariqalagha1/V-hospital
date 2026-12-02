// Verdict rules for the Electron verification harness.
//
// Kept in its own module so they can be exercised by a plain Node suite: a harness that cannot fail
// certifies nothing, and the only way to know it can fail is to feed it failures and watch it refuse.

const FAILURE_PREFIX = /^FAIL\b/;
const ABSENT = /^no[-_]/;

/** Judge one step's returned value. */
function check(step, value) {
  // a step that decides its own verdict wins: "FAIL expected a slot conflict, got …" must fail
  if (typeof value === 'string' && FAILURE_PREFIX.test(value)) return { ok: false, reason: value };
  if (!step.require) return { ok: true, reason: null };
  const bad = value === false || value == null || (typeof value === 'string' && ABSENT.test(value));
  return { ok: !bad, reason: bad ? `required step produced ${JSON.stringify(value)}` : null };
}

/**
 * Judge a whole scenario.
 * - any step whose value failed `check` fails the scenario
 * - a step that never ran (harness timed out, window closed, script threw) fails it too: silence is not success
 * - a step whose value is the literal 'timeout' fails it
 */
function summarise(steps, results) {
  const rows = [];
  for (const step of steps) {
    const hit = results.find((r) => r.step === step.name);
    if (!hit) {
      rows.push({ step: step.name, value: null, ok: false, reason: 'step did not run (harness interrupted or timed out)' });
      continue;
    }
    if (hit.value === 'timeout') { rows.push({ ...hit, ok: false, reason: 'step timed out' }); continue; }
    const verdict = check(step, hit.value);
    rows.push({ ...hit, ok: verdict.ok, reason: hit.reason ?? verdict.reason });
  }
  const failed = rows.filter((r) => r.ok === false);
  return { rows, failed, ok: failed.length === 0 };
}

module.exports = { check, summarise };
