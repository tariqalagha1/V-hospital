/**
 * The original backlog, counted by state — one number per bucket, so "how much is left" is never a prose
 * summary somebody typed. Outstanding = everything not accepted, which is deliberately not the same as
 * `open`: moving an item to in_progress changes its bucket, never the backlog.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const doc = JSON.parse(readFileSync(path.join(root, 'docs/original-requirements.json'), 'utf8'));
const items = doc.requirements ?? [];

const BUCKETS = ['open', 'in_progress', 'blocked', 'accepted'];
const counts = Object.fromEntries(BUCKETS.map((b) => [b, 0]));
for (const r of items) {
  const s = r.status ?? 'open';
  if (!(s in counts)) counts[s] = 0;
  counts[s] += 1;
}
const outstanding = items.length - counts.accepted;
const byModule = {};
for (const r of items) {
  const m = r.module ?? 'Unknown';
  byModule[m] ??= { open: 0, in_progress: 0, blocked: 0, accepted: 0, total: 0 };
  byModule[m][r.status ?? 'open'] += 1;
  byModule[m].total += 1;
}

const parity = JSON.parse(readFileSync(path.join(root, 'docs/parity.json'), 'utf8'));
const statuses = {};
for (const f of parity.features) statuses[f.status] = (statuses[f.status] ?? 0) + 1;
const parityOutstanding = parity.features.length - (statuses.MATCHED ?? 0) - (statuses.ENHANCED ?? 0);

console.log(`original requirements: ${items.length} total`);
for (const b of Object.keys(counts)) console.log(`  ${b.padEnd(12)} ${counts[b]}`);
console.log(`  ${'outstanding'.padEnd(12)} ${outstanding} (everything not accepted)`);
console.log('');
console.log('by module:');
for (const [m, c] of Object.entries(byModule)) {
  console.log(`  ${m.padEnd(16)} total ${String(c.total).padStart(3)} · open ${String(c.open).padStart(2)} · ` +
    `in progress ${String(c.in_progress).padStart(2)} · blocked ${String(c.blocked).padStart(2)} · accepted ${String(c.accepted).padStart(2)}`);
}
console.log('');
console.log(`parity ledger: ${Object.entries(statuses).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
console.log(`parity outstanding surfaces: ${parityOutstanding} of ${parity.features.length} · weighted ` +
  `${parity.score.weighted} = ${parity.score.percent}%`);
console.log(`reconciliation: parity outstanding ${parityOutstanding} = original backlog ${outstanding}` +
  `${parityOutstanding === outstanding ? ' ✓' : ' — MISMATCH, investigate'}`);

// ---- discovery triage: an unexamined surface is a discovery task, not a build task -----------------------
const examined = parity.features.filter((f) => f.examined === true).length;
const unexaminedFeatures = parity.features.filter((f) => f.examined === false);
console.log('');
console.log(`discovery: examined ${examined} · unexamined ${unexaminedFeatures.length}` +
  ` (of the ${parityOutstanding} outstanding)`);
if (unexaminedFeatures.length) {
  console.log('  unexamined (nobody has looked at the original behaviour yet):');
  const names = unexaminedFeatures.map((f) => f.feature);
  for (let i = 0; i < names.length; i += 6) console.log('    ' + names.slice(i, i + 6).join(' · '));
}

// ---- dependency order: what is actually ready to work on ------------------------------------------------
const done = new Set(items.filter((r) => r.status === 'accepted').map((r) => r.id));
const ready = [];
const blocked = [];
for (const r of items) {
  if (r.status === 'accepted') continue;
  const deps = r.dependencies ?? [];
  const waiting = deps.filter((d) => !done.has(d));
  // a dependency is satisfied when the requirement is accepted OR when its capability already exists in code
  // (a PARTIAL row whose foundation shipped); the backlog states the dependency, the reader decides readiness
  if (waiting.length === 0) ready.push(r); else blocked.push({ ...r, waiting });
}
console.log('');
console.log(`dependency order: ${ready.length} ready (no unaccepted prerequisite) · ${blocked.length} waiting`);
for (const r of ready.slice(0, 10)) {
  console.log(`  ready    ${r.id} ${r.parity_feature}${r.examined === false ? ' (needs discovery)' : ''}`);
}
for (const r of blocked.slice(0, 6)) {
  console.log(`  waiting  ${r.id} ${r.parity_feature} ← ${r.waiting.join(', ')}`);
}

if (parityOutstanding !== outstanding) process.exitCode = 1;
