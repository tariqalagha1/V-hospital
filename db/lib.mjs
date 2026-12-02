/** Database bootstrap: open, migrate, and the few helpers every layer shares. */

import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, '..');
export const schemaDir = path.join(here, 'schema');

export function openDb(file = path.join(repoRoot, 'data', 'vh.db')) {
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('pragma journal_mode = WAL;');
  db.exec('pragma foreign_keys = ON;');
  db.exec('pragma busy_timeout = 5000;');
  return db;
}

export function migrationFiles() {
  return readdirSync(schemaDir)
    .filter((f) => /^v\d+\.sql$/.test(f))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
}

/** Apply every schema file whose version is not yet recorded. Idempotent. */
export function migrate(db, { log = () => {} } = {}) {
  db.exec(`create table if not exists schema_migration (
    version integer primary key,
    applied_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );`);
  const applied = new Set(db.prepare('select version from schema_migration').all().map((r) => r.version));
  const ran = [];
  for (const file of migrationFiles()) {
    const version = Number(file.match(/\d+/)[0]);
    if (applied.has(version)) continue;
    const sql = readFileSync(path.join(schemaDir, file), 'utf8');
    db.exec('begin');
    try {
      db.exec(sql);
      // v1 inserts its own row; later files may not
      if (!db.prepare('select 1 as x from schema_migration where version = ?').get(version)) {
        db.prepare('insert into schema_migration(version) values (?)').run(version);
      }
      db.exec('commit');
    } catch (err) {
      db.exec('rollback');
      throw new Error(`migration ${file} failed: ${err.message}`);
    }
    ran.push(file);
    log(`applied ${file}`);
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
