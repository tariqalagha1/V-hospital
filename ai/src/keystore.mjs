/** AES-256-GCM at-rest vault for provider API keys. */

import { randomBytes, scryptSync, createCipheriv, createDecipheriv, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const KDF = Object.freeze({ name: 'scrypt', N: 16384, r: 8, p: 1, keyLen: 32 });

export function defaultVaultPath() {
  const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(base, 'VH', 'keys.vault');
}

const b64 = (buf) => Buffer.from(buf).toString('base64');
const unb64 = (s) => Buffer.from(s, 'base64');
const zero = (buf) => { if (Buffer.isBuffer(buf)) buf.fill(0); };

/**
 * Resolution order for the vault passphrase:
 *   1. explicit `passphrase` option             (tests, callers that prompt)
 *   2. VH_KEY_PASSPHRASE environment variable
 *   3. <vault>.passphrase file, mode 0600, auto-generated once  [dev mode]
 *
 * (3) keeps the vault usable on a workstation before an OS keystore is wired in.
 * It is obfuscation, not secrecy: whoever can read both files can decrypt. The
 * status object says so (`protection: 'file'`) so the UI can warn. When the
 * desktop shell lands, wrap the passphrase with Electron safeStorage (DPAPI) and
 * report `protection: 'dpapi'`.
 */
export async function resolvePassphrase({ passphrase, vaultPath, allowDevFallback = true } = {}) {
  if (passphrase) return { passphrase, protection: 'caller' };
  if (process.env.VH_KEY_PASSPHRASE) return { passphrase: process.env.VH_KEY_PASSPHRASE, protection: 'env' };
  if (!allowDevFallback) throw new Error('No vault passphrase supplied (set VH_KEY_PASSPHRASE).');
  const file = `${vaultPath}.passphrase`;
  try {
    const txt = (await fs.readFile(file, 'utf8')).trim();
    if (txt) return { passphrase: txt, protection: 'file' };
  } catch { /* create below */ }
  const generated = b64(randomBytes(32));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, generated + '\n', { mode: 0o600 });
  return { passphrase: generated, protection: 'file' };
}

export class KeyVault {
  /**
   * @param {object} opts
   * @param {string} [opts.path]        vault file path
   * @param {string} [opts.passphrase]  explicit passphrase
   */
  constructor(opts = {}) {
    this.path = opts.path || defaultVaultPath();
    this.explicitPassphrase = opts.passphrase;
    this.passphrase = null;
    this.protection = 'unknown';
    this.data = null;
    this._key = null;
  }

  async init() {
    const { passphrase, protection } = await resolvePassphrase({
      passphrase: this.explicitPassphrase,
      vaultPath: this.path,
      allowDevFallback: this.explicitPassphrase !== null && this.explicitPassphrase !== undefined ? false : true,
    });
    this.passphrase = passphrase;
    this.protection = protection;

    let raw = null;
    try {
      raw = JSON.parse(await fs.readFile(this.path, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') throw new Error(`Vault at ${this.path} is unreadable: ${err.message}`);
    }

    if (!raw) {
      const salt = randomBytes(16);
      this.data = { version: 1, kdf: { ...KDF, salt: b64(salt) }, entries: {}, updatedAt: new Date().toISOString() };
      this._key = scryptSync(this.passphrase, salt, KDF.keyLen, { N: KDF.N, r: KDF.r, p: KDF.p });
      await this._flush();
      return this;
    }

    if (raw.version !== 1) throw new Error(`Unsupported vault version ${raw.version}`);
    const salt = unb64(raw.kdf.salt);
    this.data = raw;
    this._key = scryptSync(this.passphrase, salt, KDF.keyLen, { N: raw.kdf.N ?? KDF.N, r: raw.kdf.r ?? KDF.r, p: raw.kdf.p ?? KDF.p });
    if (Object.keys(raw.entries).length > 0) {
      // fail fast on a wrong passphrase instead of at first use
      const first = Object.keys(raw.entries)[0];
      try { this._decrypt(raw.entries[first]); }
      catch { throw new Error('Vault passphrase is wrong (cannot decrypt existing entries).'); }
    }
    return this;
  }

  _decrypt(entry) {
    const iv = unb64(entry.iv);
    const tag = unb64(entry.tag);
    const decipher = createDecipheriv('aes-256-gcm', this._key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(unb64(entry.ct)), decipher.final()]).toString('utf8');
  }

  _encrypt(plaintext) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this._key, iv);
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return { iv: b64(iv), ct: b64(ct), tag: b64(cipher.getAuthTag()) };
  }

  async _flush() {
    await fs.mkdir(path.dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    this.data.updatedAt = new Date().toISOString();
    await fs.writeFile(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    await fs.rename(tmp, this.path);
  }

  async setKey(providerId, secret, meta = {}) {
    const id = String(providerId).toLowerCase();
    if (!secret || String(secret).trim().length < 8) throw new Error('API key looks too short to be real.');
    this.data.entries[id] = { ...this._encrypt(String(secret).trim()), ...meta, addedAt: new Date().toISOString() };
    await this._flush();
  }

  async getKey(providerId) {
    const entry = this.data.entries[String(providerId).toLowerCase()];
    if (!entry) return null;
    return this._decrypt(entry);
  }

  async has(providerId) {
    return Object.hasOwn(this.data.entries, String(providerId).toLowerCase());
  }

  async remove(providerId) {
    const id = String(providerId).toLowerCase();
    if (!Object.hasOwn(this.data.entries, id)) return false;
    delete this.data.entries[id];
    await this._flush();
    return true;
  }

  /** Provider ids + masked hints only. Nothing here can reconstruct a key. */
  async list() {
    return Object.entries(this.data.entries).map(([id, e]) => ({
      provider: id,
      hint: e.hint ?? null,
      label: e.label ?? null,
      addedAt: e.addedAt ?? null,
    }));
  }

  status() {
    return {
      path: this.path,
      protection: this.protection,
      protectedByFile: this.protection === 'file',
      entryCount: Object.keys(this.data?.entries ?? {}).length,
    };
  }

  /** Constant-time comparison helper for callers that verify a key echo. */
  static equals(a, b) {
    const ba = Buffer.from(String(a)); const bb = Buffer.from(String(b));
    return ba.length === bb.length && timingSafeEqual(ba, bb);
  }
}

/** `sk-abcd…wxyz` — safe to show in a settings list. */
export function hintKey(secret) {
  const s = String(secret ?? '');
  if (s.length <= 10) return '••••';
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

export { zero };
