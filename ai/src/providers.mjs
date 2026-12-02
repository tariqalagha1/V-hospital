/**
 * VH provider registry.
 *
 * Every provider is described declaratively so the agent core never needs a
 * per-vendor code path: only three request/response *dialects* exist behind
 * these entries, and each provider names one.
 *
 * dialect:
 *   'openai'    — POST {base}/chat/completions, SSE chunks, tools[].function
 *   'anthropic' — POST {base}/messages, SSE events, tools[].input_schema
 *   'gemini'    — POST {base}/models/{model}:streamGenerateContent?alt=sse
 */

export const DIALECT = Object.freeze({
  OPENAI: 'openai',
  ANTHROPIC: 'anthropic',
  GEMINI: 'gemini',
});

/** How the API key travels. Never reproduce a key in logs or errors. */
export const AUTH = Object.freeze({
  BEARER: 'bearer',           // Authorization: Bearer <key>
  X_API_KEY: 'x-api-key',     // Anthropic
  GOOGLE: 'x-goog-api-key',   // Gemini
  NONE: 'none',               // local runtimes
});

const p = (id, label, dialect, baseUrl, auth, defaultModel, models, extra = {}) => ({
  id, label, dialect, baseUrl, auth, defaultModel, models, ...extra,
});

export const PROVIDERS = Object.freeze({
  openai: p('openai', 'OpenAI', DIALECT.OPENAI, 'https://api.openai.com/v1', AUTH.BEARER,
    'gpt-4.1', ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'gpt-4o-mini', 'o4-mini'],
    { keyUrl: 'https://platform.openai.com/api-keys' }),

  anthropic: p('anthropic', 'Anthropic', DIALECT.ANTHROPIC, 'https://api.anthropic.com/v1', AUTH.X_API_KEY,
    'claude-sonnet-4-5', ['claude-opus-4-1', 'claude-sonnet-4-5', 'claude-haiku-4-5'],
    { keyUrl: 'https://console.anthropic.com/settings/keys', headers: { 'anthropic-version': '2023-06-01' } }),

  gemini: p('gemini', 'Google Gemini', DIALECT.GEMINI, 'https://generativelanguage.googleapis.com/v1beta', AUTH.GOOGLE,
    'gemini-2.5-flash', ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'],
    { keyUrl: 'https://aistudio.google.com/apikey' }),

  deepseek: p('deepseek', 'DeepSeek', DIALECT.OPENAI, 'https://api.deepseek.com/v1', AUTH.BEARER,
    'deepseek-chat', ['deepseek-chat', 'deepseek-reasoner'],
    { keyUrl: 'https://platform.deepseek.com/api_keys' }),

  openrouter: p('openrouter', 'OpenRouter', DIALECT.OPENAI, 'https://openrouter.ai/api/v1', AUTH.BEARER,
    'anthropic/claude-sonnet-4.5', ['anthropic/claude-sonnet-4.5', 'openai/gpt-4.1', 'google/gemini-2.5-pro'],
    { keyUrl: 'https://openrouter.ai/keys' }),

  groq: p('groq', 'Groq', DIALECT.OPENAI, 'https://api.groq.com/openai/v1', AUTH.BEARER,
    'llama-3.3-70b-versatile', ['llama-3.3-70b-versatile', 'qwen/qwen3-32b'],
    { keyUrl: 'https://console.groq.com/keys' }),

  mistral: p('mistral', 'Mistral', DIALECT.OPENAI, 'https://api.mistral.ai/v1', AUTH.BEARER,
    'mistral-large-latest', ['mistral-large-latest', 'mistral-small-latest'],
    { keyUrl: 'https://console.mistral.ai/api-keys' }),

  xai: p('xai', 'xAI Grok', DIALECT.OPENAI, 'https://api.x.ai/v1', AUTH.BEARER,
    'grok-4', ['grok-4', 'grok-3-mini'],
    { keyUrl: 'https://console.x.ai' }),

  together: p('together', 'Together AI', DIALECT.OPENAI, 'https://api.together.xyz/v1', AUTH.BEARER,
    'meta-llama/Llama-3.3-70B-Instruct-Turbo', ['meta-llama/Llama-3.3-70B-Instruct-Turbo', 'Qwen/Qwen2.5-72B-Instruct-Turbo'],
    { keyUrl: 'https://api.together.ai/settings/api-keys' }),

  azure_openai: p('azure_openai', 'Azure OpenAI', DIALECT.OPENAI, '', AUTH.BEARER,
    'gpt-4.1', ['gpt-4.1', 'gpt-4o'],
    { keyUrl: 'https://portal.azure.com', requiresBaseUrl: true, queryKey: 'api-version', queryValue: '2024-10-21' }),

  ollama: p('ollama', 'Ollama (local)', DIALECT.OPENAI, 'http://127.0.0.1:11434/v1', AUTH.NONE,
    'llama3.2', ['llama3.2', 'qwen2.5', 'mistral'], { local: true }),

  lmstudio: p('lmstudio', 'LM Studio (local)', DIALECT.OPENAI, 'http://127.0.0.1:1234/v1', AUTH.NONE,
    'local-model', ['local-model'], { local: true }),
});

export class ProviderError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = 'ProviderError';
    Object.assign(this, info);
  }
}
export class AuthError extends ProviderError {
  constructor(message, info = {}) { super(message, info); this.name = 'AuthError'; }
}
export class RateLimitError extends ProviderError {
  constructor(message, info = {}) { super(message, info); this.name = 'RateLimitError'; this.retryable = true; }
}

export function listProviders() {
  return Object.values(PROVIDERS).map(({ id, label, defaultModel, models, local, requiresBaseUrl, keyUrl }) =>
    ({ id, label, defaultModel, models, local: !!local, requiresBaseUrl: !!requiresBaseUrl, keyUrl }));
}

export function getProvider(id) {
  const key = String(id ?? '').trim().toLowerCase();
  const found = PROVIDERS[key];
  if (!found) {
    throw new ProviderError(`Unknown provider "${id}". Known: ${Object.keys(PROVIDERS).join(', ')}`, { code: 'unknown_provider' });
  }
  return found;
}

/** Map an HTTP status to a typed error. Keys never appear in these messages. */
export function classifyHttpError(provider, status, bodyText) {
  const info = { provider: provider.id, status, retryable: false };
  const detail = typeof bodyText === 'string' ? bodyText.slice(0, 400) : '';
  if (status === 401 || status === 403) {
    return new AuthError(`${provider.label} rejected the API key (HTTP ${status}).${detail ? ' ' + detail : ''}`, info);
  }
  if (status === 429) {
    return new RateLimitError(`${provider.label} rate limit hit (HTTP 429).`, info);
  }
  if (status >= 500) {
    return new ProviderError(`${provider.label} server error (HTTP ${status}).`, { ...info, retryable: true });
  }
  return new ProviderError(`${provider.label} request failed (HTTP ${status}).${detail ? ' ' + detail : ''}`, info);
}
