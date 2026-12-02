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

if (parityOutstanding !== outstanding) process.exitCode = 1;
