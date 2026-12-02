/** Minimal HTTP + SSE plumbing. Zero dependencies (Node >= 22 global fetch). */

import { classifyHttpError } from './providers.mjs';

export async function postStream(url, { headers = {}, body, timeoutMs = 60000, signal } = {}) {
  const controller = new AbortController();
  // guards the whole exchange, including a stalled body read; unref'd so a
  // finished request never keeps the process alive
  const timer = setTimeout(() => controller.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();
  if (signal) signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...headers },
    body: JSON.stringify(body),
    signal: controller.signal,
  });
}

/** Async-iterate `{event, data}` records from a text/event-stream or NDJSON body. */
export async function* sseEvents(response) {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let eventName = null;
  let dataLines = [];

  const flush = () => {
    if (dataLines.length === 0) { eventName = null; return null; }
    const record = { event: eventName, data: dataLines.join('\n') };
    eventName = null;
    dataLines = [];
    return record;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);

        if (line === '') {
          const rec = flush();
          if (rec) yield rec;
          continue;
        }
        if (line.startsWith(':')) continue;                      // comment/heartbeat
        if (line.startsWith('event:')) { eventName = line.slice(6).trim(); continue; }
        if (line.startsWith('data:')) { dataLines.push(line.slice(5).replace(/^ /, '')); continue; }
        if (line.startsWith('{')) { dataLines.push(line); continue; } // NDJSON fallback
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const chunk of buffer.split('\n')) {
        const line = chunk.replace(/\r$/, '');
        if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
        else if (line.startsWith('{')) dataLines.push(line);
      }
    }
    const rec = flush();
    if (rec) yield rec;
  } finally {
    try { await reader.cancel(); } catch { /* stream already closed */ }
  }
}

/** Read a failed response into a typed error, without echoing credentials. */
export async function assertOk(provider, response) {
  if (response.ok) return response;
  let text = '';
  try { text = await response.text(); } catch { /* ignore */ }
  throw classifyHttpError(provider, response.status, text);
}

export function authHeaders(provider, apiKey) {
  const headers = { ...(provider.headers || {}) };
  switch (provider.auth) {
    case 'bearer':
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;
      break;
    case 'x-api-key':
      if (apiKey) headers['x-api-key'] = apiKey;
      break;
    case 'x-goog-api-key':
      if (apiKey) headers['x-goog-api-key'] = apiKey;
      break;
    case 'none':
    default:
      break;
  }
  return headers;
}
