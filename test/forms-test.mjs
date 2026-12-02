/** Forms: versioned templates, typed validation, draft→completed lifecycle, immutability after completion. */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from '../server/index.mjs';
import { validate } from '../server/forms.mjs';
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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-form-'));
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

const FIELDS = [
  { key: 'weight_kg', label: 'Weight (kg)', type: 'number', required: true },
  { key: 'allergies', label: 'Known allergies', type: 'longtext', required: false },
  { key: 'smoker', label: 'Current smoker', type: 'boolean' },
  { key: 'pain_score', label: 'Pain score', type: 'select', options: ['none', 'mild', 'moderate', 'severe'], required: true },
  { key: 'review_date', label: 'Review date', type: 'date' },
];

let tplId, responseId;
await check('admin publishes a template with typed fields', async () => {
  const admin = await as('admin');
  const r = await admin.post('/api/forms/templates', { code: 'TRIAGE-ADULT', name: 'Adult triage form', fields: FIELDS });
  eq(r.status, 201, 'create template');
  eq(r.body.version, 1, 'version 1');
  eq(r.body.fields.length, 5, 'five fields');
  const req = r.body.fields.find((f) => f.key === 'weight_kg');
  eq(req.required, 1, 'required flag stored');
  const sel = r.body.fields.find((f) => f.key === 'pain_score');
  assert(Array.isArray(sel.options) && sel.options.length === 4, 'select options kept');
  tplId = r.body.id;
  const bad = await admin.post('/api/forms/templates', { code: 'X', name: 'X', fields: [] });
  eq(bad.status, 400, 'empty template refused');
  return `template ${tplId} v1 with 5 fields`;
});

await check('validation rejects wrong types, unknown keys and bad options', async () => {
  const tpl = { fields: FIELDS.map((f) => ({ ...f, required: f.required ? 1 : 0 })) };
  const ok = validate(tpl, { weight_kg: 82, pain_score: 'moderate', smoker: true, review_date: '2026-12-01' });
  eq(ok.length, 0, 'valid data passes');
  const probs = validate(tpl, { weight_kg: 'eighty', pain_score: 'agony', smoker: 'yes', review_date: '01-12-2026', extra: 1 });
  const keys = probs.map((p) => p.key + ':' + p.problem).sort();
  assert(keys.includes('weight_kg:not_a_number'), 'number type enforced');
  assert(keys.includes('pain_score:not_an_option'), 'option enforced');
  assert(keys.includes('smoker:not_a_boolean'), 'boolean type enforced');
  assert(keys.includes('review_date:not_a_date'), 'date format enforced');
  assert(keys.includes('extra:unknown_field'), 'unknown field rejected');
  return `${probs.length} problems detected`;
});

await check('a form starts as a draft that may be incomplete', async () => {
  const nurse = await as('nurse');
  const r = await nurse.post('/api/forms/responses', { templateId: tplId, patientId: 1, data: { weight_kg: 70 } });
  eq(r.status, 201, 'start');
  eq(r.body.status, 'draft', 'draft');
  responseId = r.body.id;
  const bad = await nurse.post('/api/forms/responses', { templateId: tplId, patientId: 1, data: { weight_kg: 'heavy' } });
  eq(bad.status, 400, 'invalid value refused at start');
  eq(bad.body.error, 'invalid_data', 'code');
  return `response ${responseId} drafting`;
});

await check('completing an incomplete form is refused with the missing fields', async () => {
  const nurse = await as('nurse');
  const r = await nurse.post(`/api/forms/responses/${responseId}/complete`, {});
  eq(r.status, 422, 'incomplete');
  eq(r.body.error, 'incomplete', 'code');
  const missing = (r.body.details?.problems ?? r.body.problems ?? []).map((p) => p.key);
  assert(missing.includes('pain_score'), `expected pain_score missing, got ${JSON.stringify(missing)}`);
  const still = await nurse.get(`/api/forms/responses/${responseId}`);
  eq(still.body.status, 'draft', 'still a draft');
  return `refused: missing ${missing.join(',')}`;
});

await check('a completed form is immutable', async () => {
  const nurse = await as('nurse');
  const saved = await nurse.post(`/api/forms/responses/${responseId}`, {
    data: { weight_kg: 70, pain_score: 'severe', allergies: 'penicillin', smoker: false, review_date: '2026-12-15' } });
  eq(saved.status, 200, 'save');
  eq(saved.body.version, 2, 'version bumped');
  const done = await nurse.post(`/api/forms/responses/${responseId}/complete`, {});
  eq(done.status, 200, 'complete');
  eq(done.body.status, 'completed', 'completed');
  assert(done.body.completed_at, 'timestamp');
  const editAfter = await nurse.post(`/api/forms/responses/${responseId}`, { data: { weight_kg: 71 } });
  eq(editAfter.status, 409, 'editing a completed form refused');
  eq(editAfter.body.error, 'not_draft', 'code');
  const twice = await nurse.post(`/api/forms/responses/${responseId}/complete`, {});
  eq(twice.status, 409, 'double completion refused');
  const events = done.body.events.map((e) => e.kind);
  assert(events.includes('started') && events.includes('completed'), `events: ${events}`);
  return `${events.length} events, locked after completion`;
});

await check('a template version bump does not change existing responses', async () => {
  const admin = await as('admin');
  const v2 = await admin.post('/api/forms/templates', { code: 'TRIAGE-ADULT', name: 'Adult triage form',
    fields: [...FIELDS, { key: 'triage_category', label: 'Triage category', type: 'select', options: ['red', 'amber', 'green'], required: true }],
    supersedesId: tplId });
  eq(v2.status, 201, 'v2 published');
  eq(v2.body.version, 2, 'version 2');
  const old = await admin.get(`/api/forms/responses/${responseId}`);
  eq(old.body.template_version, 1, 'the completed form keeps v1');
  eq(old.body.status, 'completed', 'still completed without the new required field');
  return 'v2 published, v1 response untouched';
});

await check('roles are enforced', async () => {
  const nurse = await as('nurse');
  eq((await nurse.post('/api/forms/templates', { code: 'Z', name: 'Z', fields: FIELDS })).status, 403, 'nurse cannot publish templates');
  const lab = await as('lab');
  eq((await lab.get('/api/forms/templates')).status, 403, 'lab has no forms access');
  const doc = await as('physician');
  eq((await doc.get('/api/forms/responses?patientId=1')).status, 200, 'physician can list responses');
  return 'nurse 403 on publish, lab 403, physician reads';
});

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(56)} ${r.detail}`);
console.log(`\nForms suite: ${results.length - failed}/${results.length} passed`);
await new Promise((r) => app.server.close(r));
await mock.close?.();
process.exit(failed ? 1 : 0);
