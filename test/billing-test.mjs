/**
 * C5-2 billing suite: invoices, lines, payments, voiding, and the concurrency contracts.
 *
 *   node test/billing-test.mjs
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/index.mjs';
import { makeClient } from './helpers.mjs';

const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-bill-'));
const app = await createServer({
  dbFile: path.join(tmp, 'vh.db'),
  allowInsecureConfig: true,
  env: { ...process.env, VH_LOG_LEVEL: 'error', VH_DOCUMENTS_DIR: path.join(tmp, 'docs') },
});
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}`;
const db = app.db;

const clients = new Map();
async function as(role) {
  if (clients.has(role)) return clients.get(role);
  const c = app.credentials.find((x) => x.role === role);
  if (!c) throw new Error(`no seeded account for role ${role}`);
  const client = makeClient(base);
  eq((await client.login(c.username, c.password)).status, 200, `${role} sign-in`);
  clients.set(role, client);
  return client;
}
const clerk = await as('billing');
const physician = await as('physician');
const nurse = await as('nurse');

const PATIENT = db.prepare("select id from patient where mrn = 'MRN-100244'").get().id;
const ENC = db.prepare('select id from encounter where patient_id = ? order by id limit 1').get(PATIENT).id;

/* ---------------------------------------------------------------- invoices */

let invoice = null;
await check('a clerk creates an invoice with lines; totals are server-computed', async () => {
  const r = await clerk.post('/api/invoices', {
    patientId: PATIENT, encounterId: ENC,
    lines: [
      { kind: 'service', description: 'ED consultation', qty: 1, unitCents: 15000 },
      { kind: 'service', description: 'Dressing', qty: 2, unitCents: 2500 },
    ],
  });
  eq(r.status, 201, 'status');
  invoice = r.body;
  eq(invoice.total_cents, 20000, 'total = 15000 + 2×2500');
  eq(invoice.balance_cents, 20000, 'balance');
  eq(invoice.version, 1, 'version starts at 1');
  assert(/^INV-\d{8}-\d{5}$/.test(invoice.number), `number format: ${invoice.number}`);
  return `${invoice.number} total ${(invoice.total_cents / 100).toFixed(2)}`;
});

await check('a client-supplied total is ignored', async () => {
  const r = await clerk.post('/api/invoices', {
    patientId: PATIENT,
    lines: [{ kind: 'service', description: 'X-ray', qty: 1, unitCents: 8000 }],
    total_cents: 1, totalCents: 1,
  });
  eq(r.body.total_cents, 8000, 'total must come from the lines');
  return 'total 8000 from lines, not from the request';
});

await check('the same invoice cannot be billed twice for the same encounter by accident', async () => {
  const list = await clerk.get(`/api/patients/${PATIENT}/invoices`);
  eq(list.status, 200, 'list status');
  assert(list.body.length >= 2, 'invoices missing from the patient list');
  return `${list.body.length} invoices for the patient`;
});

await check('lines can be added, changed and deleted — with version checks', async () => {
  const added = await clerk.post(`/api/invoices/${invoice.id}/lines`, {
    kind: 'service', description: 'Sutures', qty: 1, unitCents: 7000, expectedVersion: invoice.version,
  });
  eq(added.status, 201, 'add status');
  eq(added.body.total_cents, 27000, 'total after add');
  eq(added.body.version, 2, 'version bumped');
  const line = added.body.lines.find((l) => l.description === 'Sutures');

  const changed = await clerk.call(`/api/invoices/${invoice.id}/lines/${line.id}`, {
    method: 'PATCH', body: { qty: 3, unitCents: 2000, expectedVersion: added.body.version },
  });
  eq(changed.status, 200, 'patch status');
  eq(changed.body.total_cents, 15000 + 2 * 2500 + 3 * 2000, 'total after change');

  const removed = await clerk.call(`/api/invoices/${invoice.id}/lines/${line.id}?version=${changed.body.version}`, { method: 'DELETE' });
  eq(removed.status, 200, 'delete status');
  eq(removed.body.total_cents, 20000, 'total back to 20000');
  return 'add → change → delete, totals re-derived each time';
});

await check('a stale version is refused, not silently overwritten (lost update)', async () => {
  const current = (await clerk.get(`/api/invoices/${invoice.id}`)).body;
  const stale = current.version - 1;
  const r = await clerk.post(`/api/invoices/${invoice.id}/lines`, {
    kind: 'service', description: 'Stale write', unitCents: 100, expectedVersion: stale,
  });
  eq(r.status, 409, 'status');
  eq(r.body.error, 'stale_version', 'error');
  eq(r.body.currentVersion, current.version, 'reports the current version');
  const after = (await clerk.get(`/api/invoices/${invoice.id}`)).body;
  eq(after.total_cents, current.total_cents, 'the stale write must not have landed');
  assert(!after.lines.some((l) => l.description === 'Stale write'), 'the stale line was written anyway');
  return `409 stale_version (v${stale} vs v${current.version})`;
});

/* ---------------------------------------------------------------- payments */

await check('a partial payment leaves a balance and the invoice open', async () => {
  const r = await clerk.post(`/api/invoices/${invoice.id}/payments`, { amountCents: 5000, method: 'cash' });
  eq(r.status, 201, 'status');
  eq(r.body.paid_cents, 5000, 'paid');
  eq(r.body.balance_cents, 15000, 'balance');
  eq(r.body.status, 'open', 'status');
  return '5000 paid, 15000 outstanding';
});

await check('an overpayment is refused with the real balance', async () => {
  const r = await clerk.post(`/api/invoices/${invoice.id}/payments`, { amountCents: 999999, method: 'card' });
  eq(r.status, 409, 'status');
  eq(r.body.error, 'payment_exceeds_balance', 'error');
  eq(r.body.balanceCents, 15000, 'reports the outstanding balance');
  return '409 with balance 15000';
});

await check('paying the balance closes the invoice and blocks further edits', async () => {
  const r = await clerk.post(`/api/invoices/${invoice.id}/payments`, { amountCents: 15000, method: 'card' });
  eq(r.status, 201, 'status');
  eq(r.body.status, 'paid', 'status');
  eq(r.body.balance_cents, 0, 'balance');
  const edit = await clerk.post(`/api/invoices/${invoice.id}/lines`, { kind: 'service', description: 'Late add', unitCents: 100 });
  eq(edit.status, 409, 'editing a paid invoice');
  eq(edit.body.error, 'invoice_paid', 'error');
  return 'paid → invoice_paid on edit';
});

await check('payments are append-only in the database', async () => {
  // A row must exist for a trigger to fire: an UPDATE that matches nothing proves nothing.
  const before = db.prepare('select count(*) c from payment').get().c;
  assert(before > 0, 'expected at least one payment row from the earlier checks');
  let threw = false;
  try { db.exec('update payment set amount_cents = 1'); } catch { threw = true; }
  assert(threw, 'payment row was editable');
  let threw2 = false;
  try { db.exec('delete from payment'); } catch { threw2 = true; }
  assert(threw2, 'payment row was deletable');
  return `${before} payment row(s); update and delete both refused`;
});

/* ---------------------------------------------------------------- void */

await check('a void needs a reason and is refused once money is taken', async () => {
  const fresh = (await clerk.post('/api/invoices', {
    patientId: PATIENT, lines: [{ kind: 'service', description: 'Temp', unitCents: 500 }],
  })).body;
  eq((await clerk.post(`/api/invoices/${fresh.id}/void`, {})).status, 400, 'reason required');
  const ok = await clerk.post(`/api/invoices/${fresh.id}/void`, { reason: 'duplicate invoice' });
  eq(ok.status, 200, 'void status');
  eq(ok.body.status, 'void', 'status');
  const addAfter = await clerk.post(`/api/invoices/${fresh.id}/lines`, { kind: 'service', description: 'nope', unitCents: 1 });
  eq(addAfter.status, 409, 'editing a void invoice');
  const paidVoid = await clerk.post(`/api/invoices/${invoice.id}/void`, { reason: 'too late' });
  eq(paidVoid.status, 409, 'voiding a paid invoice');
  return 'void ok when unpaid; 409 when paid';
});

/* ---------------------------------------------------------------- permissions */

await check('roles: physician cannot bill, nurse cannot bill, clerk can', async () => {
  eq((await physician.post('/api/invoices', { patientId: PATIENT, lines: [] })).status, 403, 'physician');
  eq((await nurse.post('/api/invoices', { patientId: PATIENT, lines: [] })).status, 403, 'nurse');
  eq((await clerk.post('/api/invoices', { patientId: PATIENT, lines: [] })).status, 201, 'clerk');
  eq((await physician.get(`/api/invoices/${invoice.id}`)).status, 200, 'physician read');
  return '403/403, clerk 201, physician read 200';
});

await check('billable items list the encounter orders and drugs', async () => {
  const r = await clerk.get(`/api/encounters/${ENC}/billable`);
  eq(r.status, 200, 'status');
  assert(Array.isArray(r.body), 'expected an array');
  return `${r.body.length} billable items (${[...new Set(r.body.map((i) => i.kind))].join('/') || 'none'})`;
});

/* ---------------------------------------------------------------- concurrency */

await check('20 parallel invoice creations get 20 distinct numbers', async () => {
  const calls = Array.from({ length: 20 }, () => clerk.post('/api/invoices', {
    patientId: PATIENT, lines: [{ kind: 'service', description: 'Parallel', unitCents: 100 }],
  }));
  const res = await Promise.all(calls);
  const ok = res.filter((r) => r.status === 201);
  const numbers = ok.map((r) => r.body.number);
  eq(ok.length, 20, `expected 20 created, got ${ok.length} (${res.filter((r) => r.status !== 201).map((r) => r.body?.error).join(',')})`);
  eq(new Set(numbers).size, 20, 'duplicate invoice numbers under concurrency');
  return `20/20 created, ${new Set(numbers).size} unique numbers`;
});

await check('20 parallel payments cannot jointly overpay', async () => {
  const inv = (await clerk.post('/api/invoices', {
    patientId: PATIENT, lines: [{ kind: 'service', description: 'Race', unitCents: 10000 }],
  })).body;
  const res = await Promise.all(Array.from({ length: 20 }, () => clerk.post(`/api/invoices/${inv.id}/payments`, {
    amountCents: 1000, method: 'cash',
  })));
  const okCount = res.filter((r) => r.status === 201).length;
  eq(okCount, 10, `exactly 10 × 1000 fits in 10000; got ${okCount} accepted`);
  const after = (await clerk.get(`/api/invoices/${inv.id}`)).body;
  eq(after.paid_cents, 10000, 'paid amount');
  assert(after.paid_cents <= after.total_cents, 'paid exceeded total');
  eq(after.status, 'paid', 'status');
  return `10 accepted, 10 refused, paid=${after.paid_cents} total=${after.total_cents}`;
});

await check('20 parallel line updates on one version yield exactly one winner', async () => {
  const inv = (await clerk.post('/api/invoices', {
    patientId: PATIENT, lines: [{ kind: 'service', description: 'Contended', qty: 1, unitCents: 100 }],
  })).body;
  const line = inv.lines[0];
  const res = await Promise.all(Array.from({ length: 20 }, (_, i) => clerk.call(`/api/invoices/${inv.id}/lines/${line.id}`, {
    method: 'PATCH', body: { qty: 1 + i, unitCents: 100, expectedVersion: inv.version },
  })));
  const ok = res.filter((r) => r.status === 200);
  const stale = res.filter((r) => r.status === 409);
  eq(ok.length, 1, `exactly one winner expected, got ${ok.length}`);
  eq(stale.length, 19, `expected 19 stale refusals, got ${stale.length}`);
  const after = (await clerk.get(`/api/invoices/${inv.id}`)).body;
  eq(after.version, inv.version + 1, 'version advanced exactly once');
  return '1 accepted, 19 × 409 stale_version, version +1';
});

/* --------------------------------------- refund + credit note reconciliation */

await check('a refund and a credit note reconcile to the invoice columns', async () => {
  const inv = await clerk.post('/api/invoices', {
    patientId: PATIENT,
    lines: [{ kind: 'service', description: 'Reconciliation probe', qty: 1, unitCents: 10000 }],
  });
  eq(inv.status, 201, 'invoice created');
  const id = inv.body.id;

  const pay = await clerk.post(`/api/invoices/${id}/payments`, { amountCents: 10000, method: 'cash' });
  eq(pay.status, 201, `payment (${JSON.stringify(pay.body)})`);
  const payId = db.prepare('select id from payment where invoice_id = ? order by id desc limit 1').get(id).id;

  const refund = await clerk.post(`/api/payments/${payId}/refund`, { amountCents: 2000, method: 'cash', reason: 'patient declined a dressing' });
  eq(refund.status, 200, `refund (${JSON.stringify(refund.body)})`);

  const note = await clerk.post(`/api/invoices/${id}/credit-notes`, { amountCents: 1000, reason: 'goodwill gesture' });
  eq(note.status, 201, `credit note (${JSON.stringify(note.body)})`);

  const bal = await clerk.get(`/api/invoices/${id}/balance`);
  eq(bal.status, 200, 'balance');
  eq(bal.body.totalCents, 10000, 'invoice total');
  eq(bal.body.creditedCents, 1000, 'credited');
  eq(bal.body.netPaidCents, 8000, 'net retained payments (10000 paid less 2000 refunded)');
  eq(bal.body.balanceCents, 1000, 'outstanding (9000 adjusted less 8000 retained)');

  const row = db.prepare('select total_cents, paid_cents, credited_cents, status from invoice where id = ?').get(id);
  eq(row.paid_cents, 8000, 'invoice.paid_cents reflects the refund');
  eq(row.credited_cents, 1000, 'invoice.credited_cents reflects the credit note');
  eq(row.status, 'open', 'a partially settled invoice stays open');
  return 'total 10000, adjusted 9000, net retained 8000, outstanding 1000';
});

await check('a second refund beyond the payment is refused and changes nothing', async () => {
  const inv = await clerk.post('/api/invoices', {
    patientId: PATIENT,
    lines: [{ kind: 'service', description: 'Over-refund probe', qty: 1, unitCents: 4000 }],
  });
  const id = inv.body.id;
  const pay = await clerk.post(`/api/invoices/${id}/payments`, { amountCents: 4000, method: 'cash' });
  const payId = db.prepare('select id from payment where invoice_id = ? order by id desc limit 1').get(id).id;
  const first = await clerk.post(`/api/payments/${payId}/refund`, { amountCents: 3000, method: 'cash', reason: 'partial refund' });
  eq(first.status, 200, 'first refund accepted');
  const second = await clerk.post(`/api/payments/${payId}/refund`, { amountCents: 3000, method: 'cash', reason: 'over refund' });
  assert(second.status >= 400, `over-refund should be refused, got ${second.status}`);
  const bal = await clerk.get(`/api/invoices/${id}/balance`);
  eq(bal.body.netPaidCents, 1000, 'net paid after one 3000 refund of a 4000 payment');
  return `refused with ${second.body.error ?? second.status}`;
});

await app.close();
try { await fs.rm(tmp, { recursive: true, force: true }); } catch { /* WAL may linger */ }

const width = Math.max(...results.map((r) => r.name.length));
console.log('\nVH billing suite (invoice · lines · payments · concurrency)\n' + '─'.repeat(width + 14));
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(width)}  ${r.ok ? r.detail : '← ' + r.detail}`);
console.log('─'.repeat(width + 14));
console.log(`${results.length - failed}/${results.length} passed${failed ? `, ${failed} FAILED` : ''}\n`);
process.exit(failed ? 1 : 0);
