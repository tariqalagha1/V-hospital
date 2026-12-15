/** S1-13 (F-13) — one audit helper across the shared core; patient/money/stock writes leave audit rows. */

process.env.VH_KEY_PASSPHRASE = process.env.VH_KEY_PASSPHRASE || 's1-audit-test-passphrase-0001';
process.env.VH_SCRYPT_N = process.env.VH_SCRYPT_N || '16384';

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

await check('no server module bypasses the canonical audit helper', async () => {
  const dir = path.join(process.cwd(), 'server');
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.mjs'));
  const offenders = [];
  for (const f of files) {
    const text = await fs.readFile(path.join(dir, f), 'utf8');
    if (/insert into audit_event/i.test(text)) offenders.push(`${f} writes audit_event directly`);
    if (/function\s+audit\s*\(/.test(text)) offenders.push(`${f} defines a local audit helper`);
  }
  assert(offenders.length === 0, offenders.join('; '));
  const reports = await fs.readFile(path.join(dir, 'reports.mjs'), 'utf8');
  assert(/import \{ audit \} from '\.\.\/db\/lib\.mjs'/.test(reports), 'reports.mjs does not import the canonical audit helper');
  return `${files.length} server modules use the single helper`;
});

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-auditcov-'));
const app = await createServer({ dbFile: path.join(tmp, 'vh.db'), allowInsecureConfig: true, env: { ...process.env, VH_MODE: 'test', VH_SCRYPT_N: '16384', VH_LOG_LEVEL: 'error' } });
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
const auditFor = (action, entity) => app.db.prepare('select * from audit_event where action = ? and entity = ? order by id desc limit 1').get(action, entity);

try {
  await check('patient registration writes the canonical audit row', async () => {
    const reg = await as('registrar');
    const r = await reg.post('/api/patients', { givenName: 'Audit', familyName: 'Coverage', dateOfBirth: '1991-02-03', sex: 'male' });
    eq(r.status, 201, JSON.stringify(r.body));
    const row = auditFor('patient.register', 'patient');
    assert(row && row.entity_id === r.body.id, 'patient.register audit row missing');
    assert(row.actor_id != null, 'actor id missing');
    return `patient #${r.body.id} audited`;
  });

  await check('invoice and payment writes are audited', async () => {
    const reg = await as('registrar');
    const pat = await reg.post('/api/patients', { givenName: 'Audit', familyName: 'Money', dateOfBirth: '1988-04-05', sex: 'female' });
    eq(pat.status, 201, JSON.stringify(pat.body));
    const bill = await as('billing');
    const inv = await bill.post('/api/invoices', { patientId: pat.body.id, lines: [{ description: 'Audit service', qty: 1, unitCents: 2500 }] });
    eq(inv.status, 201, JSON.stringify(inv.body));
    const pay = await bill.post(`/api/invoices/${inv.body.id}/payments`, { amountCents: 2500, method: 'cash', idempotencyKey: 'audit-pay-1' });
    eq(pay.status, 201, JSON.stringify(pay.body));
    assert(auditFor('invoice.create', 'invoice')?.entity_id === inv.body.id, 'invoice.create audit missing');
    assert(auditFor('payment.take', 'invoice')?.entity_id === inv.body.id, 'payment.take audit missing');
    return `invoice #${inv.body.id} and payment audited`;
  });

  await check('stock receipt and adjustment writes are audited', async () => {
    const ph = await as('physician');
    const rec = await ph.post('/api/stock/receipt', { drugCode: 'AMOX-500', units: 4, lot: 'LOT-AUDIT-COV', expiresOn: '2030-06-30' });
    eq(rec.status, 201, JSON.stringify(rec.body));
    assert(auditFor('stock.receipt', 'stock_item'), 'stock.receipt audit missing');
    const adj = await ph.post('/api/stock/adjustment', { drugCode: 'AMOX-500', units: 1, reason: 'audit coverage check' });
    assert([200, 201].includes(adj.status), `adjustment status ${adj.status} ${JSON.stringify(adj.body)}`);
    assert(auditFor('stock.adjust', 'stock_item'), 'stock.adjust audit missing');
    return 'stock.receipt + stock.adjust audited';
  });

  await check('report template creation uses the canonical helper with actor label support', async () => {
    const bill = await as('billing');
    const r = await bill.post('/api/reports/templates', { name: 'Audit coverage report', dataset: 'invoices', columns: [{ key: 'number' }] });
    assert([200, 201].includes(r.status), JSON.stringify(r.body));
    const row = auditFor('report.template.create', 'report_template');
    assert(row, 'report.template.create audit missing');
    assert(row.actor_id != null, 'actor id missing on report audit');
    return 'report.template.create audited';
  });
} finally {
  await app.close();
}

for (const r of results) console.log(`${r.ok ? 'ok' : 'FAIL'} ${r.name}${r.ok ? '' : ' — ' + r.detail}`);
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
