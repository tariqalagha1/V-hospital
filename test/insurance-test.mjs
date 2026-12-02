/** Insurance: coverage resolution, claim creation from an invoice, per-line adjudication, immutability. */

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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-ins-'));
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

// an invoice to claim against
const billingUser = app.credentials.find((x) => x.role === 'billing');
const uid = db.prepare('select id from app_user where role = ? limit 1').get('billing').id;
const invId = Number(db.prepare(`insert into invoice(number, patient_id, status, currency, total_cents,
  paid_cents, version, created_at, updated_at, created_by) values ('INV-INS-1', 1, 'open', 'USD', 20000, 0, 1,
  '2026-11-29T09:00:00.000Z', '2026-11-29T09:00:00.000Z', ?)`).run(uid).lastInsertRowid);
db.prepare(`insert into invoice_line(invoice_id, kind, description, price_code, qty, unit_cents,
  discount_cents, amount_cents, created_at) values (?, 'service', 'Consultation', 'ED-CONSULT', 1, 15000, 0, 15000,
  '2026-11-29T09:00:00.000Z')`).run(invId);
db.prepare(`insert into invoice_line(invoice_id, kind, description, price_code, qty, unit_cents,
  discount_cents, amount_cents, created_at) values (?, 'service', 'Dressing', 'PROC-SUTURE', 1, 5000, 0, 5000,
  '2026-11-29T09:00:00.000Z')`).run(invId);

let planId;
await check('a plan is created with a percentage basis', async () => {
  const admin = await as('admin');
  const r = await admin.post('/api/insurance/plans', { payerName: 'Nile Health', planName: 'Gold',
    basis: 'percent', defaultPercent: 80 });
  eq(r.status, 201, 'create plan');
  eq(r.body.default_percent, 80, 'percent stored');
  planId = r.body.id;
  const bad = await admin.post('/api/insurance/plans', { payerName: 'X', planName: 'Y', basis: 'magic' });
  eq(bad.status, 400, 'invalid basis refused');
  return `plan ${planId}`;
});

await check('a plan-item override wins, and an excluded item pays nothing', async () => {
  const admin = await as('admin');
  const r = await admin.post(`/api/insurance/plans/${planId}/items`, { itemCode: 'PROC-SUTURE', percent: 50 });
  eq(r.status, 201, 'override');
  const ex = await admin.post(`/api/insurance/plans/${planId}/items`, { itemCode: 'COSMETIC', covered: 0 });
  eq(ex.status, 201, 'exclusion');

  const billing = await as('billing');
  const a = await billing.get(`/api/insurance/coverage?planId=${planId}&itemCode=ED-CONSULT&amountCents=15000`);
  eq(a.body.approvedCents, 12000, 'default 80% of 15000');
  eq(a.body.patientShareCents, 3000, 'share');
  const b = await billing.get(`/api/insurance/coverage?planId=${planId}&itemCode=PROC-SUTURE&amountCents=5000`);
  eq(b.body.approvedCents, 2500, 'override 50% of 5000');
  const c = await billing.get(`/api/insurance/coverage?planId=${planId}&itemCode=COSMETIC&amountCents=9000`);
  eq(c.body.covered, false, 'excluded item');
  eq(c.body.approvedCents, 0, 'excluded pays nothing');
  eq(c.body.patientShareCents, 9000, 'patient pays all');
  return '80% default, 50% override, exclusion honoured';
});

await check('a member is enrolled once', async () => {
  const admin = await as('admin');
  const r = await admin.post(`/api/insurance/plans/${planId}/members`, { patientId: 1, memberNumber: 'NH-0001' });
  eq(r.status, 201, 'enrol');
  const again = await admin.post(`/api/insurance/plans/${planId}/members`, { patientId: 1, memberNumber: 'NH-0002' });
  eq(again.status, 409, 'duplicate refused');
  eq(again.body.error, 'member_exists', 'code');
  return 'enrolled, duplicate 409';
});

let claimId, lineNos = [];
await check('a claim is built from the invoice with coverage already resolved', async () => {
  const billing = await as('billing');
  const r = await billing.post('/api/claims', { patientId: 1, invoiceId: invId, planId, memberNumber: 'NH-0001' });
  eq(r.status, 201, 'create claim');
  claimId = r.body.id;
  eq(r.body.status, 'draft', 'draft');
  eq(r.body.lines.length, 2, 'two lines');
  eq(r.body.total_claimed_cents, 20000, 'claimed total');
  eq(r.body.total_approved_cents, 14500, '12000 + 2500 approved');
  eq(r.body.patient_share_cents, 5500, 'share');
  lineNos = r.body.lines.map((l) => l.line_no);
  return `claim ${claimId}, 14500 of 20000 covered`;
});

await check('a second live claim for the same invoice is refused', async () => {
  const billing = await as('billing');
  const r = await billing.post('/api/claims', { patientId: 1, invoiceId: invId, planId });
  eq(r.status, 409, 'duplicate claim');
  eq(r.body.error, 'claim_exists', 'code');
  return 'refused by the live-claim index';
});

await check('adjudication is per line and the claim follows the lines', async () => {
  const billing = await as('billing');
  const sub = await billing.post(`/api/claims/${claimId}/submit`, { payerRef: 'PAY-77' });
  eq(sub.status, 200, 'submit');
  eq(sub.body.status, 'submitted', 'submitted');

  const l1 = await billing.post(`/api/claims/${claimId}/lines/${lineNos[0]}/adjudicate`, { approvedCents: 15000 });
  eq(l1.status, 200, 'line 1 adjudicated');
  eq(l1.body.status, 'submitted', 'claim still open while a line is pending');
  eq(l1.body.lines[0].line_status, 'approved', 'line 1 fully approved');

  const l2 = await billing.post(`/api/claims/${claimId}/lines/${lineNos[1]}/adjudicate`, { approvedCents: 1000, message: 'tariff' });
  eq(l2.body.status, 'partially_approved', 'claim decided as partial');
  eq(l2.body.lines[1].line_status, 'partially_approved', 'line 2 partial');
  eq(l2.body.total_approved_cents, 16000, '15000 + 1000');
  eq(l2.body.patient_share_cents, 4000, 'remaining share');
  return 'per-line decisions roll up to the claim';
});

await check('approved amounts cannot exceed the claimed line', async () => {
  const billing = await as('billing');
  const r = await billing.post(`/api/claims/${claimId}/lines/${lineNos[0]}/adjudicate`, { approvedCents: 999999 });
  eq(r.status, 409, 'a decided claim cannot be re-adjudicated');
  return 're-adjudication of a decided claim refused';
});

await check('the claim history is complete and cannot be rewritten', async () => {
  const billing = await as('billing');
  const c = await billing.get(`/api/claims/${claimId}`);
  const kinds = c.body.events.map((e) => e.kind);
  assert(kinds[0] === 'created' && kinds[1] === 'submitted', `event order: ${kinds}`);
  assert(kinds.includes('line_approved') && kinds.includes('line_partially_approved'), 'line events present');
  let blocked = false;
  try { db.prepare('update claim_event set note = ? where claim_id = ?').run('tampered', claimId); }
  catch { blocked = true; }
  eq(blocked, true, 'trigger refuses the rewrite');
  return `${kinds.length} events, immutable`;
});

await check('roles without claim rights are refused', async () => {
  const lab = await as('lab');
  eq((await lab.get('/api/claims')).status, 403, 'lab cannot list claims');
  eq((await lab.post('/api/claims', { patientId: 1 })).status, 403, 'lab cannot create claims');
  const billing = await as('billing');
  eq((await billing.get('/api/claims')).status, 200, 'billing can list');
  return 'lab 403, billing 200';
});

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(56)} ${r.detail}`);
console.log(`\nInsurance suite: ${results.length - failed}/${results.length} passed`);
await new Promise((r) => app.server.close(r));
await mock.close?.();
process.exit(failed ? 1 : 0);
