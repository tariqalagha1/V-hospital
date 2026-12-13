/**
 * Medical K — biometrics (HM7-26), service layer with a simulated sensor.
 *
 * The claims being tested are the safeguards, not the matching: consent gates enrolment, templates are stored encrypted
 * and never returned, revocation is reasoned and single-shot, withdrawing consent takes the templates with it, and
 * identification returns candidates without granting access. Hardware equivalence is not claimed anywhere here.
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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-medical-k-'));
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

const as = async (role) => {
  const c = makeClient(base);
  const cred = app.credentials.find((x) => x.role === role);
  await c.login(cred.username, cred.password);
  return c;
};
const nurse = await as('nurse');
const doctor = await as('physician');

const S = Date.now().toString(36).toUpperCase();
const pid = Number(db.prepare(`insert into patient(mrn, given_name, family_name, date_of_birth, sex)
                               values (?, 'Kareem', ?, '1979-09-09', 'male')`).run(`MRN-${S}`, `Bio${S}`).lastInsertRowid);
const SEED = `seed-${S}`;

let enrollmentId = null;

await check('enrolment is refused until consent exists', async () => {
  const r = await nurse.post('/api/biometrics/enrollments', { subjectId: pid, seed: SEED });
  eq(r.status, 409, 'refused');
  eq(r.body.error, 'consent_required', 'named');
  eq(db.prepare('select count(*) n from biometric_enrollment where subject_id = ?').get(pid).n, 0, 'no template stored');
  return '409 consent_required · nothing stored';
});

await check('consent has to say how it was given', async () => {
  const bare = await nurse.post('/api/biometrics/consent', { subjectId: pid });
  eq(bare.status, 400, 'refused without a note');
  const ok = await nurse.post('/api/biometrics/consent', { subjectId: pid, note: 'Written consent, countersigned by ward clerk' });
  eq(ok.status, 201, 'granted');
  return `400 then 201 · consent ${ok.body.id}`;
});

await check('a template is stored encrypted and never returned', async () => {
  const r = await nurse.post('/api/biometrics/enrollments', { subjectId: pid, seed: SEED });
  eq(r.status, 201, `enrol ${JSON.stringify(r.body).slice(0, 160)}`);
  enrollmentId = r.body.id;
  assert(!('template_enc' in r.body) && !('template' in r.body), 'the response carries no template');
  eq(r.body.hasTemplate, true, 'the response admits a template exists');
  const row = db.prepare('select * from biometric_enrollment where id = ?').get(enrollmentId);
  const plainB64 = Buffer.from(`SIM1:${SEED}`).toString('base64');
  assert(row.template_enc !== plainB64, 'stored value is not the plaintext template');
  assert(row.template_enc.startsWith('v1:'), 'stored value is ciphertext v1');
  assert(!row.template_enc.includes(SEED), 'the seed does not survive in the stored value');
  eq(row.template_sha256.length, 64, 'sha-256 recorded');
  return `ciphertext v1 · sha ${row.template_sha256.slice(0, 12)}…`;
});

await check('identification finds the subject and grants nothing', async () => {
  const hit = await nurse.post('/api/biometrics/identify', { seed: SEED });
  eq(hit.status, 200, 'identified');
  eq(hit.body.matches.length, 1, 'one candidate');
  eq(hit.body.matches[0].subjectId, pid, 'the right patient');
  eq(hit.body.matches[0].score, 100, 'perfect score for the same synthetic sample');
  assert(hit.body.certified === false, 'the adapter does not claim certification');
  assert(!hit.headers?.['set-cookie'], 'no session is issued by identification');
  const miss = await nurse.post('/api/biometrics/identify', { seed: `other-${S}` });
  eq(miss.body.matches.length, 0, 'a different sample matches nobody');
  return `match ${pid} @100 · miss 0 · no cookie`;
});

await check('revocation needs the managing role and a reason, and happens once', async () => {
  const refused = await nurse.post(`/api/biometrics/enrollments/${enrollmentId}/revoke`, { reason: 'lost job' });
  eq(refused.status, 403, 'a nurse cannot revoke');
  const noReason = await doctor.post(`/api/biometrics/enrollments/${enrollmentId}/revoke`, {});
  eq(noReason.status, 400, 'reason required');
  const ok = await doctor.post(`/api/biometrics/enrollments/${enrollmentId}/revoke`, { reason: 'Patient request' });
  eq(ok.status, 200, 'revoked');
  eq(ok.body.status, 'revoked', 'status');
  const again = await doctor.post(`/api/biometrics/enrollments/${enrollmentId}/revoke`, { reason: 'again' });
  eq(again.status, 409, 'second revocation refused');
  return '403 · 400 · 200 · 409';
});

await check('withdrawing consent revokes the templates it covered', async () => {
  // the first consent is still open (only the template was revoked), so it is withdrawn and given again
  const first = await doctor.post('/api/biometrics/consent/withdraw', { subjectId: pid, reason: 'Template change' });
  eq(first.status, 200, 'earlier consent closed');
  eq(first.body.revoked, 0, 'nothing left to revoke');
  const r = await nurse.post('/api/biometrics/consent', { subjectId: pid, note: 'Verbal, in clinic' });
  eq(r.status, 201, 'consent re-granted');
  const enrolled = await nurse.post('/api/biometrics/enrollments', { subjectId: pid, seed: `${SEED}-2` });
  eq(enrolled.status, 201, 're-enrolled');
  const out = await doctor.post('/api/biometrics/consent/withdraw', { subjectId: pid, reason: 'Patient withdrew consent' });
  eq(out.status, 200, 'withdrawn');
  eq(out.body.revoked, 1, 'one template revoked with it');
  eq(db.prepare("select count(*) n from biometric_enrollment where subject_id = ? and status = 'active'").get(pid).n, 0, 'nothing active');
  const auditRows = db.prepare("select count(*) n from audit_event where action like 'biometric.%'").get().n;
  assert(auditRows >= 6, `audit trail kept (${auditRows} rows)`);
  return `revoked ${out.body.revoked} · audit rows ${auditRows}`;
});

const passed = results.length - failed;
console.log(`\nmedical K suite: ${passed}/${results.length} passed`);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name} — ${r.detail}`);
if (failed) console.log(`\n${failed} failing`);
try { await app.close?.(); } catch (err) { console.warn('WARN ' + (err?.code ?? err?.message)); }
try { await mock.close?.(); } catch (err) { console.warn('WARN ' + (err?.code ?? err?.message)); }
try { await fs.rm(tmp, { recursive: true, force: true }); } catch (err) { console.warn('WARN ' + (err?.code ?? err?.message)); }
process.exit(failed ? 1 : 0);
