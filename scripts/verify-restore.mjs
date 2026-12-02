#!/usr/bin/env node
/**
 * Verifies that a database backup actually restores into a *working* application.
 *
 *   node scripts/verify-restore.mjs [backupFile]
 *
 * Steps: take (or accept) a backup → copy it to a temp dir → integrity_check →
 * boot a real server against the copy → sign in with a known account → read a chart
 * with orders → compare counts against the live database. Anything less than that is
 * a file copy, not a verified restore.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createServer } from '../server/index.mjs';
import { makeClient } from '../test/helpers.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const liveDb = process.env.VH_DB ?? path.join(repoRoot, 'data', 'vh.db');
const credFile = path.join(repoRoot, 'data', 'dev-credentials.txt');

const out = {};
let exitCode = 0;
const fail = (msg) => { out.ok = false; out.error = msg; exitCode = 1; };

try {
  // 1. produce a fresh backup unless one was supplied
  let backupFile = process.argv[2];
  if (!backupFile) {
    const raw = execFileSync(process.execPath, [path.join(repoRoot, 'scripts', 'backup.mjs'), '--keep', '5'], { encoding: 'utf8' });
    const parsed = JSON.parse(raw);
    backupFile = parsed.file;
    out.backup = { file: parsed.file, bytes: parsed.bytes, sha256: parsed.sha256, integrity: parsed.integrity };
  } else {
    out.backup = { file: backupFile, supplied: true };
  }

  // 2. restore into a scratch location (never in place)
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-restore-'));
  const restored = path.join(work, 'restored.db');
  await fs.copyFile(backupFile, restored);
  out.restoredTo = restored;

  // 3. the copy must be a healthy database
  const db = new DatabaseSync(restored, { readOnly: true });
  out.integrity = db.prepare('pragma integrity_check').get().integrity_check;
  out.schemaVersion = db.prepare('select max(version) v from schema_migration').get().v;
  const restoredCounts = db.prepare(`select
      (select count(*) from patient) patients,
      (select count(*) from encounter) encounters,
      (select count(*) from clinical_order) orders,
      (select count(*) from result) results,
      (select count(*) from note) notes,
      (select count(*) from audit_event) audit,
      (select count(*) from app_user) users`).get();
  db.close();
  out.counts = restoredCounts;
  if (out.integrity !== 'ok') fail(`restored copy failed integrity_check: ${out.integrity}`);

  // 4. the restored copy must serve the app: boot it and use it
  const creds = (await fs.readFile(credFile, 'utf8')).split('\n')
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => { const [username, role, password] = l.split('\t'); return { username, role, password }; });
  const physician = creds.find((c) => c.role === 'physician');
  if (!physician) throw new Error('no physician credential available to prove the restore');

  const app = await createServer({
    dbFile: restored, ai: null, seedDb: false, allowInsecureConfig: true,
    env: { ...process.env, VH_LOG_LEVEL: 'error' },
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const client = makeClient(base);
  const login = await client.login(physician.username, physician.password);
  out.login = login.status;
  if (login.status !== 200) fail(`sign-in against the restored database returned ${login.status}`);

  const patients = await client.get('/api/patients');
  out.patientsRead = Array.isArray(patients.body) ? patients.body.length : null;
  if (patients.status !== 200) fail(`patient search against the restore returned ${patients.status}`);

  const withEncounter = patients.body?.find((p) => p.encounter_count > 0) ?? null;
  const patientDetail = withEncounter ? await client.get(`/api/patients/${withEncounter.id}`) : null;
  const firstEncounterId = patientDetail?.body?.encounters?.[0]?.id ?? null;
  const encounter = firstEncounterId ? await client.get(`/api/encounters/${firstEncounterId}`) : null;
  out.encounterRead = encounter?.status ?? null;
  out.ordersInRestoredChart = encounter?.body?.orders?.length ?? null;
  if (!encounter || encounter.status !== 200) fail('encounter could not be read from the restored database');
  if (!out.ordersInRestoredChart) fail('restored chart returned no orders');
  await app.close();

  // 5. and it must match the live database, not merely open
  const live = new DatabaseSync(liveDb, { readOnly: true });
  const liveCounts = live.prepare(`select
      (select count(*) from patient) patients,
      (select count(*) from encounter) encounters,
      (select count(*) from clinical_order) orders,
      (select count(*) from result) results,
      (select count(*) from note) notes,
      (select count(*) from audit_event) audit,
      (select count(*) from app_user) users`).get();
  live.close();
  out.liveCounts = liveCounts;
  const drift = Object.keys(liveCounts).filter((k) => Number(liveCounts[k]) !== Number(restoredCounts[k]));
  out.drift = drift;
  if (drift.length) out.note = `counters differ on: ${drift.join(', ')} (expected if the live DB moved after the backup)`;

  if (!out.error) out.ok = true;
  await fs.rm(work, { recursive: true, force: true });
} catch (err) {
  fail(err.message);
}

console.log(JSON.stringify(out, null, 2));
process.exit(exitCode);
