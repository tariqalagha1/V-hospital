// Re-run every accepted scenario against the packaged build and re-stamp its evidence.
// Usage: node scripts/reverify-all.mjs   (expects F:\VH-portable-test to be the current build)
import { spawn, execSync } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const EXE = 'F:/VH-portable-test/VH Hospital Manager.exe';
const SCRATCH = 'C:/Users/tariq/AppData/Local/hermes/cache/scratch';
const RUNS = [
  ['deposits', ['FIN-01', 'FIN-02']],
  ['medication', ['MED-01', 'MED-02', 'MED-03']],
  ['wards', ['GUI-01']],
  ['laboratory', ['GUI-02']],
  ['radiology', ['GUI-03']],
  ['appointments', ['GUI-04']],
  ['billing-full', ['GUI-05']],
  ['messages', ['GUI-06']],
  ['reports', ['B07']],
  ['stocktake', ['HM7-31']],
  ['supplierreturn', ['HM7-36']],
  ['suppliercredit', ['HM7-36']],
  ['accounting', ['HM7-28', 'HM7-29']],
  ['company', ['HM7-28', 'HM7-29']],
  ['nursing', ['HM7-13', 'HM7-20', 'HM7-08', 'HM7-09']],
  ['tariffs', ['HM7-15']],
  ['medicalB', ['HM7-31', 'HM7-14', 'HM7-19']],
  ['medicalC', ['HM7-25', 'HM7-27']],
  ['pharmacy', ['HM7-13']],
  ['medicalD', ['HM7-03', 'HM7-04', 'HM7-10', 'HM7-11']],
  ['medicalE', ['HM7-16', 'HM7-17', 'HM7-18']],
];

const kill = () => {
  try { execSync('powershell -NoProfile -Command "Get-Process | Where-Object {$_.ProcessName -like \'VH*\'} | Stop-Process -Force"', { stdio: 'ignore' }); } catch {}
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runScenario(kind, port, outFile) {
  fs.rmSync(outFile, { force: true });
  kill(); await sleep(3000);
  // Every run gets its own disposable database. A scenario that passes only because an earlier run left rows behind
  // proves nothing about the build; a scenario that fails because a ledger was already opened or a payment already
  // banked is a false alarm. One fresh directory per scenario removes both.
  const dataDir = path.join(os.tmpdir(), 'vh-restamp-' + kind + '-' + Date.now());
  const child = spawn(EXE, [], {
    env: { ...process.env, VH_PORT: String(port), VH_VERIFY: outFile, VH_VERIFY_SCENARIO: kind,
      VH_DATA_DIR: dataDir },
    detached: true, stdio: 'ignore',
  });
  child.unref();
  // a scenario on a cold disposable database pays for seeding, first paint and its own work; 260s proved tight for the
  // tariff scenario while running correctly, so the ceiling is 330s — it never weakens what a scenario must prove
  const deadline = Date.now() + 330000;
  while (Date.now() < deadline) {
    await sleep(3000);
    if (fs.existsSync(outFile)) {
      // the harness writes the summary last, so a readable parse means it finished
      try { const d = JSON.parse(fs.readFileSync(outFile, 'utf8')); if (d.results) { kill(); return d; } } catch {}
    }
  }
  kill();
  return null;
}

const build = (() => {
  // the gate exits non-zero while work is outstanding, so read its stdout from the thrown error
  let out = '';
  try { out = execSync('node scripts/acceptance-gate.mjs', { cwd: 'C:/Users/tariq/Documents/VH', encoding: 'utf8' }); }
  catch (err) { out = String(err.stdout || ''); }
  return (out.match(/build ([0-9a-f]+)/) || [])[1];
})();

// The harness is the instrument, not the product: it is fingerprinted separately so evidence can say which
// wording of the scenarios produced it without that changing what "the build" means.
const harnessSha = createHash('sha256').update(fs.readFileSync('C:/Users/tariq/Documents/VH/desktop/verify.cjs')).digest('hex').slice(0, 16);

let failures = 0;
let port = 4540;
const timings = [];
// Re-running only what is stale is a batched verification, not a weaker one: the filter narrows which scenarios run,
// never what a scenario has to prove, and the gate still judges every requirement against the recorded evidence.
const only = String(process.env.VH_REVERIFY_ONLY || '').split(',').map((x) => x.trim()).filter(Boolean);
for (const [kind, ids] of RUNS) {
  if (only.length && !only.includes(kind)) continue;
  const file = path.join(SCRATCH, `reverify-${kind}.json`);
  const t0 = Date.now();
  const res = await runScenario(kind, port++, file);
  const seconds = Math.round((Date.now() - t0) / 1000);
  timings.push({ scenario: kind, seconds, ok: Boolean(res) });
  if (!res) { console.log(`${kind}: NO RESULT — left stale`); failures++; continue; }
  for (const id of ids) {
    const ev = `C:/Users/tariq/Documents/VH/docs/evidence/${id}.json`;
    if (fs.existsSync(ev)) {
      const old = JSON.parse(fs.readFileSync(ev, 'utf8'));
      if (old.build && old.build !== build) {
        fs.mkdirSync('C:/Users/tariq/Documents/VH/docs/evidence/archive', { recursive: true });
        fs.renameSync(ev, `C:/Users/tariq/Documents/VH/docs/evidence/archive/${id}.${String(old.capturedAt || '').replace(/[:.]/g, '')}.json`);
      }
    }
    fs.writeFileSync(ev, JSON.stringify({
      requirement: id, scenario: kind, build, harness: harnessSha, ok: res.ok, failed: res.failed,
      capturedAt: new Date().toISOString(),
      seconds,
      steps: res.results.map((r) => ({ step: r.step, value: String(r.value).slice(0, 200) })),
    }, null, 2));
  }
  console.log(`${kind}: ok=${res.ok} failed=[${res.failed.join(', ')}] -> ${ids.join(', ')} stamped on ${build}`);
  if (!res.ok) failures++;
}
console.log(failures ? `DONE with ${failures} scenario(s) failing` : 'DONE — all scenarios green and re-stamped');

// Timings are recorded, not guessed: three timeout increases in a row should be explained by numbers, not by raising
// the ceiling again. Written beside the evidence so the trend is visible across builds.
try {
  const out = 'C:/Users/tariq/Documents/VH/docs/evidence/timings.json';
  const prev = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : { runs: [] };
  prev.runs.push({ build, at: new Date().toISOString(), totalSeconds: timings.reduce((n, t) => n + t.seconds, 0), timings });
  prev.runs = prev.runs.slice(-20);
  fs.writeFileSync(out, JSON.stringify(prev, null, 2));
  const slow = [...timings].sort((a, b) => b.seconds - a.seconds).slice(0, 5);
  console.log(`timings: total ${timings.reduce((n, t) => n + t.seconds, 0)}s · slowest ${slow.map((t) => `${t.scenario} ${t.seconds}s`).join(', ')}`);
} catch (err) { console.warn('WARN timings: ' + (err?.message ?? err)); }
