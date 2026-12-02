/** Nursing: NEWS2 scoring, observation recording, fluid balance, task lifecycle, permissions. */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from '../server/index.mjs';
import { news2 } from '../server/nursing.mjs';
import { KeyVault, VHAgent } from '../ai/src/index.mjs';
import { startMock } from '../ai/test/mock-providers.mjs';
import { makeClient } from './helpers.mjs';

const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-nurse-'));
const dbFile = path.join(tmp, 'vh.db');
const mock = await startMock();
const vault = new KeyVault({ path: path.join(tmp, 'v.vault'), passphrase: 'test-pass' });
await vault.init();
const app = await createServer({
  dbFile,
  ai: { agent: new VHAgent({ vault, defaultProvider: 'openai', baseUrls: { openai: `${mock.url}/openai` } }), vault,
    config: { provider: 'openai', model: null, baseUrls: { openai: `${mock.url}/openai` } }, model: null },
  allowInsecureConfig: true,
});
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}`;
const db = new DatabaseSync(dbFile);

const clients = new Map();
async function as(role) {
  if (clients.has(role)) return clients.get(role);
  const c = app.credentials.find((x) => x.role === role);
  const cl = makeClient(base);
  const r = await cl.login(c.username, c.password);
  assert(r.status === 200, `${role} login ${r.status}`);
  clients.set(role, cl);
  return cl;
}

await check('NEWS2 scores each parameter with the published bands', async () => {
  const normal = news2({ rr: 16, spo2: 98, sbp: 125, hr: 70, temp: 36.8 });
  eq(normal.total, 0, 'all-normal scores 0');
  eq(normal.level, 'low', 'low band');

  const sick = news2({ rr: 22, spo2: 93, sbp: 100, hr: 115, temp: 38.6 });
  eq(sick.parts.rr, 2, 'RR 22 = 2');
  eq(sick.parts.spo2, 2, 'SpO2 93 = 2');
  eq(sick.parts.sbp, 2, 'SBP 100 = 2');
  eq(sick.parts.hr, 2, 'HR 115 = 2');
  eq(sick.parts.temp, 1, 'Temp 38.6 = 1');
  eq(sick.total, 9, 'total 9');
  eq(sick.level, 'high', 'high band');

  const oxygen = news2({ rr: 16, spo2: 98, sbp: 125, hr: 70, temp: 36.8, onOxygen: true });
  eq(oxygen.total, 2, 'supplemental oxygen adds 2');

  const confused = news2({ rr: 16, spo2: 98, sbp: 125, hr: 70, temp: 36.8, consciousness: 'voice' });
  eq(confused.parts.consciousness, 3, 'new confusion = 3');
  eq(confused.level, 'low-medium', 'single 3 escalates the band');
  return '0 low, 9 high, oxygen +2, single 3 escalates';
});

let encId;
await check('a nurse records vitals and the score comes back with them', async () => {
  const doc = await as('physician');
  const enc = await doc.post('/api/encounters', { patientId: 1, chiefComplaint: 'nursing observation probe' });
  eq(enc.status, 201, 'encounter');
  encId = enc.body.id;

  const nurse = await as('nurse');
  const r = await nurse.post(`/api/encounters/${encId}/vitals`, {
    vitals: { rr: 24, spo2: 93, sbp: 98, dbp: 60, hr: 118, temp: 38.4 }, onOxygen: true,
    consciousness: 'alert', note: 'clammy, O2 4 L via mask',
  });
  eq(r.status, 201, 'record vitals');
  eq(r.body.recorded, 6, 'six observations written');
  assert(r.body.total >= 10, `expected a high score, got ${r.body.total}`);
  eq(r.body.level, 'high', 'high');
  return `NEWS2 ${r.total} (${r.level})`;
});

await check('the latest vitals carry the current score', async () => {
  const nurse = await as('nurse');
  const r = await nurse.get(`/api/encounters/${encId}/vitals`);
  eq(r.status, 200, 'latest');
  eq(r.body.latest.length, 6, 'six vitals present');
  assert(r.body.score.total >= 9, `score derived from the newest rows (got ${r.body.score.total})`);
  const spo2 = r.body.latest.find((v) => v.code === 'spo2');
  eq(spo2.value, 93, 'spo2 value');
  eq(spo2.unit, '%', 'unit kept');
  return `score ${r.body.score.total} from ${r.body.latest.length} observations`;
});

await check('an invalid vital is refused', async () => {
  const nurse = await as('nurse');
  const r = await nurse.post(`/api/encounters/${encId}/vitals`, { vitals: { hr: -5 } });
  eq(r.status, 400, 'negative refused');
  eq(r.body.error, 'invalid_vital', 'code');
  const empty = await nurse.post(`/api/encounters/${encId}/vitals`, { vitals: {} });
  eq(empty.status, 400, 'no vitals refused');
  return 'negative and empty both 400';
});

await check('fluid balance totals and nets', async () => {
  const nurse = await as('nurse');
  await nurse.post(`/api/encounters/${encId}/fluids`, { kind: 'intake', route: 'iv', amountMl: 500 });
  await nurse.post(`/api/encounters/${encId}/fluids`, { kind: 'intake', route: 'oral', amountMl: 250 });
  await nurse.post(`/api/encounters/${encId}/fluids`, { kind: 'output', route: 'urine', amountMl: 300 });
  const s = await nurse.get(`/api/encounters/${encId}/fluids`);
  eq(s.status, 200, 'summary');
  eq(s.body.intake_ml, 750, 'intake');
  eq(s.body.output_ml, 300, 'output');
  eq(s.body.balance_ml, 450, 'net balance');
  const bad = await nurse.post(`/api/encounters/${encId}/fluids`, { kind: 'intake', amountMl: 0 });
  eq(bad.status, 400, 'zero refused');
  return '+750 in, -300 out, +450 net';
});

await check('a nursing task is created, completed once, and cannot be completed twice', async () => {
  const nurse = await as('nurse');
  const t = await nurse.post(`/api/encounters/${encId}/tasks`, { kind: 'observation',
    description: 'Repeat observations in 1 hour', dueAt: '2026-11-29T20:00:00.000Z' });
  eq(t.status, 201, 'create');
  eq(t.body.status, 'pending', 'pending');
  const list = await nurse.get(`/api/encounters/${encId}/tasks?status=pending`);
  eq(list.body.length, 1, 'listed as pending');
  const done = await nurse.post(`/api/nursing-tasks/${t.body.id}/done`, {});
  eq(done.status, 200, 'complete');
  eq(done.body.status, 'done', 'done');
  assert(done.body.completed_at, 'completion timestamp');
  const twice = await nurse.post(`/api/nursing-tasks/${t.body.id}/done`, {});
  eq(twice.status, 409, 'second completion refused');
  eq(twice.body.error, 'not_pending', 'code');
  return `task ${t.body.id} pending -> done`;
});

await check('roles without nursing rights are refused', async () => {
  const lab = await as('lab');
  eq((await lab.post(`/api/encounters/${encId}/vitals`, { vitals: { hr: 80 } })).status, 403, 'lab cannot record vitals');
  eq((await lab.post(`/api/encounters/${encId}/tasks`, { description: 'x' })).status, 403, 'lab cannot create tasks');
  const reg = await as('registrar');
  eq((await reg.get(`/api/encounters/${encId}/vitals`)).status, 200, 'registrar may read vitals');
  return 'lab 403 on write, registrar may read';
});

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(56)} ${r.detail}`);
console.log(`\nNursing suite: ${results.length - failed}/${results.length} passed`);
await new Promise((r) => app.server.close(r));
await mock.close?.();
process.exit(failed ? 1 : 0);
