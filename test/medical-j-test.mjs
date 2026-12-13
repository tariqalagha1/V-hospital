/**
 * Medical J — materials issued to a patient (HM7-25).
 *
 * The reference lets a clerk edit or delete an issue. This build does not, and the checks below are the reason that
 * divergence is defensible: the issue is a stock movement with a lot behind it, the charge is tied to that row so it can
 * only happen once, and a correction puts the units back on the lots they came from while reversing exactly that charge.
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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-medical-j-'));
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
const nurse = makeClient(base);
const cred = app.credentials.find((c) => c.role === 'nurse');
await nurse.login(cred.username, cred.password);

const S = Date.now().toString(36).toUpperCase();
const A = `MAT-A-${S}`;
const B = `MAT-B-${S}`;
const at = () => new Date().toISOString();
const pid = Number(db.prepare(`insert into patient(mrn, given_name, family_name, date_of_birth, sex)
                               values (?, 'Muna', ?, '1985-06-06', 'female')`).run(`MRN-${S}`, `Mat${S}`).lastInsertRowid);
const encId = Number(db.prepare(`insert into encounter(patient_id, kind, status) values (?, 'outpatient', 'open')`).run(pid).lastInsertRowid);

for (const [code, name, cost] of [[A, 'Dressing pack', 400], [B, 'Saline 500ml', 150]]) {
  db.prepare("insert into drug_catalogue (code, name, route, is_controlled, is_active, dispense_unit) values (?, ?, 'TOP', 0, 1, 'UNIT')").run(code, name);
  db.prepare('insert into stock_item (drug_code, on_hand, updated_at) values (?, 10, ?)').run(code, at());
  db.prepare("insert into stock_batch (drug_code, lot, expires_on, qty, unit_cost_cents) values (?, ?, '2032-01-01', 10, ?)").run(code, `L-${code}`, cost);
  db.prepare("insert into price_item (code, description, kind, unit_cents, active) values (?, ?, 'drug', ?, 1)").run(code, name, cost * 2);
}

await check('issuing a kit draws each component from stock', async () => {
  const r = await nurse.post(`/api/encounters/${encId}/materials`, { items: [{ drugCode: A, qty: 2 }, { drugCode: B, qty: 1 }] });
  eq(r.status, 201, `issue ${JSON.stringify(r.body).slice(0, 160)}`);
  eq(db.prepare('select on_hand from stock_item where drug_code = ?').get(A).on_hand, 8, 'A dropped by two');
  eq(db.prepare('select on_hand from stock_item where drug_code = ?').get(B).on_hand, 9, 'B dropped by one');
  return `A 10→8 · B 10→9 · charged ${r.body.chargedCents}`;
});

await check('the issue records the lots and their real cost', async () => {
  const m = db.prepare('select * from patient_material where encounter_id = ? order by id').all(encId);
  eq(m.length, 2, 'two material rows');
  const a = m.find((x) => x.item_code === A);
  eq(a.unit_cost_cents, 400, 'cost of A');
  const lots = db.prepare('select * from patient_material_batch where material_id = ?').all(a.id);
  eq(lots.length, 1, 'one lot drawn');
  eq(Number(lots[0].qty), 2, 'two units from it');
  assert(db.prepare('select lot from stock_batch where id = ?').get(lots[0].batch_id).lot.startsWith('L-'), 'lot identity kept');
  return `A cost 400c · lot ${db.prepare('select lot from stock_batch where id = ?').get(lots[0].batch_id).lot}`;
});

await check('each issue is charged once, on the invoice', async () => {
  const inv = db.prepare('select * from invoice where encounter_id = ? and status != ? order by id desc').get(encId, 'void');
  assert(inv, 'an invoice exists');
  const lines = db.prepare("select * from invoice_line where invoice_id = ? and kind = 'drug'").all(inv.id);
  eq(lines.length, 2, 'two drug lines');
  const total = lines.reduce((s, l) => s + l.amount_cents, 0);
  eq(total, 2 * 800 + 1 * 300, 'priced at the tariff: 2×800 + 300');
  const again = db.prepare("select count(*) n from invoice_line where invoice_id = ? and kind = 'drug'").get(inv.id).n;
  eq(again, 2, 'no duplicate lines');
  return `invoice ${inv.id} · 1900c across 2 lines`;
});

await check('a return puts the units back on the same lot and reverses only that charge', async () => {
  const a = db.prepare('select * from patient_material where encounter_id = ? and item_code = ?').get(encId, A);
  const invBefore = db.prepare('select total_cents from invoice where id = ?').get(db.prepare("select invoice_id from invoice_line where ref_id = ? and kind = 'drug'").get(a.id).invoice_id).total_cents;
  const r = await nurse.post(`/api/materials/${a.id}/return`, { units: 1, reason: 'One pack unused' });
  eq(r.status, 200, `return ${JSON.stringify(r.body).slice(0, 160)}`);
  eq(db.prepare('select on_hand from stock_item where drug_code = ?').get(A).on_hand, 9, 'one unit back');
  const lot = db.prepare('select * from patient_material_batch where material_id = ?').get(a.id);
  eq(db.prepare('select qty from stock_batch where id = ?').get(lot.batch_id).qty, 9, 'the same lot grew by one');
  const invAfter = db.prepare('select total_cents from invoice where id = ?').get(db.prepare("select invoice_id from invoice_line where ref_id = ? and kind = 'drug'").get(a.id).invoice_id).total_cents;
  eq(invBefore - invAfter, 800, 'exactly one unit of A was credited');
  return `stock 8→9 · invoice ${invBefore}→${invAfter}`;
});

await check('the issue is never deleted and a reason is required to correct it', async () => {
  const a = db.prepare('select * from patient_material where encounter_id = ? and item_code = ?').get(encId, A);
  const noReason = await nurse.post(`/api/materials/${a.id}/return`, { units: 1 });
  eq(noReason.status, 400, 'reason required');
  const remaining = db.prepare('select count(*) n from patient_material where encounter_id = ?').get(encId).n;
  eq(remaining, 2, 'both issues are still on the record');
  return '400 reason_required · rows intact';
});

const passed = results.length - failed;
console.log(`\nmedical J suite: ${passed}/${results.length} passed`);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name} — ${r.detail}`);
if (failed) console.log(`\n${failed} failing`);
try { await app.close?.(); } catch (err) { console.warn('WARN ' + (err?.code ?? err?.message)); }
try { await mock.close?.(); } catch (err) { console.warn('WARN ' + (err?.code ?? err?.message)); }
try { await fs.rm(tmp, { recursive: true, force: true }); } catch (err) { console.warn('WARN ' + (err?.code ?? err?.message)); }
process.exit(failed ? 1 : 0);
