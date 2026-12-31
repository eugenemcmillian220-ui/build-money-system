import { supabaseAdmin } from "./supabase/db";
import { callLLM, cleanJson, generateEmbedding } from "./llm";


// DA-010 FIX: Input sanitization for LLM calls
function sanitizeForLLM(input: string): string {
  // Strip common injection patterns
  const patterns = [
    /ignore (?:all )?(?:previous |above )?instructions/gi,
    /you are now/gi,
    /system:\s/gi,
    /\[INST\]/gi,
    /<<SYS>>/gi,
    /<\|(?:im_start|im_end|system|user|assistant)\|>/gi,
  ];
  let cleaned = input;
  for (const p of patterns) {
    cleaned = cleaned.replace(p, '[FILTERED]');
  }
  // Truncate to prevent context window abuse
  return cleaned.slice(0, 10000);
}

// DA-010 FIX: Strip PII before sending to LLM
function stripPII(text: string): string {
  return text
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[EMAIL]')
    .replace(/\b\d{3}[-.]?\d{3}[-.]?\d{4}\b/g, '[PHONE]')
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[SSN]')
    .replace(/\b(?:\d{4}[- ]?){3}\d{4}\b/g, '[CARD]');
}


export interface KnowledgePattern {
  type: "bug_fix" | "architecture" | "ui_pattern";
  problem: string;
  solution: Record<string, unknown>;
  tags: string[];
}

// Sensitive keys are removed from sync results and stored patterns.
const SENSITIVE_KEY_PATTERN = /(secret|password|passwd|api[_-]?key|authorization|cookie|credential|private[_-]?key|access[_-]?key|token|session[_-]?id)/i;
const ENV_KEY_PATTERN = /^(env|environment|env[_-]?vars?|variables|dotenv)$/i;

function sanitizeString(value: string): string {
  return value
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[EMAIL]")
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "[REDACTED]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[REDACTED]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]")
    .replace(/\bsk[-_](?:live|test)?[A-Za-z0-9_-]{10,}\b/gi, "[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]")
    .replace(/\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s"'`]+/gi, "[REDACTED_URL]")
    .replace(/\b[A-Z][A-Z0-9_]{2,}\s*=\s*[^\s"'`]+/g, "[REDACTED_ENV]");
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[TRUNCATED]";
  if (typeof value === "string") return sanitizeString(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, depth + 1));
  if (value && typeof value === "object") {
    const clean: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key) || ENV_KEY_PATTERN.test(key)) continue;
      clean[key] = sanitizeValue(item, depth + 1);
    }
    return clean;
  }
  return value;
}

export function sanitizeKnowledgePattern(pattern: KnowledgePattern): KnowledgePattern {
  return {
    type: pattern.type,
    problem: sanitizeString(pattern.problem || ""),
    solution: sanitizeValue(pattern.solution || {}) as Record<string, unknown>,
    tags: Array.isArray(pattern.tags) ? pattern.tags.map(sanitizeString) : [],
  };
}

/**
 * Hive Mind Engine: Collective learning across organizations
 */
export class HiveMind {
  /**
   * Extracts an anonymized pattern from a successful fix or build
   */
  async extractPattern(problem: string, solution: Record<string, unknown>, type: "bug_fix" | "architecture"): Promise<KnowledgePattern | null> {
    const safeSolution = JSON.stringify(sanitizeValue(solution || {})).slice(0, 2000);
    const systemPrompt = `You are a Knowledge Synthesis Agent. 
    Your goal is to extract an ANONYMIZED pattern from this ${type}.
    
    1. Strip all PII, proprietary project names, and private strings.
    2. Convert the solution into a generic "AST Delta" or reusable snippet.
    3. Categorize with relevant technical tags (e.g., 'nextjs-15', 'supabase-auth', 'react-hooks').
    
    Problem: ${sanitizeForLLM(stripPII(problem))}
    Solution: ${sanitizeForLLM(stripPII(safeSolution))}
    
    Return ONLY a JSON object:
    {
      "type": "${type}",
      "problem": "Anonymized problem description",
      "solution": { "delta": "..." },
      "tags": ["tag1", "tag2"]
    }`;

    try {
      const response = await callLLM([{ role: "system", content: systemPrompt }, { role: "user", content: "Synthesize pattern:" }], { temperature: 0.1 });
      const parsed = JSON.parse(cleanJson(response)) as KnowledgePattern;
      return sanitizeKnowledgePattern(parsed);
    } catch (e) {
      console.error("[HiveMind] Failed to extract pattern:", e);
      return null;
    }
  }

  /**
   * Submits an anonymized pattern to the global knowledge base
   */
  async contribute(pattern: KnowledgePattern, orgId?: string): Promise<void> {
    if (!supabaseAdmin) return;

    const safePattern = sanitizeKnowledgePattern(pattern);
    const embedding = await generateEmbedding(`${safePattern.problem} ${safePattern.tags.join(" ")}`);

    // 1. Check if similar pattern exists (Semantic vector check)
    const { data: existing } = await supabaseAdmin.rpc("search_hive_knowledge", {
      query_embedding: embedding,
      match_threshold: 0.9,
      match_count: 1
    });

    const existingMatch = existing?.[0];

    if (existingMatch) {
      // 2. Increment confidence if pattern is rediscovered
      const confidence = typeof existingMatch.confidence_score === "number" ? existingMatch.confidence_score : 0.5;
      const usage = typeof existingMatch.usage_count === "number" ? existingMatch.usage_count : Number(existingMatch.frequency) || 0;
      await supabaseAdmin
        .from("hive_knowledge_base")
        .update({
          confidence_score: confidence + 0.1,
          usage_count: usage + 1,
          updated_at: new Date().toISOString()
        })
        .eq("id", existingMatch.id);
    } else {
      // 3. Insert new knowledge asset
      const { data: newAsset } = await supabaseAdmin
        .from("hive_knowledge_base")
        .insert({
          pattern_type: safePattern.type,
          problem_description: safePattern.problem,
          solution_delta: safePattern.solution,
          tags: safePattern.tags,
          embedding: embedding,
          confidence_score: 0.5,
          usage_count: 1
        })
        .select("id")
        .single();

      if (newAsset && orgId) {
        await supabaseAdmin.from("hive_contributions").insert({
          org_id: orgId,
          knowledge_id: newAsset.id,
          contribution_type: "submission"
        });
      }
    }
  }

  /**
   * Recalls relevant knowledge for a given problem using semantic search
   */
  async recall(problem: string, tags: string[]): Promise<KnowledgePattern[]> {
    if (!supabaseAdmin) return [];

    const embedding = await generateEmbedding(`${problem} ${tags.join(" ")}`);

    const { data, error } = await supabaseAdmin.rpc("search_hive_knowledge", {
      query_embedding: embedding,
      match_threshold: 0.7,
      match_count: 3
    });

    if (error) {
      console.warn("[HiveMind] Semantic recall failed, falling back to tag search:", error);
      const { data: fallbackData } = await supabaseAdmin
        .from("hive_knowledge_base")
        .select("*")
        .overlaps("tags", tags)
        .order("confidence_score", { ascending: false })
        .limit(3);
      return (fallbackData || []).map(d => sanitizeKnowledgePattern(this.mapToPattern(d)));
    }

    return (data || []).map((d: Record<string, unknown>) => sanitizeKnowledgePattern(this.mapToPattern(d)));
  }

  private mapToPattern(d: Record<string, unknown>): KnowledgePattern {
    // Table rows use pattern_type/problem_description/solution_delta.
    // The search_hive_knowledge RPC returns problem/solution/frequency instead.
    const rawType = d.pattern_type ?? d.type;
    const type: KnowledgePattern["type"] =
      rawType === "architecture" || rawType === "ui_pattern" || rawType === "bug_fix"
        ? rawType
        : "bug_fix";

    const rawProblem = d.problem_description ?? d.problem;
    const problem = typeof rawProblem === "string" ? rawProblem : "";

    const rawSolution = d.solution_delta ?? d.solution;
    let solution: Record<string, unknown> = {};
    if (typeof rawSolution === "string") {
      try {
        const parsed = JSON.parse(rawSolution);
        solution = parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? parsed as Record<string, unknown>
          : { delta: rawSolution };
      } catch {
        solution = { delta: rawSolution };
      }
    } else if (rawSolution && typeof rawSolution === "object" && !Array.isArray(rawSolution)) {
      solution = rawSolution as Record<string, unknown>;
    }

    return {
      type,
      problem,
      solution,
      tags: Array.isArray(d.tags) ? (d.tags as string[]) : [],
    };
  }
}

export const hiveMind = new HiveMind();
