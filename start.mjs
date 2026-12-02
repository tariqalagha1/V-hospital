#!/usr/bin/env node
/**
 * Production entry point.
 *
 *   NODE_ENV=production \
 *   VH_COOKIE_SECURE=1 VH_KEY_PASSPHRASE=… VH_DB=/var/lib/vh/vh.db \
 *   node start.mjs
 *
 * Refuses to start on an unsafe configuration (see server/config.mjs).
 * Zero dependencies; nothing to install before the first request.
 */

import { createServer } from './server/index.mjs';
import { diskEncryptionStatus, evaluateDiskPolicy } from './server/diskcheck.mjs';
import { createMllpServer } from './server/mllp.mjs';
import { ingestMessage } from './server/hl7/ingest.mjs';

let app;
try {
  app = await createServer();          // asserts production safety
} catch (err) {
  console.error(err.message);
  process.exit(78);                    // EX_CONFIG
}

const { server, config, log } = app;

// Encryption at rest: the database file's volume must be encrypted, or we refuse to serve.
const disk = await diskEncryptionStatus(config.dbPath);
const policy = evaluateDiskPolicy({ status: disk, production: config.production, allowUnencrypted: config.allowUnencryptedDisk });
log[policy.ok ? 'info' : 'error']('disk_encryption', { policy: policy.level, method: disk.method, detail: disk.detail, ok: policy.ok });
if (!policy.ok) {
  console.error(`Refusing to serve patient data: ${policy.reason}\n` +
    'Options: enable BitLocker/LUKS on that volume, move VH_DB to an encrypted volume, ' +
    'or set VH_ALLOW_UNENCRYPTED_DISK=1 with written risk acceptance.');
  process.exit(78);
}

server.listen(config.port, config.host, () => {
  log.info('listening', {
    host: config.host, port: config.port, db: config.dbPath,
    production: config.production, secureCookies: config.cookieSecure,
  });
});

// HL7 v2 inbound, opt-in: only when a port is configured.
let mllp = null;
if (config.mllpPort) {
  mllp = createMllpServer({
    port: config.mllpPort,
    host: config.mllpHost,
    log,
    onMessage: (raw) => {
      const out = ingestMessage(app.db, raw, { source: 'mllp' });
      log.info('hl7.inbound', { controlId: out.controlId, type: out.messageType, status: out.status });
      return out.ack;
    },
  });
  const addr = await mllp.listen();
  log.info('mllp_listening', { host: addr.address, port: addr.port });
}

server.on('error', (err) => {
  log.error('listen_failed', { message: err.message });
  process.exit(1);
});

let closing = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    log.info('shutdown_begin', { signal });
    if (mllp) await mllp.close().catch(() => {});
    server.close(async () => {
      log.info('shutdown_complete', {});
      process.exit(0);
    });
    // do not hang forever on a stuck connection
    setTimeout(() => { log.warn('shutdown_timeout', {}); process.exit(1); }, 10_000).unref();
  });
}

process.on('uncaughtException', (err) => {
  log.error('uncaught', { message: err.message, stack: err.stack?.split('\n').slice(0, 6).join(' | ') });
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  log.error('unhandled_rejection', { message: String(reason) });
});
