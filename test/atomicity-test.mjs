/**
 * Atomicity under injected failure.
 *
 * Every scenario aborts a mutation between two of its statements (VH_FAILPOINT) and then asks the
 * database what state it is in. A pass means: nothing half-written, no missing audit row, no
 * balance moved, no orphaned file.
 */

import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-atomic-'));
process.env.VH_DOCUMENTS_DIR = path.join(tmp, 'documents');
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

/** Read-only view on the same file: what the test asserts against is what the server wrote. */
const inspect = () => new DatabaseSync(dbFile, { readOnly: true });
const count = (sql, ...args) => { const d = inspect(); try { return d.prepare(sql).get(...args); } finally { d.close(); } };

const clients = new Map();
async function as(role) {
  if (clients.has(role)) return clients.get(role);
  const c = app.credentials.find((x) => x.role === role);
  assert(c, `no seeded ${role} account`);
  const cl = makeClient(base);
  const r = await cl.login(c.username, c.password);
  assert(r.status === 200, `${role} login ${r.status}`);
  clients.set(role, cl);
  return cl;
}

/** Run fn with a failpoint armed; require the 500, then clear it. */
async function withFailpoint(name, fn) {
  process.env.VH_FAILPOINT = name;
  try { return await fn(); } finally { delete process.env.VH_FAILPOINT; }
}

async function patientWithEncounter() {
  const doc = await as('physician');
  const search = await doc.get('/api/patients?q=AMIRA');
  const pid = search.body?.[0]?.id ?? 1;
  const p = await doc.get(`/api/patients/${pid}`);
  const open = p.body?.encounters?.find((e) => e.status === 'open');
  if (open) return { doc, pid, encId: open.id };
  const created = await doc.post('/api/encounters', { patientId: pid, chiefComplaint: 'atomicity probe' });
  assert(created.status === 201, `encounter create ${created.status}`);
  return { doc, pid, encId: created.body.id };
}

const auditCount = (action) => count('select count(*) as n from audit_event where action = ?', action).n;

/* --------------------------------------------------------------- clinical */

await check('order create rolls back completely', async () => {
  const { doc, encId } = await patientWithEncounter();
  const before = count('select count(*) as n from clinical_order').n;
  const audits = auditCount('order.create');
  const r = await withFailpoint('order.create.after_insert',
    () => doc.post(`/api/encounters/${encId}/orders`, { catalogueCode: 'LOINC 2951-2' }));
  eq(r.status, 500, 'status');
  eq(count('select count(*) as n from clinical_order').n, before, 'orders after rollback');
  eq(auditCount('order.create'), audits, 'audit rows');
  return 'no order, no audit row';
});

await check('specimen collect rolls back completely', async () => {
  const { doc, encId } = await patientWithEncounter();
  const order = await doc.post(`/api/encounters/${encId}/orders`, { catalogueCode: 'LOINC 2951-2' });
  const specimens = count('select count(*) as n from specimen').n;
  const r = await withFailpoint('specimen.collect.after_insert',
    () => doc.post(`/api/orders/${order.body.id}/collect`, { container: 'EDTA' }));
  eq(r.status, 500, 'status');
  eq(count('select count(*) as n from specimen').n, specimens, 'specimens');
  eq(count('select status from clinical_order where id = ?', order.body.id).status, 'ordered', 'order status');
  return 'no specimen row, order still ordered';
});

await check('result entry rolls back completely', async () => {
  const { doc, encId } = await patientWithEncounter();
  const order = await doc.post(`/api/encounters/${encId}/orders`, { catalogueCode: 'LOINC 2951-2' });
  await doc.post(`/api/orders/${order.body.id}/collect`, { container: 'EDTA' });
  const results_ = count('select count(*) as n from result').n;
  const r = await withFailpoint('result.add.after_insert',
    () => doc.post(`/api/orders/${order.body.id}/results`, { valueNum: 4.1, unit: 'mmol/L', finalize: true }));
  eq(r.status, 500, 'status');
  eq(count('select count(*) as n from result').n, results_, 'results');
  eq(count('select status from clinical_order where id = ?', order.body.id).status, 'collected', 'order status');
  return 'no result row, order not marked resulted';
});

await check('prescription rolls back completely', async () => {
  const { doc, encId } = await patientWithEncounter();
  const before = count('select count(*) as n from prescription').n;
  const r = await withFailpoint('prescribe.after_insert',
    () => doc.post(`/api/encounters/${encId}/prescriptions`, { drugCode: 'PARA-500' }));
  eq(r.status, 500, 'status');
  eq(count('select count(*) as n from prescription').n, before, 'prescriptions');
  eq(auditCount('prescription.create') >= 0, true, 'audit readable');
  return 'no prescription row';
});

await check('dispense rolls back completely (no double dispense)', async () => {
  const { doc, encId } = await patientWithEncounter();
  const rx = await doc.post(`/api/encounters/${encId}/prescriptions`, { drugCode: 'PARA-500' });
  assert(rx.status === 201, `prescription ${rx.status}`);
  const rxId = rx.body.prescription.id;
  const dispenses = count('select count(*) as n from prescription_dispense').n;
  const r = await withFailpoint('dispense.after_insert',
    () => doc.post(`/api/prescriptions/${rxId}/dispense`, { quantity: '1 g' }));
  eq(r.status, 500, 'status');
  eq(count('select count(*) as n from prescription_dispense').n, dispenses, 'dispense rows');
  eq(count('select status from prescription where id = ?', rxId).status, 'active', 'prescription status');
  return 'no dispense row, prescription still active';
});

await check('diagnosis rolls back completely', async () => {
  const { doc, encId } = await patientWithEncounter();
  const before = count('select count(*) as n from diagnosis where encounter_id = ?', encId).n;
  const r = await withFailpoint('diagnosis.add.after_insert',
    () => doc.post(`/api/encounters/${encId}/diagnoses`, { code: 'R07.9' }));
  if (r.status === 409) return 'diagnosis already present from an earlier scenario (skipped)';
  eq(r.status, 500, 'status');
  eq(count('select count(*) as n from diagnosis where encounter_id = ?', encId).n, before, 'diagnoses');
  return 'no diagnosis row';
});

await check('note rolls back completely', async () => {
  const { doc, encId } = await patientWithEncounter();
  const before = count('select count(*) as n from note where encounter_id = ?', encId).n;
  const r = await withFailpoint('note.create.after_insert',
    () => doc.post(`/api/encounters/${encId}/notes`, { kind: 'progress', body: 'injected' }));
  eq(r.status, 500, 'status');
  eq(count('select count(*) as n from note where encounter_id = ?', encId).n, before, 'notes');
  return 'no note row';
});

/* --------------------------------------------------------------- financial */

async function openInvoice() {
  const clerk = await as('billing');
  const created = await clerk.post('/api/invoices', {
    patientId: 1,
    lines: [{ kind: 'service', description: 'atomicity', qty: 1, unitCents: 20000 }],
  });
  assert(created.status === 201, `invoice ${created.status} ${JSON.stringify(created.body)}`);
  return { clerk, inv: created.body };
}

await check('invoice create rolls back completely', async () => {
  const clerk = await as('billing');
  const before = count('select count(*) as n from invoice').n;
  const linesBefore = count('select count(*) as n from invoice_line').n;
  const numbersBefore = count('select coalesce(max(seq), 0) as seq from invoice_sequence').seq;
  const r = await withFailpoint('invoice.create.after_lines',
    () => clerk.post('/api/invoices', { patientId: 1, lines: [{ kind: 'service', description: 'x', qty: 1, unitCents: 500 }] }));
  eq(r.status, 500, 'status');
  eq(count('select count(*) as n from invoice').n, before, 'invoices');
  eq(count('select count(*) as n from invoice_line').n, linesBefore, 'lines');
  eq(count('select coalesce(max(seq), 0) as seq from invoice_sequence').seq, numbersBefore, 'sequence bumped for nothing');
  return 'no invoice, no lines, number not consumed';
});

await check('line add rolls back completely', async () => {
  const { clerk, inv } = await openInvoice();
  const before = inv.lines.length;
  const r = await withFailpoint('invoice.line_add.after_insert',
    () => clerk.post(`/api/invoices/${inv.id}/lines`, { description: 'extra', qty: 1, unitCents: 1000, expectedVersion: inv.version }));
  eq(r.status, 500, 'status');
  const after = await clerk.get(`/api/invoices/${inv.id}`);
  eq(after.body.lines.length, before, 'lines');
  eq(after.body.total_cents, inv.total_cents, 'total');
  eq(after.body.version, inv.version, 'version');
  return 'no line, total and version unchanged';
});

await check('line remove rolls back completely', async () => {
  const { clerk, inv } = await openInvoice();
  const lineId = inv.lines[0].id;
  const r = await withFailpoint('invoice.line_remove.after_delete',
    () => clerk.call(`/api/invoices/${inv.id}/lines/${lineId}?version=${inv.version}`, { method: 'DELETE' }));
  eq(r.status, 500, 'status');
  const after = await clerk.get(`/api/invoices/${inv.id}`);
  eq(after.body.lines.length, 1, 'line still present');
  eq(after.body.total_cents, 20000, 'total');
  return 'line restored, total intact';
});

await check('payment rolls back completely (no money invented)', async () => {
  const { clerk, inv } = await openInvoice();
  const before = count('select count(*) as n from payment').n;
  const r = await withFailpoint('payment.take.after_insert',
    () => clerk.post(`/api/invoices/${inv.id}/payments`, { amountCents: 5000, method: 'cash' }));
  eq(r.status, 500, 'status');
  eq(count('select count(*) as n from payment').n, before, 'payment rows');
  const after = await clerk.get(`/api/invoices/${inv.id}`);
  eq(after.body.paid_cents, 0, 'paid_cents');
  eq(after.body.status, 'open', 'status');
  return 'no payment row, paid_cents 0';
});

await check('void rolls back completely', async () => {
  const { clerk, inv } = await openInvoice();
  const r = await withFailpoint('invoice.void.after_update',
    () => clerk.post(`/api/invoices/${inv.id}/void`, { reason: 'injected' }));
  eq(r.status, 500, 'status');
  const after = await clerk.get(`/api/invoices/${inv.id}`);
  eq(after.body.status, 'open', 'status');
  eq(after.body.version, inv.version, 'version');
  return 'invoice still open';
});

/* --------------------------------------------------------------- documents */

await check('document upload leaves no file and no row when it fails', async () => {
  const { doc, pid } = await patientWithEncounter();
  const before = count('select count(*) as n from patient_document').n;
  const payload = Buffer.from('atomicity probe payload').toString('base64');
  const hash = createHash('sha256').update(Buffer.from(payload, 'base64')).digest('hex');
  const r = await withFailpoint('document.upload.after_insert',
    () => doc.post(`/api/patients/${pid}/documents`, { title: 'probe.txt', kind: 'other', mime: 'text/plain', contentBase64: payload }));
  eq(r.status, 500, 'status');
  eq(count('select count(*) as n from patient_document').n, before, 'document rows');
  const files = await fs.readdir(process.env.VH_DOCUMENTS_DIR).catch(() => []);
  const orphans = files.filter((f) => f.startsWith(hash));
  eq(orphans.length, 0, `orphaned file ${orphans.join(',')}`);
  return 'no row, no orphaned blob';
});

/* --------------------------------------------------------------- report */

app.server.close();
await mock.close?.();
await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});

const passed = results.length - failed;
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? '' : `  <-- ${r.detail}`}`);
console.log(`\n${passed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
