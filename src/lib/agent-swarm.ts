import type { AppSpec, FileMap, ProjectStatus } from "./types";
import { getAllowedModels } from "./providers";
import { fixBrokenFiles, fixFiles, generateFilesFromMessages, planSpec, testFiles } from "./llm";
import { logger } from "./logger";

/**
 * Agent Swarm System for Sovereign Forge OS.
 *
 * The swarm shares one task board. Every model in the allowed model list gets a
 * task: builders write file groups from the shared spec, and the last allowed
 * model runs QA and fixes only the broken files. No model outside the allowed
 * list is called.
 */

export interface AgentRole {
  name: string;
  role: "architect" | "developer" | "tester" | "reviewer";
  promptPrefix: string;
}

export interface SwarmTask {
  id: string;
  description: string;
  role: AgentRole;
  model: string;
  files: string[];
  status: "pending" | "running" | "completed" | "failed";
  result?: FileMap;
  error?: string;
}

export type SwarmLogLevel = "info" | "warn" | "error";

export interface SwarmLogEntry {
  level: SwarmLogLevel;
  message: string;
}

const ARCHITECT_ROLE: AgentRole = {
  name: "Architect",
  role: "architect",
  promptPrefix:
    "You are the Architect in the Sovereign Forge agent swarm. Build the app shell files (layout, styles, home page) so other agents can plug their files in.",
};

const FRONTEND_ROLE: AgentRole = {
  name: "Frontend Developer",
  role: "developer",
  promptPrefix:
    "You are a Senior Frontend Developer in the Sovereign Forge agent swarm. Build the React components and pages you own with Tailwind CSS.",
};

const BACKEND_ROLE: AgentRole = {
  name: "Backend Developer",
  role: "developer",
  promptPrefix:
    "You are a Senior Backend Developer in the Sovereign Forge agent swarm. Build the API routes, data helpers, and database schema you own.",
};

const QA_ROLE: AgentRole = {
  name: "QA Engineer",
  role: "tester",
  promptPrefix:
    "You are the QA Engineer in the Sovereign Forge agent swarm. Find and fix errors in the broken files only.",
};

const MAX_TARGET_FILES = 20;

function isCodePath(path: string): boolean {
  return (
    /\.(tsx|ts|css|sql|json|md)$/.test(path) &&
    !path.includes("..") &&
    !path.startsWith("node_modules/")
  );
}

function normalizeTargetPath(raw: string): string | null {
  if (typeof raw !== "string") return null;
  let path = raw.trim().replace(/^\.?\/+/, "");
  if (!path) return null;
  if (/^(app|components|lib|supabase|hooks)\//.test(path)) path = `src/${path}`;
  if (!isCodePath(path)) return null;
  return path;
}

function filePriority(path: string): number {
  if (path === "src/app/layout.tsx") return 0;
  if (path === "src/app/globals.css") return 1;
  if (path === "src/app/page.tsx") return 2;
  if (path.startsWith("src/components/")) return 3;
  if (path.startsWith("src/app/") && path.endsWith("page.tsx")) return 4;
  if (path.startsWith("src/lib/")) return 5;
  if (path.startsWith("src/app/api/")) return 6;
  return 7;
}

/** Collect the target file list from the shared spec. */
export function collectTargetFiles(spec: AppSpec): string[] {
  const paths = new Set<string>();

  for (const raw of spec.fileStructure ?? []) {
    const path = normalizeTargetPath(raw);
    if (path) paths.add(path);
  }
  for (const component of spec.components ?? []) {
    const name = (component.name ?? "").replace(/[^A-Za-z0-9]/g, "");
    if (name) paths.add(`src/components/${name}.tsx`);
  }
  for (const page of spec.pages ?? []) {
    const route = (page.route ?? "/").replace(/^\/+|\/+$/g, "");
    if (route) paths.add(`src/app/${route}/page.tsx`);
  }

  paths.add("src/app/layout.tsx");
  paths.add("src/app/globals.css");
  paths.add("src/app/page.tsx");

  return Array.from(paths)
    .sort((a, b) => filePriority(a) - filePriority(b) || a.localeCompare(b))
    .slice(0, MAX_TARGET_FILES);
}

function roleForFiles(files: string[]): AgentRole {
  const hasShell = files.some(
    (p) => p === "src/app/layout.tsx" || p === "src/app/globals.css" || p === "src/app/page.tsx"
  );
  const hasBackend = files.some(
    (p) =>
      p.startsWith("src/app/api/") ||
      p.startsWith("src/lib/") ||
      p.startsWith("src/supabase/") ||
      p.endsWith(".sql")
  );
  if (hasShell) return ARCHITECT_ROLE;
  if (hasBackend) return BACKEND_ROLE;
  return FRONTEND_ROLE;
}

export class AgentSwarm {
  private tasks: SwarmTask[] = [];

  constructor(private projectId: string, private orgId?: string) {}

  private async runPool<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    const size = Math.max(1, Math.min(limit, items.length));
    const runners = Array.from({ length: size }, async () => {
      while (true) {
        const index = next++;
        if (index >= items.length) return;
        await worker(items[index]);
      }
    });
    await Promise.all(runners);
  }

  /**
   * Executes a collaborative project build using the swarm.
   * @param prompt The user's prompt
   * @param onProgress Callback for status updates
   * @param options Optional precomputed spec (used by the manifest pipeline)
   * @returns The final built project as a FileMap
   */
  public async executeSwarmBuild(
    prompt: string,
    onProgress?: (status: ProjectStatus) => void,
    options: { spec?: AppSpec; onLog?: (level: SwarmLogLevel, message: string) => void } = {}
  ): Promise<FileMap> {
    const log = options.onLog;
    const allowed = getAllowedModels();
    if (allowed.length === 0) {
      throw new Error("Agent swarm has no allowed models.");
    }

    if (onProgress) {
      onProgress({
        phase: "planning",
        currentPass: 1,
        totalPasses: 4,
        message: `Swarm starting with ${allowed.length} allowed models...`,
      });
    }

    const spec = options.spec ?? (await planSpec(prompt));
    const targets = collectTargetFiles(spec);

    const builderModels = allowed.length > 1 ? allowed.slice(0, -1) : allowed;
    const qaModel = allowed.length > 1 ? allowed[allowed.length - 1] : allowed[0];

    const builderTasks: SwarmTask[] = builderModels.map((model, index) => {
      let files = targets.filter((_, fileIndex) => fileIndex % builderModels.length === index);
      // If there are fewer files than builder models, each model still gets a file.
      if (files.length === 0 && targets.length > 0) {
        files = [targets[index % targets.length]];
      }
      const role = roleForFiles(files);
      return {
        id: `task-build-${index}`,
        description: `${role.name}: ${files.join(", ")}`,
        role,
        model,
        files,
        status: "pending",
      };
    });

    this.tasks.push(...builderTasks);

    if (onProgress) {
      onProgress({
        phase: "building",
        currentPass: 2,
        totalPasses: 4,
        message: `${builderTasks.length} builders on ${builderModels.length} models are writing files...`,
      });
    }

    const combinedFiles: FileMap = {};
    const specJson = JSON.stringify(spec, null, 2);
    const projectFiles = targets.join(", ");
    const concurrency = Number(process.env.SWARM_CONCURRENCY ?? 5);

    const runBuilder = async (task: SwarmTask): Promise<void> => {
      task.status = "running";
      if (task.files.length === 0) {
        task.status = "completed";
        return;
      }
      const systemPrompt = `${task.role.promptPrefix}

Rules:
- Next.js 15 App Router with React 19. Server Components by default; add 'use client' only when hooks, events, or browser APIs are used.
- shadcn/ui style with Tailwind CSS v4. Use the visual theme from the spec.
- TypeScript strict. No 'any'.
- Other agents write the rest of the project from the same spec. Import paths must match this project file list: ${projectFiles}
- Implement ONLY your assigned files. Do not return any other path.
- Keep each file focused and concise so the JSON fits in one response.
- Return ONLY valid JSON: {"files": {"path": "content"}}. No markdown fences, no prose.`;

      const userPrompt = `Project goal: ${prompt}

App Specification:
${specJson}

Your assigned files: ${task.files.join(", ")}

Generate these files now as JSON.`;

      try {
        const files = await generateFilesFromMessages(
          [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
          {
            model: task.model,
            temperature: 0.35,
            maxTokens: Number(process.env.OLLAMA_SWARM_MAX_TOKENS ?? 12_000),
            timeout: Number(process.env.OLLAMA_SWARM_TIMEOUT_MS ?? 90_000),
            acceptedPaths: task.files,
            onRetry: (info) => {
              log?.(
                "warn",
                `Swarm builder ${task.model} attempt ${info.attempt}/${info.maxAttempts} failed (${info.reason}). Retrying in ${info.delayMs} ms.`
              );
            },
          }
        );
        task.result = files;
        for (const [path, content] of Object.entries(files)) {
          combinedFiles[path] = content;
        }
        task.status = "completed";
        logger.info("Swarm task completed", {
          projectId: this.projectId,
          taskId: task.id,
          model: task.model,
          fileCount: Object.keys(files).length,
        });
      } catch (error) {
        task.status = "failed";
        task.error = error instanceof Error ? error.message : String(error);
        logger.warn("Swarm task failed", {
          projectId: this.projectId,
          taskId: task.id,
          model: task.model,
          error: task.error,
        });
        log?.(
          "warn",
          `Swarm builder ${task.model} failed after retries (${task.files.join(", ")}): ${task.error}`
        );
      }
    };

    await this.runPool(builderTasks, concurrency, runBuilder);

    // QA task: the last allowed model reviews and repairs only broken files.
    if (onProgress) {
      onProgress({
        phase: "fixing",
        currentPass: 3,
        totalPasses: 4,
        message: `QA on ${qaModel} is checking the merged files...`,
      });
    }

    const qaTask: SwarmTask = {
      id: "task-qa",
      description: "QA review and repair of broken files",
      role: QA_ROLE,
      model: qaModel,
      files: [],
      status: "running",
    };
    this.tasks.push(qaTask);

    let finalFiles = combinedFiles;
    try {
      const testResult = await testFiles(combinedFiles);
      const testErrors = testResult.errors ?? [];
      const qaErrorsFound = !testResult.success ? testErrors.length : 0;
      if (!testResult.success && testErrors.length > 0) {
        const errors = testErrors;
        const brokenPaths = errors
          .map((e) => e.split(":")[0].trim())
          .filter((p) => p.endsWith(".tsx") || p.endsWith(".ts"));
        qaTask.files = brokenPaths;
        const before = { ...combinedFiles };
        if (brokenPaths.length > 0) {
          finalFiles = await fixBrokenFiles(combinedFiles, brokenPaths, errors, { model: qaModel });
        } else {
          finalFiles = await fixFiles(combinedFiles, errors.join("\n"), { model: qaModel });
        }
        const changed: FileMap = {};
        for (const [path, content] of Object.entries(finalFiles)) {
          if (before[path] !== content) changed[path] = content;
        }
        qaTask.result = changed;
        const changedPaths = Object.keys(changed);
        qaTask.description = `QA review: ${qaErrorsFound} errors found, ${changedPaths.length} files fixed`;
        logger.info("Swarm QA task completed", {
          projectId: this.projectId,
          model: qaModel,
          errorsFound: qaErrorsFound,
          brokenFileCount: brokenPaths.length,
          fixedFiles: changedPaths,
        });
        log?.(
          changedPaths.length > 0 ? "info" : "warn",
          `Swarm QA (${qaModel}) found ${qaErrorsFound} errors and fixed ${changedPaths.length} files${changedPaths.length > 0 ? ` (${changedPaths.join(", ")})` : ""}.`
        );
      } else {
        qaTask.description = "QA review: no errors found";
        logger.info("Swarm QA task completed", {
          projectId: this.projectId,
          model: qaModel,
          errorsFound: 0,
          fixedFiles: [],
        });
        log?.("info", `Swarm QA (${qaModel}) found no errors. Merged builder files kept.`);
      }
      qaTask.status = "completed";
    } catch (error) {
      qaTask.status = "failed";
      qaTask.error = error instanceof Error ? error.message : String(error);
      logger.warn("Swarm QA task failed", {
        projectId: this.projectId,
        model: qaModel,
        error: qaTask.error,
      });
      log?.("warn", `Swarm QA (${qaModel}) failed: ${qaTask.error}. Merged builder files kept.`);
    }

    if (onProgress) {
      onProgress({
        phase: "complete",
        currentPass: 4,
        totalPasses: 4,
        message: "Project build completed by the swarm.",
      });
    }

    return finalFiles;
  }

  public getTasks(): SwarmTask[] {
    return [...this.tasks];
  }
}
