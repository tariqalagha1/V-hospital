#!/usr/bin/env node
/**
 * Rotate the key that protects stored secrets.
 *
 *   VH_KEY_PASSPHRASE=<old> VH_KEY_PASSPHRASE_NEW=<new> node scripts/rotate-keys.mjs [--db data/vh.db]
 *
 * Every row is decrypted with the old passphrase and re-encrypted with the new one, one row at a
 * time, and each row is read back and compared before the next is touched. Any failure stops the
 * run with the rows already rotated still valid under the old key, so the procedure is: fix, rerun.
 */

import { openDb, migrate } from '../db/lib.mjs';
import { decryptSecret, encryptSecret } from '../server/secrets.mjs';

const args = process.argv.slice(2);
const dbPath = args.includes('--db') ? args[args.indexOf('--db') + 1] : 'data/vh.db';
const oldPass = process.env.VH_KEY_PASSPHRASE;
const newPass = process.env.VH_KEY_PASSPHRASE_NEW;

if (!oldPass || !newPass) {
  console.error('Both VH_KEY_PASSPHRASE and VH_KEY_PASSPHRASE_NEW are required.');
  process.exit(78);
}
if (newPass === oldPass) {
  console.error('The new passphrase is identical to the old one.');
  process.exit(78);
}
if (newPass.length < 12) {
  console.error('The new passphrase must be at least 12 characters.');
  process.exit(78);
}

const db = openDb(dbPath);
migrate(db);

const rows = db.prepare('select id, username, totp_secret from app_user where totp_secret is not null').all();
console.log(`rotating ${rows.length} secret(s)`);

let rotated = 0;
for (const row of rows) {
  let plaintext;
  try {
    plaintext = decryptSecret(row.totp_secret, { passphrase: oldPass });
  } catch (err) {
    console.error(`cannot decrypt ${row.username}: ${err.message}`);
    console.error(`stopped after ${rotated} row(s); they are valid under the OLD passphrase`);
    process.exit(1);
  }
  const sealed = encryptSecret(plaintext, { passphrase: newPass });
  if (decryptSecret(sealed, { passphrase: newPass }) !== plaintext) {
    console.error(`round trip failed for ${row.username}; stopped after ${rotated} row(s)`);
    process.exit(1);
  }
  db.prepare('update app_user set totp_secret = ? where id = ?').run(sealed, row.id);
  rotated++;
}

console.log(`${rotated} secret(s) rotated — export VH_KEY_PASSPHRASE with the new value before restarting`);
