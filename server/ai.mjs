/** Bridges the app to the ai/ agent core: facts in, a staged suggestion out. */

import { VHAgent, KeyVault, defaultVaultPath, ProviderError } from '../ai/src/index.mjs';
import { encounterFacts, getPrompt, createAiSession, saveAiMessage, createSuggestion } from './repo.mjs';
import { audit } from '../db/lib.mjs';

export const DEFAULT_PROMPT = 'encounter.summary';

export function aiConfig() {
  const baseUrls = process.env.VH_BASE_URLS ? JSON.parse(process.env.VH_BASE_URLS) : {};
  return {
    provider: process.env.VH_PROVIDER || 'deepseek',
    model: process.env.VH_MODEL || null,
    baseUrls,
    vaultPath: process.env.VH_VAULT || defaultVaultPath(),
  };
}

let cached = null;
export async function createAi(config = aiConfig()) {
  if (cached && cached.key === JSON.stringify(config)) return cached.ai;
  const vault = new KeyVault({ path: config.vaultPath });
  await vault.init();
  const agent = new VHAgent({ vault, defaultProvider: config.provider, baseUrls: config.baseUrls });
  const ai = { agent, vault, config, model: config.model };
  cached = { key: JSON.stringify(config), ai };
  return ai;
}

function factsToPrompt(facts) {
  return [
    'Encounter facts (structured, authoritative — do not add anything not present):',
    '```json',
    JSON.stringify(facts, null, 2),
    '```',
    '',
    'Draft the summary now.',
  ].join('\n');
}

/**
 * Ask the model for an encounter summary and stage it. Never writes to the chart:
 * the returned suggestion has status 'proposed' until decideSuggestion() runs.
 */
export async function summarizeEncounter(db, { encounterId, actorId, promptName = DEFAULT_PROMPT, provider, model, ai = null }) {
  const client = ai ?? (await createAi());
  const facts = encounterFacts(db, encounterId);
  if (!facts) return { error: 'encounter_not_found' };

  const prompt = getPrompt(db, promptName);
  if (!prompt) return { error: 'prompt_not_found', promptName };

  const usedProvider = provider || client.config.provider;
  const usedModel = model || client.config.model || null;

  const t0 = Date.now();
  let result;
  try {
    result = await client.agent.run({
      provider: usedProvider,
      model: usedModel ?? undefined,
      system: prompt.body,
      messages: [{ role: 'user', content: factsToPrompt(facts) }],
      tools: [],
      maxSteps: 1,
      temperature: 0.1,
      maxTokens: 900,
    });
  } catch (err) {
    const code = err instanceof ProviderError ? (err.code ?? 'provider_error') : 'provider_error';
    audit(db, { actorId, action: 'ai.error', entity: 'encounter', entityId: encounterId, detail: { code, message: err.message } });
    return { error: code, message: err.message, status: err.status ?? null };
  }

  const latencyMs = Date.now() - t0;
  const patientRow = db.prepare('select patient_id from encounter where id = ?').get(encounterId);
  const sessionId = createAiSession(db, {
    patientId: patientRow?.patient_id ?? null,
    encounterId,
    provider: result.provider,
    model: result.model,
    contextName: prompt.context_name,
    createdBy: actorId,
  });

  saveAiMessage(db, { sessionId, role: 'system', content: prompt.body });
  saveAiMessage(db, { sessionId, role: 'user', content: factsToPrompt(facts) });
  saveAiMessage(db, {
    sessionId, role: 'assistant', content: result.text,
    tokensIn: result.usage?.input ?? null, tokensOut: result.usage?.output ?? null, latencyMs,
  });

  const suggestion = createSuggestion(db, {
    sessionId,
    encounterId,
    patientId: patientRow?.patient_id ?? null,
    kind: 'summary',
    promptId: prompt.id,
    provider: result.provider,
    model: result.model,
    content: result.text,
  });

  return {
    suggestion,
    sessionId,
    usage: result.usage,
    latencyMs,
    provider: result.provider,
    model: result.model,
    prompt: { name: prompt.name, version: prompt.version },
  };
}
