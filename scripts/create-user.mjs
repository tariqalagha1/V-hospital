#!/usr/bin/env node
/**
 * Create or reset a staff account, outside the web app.
 *
 *   node scripts/create-user.mjs --username dr.smith --name "Dr. A. Smith" --role physician
 *   node scripts/create-user.mjs --username dr.smith --role physician --password-stdin
 *
 * The password is generated (or read from stdin) and printed exactly once to stdout.
 * It is never accepted as a command-line argument, so it cannot land in shell history.
 * A reset sets must_change_password, so the user must pick their own before using the chart.
 */

import { DatabaseSync } from 'node:sqlite';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashPassword, generatePassword } from '../server/auth.mjs';
import { migrate, openDb } from '../db/lib.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] ?? fallback : fallback;
};

const username = arg('username');
const displayName = arg('name', username);
const role = arg('role', 'nurse');
const fromStdin = args.includes('--password-stdin');
const dbPath = arg('db', process.env.VH_DB ?? path.join(repoRoot, 'data', 'vh.db'));

const ROLES = ['physician', 'nurse', 'lab', 'registrar', 'billing', 'admin'];
if (!username) {
  console.error('usage: node scripts/create-user.mjs --username <u> [--name "<display>"] [--role <role>] [--password-stdin] [--db <path>]');
  process.exit(2);
}
if (!ROLES.includes(role)) {
  console.error(`role must be one of: ${ROLES.join(', ')}`);
  process.exit(2);
}

let password;
if (fromStdin) {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  password = Buffer.concat(chunks).toString('utf8').trim();
} else {
  password = generatePassword();
}

const db = openDb(dbPath);
migrate(db);

const existing = db.prepare('select id from app_user where username = ?').get(username.toLowerCase());
const { hash, salt, algo } = await hashPassword(password);
if (existing) {
  db.prepare(`update app_user set display_name = coalesce(?, display_name), role = ?, password_hash = ?,
              password_salt = ?, password_algo = ?, must_change_password = 1, failed_attempts = 0, locked_until = null
              where id = ?`).run(displayName, role, hash, salt, algo, existing.id);
  db.prepare(`update auth_session set revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), revoke_reason = 'admin_cli'
              where user_id = ? and revoked_at is null`).run(existing.id);
} else {
  db.prepare(`insert into app_user(username, display_name, role, password_hash, password_salt, password_algo, must_change_password)
              values (?,?,?,?,?,?,1)`).run(username.toLowerCase(), displayName, role, hash, salt, algo);
}
db.prepare(`insert into audit_event(actor_label, action, entity, entity_id, detail)
            values ('cli', ?, 'app_user', ?, ?)`)
  .run(existing ? 'auth.password_reset' : 'auth.user_created',
    existing?.id ?? null,
    JSON.stringify({ username: username.toLowerCase(), role, via: 'scripts/create-user.mjs' }));
db.close();

const out = {
  ok: true,
  action: existing ? 'reset' : 'created',
  username: username.toLowerCase(),
  role,
  displayName,
  password,
  mustChangePassword: true,
  db: dbPath,
};
console.log(JSON.stringify(out, null, 2));
console.error('\n^ capture that password now; only its hash is stored. The user must change it at first sign-in.');
