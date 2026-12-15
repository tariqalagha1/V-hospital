/** S1-11 (F-11) — unit-price override: specific permission, audit, second approver above threshold. */

process.env.VH_KEY_PASSPHRASE = process.env.VH_KEY_PASSPHRASE || 's1-price-test-passphrase-0001';
process.env.VH_SCRYPT_N = process.env.VH_SCRYPT_N || '16384';
process.env.VH_PRICE_OVERRIDE_THRESHOLD_CENTS = '500';

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/index.mjs';
import { addLine, requestPriceOverride, decidePriceOverride } from '../server/billing.mjs';
import { makeClient } from './helpers.mjs';

const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-price-'));
const app = await createServer({ dbFile: path.join(tmp, 'vh.db'), allowInsecureConfig: true, env: { ...process.env, VH_MODE: 'test', VH_SCRYPT_N: '16384', VH_PRICE_OVERRIDE_THRESHOLD_CENTS: '500', VH_LOG_LEVEL: 'error' } });
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}`;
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
const userId = (role) => app.db.prepare("select id from app_user where role = ? order by id limit 1").get(role).id;
const auditFor = (action) => app.db.prepare('select * from audit_event where action = ? order by id desc limit 1').get(action);
let patId;

try {
  const reg = await as('registrar');
  const pat = await reg.post('/api/patients', { givenName: 'Price', familyName: 'Override', dateOfBirth: '1985-07-08', sex: 'male' });
  eq(pat.status, 201, JSON.stringify(pat.body));
  patId = pat.body.id;

  await check('override within threshold: requires price.override, applies, is audited', async () => {
    const bill = await as('billing');
    const inv = await bill.post('/api/invoices', { patientId: patId, lines: [] });
    eq(inv.status, 201, JSON.stringify(inv.body));
    const r = await bill.post(`/api/invoices/${inv.body.id}/lines`, { kind: 'service', description: 'Small override', qty: 1, unitCents: 300 });
    eq(r.status, 201, JSON.stringify(r.body));
    const a = auditFor('price.override.use');
    assert(a && a.entity_id === inv.body.id, 'price.override.use audit row missing');
    eq(JSON.parse(a.detail).exposureCents, 300, 'exposure');
    return `invoice #${inv.body.id} line override audited`;
  });

  await check('a role without price.override is refused at the service boundary', async () => {
    const bill = await as('billing');
    const inv = await bill.post('/api/invoices', { patientId: patId, lines: [] });
    eq(inv.status, 201, JSON.stringify(inv.body));
    const physicianId = userId('physician');
    let err = null;
    try { addLine(app.db, { invoiceId: inv.body.id, kind: 'service', description: 'Nope', qty: 1, unitCents: 300, actorId: physicianId }); }
    catch (e) { err = e; }
    assert(err && err.code === 'price_override_forbidden', `expected price_override_forbidden, got ${err?.code ?? 'no error'}`);
    const lines = app.db.prepare('select count(*) c from invoice_line where invoice_id = ?').get(inv.body.id).c;
    eq(lines, 0, 'no line may be added on denial');
    return '403 price_override_forbidden';
  });

  await check('override above threshold is refused without a second approver', async () => {
    const bill = await as('billing');
    const inv = await bill.post('/api/invoices', { patientId: patId, lines: [] });
    eq(inv.status, 201, JSON.stringify(inv.body));
    const r = await bill.post(`/api/invoices/${inv.body.id}/lines`, { kind: 'service', description: 'Big override', qty: 1, unitCents: 900 });
    eq(r.status, 428, JSON.stringify(r.body));
    eq(r.body.error, 'price_override_approval_required', 'error');
    eq(r.body.exposureCents, 900, 'exposureCents');
    eq(r.body.thresholdCents, 500, 'thresholdCents');
    const lines = app.db.prepare('select count(*) c from invoice_line where invoice_id = ?').get(inv.body.id).c;
    eq(lines, 0, 'unapproved override must not add a line');
    return '428 approval required, no line written';
  });

  await check('request -> different approver decides -> line applied once and audited', async () => {
    const bill = await as('billing');
    const inv = await bill.post('/api/invoices', { patientId: patId, lines: [] });
    eq(inv.status, 201, JSON.stringify(inv.body));
    const reqRes = await bill.post(`/api/invoices/${inv.body.id}/price-overrides`, {
      kind: 'add_line', description: 'Approved override', qty: 2, unitCents: 900, reason: 'Implant negotiated price',
    });
    eq(reqRes.status, 201, JSON.stringify(reqRes.body));
    eq(reqRes.body.status, 'pending', 'request status');
    eq(reqRes.body.exposure_cents, 1800, 'exposure');
    assert(auditFor('price.override.request'), 'request audit missing');

    const admin = await as('admin');
    const list = await admin.get('/api/price-overrides?status=pending');
    eq(list.status, 200, JSON.stringify(list.body));
    assert(list.body.requests.some((x) => x.id === reqRes.body.id), 'pending request not listed');

    const dec = await admin.post(`/api/price-overrides/${reqRes.body.id}/decision`, { decision: 'approve', note: 'Checked contract' });
    eq(dec.status, 200, JSON.stringify(dec.body));
    eq(dec.body.request.status, 'approved', 'decided status');
    assert(auditFor('price.override.approve'), 'approve audit missing');
    const lines = app.db.prepare('select count(*) c, sum(amount_cents) s from invoice_line where invoice_id = ?').get(inv.body.id);
    eq(lines.c, 1, 'line count');
    eq(lines.s, 1800, 'line amount');
    const invRow = app.db.prepare('select total_cents, status from invoice where id = ?').get(inv.body.id);
    eq(invRow.total_cents, 1800, 'invoice total');
    eq(invRow.status, 'open', 'invoice status');
    const use = auditFor('price.override.use');
    eq(JSON.parse(use.detail).approvedRequestId, reqRes.body.id, 'override use links approval');

    const again = await admin.post(`/api/price-overrides/${reqRes.body.id}/decision`, { decision: 'approve' });
    eq(again.status, 409, 'second decision must be refused');
    eq(app.db.prepare('select count(*) c from invoice_line where invoice_id = ?').get(inv.body.id).c, 1, 'no duplicate line');
    return `request #${reqRes.body.id} approved by admin; one line of 1800`;
  });

  await check('same person cannot approve their own request', async () => {
    const bill = await as('billing');
    const inv = await bill.post('/api/invoices', { patientId: patId, lines: [] });
    eq(inv.status, 201, JSON.stringify(inv.body));
    // service-level request by admin (admin has price.override), then admin tries to decide
    const adminId = userId('admin');
    const reqRow = requestPriceOverride(app.db, { invoiceId: inv.body.id, kind: 'add_line', description: 'Self approval', qty: 1, unitCents: 900, reason: 'testing self approval', actorId: adminId });
    let err = null;
    try { decidePriceOverride(app.db, { requestId: reqRow.id, decision: 'approve', actorId: adminId }); } catch (e) { err = e; }
    assert(err && err.code === 'second_approver_required', `expected second_approver_required, got ${err?.code ?? 'no error'}`);
    eq(app.db.prepare('select status from price_override_request where id = ?').get(reqRow.id).status, 'pending', 'request unchanged');
    return '409 second_approver_required';
  });

  await check('reject leaves the invoice untouched and is audited', async () => {
    const bill = await as('billing');
    const inv = await bill.post('/api/invoices', { patientId: patId, lines: [] });
    eq(inv.status, 201, JSON.stringify(inv.body));
    const reqRes = await bill.post(`/api/invoices/${inv.body.id}/price-overrides`, {
      kind: 'add_line', description: 'Rejected override', qty: 1, unitCents: 950, reason: 'No justification',
    });
    eq(reqRes.status, 201, JSON.stringify(reqRes.body));
    const admin = await as('admin');
    const dec = await admin.post(`/api/price-overrides/${reqRes.body.id}/decision`, { decision: 'reject', note: 'Not approved' });
    eq(dec.status, 200, JSON.stringify(dec.body));
    eq(dec.body.request.status, 'rejected', 'status');
    eq(app.db.prepare('select count(*) c from invoice_line where invoice_id = ?').get(inv.body.id).c, 0, 'no line on reject');
    assert(auditFor('price.override.reject'), 'reject audit missing');
    return 'rejected, invoice unchanged';
  });
} finally {
  await app.close();
}

for (const r of results) console.log(`${r.ok ? 'ok' : 'FAIL'} ${r.name}${r.ok ? '' : ' — ' + r.detail}`);
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
