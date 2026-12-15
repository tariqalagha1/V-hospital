/** Database bootstrap: open, migrate, and the few helpers every layer shares. */

import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, '..');
export const schemaDir = path.join(here, 'schema');
const dbPaths = new WeakMap();

export function dbPathOf(db) { return dbPaths.get(db) ?? null; }

export function openDb(file = path.join(repoRoot, 'data', 'vh.db')) {
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('pragma journal_mode = WAL;');
  db.exec('pragma foreign_keys = ON;');
  db.exec('pragma busy_timeout = 5000;');
  dbPaths.set(db, file);
  return db;
}

export function migrationFiles() {
  return readdirSync(schemaDir)
    .filter((f) => /^v\d+\.sql$/.test(f))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
}

function preMigrationSnapshot(db, targetVersion, { snapshotDir = null } = {}) {
  const source = dbPaths.get(db);
  if (!source || source === ':memory:') return null;
  const dir = snapshotDir ?? path.dirname(source);
  const base = path.basename(source);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = path.join(dir, `${base}.pre-migration-v${targetVersion}-${stamp}.db`);
  try {
    mkdirSync(dir, { recursive: true });
    db.exec(`vacuum into '${target.replace(/'/g, "''")}'`);
    const copy = new DatabaseSync(target, { readOnly: true });
    let integrity;
    let version;
    try {
      integrity = copy.prepare('pragma integrity_check').get().integrity_check;
      version = copy.prepare('select coalesce(max(version), 0) v from schema_migration').get().v;
    } finally { copy.close(); }
    if (integrity !== 'ok') {
      throw new Error(`integrity_check on the snapshot said ${integrity}`);
    }
    return { target, integrity, version };
  } catch (err) {
    throw new Error(`Refusing to migrate: pre-migration snapshot failed (${err.message})`);
  }
}

/** Apply every schema file whose version is not yet recorded. Idempotent. */
export function migrate(db, { log = () => {}, snapshotDir = null, snapshotBeforeMigrate = true } = {}) {
  db.exec(`create table if not exists schema_migration (
    version integer primary key,
    applied_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );`);
  const applied = new Set(db.prepare('select version from schema_migration').all().map((r) => r.version));
  const pending = migrationFiles().filter((f) => !applied.has(Number(f.match(/\d+/)[0])));
  if (!pending.length) return [];

  // Upgrade safety: an existing database with pending migrations is snapshotted (VACUUM INTO) and the
  // snapshot is verified BEFORE any schema change. A fresh database has nothing to protect.
  if (snapshotBeforeMigrate && applied.size > 0) {
    const targetVersion = Number(pending[pending.length - 1].match(/\d+/)[0]);
    const snapshot = preMigrationSnapshot(db, targetVersion, { snapshotDir });
    if (snapshot) log(`pre-migration snapshot ${snapshot.target} (v${snapshot.version}, integrity ${snapshot.integrity})`);
  }

  const ran = [];
  // ALTER TABLE ... ADD COLUMN ... REFERENCES with a non-NULL default is refused while foreign_keys is ON
  // on a populated table; migrations run with enforcement paused and each migration ends with a
  // foreign_key_check before it commits.
  db.exec('pragma foreign_keys = OFF;');
  try {
    for (const file of pending) {
      const version = Number(file.match(/\d+/)[0]);
      const sql = readFileSync(path.join(schemaDir, file), 'utf8');
      db.exec('begin');
      try {
        db.exec(sql);
        // v1 inserts its own row; later files may not
        if (!db.prepare('select 1 as x from schema_migration where version = ?').get(version)) {
          db.prepare('insert into schema_migration(version) values (?)').run(version);
        }
        const violations = db.prepare('pragma foreign_key_check').all();
        if (violations.length) {
          throw new Error(`foreign_key_check reported ${violations.length} violation(s)`);
        }
        db.exec('commit');
      } catch (err) {
        db.exec('rollback');
        throw new Error(`migration ${file} failed: ${err.message}`);
      }
      ran.push(file);
      log(`applied ${file}`);
    }
  } finally {
    db.exec('pragma foreign_keys = ON;');
  }
  return ran;
}

export const now = () => new Date().toISOString();

export function audit(db, { actorId = null, actorLabel = null, action, entity, entityId = null, detail = null, aiSuggestionId = null }) {
  db.prepare(`insert into audit_event(actor_id, actor_label, action, entity, entity_id, detail, ai_suggestion_id)
              values (?,?,?,?,?,?,?)`)
    .run(actorId, actorLabel, action, entity, entityId, detail == null ? null : JSON.stringify(detail), aiSuggestionId);
}

/** Whole-number patient age from an ISO date of birth. */
export function ageFrom(dob, at = new Date()) {
  if (!dob) return null;
  const b = new Date(dob);
  if (Number.isNaN(b.getTime())) return null;
  let age = at.getFullYear() - b.getFullYear();
  const m = at.getMonth() - b.getMonth();
  if (m < 0 || (m === 0 && at.getDate() < b.getDate())) age--;
  return age >= 0 ? age : null;
}
