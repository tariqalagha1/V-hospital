/** Exports: CSV for invoices, payments and the finance report, with role gating and no leakage. */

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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-export-'));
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

const raw = async (role, p) => {
  const client = await as(role);
  const cookie = [...client.jar].map(([k, v]) => k + '=' + v).join('; ');
  const res = await fetch(base + p, { headers: { cookie } });
  return { status: res.status, type: res.headers.get('content-type') ?? '', disp: res.headers.get('content-disposition') ?? '', body: await res.text() };
};
const lines = (csv) => csv.trim().split(String.fromCharCode(10)).map((l) => l.replace(String.fromCharCode(13), ''));

await check('the invoice export is a quoted CSV with a header', async () => {
  const billing = await as('billing');
  const inv = await billing.post('/api/invoices', { patientId: 1 });
  eq(inv.status, 201, 'invoice created');
  const r = await raw('billing', '/api/exports/invoices.csv');
  eq(r.status, 200, 'status');
  assert(r.type.includes('text/csv'), 'content type');
  assert(r.disp.includes('attachment'), 'download header');
  const rows = lines(r.body);
  eq(rows[0], 'number,status,patient,issued_at,total_cents,paid_cents,balance_cents', 'header');
  assert(rows.length >= 2, 'at least one invoice row');
  assert(rows[1].startsWith('"'), 'fields quoted');
  return `${rows.length - 1} invoice row(s)`;
});

await check('the payment export carries method and cashier', async () => {
  const r = await raw('admin', '/api/exports/payments.csv');
  eq(r.status, 200, 'status');
  const rows = lines(r.body);
  eq(rows[0], 'id,received_at,method,amount_cents,invoice,taken_by', 'header');
  return `${rows.length - 1} payment row(s)`;
});

await check('the finance export reconciles to the report totals', async () => {
  const r = await raw('admin', '/api/exports/finance.csv');
  eq(r.status, 200, 'status');
  const rows = lines(r.body);
  eq(rows[0], 'section,key,value_cents', 'header');
  const get = (k) => Number((rows.find((x) => x.endsWith('"' + k + '",' ) || x.includes(',"' + k + '",')) ?? '').split(',').pop());
  const rep = await (await as('admin')).get('/api/reports/finance');
  eq(rep.status, 200, 'report');
  const net = get('net');
  assert(Number.isFinite(net), 'net present in the export');
  eq(net, rep.body.netCents ?? 0, 'export net equals the report net');
  return `net ${net}c matches the report`;
});

await check('roles without reporting rights are refused', async () => {
  eq((await raw('nurse', '/api/exports/invoices.csv')).status, 403, 'nurse refused');
  eq((await raw('lab', '/api/exports/payments.csv')).status, 403, 'lab refused');
  eq((await raw('billing', '/api/exports/invoices.csv')).status, 200, 'billing may export');
  return 'nurse/lab 403, billing 200';
});

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(56)} ${r.detail}`);
console.log(`\nExports suite: ${results.length - failed}/${results.length} passed`);
await new Promise((r) => app.server.close(r));
await mock.close?.();
process.exit(failed ? 1 : 0);
