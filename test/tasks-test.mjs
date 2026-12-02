/** Tasks and events: creation rules, lifecycle, history, permissions, append-only trail. */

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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-task-'));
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
const doc = await as('physician');
const nurse = await as('nurse');
const lab = await as('lab');
const users = db.prepare('select id, role from app_user').all();
const docUser = users.find((u) => u.role === 'physician');

const dueSoon = new Date(Date.now() + 3600_000).toISOString();
let taskId;

await check('a task is created with a due time and history', async () => {
  const r = await doc.post('/api/work-items', { title: 'Review discharge summary', dueAt: dueSoon, priority: 'high' });
  eq(r.status, 201, 'status');
  eq(r.body.kind, 'task', 'kind');
  eq(r.body.status, 'open', 'status');
  taskId = r.body.id;
  assert(r.body.history.some((h) => h.action === 'created'), 'history has created');
});

await check('a task without a due time is refused', async () => {
  const r = await doc.post('/api/work-items', { title: 'No due date' });
  eq(r.status, 400, 'status');
  eq(r.body.error, 'due_required', 'error');
});

await check('an event needs a start and an end', async () => {
  const noEnd = await doc.post('/api/work-items', { kind: 'event', title: 'Morbidity meeting',
    startsAt: new Date(Date.now() + 7200_000).toISOString() });
  eq(noEnd.status, 400, 'missing end');
  eq(noEnd.body.error, 'window_required', 'error');

  const backwards = await doc.post('/api/work-items', { kind: 'event', title: 'Backwards',
    startsAt: new Date(Date.now() + 7200_000).toISOString(), endsAt: new Date(Date.now() + 3600_000).toISOString() });
  eq(backwards.status, 400, 'backwards window');
  eq(backwards.body.error, 'invalid_window', 'error');
});

await check('an event with a real window is accepted', async () => {
  const r = await doc.post('/api/work-items', { kind: 'event', title: 'Morbidity and mortality meeting',
    startsAt: new Date(Date.now() + 7200_000).toISOString(), endsAt: new Date(Date.now() + 10_800_000).toISOString() });
  eq(r.status, 201, 'status');
  eq(r.body.kind, 'event', 'kind');
});

await check('an unknown priority is refused', async () => {
  const r = await doc.post('/api/work-items', { title: 'Odd priority', dueAt: dueSoon, priority: 'sometime' });
  eq(r.status, 400, 'status');
  eq(r.body.error, 'invalid_priority', 'error');
});

await check('a task can be assigned to a named user', async () => {
  const r = await doc.post('/api/work-items/' + taskId + '/assign', { assigneeId: docUser.id });
  eq(r.status, 200, 'status');
  eq(r.body.assignee_id, docUser.id, 'assignee');
  assert(r.body.history.some((h) => h.action === 'assigned'), 'history records assignment');
});

await check('start then complete records both events', async () => {
  const started = await nurse.post('/api/work-items/' + taskId + '/start', {});
  eq(started.status, 200, 'start status');
  eq(started.body.status, 'in_progress', 'started state');
  const done = await nurse.post('/api/work-items/' + taskId + '/complete', { note: 'summary filed' });
  eq(done.status, 200, 'complete status');
  eq(done.body.status, 'done', 'done state');
  assert(done.body.completed_at, 'completed_at set');
  assert(done.body.completed_by, 'completed_by set');
  const actions = done.body.history.map((h) => h.action);
  assert(actions.includes('started') && actions.includes('completed'), 'history: ' + actions.join(','));
});

await check('completing twice is refused', async () => {
  const r = await nurse.post('/api/work-items/' + taskId + '/complete', {});
  eq(r.status, 409, 'status');
  eq(r.body.error, 'already_done', 'error');
});

await check('a completed item can be reopened', async () => {
  const r = await doc.post('/api/work-items/' + taskId + '/reopen', {});
  eq(r.status, 200, 'status');
  eq(r.body.status, 'open', 'state');
  eq(r.body.completed_at, null, 'completed_at cleared');
});

await check('cancelling needs a reason, and a reason is recorded', async () => {
  const noReason = await doc.post('/api/work-items/' + taskId + '/cancel', {});
  eq(noReason.status, 400, 'status');
  eq(noReason.body.error, 'reason_required', 'error');
  const cancelled = await doc.post('/api/work-items/' + taskId + '/cancel', { reason: 'merged into another review' });
  eq(cancelled.status, 200, 'cancel status');
  eq(cancelled.body.status, 'cancelled', 'state');
  eq(cancelled.body.cancel_reason, 'merged into another review', 'reason stored');
});

await check('a cancelled item cannot be started or completed', async () => {
  const start = await doc.post('/api/work-items/' + taskId + '/start', {});
  eq(start.status, 409, 'start refused');
  const done = await doc.post('/api/work-items/' + taskId + '/complete', {});
  eq(done.status, 409, 'complete refused');
});

await check('open items are listed and closed ones filtered out', async () => {
  const open = await doc.get('/api/work-items?status=open');
  eq(open.status, 200, 'status');
  assert(Array.isArray(open.body), 'array');
  const ids = open.body.map((r) => r.id);
  assert(!ids.includes(taskId), 'cancelled item is not in the open list');
  const all = await doc.get('/api/work-items');
  assert(all.body.some((r) => r.id === taskId), 'cancelled item still visible unfiltered');
});

await check('the due list returns work owed within the window', async () => {
  const soon = await doc.post('/api/work-items', { title: 'Call the family', dueAt: new Date(Date.now() + 600_000).toISOString() });
  eq(soon.status, 201, 'created');
  const due = await doc.get('/api/work-items/due?withinHours=1');
  eq(due.status, 200, 'status');
  assert(due.body.some((r) => r.id === soon.body.id), 'due item appears');
});

await check('a laboratory account cannot create or list work items', async () => {
  const create = await lab.post('/api/work-items', { title: 'Nope', dueAt: dueSoon });
  eq(create.status, 403, 'create forbidden');
  const list = await lab.get('/api/work-items');
  eq(list.status, 403, 'list forbidden');
});

await check('the history trail is append-only', async () => {
  let threw = false;
  try { db.prepare('delete from work_item_event where work_item_id = ?').run(taskId); } catch { threw = true; }
  assert(threw, 'a delete on work_item_event must be refused');
  let threwUpdate = false;
  try { db.prepare("update work_item_event set action = 'edited' where work_item_id = ?").run(taskId); } catch { threwUpdate = true; }
  assert(threwUpdate, 'an update on work_item_event must be refused');
});

const passed = results.filter((r) => r.ok).length;
for (const r of results) if (!r.ok) console.log(`FAIL ${r.name}: ${r.detail}`);
console.log(`Tasks suite: ${passed}/${results.length} passed`);
await new Promise((r) => app.server.close(r));
await mock.close?.();
process.exit(failed ? 1 : 0);
