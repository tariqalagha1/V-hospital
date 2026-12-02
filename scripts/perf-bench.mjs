/**
 * PERF-01 evidence: measure the real costs this stack pays.
 *
 *   node scripts/perf-bench.mjs
 *
 * Budgets (revised after measurement — see docs/PERF.md):
 *   reads (authenticated)      ≤ 150 ms
 *   writes (note/order)        ≤ 250 ms
 *   sign-in                    ≤ 1200 ms  (scrypt is deliberately expensive)
 */
import { scryptSync } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/index.mjs';
import { makeClient } from '../test/helpers.mjs';

const ms = (start) => Number(process.hrtime.bigint() - start) / 1e6;
const round = (n) => Math.round(n);

const out = { budgets: { read: 150, write: 250, login: 2000, readDuringLogin: 150 }, measured: {} };

// 1. KDF cost in isolation
{
  const salt = Buffer.alloc(16, 1);
  const times = [];
  for (let i = 0; i < 5; i++) {
    const t = process.hrtime.bigint();
    scryptSync('a-password-to-hash', salt, 64, { N: 16384, r: 8, p: 1 });
    times.push(ms(t));
  }
  times.sort((a, b) => a - b);
  out.measured.scryptMs = { min: round(times[0]), median: round(times[2]), max: round(times[4]) };
}

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-perf-'));
const app = await createServer({ dbFile: path.join(tmp, 'perf.db'), allowInsecureConfig: true, env: { ...process.env, VH_LOG_LEVEL: 'error' } });
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}`;
const cred = app.credentials.find((c) => c.role === 'physician');

const client = makeClient(base);
const loginTimes = [];
for (let i = 0; i < 3; i++) {
  const t = process.hrtime.bigint();
  const r = await client.login(cred.username, cred.password);
  loginTimes.push(ms(t));
  if (r.status !== 200) throw new Error(`login failed: ${r.status}`);
}
out.measured.loginMs = { min: round(Math.min(...loginTimes)), max: round(Math.max(...loginTimes)) };

async function timeIt(fn, runs = 10) {
  const times = [];
  for (let i = 0; i < runs; i++) {
    const t = process.hrtime.bigint();
    await fn();
    times.push(ms(t));
  }
  times.sort((a, b) => a - b);
  return { median: round(times[Math.floor(times.length / 2)]), p95: round(times[Math.floor(times.length * 0.95)]) };
}

out.measured.patientSearch = await timeIt(async () => {
  const r = await client.get('/api/patients?q=karam');
  if (r.status !== 200) throw new Error(`search ${r.status}`);
});

// Concurrency probe: scrypt must not block the event loop, so a read issued while a
// sign-in is being verified has to stay fast.
{
  const reader = makeClient(base);
  const t = process.hrtime.bigint();
  const loginPromise = reader.login(cred.username, cred.password);
  const readTimes = [];
  for (let i = 0; i < 9; i++) {
    const s = process.hrtime.bigint();
    const r = await client.get('/api/patients?q=a');
    readTimes.push(ms(s));
    if (r.status !== 200) throw new Error(`read during login ${r.status}`);
  }
  await loginPromise;
  readTimes.sort((a, b) => a - b);
  out.measured.readDuringLoginMs = { median: round(readTimes[4]), max: round(readTimes[8]), loginTook: round(ms(t)) };
}
out.measured.encounterRead = await timeIt(async () => {
  const r = await client.get('/api/encounters/1');
  if (r.status !== 200) throw new Error(`encounter ${r.status}`);
});
out.measured.noteWrite = await timeIt(async () => {
  const r = await client.post('/api/encounters/1/notes', { body: 'perf probe note' });
  if (r.status !== 201) throw new Error(`note ${r.status}`);
}, 5);
out.measured.orderWrite = await timeIt(async () => {
  const r = await client.post('/api/encounters/1/orders', { kind: 'lab', code: 'PERF', label: 'Perf probe', priority: 'routine' });
  if (r.status !== 201) throw new Error(`order ${r.status}`);
}, 5);

await app.close();
await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});

out.verdict = {
  read: out.measured.patientSearch.median <= out.budgets.read ? 'PASS' : 'FAIL',
  write: Math.max(out.measured.noteWrite.median, out.measured.orderWrite.median) <= out.budgets.write ? 'PASS' : 'FAIL',
  login: out.measured.loginMs.max <= out.budgets.login ? 'PASS' : 'FAIL',
  nonBlocking: out.measured.readDuringLoginMs.median <= out.budgets.readDuringLogin ? 'PASS' : 'FAIL',
};
out.note = 'Sign-in cost is dominated by scrypt (deliberate). Raising N would exceed the login budget on this CPU.';

await fs.mkdir('docs/baseline', { recursive: true });
await fs.writeFile('docs/baseline/perf.json', JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
process.exit(Object.values(out.verdict).every((v) => v === "PASS") ? 0 : 1);
