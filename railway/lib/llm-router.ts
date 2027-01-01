import { PROVIDERS } from './providers.js';
import { withRetry } from './retry.js';

type Input = { systemPrompt: string; userPrompt: string; model?: string; stage?: string }
const MAX_TOKENS = 4096;

// ── Ollama Cloud models (verified live against https://ollama.com/v1/models) ──
const OLLAMA_MODELS = [
  "deepseek-v4.1-flash",
  "kimi-k2.7-code",
  "kimi-k3.1-pro",
  "glm-5.3-flash",
  "gpt-oss:20b",
  "mistral-large-4",
];

const PLAN_MODEL = "deepseek-v4.1-flash";
const CODE_MODEL = "kimi-k2.7-code";
const REASONING_MODEL = "kimi-k3.1-pro";

// Stage → preferred model mapping for quality routing
const STAGE_MODEL_MAP: Record<string, string> = {
  "spec-analysis":                  REASONING_MODEL,
  "market-research":                REASONING_MODEL,
  "user-persona-definition":        PLAN_MODEL,
  "tech-stack-selection":           PLAN_MODEL,
  "database-schema-design":         CODE_MODEL,
  "api-architecture":               CODE_MODEL,
  "auth-flow-design":               CODE_MODEL,
  "pricing-strategy":               PLAN_MODEL,
  "stripe-integration-plan":        CODE_MODEL,
  "ui-component-plan":              CODE_MODEL,
  "landing-page-copy":              PLAN_MODEL,
  "dashboard-layout-design":        CODE_MODEL,
  "core-api-implementation":        CODE_MODEL,
  "supabase-rls-policies":          CODE_MODEL,
  "webhook-handler-implementation": CODE_MODEL,
  "ai-feature-design":              PLAN_MODEL,
  "prompt-engineering":             PLAN_MODEL,
  "test-plan":                      PLAN_MODEL,
  "error-handling-strategy":        REASONING_MODEL,
  "environment-config":             CODE_MODEL,
  "deployment-pipeline":            CODE_MODEL,
  "readme-generation":              PLAN_MODEL,
  "codebase-map":                   PLAN_MODEL,
  "launch-checklist":               PLAN_MODEL,
  "deliverable-compilation":        REASONING_MODEL,
};

type Provider = 'ollama';
const CHAIN: Provider[] = ['ollama'];

function getKeyEnv(provider: Provider): string {
  switch (provider) {
    case 'ollama': return 'OLLAMA_API_KEY';
  }
}

function getDefaultModel(input: Input): string {
  if (input.stage && STAGE_MODEL_MAP[input.stage]) {
    return process.env.OLLAMA_MODEL ?? STAGE_MODEL_MAP[input.stage];
  }
  return process.env.OLLAMA_MODEL ?? PLAN_MODEL;
}

async function callProvider(provider: Provider, input: Input, modelOverride?: string): Promise<string> {
  const keyEnv = getKeyEnv(provider);
  const key = process.env[keyEnv] || process.env.OLLAMA_CLOUD_API_KEY;
  if (!key) throw new Error(keyEnv + ' not configured');

  const model = modelOverride ?? input.model ?? getDefaultModel(input);
  const baseUrl = (process.env.OLLAMA_BASE_URL ?? PROVIDERS[provider].baseUrl).replace(/\/+$/, '');
  const url = baseUrl + '/chat/completions';

  const body = {
    model,
    messages: [
      { role: 'system', content: input.systemPrompt },
      { role: 'user', content: input.userPrompt },
    ],
    max_tokens: MAX_TOKENS,
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(provider + '/' + model + ' HTTP ' + res.status + ': ' + errText.slice(0, 300));
  }

  const data = await res.json() as Record<string, unknown>;
  const text = ((data.choices as Array<{ message?: { content?: string } }>)?.[0]?.message?.content ?? '');

  if (!text || text.trim().length === 0) {
    throw new Error(provider + '/' + model + ' returned empty response');
  }
  return text;
}

async function tryProviderWithFallbacks(provider: Provider, input: Input): Promise<string> {
  const key = process.env[getKeyEnv(provider)] || process.env.OLLAMA_CLOUD_API_KEY;
  if (!key) throw new Error(getKeyEnv(provider) + ' not configured');

  const preferred = input.model ?? getDefaultModel(input);
  const models = [preferred, ...OLLAMA_MODELS.filter(m => m && m !== preferred)];

  let lastErr: unknown;
  for (const model of models.slice(0, 3)) { // Try up to 3 models per provider
    try {
      return await withRetry(() => callProvider(provider, input, model), 2, 500);
    } catch (e) {
      console.warn('[llm-router] ' + provider + '/' + model + ' failed:', e instanceof Error ? e.message : e);
      lastErr = e;
    }
  }
  throw lastErr ?? new Error(provider + ' all models failed');
}

export async function callLLM(input: Input): Promise<string> {
  let last: unknown;
  for (const p of CHAIN) {
    try {
      return await tryProviderWithFallbacks(p, input);
    } catch (e) {
      console.warn('[llm-router] provider ' + p + ' exhausted:', e instanceof Error ? e.message : e);
      last = e;
    }
  }
  throw new Error('All LLM providers exhausted. Last: ' + String(last));
}

// Export model lists for diagnostics
export { OLLAMA_MODELS, STAGE_MODEL_MAP };
