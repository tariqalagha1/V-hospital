#!/usr/bin/env node
/**
 * Acceptance gate — completion is decided by evidence, not by a report.
 *
 * A requirement marked verified passes only when all of these hold:
 *   1. its suite appears in docs/baseline/test-results.json and that suite was green there;
 *   2. docs/evidence/<ID>.json exists and records a harness run with ok: true;
 *   3. the evidence names the same scenario that desktop/verify.cjs still defines;
 *   4. the evidence's build hash equals the hash of the code in this tree, so an old green run cannot
 *      certify new code;
 *   5. the regression baseline itself is green.
 *
 * Open or in-progress requirements keep the gate shut; a waiver needs a named waiver author; an approved
 * requirement cannot vanish from the queue nor can the queue shrink.
 *
 *   node scripts/gate.mjs            human verdict, exit 1 while incomplete
 *   node scripts/gate.mjs --json     machine verdict
 *   node scripts/gate.mjs --next     next outstanding requirement id
 */

import { baselineIntegrity } from './suite-registry.mjs';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const args = new Set(process.argv.slice(2));
const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };

/** Hash of the shipped code — what the packaged application was actually assembled from. */
const HARNESS_SHA = (() => {
  try {
    return createHash('sha256').update(readFileSync(path.join(root, 'desktop/verify.cjs'))).digest('hex').slice(0, 16);
  } catch { return null; }
})();

function buildHash() {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      // .cjs is what the Electron layer ships — main and verdict — so it belongs in the identity.
      // desktop/verify.cjs is the measuring instrument, not the product: wording changes there re-stamped every
      // clinical evidence file and buried real staleness in churn, so it is excluded from the product hash.
      else if (/\.(mjs|cjs|js|sql|html|css|json)$/.test(entry.name) && entry.name !== 'verify.cjs') files.push(full);
    }
  };
  for (const t of ['server', 'web', 'db', 'desktop']) {
    const dir = path.join(root, t);
    if (existsSync(dir)) walk(dir);
  }
  // packaging configuration and the files the packaged app actually ships
  for (const f of ['package.json', 'build.json']) {
    const full = path.join(root, f);
    if (existsSync(full)) files.push(full);
  }
  files.sort();
  const h = createHash('sha256');
  for (const f of files) {
    h.update(path.relative(root, f).replaceAll('\\', '/'));
    h.update('\0');
    h.update(readFileSync(f));
    h.update('\0');
  }
  return { id: h.digest('hex').slice(0, 16), files: files.length };
}

const queuePath = path.join(root, 'docs/requirements.json');
if (!existsSync(queuePath)) {
  console.error('gate: docs/requirements.json is missing — the queue is mandatory');
  process.exit(2);
}
const queue = readJson(queuePath);
const reqs = queue.requirements ?? [];
const build = buildHash();

const baseline = readJson(path.join(root, 'docs/baseline/test-results.json'));
// the baseline is judged against the suite registry, so a suite that stopped printing a summary, or one
// that was quietly removed, fails the gate instead of lowering the bar
const integrity = baselineIntegrity(baseline);
const baselineGreen = Boolean(baseline && baseline.allGreen === true
  && baseline.assertionsPassed === baseline.assertions && integrity.ok);
const suiteResults = new Map();
if (Array.isArray(baseline?.results)) for (const r of baseline.results) suiteResults.set(String(r.suite ?? r.name ?? ''), r);

const harnessText = existsSync(path.join(root, 'desktop/verify.cjs'))
  ? readFileSync(path.join(root, 'desktop/verify.cjs'), 'utf8') : '';

/** Structural check: the harness must not define a scenario (or a step) twice — a duplicate key silently
 *  replaces the earlier one, which is how a verification can pass while running something else. */
function harnessProblems(text) {
  const out = [];
  const scenarioKeys = new Set();
  const stepSeen = new Map();
  let current = null;
  for (const line of text.split(String.fromCharCode(10))) {
    const trimmed = line.trim();
    if (line.startsWith('  ') && !trimmed.startsWith('{') && line.includes(': [')) {
      const key = trimmed.split(':')[0].trim();
      if (scenarioKeys.has(key)) out.push('duplicate scenario: ' + key);
      scenarioKeys.add(key);
      current = key;
      stepSeen.set(key, new Set());
      continue;
    }
    const marker = "{ name: '";
    const at = line.indexOf(marker);
    if (at >= 0 && current) {
      const rest = line.slice(at + marker.length);
      const name = rest.slice(0, rest.indexOf("'"));
      const set = stepSeen.get(current);
      if (set.has(name)) out.push("duplicate step '" + name + "' in scenario " + current);
      set.add(name);
    }
  }
  return out;
}

/** Every reason this requirement's evidence is unacceptable. */
function problems(r) {
  const out = [];
  if (r.status === 'waived') {
    if (!r.waived_by) out.push('waived without waived_by');
    return out;
  }
  const ev = r.evidence;
  if (!ev) return ['no evidence recorded'];

  // 1 — the suite actually ran, green, in the run being relied on
  const suiteFile = String(ev.suite ?? '').replace(/^test\//, '');
  const suiteName = suiteFile.replace(/\.mjs$/, '').replace(/-test$/, '');
  if (!existsSync(path.join(root, 'test', suiteFile))) {
    out.push(`suite file missing: test/${suiteFile}`);
  } else {
    // the runner names a suite by its label ('revenue'), the file by its path ('revenue-integrity-test.mjs');
    // match either direction, but only on a unique candidate so a name cannot quietly cover another suite
    const candidates = [...suiteResults.entries()].filter(([k]) => suiteName.includes(k) || k.includes(suiteName));
    const rec = suiteResults.get(suiteName) ?? (candidates.length === 1 ? candidates[0][1] : undefined);
    if (!rec) out.push(`suite not in the last regression run: ${suiteName}`);
    else if (rec.verdict !== 'PASS' || (rec.passed != null && rec.passed !== rec.total)) {
      out.push(`suite not green in the last run: ${suiteName} (${rec.raw ?? rec.passed + '/' + rec.total})`);
    }
  }

  // 2, 3, 4 — a recorded graphical run, live scenario, this build
  const evFile = path.join(root, 'docs/evidence', r.id + '.json');
  const recorded = existsSync(evFile) ? readJson(evFile) : null;
  if (!recorded) {
    out.push(`no recorded harness evidence: docs/evidence/${r.id}.json`);
  } else {
    if (recorded.ok !== true) out.push('recorded harness run did not pass');
    if (Array.isArray(recorded.failed) && recorded.failed.length) {
      out.push(`recorded harness run failed: ${recorded.failed.join(', ')}`);
    }
    if (recorded.scenario !== ev.harness) {
      out.push(`evidence scenario "${recorded.scenario}" does not match declared "${ev.harness}"`);
    }
    // scenario keys may be quoted when the name is not a bare identifier (billing-full), so accept both
    if (!harnessText.includes(`  ${ev.harness}: [`) && !harnessText.includes(`  '${ev.harness}': [`)) {
      out.push(`harness scenario missing from desktop/verify.cjs: ${ev.harness}`);
    }
    if (!recorded.build) out.push('evidence is not stamped with a build hash');
    else if (recorded.build !== build.id) {
      out.push(`evidence is stale: recorded build ${recorded.build}, current build ${build.id}`);
    }
    // The harness is an instrument, so evidence must name the instrument that produced it. A mismatch means the
    // scenario wording changed after this evidence was captured, and accepting it would credit a run nobody made.
    if (!recorded.harness) out.push('evidence does not record the harness fingerprint');
    else if (recorded.harness !== HARNESS_SHA) {
      out.push(`evidence was produced by harness ${recorded.harness}, current harness is ${HARNESS_SHA}`);
    }
    if (!recorded.capturedAt || !Number.isFinite(Date.parse(recorded.capturedAt))) {
      out.push('evidence has no usable capture time');
    }
  }
  return out;
}

// B08 is "remaining original functionality": it cannot be verified while the derived HM7 backlog is open
const originalPath = path.join(root, 'docs/original-requirements.json');
const originalQueue = existsSync(originalPath) ? readJson(originalPath) : null;
const originalOpen = (originalQueue?.requirements ?? []).filter((r) => r.status === 'open' || r.status === 'in_progress');

const open = reqs.filter((r) => r.status === 'open' || r.status === 'in_progress');
const verified = reqs.filter((r) => r.status === 'verified');
const waived = reqs.filter((r) => r.status === 'waived');
const failing = [];
for (const r of [...verified, ...waived]) {
  if (r.id === 'B08' && originalOpen.length) {
    failing.push({ id: 'B08', status: r.status,
      problems: [`${originalOpen.length} original HM7 requirements are still open in docs/original-requirements.json`] });
    continue;
  }
  const p = problems(r);
  if (p.length) failing.push({ id: r.id, status: r.status, problems: p });
}

const ids = new Set(reqs.map((r) => r.id));
const locked = Array.isArray(queue.approved_ids) ? queue.approved_ids : [];
const removed = locked.filter((id) => !ids.has(id));
const declaredCount = queue.baseline?.requirement_count ?? reqs.length;
const shrunk = reqs.length < declaredCount ? [`queue shrank from ${declaredCount} to ${reqs.length}`] : [];

const structural = harnessProblems(harnessText);
for (const s of structural) failing.push({ id: 'desktop/verify.cjs', status: 'harness', problems: [s] });

const passed = open.length === 0 && failing.length === 0 && baselineGreen
  && removed.length === 0 && shrunk.length === 0;

const report = {
  build: build.id, files: build.files,
  queue: { total: reqs.length, open: open.map((r) => r.id), verified: verified.map((r) => r.id), waived: waived.map((r) => r.id) },
  failing, removed, shrunk,
  baseline: baseline ? { green: baselineGreen, suites: baseline.suitesPassed, assertions: baseline.assertionsPassed } : null,
  passed,
};

if (args.has('--next')) { console.log(open[0]?.id ?? ''); process.exit(open.length ? 1 : 0); }
if (args.has('--json')) { console.log(JSON.stringify(report, null, 2)); process.exit(passed ? 0 : 1); }

console.log(`VH acceptance gate · build ${build.id} (${build.files} files)`);
console.log(`queue: ${reqs.length} · ${verified.length} verified · ${waived.length} waived · ${open.length} outstanding`);
for (const r of open) console.log(`  open       ${r.id}  ${r.title}`);
for (const f of failing) console.log(`  REJECTED   ${f.id} (${f.status}) — ${f.problems.join('; ')}`);
for (const id of removed) console.log(`  REJECTED   approved requirement ${id} was removed from the queue`);
for (const s of shrunk) console.log(`  REJECTED   ${s}`);
console.log(`baseline: ${baselineGreen ? 'green' : 'NOT GREEN'}${baseline ? ` (${baseline.suitesPassed} suites, ${baseline.assertionsPassed} assertions)` : ' (no results file)'}`);
if (!integrity.ok) for (const p of integrity.problems) console.log(`  baseline rejected: ${p}`);
console.log(passed ? 'GATE PASSED' : 'GATE FAILED — mandatory work outstanding or evidence unacceptable');
process.exit(passed ? 0 : 1);
