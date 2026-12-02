#!/usr/bin/env node
/**
 * Encrypt any TOTP secret still stored as plaintext, and verify nobody's codes break.
 *
 *   node scripts/encrypt-secrets.mjs [--db data/vh.db] [--dry-run]
 *
 * Idempotent: rows already carrying the v1: envelope are left alone. Requires VH_KEY_PASSPHRASE.
 */

import { openDb, migrate } from '../db/lib.mjs';
import { decryptSecret, encryptSecret, isEncrypted } from '../server/secrets.mjs';

const args = process.argv.slice(2);
const dbPath = args.includes('--db') ? args[args.indexOf('--db') + 1] : 'data/vh.db';
const dryRun = args.includes('--dry-run');

if (!process.env.VH_KEY_PASSPHRASE) {
  console.error('VH_KEY_PASSPHRASE is required.');
  process.exit(78);
}

const db = openDb(dbPath);
migrate(db);

const rows = db.prepare('select id, username, totp_secret from app_user where totp_secret is not null').all();
const plain = rows.filter((r) => !isEncrypted(r.totp_secret));

console.log(`${rows.length} user(s) with MFA, ${plain.length} still plaintext`);
if (!plain.length) { console.log('nothing to do'); process.exit(0); }

let changed = 0;
for (const row of plain) {
  const secret = decryptSecret(row.totp_secret);       // legacy plaintext passes through
  const sealed = encryptSecret(secret);
  // Prove the round trip before writing: never replace a working secret with an unreadable one.
  if (decryptSecret(sealed) !== secret) {
    console.error(`round trip failed for ${row.username}; nothing written`);
    process.exit(1);
  }
  if (dryRun) { console.log(`would encrypt ${row.username}`); continue; }
  db.prepare('update app_user set totp_secret = ? where id = ?').run(sealed, row.id);
  changed++;
  console.log(`encrypted ${row.username}`);
}

if (!dryRun) console.log(`${changed} secret(s) encrypted`);
