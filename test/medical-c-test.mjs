/**
 * Medical C — patient materials and the treatment-plan code workflow.
 *
 *   HM7-25 PatientMaterials — a kit issued to a patient consumes stock, carries the cost of the lots it drew and is
 *                             billed once per issue; a return puts the units back into those same lots.
 *   HM7-27 TreatmentPlanCodesWorkflow — a template of coded steps with day offsets, assigned to an encounter,
 *                             completed or dismissed with the reason kept, printed as a code list.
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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-medical-c-'));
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
const nurse = await as('nurse');
const admin = await as('admin');

const enc = db.prepare('select id, patient_id from encounter order by id limit 1').get();
if (!enc) throw new Error('the seeded database has no encounter');

const itemA = 'PARA-500';
const itemB = 'IBU-400';
const startA = db.prepare('select on_hand from stock_item where drug_code = ?').get(itemA).on_hand;
const startB = db.prepare('select on_hand from stock_item where drug_code = ?').get(itemB).on_hand;

/* ------------------------------------------------------------------ HM7-25 kits and issues */

await check('a kit is defined from catalogue items, and a duplicate is refused', async () => {
  const r = await physician.post('/api/boms', {
    code: 'KIT-ED-1', name: 'ED starter kit',
    lines: [{ itemCode: itemA, qty: 2 }, { itemCode: itemB, qty: 1 }],
  });
  eq(r.status, 201, `bom (${JSON.stringify(r.body).slice(0, 160)})`);
  eq(r.body.lines.length, 2, 'two components');

  const dup = await physician.post('/api/boms', { code: 'KIT-ED-1', name: 'Again', lines: [{ itemCode: itemA, qty: 1 }] });
  eq(dup.status, 409, 'duplicate refused');
  const bad = await physician.post('/api/boms', { code: 'KIT-X', name: 'X', lines: [{ itemCode: 'NOPE', qty: 1 }] });
  eq(bad.status, 400, 'unknown item refused');
  return `${r.body.code} · ${r.body.lines.length} items`;
});

await check('issuing a kit consumes each component and bills it once', async () => {
  await admin.post('/api/tariffs', { code: itemA, description: 'Paracetamol 500mg', kind: 'drug', unitCents: 120 });
  const before = db.prepare('select on_hand from stock_item where drug_code = ?').get(itemA).on_hand;

  const r = await physician.post(`/api/encounters/${enc.id}/materials`, { bomCode: 'KIT-ED-1' });
  eq(r.status, 201, `issue (${JSON.stringify(r.body).slice(0, 180)})`);
  eq(r.body.issued.length, 2, 'two materials issued');
  const after = db.prepare('select on_hand from stock_item where drug_code = ?').get(itemA).on_hand;
  eq(after, before - 2, 'two units left the shelf');

  const rows = db.prepare('select * from patient_material where encounter_id = ? order by id').all(enc.id);
  eq(rows.length, 2, 'two material rows');
  assert(rows.every((m) => Number.isInteger(m.unit_cost_cents)), 'each records the cost of the lots it drew');
  assert(r.body.issued.every((i) => i.uncostedCost === true), 'the seeded lots are uncosted, and that is reported not hidden');
  const charged = rows.find((m) => m.item_code === itemA);
  eq(charged.charged_cents, 240, '2 × 120c from the tariff');

  const lines = db.prepare("select * from invoice_line where kind = 'drug' and ref_id = ?").all(charged.id);
  eq(lines.length, 1, 'one invoice line for the issue');
  eq(lines[0].price_code, itemA, 'naming the tariff');

  const again = await physician.post(`/api/encounters/${enc.id}/materials`, { items: [{ drugCode: itemA, qty: 1 }] });
  eq(again.status, 201, 'a second issue is its own event');
  const secondLine = db.prepare("select count(*) as n from invoice_line where kind = 'drug' and ref_id = ?")
    .get(again.body.issued[0].id).n;
  eq(secondLine, 1, 'and is billed on its own material row, not on the first');
  return `2 materials · ${charged.charged_cents}c charged`;
});

await check('a costed lot gives the material its real cost', async () => {
  const fresh = `MAT-${Date.now() % 100000}`;
  db.prepare(`insert into drug_catalogue (code, name, form, strength, route, default_dose, default_freq, is_controlled,
              is_active, dispense_unit) values (?, 'Costed material', 'tablet', '5mg', 'PO', '1', 'daily', 0, 1, 'TABLET')`).run(fresh);
  const opened = await physician.post('/api/stock/opening',
    { lines: [{ drugCode: fresh, lot: 'COST-1', expiresOn: '2030-01-01', qty: 4, unitCostCents: 320 }] });
  eq(opened.status, 201, 'open costed stock');

  const r = await physician.post(`/api/encounters/${enc.id}/materials`, { items: [{ drugCode: fresh, qty: 3 }] });
  eq(r.status, 201, `issue (${JSON.stringify(r.body).slice(0, 140)})`);
  eq(r.body.issued[0].unitCost, 320, 'the cost is the lot cost');
  eq(r.body.issued[0].uncostedCost, false, 'and it is known');
  eq(db.prepare('select unit_cost_cents from patient_material where id = ?').get(r.body.issued[0].id).unit_cost_cents, 320,
    'stored on the material');
  return '3 units at 320c';
});

await check('returning material puts the units back into the lots they came from', async () => {
  const row = db.prepare("select * from patient_material where item_code = ? and status = 'issued' order by id limit 1").get(itemA);
  const onHand = db.prepare('select on_hand from stock_item where drug_code = ?').get(itemA).on_hand;

  const noReason = await physician.post(`/api/materials/${row.id}/return`, {});
  eq(noReason.status, 400, 'a return needs a reason');
  eq(noReason.body.error, 'reason_required', 'named');

  const r = await physician.post(`/api/materials/${row.id}/return`, { reason: 'Kit not used' });
  assert([200, 201].includes(r.status), `return (${JSON.stringify(r.body).slice(0, 140)})`);
  eq(r.body.status, 'returned', 'marked returned');
  eq(db.prepare('select on_hand from stock_item where drug_code = ?').get(itemA).on_hand, onHand + row.qty, 'stock back on the shelf');
  eq(r.body.charged_cents, 0, 'the charge is reversed');

  const again = await physician.post(`/api/materials/${row.id}/return`, { reason: 'Again' });
  eq(again.status, 409, 'a returned material cannot be returned twice');
  return `${row.qty} units back · charge reversed`;
});

/* ------------------------------------------------------------------ HM7-27 plan workflow */

await check('a plan template is a timetable of coded steps', async () => {
  const r = await physician.post('/api/treatment-plans/templates', {
    code: 'WOUND-7', name: 'Wound review (7 days)',
    entries: [
      { code: 'PROC-DRESS', name: 'Dressing change', daysAfterStart: 0 },
      { code: 'PROC-REVIEW', name: 'Wound review', daysAfterStart: 7 },
    ],
  });
  eq(r.status, 201, `template (${JSON.stringify(r.body).slice(0, 160)})`);
  eq(r.body.entries.length, 2, 'two steps');
  const dup = await physician.post('/api/treatment-plans/templates', { code: 'WOUND-7', name: 'Again', entries: [{ code: 'X', name: 'X' }] });
  eq(dup.status, 409, 'duplicate template refused');
  const bad = await physician.post('/api/treatment-plans/templates', { code: 'P-2', name: 'Bad', entries: [{ code: '', name: 'x' }] });
  eq(bad.status, 400, 'a step without a code is refused');
  return 'WOUND-7 · 2 steps';
});

let planId = null;

await check('assigning the plan turns day offsets into due dates', async () => {
  const r = await physician.post(`/api/encounters/${enc.id}/treatment-plan`, { templateCode: 'WOUND-7', startDate: '2027-01-04' });
  eq(r.status, 201, `assign (${JSON.stringify(r.body).slice(0, 180)})`);
  planId = r.body.id;
  eq(r.body.entries.length, 2, 'both steps scheduled');
  eq(r.body.entries[0].due_on, '2027-01-04', 'the day-0 step is due at the start');
  eq(r.body.entries[1].due_on, '2027-01-11', 'and the day-7 step a week later');
  const twice = await physician.post(`/api/encounters/${enc.id}/treatment-plan`, { templateCode: 'WOUND-7' });
  eq(twice.status, 409, 'an encounter cannot have two active plans');
  eq(twice.body.error, 'plan_active', 'named');
  return `plan ${planId} · due ${r.body.entries[0].due_on} and ${r.body.entries[1].due_on}`;
});

await check('completing a step needs the clinical role, and the plan closes itself', async () => {
  const plan = await physician.get(`/api/treatment-plans/${planId}`);
  const [first, second] = plan.body.entries;

  const nurseTry = await nurse.post(`/api/treatment-plans/${planId}/entries/${first.id}/complete`, {});
  eq(nurseTry.status, 403, 'a nurse cannot complete a plan step');

  const done = await physician.post(`/api/treatment-plans/${planId}/entries/${first.id}/complete`, { note: 'Dressing changed' });
  eq(done.body.status, 'active', 'still active with one step left');
  eq(done.body.pending, 1, 'one pending');

  const closed = await physician.post(`/api/treatment-plans/${planId}/entries/${second.id}/complete`, {});
  eq(closed.body.status, 'completed', 'the plan closes when nothing is pending');
  eq(closed.body.pending, 0, 'nothing pending');
  const again = await physician.post(`/api/treatment-plans/${planId}/entries/${first.id}/complete`, {});
  eq(again.status, 409, 'a closed plan cannot be worked further');
  return 'one step by one step, then completed';
});

await check('a step can be dismissed with a reason instead of done', async () => {
  const plan = await physician.post(`/api/encounters/${enc.id}/treatment-plan`, { templateCode: 'WOUND-7', startDate: '2027-02-01' });
  const entryId = plan.body.entries[0].id;
  const noReason = await physician.post(`/api/treatment-plans/${plan.body.id}/entries/${entryId}/dismiss`, {});
  eq(noReason.status, 400, 'dismissal needs a reason');
  eq(noReason.body.error, 'reason_required', 'named');
  const dismissed = await physician.post(`/api/treatment-plans/${plan.body.id}/entries/${entryId}/dismiss`, { reason: 'Patient declined' });
  assert([200, 201].includes(dismissed.status), 'dismissed');
  const row = dismissed.body.entries.find((e) => e.id === entryId);
  eq(row.status, 'dismissed', 'the step is dismissed');
  eq(row.note, 'Patient declined', 'the reason is kept');

  const codes = await physician.get(`/api/treatment-plans/${plan.body.id}/codes`);
  eq(codes.status, 200, 'codes');
  assert(codes.body.codes.length === 2, 'two codes on the printable list');
  eq(codes.body.codes[0].code, 'PROC-DRESS', 'the first code');
  return 'dismissed with reason · codes listed';
});

/* ------------------------------------------------------------------ report */

const passed = results.length - failed;
console.log(`\nmedical C suite: ${passed}/${results.length} passed`);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? ` — ${r.detail}` : ` — ${r.detail}`}`);
if (failed) console.log(`\n${failed} failing`);
try { await app.server.close?.(); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
try { await app.close?.(); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
try { await mock.close?.(); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
try { await fs.rm(tmp, { recursive: true, force: true }); } catch (err) { console.warn(`WARN teardown: ${err?.code ?? err?.message}`); }
process.exit(failed ? 1 : 0);
