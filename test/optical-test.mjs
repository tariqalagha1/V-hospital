/** Optical retail: prescription rules, workshop pipeline, invoicing through billing, permissions. */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-optical-'));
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
  if (r.status !== 200) throw new Error(`${role} login ${r.status}`);
  clients.set(role, cl);
  return cl;
}
const doc = await as('physician');
const billing = await as('billing');
const lab = await as('lab');
const patient = db.prepare('select id, mrn from patient limit 1').get();

// the seed owns the optical tariffs; the suite must not create catalogue rows the seeded database
// already has (a duplicate code aborts the whole run with a UNIQUE violation before any assertion)
const seeded = db.prepare("select code, unit_cents from price_item where code in ('OPT-FRAME-1','OPT-LENS-SV')").all();
if (seeded.length !== 2) {
  db.prepare("insert or ignore into price_item (code, description, kind, unit_cents, active) values ('OPT-FRAME-1', 'Frame — acetate, black', 'order', 12000, 1)").run();
  db.prepare("insert or ignore into price_item (code, description, kind, unit_cents, active) values ('OPT-LENS-SV', 'Lens — single vision', 'order', 8000, 1)").run();
}

let rxId; let orderId;

await check('a prescription stores both eyes with axis and pupillary distance', async () => {
  const r = await doc.post('/api/optical/prescriptions', { patientId: patient.id, eyes: {
    right: { sphere: -2.25, cylinder: -0.75, axis: 90, pdMm: 32 },
    left: { sphere: -2.0, cylinder: -0.5, axis: 85, pdMm: 31.5 },
  } });
  eq(r.status, 201, 'status');
  rxId = r.body.id;
  eq(r.body.eyes.length, 2, 'two eyes');
  const right = r.body.eyes.find((e) => e.eye === 'right');
  eq(right.sphere, -2.25, 'sphere');
  eq(right.axis, 90, 'axis');
});

await check('a cylinder without an axis is refused', async () => {
  const r = await doc.post('/api/optical/prescriptions', { patientId: patient.id, eyes: {
    right: { sphere: -1, cylinder: -0.75 },
  } });
  eq(r.status, 400, 'status');
  eq(r.body.error, 'axis_required', 'error');
});

await check('an axis out of range is refused', async () => {
  const tooBig = await doc.post('/api/optical/prescriptions', { patientId: patient.id, eyes: { right: { sphere: 0, cylinder: -1, axis: 200 } } });
  eq(tooBig.status, 400, 'status');
  eq(tooBig.body.error, 'invalid_axis', 'error');
  const zero = await doc.post('/api/optical/prescriptions', { patientId: patient.id, eyes: { right: { sphere: 0, cylinder: -1, axis: 0 } } });
  eq(zero.status, 400, 'zero axis');
  eq(zero.body.error, 'invalid_axis', 'error');
});

await check('a prescription with no sphere anywhere is refused', async () => {
  const r = await doc.post('/api/optical/prescriptions', { patientId: patient.id, eyes: {} });
  eq(r.status, 400, 'status');
  eq(r.body.error, 'sphere_required', 'error');
});

await check('an order is priced from the existing tariff list', async () => {
  const r = await doc.post('/api/optical/orders', { patientId: patient.id, prescriptionId: rxId,
    frameCode: 'OPT-FRAME-1', lensCode: 'OPT-LENS-SV', lensOption: 'single vision' });
  eq(r.status, 201, 'status');
  orderId = r.body.id;
  eq(r.body.total_cents, 20000, 'frame + lens');
  eq(r.body.status, 'ordered', 'initial status');
});

await check('an unknown tariff is refused rather than priced at zero', async () => {
  const r = await doc.post('/api/optical/orders', { patientId: patient.id, frameCode: 'NOPE-1' });
  eq(r.status, 400, 'status');
  eq(r.body.error, 'unknown_price_item', 'error');
});

await check('a prescription belonging to another patient is refused', async () => {
  const other = db.prepare('select id from patient where id <> ? limit 1').get(patient.id);
  const r = await doc.post('/api/optical/orders', { patientId: other.id, prescriptionId: rxId, frameCode: 'OPT-FRAME-1' });
  eq(r.status, 400, 'status');
  eq(r.body.error, 'prescription_mismatch', 'error');
});

await check('a deposit above the total is refused', async () => {
  const r = await doc.post('/api/optical/orders', { patientId: patient.id, frameCode: 'OPT-FRAME-1', depositCents: 999999 });
  eq(r.status, 400, 'status');
  eq(r.body.error, 'deposit_exceeds_total', 'error');
});

await check('the workshop pipeline runs ordered → in_workshop → ready → dispensed', async () => {
  const ws = await doc.post('/api/optical/orders/' + orderId + '/advance', { to: 'in_workshop' });
  eq(ws.status, 200, 'workshop');
  eq(ws.body.status, 'in_workshop', 'state');
  const ready = await doc.post('/api/optical/orders/' + orderId + '/advance', { to: 'ready' });
  eq(ready.body.status, 'ready', 'ready state');
  assert(ready.body.ready_at, 'ready_at set');
  const dispensed = await doc.post('/api/optical/orders/' + orderId + '/advance', { to: 'dispensed' });
  eq(dispensed.body.status, 'dispensed', 'dispensed state');
  assert(dispensed.body.dispensed_at && dispensed.body.dispensed_by, 'dispensing records who and when');
  const actions = dispensed.body.history.map((h) => h.action);
  eq(actions.join(','), 'created,workshop,ready,dispensed', 'history order');
});

await check('a skipped stage is refused', async () => {
  const fresh = await doc.post('/api/optical/orders', { patientId: patient.id, frameCode: 'OPT-FRAME-1' });
  const skip = await doc.post('/api/optical/orders/' + fresh.body.id + '/advance', { to: 'ready' });
  eq(skip.status, 409, 'status');
  eq(skip.body.error, 'invalid_transition', 'error');
});

await check('a dispensed order cannot be cancelled', async () => {
  const r = await doc.post('/api/optical/orders/' + orderId + '/advance', { to: 'cancelled', reason: 'changed mind' });
  eq(r.status, 409, 'status');
});

await check('an order can be invoiced through the billing service, once', async () => {
  const fresh = await doc.post('/api/optical/orders', { patientId: patient.id, frameCode: 'OPT-FRAME-1', lensCode: 'OPT-LENS-SV' });
  eq(fresh.status, 201, 'created');
  const inv = await billing.post('/api/optical/orders/' + fresh.body.id + '/invoice', {});
  eq(inv.status, 201, 'invoice status');
  assert(inv.body.invoice_id, 'invoice recorded on the order');
  const invoice = db.prepare('select total_cents from invoice where id = ?').get(inv.body.invoice_id);
  eq(invoice.total_cents, 20000, 'invoice total matches the order');
  const again = await billing.post('/api/optical/orders/' + fresh.body.id + '/invoice', {});
  eq(again.status, 409, 'second invoice refused');
  eq(again.body.error, 'already_invoiced', 'error');
});

await check('a laboratory account cannot create an order', async () => {
  const r = await lab.post('/api/optical/orders', { patientId: patient.id, frameCode: 'OPT-FRAME-1' });
  eq(r.status, 403, 'status');
});

await check('the workshop trail is append-only', async () => {
  let threw = false;
  try { db.prepare('update optical_order_event set action = ? where order_id = ?').run('note', orderId); } catch { threw = true; }
  assert(threw, 'an update on the trail must be refused');
  let threwDelete = false;
  try { db.prepare('delete from optical_order_event where order_id = ?').run(orderId); } catch { threwDelete = true; }
  assert(threwDelete, 'a delete on the trail must be refused');
});

const passed = results.filter((r) => r.ok).length;
for (const r of results) if (!r.ok) console.log(`FAIL ${r.name}: ${r.detail}`);
console.log(`Optical suite: ${passed}/${results.length} passed`);
await new Promise((r) => app.server.close(r));
await mock.close?.();
process.exit(failed ? 1 : 0);
