/** Structured JSON-lines logger. No PHI beyond identifiers already in the URL path. */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger({ level = 'info', stream = process.stdout } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const write = (lvl, msg, fields = {}) => {
    if ((LEVELS[lvl] ?? 0) < threshold) return;
    const line = JSON.stringify({ t: new Date().toISOString(), level: lvl, msg, ...fields });
    (lvl === 'error' || lvl === 'warn' ? process.stderr : stream).write(line + '\n');
  };
  return {
    debug: (msg, f) => write('debug', msg, f),
    info: (msg, f) => write('info', msg, f),
    warn: (msg, f) => write('warn', msg, f),
    error: (msg, f) => write('error', msg, f),
    /** One line per request: method, path (no query), status, duration, actor id. */
    request: ({ method, path, status, ms, actor }) => write(status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info', 'http', {
      method, path, status, ms, actor: actor ?? null,
    }),
  };
}
