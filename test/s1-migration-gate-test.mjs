/** S1-04 (F-25/SEC-21 migration safety) — pre-migration snapshot gate, abort on failure, FK-safe upgrade, restore check. */

import { promises as fs, readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb, migrate, schemaDir } from '../db/lib.mjs';

const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const snapshots = (dir) => readdirSync(dir).filter((f) => /\.pre-migration-v\d+-.*\.db$/.test(f));
const LATEST = Math.max(...readdirSync(schemaDir).filter((f) => /^v\d+\.sql$/.test(f)).map((f) => Number(f.match(/\d+/)[0])));

await check('fresh migration takes no snapshot; a pending migration snapshots first and passes integrity_check', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-mig-gate-'));
  const dbPath = path.join(tmp, 'vh.db');
  const db = openDb(dbPath);
  migrate(db);
  eq(db.prepare('select max(version) v from schema_migration').get().v, LATEST, 'initial version');
  eq(snapshots(tmp).length, 0, 'fresh DB should not snapshot');
  // Simulate one pending migration on an existing database.
  db.prepare('delete from schema_migration where version = ?').run(LATEST);
  db.close();
  const db2 = openDb(dbPath);
  migrate(db2);
  eq(db2.prepare('select max(version) v from schema_migration').get().v, LATEST, 're-applied version');
  db2.close();
  const files = snapshots(tmp);
  eq(files.length, 1, `snapshot count (${files.join(',')})`);
  const copy = new DatabaseSync(path.join(tmp, files[0]), { readOnly: true });
  const integrity = copy.prepare('pragma integrity_check').get().integrity_check;
  const version = copy.prepare('select max(version) v from schema_migration').get().v;
  copy.close();
  eq(integrity, 'ok', 'snapshot integrity');
  eq(version, LATEST - 1, 'snapshot version must be the pre-migration state');
  return `${files[0]} (v${LATEST - 1}, integrity ok)`;
});

await check('migration aborts when the pre-migration snapshot cannot be taken', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-mig-abort-'));
  const dbPath = path.join(tmp, 'vh.db');
  const db = openDb(dbPath);
  migrate(db);
  db.prepare('delete from schema_migration where version = ?').run(LATEST);
  const blocker = path.join(tmp, 'blocker-file');
  await fs.writeFile(blocker, 'not a directory');
  let threw = null;
  try { migrate(db, { snapshotDir: path.join(blocker, 'nested') }); }
  catch (err) { threw = err; }
  assert(threw, 'migrate did not abort when snapshot failed');
  assert(/snapshot/i.test(threw.message), `unexpected error: ${threw.message}`);
  eq(db.prepare('select max(version) v from schema_migration').get().v, LATEST - 1, 'migration must not have applied the pending version');
  db.close();
  return `aborted: ${threw.message.slice(0, 80)}`;
});

await check('a populated pre-v44 database upgrades to latest (FK-safe) and keeps its stock rows', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-mig-fk-'));
  const dbPath = path.join(tmp, 'vh.db');
  const raw = openDb(dbPath);
  raw.exec(`create table if not exists schema_migration (version integer primary key, applied_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')));`);
  const files = readdirSync(schemaDir).filter((f) => /^v\d+\.sql$/.test(f))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))
    .filter((f) => Number(f.match(/\d+/)[0]) <= 43);
  for (const f of files) {
    const v = Number(f.match(/\d+/)[0]);
    raw.exec('begin');
    raw.exec(readFileSync(path.join(schemaDir, f), 'utf8'));
    if (!raw.prepare('select 1 from schema_migration where version = ?').get(v)) raw.prepare('insert into schema_migration(version) values (?)').run(v);
    raw.exec('commit');
  }
  raw.prepare("insert into drug_catalogue(code, name) values ('LEGACY-1', 'Legacy drug')").run();
  raw.prepare("insert into stock_batch(drug_code, lot, expires_on, qty) values ('LEGACY-1', 'LOT-1', '2030-01-01', 7)").run();
  raw.close();
  const db = openDb(dbPath);
  migrate(db);
  eq(db.prepare('select max(version) v from schema_migration').get().v, LATEST, 'upgraded version');
  const row = db.prepare("select location_id, qty from stock_batch where lot = 'LOT-1'").get();
  eq(row.qty, 7, 'stock row preserved');
  eq(row.location_id, 1, 'legacy lot assigned to MAIN');
  const fk = db.prepare('pragma foreign_key_check').all();
  eq(fk.length, 0, 'foreign_key_check violations');
  db.close();
  const snaps = snapshots(tmp);
  assert(snaps.length >= 1, 'populated upgrade did not snapshot first');
  return `v43 populated → v${LATEST}, snapshot ${snaps[snaps.length - 1]}`;
});

await check('restore path: a pre-migration snapshot opens independently and passes integrity_check', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-mig-restore-'));
  const dbPath = path.join(tmp, 'vh.db');
  const db = openDb(dbPath);
  migrate(db);
  db.prepare("insert into patient(mrn, given_name, family_name, date_of_birth, sex, created_at, updated_at) values ('MRN-R1','Test','Restore','1990-01-01','male',strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now'))").run();
  db.prepare('delete from schema_migration where version = ?').run(LATEST);
  db.close();
  const db2 = openDb(dbPath);
  const patientCountBefore = db2.prepare('select count(*) c from patient').get().c;
  migrate(db2);
  db2.close();
  const snap = path.join(tmp, snapshots(tmp)[0]);
  const restorePath = path.join(tmp, 'restored.db');
  await fs.copyFile(snap, restorePath);
  const restored = new DatabaseSync(restorePath, { readOnly: true });
  const integrity = restored.prepare('pragma integrity_check').get().integrity_check;
  const count = restored.prepare('select count(*) c from patient').get().c;
  const version = restored.prepare('select max(version) v from schema_migration').get().v;
  restored.close();
  eq(integrity, 'ok', 'restored integrity');
  eq(count, patientCountBefore, 'restored row count');
  eq(version, LATEST - 1, 'restored pre-migration version');
  return `restored v${LATEST - 1} with ${count} patient(s), integrity ok`;
});

for (const r of results) console.log(`${r.ok ? 'ok' : 'FAIL'} ${r.name}${r.ok ? '' : ' — ' + r.detail}`);
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
