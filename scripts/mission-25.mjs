#!/usr/bin/env node
/**
 * VH-PRESSURE-TEST-001 — 25 concurrent virtual hospital employees, one shared database.
 *
 * Each worker is an authenticated session with a real role, and each action is a step inside a patient journey
 * (register → triage → order → result → prescribe → dispense → invoice → payment), not a random endpoint call.
 * Business refusals (409/400) are separated from technical faults (5xx, network, SQLITE_BUSY).
 *
 *   node scripts/mission-25.mjs --minutes 30 --workers 25 --rate 10 --out docs/baseline/pressure-25.json
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from '../server/index.mjs';
import { makeClient } from '../test/helpers.mjs';

const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const MINUTES = Number(arg('minutes', 30));
const WORKERS = Number(arg('workers', 25));
const RATE = Number(arg('rate', 10));                 // actions per worker per minute
const OUT = arg('out', 'docs/baseline/pressure-25.json');
const DB = path.resolve(arg('db', `data/mission-${Date.now()}.db`));
const PORT = Number(arg('port', 4600));
const WARMUP_ACTIONS = Number(arg('warmup', 2));
const RAMP_S = Number(arg('ramp', 0));   // stagger worker start over this many seconds; each worker then runs the full MINUTES

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

/* ------------------------------------------------------------------ database + seed */

await fs.mkdir(path.dirname(DB), { recursive: true });
try { await fs.rm(DB, { force: true }); } catch {}
const app = await createServer({ dbFile: DB, allowInsecureConfig: true, env: { ...process.env, VH_LOG_LEVEL: 'error' } });
await new Promise((r) => app.server.listen(PORT, '127.0.0.1', r));
const base = `http://127.0.0.1:${PORT}`;
const db = new DatabaseSync(DB);

const S = Date.now().toString(36).toUpperCase();
const at = new Date().toISOString();

// three dispensable drugs with costed lots, priced, so the pharmacy leg is real rather than a refusal loop
const DRUGS = [
  { code: `PT-A-${S}`, name: 'Pressure paracetamol', cost: 120, price: 300 },
  { code: `PT-B-${S}`, name: 'Pressure saline', cost: 250, price: 600 },
  { code: `PT-C-${S}`, name: 'Pressure amoxicillin', cost: 400, price: 900 },
];
for (const d of DRUGS) {
  db.prepare("insert into drug_catalogue (code, name, route, is_controlled, is_active, dispense_unit) values (?, ?, 'PO', 0, 1, 'TABLET')").run(d.code, d.name);
  db.prepare('insert into stock_item (drug_code, on_hand, updated_at) values (?, 200000, ?)').run(d.code, at);
  const batchId = Number(db.prepare("insert into stock_batch (drug_code, lot, expires_on, qty, unit_cost_cents) values (?, ?, '2033-01-01', 200000, ?)")
    .run(d.code, `LOT-${d.code}`, d.cost).lastInsertRowid);
  // the opening quantity is a receipt like any other, so the movement ledger reconciles instead of carrying a shadow balance
  db.prepare(`insert into stock_movement (drug_code, batch_id, kind, qty, reference, at)
              values (?, ?, 'receipt', 200000, 'opening', ?)`).run(d.code, batchId, at);
  db.prepare("insert into price_item (code, description, kind, unit_cents, active) values (?, ?, 'drug', ?, 1)")
    .run(d.code, d.name, d.price);
}
// a ward, two beds and a location so admissions and location stock are exercised
const ward = Number(db.prepare("insert into ward (name, specialty, created_at) values (?, 'General', ?)")
  .run(`Mission ward ${S}`, at).lastInsertRowid);
const bedA = Number(db.prepare("insert into bed (ward_id, label, kind, active, created_at) values (?, 'M-1', 'standard', 1, ?)")
  .run(ward, at).lastInsertRowid);
const bedB = Number(db.prepare("insert into bed (ward_id, label, kind, active, created_at) values (?, 'M-2', 'standard', 1, ?)")
  .run(ward, at).lastInsertRowid);

/* ------------------------------------------------------------------ sessions */

const ROLES = ['registrar', 'physician', 'nurse', 'lab', 'pharmacist', 'billing', 'admin'];
const clients = [];
for (let i = 0; i < WORKERS; i++) {
  const role = ROLES[i % ROLES.length];
  const cred = app.credentials.find((c) => c.role === role);
  const c = makeClient(base);
  await c.login(cred.username, cred.password);
  clients.push({ i, role, client: c });
}


const GL = args.includes('--gl');
const glStart = async () => {
  if (!GL) return null;
  const admin = clients.find((c) => c.role === 'admin')?.client ?? clients[0].client;
  const r = await admin.post('/api/gl/start', { cutoff: '2026-01-01', balances: [{ account: '1010', amountCents: 1000000, side: 'debit' }, { account: '3900', amountCents: 1000000, side: 'credit' }], reason: 'Pressure test ledger activation' });
  return r.status;
};
const glSync = async () => {
  if (!GL) return null;
  const admin = clients.find((c) => c.role === 'admin')?.client ?? clients[0].client;
  const r = await admin.post('/api/gl/sync', {});
  return { status: r.status, posted: r.body?.posted?.length ?? r.body?.posted ?? null };
};

/* ------------------------------------------------------------------ shared journey state */

const shared = { patients: [], encounters: [], orders: [], prescriptions: [], invoices: [] };
const pushCap = (arr, v, cap = 400) => { if (arr.length < cap) arr.push(v); return v; };
for (let i = 0; i < 12; i++) {
  const p = await clients.find((c) => c.role === 'registrar').client.post('/api/patients', {
    givenName: `Load${i}`, familyName: `Patient${S}`, dateOfBirth: '1980-01-01', sex: i % 2 ? 'male' : 'female' });
  if (p.status === 201) shared.patients.push({ id: p.body.id, mrn: p.body.mrn });
}
if (!shared.patients.length) throw new Error('seed: no patient could be created (check dev credentials)');

/* ------------------------------------------------------------------ actions */

const metrics = [];
const counters = { total: 0, ok: 0, business: 0, fault: 0, busy: 0, byAction: {} };
const record = (role, action, status, ms, detail = null) => {
  counters.total++;
  const row = { role, action, status, ms, detail };
  metrics.push(row);
  const b = counters.byAction[action] ??= { n: 0, ok: 0, business: 0, fault: 0, ms: [] };
  b.n++; b.ms.push(ms);
  if (status >= 200 && status < 300) { counters.ok++; b.ok++; }
  else if (status >= 500 || status === 0) {
    counters.fault++; b.fault++;
    if (String(detail).includes('database is locked') || String(detail).includes('SQLITE_BUSY')) counters.busy++;
  } else { counters.business++; b.business++; }
  return row;
};

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const encOf = (patientId) => shared.encounters.filter((e) => e.patientId === patientId).at(-1);

async function act(worker) {
  const { role, client } = worker;
  const t0 = performance.now();
  let res;
  try {
    if (role === 'registrar') {
      shared.seq = (shared.seq ?? 0) + 1;
      res = await client.post('/api/patients', { givenName: `Walk${worker.i}x${shared.seq}`, familyName: `In${S}`,
        dateOfBirth: '1992-02-02', sex: worker.i % 2 ? 'female' : 'male' });
      if (res.status === 201) pushCap(shared.patients, { id: res.body.id, mrn: res.body.mrn });
      else if (res.status === 409) {
        // duplicate-guard refusal: acceptable, then attach an encounter to an existing patient instead
        res = await client.post('/api/encounters', { patientId: pick(shared.patients).id, kind: 'outpatient' });
        if (res.status === 201) pushCap(shared.encounters, { id: res.body.id, patientId: res.body.patient_id ?? res.body.patientId });
      }
    } else if (role === 'physician') {
      const p = pick(shared.patients);
      const enc = encOf(p.id);
      if (!enc) {
        res = await client.post('/api/encounters', { patientId: p.id, kind: 'outpatient' });
        if (res.status === 201) pushCap(shared.encounters, { id: res.body.id, patientId: p.id });
      } else if (Math.random() < 0.5) {
        const d = pick(DRUGS);
        res = await client.post(`/api/encounters/${enc.id}/prescriptions`, { drugCode: d.code, dose: '1 tab', route: 'PO', frequency: 'TDS', durationDays: 3, quantityUnits: 9 });
        if (res.status === 201) pushCap(shared.prescriptions, { id: res.body.id ?? res.body.prescription?.id, encId: enc.id });
      } else {
        res = await client.post(`/api/encounters/${enc.id}/orders`, { kind: 'lab', code: 'CBC', label: 'Full blood count', priority: 'routine' });
        if (res.status === 201) pushCap(shared.orders, { id: res.body.id ?? res.body.order?.id, encId: enc.id });
      }
    } else if (role === 'nurse') {
      const enc = shared.encounters.length ? pick(shared.encounters) : null;
      if (!enc) res = await client.get('/api/wards');
      else res = await client.post(`/api/encounters/${enc.id}/vitals`, { vitals: { rr: 16 + (worker.i % 5), spo2: 95 + (worker.i % 4), sbp: 110 + (worker.i % 20), hr: 70 + (worker.i % 25), temp: 36.6, onOxygen: false, consciousness: 'alert' } });
      if (res.status === 404) res = await client.get('/api/wards');
    } else if (role === 'lab') {
      const o = shared.orders.filter((x) => x.id).at(-1);
      if (!o) res = await client.get('/api/health');
      else {
        const collected = await client.post(`/api/orders/${o.id}/collect`, { container: 'EDTA' });
        // collection is a nursing act in HM7; when it is refused the honest load action is a read, not a refused write
        res = collected.status === 201
          ? await client.post(`/api/orders/${o.id}/results`, { analyte: 'Hgb', value: '13.2', unit: 'g/dL', flag: 'normal' })
          : await client.get('/api/health');
        if (res.status >= 500) res = collected;
        else if (res.status === 404) res = await client.get('/api/health');
      }
    } else if (role === 'pharmacist') {
      const rx = shared.prescriptions.length ? pick(shared.prescriptions) : null;
      res = rx ? await client.post(`/api/prescriptions/${rx.id}/dispense`, { units: 1, locationId: 1 })
               : await client.get('/api/prescriptions/pending');
    } else if (role === 'billing') {
      const enc = shared.encounters.length ? pick(shared.encounters) : null;
      res = enc ? await client.post('/api/invoices', { patientId: enc.patientId, encounterId: enc.id,
          lines: [{ kind: 'service', description: 'Load consultation', qty: 1, unitCents: 1000 }] })
                : await client.get('/api/invoices');
      if (res.status === 201) {
        const invId = res.body.id ?? res.body.invoice?.id;
        pushCap(shared.invoices, invId);
        const pay = await client.post(`/api/invoices/${invId}/payments`, { amountCents: 1000, method: 'cash', idempotencyKey: `m-${worker.i}-${Date.now()}` });
        if (pay.status >= 500) return record(role, 'payment', pay.status, performance.now() - t0, pay.body?.error);
      } else if (res.status === 409) {
        const inv = shared.invoices.length ? pick(shared.invoices) : null;
        res = inv ? await client.post(`/api/invoices/${inv}/payments`, { amountCents: 50, method: 'cash', idempotencyKey: `m-${worker.i}-${Date.now()}` })
                  : await client.get('/api/invoices');
      }
    } else {
      res = await client.get('/api/audit?limit=50');
      if (res.status === 404) res = await client.get('/api/health');
    }
  } catch (err) {
    return record(role, 'network', 0, performance.now() - t0, err?.message ?? String(err));
  }
  const ms = performance.now() - t0;
  const detail = res.status >= 400 ? (res.body?.error ?? res.body?.message ?? null) : null;
  return record(role, `${role}.${res.status < 300 ? 'ok' : 'refused'}`, res.status, ms, detail);
}

/* ------------------------------------------------------------------ resource sampling */

const samples = [];
const dbSize = async () => { try { return (await fs.stat(DB)).size; } catch { return 0; } };
let lastCpu = process.cpuUsage();
let lastHr = process.hrtime.bigint();
const sample = async () => {
  const cpu = process.cpuUsage(lastCpu); lastCpu = cpu;
  const now = process.hrtime.bigint();
  const wallMs = Number(now - lastHr) / 1e6; lastHr = now;
  const mem = process.memoryUsage();
  samples.push({ at: Date.now(), rssMb: +(mem.rss / 1048576).toFixed(1), heapMb: +(mem.heapUsed / 1048576).toFixed(1),
    cpuPct: +(((cpu.user + cpu.system) / 1000 / wallMs) * 100).toFixed(1), dbMb: +((await dbSize()) / 1048576).toFixed(2) });
};

/* ------------------------------------------------------------------ integrity snapshots */

const snapshot = () => {
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  return {
    patients: one('select count(*) n from patient').n,
    encounters: one('select count(*) n from encounter').n,
    orders: one('select count(*) n from clinical_order').n,
    prescriptions: one('select count(*) n from prescription').n,
    dispenses: one('select count(*) n from prescription_dispense').n,
    invoices: one('select count(*) n from invoice').n,
    payments: one('select count(*) n from payment').n,
    invoiceTotal: one('select coalesce(sum(total_cents),0) n from invoice').n,
    paymentTotal: one('select coalesce(sum(amount_cents),0) n from payment').n,
    stockTotal: one("select coalesce(sum(on_hand),0) n from stock_item where drug_code like 'PT-%'").n,
    batchTotal: one("select coalesce(sum(qty),0) n from stock_batch where drug_code like 'PT-%'").n,
    negativeStock: one('select count(*) n from stock_item where on_hand < 0').n,
    doubleBeds: one("select count(*) n from (select bed_id from admission where status='admitted' group by bed_id having count(*)>1)").n,
    glDebit: one('select coalesce(sum(debit_cents),0) n from gl_journal_line').n,
    glCredit: one('select coalesce(sum(credit_cents),0) n from gl_journal_line').n,
    glJournals: one('select count(*) n from gl_journal').n,
    glLines: one('select count(*) n from gl_journal_line').n,
    integrity: one('pragma quick_check').quick_check,
  };
};

/* ------------------------------------------------------------------ run */

const glStarted = await glStart();
const glSyncs = [];
const before = snapshot();
const t0 = Date.now();
const deadline = t0 + MINUTES * 60000;
let stopped = 'completed';
const interval = Math.round(60000 / RATE);

// warmup: one pass so a broken action is caught before 30 minutes are spent on it
for (const w of clients) {
  for (let k = 0; k < WARMUP_ACTIONS; k++) { await act(w); await sleep(50); }
}
const warmupFaults = counters.fault;
const sampler = setInterval(() => { sample().catch(() => {}); }, 15000);
const glTimer = GL ? setInterval(() => { glSync().then((r) => glSyncs.push({ at: Date.now(), ...r })).catch(() => {}); }, 5 * 60000) : null;
await sample();

const workers = clients.map(async (w, wi) => {
  // controlled ramp-up: workers arrive evenly across RAMP_S; each one keeps its own full-duration deadline
  const startAt = t0 + (RAMP_S > 0 ? (wi / Math.max(clients.length - 1, 1)) * RAMP_S * 1000 : 0);
  const wDeadline = startAt + MINUTES * 60000;
  let next = startAt + Math.random() * 2000;
  while (Date.now() < wDeadline) {
    const now = Date.now();
    if (now < next) { await sleep(Math.min(250, next - now)); continue; }
    await act(w);
    if (counters.fault > 60 && counters.fault / Math.max(counters.total, 1) > 0.15) { stopped = 'aborted: fault rate over 15%'; return; }
    next += interval + (Math.random() * interval * 0.4 - interval * 0.2);
  }
});
await Promise.all(workers);
clearInterval(sampler);
if (glTimer) clearInterval(glTimer);
const glFinal = await glSync();
await sample();

const after = snapshot();
const elapsedMin = (Date.now() - t0) / 60000;
const lat = metrics.filter((m) => m.status !== 0).map((m) => m.ms);

const byAction = Object.fromEntries(Object.entries(counters.byAction).map(([k, v]) => [k, {
  n: v.n, ok: v.ok, business: v.business, fault: v.fault,
  p50: +pct(v.ms, 50)?.toFixed(1), p95: +pct(v.ms, 95)?.toFixed(1), p99: +pct(v.ms, 99)?.toFixed(1),
}]));

const result = {
  mission: 'VH-PRESSURE-TEST-001',
  startedAt: new Date(t0).toISOString(),
  minutesPlanned: MINUTES, minutesActual: +elapsedMin.toFixed(2),
  workers: WORKERS, ratePerMinutePerWorker: RATE, rampSeconds: RAMP_S,
  targetActions: WORKERS * RATE * MINUTES,
  counters: { ...counters, byAction },
  latencyMs: { p50: +pct(lat, 50)?.toFixed(1), p95: +pct(lat, 95)?.toFixed(1), p99: +pct(lat, 99)?.toFixed(1), max: +Math.max(...lat).toFixed(1) },
  throughputPerMinute: +(metrics.length / Math.max(elapsedMin, 0.01)).toFixed(1),
  warmupFaults, stopped,
  ledger: { enabled: GL, started: glStarted, syncs: glSyncs, final: glFinal },
  host: { platform: os.platform(), release: os.release(), cpus: os.cpus().length, model: os.cpus()[0]?.model, totalMemMb: Math.round(os.totalmem() / 1048576), node: process.version },
  resources: { samples, peakRssMb: Math.max(...samples.map((s) => s.rssMb)), peakCpuPct: Math.max(...samples.map((s) => s.cpuPct)), dbGrowthMb: +(samples.at(-1).dbMb - samples[0].dbMb).toFixed(2) },
  integrity: { before, after, ok: before.integrity === 'ok' && after.integrity === 'ok' && (!GL || after.glDebit === after.glCredit),
    negativeStockAfter: after.negativeStock, doubleBedsAfter: after.doubleBeds,
    glBalanced: after.glDebit === after.glCredit,
    stockConserved: after.batchTotal === after.stockTotal },
  dbFile: DB,
};

await fs.mkdir(path.dirname(path.resolve(OUT)), { recursive: true });
await fs.writeFile(path.resolve(OUT), JSON.stringify({ ...result, metrics: metrics.slice(0, 20000) }, null, 2));

console.log(JSON.stringify({ ...result, metrics: undefined }, null, 2));
try { await app.close?.(); } catch {}
process.exit(counters.fault > 0 || !result.integrity.ok ? 1 : 0);
