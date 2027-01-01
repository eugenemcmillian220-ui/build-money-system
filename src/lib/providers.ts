// src/lib/providers.ts
// AI provider registry: Ollama Cloud (OpenAI-compatible API).

export type ProviderID = "ollama";

export type FormatType = "openai" | "anthropic";

export interface ProviderConfig {
  id: ProviderID;
  baseURL: string;
  apiKeyEnvVar: string;
  format: FormatType;
  defaultHeaders?: Record<string, string>;
}

export function getOllamaBaseUrl(): string {
  return (process.env.OLLAMA_BASE_URL || "https://ollama.com/v1").trim().replace(/\/+$/, "");
}

// ── Provider registry ─────────────────────────────────────────
export const PROVIDERS: Record<ProviderID, ProviderConfig> = {
  ollama: {
    id: "ollama",
    baseURL: "https://ollama.com/v1",
    apiKeyEnvVar: "OLLAMA_API_KEY",
    format: "openai",
  },
};

// ── Ollama Cloud model catalogue ───────────────────────────────
// Verified live against https://ollama.com/v1/models
export const OLLAMA_MODELS = [
  "deepseek-v4.1-flash",
  "kimi-k2.7-code",
  "kimi-k3.1-pro",
  "glm-5.3-flash",
  "gpt-oss:20b",
  "mistral-large-4",
  "gemma4:31b",
] as const;

export const FALLBACK_MODELS: string[] = [...OLLAMA_MODELS];

// ── Allowed model list ─────────────────────────────────────────
// When ALLOWED_MODELS is set (comma-separated), the swarm and the model
// router use ONLY those models. Without it, the full Ollama catalogue above
// is the allowed list.
export function hasAllowedModelsEnv(): boolean {
  return Boolean(process.env.ALLOWED_MODELS?.trim());
}

export function getAllowedModels(): string[] {
  const raw = process.env.ALLOWED_MODELS?.trim();
  if (raw) {
    const list = raw.split(",").map((m) => m.trim()).filter(Boolean);
    if (list.length > 0) return Array.from(new Set(list));
  }
  return [...OLLAMA_MODELS];
}

function modelBase(model: string): string {
  return model.replace(/:cloud$/i, "").replace(/-cloud$/i, "").replace(/:latest$/i, "");
}

/**
 * Map a preferred model onto the allowed list. Models that are already allowed
 * stay unchanged. A model outside the list is replaced by an allowed model
 * with the same base name, then the same family, then the first allowed model.
 */
export function resolveAllowedModel(preferred: string): string {
  if (!hasAllowedModelsEnv()) return preferred;
  const allowed = getAllowedModels();
  if (allowed.includes(preferred)) return preferred;
  const base = modelBase(preferred);
  const exact = allowed.find((m) => modelBase(m) === base);
  if (exact) return exact;
  const family = base.split(/[-:]/)[0];
  const sameFamily = allowed.find((m) => modelBase(m).split(/[-:]/)[0] === family);
  if (sameFamily) return sameFamily;
  return allowed[0];
}

// ── Stage → model assignments ──────────────────────────────────
// Planning uses the fast model, codegen uses the code model,
// polish and analysis use the long-context reasoning model.
export const STAGE_MODEL_MAP: Record<string, { provider: ProviderID; model: string }> = {
  "plan-outline":         { provider: "ollama", model: "deepseek-v4.1-flash" },
  "plan-details":         { provider: "ollama", model: "gpt-oss:20b" },
  "detailing-components": { provider: "ollama", model: "deepseek-v4.1-flash" },
  "planSpecDetails":      { provider: "ollama", model: "deepseek-v4.1-flash" },
  "outline":              { provider: "ollama", model: "deepseek-v4.1-flash" },
  "quick":                { provider: "ollama", model: "deepseek-v4.1-flash" },
  "codegen":              { provider: "ollama", model: "gpt-oss:20b" },
  "polish":               { provider: "ollama", model: "kimi-k3.1-pro" },
  "analyze":              { provider: "ollama", model: "kimi-k3.1-pro" },
  "default":              { provider: "ollama", model: "deepseek-v4.1-flash" },
};

// ── Helpers ────────────────────────────────────────────────────

export function getEndpointPath(format: FormatType): string {
  return format === "openai" ? "/chat/completions" : "/messages";
}

export function extractResponseContent(
  data: Record<string, unknown>,
  format: FormatType,
): string {
  if (format === "openai") {
    const choices = data?.choices as Array<{ message?: { content?: string } }> | undefined;
    return choices?.[0]?.message?.content ?? "";
  }
  const content = data?.content as Array<{ text?: string }> | undefined;
  return content?.[0]?.text ?? "";
}
