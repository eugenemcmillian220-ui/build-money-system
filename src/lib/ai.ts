import { ChatMessage } from "./types";
import { logger } from "./logger";
import { keyManager, ProviderName } from "./key-manager";
import { STAGE_MODEL_MAP, FALLBACK_MODELS, extractResponseContent, getOllamaBaseUrl, getAllowedModels, resolveAllowedModel } from "./providers";

// ---------------------------------------------------------------------------
// Ollama Cloud — single AI provider (OpenAI-compatible API)
// ---------------------------------------------------------------------------

export { STAGE_MODEL_MAP };
export { FALLBACK_MODELS as OLLAMA_MODELS };

const PLANNING_MODEL = "deepseek-v4.1-flash";
const CODE_MODEL = "gpt-oss:20b";
const REASONING_MODEL = "kimi-k3.1-pro";

function planningModel(): string {
  return resolveAllowedModel(process.env.OLLAMA_MODEL || process.env.OLLAMA_PLAN_MODEL || PLANNING_MODEL);
}

function codeModel(): string {
  return resolveAllowedModel(process.env.OLLAMA_CODE_MODEL || CODE_MODEL);
}

function reasoningModel(): string {
  return resolveAllowedModel(process.env.OLLAMA_REASONING_MODEL || process.env.OLLAMA_ANALYZE_MODEL || REASONING_MODEL);
}

export function getStagePreferredModels(): Record<string, string> {
  const plan = planningModel();
  return {
    // Planning — fast models
    "plan-outline": plan,
    "plan-details": codeModel(),
    "detailing-components": plan,
    "planSpecDetails": plan,
    outline: plan,
    quick: plan,
    // Codegen — best code model
    codegen: codeModel(),
    // Analysis / polish agents — long context reasoning model
    polish: reasoningModel(),
    analyze: reasoningModel(),
    // Default
    default: plan,
  };
}

export const STAGE_PREFERRED_MODELS: Record<string, string> = getStagePreferredModels();

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AIOptions {
  messages: ChatMessage[];
  model?: string;
  temperature?: number;
  maxTokens?: number;
  timeout?: number;
  provider?: ProviderName;
}

export interface AIResult {
  content: string;
  model: string;
  provider: ProviderName;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  cost: number;
  timedOut?: boolean;
}

// Ollama Cloud usage is billed by the provider subscription; per-token cost is 0 here.
const MODEL_COSTS: Record<string, number> = {};

function getChatUrl(): string {
  return `${getOllamaBaseUrl()}/chat/completions`;
}

function getEmbedUrl(): string {
  return `${getOllamaBaseUrl()}/embeddings`;
}

function getEmbedModel(): string | null {
  return process.env.OLLAMA_EMBED_MODEL?.trim() || null;
}

// ---------------------------------------------------------------------------
// Provider stats
// ---------------------------------------------------------------------------

interface ProviderPerf {
  successCount: number;
  failCount: number;
  totalLatencyMs: number;
  lastFailAt: number;
}

const providerStats = new Map<ProviderName, ProviderPerf>();

function getStats(provider: ProviderName): ProviderPerf {
  let s = providerStats.get(provider);
  if (!s) {
    s = { successCount: 0, failCount: 0, totalLatencyMs: 0, lastFailAt: 0 };
    providerStats.set(provider, s);
  }
  return s;
}

function recordSuccess(provider: ProviderName, latencyMs: number): void {
  const s = getStats(provider);
  s.successCount++;
  s.totalLatencyMs += latencyMs;
}

function recordFailure(provider: ProviderName): void {
  const s = getStats(provider);
  s.failCount++;
  s.lastFailAt = Date.now();
}

/**
 * Build the model attempt list. The requested model comes first, then the
 * remaining Ollama Cloud fallbacks (deduplicated).
 */
function buildModelsToTry(requested?: string): string[] {
  // Always draw from the allowed list. The requested model is resolved onto
  // the allowed list so no call can leave it.
  const allowed = getAllowedModels();
  const envModel = process.env.OLLAMA_MODEL ? resolveAllowedModel(process.env.OLLAMA_MODEL) : undefined;
  const fallback = envModel ? [envModel, ...allowed] : [...allowed];
  const resolved = requested && requested !== "default" ? resolveAllowedModel(requested) : undefined;
  const models = resolved ? [resolved, ...fallback] : fallback;
  return models.filter((m, i, a) => m && a.indexOf(m) === i);
}

function normalizeMessages(messages: ChatMessage[]): Array<{ role: string; content: string }> {
  return messages.map((m) => ({
    role: m.role,
    content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
  }));
}

// ---------------------------------------------------------------------------
// Core AI call
// ---------------------------------------------------------------------------

async function callOllama(
  model: string,
  messages: ChatMessage[],
  temperature: number,
  maxTokens: number,
  timeoutMs: number,
): Promise<AIResult> {
  const provider: ProviderName = "ollama";
  const apiKey = keyManager.getKey(provider);
  if (!apiKey) {
    throw new Error("No AI provider configured. Set OLLAMA_API_KEY (Ollama Cloud).");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = Date.now();

  try {
    const response = await fetch(getChatUrl(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: normalizeMessages(messages),
        temperature,
        max_tokens: maxTokens,
      }),
      signal: controller.signal,
    });

    clearTimeout(timer);

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      if (response.status === 429) {
        keyManager.reportError(provider, apiKey);
      }
      throw new Error(`ollama API error (${response.status}): ${errorText.slice(0, 500)}`);
    }

    keyManager.reportSuccess(provider, apiKey);
    const data = (await response.json()) as Record<string, unknown>;
    const content = extractResponseContent(data, "openai");

    if (!content) throw new Error(`Empty response from ollama model ${model}`);

    const latency = Date.now() - start;
    recordSuccess(provider, latency);

    const usage = (data.usage as Record<string, number> | undefined) || {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    };
    const promptTokens = usage.prompt_tokens || 0;
    const completionTokens = usage.completion_tokens || 0;
    const totalTokens = usage.total_tokens || promptTokens + completionTokens;
    const costRate = MODEL_COSTS[model] || 0;

    return {
      content,
      model,
      provider,
      usage: { promptTokens, completionTokens, totalTokens },
      cost: totalTokens * costRate,
    };
  } catch (error: unknown) {
    clearTimeout(timer);
    recordFailure(provider);
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error(`ollama model ${model} timed out after ${timeoutMs}ms`);
    }
    throw error;
  }
}

export async function aiComplete(options: AIOptions): Promise<AIResult> {
  const temperature = options.temperature ?? 0.7;
  const maxTokens = options.maxTokens ?? 4096;
  const timeoutMs = options.timeout ?? 25_000;

  if (!keyManager.isConfigured("ollama")) {
    throw new Error(
      "No AI providers configured. Set OLLAMA_API_KEY (Ollama Cloud) in your environment."
    );
  }

  const modelsToTry = buildModelsToTry(options.model);

  let lastError: Error | null = null;
  let totalAttempts = 0;
  const MAX_TOTAL_ATTEMPTS = 5;
  // Hard budget so retries stay inside the stage time budget.
  const TOTAL_BUDGET_MS = Number(process.env.OLLAMA_TOTAL_BUDGET_MS ?? 110_000);
  const budgetStart = Date.now();

  for (const model of modelsToTry) {
    if (totalAttempts >= MAX_TOTAL_ATTEMPTS || totalAttempts >= modelsToTry.length) break;

    const elapsed = Date.now() - budgetStart;
    if (elapsed >= TOTAL_BUDGET_MS) {
      logger.warn(`AI total budget exhausted after ${elapsed}ms and ${totalAttempts} attempts`);
      break;
    }
    totalAttempts++;

    const remaining = TOTAL_BUDGET_MS - elapsed;
    const effectiveTimeout = Math.min(timeoutMs, remaining);

    try {
      return await callOllama(model, options.messages, temperature, maxTokens, effectiveTimeout);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      logger.warn(`AI call failed [ollama/${model}]: ${msg}`);
      lastError = error instanceof Error ? error : new Error(msg);
    }
  }

  throw lastError || new Error("All Ollama Cloud models failed");
}

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

export async function* aiStream(options: AIOptions): AsyncIterable<string> {
  if (!keyManager.isConfigured("ollama")) {
    throw new Error(
      "No AI providers configured. Set OLLAMA_API_KEY (Ollama Cloud) in your environment."
    );
  }

  const timeoutMs = options.timeout ?? Number(process.env.OLLAMA_TIMEOUT_MS ?? 120_000);
  const totalBudgetMs = Number(process.env.OLLAMA_STREAM_TOTAL_BUDGET_MS ?? 240_000);
  const streamStart = Date.now();
  const modelsToTry = buildModelsToTry(options.model);
  let lastError: Error | null = null;

  for (const model of modelsToTry.slice(0, 3)) {
    const apiKey = keyManager.getKey("ollama");
    if (!apiKey) continue;

    const remaining = totalBudgetMs - (Date.now() - streamStart);
    if (remaining <= 1_000) {
      lastError = new Error(`ollama stream total budget (${totalBudgetMs}ms) exhausted`);
      break;
    }
    const effectiveTimeout = Math.min(timeoutMs, remaining);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeout);

    try {
      const response = await fetch(getChatUrl(), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: normalizeMessages(options.messages),
          temperature: options.temperature ?? 0.7,
          max_tokens: options.maxTokens ?? 4096,
          stream: true,
        }),
        signal: controller.signal,
      });

      // Keep the timer active while the stream is read so a stalled stream aborts.

      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        keyManager.reportError("ollama", apiKey);
        throw new Error(`ollama stream error (${response.status}): ${errorText.slice(0, 500)}`);
      }

      keyManager.reportSuccess("ollama", apiKey);
      const reader = response.body?.getReader();
      if (!reader) throw new Error("No response body");

      const decoder = new TextDecoder();
      let buffer = "";
      let yielded = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (line.startsWith("data: ")) {
            const data = line.slice(6).trim();
            if (data === "[DONE]") {
              clearTimeout(timer);
              recordSuccess("ollama", Date.now());
              return;
            }
            try {
              const json = JSON.parse(data);
              const content = json.choices?.[0]?.delta?.content;
              if (content) {
                yielded = true;
                yield content;
              }
            } catch {
              // Ignore parse errors for incomplete chunks
            }
          }
        }
      }

      clearTimeout(timer);
      if (yielded) {
        recordSuccess("ollama", Date.now());
        return;
      }
      throw new Error(`Empty stream from ollama model ${model}`);
    } catch (error) {
      clearTimeout(timer);
      recordFailure("ollama");
      if (error instanceof Error && error.name === "AbortError") {
        lastError = new Error(`ollama/${model} stream timed out after ${effectiveTimeout}ms`);
      } else {
        const msg = error instanceof Error ? error.message : String(error);
        logger.warn(`AI stream failed [ollama/${model}]: ${msg}`);
        lastError = error instanceof Error ? error : new Error(msg);
      }
    }
  }

  throw lastError || new Error("All Ollama Cloud models failed for streaming");
}

// ---------------------------------------------------------------------------
// Embeddings
// ---------------------------------------------------------------------------

export async function aiEmbed(text: string): Promise<number[]> {
  const apiKey = keyManager.getKey("ollama");
  const embedModel = getEmbedModel();

  if (!apiKey || !embedModel) {
    logger.warn("Ollama embeddings not configured (set OLLAMA_EMBED_MODEL), returning zero vector");
    return new Array(1536).fill(0);
  }

  try {
    const response = await fetch(getEmbedUrl(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        input: text,
        model: embedModel,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new Error(`Ollama embedding error (${response.status}): ${errorText.slice(0, 300)}`);
    }

    const data = await response.json();
    return data.data[0].embedding;
  } catch (error) {
    logger.error("Embedding generation failed", { error });
    return new Array(1536).fill(0);
  }
}

// ---------------------------------------------------------------------------
// Provider health info (for diagnostics endpoints)
// ---------------------------------------------------------------------------

export function getProviderHealth(): Record<string, unknown> {
  const configured = keyManager.isConfigured("ollama");
  const health: Record<string, unknown> = {};

  if (configured) {
    const s = getStats("ollama");
    health.ollama = {
      configured: true,
      models: getAllowedModels().length,
      successCount: s.successCount,
      failCount: s.failCount,
      avgLatencyMs: s.successCount > 0 ? Math.round(s.totalLatencyMs / s.successCount) : null,
    };
  }

  return { providers: health, activeProviders: configured ? 1 : 0 };
}
