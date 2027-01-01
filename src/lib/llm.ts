// Legacy providers (Groq/Gemini/OpenAI/OpenRouter) have been fully removed.
import { FileMap, AppSpec, AgentConfig, defaultAgentConfig, ChatMessage } from "./types";
import { MemoryContext } from "./memory-store";
import { aiComplete, aiEmbed, aiStream, STAGE_PREFERRED_MODELS } from "./ai";
import { llmCache } from "./llm-cache";
import { logger } from "./logger";

export class LLMError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = "LLMError";
  }
}

export function cleanJson(text: string): string {
  let s = text;
  // Strip markdown code fences
  s = s.replace(/^```[a-zA-Z]*\s*/g, "").replace(/```$/g, "");
  // Strip JS-style block and line comments (LLMs sometimes emit these)
  s = s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  // Strip trailing commas before ] or } — repeat for nested structures
  for (let i = 0; i < 5; i++) {
    const before = s;
    s = s.replace(/,([\s\n\r]*[}\]])/g, "$1");
    if (s === before) break;
  }
  // Normalize outer braces
  s = s.replace(/^\s*{\s*/, "{").replace(/\s*}\s*$/, "}");
  return s.trim();
}

/**
 * Attempts to parse JSON from a string, even if it's surrounded by noise or markdown.
 */
export function robustParseJson<T>(text: string): T {
  const cleaned = cleanJson(text);
  try {
    return JSON.parse(cleaned) as T;
  } catch (e) {
    // If standard parse fails, try to find the JSON object boundaries
    const firstOpen = text.indexOf("{");
    const lastClose = text.lastIndexOf("}");

    if (firstOpen !== -1 && lastClose !== -1 && lastClose > firstOpen) {
      const candidate = text.slice(firstOpen, lastClose + 1);
      try {
        const parsed = JSON.parse(candidate) as T;
        logger.warn("Robust JSON parser recovered data from noisy response", {
          originalLength: text.length,
          recoveredLength: candidate.length,
        });
        return parsed;
      } catch (innerError) {
        throw new LLMError(
          `Failed to parse JSON even with robust extraction: ${innerError instanceof Error ? innerError.message : String(innerError)}`,
          undefined,
          e
        );
      }
    }
    throw new LLMError(`Failed to parse JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export function parseMultiFileJson(content: string): { files: FileMap } {
  // Do NOT use cleanJson here: it strips `//` comments, which corrupts URLs
  // and comments inside generated source code strings.
  const raw = content.trim();
  const candidates: string[] = [];
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1].trim());
  candidates.push(raw);
  const first = raw.indexOf("{");
  const last = raw.lastIndexOf("}");
  if (first !== -1 && last > first) candidates.push(raw.slice(first, last + 1));

  for (const candidate of candidates) {
    // The code model sometimes stops after closing the files object but omits
    // the final closing brace of the outer object. Try up to three closers.
    for (const suffix of ["", "}", "}}", "}}}"]) {
      try {
        const parsed = JSON.parse(candidate + suffix) as { files?: FileMap };
        if (parsed && parsed.files && typeof parsed.files === "object") {
          return { files: parsed.files };
        }
      } catch {
        // Try the next repair or candidate.
      }
    }
  }
  throw new LLMError("Failed to parse multi-file JSON: no valid files object found");
}

export async function callLLMJson<T>(
  messages: ChatMessage[],
  schema: { parse: (data: unknown) => T },
  config: Partial<AgentConfig> = {}
): Promise<T> {
  const content = await callLLM(messages, config);
  try {
    const parsed = robustParseJson<unknown>(content);
    return schema.parse(parsed);
  } catch (e) {
    logger.error("LLM JSON parse error", { error: e, rawContentPreview: content.slice(0, 200) });
    throw new LLMError(`Failed to parse LLM response as JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export async function callLLM(
  messages: ChatMessage[],
  config: Partial<AgentConfig> = {},
  options: { cache?: boolean; cacheTTL?: number } = {}
): Promise<string> {
  const fullConfig = { ...defaultAgentConfig, ...config };
  const useCache = options.cache !== false;

  if (useCache) {
    const cachedModel = fullConfig.model || "default";
    const simpleMessages = messages.map(m => ({
      role: m.role,
      content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
    }));
    const cached = llmCache.get(cachedModel, simpleMessages);
    if (cached) {
      logger.debug("LLM cache hit", { model: cachedModel });
      return cached;
    }
  }

  try {
    const result = await aiComplete({
      messages,
      model: fullConfig.model,
      temperature: fullConfig.temperature,
      maxTokens: fullConfig.maxTokens,
      timeout: fullConfig.timeout,
    });

    if (useCache) {
      const cacheKey = fullConfig.model || "default";
      const simpleMessages = messages.map(m => ({
        role: m.role,
        content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
      }));
      llmCache.set(cacheKey, simpleMessages, result.content);
    }

    return result.content;
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    logger.error("AI call failed", { error: detail });
    throw new LLMError(
      `AI is currently unavailable. Error: ${detail}`,
      503
    );
  }
}

export async function* streamLLM(
  messages: ChatMessage[],
  config: Partial<AgentConfig> = {}
): AsyncIterable<string> {
  const fullConfig = { ...defaultAgentConfig, ...config };
  yield* aiStream({
    messages,
    model: fullConfig.model,
    temperature: fullConfig.temperature,
    maxTokens: fullConfig.maxTokens,
    timeout: fullConfig.timeout,
  });
}

/**
 * Generates embeddings using Ollama Cloud
 */
export async function generateEmbedding(text: string): Promise<number[]> {
  return aiEmbed(text);
}

/**
 * Outline half of planSpec: produces the high-level app structure
 * (name, description, features, pages, integrations, visuals).
 * Smaller JSON = faster, less truncation risk.
 */
export type AppSpecOutline = Pick<AppSpec, "name" | "description" | "features" | "pages" | "integrations" | "visuals">;

// No outer retries — aiComplete already retries across providers/models.
// Retrying here doubled the wall-clock time (2 × 50s budget = 100s)
// which exceeded the Vercel Hobby 60s function limit.
const MAX_PLAN_RETRIES = 1;

export async function planSpecOutline(prompt: string, context: MemoryContext[] = []): Promise<AppSpecOutline> {
  const contextText =
    context.length > 0
      ? `\n\nRelevant context from previous projects:\n${JSON.stringify(context, null, 2)}`
      : "";

  const systemPrompt = `You are "The Architect", the Structural Planning Lead for Sovereign Forge OS v3.0 (2026). Given a user request, create a detailed specification for a high-performance Next.js 15 (App Router) application with React 19.${contextText}

Rules:
- Include Supabase Auth by default (login/signup pages with email-OTP) unless explicitly told not to.
- shadcn/ui + Tailwind CSS v4. Keep app focused: 5-12 files max.
- Include data-testid attributes on interactive elements for QA.
- Server Components by default, 'use client' only for interactive components.
- Server Actions for mutations, Zod for input validation.
- AI Provider: Ollama Cloud API (OpenAI-compatible) for any LLM features.
- Include error.tsx and loading.tsx for each route segment.
- Keep ALL descriptions under 15 words. No component details, schema, or file paths.
- Return ONLY valid JSON — no markdown fences, no extra fields:
{"name":"App Name","description":"Brief desc","features":["auth","dashboard"],"pages":[{"route":"/login","description":"Login","components":["LoginForm"]}],"integrations":["supabase"],"visuals":{"theme":"dark","primaryColor":"#f59e0b"}}`;

  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: `User request: ${prompt}\n\nGenerate the architecture outline:` },
  ];

  let lastError: Error | null = null;
  const planStart = Date.now();

  for (let attempt = 1; attempt <= MAX_PLAN_RETRIES + 1; attempt++) {
    try {
      logger.debug("planSpecOutline attempt starting", {
        attempt,
        promptLength: prompt.length,
      });
      const content = await callLLM(messages, {
        model: STAGE_PREFERRED_MODELS["plan-outline"] || process.env.OLLAMA_MODEL || "deepseek-v4.1-flash",
        temperature: 0.3,
        maxTokens: 2048,
        timeout: 55_000,
      }, { cache: false });

      const parsed = robustParseJson<AppSpecOutline>(content);

      if (!parsed.name || !parsed.description || !Array.isArray(parsed.features)) {
        throw new LLMError("Invalid outline: missing required fields (name, description, features)");
      }
      if (!Array.isArray(parsed.pages) || parsed.pages.length === 0) {
        throw new LLMError("Invalid outline: pages array is missing or empty");
      }

      logger.info("planSpecOutline succeeded", {
        attempt,
        features: parsed.features.length,
        pages: parsed.pages.length,
        durationMs: Date.now() - planStart,
      });
      return parsed;
    } catch (e) {
      lastError = e instanceof Error ? e : new Error(String(e));
      logger.warn("planSpecOutline attempt failed", {
        attempt,
        error: lastError.message,
        durationMs: Date.now() - planStart,
      });
    }
  }

  throw new LLMError(`planSpecOutline failed after ${MAX_PLAN_RETRIES + 1} attempts: ${lastError?.message}`);
}

/**
 * Details half of planSpec: given the outline, produces the detailed
 * components, schema, and fileStructure. Smaller, focused JSON.
 */
export type AppSpecDetails = Pick<AppSpec, "components" | "schema" | "fileStructure">;

export async function planSpecDetails(prompt: string, outline: AppSpecOutline): Promise<AppSpecDetails> {
  const outlineSummary = `${outline.name}: ${outline.features.join(", ")}. Pages: ${outline.pages.map(p => p.route).join(", ")}`;
  const systemPrompt = `Architect for Sovereign Forge. Given outline, produce implementation details.
OUTLINE: ${outlineSummary}
Rules: shadcn/ui, Tailwind v4, RLS, 5-12 files. Return ONLY JSON:
{"components":[{"name":"Comp","description":"desc","props":{}}],"schema":"table(cols)","fileStructure":["path"]}`;

  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: `Prompt: ${prompt}\nDetails:` },
  ];

  const preferredModel = STAGE_PREFERRED_MODELS["plan-details"] || process.env.OLLAMA_CODE_MODEL || "gpt-oss:20b";

  let lastError: Error | null = null;
  const detailStart = Date.now();

  for (let attempt = 1; attempt <= MAX_PLAN_RETRIES + 1; attempt++) {
    try {
      logger.debug("planSpecDetails attempt starting", {
        attempt,
        outlineName: outline.name,
        preferredModel,
      });
      // Details JSON is large. Stream with the reliable code model so the
      // output does not cut off or time out like the reasoning models do.
      const parts: string[] = [];
      for await (const chunk of streamLLM(messages, {
        model: preferredModel,
        temperature: 0.2,
        maxTokens: Number(process.env.OLLAMA_PLAN_DETAILS_MAX_TOKENS ?? 8192),
        timeout: 90_000,
      })) {
        parts.push(chunk);
      }
      const content = parts.join("");

      const parsed = robustParseJson<AppSpecDetails>(content);

      if (!Array.isArray(parsed.components) || parsed.components.length === 0) {
        throw new LLMError("Invalid details: components array is missing or empty");
      }
      if (!Array.isArray(parsed.fileStructure) || parsed.fileStructure.length === 0) {
        throw new LLMError("Invalid details: fileStructure array is missing or empty");
      }

      logger.info("planSpecDetails succeeded", {
        attempt,
        components: parsed.components.length,
        files: parsed.fileStructure.length,
        durationMs: Date.now() - detailStart,
      });
      return parsed;
    } catch (e) {
      lastError = e instanceof Error ? e : new Error(String(e));
      logger.warn("planSpecDetails attempt failed", {
        attempt,
        error: lastError.message,
        durationMs: Date.now() - detailStart,
      });
    }
  }

  throw new LLMError(`planSpecDetails failed after ${MAX_PLAN_RETRIES + 1} attempts: ${lastError?.message}`);
}

/**
 * Combined planSpec: runs outline + details and merges into a full AppSpec.
 * Kept for backward compatibility with callers that need the full spec in one call.
 */
export async function planSpec(prompt: string, context: MemoryContext[] = []): Promise<AppSpec> {
  const outline = await planSpecOutline(prompt, context);
  const details = await planSpecDetails(prompt, outline);

  return {
    ...outline,
    ...details,
  };
}

export async function buildFromSpec(spec: AppSpec, options: { timeout?: number; model?: string } = {}): Promise<FileMap> {
  const requiredPaths = (spec.fileStructure || []).join(", ");
  const systemPrompt = `You are "The Developer", the Engineering Lead for Sovereign Forge OS v3.0 (2026). Generate complete, production-ready code based on the app specification.

Rules:
- Next.js 15 App Router with React 19 — Server Components by default.
- 'use client' ONLY on components that use hooks, event handlers, or browser APIs.
- shadcn/ui aesthetic with Tailwind CSS v4.
- Apply the visual theme and primary color from the spec.
- Supabase Auth (email-OTP) with proper middleware guards.
- Server Actions for all mutations with revalidatePath/revalidateTag.
- Zod validation on all form inputs and API request bodies.
- TypeScript strict mode — no 'any', proper generic types.
- Keep every file focused and concise so the full JSON fits in one response.
- data-testid attributes on all interactive elements.
- Properly typed Supabase client with generated types pattern.
- Environment variables via process.env with runtime checks.

REQUIRED OUTPUT SHAPE:
- Return ONLY valid JSON: {"files": {"path": "content"}}. No markdown fences, no prose.
- Output at most 8 files total. Pick the most important paths from spec.fileStructure.
- Use "src/" prefixed paths (for example src/app/page.tsx).
- You MUST include src/app/layout.tsx and src/app/page.tsx with a visible landing page UI.
- You MUST include at least one React component under src/components/.
- Keep each file concise so the whole JSON fits in one response.
${requiredPaths ? `- Suggested paths: ${requiredPaths}` : ""}`;

  const specJson = JSON.stringify(spec, null, 2);
  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: `App Specification:\n${specJson}\n\nGenerate the complete file set now as JSON:` },
  ];

  const MAX_BUILD_RETRIES = 1;
  let lastError: Error | null = null;
  const buildStart = Date.now();

  for (let attempt = 1; attempt <= MAX_BUILD_RETRIES + 1; attempt++) {
    const contentParts: string[] = [];
    try {
      logger.debug("buildFromSpec attempt starting", {
        attempt,
        maxRetries: MAX_BUILD_RETRIES,
        specName: spec.name,
        featureCount: spec.features?.length ?? 0,
      });
      for await (const chunk of streamLLM(messages, {
        model: options.model || STAGE_PREFERRED_MODELS["codegen"] || process.env.OLLAMA_CODE_MODEL || "gpt-oss:20b",
        temperature: attempt === 1 ? 0.7 : 0.5,
        maxTokens: Number(process.env.OLLAMA_CODEGEN_MAX_TOKENS ?? 16384),
        timeout: options.timeout ?? Number(process.env.OLLAMA_TIMEOUT_MS ?? 120_000),
      })) {
        contentParts.push(chunk);
      }
      const content = contentParts.join("");
      const parsed = parseMultiFileJson(content);
      logger.info("buildFromSpec succeeded", {
        attempt,
        fileCount: Object.keys(parsed.files).length,
        durationMs: Date.now() - buildStart,
      });
      return parsed.files;
    } catch (e) {
      lastError = e instanceof Error ? e : new Error(String(e));
      const raw = contentParts.join("");
      logger.warn("buildFromSpec attempt failed", {
        attempt,
        error: lastError.message,
        durationMs: Date.now() - buildStart,
        contentLength: raw.length,
        contentHead: raw.slice(0, 200),
        contentTail: raw.slice(-200),
      });
    }
  }

  logger.error("buildFromSpec exhausted all retries, falling back to template", {
    attempts: MAX_BUILD_RETRIES + 1,
    totalMs: Date.now() - buildStart,
    lastError: lastError?.message,
  });

  const { fallbackFileMap } = await import("./template-fallback");
  return fallbackFileMap(spec);
}

export async function fixFiles(files: FileMap, error?: string, options: { model?: string } = {}): Promise<FileMap> {
  const systemPrompt = `You are an expert Next.js 15 / React 19 debugger for Sovereign Forge OS v3.0.

Return a JSON object: {"files": {"path": "fixed code"}}

Fix rules (priority order):
1. TypeScript strict errors — resolve type mismatches, add missing types, remove 'any'
2. 'use client' — add ONLY to files using hooks/event handlers/browser APIs
3. Server Component violations — no hooks in Server Components, no async Client Components
4. Server Actions — must be in separate files or inline with 'use server', proper revalidation
5. Import resolution — ensure all imports reference existing files in the project
6. React hooks rules — no conditional hooks, proper dependency arrays
7. Next.js App Router patterns — proper page/layout/error/loading exports
8. Supabase — use createServerClient in Server Components, createBrowserClient in Client
9. Tailwind v4 — valid utility classes only
10. Return ONLY valid JSON, no markdown fences. Preserve file structure.`;

  const filesList = Object.entries(files)
    .map(([path, content]) => `File: ${path}\n\`\`\`tsx\n${content}\n\`\`\``)
    .join("\n\n");

  const errorContext = error ? `\n\nReported Error:\n${error}` : "";

  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: `Current Files:\n${filesList}${errorContext}\n\nReturn fixed files:` },
  ];

  return fixWithStreamingCodeModel(messages, 0.2, options.model);
}

/**
 * Generate files from a chat prompt with a chosen model. Returns only the files
 * in acceptedPaths when that list is given, so a task can never write outside
 * the files it owns.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface SwarmRetryInfo {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  reason: string;
}

export async function generateFilesFromMessages(
  messages: ChatMessage[],
  options: {
    model: string;
    temperature?: number;
    maxTokens?: number;
    timeout?: number;
    acceptedPaths?: string[];
    maxAttempts?: number;
    retryBaseMs?: number;
    onRetry?: (info: SwarmRetryInfo) => void;
  }
): Promise<FileMap> {
  const maxTokens = options.maxTokens ?? Number(process.env.OLLAMA_SWARM_MAX_TOKENS ?? 12_000);
  const timeout = options.timeout ?? Number(process.env.OLLAMA_SWARM_TIMEOUT_MS ?? 90_000);
  const maxAttempts = Math.max(1, options.maxAttempts ?? Number(process.env.OLLAMA_SWARM_ATTEMPTS ?? 3));
  const retryBaseMs = Math.max(0, options.retryBaseMs ?? Number(process.env.OLLAMA_SWARM_RETRY_BASE_MS ?? 2_000));
  let lastError: Error = new Error("Swarm file generation failed");

  const filterToAccepted = (files: FileMap): FileMap => {
    if (!options.acceptedPaths) return files;
    const allowed = new Set(options.acceptedPaths);
    const filtered: FileMap = {};
    for (const [path, value] of Object.entries(files)) {
      if (allowed.has(path) && typeof value === "string" && value.trim().length > 0) {
        filtered[path] = value;
      }
    }
    return filtered;
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const parts: string[] = [];
    let streamError: Error | null = null;
    let failureReason = "";
    try {
      for await (const chunk of streamLLM(messages, {
        model: options.model,
        temperature: attempt === 1 ? options.temperature ?? 0.3 : 0.1,
        maxTokens,
        timeout,
      })) {
        parts.push(chunk);
      }
    } catch (e) {
      streamError = e instanceof Error ? e : new Error(String(e));
    }

    const content = parts.join("");

    if (streamError) {
      failureReason = `Stream failed: ${streamError.message}`;
      lastError = streamError;
    } else if (content.trim().length === 0) {
      failureReason = "Ollama returned an empty response";
      lastError = new Error(failureReason);
    } else {
      let files: FileMap | null = null;
      try {
        files = parseMultiFileJson(content).files;
      } catch (e) {
        const salvaged = salvageFilesJson(content);
        if (salvaged) {
          logger.warn("Recovered complete files from partial swarm output", {
            model: options.model,
            attempt,
            fileCount: Object.keys(salvaged).length,
          });
          files = salvaged;
        } else {
          lastError = e instanceof Error ? e : new Error(String(e));
          failureReason = lastError.message;
        }
      }

      if (files) {
        const filtered = filterToAccepted(files);
        const wanted = options.acceptedPaths?.length ?? 0;
        if (wanted === 0 || Object.keys(filtered).length > 0) {
          return filtered;
        }
        failureReason = "No assigned file paths in response";
        lastError = new Error(failureReason);
      }
    }

    logger.warn("Swarm file attempt failed", {
      model: options.model,
      attempt,
      maxAttempts,
      maxTokens,
      contentLength: content.length,
      contentHead: content.slice(0, 200),
      error: failureReason,
    });

    if (attempt < maxAttempts) {
      // Wait longer after each failure so a rate-limited or busy model can recover.
      const delayMs = retryBaseMs * Math.pow(2, attempt - 1);
      logger.info("Swarm file attempt retry scheduled", {
        model: options.model,
        attempt,
        nextAttempt: attempt + 1,
        maxAttempts,
        delayMs,
        reason: failureReason,
      });
      options.onRetry?.({ attempt, maxAttempts, delayMs, reason: failureReason });
      await sleep(delayMs);
    }
  }

  throw lastError;
}

/**
 * Code fixes use the streaming code model. Some models spend a long time on
 * hidden reasoning when called without streaming, then time out or return no
 * content. Streaming with the reliable code model avoids those failures.
 */
/**
 * Recover complete leading file entries when the model output is cut off
 * before the JSON closes. Returns null when no complete entry can be read.
 */
function salvageFilesJson(content: string): FileMap | null {
  const start = content.indexOf("{");
  if (start === -1) return null;
  const text = content.slice(start);
  const cuts: number[] = [];
  const re = /"\s*,\s*"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) cuts.push(m.index + 1);
  for (let i = cuts.length - 1; i >= 0; i--) {
    const candidate = text.slice(0, cuts[i]) + "}}";
    try {
      const parsed = JSON.parse(candidate) as { files?: FileMap };
      if (parsed.files && Object.keys(parsed.files).length > 0) return parsed.files;
    } catch {
      // Try the next cut point.
    }
  }
  return null;
}

async function fixWithStreamingCodeModel(messages: ChatMessage[], temperature: number, model?: string): Promise<FileMap> {
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const parts: string[] = [];
    for await (const chunk of streamLLM(messages, {
      model: model || STAGE_PREFERRED_MODELS["codegen"] || process.env.OLLAMA_CODE_MODEL || "gpt-oss:20b",
      temperature,
      maxTokens: Number(process.env.OLLAMA_CODEGEN_MAX_TOKENS ?? 16384),
      timeout: Number(process.env.OLLAMA_TIMEOUT_MS ?? 120_000),
    })) {
      parts.push(chunk);
    }
    const content = parts.join("");
    try {
      return parseMultiFileJson(content).files;
    } catch (e) {
      lastError = e instanceof Error ? e : new Error(String(e));
      const salvaged = salvageFilesJson(content);
      if (salvaged) {
        logger.warn("Recovered complete files from partial fix output", {
          attempt,
          fileCount: Object.keys(salvaged).length,
        });
        return salvaged;
      }
      logger.warn("Fix model output could not be parsed", {
        attempt,
        error: lastError.message,
        contentLength: content.length,
        contentHead: content.slice(0, 200),
        contentTail: content.slice(-200),
      });
    }
  }
  throw lastError ?? new LLMError("Fix model returned no usable files");
}

export async function testFiles(files: FileMap): Promise<{ success: boolean; errors?: string[] }> {
  const errors: string[] = [];

  const allPaths = new Set(Object.keys(files));

  for (const [path, content] of Object.entries(files)) {
    if (path.includes("..")) {
      errors.push(`Invalid path: ${path} - path traversal detected`);
    }

    if (!/\.(tsx|ts|css|json|md|sql|js|jsx)$/.test(path)) {
      errors.push(`Warning: ${path} has unusual extension`);
    }

    if (path.endsWith(".tsx") || path.endsWith(".ts")) {
      if (/useState|useEffect|useCallback|useMemo|useContext|useReducer|useLayoutEffect|useRef|useId/.test(content)) {
        if (!content.includes('"use client"') && !content.includes("'use client'")) {
          errors.push(`${path}: Uses React hooks but missing 'use client' directive`);
        }
      }

      if (path.includes("/page.") && !content.includes("export default")) {
        errors.push(`${path}: Page file missing default export`);
      }

      if (path.includes("/layout.") && !content.includes("export default")) {
        errors.push(`${path}: Layout file missing default export`);
      }

      if (path.includes("/error.")) {
        if (!content.includes('"use client"') && !content.includes("'use client'")) {
          errors.push(`${path}: Error boundary must be a Client Component ('use client')`);
        }
      }

      if (content.includes("any") && !content.includes("eslint-disable")) {
        errors.push(`${path}: Use of 'any' type detected without explicit ESLint override`);
      }

      const localImports = content.match(/from\s+["']\.\.?\/.+?["']/g) || [];
      for (const imp of localImports) {
        const importPath = imp.replace(/from\s+["']/, "").replace(/["']$/, "");
        const resolvedBase = path.includes("/") ? path.substring(0, path.lastIndexOf("/")) : "";
        const resolved = resolvedBase ? `${resolvedBase}/${importPath}` : importPath;
        const normalized = resolved.replace(/\.\.\//g, "").replace(/\.\//g, "");
        const candidates = [normalized, `${normalized}.ts`, `${normalized}.tsx`, `${normalized}/index.ts`, `${normalized}/index.tsx`];
        if (!candidates.some(c => allPaths.has(c))) {
          logger.warn(`${path}: import '${importPath}' may not resolve within generated files`);
        }
      }

      if (content.includes("console.log") || content.includes("console.error")) {
        logger.warn(`${path}: contains console logs which should be replaced with a logger in production`);
      }
    }

    if (path.endsWith(".tsx")) {
      const openTags = (content.match(/<[a-zA-Z][a-zA-Z0-9]*[^/>]*>/g) || []).length;
      const closeTags = (content.match(/<\/[a-zA-Z][a-zA-Z0-9]*>/g) || []).length;
      const selfClosing = (content.match(/<[a-zA-Z][a-zA-Z0-9]*[^>]*\/>/g) || []).length;
      if (openTags > closeTags + selfClosing) {
        errors.push(`${path}: Possible unclosed JSX tags`);
      }
    }
  }

  return { success: errors.length === 0, errors: errors.length > 0 ? errors : undefined };
}

/**
 * Pure filter for fix output: keep only non-empty fixes for files that were
 * reported as broken. Any other path the model returns is reported as dropped.
 */
export function acceptFixesForBrokenFiles(
  fixed: FileMap,
  brokenFilePaths: string[]
): { accepted: FileMap; dropped: string[] } {
  const accepted: FileMap = {};
  const dropped: string[] = [];
  for (const [path, content] of Object.entries(fixed)) {
    if (!brokenFilePaths.includes(path)) {
      dropped.push(path);
      continue;
    }
    if (typeof content !== "string" || content.trim().length === 0) continue;
    accepted[path] = content;
  }
  return { accepted, dropped };
}

export async function fixBrokenFiles(
  allFiles: FileMap,
  brokenFilePaths: string[],
  errors: string[],
  options: { model?: string } = {}
): Promise<FileMap> {
  const brokenFiles = Object.fromEntries(
    Object.entries(allFiles).filter(([path]) => brokenFilePaths.includes(path))
  );

  const filesList = Object.entries(brokenFiles)
    .map(([path, content]) => `File: ${path}\n\`\`\`tsx\n${content}\n\`\`\``)
    .join("\n\n");

  const errorContext = `Errors to fix:\n${errors.join("\n")}`;

  const messages: ChatMessage[] = [
    {
      role: "system",
      content: `You are an expert TypeScript debugger. Fix ONLY the specific errors listed. Return ONLY the fixed files as JSON:
{"files": {"path/to/file.tsx": "fixed code here"}}
Rules:
- Fix TypeScript errors precisely
- Add 'use client' where React hooks are used without it
- Do not modify files that are not broken
- Keep each fixed file concise so the JSON fits in one response
- Return ONLY valid JSON, no markdown fences`,
    },
    {
      role: "user",
      content: `${filesList}\n\n${errorContext}\n\nReturn fixed files as JSON:`,
    },
  ];

  const fixed = await fixWithStreamingCodeModel(messages, 0.1, options.model);

  // Accept only fixes for files that were reported as broken. Ignore any
  // other paths the model returns so unrelated files stay untouched.
  const { accepted, dropped } = acceptFixesForBrokenFiles(fixed, brokenFilePaths);
  if (dropped.length > 0) {
    logger.warn("Fix model returned files outside the broken list; ignored them", {
      dropped,
      brokenFilePaths,
    });
  }
  return { ...allFiles, ...accepted };
}
