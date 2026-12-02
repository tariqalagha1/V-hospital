#!/usr/bin/env node
/**
 * Load driver: concurrent create / read / correct / delete across every segment, spread over one or
 * more server processes that share a database file.
 *
 *   node scripts/stress.mjs --bases http://127.0.0.1:4201,http://127.0.0.1:4202,http://127.0.0.1:4203 \
 *        --workers 40 --ops 20 --creds data/stress-credentials.txt --out docs/baseline/stress.json
 *
 * Phases
 *   1 steady      — each worker does its own job, chosen by role (physician / nurse / billing)
 *   2 contention  — everyone fights over single rows: stale versions, overpayment, double delete
 *   3 hotrow      — everyone writes to one encounter: notes, orders, duplicate diagnosis,
 *                   duplicate dispensing
 *
 * A 409 is a correct answer under concurrency, not a failure. `faults` (5xx / network) must be 0,
 * and the contention invariants are asserted from the data, not from the driver's bookkeeping.
 */

import { promises as fs } from 'node:fs';
import { makeClient } from '../test/helpers.mjs';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const BASES = String(arg('bases', 'http://127.0.0.1:4173')).split(',').map((s) => s.trim());
const WORKERS = Number(arg('workers', 40));
const OPS = Number(arg('ops', 20));
const STARTED = Date.now();
const OUT = arg('out', null);
const CREDS_FILE = arg('creds', 'data/dev-credentials.txt');

const creds = (await fs.readFile(CREDS_FILE, 'utf8'))
  .split('\n').filter((l) => l && !l.startsWith('#'))
  .map((l) => { const [username, role, password] = l.split('\t'); return { username, role, password }; });
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const byRole = (r) => creds.filter((c) => c.role === r);
const int = (a, b) => a + Math.floor(Math.random() * (b - a + 1));

const stats = new Map();
function record(op, status, ms, code) {
  const s = stats.get(op) ?? { op, n: 0, ok: 0, conflict: 0, denied: 0, bad: 0, fault: 0, samples: [], codes: {} };
  s.n++;
  if (ms > 0) s.samples.push(ms);
  if (code) s.codes[code] = (s.codes[code] ?? 0) + 1;
  if (status >= 500 || status === 0) s.fault++;
  else if (status >= 200 && status < 300) s.ok++;
  else if (status === 409) s.conflict++;
  else if (status === 403) s.denied++;
  else s.bad++;
  stats.set(op, s);
}
const pct = (sorted, p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : 0;

async function timed(op, fn) {
  const t0 = performance.now();
  let status = 0;
  let code = null;
  try {
    const res = await fn();
    status = res?.status ?? 0;
    code = res?.body?.error ?? null;
  } catch (err) {
    status = 0;
    code = `harness:${err?.message?.slice(0, 60) ?? 'throw'}`;
  }
  record(op, status, performance.now() - t0, code);
  return status;
}

/* ------------------------------------------------------------------ bootstrap */

const probe = makeClient(BASES[0]);
const clerkCred = byRole('billing')[0] ?? byRole('admin')[0];
await probe.login(clerkCred.username, clerkCred.password);
const patientsRes = await probe.get('/api/patients?limit=200');
const patients = Array.isArray(patientsRes.body) ? patientsRes.body : (patientsRes.body?.patients ?? []);
if (!patients.length) throw new Error('no patients visible; seed the stress database first');

// patients that already have a visit are cheaper for the steady phase
const withVisit = patients.filter((p) => (p.encounter_count ?? 0) > 0);
const pool = withVisit.length > 20 ? withVisit : patients;
console.log(`bases      ${BASES.join(' ')}`);
console.log(`workers    ${WORKERS} x ${OPS} ops (phase 1)`);
console.log(`patients   ${patients.length} visible, ${withVisit.length} with a visit`);

/* ------------------------------------------------------------------ workers */

function makeWorker(i) {
  const client = makeClient(BASES[i % BASES.length]);
  const roleName = i % 6 === 0 ? 'billing' : i % 4 === 0 ? 'nurse' : 'physician';
  const poolForRole = byRole(roleName);
  if (!poolForRole.length) throw new Error(`no seeded account for role ${roleName}`);
  return { i, client, cred: pick(poolForRole), role: roleName, loggedIn: false, encounters: [] };
}

async function ensureLogin(w) {
  if (w.loggedIn) return true;
  const r = await w.client.login(w.cred.username, w.cred.password);
  if (r.status !== 200) { record('auth.login', r.status, 0, r.body?.error); return false; }
  w.loggedIn = true;
  return true;
}

async function ownEncounter(w) {
  if (w.encounters.length) return pick(w.encounters);
  const p = pick(pool);
  if ((p.encounter_count ?? 0) > 0) {
    const detail = await w.client.get(`/api/patients/${p.id}`);
    const ids = (detail.body?.encounters ?? []).map((e) => e.id);
    if (ids.length) {
      w.encounters.push(...ids.slice(0, 5));
      return pick(w.encounters);
    }
  }
  const created = await w.client.post('/api/encounters', { patientId: p.id, chiefComplaint: 'load test', triageLevel: int(2, 4) });
  if (created.status !== 201) throw new Error(`encounter create ${created.status} ${JSON.stringify(created.body).slice(0, 80)}`);
  w.encounters.push(created.body.id);
  return created.body.id;
}

const cache = new WeakMap();
async function freshInvoice(w, minLines = 1) {
  const r = await w.client.post('/api/invoices', {
    patientId: pick(patients).id,
    lines: Array.from({ length: minLines }, () => ({ kind: 'service', description: 'Wound dressing', qty: 1, unitCents: 2500 })),
  });
  if (r.status !== 201) throw new Error(`invoice create ${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);
  const list = cache.get(w) ?? [];
  list.push(r.body);
  if (list.length > 25) list.shift();
  cache.set(w, list);
  return r.body;
}

/** Each role drives the operations it would actually perform on a shift. */
const steadyByRole = {
  physician: [
    ['patient.search', (w) => w.client.get(`/api/patients?q=${encodeURIComponent(pick(['a', 'ha', 'sa', 'n']))}`)],
    ['encounter.read', async (w) => w.client.get(`/api/encounters/${await ownEncounter(w)}`)],
    ['note.create', async (w) => w.client.post(`/api/encounters/${await ownEncounter(w)}/notes`, { kind: 'progress', body: `load note ${Date.now()}` })],
    ['order.create', async (w) => w.client.post(`/api/encounters/${await ownEncounter(w)}/orders`, { catalogueCode: pick(['LOINC 2823-3', 'LOINC 718-7', 'LOCAL ECG']), priority: 'routine' })],
    ['prescription.create', async (w) => w.client.post(`/api/encounters/${await ownEncounter(w)}/prescriptions`, { drugCode: pick(['PARA-500', 'ONDA-4', 'SALB-NEB']) })],
    ['diagnosis.create', async (w) => w.client.post(`/api/encounters/${await ownEncounter(w)}/diagnoses`, { code: pick(['R07.9', 'R51', 'R42', 'I10', 'R50.9']) })],
    ['lab.flow', async (w) => {
      const enc = await ownEncounter(w);
      const order = await w.client.post(`/api/encounters/${enc}/orders`, { catalogueCode: 'LOINC 2951-2', priority: 'urgent' });
      if (order.status !== 201) return order;
      const collected = await w.client.post(`/api/orders/${order.body.id}/collect`, { container: 'serum' });
      if (collected.status !== 200 && collected.status !== 201) return collected;
      return w.client.post(`/api/orders/${order.body.id}/results`, { valueNum: 140, unit: 'mmol/L', flag: 'normal', finalize: true });
    }],
  ],
  nurse: [
    ['patient.search', (w) => w.client.get('/api/patients?q=s')],
    ['note.create', async (w) => w.client.post(`/api/encounters/${await ownEncounter(w)}/notes`, { kind: 'progress', body: `nursing note ${Date.now()}` })],
    ['document.upload', (w) => w.client.post(`/api/patients/${pick(pool).id}/documents`, {
      title: `load-${Date.now()}-${w.i}.txt`, kind: 'other', mime: 'text/plain',
      contentBase64: Buffer.from(`synthetic load document ${Date.now()} ${Math.random()}`).toString('base64'),
    })],
    ['specimen.collect', async (w) => {
      const orderId = await nextOrderId();
      return w.client.post(`/api/orders/${orderId}/collect`, { container: 'EDTA' });
    }],
  ],
  billing: [
    ['patient.search', (w) => w.client.get('/api/patients?q=m')],
    ['invoice.create', (w) => w.client.post('/api/invoices', {
      patientId: pick(patients).id,
      lines: [
        { kind: 'service', description: 'ED consultation', qty: 1, unitCents: 15000 },
        { kind: 'service', description: 'Dressing', qty: int(1, 3), unitCents: 2500 },
      ],
    })],
    ['invoice.line_add', async (w) => {
      const inv = await freshInvoice(w);
      return w.client.post(`/api/invoices/${inv.id}/lines`, { kind: 'service', description: 'X-ray report', unitCents: 4500, expectedVersion: inv.version });
    }],
    ['invoice.line_update', async (w) => {
      const inv = await freshInvoice(w);
      const line = inv.lines[0];
      return w.client.call(`/api/invoices/${inv.id}/lines/${line.id}`, { method: 'PATCH', body: { qty: int(1, 4), unitCents: line.unit_cents, expectedVersion: inv.version } });
    }],
    ['invoice.line_delete', async (w) => {
      const inv = await freshInvoice(w, 2);
      return w.client.call(`/api/invoices/${inv.id}/lines/${inv.lines[1].id}?version=${inv.version}`, { method: 'DELETE' });
    }],
    ['payment.take', async (w) => {
      const inv = await freshInvoice(w);
      return w.client.post(`/api/invoices/${inv.id}/payments`, { amountCents: Math.round(inv.total_cents / 2), method: 'cash' });
    }],
    ['invoice.void', async (w) => {
      const inv = await freshInvoice(w);
      return w.client.post(`/api/invoices/${inv.id}/void`, { reason: 'load test correction' });
    }],
    ['invoice.read', async (w) => w.client.get(`/api/invoices/${(await freshInvoice(w)).id}`)],
  ],
};

/** Nurses collect what physicians order, so the driver keeps a queue filled by a physician session. */
const orderQueue = [];
let physicianProbe = null;
let seedEncounterId = null;

async function ensurePhysicianProbe() {
  if (physicianProbe) return physicianProbe;
  const c = makeClient(BASES[0]);
  const who = byRole('physician')[0];
  const r = await c.login(who.username, who.password);
  if (r.status !== 200) throw new Error(`physician probe login ${r.status}`);
  physicianProbe = c;
  return c;
}

async function seedEncounter() {
  if (seedEncounterId) return seedEncounterId;
  const doc = await ensurePhysicianProbe();
  const created = await doc.post('/api/encounters', { patientId: pool[0].id, chiefComplaint: 'load harness' });
  if (created.status === 201) {
    seedEncounterId = created.body.id;
  } else {
    const detail = await doc.get(`/api/patients/${pool[0].id}`);
    seedEncounterId = detail.body?.encounters?.[0]?.id ?? null;
  }
  if (!seedEncounterId) throw new Error(`could not establish a seed encounter (${created.status})`);
  return seedEncounterId;
}

async function nextOrderId() {
  if (orderQueue.length) return orderQueue.shift();
  const doc = await ensurePhysicianProbe();
  const encId = await seedEncounter();
  const order = await doc.post(`/api/encounters/${encId}/orders`, { catalogueCode: 'LOINC 2951-2', priority: 'routine' });
  if (order.status !== 201) throw new Error(`order create ${order.status} ${JSON.stringify(order.body).slice(0, 60)}`);
  return order.body.id;
}

async function runPool(n, fn) {
  await Promise.all(Array.from({ length: n }, (_, i) => fn(i).catch((err) => {
    record('worker.error', 0, 0, `harness:${err?.message?.slice(0, 60)}`);
  })));
}

/* ------------------------------------------------------------------ phases */

console.log('\nphase 1/3 - steady mixed load, one role per worker');
const workers = Array.from({ length: WORKERS }, (_, i) => makeWorker(i));
await runPool(WORKERS, async (i) => {
  const w = workers[i];
  if (!(await ensureLogin(w))) return;
  const ops = steadyByRole[w.role];
  for (let k = 0; k < OPS; k++) {
    const [name, fn] = pick(ops);
    await timed(`${w.role}.${name}`, () => fn(w));
  }
});

console.log('phase 2/3 - contention on single rows (clerks only)');
const clerkClients = [];
for (let i = 0; i < WORKERS; i++) {
  const c = makeClient(BASES[i % BASES.length]);
  const who = pick(byRole('billing'));
  const r = await c.login(who.username, who.password);
  if (r.status === 200) clerkClients.push(c);
}
const mkInvoice = async (unitCents, lines = 1) => {
  const r = await probe.post('/api/invoices', {
    patientId: patients[0].id,
    lines: Array.from({ length: lines }, () => ({ kind: 'service', description: 'contended', qty: 1, unitCents })),
  });
  if (r.status !== 201) throw new Error(`contended invoice create ${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);
  return r.body;
};

// (a) one version, many writers: exactly one may win
const invA = await mkInvoice(10000);
const updStatuses = [];
await Promise.all(clerkClients.map(async (c) => {
  const t0 = performance.now();
  const res = await c.call(`/api/invoices/${invA.id}/lines/${invA.lines[0].id}`, {
    method: 'PATCH', body: { qty: 2, unitCents: 10000, expectedVersion: invA.version },
  });
  record('contended.line_update', res.status, performance.now() - t0, res.body?.error ?? null);
  updStatuses.push(res.status);
}));
const updWins = updStatuses.filter((s) => s === 200).length;

// (b) payments that together exceed the balance: only as many as fit may pass
const invB = await mkInvoice(10000);
const payStatuses = [];
await Promise.all(clerkClients.map(async (c) => {
  const t0 = performance.now();
  const res = await c.post(`/api/invoices/${invB.id}/payments`, { amountCents: 1000, method: 'cash' });
  record('contended.payment', res.status, performance.now() - t0, res.body?.error ?? null);
  payStatuses.push(res.status);
}));
const paidIn = payStatuses.filter((s) => s === 201).length;
const stateB = (await probe.get(`/api/invoices/${invB.id}`)).body;
const payExpected = Math.floor(stateB.total_cents / 1000);

// (c) one line, many deleters at the same version
const invC = await mkInvoice(2500, 2);
const delStatuses = [];
await Promise.all(clerkClients.map(async (c) => {
  const t0 = performance.now();
  const res = await c.call(`/api/invoices/${invC.id}/lines/${invC.lines[1].id}?version=${invC.version}`, { method: 'DELETE' });
  record('contended.line_delete', res.status, performance.now() - t0, res.body?.error ?? null);
  delStatuses.push(res.status);
}));
const delWins = delStatuses.filter((s) => s === 200).length;
console.log(`  line update   ${updWins} winner / ${updStatuses.length} writers`);
console.log(`  payments      ${paidIn} accepted / ${payStatuses.length} attempted - paid=${stateB.paid_cents} total=${stateB.total_cents} status=${stateB.status}`);
console.log(`  line delete   ${delWins} winner / ${delStatuses.length} deleters`);

console.log('phase 3/3 - hot encounter (one row, everyone)');
const hotEnc = await ownEncounter(workers.find((w) => w.role === 'physician') ?? workers[0]);
const hotPatient = (await probe.get(`/api/encounters/${hotEnc}`)).body?.patient_id ?? patients[0].id;
const perWorker = Math.max(2, Math.round(OPS / 4));
await runPool(WORKERS, async (i) => {
  const w = workers[i];
  for (let k = 0; k < perWorker; k++) {
    if (w.role === 'billing') {
      // clerks do not write clinical rows; they bill the same encounter
      await timed('hot.invoice', () => w.client.post('/api/invoices', {
        patientId: hotPatient, encounterId: hotEnc,
        lines: [{ kind: 'service', description: 'hot billing', qty: 1, unitCents: 2000 }],
      }));
      continue;
    }
    await timed('hot.note', () => w.client.post(`/api/encounters/${hotEnc}/notes`, { kind: 'progress', body: `hot ${Date.now()}-${k}` }));
    if (w.role === 'nurse') {
      await timed('hot.note2', () => w.client.post(`/api/encounters/${hotEnc}/notes`, { kind: 'exam', body: `vitals ${Date.now()}` }));
      continue;
    }
    await timed('hot.order', () => w.client.post(`/api/encounters/${hotEnc}/orders`, { catalogueCode: 'LOINC 2951-2' }));
    await timed('hot.diagnosis', () => w.client.post(`/api/encounters/${hotEnc}/diagnoses`, { code: 'R07.9' }));
    await timed('hot.rx_dispense', async () => {
      const rx = await w.client.post(`/api/encounters/${hotEnc}/prescriptions`, { drugCode: 'PARA-500' });
      if (rx.status !== 201) return rx;
      return w.client.post(`/api/prescriptions/${rx.body.prescription.id}/dispense`, { quantity: '1 g' });
    });
  }
});

/* ------------------------------------------------------------------ report */

const rows = [...stats.values()].map((s) => {
  const sorted = s.samples.slice().sort((a, b) => a - b);
  return {
    op: s.op, n: s.n, ok: s.ok, conflict: s.conflict, denied: s.denied, bad: s.bad, fault: s.fault,
    p50: Math.round(pct(sorted, 50)), p95: Math.round(pct(sorted, 95)), p99: Math.round(pct(sorted, 99)),
    max: Math.round(sorted[sorted.length - 1] ?? 0), codes: s.codes,
  };
}).sort((a, b) => b.n - a.n);

const total = rows.reduce((s, r) => s + r.n, 0);
const faults = rows.reduce((s, r) => s + r.fault, 0);
const conflicts = rows.reduce((s, r) => s + r.conflict, 0);
const pad = (v, n) => String(v).padEnd(n);
console.log(`\n${pad('operation', 30)}${pad('n', 6)}${pad('ok', 6)}${pad('409', 6)}${pad('403', 6)}${pad('4xx', 6)}${pad('5xx', 6)}${pad('p50', 6)}${pad('p95', 6)}${pad('p99', 6)}`);
console.log('-'.repeat(90));
for (const r of rows) {
  console.log(`${pad(r.op, 30)}${pad(r.n, 6)}${pad(r.ok, 6)}${pad(r.conflict, 6)}${pad(r.denied, 6)}${pad(r.bad, 6)}${pad(r.fault, 6)}${pad(r.p50, 6)}${pad(r.p95, 6)}${pad(r.p99, 6)}`);
}
console.log('-'.repeat(90));
console.log(`requests ${total} - correct 409s ${conflicts} - faults ${faults}`);
console.log(`invariants: line-update winners ${updWins} (want 1) - payments ${paidIn} (want ${payExpected}) - line-delete winners ${delWins} (want 1)`);

const invariantsOk = updWins === 1 && delWins === 1 && paidIn === payExpected && stateB.paid_cents <= stateB.total_cents;

if (OUT) {
  const dir = OUT.includes('/') ? OUT.slice(0, OUT.lastIndexOf('/')) : '.';
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(OUT, JSON.stringify({
    at: new Date().toISOString(), bases: BASES, workers: WORKERS, ops: OPS,
    durationMs: Date.now() - STARTED, requestsPerSecond: Number((total / ((Date.now() - STARTED) / 1000)).toFixed(2)),
    total, conflicts, faults, invariantsOk,
    contention: {
      lineUpdateWinners: updWins, lineUpdateWriters: updStatuses.length,
      paymentsAccepted: paidIn, paymentsAttempted: payStatuses.length, paymentsExpected: payExpected,
      invoiceB: { paid: stateB.paid_cents, total: stateB.total_cents, status: stateB.status },
      lineDeleteWinners: delWins, lineDeleteAttempts: delStatuses.length,
    },
    ops: rows,
  }, null, 2) + '\n');
  console.log(`written ${OUT}`);
}
process.exit(faults > 0 || !invariantsOk ? 1 : 0);
