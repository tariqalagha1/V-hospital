/**
 * The suite registry, and the two rules that keep the baseline honest.
 *
 * A regression baseline is only worth something if it cannot shrink quietly. Two ways it could:
 *
 *  1. a suite stops printing a summary we can parse — the runner used to keep the totals to the suites it
 *     understood, so "540/540" read as fully green while 10 assertions had been dropped;
 *  2. a suite disappears from the registry (or its file is deleted) — the baseline stayed green with fewer
 *     suites, and neither the runner nor the gate noticed.
 *
 * Both are refused here: `summarise` never presents an unparsed suite as green, and `baselineIntegrity`
 * checks the recorded baseline against *this* registry, so removing a suite fails the gate instead of
 * lowering the bar.
 */

export const SUITES = [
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
  ['gl sync', 'test/gl-sync-test.mjs'],
  ['company', 'test/company-test.mjs'],
  ['medical A', 'test/medical-a-test.mjs'],
  ['medical B', 'test/medical-b-test.mjs'],
  ['medical C', 'test/medical-c-test.mjs'],
  ['medical D', 'test/medical-d-test.mjs'],
  ['medical E', 'test/medical-e-test.mjs'],
  ['medical F', 'test/medical-f-test.mjs'],
  ['medical G', 'test/medical-g-test.mjs'],
  ['medical H', 'test/medical-h-test.mjs'],
  ['medical I', 'test/medical-i-test.mjs'],
  ['medical J', 'test/medical-j-test.mjs'],
  ['medical K', 'test/medical-k-test.mjs'],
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
  ['baseline guard', 'test/baseline-guard-test.mjs'],
  ['s1 packaging guard', 'test/s1-packaging-guard-test.mjs'],
  ['s1 mode', 'test/s1-mode-test.mjs'],
  ['s1 secret source', 'test/s1-secret-source-test.mjs'],
  ['s1 migration gate', 'test/s1-migration-gate-test.mjs'],
  ['s1 password hash', 'test/s1-password-hash-test.mjs'],
  ['s1 session', 'test/s1-session-test.mjs'],
  ['s1 denial audit', 'test/s1-denial-audit-test.mjs'],
  ['s1 audit coverage', 'test/s1-audit-coverage-test.mjs'],
  ['s1 sql identifier', 'test/s1-sql-ident-test.mjs'],
  ['s1 price override', 'test/s1-price-override-test.mjs'],
  ['s1 idempotency', 'test/s1-idempotency-test.mjs'],
];

/**
 * Turn raw suite results into the baseline that is written and judged.
 *
 * The denominators are always the *registered* count, never the count of suites that happened to answer.
 * A suite that printed nothing is listed by name and drags `ok` false — nobody can read the totals as green.
 */
export function summarise(results, expected = SUITES) {
  const expectedNames = expected.map((s) => (Array.isArray(s) ? s[0] : s));
  const seen = new Map(results.map((r) => [r.suite, r]));
  const missing = expectedNames.filter((name) => !seen.has(name));
  const unparsed = results.filter((r) => r.verdict === 'UNPARSED').map((r) => r.suite);
  const failed = results.filter((r) => r.verdict === 'FAIL').map((r) => r.suite);
  const passed = results.filter((r) => r.verdict === 'PASS');

  const counted = results.filter((r) => r.verdict !== 'UNPARSED');
  const assertions = counted.reduce((s, r) => s + (r.total ?? 0), 0);
  const assertionsPassed = counted.reduce((s, r) => s + (r.passed ?? 0), 0);

  const ok = missing.length === 0 && unparsed.length === 0 && failed.length === 0
    && passed.length === expectedNames.length;

  const problems = [];
  if (missing.length) problems.push(`not run: ${missing.join(', ')}`);
  if (unparsed.length) problems.push(`no summary: ${unparsed.join(', ')}`);
  if (failed.length) problems.push(`failing: ${failed.join(', ')}`);

  const line = ok
    ? `${passed.length}/${expectedNames.length} suites passing · ${assertionsPassed}/${assertions} assertions`
    : `${passed.length}/${expectedNames.length} suites passing · ${assertionsPassed}/${assertions} assertions`
      + ` — INCOMPLETE: ${problems.join('; ')}`
      + (unparsed.length || missing.length
        ? ` (the assertion count covers ${counted.length} of ${expectedNames.length} registered suites, not a green baseline)`
        : '');

  return {
    ok,
    suites: expectedNames.length,
    suitesPassed: passed.length,
    suitesUnparsed: unparsed,
    suitesMissing: missing,
    suitesFailing: failed,
    assertions,
    assertionsPassed,
    line,
    problems,
  };
}

/**
 * Judge a recorded baseline against the current registry. Used by the acceptance gate, so a baseline
 * written before a suite was added — or after one was quietly removed — cannot pass.
 */
export function baselineIntegrity(baseline, expected = SUITES) {
  const names = expected.map((s) => (Array.isArray(s) ? s[0] : s));
  const problems = [];
  if (!baseline) return { ok: false, problems: ['no baseline recorded'] };
  const recorded = Array.isArray(baseline.results) ? baseline.results : [];
  const byName = new Map(recorded.map((r) => [String(r.suite ?? r.name ?? ''), r]));

  for (const name of names) {
    const row = byName.get(name);
    if (!row) { problems.push(`suite not in the baseline: ${name}`); continue; }
    const verdict = String(row.verdict ?? (row.ok === true ? 'PASS' : 'FAIL'));
    if (verdict === 'UNPARSED') problems.push(`no summary recorded: ${name}`);
    else if (verdict !== 'PASS') problems.push(`not green in the baseline: ${name}`);
  }
  if (baseline.allGreen !== true) problems.push('baseline does not say allGreen');
  if (baseline.suites != null && Number(baseline.suites) !== names.length) {
    problems.push(`baseline covers ${baseline.suites} suites, the registry has ${names.length}`);
  }
  if (baseline.assertions != null && Number(baseline.assertionsPassed) !== Number(baseline.assertions)) {
    problems.push(`assertions ${baseline.assertionsPassed}/${baseline.assertions}`);
  }
  const extra = recorded.map((r) => String(r.suite ?? r.name ?? '')).filter((n) => n && !names.includes(n));
  return { ok: problems.length === 0, problems, extra };
}
