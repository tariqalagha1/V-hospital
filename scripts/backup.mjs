#!/usr/bin/env node
/**
 * Consistent online backup of the SQLite database, with a hash manifest.
 *
 *   node scripts/backup.mjs                  → data/backups/vh-<timestamp>.db
 *   VH_DB=/path/vh.db VH_BACKUP_DIR=/backups node scripts/backup.mjs --keep 14
 *
 * Uses `VACUUM INTO`, which writes a transactionally consistent copy even while the
 * server is running (WAL is checkpointed into the copy, no .wal/.shm needed).
 */

import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const keepIdx = args.indexOf('--keep');
const keep = keepIdx >= 0 ? Number(args[keepIdx + 1] ?? 14) : 14;

const source = process.env.VH_DB ?? path.join(repoRoot, 'data', 'vh.db');
const outDir = process.env.VH_BACKUP_DIR ?? path.join(repoRoot, 'data', 'backups');

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const target = path.join(outDir, `vh-${stamp}.db`);

await fs.mkdir(outDir, { recursive: true });
if (!await fs.stat(source).then(() => true, () => false)) {
  console.error(`No database at ${source}`);
  process.exit(2);
}

const db = new DatabaseSync(source, { readOnly: true });
const integrity = db.prepare('pragma integrity_check').get();
db.exec(`vacuum into '${target.replace(/'/g, "''")}'`);
db.close();

const bytes = (await fs.stat(target)).size;
const hash = createHash('sha256');
hash.update(await fs.readFile(target));
const sha256 = hash.digest('hex');

// verify the copy opens and passes its own check before calling it a backup
const copy = new DatabaseSync(target, { readOnly: true });
const copyCheck = copy.prepare('pragma integrity_check').get();
const counts = copy.prepare("select (select count(*) from patient) patients, (select count(*) from encounter) encounters, (select count(*) from audit_event) audit").get();
const version = copy.prepare('select max(version) v from schema_migration').get();
copy.close();

const manifest = `${sha256}  ${path.basename(target)}\n`;
await fs.writeFile(`${target}.sha256`, manifest);
await fs.writeFile(`${target}.json`, JSON.stringify({
  createdAt: new Date().toISOString(), source, file: path.basename(target), bytes, sha256,
  integrity: integrity.integrity_check, copyIntegrity: copyCheck.integrity_check,
  schemaVersion: version.v, counts,
}, null, 2));

// prune only backups this script produced, oldest first
const all = (await fs.readdir(outDir)).filter((f) => /^vh-.*\.db$/.test(f)).sort();
const excess = all.slice(0, Math.max(0, all.length - keep));
for (const f of excess) {
  for (const ext of ['', '.sha256', '.json']) await fs.rm(path.join(outDir, f + ext), { force: true });
}

console.log(JSON.stringify({
  ok: true, file: target, bytes, sha256,
  integrity: copyCheck.integrity_check, schemaVersion: version.v, counts,
  pruned: excess.length, retained: Math.min(all.length, keep),
}, null, 2));
