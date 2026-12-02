/**
 * Orders → specimen → result loop, with the role matrix and the state machine.
 *   node test/orders-test.mjs
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/index.mjs';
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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-orders-'));
const dbFile = path.join(tmp, 'vh.db');
const mock = await startMock();
const vault = new KeyVault({ path: path.join(tmp, 'v.vault'), passphrase: 'test-pass' });
await vault.init();
const ai = {
  agent: new VHAgent({ vault, defaultProvider: 'openai', baseUrls: { openai: `${mock.url}/openai` } }),
  vault, config: { provider: 'openai', model: null, baseUrls: { openai: `${mock.url}/openai` } }, model: null,
};
const app = await createServer({ dbFile, ai, allowInsecureConfig: true });
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}`;

const clients = new Map();
async function as(role) {
  if (clients.has(role)) return clients.get(role);
  const c = app.credentials.find((x) => x.role === role);
  assert(c, `no seeded ${role} account`);
  const client = makeClient(base);
  const res = await client.login(c.username, c.password);
  eq(res.status, 200, `${role} sign-in`);
  clients.set(role, client);
  return client;
}

const physician = await as('physician');
const nurse = await as('nurse');
const lab = await as('lab');
const registrar = await as('registrar');

let orderId = null;
let draftResultId = null;

await check('seeded encounter exposes its orders, specimens and results', async () => {
  const enc = (await physician.get('/api/encounters/1')).body;
  assert(Array.isArray(enc.orders) && enc.orders.length >= 2, `orders ${enc.orders?.length}`);
  const trop = enc.orders.find((o) => /Troponin/i.test(o.label));
  assert(trop, 'seeded troponin order missing');
  eq(trop.status, 'resulted', 'troponin status');
  eq(trop.results.length, 1, 'troponin results');
  eq(trop.results[0].flag, 'high', 'troponin flag');
  assert(trop.specimens.length === 1 && /^ACC-\d{8}-\d{4,5}$/.test(trop.specimens[0].accession), 'specimen accession malformed');
  return `${enc.orders.length} orders, troponin ${trop.results[0].value_num} ${trop.results[0].unit} (${trop.results[0].flag})`;
});

await check('registrar cannot order anything', async () => {
  const r = await registrar.post('/api/encounters/1/orders', { kind: 'lab', code: 'LOINC 1234-5', label: 'Sodium' });
  eq(r.status, 403, 'status');
  eq(r.body.error, 'forbidden', 'error code');
  return '403';
});

await check('physician places a lab order', async () => {
  const r = await physician.post('/api/encounters/2/orders', {
    kind: 'lab', code: 'LOINC 2823-3', label: 'Potassium', priority: 'urgent', clinicalNote: 'COPD exacerbation workup',
  });
  eq(r.status, 201, 'status');
  eq(r.body.status, 'ordered', 'initial status');
  eq(r.body.priority, 'urgent', 'priority');
  orderId = r.body.id;
  return `order #${orderId}`;
});

await check('an invalid order is rejected', async () => {
  eq((await physician.post('/api/encounters/2/orders', { kind: 'nonsense', code: 'X', label: 'Y' })).status, 400, 'bad kind');
  eq((await physician.post('/api/encounters/2/orders', { kind: 'lab', code: '', label: '' })).status, 400, 'missing fields');
  return '400s';
});

await check('lab cannot result a specimen that was never collected', async () => {
  const r = await lab.post(`/api/orders/${orderId}/results`, { valueNum: 5.1, unit: 'mmol/L', finalize: true });
  eq(r.status, 409, 'status');
  eq(r.body.error, 'not_collected', 'error code');
  return '409 not_collected';
});

await check('the lab role cannot collect specimens', async () => {
  const r = await lab.post(`/api/orders/${orderId}/collect`, { container: 'serum' });
  eq(r.status, 403, 'status');
  return '403';
});

await check('nurse collects the specimen and gets an accession', async () => {
  const r = await nurse.post(`/api/orders/${orderId}/collect`, { container: 'serum' });
  eq(r.status, 201, 'status');
  assert(/^ACC-\d{8}-\d{4,5}$/.test(r.body.accession), `accession ${r.body.accession}`);
  const enc = (await nurse.get('/api/encounters/2')).body;
  eq(enc.orders.find((o) => o.id === orderId).status, 'collected', 'order status after collection');
  return r.body.accession;
});

await check('collecting twice is refused', async () => {
  const r = await nurse.post(`/api/orders/${orderId}/collect`, { container: 'serum' });
  eq(r.status, 409, 'status');
  eq(r.body.error, 'not_collectable', 'error code');
  return '409';
});

await check('nurse cannot enter a result', async () => {
  const r = await nurse.post(`/api/orders/${orderId}/results`, { valueNum: 5.2, unit: 'mmol/L' });
  eq(r.status, 403, 'status');
  return '403';
});

await check('lab enters a draft result without touching the chart', async () => {
  const r = await lab.post(`/api/orders/${orderId}/results`, { valueNum: 5.6, unit: 'mmol/L', refRange: '3.5-5.1', flag: 'high', comment: 'Haemolysed sample, repeat advised' });
  eq(r.status, 201, 'status');
  eq(r.body.status, 'draft', 'draft status');
  draftResultId = r.body.id;
  const enc = (await lab.get('/api/encounters/2')).body;
  const order = enc.orders.find((o) => o.id === orderId);
  eq(order.status, 'in_progress', 'order status with a draft result');
  return `result #${draftResultId} draft`;
});

await check('lab finalises the result and the order becomes resulted', async () => {
  const r = await lab.post(`/api/orders/${orderId}/results`, { valueNum: 5.6, unit: 'mmol/L', refRange: '3.5-5.1', flag: 'high', finalize: true });
  eq(r.status, 201, 'status');
  eq(r.body.status, 'final', 'status');
  const enc = (await lab.get('/api/encounters/2')).body;
  eq(enc.orders.find((o) => o.id === orderId).status, 'resulted', 'order status');
  return 'final + resulted';
});

await check('an identical final result is refused as a duplicate', async () => {
  const r = await lab.post(`/api/orders/${orderId}/results`, { valueNum: 5.6, unit: 'mmol/L', refRange: '3.5-5.1', flag: 'high', finalize: true });
  eq(r.status, 409, 'status');
  eq(r.body.error, 'duplicate_result', 'error code');
  return '409 duplicate_result';
});

await check('a corrected value is accepted as an amendment that supersedes', async () => {
  const r = await lab.post(`/api/orders/${orderId}/results`, { valueNum: 5.1, unit: 'mmol/L', refRange: '3.5-5.1', flag: 'normal', finalize: true, comment: 'corrected after re-run' });
  eq(r.status, 201, 'status');
  eq(r.body.status, 'amended', 'amended status');
  assert(r.body.supersedes_id, 'amendment must supersede the previous final result');
  const enc = (await lab.get('/api/encounters/2')).body;
  const order = enc.orders.find((o) => o.id === orderId);
  eq(order.results.length, 3, 'result history is retained');
  eq(order.results.at(-1).status, 'amended', 'latest is the amendment');
  return `amended result #${r.body.id} supersedes #${r.body.supersedes_id}`;
});

await check('a resulted order cannot be cancelled', async () => {
  const r = await physician.post(`/api/orders/${orderId}/cancel`, { reason: 'patient left' });
  eq(r.status, 409, 'status');
  eq(r.body.error, 'already_resulted', 'error code');
  return '409';
});

await check('cancelling requires a reason and the physician role', async () => {
  const created = await physician.post('/api/encounters/1/orders', { kind: 'imaging', code: 'LOCAL CXR', label: 'Chest X-ray', priority: 'routine' });
  eq(created.status, 201, 'create');
  const noReason = await physician.post(`/api/orders/${created.body.id}/cancel`, {});
  eq(noReason.status, 400, 'missing reason');
  eq(noReason.body.error, 'reason_required', 'error code');
  const byNurse = await nurse.post(`/api/orders/${created.body.id}/cancel`, { reason: 'duplicate' });
  eq(byNurse.status, 403, 'nurse cancel');
  const ok = await physician.post(`/api/orders/${created.body.id}/cancel`, { reason: 'duplicate of earlier request' });
  eq(ok.status, 200, 'physician cancel');
  eq(ok.body.status, 'cancelled', 'status');
  eq(ok.body.cancel_reason, 'duplicate of earlier request', 'reason stored');
  return 'reason + role enforced';
});

await check('a database-level guard blocks an unattributed cancellation', async () => {
  const created = await physician.post('/api/encounters/1/orders', { kind: 'lab', code: 'LOCAL X', label: 'Guard test' });
  let threw = null;
  try {
    app.db.prepare("update clinical_order set status = 'cancelled' where id = ?").run(created.body.id);
  } catch (err) { threw = err.message; }
  assert(/cancelled_by and cancel_reason/.test(threw ?? ''), `trigger did not fire: ${threw}`);
  return 'trigger fired';
});

await check('critical results surface on the encounter', async () => {
  const created = await physician.post('/api/encounters/2/orders', { kind: 'lab', code: 'LOINC 718-7', label: 'Haemoglobin', priority: 'stat' });
  await nurse.post(`/api/orders/${created.body.id}/collect`, { container: 'EDTA' });
  const res = await lab.post(`/api/orders/${created.body.id}/results`, { valueNum: 5.2, unit: 'g/dL', refRange: '12-16', flag: 'critical', finalize: true });
  eq(res.status, 201, 'result');
  const enc = (await lab.get('/api/encounters/2')).body;
  assert(enc.critical_results.some((c) => c.order_id === created.body.id), 'critical result not surfaced');
  return `${enc.critical_results.length} critical result(s) flagged`;
});

await check('results are append-only at the database level', async () => {
  let threw = null;
  try { app.db.exec(`delete from result where id = ${draftResultId}`); } catch (err) { threw = err.message; }
  assert(/append-only/.test(threw ?? ''), `result delete not blocked: ${threw}`);
  return 'trigger fired';
});

await check('every step is audited', async () => {
  const rows = app.db.prepare(`select action, entity from audit_event
                               where action in ('order.create','specimen.collect','result.enter','result.finalize','order.cancel')
                               order by id`).all();
  const kinds = new Set(rows.map((r) => r.action));
  for (const expected of ['order.create', 'specimen.collect', 'result.enter', 'result.finalize', 'order.cancel']) {
    assert(kinds.has(expected), `missing audit action ${expected}`);
  }
  return `${rows.length} audit rows across ${kinds.size} actions`;
});

await mock.close();
await app.close();
try { await fs.rm(tmp, { recursive: true, force: true }); } catch { /* WAL may linger */ }

const width = Math.max(...results.map((r) => r.name.length));
console.log('\nVH orders → specimen → result suite\n' + '─'.repeat(width + 14));
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(width)}  ${r.ok ? r.detail : '← ' + r.detail}`);
console.log('─'.repeat(width + 14));
console.log(`${results.length - failed}/${results.length} passed${failed ? `, ${failed} FAILED` : ''}\n`);
process.exit(failed ? 1 : 0);
