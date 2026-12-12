/**
 * Scenario inventory — reconciles what the harness defines against what is actually executed for evidence.
 *
 * The point is that "we have N scenarios" must mean N named, runnable scenarios, of which the ones carrying
 * requirement evidence are re-stamped on every build. Anything defined but never executed is either an auxiliary
 * probe with a stated purpose or a dead scenario, and dead scenarios must not be counted as coverage.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const root = path.resolve(import.meta.dirname, '..');
const harness = readFileSync(path.join(root, 'desktop/verify.cjs'), 'utf8');
const defined = [...harness.matchAll(/^  '?([\w-]+)'?: \[/gm)].map((m) => m[1]);

const reverify = readFileSync(path.join(root, 'scripts/reverify-all.mjs'), 'utf8');
const required = [...reverify.matchAll(/^\s*\['([\w-]+)', \[([^\]]*)\]\]/gm)]
  .map((m) => ({ scenario: m[1], requirements: [...m[2].matchAll(/'([^']+)'/g)].map((x) => x[1]) }));

// AUXILIARY documents why a defined scenario is not (yet) an evidence carrier. An entry with no reason is an orphan.
const AUXILIARY = {
  'sign-in': 'login smoke probe: the sign-in screen itself, no clinical transaction',
  dashboard: 'smoke probe for the landing screen, superseded by the departmental scenarios',
  chart: 'early chart probe, superseded by medicalD which asserts the timeline',
  dispense: 'dispensing probe, the pharmacy scenario asserts the same path with the pharmacist role',
  departments: 'rail/navigation probe, not a clinical transaction',
  procurement: 'purchase-order probe, exercised through suppliercredit/supplierreturn for evidence',
  banking: 'banking probe, exercised through accounting/company for evidence',
  payables: 'payables probe, exercised through accounting for evidence',
};

const executed = new Set(required.map((r) => r.scenario));
const rows = defined.map((name) => ({
  scenario: name,
  executed: executed.has(name),
  requirements: required.find((r) => r.scenario === name)?.requirements ?? [],
  role: executed.has(name) ? 'evidence' : (AUXILIARY[name] ? 'auxiliary' : 'orphan'),
  reason: executed.has(name) ? null : (AUXILIARY[name] ?? null),
}));

const orphans = rows.filter((r) => r.role === 'orphan');
const unknownRequired = required.filter((r) => !defined.includes(r.scenario));

const report = {
  at: new Date().toISOString(),
  harnessSha256: createHash('sha256').update(harness).digest('hex').slice(0, 16),
  defined: defined.length,
  executed: executed.size,
  auxiliary: rows.filter((r) => r.role === 'auxiliary').length,
  orphans: orphans.map((o) => o.scenario),
  missingFromHarness: unknownRequired.map((r) => r.scenario),
  rows,
};
writeFileSync(path.join(root, 'docs/evidence/scenario-inventory.json'), JSON.stringify(report, null, 2));

console.log(`scenarios: ${report.defined} defined · ${report.executed} executed for evidence · ${report.auxiliary} auxiliary · ${orphans.length} orphan`);
for (const o of orphans) console.log(`  ORPHAN ${o.scenario} — define a purpose or delete it`);
for (const m of unknownRequired) console.log(`  MISSING ${m.scenario} — required by reverify but not defined in the harness`);
process.exit(orphans.length || unknownRequired.length ? 1 : 0);
