/** Stock take: snapshot, variance, single posting, immutability, valuation, permission. */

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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-take-'));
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
const physician = await as('physician');   // holds stock.read and stock.manage in this role model
const registrar = await as('registrar');

let takeId = null;
let firstDrug = null;
let firstOnHand = null;

await check('a take snapshots the expected balance of every stocked item', async () => {
  const item = db.prepare('select drug_code, on_hand from stock_item where on_hand > 0 order by drug_code limit 1').get();
  assert(item, 'the seed should leave stock on hand');
  firstDrug = item.drug_code;
  firstOnHand = item.on_hand;
  const r = await physician.post('/api/stock-takes', { note: 'monthly count' });
  eq(r.status, 201, `open (${JSON.stringify(r.body)})`);
  assert(/^ST-\d{8}-\d{4}$/.test(r.body.reference), `reference ${r.body.reference}`);
  eq(r.body.status, 'counting', 'status');
  assert(r.body.lines.length >= 2, `lines ${r.body.lines.length}`);
  const line = r.body.lines.find((l) => l.drugCode === firstDrug);
  eq(line.expectedUnits, firstOnHand, 'expected equals the balance at open');
  takeId = r.body.id;
  return `${r.body.reference}: ${r.body.lines.length} lines`;
});

await check('a count records the variance without moving stock yet', async () => {
  const r = await physician.post(`/api/stock-takes/${takeId}/lines`, { drugCode: firstDrug, countedUnits: firstOnHand + 3 });
  eq(r.status, 200, `count (${JSON.stringify(r.body)})`);
  const line = r.body.lines.find((l) => l.drugCode === firstDrug);
  eq(line.varianceUnits, 3, 'variance');
  const after = db.prepare('select on_hand from stock_item where drug_code = ?').get(firstDrug).on_hand;
  eq(after, firstOnHand, 'counting alone must not move stock');
  return '+3 counted, balance untouched';
});

await check('posting a half-counted sheet is refused and changes nothing', async () => {
  const r = await physician.post(`/api/stock-takes/${takeId}/post`, {});
  eq(r.status, 422, `incomplete post (${JSON.stringify(r.body)})`);
  eq(r.body.error, 'count_incomplete', 'error code');
  const take = db.prepare('select status from stock_take where id = ?').get(takeId);
  eq(take.status, 'counting', 'still counting');
  const bal = db.prepare('select on_hand from stock_item where drug_code = ?').get(firstDrug).on_hand;
  eq(bal, firstOnHand, 'no movement from a refused post');
  return `${r.body.detail?.uncounted?.length ?? '?'} uncounted items refused`;
});

await check('posting applies every variance once and closes the document', async () => {
  const open = await physician.get(`/api/stock-takes/${takeId}`);
  for (const l of open.body.lines) {
    if (l.countedUnits === null) {
      await physician.post(`/api/stock-takes/${takeId}/lines`, { drugCode: l.drugCode, countedUnits: l.expectedUnits });
    }
  }
  const r = await physician.post(`/api/stock-takes/${takeId}/post`, {});
  eq(r.status, 200, `post (${JSON.stringify(r.body)})`);
  eq(r.body.status, 'posted', 'status');
  const bal = db.prepare('select on_hand from stock_item where drug_code = ?').get(firstDrug).on_hand;
  eq(bal, firstOnHand + 3, 'the +3 variance reached the balance');
  const moves = db.prepare(`select qty, reason from stock_movement where drug_code = ? and kind = 'adjustment' order by id desc limit 1`).get(firstDrug);
  eq(moves.qty, 3, 'one adjustment movement for the variance');
  assert(/stock take ST-/.test(moves.reason || ''), `movement should name the take (${moves.reason})`);
  return `posted; ${firstDrug} ${firstOnHand} -> ${bal}`;
});

await check('a posted take cannot be posted again', async () => {
  const again = await physician.post(`/api/stock-takes/${takeId}/post`, {});
  eq(again.status, 409, `repost (${JSON.stringify(again.body)})`);
  const bal = db.prepare('select on_hand from stock_item where drug_code = ?').get(firstDrug).on_hand;
  eq(bal, firstOnHand + 3, 'no second movement');
  return 'refused with take_closed';
});

await check('a posted take cannot be counted again', async () => {
  const r = await physician.post(`/api/stock-takes/${takeId}/lines`, { drugCode: firstDrug, countedUnits: 1 });
  eq(r.status, 409, `count after post (${JSON.stringify(r.body)})`);
  return 'counts are closed once posted';
});

await check('the database refuses an edit to a posted line', async () => {
  const line = db.prepare('select id from stock_take_line where take_id = ?').get(takeId);
  let refused = false;
  try { db.prepare('update stock_take_line set counted_units = 0 where id = ?').run(line.id); }
  catch (err) { refused = /immutable/.test(String(err.message)); }
  assert(refused, 'the trigger should refuse the update');
  return 'trigger refuses edits after posting';
});

await check('the opening and posting are audited', async () => {
  const rows = db.prepare("select action from audit_event where entity = 'stock_take' and entity_id = ? order by id").all(takeId).map((r) => r.action);
  assert(rows.includes('stock_take.open'), `open missing (${rows})`);
  assert(rows.includes('stock_take.post'), `post missing (${rows})`);
  return rows.join(', ');
});

await check('valuation values what has a cost and flags what does not', async () => {
  const r = await physician.get('/api/stock/valuation');
  eq(r.status, 200, 'valuation');
  assert(Array.isArray(r.body.items) && r.body.items.length > 0, 'items');
  assert(typeof r.body.totalValueCents === 'number', 'total');
  assert(r.body.items.every((i) => i.valueCents === i.unitCostCents * i.onHand), 'value = cost x on hand');
  return `${r.body.items.length} items, total ${r.body.totalValueCents} cents, ${r.body.uncostedItems} uncosted`;
});

await check('stock that moved during the count makes the post stale', async () => {
  const opened = await physician.post('/api/stock-takes', { note: 'drift probe' });
  eq(opened.status, 201, 'open');
  const id = opened.body.id;
  for (const l of opened.body.lines) {
    await physician.post(`/api/stock-takes/${id}/lines`, { drugCode: l.drugCode, countedUnits: l.expectedUnits });
  }
  // a receipt lands between counting and posting
  const moved = opened.body.lines[0];
  const r = await physician.post('/api/stock/receipt', {
    drugCode: moved.drugCode, units: 5, lot: 'DRIFT-1', expiresOn: '2027-12-31',
  });
  eq(r.status, 201, `receipt (${JSON.stringify(r.body)})`);
  const posted = await physician.post(`/api/stock-takes/${id}/post`, {});
  eq(posted.status, 409, `stale post (${JSON.stringify(posted.body)})`);
  eq(posted.body.error, 'count_stale', 'error code');
  const bal = db.prepare('select on_hand from stock_item where drug_code = ?').get(moved.drugCode).on_hand;
  eq(bal, moved.expectedUnits + 5, 'nothing was posted');
  return `refused: ${JSON.stringify(posted.body.drifted ?? posted.body.detail?.drifted ?? []).slice(0, 80)}`;
});

await check('resync adopts the new balance and the post then succeeds', async () => {
  const list = await physician.get('/api/stock-takes');
  const open = list.body.find((t) => t.status === 'counting');
  assert(open, 'a counting sheet should be open');
  const synced = await physician.post(`/api/stock-takes/${open.id}/resync`, {});
  eq(synced.status, 200, `resync (${JSON.stringify(synced.body)})`);
  const posted = await physician.post(`/api/stock-takes/${open.id}/post`, {});
  eq(posted.status, 200, `post after resync (${JSON.stringify(posted.body)})`);
  eq(posted.body.status, 'posted', 'posted');
  eq(posted.body.varianceUnits, 0, 'no variance left once the expectations were resynced');
  return `${posted.body.reference} posted with variance 0`;
});

await check('a clinical role cannot open or post a take', async () => {
  const open = await registrar.post('/api/stock-takes', {});
  eq(open.status, 403, `registrar open (${JSON.stringify(open.body)})`);
  const list = await registrar.get('/api/stock-takes');
  eq(list.status, 403, 'registrar list');
  return 'registrar refused open and list';
});

await app.close();
await mock.close?.();

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(66)} ${r.ok ? r.detail : '← ' + r.detail}`);
console.log('—'.repeat(104));
console.log(`stock take suite: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
