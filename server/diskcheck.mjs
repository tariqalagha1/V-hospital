/**
 * Encrypted-at-rest preflight.
 *
 * SQLite has no built-in encryption here (node:sqlite cannot open SQLCipher files), so the
 * honest control is the volume: refuse to run a production database on an unencrypted disk.
 * The check is best-effort and reports three states — on, off, unknown — because a
 * non-elevated process cannot always read BitLocker state. Unknown is treated as unsafe.
 */

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { promises as fs } from 'node:fs';

function run(cmd, args, timeout = 8000) {
  try {
    return { ok: true, out: execFileSync(cmd, args, { encoding: 'utf8', timeout, windowsHide: true }).trim() };
  } catch (err) {
    return { ok: false, out: `${err.message}`.slice(0, 300) };
  }
}

/** Returns {encrypted: true|false|null, method, detail}. */
export async function diskEncryptionStatus(dbPath) {
  const resolved = path.resolve(dbPath);

  if (process.platform === 'win32') {
    const drive = (path.parse(resolved).root || 'C:\\').replace(/\\$/, '');
    const r = run('powershell', [
      '-NoProfile', '-NonInteractive', '-Command',
      `(Get-BitLockerVolume -MountPoint '${drive}' -ErrorAction Stop).ProtectionStatus`,
    ], 15000);
    if (r.ok) {
      const v = r.out.split(/\r?\n/).pop()?.trim();
      if (/^on$/i.test(v)) return { encrypted: true, method: 'BitLocker', detail: `${drive} protection on` };
      if (/^off$/i.test(v)) return { encrypted: false, method: 'BitLocker', detail: `${drive} protection off` };
      return { encrypted: null, method: 'BitLocker', detail: `unexpected status: ${v}` };
    }
    // non-elevated sessions often cannot query BitLocker; EFS on the file is a weaker signal
    const attrs = run('fsutil', ['file', 'queryval', resolved, '/v']);
    if (attrs.ok && /Encrypted/i.test(attrs.out)) {
      return { encrypted: true, method: 'EFS', detail: 'file is EFS-encrypted' };
    }
    return { encrypted: null, method: 'BitLocker', detail: `query unavailable: ${r.out.split('\n')[0].slice(0, 120)}` };
  }

  if (process.platform === 'linux') {
    const r = run('lsblk', ['-no', 'FSTYPE', resolved]);
    if (r.ok && /crypto_LUKS|dm-crypt/i.test(r.out)) return { encrypted: true, method: 'LUKS', detail: r.out };
    const mount = run('findmnt', ['-no', 'FSTYPE', '-T', resolved]);
    if (mount.ok && /crypto|dm-crypt/i.test(mount.out)) return { encrypted: true, method: 'LUKS', detail: mount.out };
    return { encrypted: false, method: 'LUKS', detail: mount.out || r.out || 'not encrypted' };
  }

  return { encrypted: null, method: 'unknown', detail: `no check implemented for ${process.platform}` };
}

/**
 * Pure policy decision, kept separate so it can be tested without a real disk.
 * Production refuses an unencrypted *or* unknown volume unless explicitly overridden.
 */
export function evaluateDiskPolicy({ status, production, allowUnencrypted = false }) {
  if (!production) return { ok: true, level: 'dev', reason: 'development mode: encryption not required' };
  if (allowUnencrypted) return { ok: true, level: 'override', reason: 'VH_ALLOW_UNENCRYPTED_DISK is set' };
  if (status?.encrypted === true) return { ok: true, level: 'encrypted', reason: `${status.method}: ${status.detail}` };
  if (status?.encrypted === false) return { ok: false, level: 'unencrypted', reason: `volume holding the database is not encrypted (${status.method}: ${status.detail})` };
  return { ok: false, level: 'unknown', reason: `could not prove the volume is encrypted (${status?.method ?? 'unknown'}: ${status?.detail ?? 'no detail'})` };
}

/** File-permission sanity for the data directory.
 *
 * POSIX modes do not exist on Windows (NTFS uses ACLs), so the meaningful check there is
 * whether a broad principal — Everyone / BUILTIN\Users / Authenticated Users — was granted
 * read or full control on a file that holds credentials or patient data.
 */
export async function dataDirPermissions(dataDir) {
  const out = { path: dataDir, exists: false, worldReadable: null, files: [], broadAclGrant: [] };
  const st = await fs.stat(dataDir).catch(() => null);
  if (!st) return out;
  out.exists = true;
  if (process.platform !== 'win32') out.worldReadable = (st.mode & 0o004) !== 0;

  for (const name of await fs.readdir(dataDir).catch(() => [])) {
    const p = path.join(dataDir, name);
    const s = await fs.stat(p).catch(() => null);
    if (!s?.isFile()) continue;
    const entry = { name, bytes: s.size, mode: (s.mode & 0o777).toString(8) };
    if (process.platform === 'win32' && /\.(db|txt|vault)$/.test(name)) {
      const acl = run('icacls', [p], 8000);
      const broad = acl.ok
        ? /\b(Everyone|BUILTIN\\Users|NT AUTHORITY\\Authenticated Users)\s*:/i.test(acl.out)
        : null;
      entry.broadAcl = broad;
      if (broad) out.broadAclGrant.push(name);
    }
    out.files.push(entry);
  }
  return out;
}
