#!/usr/bin/env node
/**
 * Regenerate the demo passwords recorded in data/dev-credentials.txt.
 *
 *   node scripts/reset-dev-credentials.mjs [--db data/vh.db] [--out data/dev-credentials.txt] [--role billing]
 *
 * The credentials file is described as "the only copy of the plaintext": if it is lost or partially
 * overwritten, those accounts are locked out of the demo with no recovery path. This rewrites it
 * from the database, generating a fresh password per user, and never prints the values.
 *
 * Development only: refuses to run when NODE_ENV=production.
 */

import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { openDb, migrate } from '../db/lib.mjs';
import { hashPassword } from '../server/auth.mjs';

if (process.env.NODE_ENV === 'production') {
  console.error('Refusing to reset demo credentials in production.');
  process.exit(78);
}

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const dbPath = opt('--db', 'data/vh.db');
const outPath = opt('--out', 'data/dev-credentials.txt');
const onlyRole = opt('--role', null);

const db = openDb(dbPath);
migrate(db);

const users = db.prepare('select id, username, display_name, role from app_user where username not like ? order by id')
  .all('system.%')
  .filter((u) => !onlyRole || u.role === onlyRole);

const rows = ['# VH demo credentials — generated for this local development database.',
  '# Password hashes live in the DB; this file is the only copy of the plaintext.'];
let changed = 0;

for (const user of users) {
  // 18 chars from base64url: ~108 bits, still typeable
  const password = randomBytes(14).toString('base64url');
  const { hash, salt, algo } = await hashPassword(password);
  db.prepare(`update app_user
              set password_hash = ?, password_salt = ?, password_algo = ?, password_changed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
                  must_change_password = 0, failed_attempts = 0, locked_until = null
              where id = ?`).run(hash, salt, algo, user.id);
  rows.push(`${user.username}\t${user.role}\t${password}`);
  changed++;
}

writeFileSync(outPath, rows.join('\n') + '\n', { mode: 0o600 });
console.log(`${changed} demo password(s) reset and recorded in ${outPath} (values not printed)`);
