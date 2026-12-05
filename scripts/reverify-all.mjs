// Re-run every accepted scenario against the packaged build and re-stamp its evidence.
// Usage: node scripts/reverify-all.mjs   (expects F:\VH-portable-test to be the current build)
import { spawn, execSync } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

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
];

const kill = () => {
  try { execSync('powershell -NoProfile -Command "Get-Process | Where-Object {$_.ProcessName -like \'VH*\'} | Stop-Process -Force"', { stdio: 'ignore' }); } catch {}
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runScenario(kind, port, outFile) {
  fs.rmSync(outFile, { force: true });
  kill(); await sleep(3000);
  // the ledger scenario opens a ledger once, and a ledger cannot be opened twice: give it its own data
  // directory so the re-stamp is repeatable instead of depending on what earlier runs left behind
  const dataDir = kind === 'accounting'
    ? path.join(os.tmpdir(), 'vh-restamp-' + kind + '-' + Date.now())
    : null;
  const child = spawn(EXE, [], {
    env: { ...process.env, VH_PORT: String(port), VH_VERIFY: outFile, VH_VERIFY_SCENARIO: kind,
      ...(dataDir ? { VH_DATA_DIR: dataDir } : {}) },
    detached: true, stdio: 'ignore',
  });
  child.unref();
  const deadline = Date.now() + 150000;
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

let failures = 0;
let port = 4540;
for (const [kind, ids] of RUNS) {
  const file = path.join(SCRATCH, `reverify-${kind}.json`);
  const res = await runScenario(kind, port++, file);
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
      requirement: id, scenario: kind, build, ok: res.ok, failed: res.failed,
      capturedAt: new Date().toISOString(),
      steps: res.results.map((r) => ({ step: r.step, value: String(r.value).slice(0, 200) })),
    }, null, 2));
  }
  console.log(`${kind}: ok=${res.ok} failed=[${res.failed.join(', ')}] -> ${ids.join(', ')} stamped on ${build}`);
  if (!res.ok) failures++;
}
console.log(failures ? `DONE with ${failures} scenario(s) failing` : 'DONE — all scenarios green and re-stamped');
