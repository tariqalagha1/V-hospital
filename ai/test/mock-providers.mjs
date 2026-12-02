/**
 * Loopback stand-ins for OpenAI-, Anthropic- and Gemini-shaped endpoints.
 * Lets the self-test prove request encoding, SSE decoding, tool round-trips and
 * auth-header placement without spending a token or touching a real key.
 */

import http from 'node:http';

const sse = (res, record) => {
  if (record.event) res.write(`event: ${record.event}\n`);
  res.write(`data: ${typeof record.data === 'string' ? record.data : JSON.stringify(record.data)}\n\n`);
};

export async function startMock({ failWith = null } = {}) {
  const requests = [];

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { /* keep {} */ }
    requests.push({ path: req.url, headers: req.headers, body, raw });

    if (failWith) {
      res.writeHead(failWith.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(failWith.body ?? { error: { message: 'nope' } }));
      return;
    }

    const hasToolResult = (body.messages ?? body.contents ?? []).some(
      (m) => m.role === 'tool' || (Array.isArray(m.content) && m.content.some?.((p) => p.type === 'tool_result'))
        || (Array.isArray(m.parts) && m.parts.some?.((p) => p.functionResponse)),
    );
    const hasTools = (body.tools?.length ?? 0) > 0;
    const wantsToolCall = hasTools && !hasToolResult;

    // ---- OpenAI dialect ---------------------------------------------------
    if (req.url.endsWith('/chat/completions')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      if (wantsToolCall) {
        sse(res, { data: { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_abc', type: 'function', function: { name: 'record_vitals', arguments: '{"sbp":1' } }] }, finish_reason: null }] } });
        sse(res, { data: { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '20,"dbp":80}' } }] }, finish_reason: null }] } });
        sse(res, { data: { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } } });
      } else {
        for (const piece of ['Patient ', 'BP is ', '120/80.']) {
          sse(res, { data: { choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] } });
        }
        sse(res, { data: { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 6 } } });
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    // ---- Anthropic dialect ------------------------------------------------
    if (req.url.endsWith('/messages')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      sse(res, { event: 'message_start', data: { type: 'message_start', message: { usage: { input_tokens: 12, output_tokens: 0 } } } });
      if (wantsToolCall) {
        sse(res, { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'record_vitals' } } });
        sse(res, { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"sbp":120,' } } });
        sse(res, { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"dbp":80}' } } });
        sse(res, { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } });
        sse(res, { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } } });
      } else {
        sse(res, { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
        for (const piece of ['Patient ', 'BP is ', '120/80.']) {
          sse(res, { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } } });
        }
        sse(res, { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } });
        sse(res, { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 14 } } });
      }
      sse(res, { event: 'message_stop', data: { type: 'message_stop' } });
      res.end();
      return;
    }

    // ---- Gemini dialect ---------------------------------------------------
    if (req.url.includes(':streamGenerateContent')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      if (wantsToolCall) {
        sse(res, { data: { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'record_vitals', args: { sbp: 120, dbp: 80 } } }] }, finishReason: 'STOP' }] } });
      } else {
        for (const piece of ['Patient ', 'BP is ', '120/80.']) {
          sse(res, { data: { candidates: [{ content: { role: 'model', parts: [{ text: piece }] } }] } });
        }
        sse(res, { data: { candidates: [{ content: { role: 'model', parts: [{ text: '' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4 } } });
      }
      res.end();
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'no such mock route', path: req.url }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    last: () => requests[requests.length - 1],
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
