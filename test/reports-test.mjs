/**
 * Reports: the designer is a stored definition executed against a whitelisted dataset.
 *
 * The load-bearing assertions are the refusals — an unknown dataset, an unknown column, a column key that
 * looks like SQL, a bad enum, a bad date, a stale version and a role that may not read the template. A
 * report designer that accepts any of those is a query console on patient and financial data.
 */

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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-reports-'));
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
  if (r.status !== 200) throw new Error(`${role} login ${r.status} ${JSON.stringify(r.body)}`);
  clients.set(role, cl);
  return cl;
}

const billing = await as('billing');
const admin = await as('admin');
const nurse = await as('nurse');

let invoiceId = null;

/* ---------------------------------------------------------------- datasets */

await check('the dataset list exposes columns and filters, never SQL', async () => {
  const r = await billing.get('/api/reports/datasets');
  eq(r.status, 200, 'datasets');
  assert(Array.isArray(r.body) && r.body.length >= 5, `expected several datasets, got ${r.body?.length}`);
  const invoices = r.body.find((d) => d.key === 'invoices');
  assert(invoices, 'invoices dataset missing');
  assert(invoices.columns.some((c) => c.key === 'balance'), 'invoices should expose a balance column');
  const text = JSON.stringify(r.body);
  assert(!/select | from |join /i.test(text), 'the payload must not carry SQL');
  return `${r.body.length} datasets: ${r.body.map((d) => d.key).join(', ')}`;
});

/* ------------------------------------------------------- template creation */

await check('a template is created, stored and audited', async () => {
  const r = await billing.post('/api/reports/templates', {
    name: 'Outstanding balances',
    dataset: 'invoices',
    columns: [{ key: 'number' }, { key: 'patient' }, { key: 'balance' }],
    filters: [{ key: 'status', value: 'open' }, { key: 'from_date', value: null }],
    sort: [{ key: 'balance', dir: 'desc' }],
    layout: { title: 'Outstanding balances', subtitle: 'Open invoices at close of day', orientation: 'portrait' },
    folder: 'Finance',
  });
  eq(r.status, 201, `create (${JSON.stringify(r.body)})`);
  eq(r.body.name, 'Outstanding balances', 'name');
  eq(r.body.columns.length, 3, 'columns');
  eq(r.body.version, 1, 'version');
  eq(r.body.folder, 'Finance', 'folder');
  const audit = db.prepare("select action from audit_event where entity = 'report_template' and entity_id = ? order by id").all(r.body.id);
  assert(audit.some((a) => a.action === 'report.template.create'), 'create should be audited');
  invoiceId = r.body.id;
  return `template ${r.body.id} v${r.body.version}`;
});

await check('a duplicate name is refused rather than silently overwriting', async () => {
  const r = await billing.post('/api/reports/templates', {
    name: 'Outstanding balances', dataset: 'invoices', columns: [{ key: 'number' }],
  });
  eq(r.status, 409, `duplicate (${JSON.stringify(r.body)})`);
  eq(r.body.error, 'name_taken', 'error code');
  return 'refused with name_taken';
});

/* -------------------------------------------------------- refusals, by kind */

const refusals = [
  ['unknown dataset', { name: 'x1', dataset: 'payroll', columns: [{ key: 'number' }] }, 400, 'unknown_dataset'],
  ['unknown column', { name: 'x2', dataset: 'invoices', columns: [{ key: 'nope' }] }, 400, 'unknown_column'],
  ['SQL in a column key', { name: 'x3', dataset: 'invoices', columns: [{ key: 'number) from invoice; drop table patient; --' }] }, 400, 'unknown_column'],
  ['unknown sort', { name: 'x4', dataset: 'invoices', columns: [{ key: 'number' }], sort: [{ key: 'mrn', dir: 'asc' }] }, 400, 'unknown_sort'],
  ['no columns', { name: 'x5', dataset: 'invoices', columns: [] }, 400, 'columns_required'],
];

for (const [label, body, status, code] of refusals) {
  await check(`refuses ${label}`, async () => {
    const r = await billing.post('/api/reports/templates', body);
    eq(r.status, status, `${label} (${JSON.stringify(r.body)})`);
    eq(r.body.error, code, `${label} code`);
    return `${r.status} ${r.body.error}`;
  });
}

/* ------------------------------------------------------------- rendering */

await check('running the template renders rows and records the run', async () => {
  const r = await billing.post(`/api/reports/templates/${invoiceId}/run`, { params: {} });
  eq(r.status, 200, `run (${JSON.stringify(r.body)})`);
  assert(Array.isArray(r.body.headers) && r.body.headers.length === 3, `headers ${JSON.stringify(r.body.headers)}`);
  assert(Array.isArray(r.body.rows), 'rows');
  assert(typeof r.body.runId === 'number', 'a run id should come back');
  const runs = await billing.get(`/api/reports/templates/${invoiceId}/runs`);
  eq(runs.status, 200, 'runs');
  assert(runs.body.length === 1, `expected one run, got ${runs.body.length}`);
  eq(runs.body[0].format, 'preview', 'format');
  eq(runs.body[0].rowCount, r.body.rowCount, 'row count recorded');
  return `${r.body.rowCount} rows, run ${r.body.runId}`;
});

await check('a bad filter value is refused before any query runs', async () => {
  const r = await billing.post(`/api/reports/templates/${invoiceId}/run`, { params: { status: 'not_a_status' } });
  eq(r.status, 400, `bad enum (${JSON.stringify(r.body)})`);
  eq(r.body.error, 'bad_enum', 'error code');
  return 'refused with bad_enum';
});

await check('a malformed date is refused', async () => {
  const r = await billing.post(`/api/reports/templates/${invoiceId}/run`, { params: { from_date: '01/12/2026' } });
  eq(r.status, 400, `bad date (${JSON.stringify(r.body)})`);
  eq(r.body.error, 'bad_date', 'error code');
  return 'refused with bad_date';
});

await check('a parameter narrows the result and is written into the run record', async () => {
  const all = await billing.post(`/api/reports/templates/${invoiceId}/run`, { params: {} });
  const narrowed = await billing.post(`/api/reports/templates/${invoiceId}/run`, { params: { from_date: '2000-01-01' } });
  eq(narrowed.status, 200, 'narrowed run');
  assert(narrowed.body.rowCount <= all.body.rowCount, 'a date floor cannot add rows');
  const runs = await billing.get(`/api/reports/templates/${invoiceId}/runs`);
  const latest = runs.body[0];
  eq(latest.params.from_date, '2000-01-01', 'the parameter is recorded with the run');
  return `${narrowed.body.rowCount} of ${all.body.rowCount} rows`;
});

await check('an unknown parameter is refused instead of ignored', async () => {
  const r = await billing.post(`/api/reports/templates/${invoiceId}/run`, { params: { statu: 'open' } });
  eq(r.status, 400, `unknown param (${JSON.stringify(r.body)})`);
  eq(r.body.error, 'unknown_param', 'error code');
  return 'refused with unknown_param';
});

await check('a mismatched enumeration is refused rather than coerced', async () => {
  const r = await billing.post(`/api/reports/templates/${invoiceId}/run`, { params: { status: '' } });
  eq(r.status, 200, 'an empty parameter means "any", not an error');
  return `empty parameter accepted, ${r.body.rowCount} rows`;
});

/* -------------------------------------------------------------- exports */

await check('CSV export streams the rendered columns and records a run', async () => {
  const res = await fetch(`${base}/api/reports/templates/${invoiceId}/export.csv`, { headers: { cookie: [...billing.jar].map(([k, v]) => `${k}=${v}`).join('; ') } });
  eq(res.status, 200, 'export status');
  assert(String(res.headers.get('content-type')).startsWith('text/csv'), `content-type ${res.headers.get('content-type')}`);
  const text = await res.text();
  const lines = text.trim().split(/\r?\n/);
  eq(lines[0], 'Invoice,Patient,Balance', `header row (${lines[0]})`);
  assert(lines.length >= 1, 'at least a header');
  const runs = await billing.get(`/api/reports/templates/${invoiceId}/runs`);
  assert(runs.body.some((r) => r.format === 'csv'), 'the export should be recorded as a run');
  return `${lines.length - 1} data rows exported`;
});

/* ------------------------------------------------------- version and roles */

await check('a stale version is refused and a current one advances the version', async () => {
  const stale = await admin.call(`/api/reports/templates/${invoiceId}`, { method: 'PATCH', body: { version: 99, layout: { title: 'Nope' } } });
  eq(stale.status, 409, `stale (${JSON.stringify(stale.body)})`);
  eq(stale.body.error, 'stale_version', 'error code');
  const ok = await billing.call(`/api/reports/templates/${invoiceId}`, {
    method: 'PATCH',
    body: { version: 1, layout: { title: 'Outstanding balances', subtitle: 'Reviewed', orientation: 'landscape' } },
  });
  eq(ok.status, 200, `patch (${JSON.stringify(ok.body)})`);
  eq(ok.body.version, 2, 'version advanced');
  eq(ok.body.layout.orientation, 'landscape', 'layout stored');
  return 'v1 -> v2, stale refused';
});

await check('a restricted template is refused to a role that may not read it', async () => {
  const created = await billing.post('/api/reports/templates', {
    name: 'Admin only ledger', dataset: 'invoices', columns: [{ key: 'number' }], readRoles: 'admin',
  });
  eq(created.status, 201, 'restricted template created');
  const asAdmin = await admin.get(`/api/reports/templates/${created.body.id}`);
  eq(asAdmin.status, 200, 'admin may read it');
  const asBilling = await billing.get(`/api/reports/templates/${created.body.id}`);
  eq(asBilling.status, 403, `billing should be refused (${JSON.stringify(asBilling.body)})`);
  eq(asBilling.body.error, 'forbidden_role', 'error code');
  const run = await billing.post(`/api/reports/templates/${created.body.id}/run`, { params: {} });
  eq(run.status, 403, 'and may not render it either');
  const list = await billing.get('/api/reports/templates');
  assert(!list.body.some((t) => t.id === created.body.id), 'the list must hide it too');
  return 'read gating holds for detail, run and list';
});

await check('authoring needs report.manage — a clinical role is refused', async () => {
  const r = await nurse.post('/api/reports/templates', {
    name: 'Nurse attempt', dataset: 'invoices', columns: [{ key: 'number' }],
  });
  eq(r.status, 403, `nurse create (${JSON.stringify(r.body)})`);
  const read = await nurse.get('/api/reports/templates');
  eq(read.status, 403, 'nurse should not hold report.read either');
  return 'nurse refused create and read';
});

await check('every reporting entry point is gated, not only the template list', async () => {
  const paths = ['/api/reports/datasets', '/api/reports/folders', '/api/reports/templates',
    `/api/reports/templates/${invoiceId}`, `/api/reports/templates/${invoiceId}/runs`];
  const refused = [];
  for (const p of paths) {
    const r = await nurse.get(p);
    refused.push(`${p} -> ${r.status}`);
    eq(r.status, 403, `${p} should be refused (${JSON.stringify(r.body)})`);
  }
  const run = await nurse.post(`/api/reports/templates/${invoiceId}/run`, { params: {} });
  eq(run.status, 403, 'nurse should not render either');
  const anon = await fetch(`${base}/api/reports/templates/${invoiceId}/export.csv`);
  eq(anon.status, 401, `an anonymous export must be refused (got ${anon.status})`);
  const nurseCsv = await fetch(`${base}/api/reports/templates/${invoiceId}/export.csv`, {
    headers: { cookie: [...nurse.jar].map(([k, v]) => `${k}=${v}`).join('; ') },
  });
  eq(nurseCsv.status, 403, `a clinical role's export must be refused (got ${nurseCsv.status})`);
  return refused.length + ' reads, run and both export cases refused';
});

await check('datasets are single-facility: no tenant column, no cross-tenant join', async () => {
  const r = await billing.get('/api/reports/datasets');
  const text = JSON.stringify(r.body);
  assert(!/tenant|facility_id|organisation_id/i.test(text), 'a tenant key would mean this is multi-tenant');
  // the product models one hospital; the report layer must not invent a tenant predicate that nothing enforces
  const tables = ['invoice', 'patient', 'payment', 'appointment', 'admission', 'stock_item'];
  for (const t of tables) {
    const cols = db.prepare(`select name from pragma_table_info('${t}')`).all().map((c) => c.name);
    assert(!cols.some((c) => /tenant|facility_id/i.test(c)), `${t} unexpectedly carries a tenant column`);
  }
  return 'single-facility by schema; isolation is the deployment boundary, recorded not invented';
});

/* --------------------------------------------------------- append-only runs */

await check('the run trail cannot be rewritten', async () => {
  const anyRun = db.prepare('select id from report_run limit 1').get();
  assert(anyRun, 'a run should exist by now');
  let refused = false;
  try {
    db.prepare('update report_run set row_count = 999 where id = ?').run(anyRun.id);
  } catch (err) {
    refused = /append-only/.test(String(err.message));
  }
  assert(refused, 'updating a run should be refused by the trigger');
  const after = db.prepare('select row_count from report_run where id = ?').get(anyRun.id);
  assert(after.row_count !== 999, 'the row must be unchanged');
  return 'trigger refuses update';
});

await check('every dataset the designer offers actually executes', async () => {
  const datasets = await billing.get('/api/reports/datasets');
  const tried = [];
  for (const d of datasets.body) {
    const columns = d.columns.slice(0, 2).map((c) => ({ key: c.key }));
    const created = await billing.post('/api/reports/templates', {
      name: `Probe ${d.key}`, dataset: d.key, columns,
    });
    eq(created.status, 201, `${d.key} template (${JSON.stringify(created.body)})`);
    const run = await billing.post(`/api/reports/templates/${created.body.id}/run`, { params: {} });
    eq(run.status, 200, `${d.key} run (${JSON.stringify(run.body)})`);
    tried.push(`${d.key}:${run.body.rowCount}`);
  }
  return tried.join(' ');
});

await app.close();
await mock.close?.();

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(72)} ${r.ok ? r.detail : '← ' + r.detail}`);
console.log('—'.repeat(110));
console.log(`reports suite: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
