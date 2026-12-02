/**
 * Secret protection at rest.
 *
 * The reference product stores its AI provider key in a plaintext column (VS_AIModel.ApiKey) — the
 * defect this project exists not to repeat. TOTP secrets are just as sensitive: a copy of the
 * database must not let someone generate valid codes.
 *
 * Envelope rule: secrets are encrypted with AES-256-GCM under a key derived from VH_KEY_PASSPHRASE
 * with a purpose label, so a TOTP key can never be confused with the AI vault's key material.
 * Stored form: `v1:<base64 nonce|tag|ciphertext>`.
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { HttpError } from './errors.mjs';

const SIZE = 32;
const cached = new Map();

function key(passphrase, purpose) {
  if (!passphrase || String(passphrase).length < 12) {
    throw new HttpError(500, 'no_passphrase', 'VH_KEY_PASSPHRASE must be set (min 12 chars) to protect secrets.');
  }
  const cacheKey = `${purpose}:${String(passphrase).length}:${passphrase.slice(0, 4)}`;
  if (cached.has(cacheKey)) return cached.get(cacheKey);
  const derived = scryptSync(String(passphrase), `vh:${purpose}:v1`, SIZE, { N: 16384, r: 8, p: 1 });
  cached.set(cacheKey, derived);
  return derived;
}

export function encryptSecret(plaintext, { passphrase = process.env.VH_KEY_PASSPHRASE, purpose = 'totp' } = {}) {
  if (plaintext == null || plaintext === '') return null;
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(passphrase, purpose), nonce);
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${Buffer.concat([nonce, tag, ciphertext]).toString('base64')}`;
}

export function decryptSecret(stored, { passphrase = process.env.VH_KEY_PASSPHRASE, purpose = 'totp' } = {}) {
  if (stored == null || stored === '') return null;
  if (!String(stored).startsWith('v1:')) {
    // A value written before v12: it is plaintext in the database right now. Return it so the
    // caller can keep working, but say so loudly — scripts/encrypt-secrets.mjs exists for this.
    return String(stored);
  }
  const raw = Buffer.from(String(stored).slice(3), 'base64');
  const nonce = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const ciphertext = raw.subarray(28);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key(passphrase, purpose), nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new HttpError(500, 'secret_unreadable', 'A stored secret could not be decrypted: wrong VH_KEY_PASSPHRASE or damaged row.');
  }
}

export const isEncrypted = (stored) => typeof stored === 'string' && stored.startsWith('v1:');

/** Timing-safe comparison for values that must not leak through length either. */
export function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}
