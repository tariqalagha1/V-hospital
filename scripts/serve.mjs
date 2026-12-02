#!/usr/bin/env node
/**
 * Bare launcher for load testing: no AI mock, no dev-credential rewriting, just the HTTP app on a
 * chosen port against a chosen database. Several of these can share one database file, which is
 * the point — that is where real SQLite lock contention appears.
 *
 *   PORT=4201 VH_DB=data/stress.db node scripts/serve.mjs
 */

import { createServer } from '../server/index.mjs';

const app = await createServer({ env: { ...process.env, VH_LOG_LEVEL: process.env.VH_LOG_LEVEL ?? 'error' } });
const port = Number(process.env.PORT ?? 4201);
await new Promise((r) => app.server.listen(port, '127.0.0.1', r));
console.log(`[serve] ${port} db=${app.config.dbPath} pid=${process.pid}`);
