#!/usr/bin/env node
/** Render docs/PARITY.md from docs/parity.json and print the parity score. */
import { readFileSync, writeFileSync } from 'node:fs';

const data = JSON.parse(readFileSync('docs/parity.json', 'utf8'));
const W = data.methodology.weights;
const rows = data.features;

const tally = { MATCHED: 0, PARTIAL: 0, MISSING: 0, ENHANCED: 0, UNVERIFIED: 0, BLOCKED: 0 };
for (const r of rows) tally[r.status] = (tally[r.status] ?? 0) + 1;

const total = rows.length;
const score = rows.reduce((n, r) => n + (W[r.status] ?? 0), 0);
const pct = (score / total) * 100;

const byModule = {};
for (const r of rows) {
  byModule[r.module] ??= { n: 0, score: 0, tally: {} };
  byModule[r.module].n += 1;
  byModule[r.module].score += W[r.status] ?? 0;
  byModule[r.module].tally[r.status] = (byModule[r.module].tally[r.status] ?? 0) + 1;
}

const md = [];
md.push('# HM7 → VH parity matrix');
md.push('');
md.push('Generated from `docs/parity.json` by `scripts/render-parity.mjs`. Do not hand-edit the numbers.');
md.push('');
md.push('## Score');
md.push('');
md.push(`**${pct.toFixed(1)}% weighted feature parity** — ${score.toFixed(1)} of ${total} units.`);
md.push('');
md.push(`| status | count | weight |`);
md.push(`|---|---|---|`);
for (const k of ['MATCHED', 'ENHANCED', 'PARTIAL', 'MISSING', 'UNVERIFIED', 'BLOCKED']) {
  md.push(`| ${k} | ${tally[k]} | ${W[k]} |`);
}
md.push('');
md.push('## Method');
md.push('');
md.push(data.methodology.denominator);
md.push('');
md.push(data.methodology.note);
md.push('');
md.push('Evidence:');
for (const e of data.methodology.evidence) md.push(`* \`${e}\``);
md.push('');
md.push('## By module');
md.push('');
md.push('| module | features | weighted | parity | breakdown |');
md.push('|---|---|---|---|---|');
for (const [m, v] of Object.entries(byModule)) {
  md.push(`| ${m} | ${v.n} | ${v.score.toFixed(1)} | ${((v.score / v.n) * 100).toFixed(0)}% | ${Object.entries(v.tally).map(([k, n]) => `${k.slice(0, 4).toLowerCase()} ${n}`).join(', ')} |`);
}
md.push('');
md.push('## Detail');
md.push('');
md.push('| module | feature | status | in VH | gap vs HM7 |');
md.push('|---|---|---|---|---|');
for (const r of rows) {
  const vh = r.vh ? r.vh.replace(/\|/g, '\\|') : '—';
  md.push(`| ${r.module} | ${r.feature} | **${r.status}** | ${vh} | ${r.gap ?? ''} |`);
}
md.push('');
md.push('## What the number does and does not mean');
md.push('');
md.push('* It counts **surfaces**, not depth. One MATCHED row can hide a large amount of work');
md.push('  (the lab loop), while a MISSING row can be cheap (a check-in queue).');
md.push('* The clinical spine (patients → encounter → notes → orders → results) is real and');
md.push('  verified; the billing, pharmacy, inpatient and reporting halves of HM7 are absent.');
md.push('* The AI and permission layers are **ahead** of the original, which is why they score');
md.push('  ENHANCED rather than MATCHED.');
md.push('* Nothing here is a claim about clinical safety, regulatory fitness or production');
md.push('  readiness — see `docs/PRODUCTION.md`.');
md.push('');
md.push(`_Generated ${new Date().toISOString()}._`);

writeFileSync('docs/PARITY.md', md.join('\n'));
const summary = { pct: Number(pct.toFixed(1)), score: Number(score.toFixed(1)), total, tally };
writeFileSync('docs/parity-score.json', JSON.stringify(summary, null, 2));
// the same figure is written back into parity.json: a stale copy there once made the backlog report 31.34% while the
// ledger said 36.6%, and two sources of truth for one number is how that happens
const parityDoc = JSON.parse(readFileSync('docs/parity.json', 'utf8'));
parityDoc.score = { weighted: Number(score.toFixed(1)), surfaces: total, percent: summary.pct };
writeFileSync('docs/parity.json', JSON.stringify(parityDoc, null, 2) + String.fromCharCode(10));
console.log(JSON.stringify(summary, null, 2));
console.log('\nby module:', JSON.stringify(Object.fromEntries(Object.entries(byModule).map(([m, v]) => [m, `${((v.score / v.n) * 100).toFixed(0)}%`])), null, 0));
