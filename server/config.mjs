/** Runtime configuration, validated once at startup. */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bool = (v, fallback) => (v == null ? fallback : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));

export function loadConfig(env = process.env) {
  const production = env.NODE_ENV === 'production';
  const config = {
    production,
    port: Number(env.PORT ?? (production ? 8080 : 4173)),
    host: env.VH_HOST ?? '127.0.0.1',
    dbPath: env.VH_DB ?? path.join(repoRoot, 'data', production ? 'vh.prod.db' : 'vh.db'),
    sessionTtlMs: Number(env.VH_SESSION_TTL_MS ?? 8 * 3600_000),
    // `Secure` must be on the moment traffic is TLS; off is only sane for loopback dev.
    cookieSecure: bool(env.VH_COOKIE_SECURE, production),
    trustProxy: bool(env.VH_TRUST_PROXY, false),
    logLevel: env.VH_LOG_LEVEL ?? (production ? 'info' : 'debug'),
    exposeDevAccounts: bool(env.VH_DEV, !production),
    allowUnencryptedDisk: bool(env.VH_ALLOW_UNENCRYPTED_DISK, false),
    mllpPort: env.VH_MLLP_PORT ? Number(env.VH_MLLP_PORT) : null,
    mllpHost: env.VH_MLLP_HOST ?? '127.0.0.1',
    ai: {
      provider: env.VH_PROVIDER ?? 'deepseek',
      model: env.VH_MODEL ?? null,
      baseUrls: env.VH_BASE_URLS ? JSON.parse(env.VH_BASE_URLS) : {},
      vaultPath: env.VH_VAULT ?? undefined,
    },
  };

  const problems = [];
  if (!Number.isFinite(config.port) || config.port < 1 || config.port > 65535) problems.push(`PORT is not a valid port: ${env.PORT}`);
  if (config.production && !config.cookieSecure) problems.push('VH_COOKIE_SECURE must be set in production (cookies would travel in clear text).');
  if (config.production && !env.VH_KEY_PASSPHRASE) problems.push('VH_KEY_PASSPHRASE must be set in production (the vault would fall back to a sidecar file).');
  if (config.production && config.exposeDevAccounts) problems.push('VH_DEV must not be set in production.');
  if (config.production && config.trustProxy && !env.VH_COOKIE_SECURE) problems.push('VH_TRUST_PROXY without VH_COOKIE_SECURE is unsafe.');

  return { config, problems };
}

export function assertConfig(env = process.env) {
  const { config, problems } = loadConfig(env);
  if (problems.length) {
    throw new Error(`Refusing to start:\n  - ${problems.join('\n  - ')}`);
  }
  return config;
}

export { repoRoot };
