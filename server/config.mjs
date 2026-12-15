/** Runtime configuration, validated once at startup. */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bool = (v, fallback) => (v == null ? fallback : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));

export function loadConfig(env = process.env) {
  const problems = [];
  const rawMode = env.VH_MODE == null ? '' : String(env.VH_MODE).trim().toLowerCase();
  const MODES = ['development', 'desktop', 'server', 'test'];
  let mode = rawMode;
  if (mode && !MODES.includes(mode)) {
    problems.push(`VH_MODE must be one of ${MODES.join('|')} (got "${rawMode}").`);
    mode = 'server';
  }
  if (!mode) {
    if (env.NODE_ENV === 'production') {
      problems.push(`VH_MODE must be explicitly set to ${MODES.join('|')} in production (NODE_ENV alone is not sufficient).`);
      mode = 'server';
    } else {
      // Non-production callers that do not select a mode stay in development (seeded, dev helpers enabled).
      // Every production-shaped mode (server, desktop) must be named explicitly.
      mode = 'development';
    }
  }
  const production = mode === 'server' || mode === 'desktop';
  const devMode = mode === 'development' || mode === 'test';
  const requestedDev = bool(env.VH_DEV, false);
  const isLoopback = ['127.0.0.1', '::1', 'localhost'].includes(String(env.VH_HOST ?? '127.0.0.1').toLowerCase());
  const config = {
    mode,
    production,
    port: Number(env.PORT ?? (production ? 8080 : 4173)),
    host: env.VH_HOST ?? '127.0.0.1',
    dbPath: env.VH_DB ?? path.join(repoRoot, 'data', production ? 'vh.prod.db' : 'vh.db'),
    sessionTtlMs: Number(env.VH_SESSION_TTL_MS ?? 8 * 3600_000),
    keyPassphraseFile: env.VH_KEY_PASSPHRASE_FILE ?? null,
    // `Secure` must be on the moment traffic is TLS; desktop mode is loopback HTTP only.
    cookieSecure: bool(env.VH_COOKIE_SECURE, mode === 'desktop' ? false : production),
    trustProxy: bool(env.VH_TRUST_PROXY, false),
    logLevel: env.VH_LOG_LEVEL ?? (production ? 'info' : 'debug'),
    exposeDevAccounts: devMode && bool(env.VH_DEV, true),
    seedDemoData: devMode,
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

  if (!Number.isFinite(config.port) || config.port < 1 || config.port > 65535) problems.push(`PORT is not a valid port: ${env.PORT}`);
  if (production && requestedDev) problems.push(`VH_DEV must not be set in ${mode} mode.`);
  if (production && config.exposeDevAccounts) problems.push(`development accounts are not permitted in ${mode} mode.`);
  if (mode === 'desktop' && !isLoopback) problems.push(`desktop mode binds loopback only (VH_HOST=${config.host}).`);
  if (!env.VH_KEY_PASSPHRASE && !config.keyPassphraseFile && mode === 'server') {
    problems.push('VH_KEY_PASSPHRASE must be set in production (the vault would fall back to a sidecar file).');
  }
  if (mode === 'server' && !config.cookieSecure) problems.push('VH_COOKIE_SECURE must be set in production (cookies would travel in clear text).');
  if (mode === 'desktop' && config.cookieSecure && !isLoopback) problems.push('desktop cookies require a loopback host.');
  if (production && config.trustProxy && !config.cookieSecure) problems.push('VH_TRUST_PROXY without VH_COOKIE_SECURE is unsafe.');
  if (production && env.VH_SCRYPT_N && Number(env.VH_SCRYPT_N) !== 131072) {
    problems.push(`VH_SCRYPT_N cannot be lowered in ${mode} mode (password KDF target is N=131072).`);
  }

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
