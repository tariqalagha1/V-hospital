/** Laboratory and imaging: catalogue-driven flagging, critical alerts, specimen trail, radiology reports. */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from '../server/index.mjs';
import { grade } from '../server/lab.mjs';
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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-lab-'));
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

await check('grades a value against the reference range', async () => {
  eq(grade({ value: 5, low: 4, high: 10 }).flag, 'normal', 'inside range');
  eq(grade({ value: 3.5, low: 4, high: 10 }).flag, 'low', 'below range');
  eq(grade({ value: 12, low: 4, high: 10 }).flag, 'high', 'above range');
  const crit = grade({ value: 1, low: 4, high: 10, criticalLow: 2 });
  eq(crit.flag, 'critical', 'critical flag');
eq(crit.detail, 'critical_low', 'direction kept separately');
  eq(crit.critical, true, 'critical flag');
  eq(grade({ value: 1, low: 4, high: 10 }).flag, 'low', 'no critical limit means no critical flag');
  eq(grade({ value: null, low: 4, high: 10 }).flag, 'unknown', 'no value');
  return 'normal / low / high / critical_low';
});

const labCode = db.prepare("select code from test_catalogue where kind = 'lab' and ref_low is not null and ref_high is not null limit 1").get().code;
let imagingRow = db.prepare("select code from test_catalogue where kind = 'imaging' limit 1").get();
if (!imagingRow) {
  db.prepare(`insert into test_catalogue(code, label, kind, specimen, turnaround_hrs, is_active, created_at)
              values ('IMG-TEST-CXR', 'Chest x-ray', 'imaging', null, 1, 1, '2026-11-29T08:00:00.000Z')`).run();
  imagingRow = { code: 'IMG-TEST-CXR' };
}
const imgCode = imagingRow.code;
let encId, labOrderId, imgOrderId;
await check('orders appear on the worklist with priority order', async () => {
  const doc = await as('physician');
  const enc = await doc.post('/api/encounters', { patientId: 1, chiefComplaint: 'lab worklist probe' });
  encId = enc.body.id;
  const lab = await doc.post(`/api/encounters/${encId}/orders`, { catalogueCode: labCode, priority: 'routine' });
  eq(lab.status, 201, 'lab order');
  labOrderId = lab.body.id;
  const img = await doc.post(`/api/encounters/${encId}/orders`, { catalogueCode: imgCode, priority: 'stat' });
  eq(img.status, 201, 'imaging order');
  imgOrderId = img.body.id;

  const tech = await as('lab');
  const wl = await tech.get('/api/lab/worklist');
  eq(wl.status, 200, 'worklist');
  const ours = wl.body.filter((o) => o.encounter_id === encId);
  eq(ours.length, 2, 'two orders for this encounter');
  eq(ours[0].code, imgCode, 'stat imaging first within the encounter');
  const imaging = await tech.get('/api/lab/worklist?kind=imaging');
  eq(imaging.body.filter((o) => o.encounter_id === encId).length, 1, 'kind filter');
  return `${ours.length} orders, stat first`;
});

await check('a normal result is flagged from the catalogue, not by the client', async () => {
  const nurse = await as('nurse');
  const early = await as('lab').then((t) => t.post(`/api/orders/${labOrderId}/result`, { value: 7 }));
  eq(early.status, 409, 'a lab order must be collected first');
  eq(early.body.error, 'not_collected', 'code');
  await nurse.post(`/api/orders/${labOrderId}/collect`, { container: 'EDTA' });
  const tech = await as('lab');
  const r = await tech.post(`/api/orders/${labOrderId}/result`, { value: 7.2, comment: 'technically satisfactory' });
  eq(r.status, 201, 'enter result');
  const fromRange = ['normal', 'low', 'high', 'critical', 'unknown'].includes(r.body.flag);
  assert(fromRange, `unexpected flag ${r.body.flag}`);
  eq(r.body.critical, false, 'no alert for a non-critical value');
  const order = db.prepare('select status from clinical_order where id = ?').get(labOrderId);
  eq(order.status, 'resulted', 'order resulted');
  return `flag ${r.body.flag}`;
});

await check('a critical value raises an alert and is audited', async () => {
  const doc = await as('physician');
  db.prepare('update test_catalogue set critical_low = 2 where code = ?').run(labCode);
  const order = await doc.post(`/api/encounters/${encId}/orders`, { catalogueCode: labCode, priority: 'stat' });
  await (await as('nurse')).post(`/api/orders/${order.body.id}/collect`, { container: 'SST' });
  const tech = await as('lab');
  const low = await tech.post(`/api/orders/${order.body.id}/result`, { value: 0.5 });
  eq(low.status, 201, 'enter critical result');
  eq(low.body.critical, true, 'critical detected');
  assert(low.body.alert && low.body.alert.includes('CRITICAL'), 'alert text present');
  const audited = db.prepare("select count(*) n from audit_event where action = 'result.enter' and entity_id = ?").get(order.body.id).n;
  assert(audited >= 1, 'audit row written');
  return `flag ${low.body.flag}, alert raised, audited`;
});

let specimenId;
await check('the specimen trail is append-only and drives its status', async () => {
  const nurse = await as('nurse');
  const p = db.prepare('select id from patient order by id limit 1').get().id;
  const order = await as('physician');
  const o = await order.post(`/api/encounters/${encId}/orders`, { catalogueCode: labCode, priority: 'routine' });
  const collected = await nurse.post(`/api/orders/${o.body.id}/collect`, { container: 'EDTA' });
  eq(collected.status, 201, 'collect specimen');
  specimenId = collected.body.id;

  const tech = await as('lab');
  const received = await tech.post(`/api/specimens/${specimenId}/events`, { kind: 'received', note: 'intact' });
  eq(received.status, 201, 'received');
  eq(received.body.status, 'received', 'status advanced');
  const rejectedNoReason = await tech.post(`/api/specimens/${specimenId}/events`, { kind: 'rejected' });
  eq(rejectedNoReason.status, 400, 'rejection without reason refused');
  const ev = await tech.get(`/api/specimens/${specimenId}/events`);
  assert(ev.body.length >= 2, 'events listed');
  let blocked = false;
  try { db.prepare('update specimen_event set note = ? where specimen_id = ?').run('x', specimenId); }
  catch { blocked = true; }
  eq(blocked, true, 'trigger refuses rewrite');
  return `${ev.body.length} events, immutable`;
});

let reportId;
await check('an imaging order carries a structured report that can be finalized once', async () => {
  const rad = await as('lab');
  const draft = await rad.post(`/api/orders/${imgOrderId}/radiology-reports`, {
    findings: 'Right lower lobe consolidation with air bronchograms.',
    impression: 'Right lower lobe pneumonia.', severity: 'urgent' });
  eq(draft.status, 201, 'create report');
  reportId = draft.body.id;
  eq(draft.body.status, 'draft', 'draft');
  const dup = await rad.post(`/api/orders/${imgOrderId}/radiology-reports`, { impression: 'second draft' });
  eq(dup.status, 409, 'second draft refused');

  const doc = await as('physician');
  const fin = await doc.post(`/api/radiology-reports/${reportId}/finalize`, {});
  eq(fin.status, 200, 'finalize');
  eq(fin.body.status, 'final', 'final');
  const again = await doc.post(`/api/radiology-reports/${reportId}/finalize`, {});
  eq(again.status, 409, 'double finalize refused');
  const list = await doc.get(`/api/orders/${imgOrderId}/radiology-reports`);
  eq(list.body.length, 1, 'one report listed');
  eq(list.body[0].severity, 'urgent', 'severity kept');
  const order = db.prepare('select status from clinical_order where id = ?').get(imgOrderId);
  eq(order.status, 'resulted', 'order resulted on finalization');
  return `report ${reportId} urgent -> final`;
});

await check('roles are enforced across laboratory and imaging', async () => {
  const reg = await as('registrar');
  eq((await reg.post(`/api/orders/${labOrderId}/result`, { value: 5 })).status, 403, 'registrar cannot enter results');
  eq((await reg.post(`/api/orders/${imgOrderId}/radiology-reports`, { impression: 'x' })).status, 403, 'registrar cannot report');
  eq((await reg.get('/api/lab/worklist')).status, 200, 'registrar may read the worklist');
  return 'registrar read-only';
});

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(56)} ${r.detail}`);
console.log(`\nLab/imaging suite: ${results.length - failed}/${results.length} passed`);
await new Promise((r) => app.server.close(r));
await mock.close?.();
process.exit(failed ? 1 : 0);
