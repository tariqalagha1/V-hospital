/**
 * VH agent core — one streaming, tool-calling loop over any registered provider.
 *
 * Canonical message shape (OpenAI-like, because it is the most expressive of the
 * three dialects):
 *   { role: 'system'|'user'|'assistant'|'tool', content: string,
 *     tool_calls?: [{ id, name, arguments }], tool_call_id?: string, name?: string }
 * Providers that cannot express a shape get it translated; nothing is silently
 * dropped without a note in `notes`.
 */

import { getProvider, listProviders, ProviderError, DIALECT } from './providers.mjs';
import { postStream, sseEvents, assertOk, authHeaders } from './http.mjs';

const now = () => performance.now();

export function redactSecrets(text, secrets = []) {
  let out = String(text ?? '');
  for (const s of secrets) {
    if (s && s.length >= 6) out = out.split(s).join('«redacted»');
  }
  return out
    .replace(/\b(sk|xai|gsk|gsk_|or|pplx)-[A-Za-z0-9_\-]{12,}/g, '«redacted»')
    .replace(/\bAIza[0-9A-Za-z_\-]{20,}/g, '«redacted»');
}

export class VHAgent {
  /**
   * @param {object} opts
   * @param {import('./keystore.mjs').KeyVault} opts.vault   key source
   * @param {string}  [opts.defaultProvider]
   * @param {Record<string,string>} [opts.baseUrls]          per-provider URL override (proxies, tests, Azure)
   * @param {(entry:object)=>void|Promise<void>} [opts.audit]
   * @param {number}  [opts.timeoutMs]
   */
  constructor(opts = {}) {
    this.vault = opts.vault ?? null;
    this.defaultProvider = opts.defaultProvider ?? 'deepseek';
    this.baseUrls = opts.baseUrls ?? {};
    this.audit = opts.audit ?? null;
    this.timeoutMs = opts.timeoutMs ?? 60000;
    this.tools = new Map();
    this.notes = [];
  }

  addTool(tool) {
    if (!tool?.name || typeof tool.handler !== 'function') throw new Error('addTool needs { name, description, parameters, handler }');
    this.tools.set(tool.name, tool);
    return this;
  }

  /** Providers this vault can actually call right now. */
  async available() {
    const keys = this.vault ? await this.vault.list() : [];
    const keyed = new Set(keys.map((k) => k.provider));
    return listProviders().map((p) => ({
      ...p,
      keyed: keyed.has(p.id),
      usable: p.local || keyed.has(p.id) || !!this.baseUrls[p.id],
    }));
  }

  async _resolve({ provider, model, baseUrl }) {
    const prov = getProvider(provider ?? this.defaultProvider);
    if (prov.requiresBaseUrl && !(baseUrl || this.baseUrls[prov.id] || prov.baseUrl)) {
      throw new ProviderError(`${prov.label} needs a resource endpoint (baseUrl).`, { provider: prov.id, code: 'missing_base_url' });
    }
    let apiKey = null;
    if (prov.auth !== 'none' && this.vault) apiKey = await this.vault.getKey(prov.id);
    if (prov.auth !== 'none' && !apiKey && !this.baseUrls[prov.id]) {
      throw new ProviderError(`No API key stored for ${prov.label}. Add one in Settings → AI providers.`, {
        provider: prov.id, code: 'missing_key',
      });
    }
    const base = (baseUrl || this.baseUrls[prov.id] || prov.baseUrl).replace(/\/+$/, '');
    const chosenModel = model || prov.defaultModel;
    if (model && prov.models.length && !prov.models.includes(model)) {
      this.notes.push(`model "${model}" is not in the known list for ${prov.id}; sending it anyway`);
    }
    return { prov, apiKey, base, model: chosenModel };
  }

  async run({
    messages, system, provider, model, baseUrl,
    tools = [...this.tools.values()], maxSteps = 6,
    temperature = 0.2, maxTokens = 2048, onToken, signal,
  } = {}) {
    const { prov, apiKey, base, model: chosen } = await this._resolve({ provider, model, baseUrl });
    const convo = [];
    if (system) convo.push({ role: 'system', content: String(system) });
    for (const m of messages ?? []) convo.push({ ...m });

    const secrets = [apiKey].filter(Boolean);
    const usage = { input: 0, output: 0, total: 0 };
    const steps = [];

    for (let step = 0; step < maxSteps; step++) {
      const t0 = now();
      const turn = await this._oneTurn({
        prov, apiKey, base, model: chosen, convo, tools, temperature, maxTokens, onToken, signal, secrets,
      });
      const latencyMs = Math.round(now() - t0);

      usage.input += turn.usage?.input ?? 0;
      usage.output += turn.usage?.output ?? 0;
      usage.total = usage.input + usage.output;

      const assistantMsg = { role: 'assistant', content: turn.text ?? '' };
      if (turn.toolCalls?.length) assistantMsg.tool_calls = turn.toolCalls;
      convo.push(assistantMsg);
      steps.push({ step, latencyMs, text: (turn.text ?? '').length, toolCalls: (turn.toolCalls ?? []).map((t) => t.name), stopReason: turn.stopReason });

      await this.audit?.({ provider: prov.id, model: chosen, latencyMs, usage: turn.usage, toolCalls: assistantMsg.tool_calls ?? [], stopReason: turn.stopReason, step });

      if (!turn.toolCalls?.length) {
        return { text: turn.text ?? '', messages: convo, usage, steps, provider: prov.id, model: chosen, stopReason: turn.stopReason };
      }

      for (const call of turn.toolCalls) {
        const tool = this.tools.get(call.name);
        let payload;
        if (!tool) {
          payload = { error: `unknown tool "${call.name}"` };
        } else {
          try {
            const args = call.arguments && typeof call.arguments === 'object' ? call.arguments : safeJson(call.arguments);
            payload = await tool.handler(args, { agent: this, provider: prov.id });
          } catch (err) {
            payload = { error: String(err?.message ?? err) };
          }
        }
        convo.push({
          role: 'tool',
          tool_call_id: call.id,
          name: call.name,
          content: typeof payload === 'string' ? payload : JSON.stringify(payload).slice(0, 8000),
        });
      }
    }

    return {
      text: lastAssistantText(convo), messages: convo, usage, steps,
      provider: prov.id, model: chosen, stopReason: 'max_steps',
    };
  }

  async chat({ messages, system, provider, model, onToken, temperature, maxTokens, signal }) {
    const r = await this.run({ messages, system, provider, model, onToken, temperature, maxTokens, signal, tools: [], maxSteps: 1 });
    return r.text;
  }

  // ---- one provider round-trip -------------------------------------------

  async _oneTurn({ prov, apiKey, base, model, convo, tools, temperature, maxTokens, onToken, signal, secrets }) {
    const encoder = ENCODERS[prov.dialect];
    const decoder = DECODERS[prov.dialect];
    const { url, body } = encoder({ prov, base, model, convo, tools: tools.map(toToolSpec), temperature, maxTokens });

    let response;
    try {
      response = await postStream(url, { headers: authHeaders(prov, apiKey), body, timeoutMs: this.timeoutMs, signal });
    } catch (err) {
      throw new ProviderError(`Could not reach ${prov.label}: ${redactSecrets(err?.message, secrets)}`, {
        provider: prov.id, code: 'network', retryable: true,
      });
    }
    await assertOk(prov, response);
    return decoder({ response, onToken });
  }
}

function safeJson(s) {
  try { return JSON.parse(s ?? '{}'); } catch { return {}; }
}

function lastAssistantText(convo) {
  for (let i = convo.length - 1; i >= 0; i--) if (convo[i].role === 'assistant' && convo[i].content) return convo[i].content;
  return '';
}

function toToolSpec(t) {
  return { name: t.name, description: t.description ?? '', parameters: t.parameters ?? { type: 'object', properties: {} } };
}

// ---- encoders -------------------------------------------------------------

const ENCODERS = {
  [DIALECT.OPENAI]: ({ prov, base, model, convo, tools, temperature, maxTokens }) => {
    const messages = convo.map((m) => {
      if (m.role === 'tool') return { role: 'tool', tool_call_id: m.tool_call_id, content: m.content ?? '' };
      if (m.role === 'assistant' && m.tool_calls?.length) {
        return {
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.tool_calls.map((c) => ({
            id: c.id, type: 'function',
            function: { name: c.name, arguments: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments ?? {}) },
          })),
        };
      }
      return { role: m.role, content: m.content ?? '' };
    });
    return {
      url: `${base}/chat/completions`,
      body: {
        model, messages, stream: true, temperature, max_tokens: maxTokens,
        stream_options: { include_usage: true },
        ...(tools.length ? { tools: tools.map((t) => ({ type: 'function', function: t })), tool_choice: 'auto' } : {}),
      },
    };
  },

  [DIALECT.ANTHROPIC]: ({ prov, base, model, convo, tools, temperature, maxTokens }) => {
    const system = convo.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const messages = [];
    for (const m of convo) {
      if (m.role === 'system') continue;
      if (m.role === 'tool') {
        messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: String(m.content ?? '') }] });
        continue;
      }
      if (m.role === 'assistant' && m.tool_calls?.length) {
        const content = [];
        if (m.content) content.push({ type: 'text', text: m.content });
        for (const c of m.tool_calls) {
          content.push({ type: 'tool_use', id: c.id, name: c.name, input: typeof c.arguments === 'object' ? c.arguments : safeJson(c.arguments) });
        }
        messages.push({ role: 'assistant', content });
        continue;
      }
      messages.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content ?? '' });
    }
    return {
      url: `${base}/messages`,
      body: {
        model, max_tokens: maxTokens, temperature, messages, stream: true,
        ...(system ? { system } : {}),
        ...(tools.length ? { tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })) } : {}),
      },
    };
  },

  [DIALECT.GEMINI]: ({ prov, base, model, convo, tools, temperature, maxTokens }) => {
    const system = convo.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const contents = [];
    for (const m of convo) {
      if (m.role === 'system') continue;
      if (m.role === 'tool') {
        contents.push({ role: 'user', parts: [{ functionResponse: { name: m.name ?? 'tool', response: { result: String(m.content ?? '') } } }] });
        continue;
      }
      if (m.role === 'assistant' && m.tool_calls?.length) {
        const parts = [];
        if (m.content) parts.push({ text: m.content });
        for (const c of m.tool_calls) {
          parts.push({ functionCall: { name: c.name, args: typeof c.arguments === 'object' ? c.arguments : safeJson(c.arguments) } });
        }
        contents.push({ role: 'model', parts });
        continue;
      }
      contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: String(m.content ?? '') }] });
    }
    return {
      url: `${base}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
      body: {
        contents,
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        ...(tools.length ? { tools: [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })) }] } : {}),
        generationConfig: { temperature, maxOutputTokens: maxTokens },
      },
    };
  },
};

// ---- decoders -------------------------------------------------------------

async function maybePush(onToken, text) {
  if (!text) return;
  if (typeof onToken === 'function') await onToken(text);
}

const DECODERS = {
  [DIALECT.OPENAI]: async ({ response, onToken }) => {
    let text = '';
    const calls = [];
    let stopReason = null;
    let usage = null;

    for await (const { data } of sseEvents(response)) {
      if (!data || data === '[DONE]') continue;
      let json;
      try { json = JSON.parse(data); } catch { continue; }
      if (json.usage) usage = { input: json.usage.prompt_tokens ?? 0, output: json.usage.completion_tokens ?? 0 };
      const choice = json.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) stopReason = choice.finish_reason;
      const delta = choice.delta ?? {};
      if (delta.content) { text += delta.content; await maybePush(onToken, delta.content); }
      for (const tc of delta.tool_calls ?? []) {
        const i = tc.index ?? calls.length;
        calls[i] ??= { id: tc.id ?? `call_${i}`, name: '', arguments: '' };
        if (tc.id) calls[i].id = tc.id;
        if (tc.function?.name) calls[i].name += tc.function.name;
        if (tc.function?.arguments) calls[i].arguments += tc.function.arguments;
      }
    }

    return {
      text,
      stopReason,
      usage: usage ?? { input: 0, output: 0 },
      toolCalls: calls.filter((c) => c && c.name).map((c) => ({
        id: c.id,
        name: c.name,
        arguments: safeJson(c.arguments),
        argumentsRaw: c.arguments,
      })),
    };
  },

  [DIALECT.ANTHROPIC]: async ({ response, onToken }) => {
    let text = '';
    const calls = [];
    const open = new Map();
    let stopReason = null;
    const usage = { input: 0, output: 0 };

    for await (const { event, data } of sseEvents(response)) {
      if (!data || data === '[DONE]') continue;
      let json;
      try { json = JSON.parse(data); } catch { continue; }
      const type = json.type ?? event;

      if (type === 'message_start' && json.message?.usage) {
        usage.input = json.message.usage.input_tokens ?? 0;
        usage.output = json.message.usage.output_tokens ?? 0;
      } else if (type === 'content_block_start' && json.content_block?.type === 'tool_use') {
        open.set(json.index, { id: json.content_block.id, name: json.content_block.name, arguments: '' });
      } else if (type === 'content_block_delta') {
        const d = json.delta ?? {};
        if (d.type === 'text_delta' && d.text) { text += d.text; await maybePush(onToken, d.text); }
        if (d.type === 'input_json_delta' && open.has(json.index)) open.get(json.index).arguments += d.partial_json ?? '';
      } else if (type === 'content_block_stop' && open.has(json.index)) {
        const c = open.get(json.index);
        calls.push({ id: c.id, name: c.name, arguments: safeJson(c.arguments), argumentsRaw: c.arguments });
        open.delete(json.index);
      } else if (type === 'message_delta') {
        if (json.delta?.stop_reason) stopReason = json.delta.stop_reason;
        if (json.usage?.output_tokens != null) usage.output = json.usage.output_tokens;
      }
    }

    return { text, stopReason, usage, toolCalls: calls.filter((c) => c.name) };
  },

  [DIALECT.GEMINI]: async ({ response, onToken }) => {
    let text = '';
    const calls = [];
    let stopReason = null;
    const usage = { input: 0, output: 0 };

    for await (const { data } of sseEvents(response)) {
      if (!data || data === '[DONE]') continue;
      let json;
      try { json = JSON.parse(data); } catch { continue; }
      if (json.usageMetadata) {
        usage.input = json.usageMetadata.promptTokenCount ?? usage.input;
        usage.output = json.usageMetadata.candidatesTokenCount ?? usage.output;
      }
      const cand = json.candidates?.[0];
      if (!cand) continue;
      if (cand.finishReason) stopReason = cand.finishReason;
      for (const part of cand.content?.parts ?? []) {
        if (part.text) { text += part.text; await maybePush(onToken, part.text); }
        if (part.functionCall) {
          calls.push({ id: `call_${calls.length}`, name: part.functionCall.name, arguments: part.functionCall.args ?? {} });
        }
      }
    }

    return { text, stopReason, usage, toolCalls: calls };
  },
};

export { DIALECT };
