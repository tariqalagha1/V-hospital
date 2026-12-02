process.env.VH_KEY_PASSPHRASE = process.env.VH_KEY_PASSPHRASE || 'api-test-production-passphrase';
/**
 * End-to-end slice test: sign in → patient search → encounter → AI summary → accept → audit.
 * Loopback mock provider, no network, no real key.
 *
 *   node test/api-test.mjs
 */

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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-api-'));
const dbFile = path.join(tmp, 'vh.db');

async function makeAi({ mockUrl, withKey = true, tag = 'k' }) {
  const vault = new KeyVault({ path: path.join(tmp, `v-${tag}.vault`), passphrase: 'test-pass' });
  await vault.init();
  if (withKey) await vault.setKey('openai', 'sk-test-0000000000000000');
  const baseUrls = mockUrl ? { openai: `${mockUrl}/openai` } : {};
  const agent = new VHAgent({ vault, defaultProvider: 'openai', baseUrls });
  return { agent, vault, config: { provider: 'openai', model: null, baseUrls }, model: null };
}

const mock = await startMock();
const ai = await makeAi({ mockUrl: mock.url, tag: 'main' });
const quietEnv = { ...process.env, VH_LOG_LEVEL: 'error' };
const app = await createServer({ dbFile, ai, env: quietEnv });
await new Promise((res) => app.server.listen(0, '127.0.0.1', res));
const base = `http://127.0.0.1:${app.server.address().port}`;

const client = makeClient(base);
const { get, post, call } = client;

const physician = app.credentials.find((c) => c.role === 'physician');
assert(physician, 'seed produced no physician credential');

await check('sign-in is required before any chart access', async () => {
  const { status, body } = await get('/api/patients');
  eq(status, 401, 'status');
  eq(body.error, 'unauthenticated', 'error code');
  return '401 unauthenticated';
});

await check('physician signs in and gets permissions', async () => {
  const { status, body, setCookie } = await post('/api/auth/login', { username: physician.username, password: physician.password });
  eq(status, 200, 'status');
  eq(body.user.role, 'physician', 'role');
  assert(body.permissions.includes('ai.decide'), 'physician cannot decide');
  assert(/HttpOnly/i.test(setCookie), 'session cookie is not HttpOnly');
  assert(/SameSite=Lax/i.test(setCookie), 'cookie lacks SameSite');
  return `${body.user.display_name} · ${body.permissions.length} permissions`;
});

await check('health reports seeded counts once signed in', async () => {
  const { status, body } = await get('/api/health');
  eq(status, 200, 'status');
  assert(body.counts?.patients === 6, `patients ${body.counts?.patients}`);
  assert(body.counts?.encounters === 3, `encounters ${body.counts?.encounters}`);
  return `${body.counts.patients} patients, ${body.counts.encounters} encounters`;
});

await check('search by name, MRN and phone', async () => {
  for (const [q, expect] of [['Karam', 'MRN-100241'], ['100244', 'MRN-100244'], ['903 5510', 'MRN-100242']]) {
    const { body } = await get(`/api/patients?q=${encodeURIComponent(q)}`);
    assert(body.some((p) => p.mrn === expect), `search "${q}" did not return ${expect}`);
  }
  const { body: empty } = await get('/api/patients?q=zzzz');
  eq(empty.length, 0, 'no-match count');
  return '3 query shapes';
});

await check('patient detail carries allergies and encounters', async () => {
  const { body } = await get('/api/patients/1');
  eq(body.mrn, 'MRN-100241', 'mrn');
  assert(body.age >= 60, `age ${body.age}`);
  assert(body.allergies.some((a) => a.substance === 'Penicillin'), 'penicillin allergy missing');
  assert(body.encounters.length >= 1, 'no encounters');
  return `${body.given_name} ${body.family_name}, ${body.age}y, ${body.allergies.length} allergies`;
});

await check('encounter shows latest value per vital', async () => {
  const { body } = await get('/api/encounters/1');
  eq(body.patient.mrn, 'MRN-100241', 'patient joined');
  assert(body.vitals.length >= 5, `vitals ${body.vitals.length}`);
  const codes = body.vitals.map((v) => v.code);
  eq(new Set(codes).size, codes.length, 'duplicate vital codes returned');
  assert(body.notes.some((n) => n.kind === 'triage'), 'triage note missing');
  return `${body.vitals.length} vitals, ${body.notes.length} notes`;
});

let suggestionId = null;
await check('draft summary stages a suggestion (no chart write)', async () => {
  const before = (await get('/api/encounters/1')).body.notes.length;
  const { status, body } = await post('/api/encounters/1/summary', {});
  eq(status, 201, 'status');
  eq(body.suggestion?.status, 'proposed', 'suggestion status');
  assert(body.suggestion.content.includes('120/80'), 'summary text missing');
  eq(body.provider, 'openai', 'provider recorded');
  eq((await get('/api/encounters/1')).body.notes.length, before, 'chart was written before acceptance');
  suggestionId = body.suggestion.id;
  const req = mock.last();
  assert(req.headers.authorization?.startsWith('Bearer '), 'no bearer auth on provider call');
  assert(!JSON.stringify(req.body).includes('sk-test'), 'key leaked into provider body');
  return `suggestion #${suggestionId}, ${body.usage.total} tokens`;
});

await check('accepting signs the note with the session user', async () => {
  const me = (await get('/api/auth/me')).body.user;
  const { status, body } = await post(`/api/suggestions/${suggestionId}/decision`, { decision: 'accepted', note: 'reviewed against triage note' });
  eq(status, 200, 'status');
  eq(body.status, 'accepted', 'status');
  assert(body.note_id, 'note_id not recorded');
  eq(body.decided_by, me.id, 'decided_by must be the session user');

  const enc = (await get('/api/encounters/1')).body;
  const aiNote = enc.notes.find((n) => n.id === body.note_id);
  assert(aiNote, 'note not in chart');
  eq(aiNote.source, 'ai', 'note source');
  eq(aiNote.kind, 'ai_summary', 'note kind');

  const audit = (await get(`/api/audit?entity=ai_suggestion&entityId=${suggestionId}`)).body;
  const accept = audit.find((a) => a.action === 'ai.accept');
  assert(accept, 'no ai.accept audit row');
  eq(accept.actor_id, me.id, 'audit actor');
  eq(JSON.parse(accept.detail).noteId, body.note_id, 'audit detail noteId');
  eq(JSON.parse(accept.detail).model, 'gpt-4.1', 'audit detail model');
  return `note #${body.note_id}, audit by ${accept.actor_label}`;
});

await check('a body-supplied actorId cannot forge authorship', async () => {
  const note = await post('/api/encounters/1/notes', { body: 'forgery attempt', kind: 'progress', actorId: 999999 });
  eq(note.status, 201, 'note created');
  const me = (await get('/api/auth/me')).body.user;
  eq(note.body.author_id, me.id, 'author must come from the session, not the body');
  return `author forced to session user #${me.id}`;
});

await check('a decided suggestion cannot be decided twice', async () => {
  const { status, body } = await post(`/api/suggestions/${suggestionId}/decision`, { decision: 'rejected' });
  eq(status, 409, 'status');
  eq(body.error, 'already_decided', 'error code');
  return 'blocked with 409';
});

await check('reject path leaves the chart untouched', async () => {
  const before = (await get('/api/encounters/2')).body.notes.length;
  const draft = await post('/api/encounters/2/summary', {});
  eq(draft.status, 201, 'draft status');
  const { status, body } = await post(`/api/suggestions/${draft.body.suggestion.id}/decision`, { decision: 'rejected', note: 'not accurate' });
  eq(status, 200, 'reject status');
  eq(body.note_id, null, 'rejected suggestion must not create a note');
  eq((await get('/api/encounters/2')).body.notes.length, before, 'chart changed on reject');
  const audit = (await get(`/api/audit?entity=ai_suggestion&entityId=${draft.body.suggestion.id}`)).body;
  assert(audit.some((a) => a.action === 'ai.reject'), 'no reject audit row');
  return 'rejected, audit recorded';
});

await check('notes and audit rows are append-only at the DB level', async () => {
  let noteErr = null; let auditErr = null;
  try { app.db.exec('delete from note where id = 1'); } catch (e) { noteErr = e.message; }
  try { app.db.exec("update audit_event set action = 'tampered' where id = 1"); } catch (e) { auditErr = e.message; }
  assert(/append-only/.test(noteErr ?? ''), `note delete not blocked: ${noteErr}`);
  assert(/append-only/.test(auditErr ?? ''), `audit update not blocked: ${auditErr}`);
  return 'triggers fired';
});

await check('manual note creation is audited', async () => {
  const { status, body } = await post('/api/encounters/3/notes', { body: 'Patient tolerating oral fluids.', kind: 'progress' });
  eq(status, 201, 'status');
  eq(body.source, 'human', 'source');
  const audit = (await get(`/api/audit?entity=note&entityId=${body.id}`)).body;
  assert(audit.some((a) => a.action === 'note.create'), 'note.create not audited');
  return `note #${body.id} audited`;
});

await check('missing API key is a 503 with instructions, not a crash', async () => {
  const noKeyAi = await makeAi({ mockUrl: null, withKey: false, tag: 'nokey' });
  const app2 = await createServer({ dbFile: path.join(tmp, 'vh2.db'), ai: noKeyAi, env: quietEnv });
  await new Promise((r) => app2.server.listen(0, '127.0.0.1', r));
  const port2 = app2.server.address().port;
  const c2 = makeClient(`http://127.0.0.1:${port2}`);
  const cred = app2.credentials.find((c) => c.role === 'physician');
  const signedIn = await c2.login(cred.username, cred.password);
  eq(signedIn.status, 200, 'second server sign-in');
  const r = await c2.post('/api/encounters/1/summary', {});
  await app2.close();
  eq(r.status, 503, 'status');
  eq(r.body.error, 'missing_key', 'error code');
  return r.body.message.slice(0, 60);
});

await check('AI turns are stored per-message with usage', async () => {
  const rows = app.db.prepare('select role, tokens_in, tokens_out, latency_ms from ai_message order by id').all();
  const roles = rows.map((r) => r.role);
  assert(roles.includes('system') && roles.includes('user') && roles.includes('assistant'), `roles ${roles.join(',')}`);
  const assistant = rows.filter((r) => r.role === 'assistant');
  assert(assistant.every((r) => r.tokens_in > 0 && r.tokens_out > 0), 'usage not stored');
  assert(assistant.every((r) => r.latency_ms >= 0), 'latency not stored');
  return `${rows.length} messages across ${assistant.length} turns`;
});

await check('session token is never stored in plaintext', async () => {
  const token = client.jar.get('vh_session');
  const rows = app.db.prepare('select token_hash from auth_session').all();
  assert(rows.length > 0, 'no sessions recorded');
  assert(rows.every((r) => r.token_hash !== token), 'a plaintext token sits in auth_session');
  assert(rows.every((r) => /^[0-9a-f]{64}$/.test(r.token_hash)), 'token_hash is not a sha256 digest');
  return `${rows.length} session(s), all hashed`;
});

await mock.close();
await app.close();
try { await fs.rm(tmp, { recursive: true, force: true }); } catch { /* WAL may linger briefly */ }

const width = Math.max(...results.map((r) => r.name.length));
console.log('\nVH slice test (authenticated)\n' + '─'.repeat(width + 14));
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(width)}  ${r.ok ? r.detail : '← ' + r.detail}`);
console.log('─'.repeat(width + 14));
console.log(`${results.length - failed}/${results.length} passed${failed ? `, ${failed} FAILED` : ''}\n`);
process.exit(failed ? 1 : 0);
