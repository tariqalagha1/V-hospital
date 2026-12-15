/** Shared HTTP client for the suites: keeps the cookie jar and echoes the CSRF token. */

import { randomUUID } from 'node:crypto';

export function makeClient(base) {
  const jar = new Map();

  async function call(path, { method = 'GET', body, headers = {}, withCsrf = true, autoIdempotency = true } = {}) {
    const h = { ...headers };
    if (body !== undefined) h['content-type'] = 'application/json';
    if (jar.size) h.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    if (withCsrf && method !== 'GET' && jar.has('vh_csrf') && !('x-csrf-token' in h)) h['x-csrf-token'] = jar.get('vh_csrf');
    let sendBody = body;
    if (autoIdempotency && method !== 'GET' && body && typeof body === 'object' && !Array.isArray(body)
        && !path.startsWith('/api/auth/') && !('idempotencyKey' in body) && !('idempotency-key' in h)) {
      sendBody = { ...body, idempotencyKey: `test-${randomUUID()}` };
    }

    const res = await fetch(base + path, {
      method,
      headers: h,
      body: sendBody !== undefined ? JSON.stringify(sendBody) : undefined,
    });

    const setCookies = res.headers.getSetCookie?.() ?? (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
    for (const sc of setCookies) {
      const [pair] = sc.split(';');
      const i = pair.indexOf('=');
      if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
    return {
      status: res.status,
      body: await res.json().catch(() => null),
      setCookies,
      setCookie: setCookies.join(' | '),
    };
  }

  const get = (p, opts) => call(p, opts);
  const post = (p, body, opts = {}) => call(p, { method: 'POST', body: body ?? {}, ...opts });

  async function login(username, password) {
    return call('/api/auth/login', { method: 'POST', body: { username, password }, withCsrf: false });
  }

  return { call, get, post, login, jar, csrf: () => jar.get('vh_csrf') };
}
