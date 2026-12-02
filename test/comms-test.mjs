/** Internal communications: membership, unread high-water mark, append-only history, permissions. */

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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-comms-'));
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
const docId = app.credentials.find((c) => c.role === 'physician').userId ?? db.prepare("select id from app_user where role='physician'").get().id;
const nurseId = db.prepare("select id from app_user where role='nurse'").get().id;
const labId = db.prepare("select id from app_user where role='lab'").get().id;

let threadId;

await check('a direct thread needs exactly two participants', async () => {
  const one = await doc.post('/api/threads', { subject: 'Solo', kind: 'direct', participantIds: [] });
  eq(one.status, 400, 'status');
  eq(one.body.error, 'direct_needs_two', 'error');
  const three = await doc.post('/api/threads', { subject: 'Crowd', kind: 'direct', participantIds: [nurseId, labId] });
  eq(three.status, 400, 'three participants');
  eq(three.body.error, 'direct_needs_two', 'error');
});

await check('a direct thread is created with an opening message', async () => {
  const r = await doc.post('/api/threads', { subject: 'Bay 3 handover', kind: 'direct', participantIds: [nurseId], body: 'Please review the infusion rate.' });
  eq(r.status, 201, 'status');
  threadId = r.body.id;
  eq(r.body.messages.length, 1, 'one message');
  eq(r.body.participants.length, 2, 'two participants');
});

await check('a subject is required', async () => {
  const r = await doc.post('/api/threads', { kind: 'group', participantIds: [nurseId] });
  eq(r.status, 400, 'status');
  eq(r.body.error, 'subject_required', 'error');
});

await check('a reply from the other participant is unread for the first', async () => {
  const reply = await nurse.post('/api/threads/' + threadId + '/messages', { body: 'Rate reduced to 40 ml/h.' });
  eq(reply.status, 201, 'status');
  const list = await doc.get('/api/threads');
  const row = list.body.find((t) => t.id === threadId);
  eq(row.unread, 1, 'one unread for the physician');
});

await check('reading the thread clears the unread count for the reader only', async () => {
  const read = await doc.post('/api/threads/' + threadId + '/read', {});
  eq(read.status, 200, 'status');
  const list = await doc.get('/api/threads');
  eq(list.body.find((t) => t.id === threadId).unread, 0, 'physician unread cleared');
  const nurseList = await nurse.get('/api/threads');
  eq(nurseList.body.find((t) => t.id === threadId).unread, 0, 'nurse read her own message');
});

await check('the high-water mark never moves backwards', async () => {
  const first = await doc.get('/api/threads/' + threadId);
  const newest = Math.max(...first.body.messages.map((m) => m.id));
  await nurse.post('/api/threads/' + threadId + '/messages', { body: 'Observations stable overnight.' });
  const backwards = await doc.post('/api/threads/' + threadId + '/read', { upToId: newest - 10 });
  eq(backwards.status, 200, 'status');
  const list = await doc.get('/api/threads');
  eq(list.body.find((t) => t.id === threadId).unread, 1, 'the new message stays unread');
});

await check('a non-participant cannot read or post to the thread', async () => {
  const read = await lab.get('/api/threads/' + threadId);
  eq(read.status, 403, 'read refused');
  eq(read.body.error, 'not_a_participant', 'error');
  const write = await lab.post('/api/threads/' + threadId + '/messages', { body: 'sneaking in' });
  eq(write.status, 403, 'write refused');
});

await check('a non-participant does not see the thread in their list', async () => {
  const list = await lab.get('/api/threads');
  eq(list.status, 200, 'status');
  assert(!list.body.some((t) => t.id === threadId), 'thread hidden from outsider');
});

await check('an empty message is refused', async () => {
  const r = await nurse.post('/api/threads/' + threadId + '/messages', { body: '   ' });
  eq(r.status, 400, 'status');
  eq(r.body.error, 'body_required', 'error');
});

await check('unread total counts across threads', async () => {
  await nurse.post('/api/threads/' + threadId + '/messages', { body: 'One more note.' });
  const r = await doc.get('/api/threads/unread');
  eq(r.status, 200, 'status');
  assert(r.body.unread >= 1, 'at least one unread, got ' + r.body.unread);
});

await check('only the owner can close a thread, and a closed thread refuses new messages', async () => {
  const notOwner = await nurse.post('/api/threads/' + threadId + '/close', {});
  eq(notOwner.status, 403, 'status');
  const closed = await doc.post('/api/threads/' + threadId + '/close', {});
  eq(closed.status, 200, 'close status');
  assert(closed.body.closed_at, 'closed_at set');
  const after = await nurse.post('/api/threads/' + threadId + '/messages', { body: 'still here?' });
  eq(after.status, 409, 'post refused');
  eq(after.body.error, 'thread_closed', 'error');
});

await check('messages are append-only in the database', async () => {
  let threwEdit = false;
  try { db.prepare('update message set body = ? where thread_id = ?').run('rewritten', threadId); } catch { threwEdit = true; }
  assert(threwEdit, 'an update on message must be refused');
  let threwDelete = false;
  try { db.prepare('delete from message where thread_id = ?').run(threadId); } catch { threwDelete = true; }
  assert(threwDelete, 'a delete on message must be refused');
});

await check('a broadcast thread may hold more than two participants', async () => {
  const r = await doc.post('/api/threads', { subject: 'Ward round moved to 08:30', kind: 'broadcast',
    participantIds: [nurseId, labId], body: 'Starting tomorrow.' });
  eq(r.status, 201, 'status');
  eq(r.body.participants.length, 3, 'three participants');
});

const passed = results.filter((r) => r.ok).length;
for (const r of results) if (!r.ok) console.log(`FAIL ${r.name}: ${r.detail}`);
console.log(`Comms suite: ${passed}/${results.length} passed`);
await new Promise((r) => app.server.close(r));
await mock.close?.();
process.exit(failed ? 1 : 0);
