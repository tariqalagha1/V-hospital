/**
 * VH AI core self-test — no network, no real keys.
 * Run: node test/self-test.mjs
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { KeyVault, hintKey } from '../src/keystore.mjs';
import { VHAgent, redactSecrets } from '../src/agent.mjs';
import { PROVIDERS, listProviders, getProvider, AuthError, ProviderError } from '../src/providers.mjs';
import { startMock } from './mock-providers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-selftest-'));
const vaultPath = path.join(tmpRoot, 'keys.vault');
const PASSPHRASE = 'self-test-passphrase-not-a-secret';
const FAKE_OPENAI = 'sk-test-OPENAI-0000000000000000';
const FAKE_ANTHROPIC = 'sk-ant-test-1111111111111111';
const FAKE_GEMINI = 'AIzaTEST2222222222222222222222222222';

const results = [];
let failed = 0;
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then((detail) => { results.push({ ok: true, name, detail }); })
    .catch((err) => { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); });
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function eq(actual, expected, label) {
  if (actual !== expected) throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

// ---------------------------------------------------------------- keystore
const vault = await new KeyVault({ path: vaultPath, passphrase: PASSPHRASE }).init();

await check('vault: stores and returns keys', async () => {
  await vault.setKey('openai', FAKE_OPENAI, { hint: hintKey(FAKE_OPENAI), label: 'test' });
  await vault.setKey('anthropic', FAKE_ANTHROPIC, { hint: hintKey(FAKE_ANTHROPIC) });
  eq(await vault.getKey('openai'), FAKE_OPENAI, 'openai key round-trip');
  eq(await vault.getKey('anthropic'), FAKE_ANTHROPIC, 'anthropic key round-trip');
  return '2 keys';
});

await check('vault: file carries no plaintext key', async () => {
  const raw = await fs.readFile(vaultPath, 'utf8');
  for (const secret of [FAKE_OPENAI, FAKE_ANTHROPIC]) assert(!raw.includes(secret), 'plaintext secret found in vault file');
  assert(raw.includes('aes-256-gcm') === false, 'vault should not store algorithm noise');
  assert(raw.includes('"ct"'), 'ciphertext field missing');
  return `${raw.length} bytes ciphertext only`;
});

await check('vault: list() exposes hints, never keys', async () => {
  const listed = await vault.list();
  eq(listed.length, 2, 'entry count');
  const blob = JSON.stringify(listed);
  assert(!blob.includes(FAKE_OPENAI) && !blob.includes(FAKE_ANTHROPIC), 'list() leaked a key');
  assert(listed.some((e) => e.hint?.includes('…')), 'hint not masked');
  return listed.map((e) => `${e.provider}=${e.hint}`).join(', ');
});

await check('vault: wrong passphrase is rejected', async () => {
  const other = new KeyVault({ path: vaultPath, passphrase: 'wrong-passphrase' });
  let threw = false;
  try { await other.init(); } catch (err) { threw = /passphrase is wrong/i.test(err.message); }
  assert(threw, 'a wrong passphrase must fail loudly');
  return 'rejected';
});

await check('vault: remove()', async () => {
  const v2 = new KeyVault({ path: vaultPath, passphrase: PASSPHRASE });
  await v2.init();
  assert(await v2.remove('anthropic'), 'remove should report true');
  assert(!(await v2.has('anthropic')), 'key still present after remove');
  await v2.setKey('anthropic', FAKE_ANTHROPIC, {});   // restore for later tests
  return 'removed and restored';
});

// ---------------------------------------------------------------- registry
await check('registry: providers registered with dialects', async () => {
  const ids = Object.keys(PROVIDERS);
  assert(ids.length >= 12, `expected >= 12 providers, got ${ids.length}`);
  for (const id of ids) {
    const p = PROVIDERS[id];
    assert(['openai', 'anthropic', 'gemini'].includes(p.dialect), `${id} has bad dialect`);
    assert(p.defaultModel, `${id} has no default model`);
  }
  const viaList = listProviders();
  eq(viaList.length, ids.length, 'listProviders length');
  return ids.join(', ');
});

await check('registry: unknown provider is a clear error', async () => {
  let code = null;
  try { getProvider('nope'); } catch (err) { code = err.code; }
  eq(code, 'unknown_provider', 'error code');
  return 'unknown_provider';
});

// ---------------------------------------------------------------- agent: openai
const mock = await startMock();
const baseUrls = {
  openai: `${mock.url}/openai`,
  anthropic: `${mock.url}/anthropic`,
  gemini: `${mock.url}/gemini`,
  deepseek: `${mock.url}/openai`,
};

const audit = [];
const agent = new VHAgent({ vault, defaultProvider: 'openai', baseUrls, audit: (e) => audit.push(e) });

await check('openai: streams text and reports usage', async () => {
  const tokens = [];
  const r = await agent.run({ provider: 'openai', messages: [{ role: 'user', content: 'BP?' }], tools: [], onToken: (t) => tokens.push(t) });
  eq(r.text, 'Patient BP is 120/80.', 'assembled text');
  assert(r.usage.input === 12 && r.usage.output === 6, `usage ${JSON.stringify(r.usage)}`);
  assert(tokens.length === 3, `expected 3 streamed pieces, got ${tokens.length}`);
  const req = mock.last();
  eq(req.headers.authorization, `Bearer ${FAKE_OPENAI}`, 'auth header');
  assert(!JSON.stringify(req.body).includes(FAKE_OPENAI), 'key must never appear in the request body');
  return `${r.text} | usage ${r.usage.total} | ${tokens.length} chunks`;
});

await check('openai: tool call loop executes handler and finishes', async () => {
  const seen = [];
  agent.addTool({
    name: 'record_vitals',
    description: 'Record patient vital signs',
    parameters: { type: 'object', properties: { sbp: { type: 'number' }, dbp: { type: 'number' } }, required: ['sbp', 'dbp'] },
    handler: async (args) => { seen.push(args); return { ok: true, recorded: args }; },
  });
  const before = mock.requests.length;
  const r = await agent.run({ provider: 'openai', messages: [{ role: 'user', content: 'record 120/80' }], maxSteps: 3 });
  eq(seen.length, 1, 'tool handler invocations');
  eq(seen[0].sbp, 120, 'parsed argument sbp');
  eq(seen[0].dbp, 80, 'parsed argument dbp');
  eq(r.text, 'Patient BP is 120/80.', 'final text after tool result');
  eq(mock.requests.length - before, 2, 'two round-trips (call, then answer)');
  const second = mock.requests[mock.requests.length - 1].body;
  const toolMsg = second.messages.find((m) => m.role === 'tool');
  assert(toolMsg, 'tool result message missing from second request');
  eq(toolMsg.tool_call_id, 'call_abc', 'tool_call_id linkage');
  assert(JSON.parse(toolMsg.content).ok === true, 'tool payload not forwarded');
  assert(audit.length >= 2, 'audit hook not called');
  return `1 tool exec, 2 round-trips, audit=${audit.length}`;
});

await check('openai: missing key is reported before any network call', async () => {
  const bare = new VHAgent({ vault, baseUrls: {} });
  let msg = '';
  try { await bare.run({ provider: 'mistral', messages: [{ role: 'user', content: 'hi' }] }); } catch (err) { msg = err.message; }
  assert(/No API key stored for Mistral/.test(msg), `unexpected error: ${msg}`);
  return 'blocked with settings pointer';
});

// ---------------------------------------------------------------- agent: anthropic
await check('anthropic: streams text, splits system, sends x-api-key', async () => {
  const tokens = [];
  const r = await agent.run({
    provider: 'anthropic', system: 'You are a triage assistant.',
    messages: [{ role: 'user', content: 'BP?' }], tools: [], onToken: (t) => tokens.push(t),
  });
  eq(r.text, 'Patient BP is 120/80.', 'assembled text');
  assert(r.usage.input === 12 && r.usage.output === 14, `usage ${JSON.stringify(r.usage)}`);
  const req = mock.last();
  eq(req.headers['x-api-key'], FAKE_ANTHROPIC, 'x-api-key header');
  eq(req.headers['anthropic-version'], '2023-06-01', 'anthropic-version header');
  eq(req.body.system, 'You are a triage assistant.', 'system hoisted out of messages');
  assert(!req.body.messages.some((m) => m.role === 'system'), 'system leaked into messages');
  assert(req.body.max_tokens > 0, 'max_tokens required by Anthropic');
  return `${r.text} | system hoisted | ${tokens.length} chunks`;
});

await check('anthropic: tool_use round-trip with input_json_delta', async () => {
  const seen = [];
  const a2 = new VHAgent({ vault, defaultProvider: 'anthropic', baseUrls });
  a2.addTool({
    name: 'record_vitals', description: 'Record vitals',
    parameters: { type: 'object', properties: { sbp: { type: 'number' }, dbp: { type: 'number' } } },
    handler: async (args) => { seen.push(args); return { ok: true }; },
  });
  const r = await a2.run({ provider: 'anthropic', messages: [{ role: 'user', content: 'record 120/80' }], maxSteps: 3 });
  eq(seen.length, 1, 'tool invocations');
  eq(seen[0].sbp, 120, 'sbp from partial_json');
  eq(r.text, 'Patient BP is 120/80.', 'final text');
  const second = mock.last().body;
  const result = second.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((p) => p.type === 'tool_result');
  assert(result, 'tool_result block missing');
  eq(result.tool_use_id, 'toolu_1', 'tool_use_id linkage');
  assert(Array.isArray(second.tools) && second.tools[0].input_schema, 'tools must use input_schema');
  return `partial_json assembled | tool_use_id=tu_1 | input_schema present`;
});

// ---------------------------------------------------------------- agent: gemini
await check('gemini: streams text and authenticates with x-goog-api-key', async () => {
  const g = new KeyVault({ path: path.join(tmpRoot, 'g.vault'), passphrase: PASSPHRASE });
  await g.init();
  await g.setKey('gemini', FAKE_GEMINI, {});
  const ag = new VHAgent({ vault: g, defaultProvider: 'gemini', baseUrls });
  const tokens = [];
  const r = await ag.run({ provider: 'gemini', messages: [{ role: 'user', content: 'BP?' }], onToken: (t) => tokens.push(t) });
  eq(r.text, 'Patient BP is 120/80.', 'assembled text');
  const req = mock.last();
  eq(req.headers['x-goog-api-key'], FAKE_GEMINI, 'x-goog-api-key header');
  assert(req.path.includes('models/gemini-2.5-flash:streamGenerateContent'), `model in path: ${req.path}`);
  assert(req.path.includes('alt=sse'), 'alt=sse missing');
  eq(req.body.contents[0].role, 'user', 'gemini role mapping');
  assert(req.body.generationConfig.maxOutputTokens > 0, 'generationConfig missing');
  return `${r.text} | ${req.path.split('/models/')[1]} | ${tokens.length} chunks`;
});

await check('gemini: functionCall round-trip', async () => {
  const g = new KeyVault({ path: path.join(tmpRoot, 'g.vault'), passphrase: PASSPHRASE });
  await g.init();
  const ag = new VHAgent({ vault: g, defaultProvider: 'gemini', baseUrls });
  const seen = [];
  ag.addTool({ name: 'record_vitals', description: 'vitals', parameters: { type: 'object', properties: {} }, handler: async (a) => { seen.push(a); return { ok: true }; } });
  await ag.run({ provider: 'gemini', messages: [{ role: 'user', content: 'record' }], maxSteps: 3 });
  eq(seen.length, 1, 'functionCall executed');
  eq(seen[0].sbp, 120, 'args decoded');
  const second = mock.last().body;
  const fr = second.contents.flatMap((c) => c.parts ?? []).find((p) => p.functionResponse);
  assert(fr, 'functionResponse missing');
  return 'functionCall/functionResponse wired';
});

// ---------------------------------------------------------------- errors
await check('errors: 401 becomes AuthError and never echoes the key', async () => {
  const badMock = await startMock({ failWith: { status: 401, body: { error: { message: 'invalid api key' } } } });
  const v3 = new KeyVault({ path: path.join(tmpRoot, 'e.vault'), passphrase: PASSPHRASE });
  await v3.init();
  await v3.setKey('openai', FAKE_OPENAI, {});
  const ag = new VHAgent({ vault: v3, baseUrls: { openai: `${badMock.url}/openai` } });
  let err = null;
  try { await ag.run({ provider: 'openai', messages: [{ role: 'user', content: 'hi' }] }); } catch (e) { err = e; }
  await badMock.close();
  assert(err instanceof AuthError, `expected AuthError, got ${err?.name}: ${err?.message}`);
  assert(!err.message.includes(FAKE_OPENAI), 'error message leaked the API key');
  eq(err.status, 401, 'status carried');
  return `${err.name} (no key in message)`;
});

await check('errors: unreachable provider is retryable, not fatal-looking', async () => {
  const ag = new VHAgent({ vault, baseUrls: { openai: 'http://127.0.0.1:1/openai' }, timeoutMs: 1500 });
  let err = null;
  try { await ag.run({ provider: 'openai', messages: [{ role: 'user', content: 'hi' }] }); } catch (e) { err = e; }
  assert(err instanceof ProviderError && err.code === 'network', `got ${err?.name}/${err?.code}`);
  assert(err.retryable === true, 'network errors should be retryable');
  return 'code=network, retryable';
});

await check('audit: entries are metadata only (no prompt content)', async () => {
  const entry = audit[0];
  const blob = JSON.stringify(entry);
  assert(!blob.includes('BP?'), 'audit entry contained prompt text');
  assert(entry.provider && entry.model && typeof entry.latencyMs === 'number', 'audit entry missing fields');
  return Object.keys(entry).join(',');
});

await check('redaction: keys wiped from arbitrary text', async () => {
  const text = `failed with ${FAKE_OPENAI} and AIzaTEST2222222222222222222222222222`;
  const out = redactSecrets(text, [FAKE_OPENAI]);
  assert(!out.includes(FAKE_OPENAI), 'known secret survived');
  assert(!out.includes('AIzaTEST'), 'pattern secret survived');
  return out;
});

await check('available(): local providers usable without a key', async () => {
  const list = await agent.available();
  const ollama = list.find((p) => p.id === 'ollama');
  assert(ollama.usable, 'ollama should be usable with no key');
  const openai = list.find((p) => p.id === 'openai');
  assert(openai.keyed, 'openai should show as keyed');
  return `${list.filter((p) => p.usable).length}/${list.length} usable`;
});

await mock.close();
await fs.rm(tmpRoot, { recursive: true, force: true });

// ---------------------------------------------------------------- report
const width = Math.max(...results.map((r) => r.name.length));
console.log('\nVH ai-agent self-test\n' + '─'.repeat(width + 12));
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(width)}  ${r.ok ? r.detail : '← ' + r.detail}`);
}
console.log('─'.repeat(width + 12));
console.log(`${results.length - failed}/${results.length} passed${failed ? `, ${failed} FAILED` : ''}\n`);
process.exit(failed ? 1 : 0);
