/**
 * Medical D — the clinical record: problem list, consultations with locking, imaging study metadata, and the chart
 * that ties them together with everything else the patient already has.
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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-medical-d-'));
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
const physician = await as('physician');
const admin = await as('admin');
const registrar = await as('registrar');

const enc = db.prepare('select id, patient_id from encounter order by id limit 1').get();
if (!enc) throw new Error('no encounter in the seed');
const patientId = enc.patient_id;

/* ------------------------------------------------------------------ problems (HM7-03) */

await check('a problem is recorded, listed as active and resolved with a date', async () => {
  const bad = await physician.post(`/api/patients/${patientId}/problems`, { description: '   ' });
  eq(bad.status, 400, 'a problem needs a description');

  const r = await physician.post(`/api/patients/${patientId}/problems`,
    { description: 'Type 2 diabetes', code: 'E11', onsetOn: '2020-05-01', encounterId: enc.id });
  eq(r.status, 201, `problem (${JSON.stringify(r.body).slice(0, 160)})`);
  eq(r.body.status, 'active', 'active on creation');
  assert(r.body.actor, 'the author is recorded');

  const active = await physician.get(`/api/patients/${patientId}/problems?status=active`);
  assert(active.body.some((p) => p.id === r.body.id), 'it is on the active list');

  const resolved = await physician.post(`/api/problems/${r.body.id}/resolve`, { note: 'Controlled on metformin' });
  eq(resolved.body.status, 'resolved', 'resolved');
  assert(resolved.body.resolved_on, 'with a date');
  const again = await physician.post(`/api/problems/${r.body.id}/resolve`, {});
  eq(again.status, 409, 'resolving twice is refused');
  return `${r.body.description} → resolved`;
});

await check('a problem cannot be attached to another patient\'s encounter', async () => {
  const other = db.prepare('select id, patient_id from encounter where patient_id <> ? limit 1').get(patientId);
  if (!other) return 'only one patient in the seed — skipped';
  const r = await physician.post(`/api/patients/${patientId}/problems`,
    { description: 'Wrong chart', encounterId: other.id });
  eq(r.status, 400, 'refused');
  eq(r.body.error, 'encounter_mismatch', 'named');
  return 'refused: encounter_mismatch';
});

/* ------------------------------------------------------------------ consultations (HM7-04) */

let consultationId = null;

await check('a consultation opens, closes and locks itself', async () => {
  const open = await physician.post(`/api/encounters/${enc.id}/consultation`, {});
  eq(open.status, 201, `consultation (${JSON.stringify(open.body).slice(0, 140)})`);
  eq(open.body.locked, 0, 'open and unlocked');
  consultationId = open.body.id;

  const twice = await physician.post(`/api/encounters/${enc.id}/consultation`, {});
  eq(twice.status, 409, 'one open consultation per encounter');
  eq(twice.body.error, 'consultation_open', 'named');

  const closed = await physician.post(`/api/consultations/${consultationId}/close`,
    { summary: 'Chest clear; continue metformin.', plan: 'Review in 3 months.' });
  eq(closed.body.locked, 1, 'closing locks it');
  assert(closed.body.closed_at, 'closed with a time');
  return 'opened → closed and locked';
});

await check('a locked consultation cannot be amended until a privileged unlock', async () => {
  const locked = await physician.post(`/api/consultations/${consultationId}/amend`, { summary: 'changed' });
  eq(locked.status, 409, 'amend refused while locked');
  eq(locked.body.error, 'consultation_locked', 'named');

  const noReason = await admin.post(`/api/consultations/${consultationId}/unlock`, {});
  eq(noReason.status, 400, 'unlock needs a reason');
  eq(noReason.body.error, 'reason_required', 'named');

  const refused = await physician.post(`/api/consultations/${consultationId}/unlock`, { reason: 'typo' });
  eq(refused.status, 403, 'a physician cannot unlock without patient.override');

  const unlocked = await admin.post(`/api/consultations/${consultationId}/unlock`, { reason: 'Correction requested by clinician' });
  eq(unlocked.body.locked, 0, 'unlocked by the privileged role');
  eq(unlocked.body.unlock_reason, 'Correction requested by clinician', 'the reason is kept');

  const amended = await physician.post(`/api/consultations/${consultationId}/amend`, { summary: 'Chest clear; metformin continued.' });
  eq(amended.body.summary, 'Chest clear; metformin continued.', 'amendment applied after the unlock');
  return 'locked → unlock (reasoned, privileged) → amended';
});

/* ------------------------------------------------------------------ imaging (HM7-10/11) */

await check('an imaging study records modality and counts, and holds no pixels', async () => {
  const order = await physician.post(`/api/encounters/${enc.id}/orders`,
    { kind: 'imaging', code: 'LOCAL CXR', label: 'Chest X-ray', priority: 'routine' });
  eq(order.status, 201, 'imaging order created');

  const wrong = await physician.post(`/api/orders/${order.body.id}/studies`, { modality: 'CT' });
  assert([200, 201].includes(wrong.status), `study on an imaging order is accepted (${JSON.stringify(wrong.body).slice(0, 120)})`);

  const noModality = await physician.post(`/api/orders/${order.body.id}/studies`, {});
  eq(noModality.status, 400, 'a study needs a modality');

  const bad = await physician.post(`/api/orders/${order.body.id}/studies`, { modality: 'CT', seriesCount: -1 });
  eq(bad.status, 400, 'negative counts are refused');

  const study = await physician.post(`/api/orders/${order.body.id}/studies`,
    { modality: 'CR', bodySite: 'Chest', studyInstanceUid: '1.2.840.113619.2.55.3', seriesCount: 2, instanceCount: 4 });
  eq(study.status, 201, `study (${JSON.stringify(study.body).slice(0, 160)})`);
  eq(study.body.modality, 'CR', 'modality kept');
  eq(study.body.instance_count, 4, 'instance count kept');
  assert(!('pixels' in study.body) && !('image' in study.body), 'no pixel payload is stored');

  const list = await physician.get(`/api/orders/${order.body.id}/studies`);
  assert(list.body.some((s) => s.id === study.body.id), 'the study is listed for the order');
  return `CR · 2 series · 4 instances · metadata only`;
});

/* ------------------------------------------------------------------ the chart (HM7-03) */

await check('the chart is one ordered timeline across the record', async () => {
  const chart = await physician.get(`/api/patients/${patientId}/chart`);
  eq(chart.status, 200, 'chart');
  eq(chart.body.patient.id, patientId, 'the right patient');
  assert(chart.body.problems.length >= 1, 'problems are on the chart');
  assert(chart.body.consultations.length >= 1, 'consultations are on the chart');
  const sections = new Set(chart.body.timeline.map((e) => e.section));
  for (const expected of ['encounter', 'problem', 'consultation', 'order']) {
    assert(sections.has(expected), `the timeline includes ${expected} (has ${[...sections].join(', ')})`);
  }
  const times = chart.body.timeline.map((e) => e.at);
  const sorted = [...times].sort();
  eq(times.join('|'), sorted.join('|'), 'the timeline is in time order');
  return `${chart.body.timeline.length} events · ${[...sections].join(', ')}`;
});

await check('the registrar can read the chart but not write a problem', async () => {
  const read = await registrar.get(`/api/patients/${patientId}/chart`);
  eq(read.status, 200, 'read allowed');
  const write = await registrar.post(`/api/patients/${patientId}/problems`, { description: 'Typed by reception' });
  eq(write.status, 403, 'writing a problem needs note.create');
  return 'read yes, write no';
});

/* ------------------------------------------------------------------ report */

const passed = results.length - failed;
console.log(`\nmedical D suite: ${passed}/${results.length} passed`);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? ` — ${r.detail}` : ` — ${r.detail}`}`);
if (failed) console.log(`\n${failed} failing`);
try { await app.server.close?.(); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
try { await app.close?.(); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
try { await mock.close?.(); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
try { await fs.rm(tmp, { recursive: true, force: true }); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
process.exit(failed ? 1 : 0);
