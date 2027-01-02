/**
 * Render Sandbox (public beta) code execution and preview.
 * REST API: https://api.render.com/v1  (auth: Bearer RENDER_API_KEY)
 *
 * Falls back to local structural validation when RENDER_API_KEY is missing
 * or the sandbox API fails, so generation is never blocked.
 */

export interface SandboxResult {
  success: boolean;
  buildOutput: string;
  typeErrors: string[];
  runtimeErrors: string[];
}

export interface SandboxCreateOptions {
  name?: string;
  exposedPorts?: number[];
  timeoutSeconds?: number;
  idleTimeoutSeconds?: number;
  env?: Record<string, string>;
}

export interface PreviewSandboxResult {
  sandboxId: string;
  url: string;
}

const RENDER_API_BASE = "https://api.render.com/v1";
const LEADING_SPACE = /^\s/;
const TRAILING_CARRIAGE_RETURN = /\r$/;

function getToken(): string | null {
  return process.env.RENDER_API_KEY || process.env.RENDER_ACCESS_TOKEN || null;
}

function toPositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = parseInt(raw || "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

async function renderApi(
  path: string,
  token: string,
  init: RequestInit = {},
): Promise<Response> {
  return fetch(`${RENDER_API_BASE}${path}`, {
    ...init,
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers || {}),
    },
  });
}

/** Local structural validation used when Render Sandbox is unavailable. */
function localStructuralValidation(files: Record<string, string>): SandboxResult {
  const fileCount = Object.keys(files).length;
  const typeErrors: string[] = [];

  for (const [path, content] of Object.entries(files)) {
    const openTags = (content.match(/<[a-zA-Z][a-zA-Z0-9]*[^/>]*>/g) || []).length;
    const closeTags = (content.match(/<\/[a-zA-Z][a-zA-Z0-9]*>/g) || []).length;
    const selfClosing = (content.match(/<[a-zA-Z][a-zA-Z0-9]*[^>]*\/>/g) || []).length;
    if (openTags > closeTags + selfClosing) {
      typeErrors.push(`${path}: Possible unclosed JSX tags detected during structural scan`);
    }

    if (path.endsWith(".tsx") || path.endsWith(".ts")) {
      if (content.includes("react-dom/client") && !content.includes("'use client'") && !content.includes('"use client"')) {
        typeErrors.push(`${path}: Direct DOM access requires 'use client'`);
      }
    }
  }

  return {
    success: typeErrors.length === 0,
    buildOutput: `Local structural validation completed for ${fileCount} files.`,
    typeErrors,
    runtimeErrors: [],
  };
}

function withDefaultPackageJson(files: Record<string, string>, name: string): Record<string, string> {
  if (files["package.json"]) return files;
  return {
    ...files,
    "package.json": JSON.stringify(
      {
        name,
        version: "1.0.0",
        private: true,
        scripts: { dev: "next dev", build: "next build", start: "next start" },
        dependencies: { next: "latest", react: "latest", "react-dom": "latest" },
        devDependencies: { typescript: "latest" },
      },
      null,
      2,
    ),
  };
}

export class CodeSandbox {
  private get apiKey(): string | null {
    return getToken();
  }

  private async getOwnerId(token: string): Promise<string> {
    const configured = process.env.RENDER_WORKSPACE_ID || process.env.RENDER_OWNER_ID;
    if (configured?.trim()) return configured.trim();

    const response = await renderApi("/owners?limit=1", token);
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`Render owners lookup failed (${response.status}): ${text.slice(0, 200)}`);
    }
    const owners = (await response.json()) as Array<{ owner?: { id?: string } }>;
    const ownerId = Array.isArray(owners) ? owners[0]?.owner?.id : undefined;
    if (!ownerId) throw new Error("No Render workspace found. Set RENDER_WORKSPACE_ID.");
    return ownerId;
  }

  isAvailable(): boolean {
    return !!this.apiKey;
  }

  /** Create a Render sandbox and wait until it is running. */
  async createSandbox(options: SandboxCreateOptions = {}): Promise<{ id: string; ownerId: string }> {
    const token = this.apiKey;
    if (!token) throw new Error("Render Sandbox not configured. Set RENDER_API_KEY.");

    const ownerId = await this.getOwnerId(token);
    const timeoutSeconds = options.timeoutSeconds ?? toPositiveInt(process.env.RENDER_SANDBOX_TIMEOUT_SECONDS, 3600);
    const idleTimeoutSeconds =
      options.idleTimeoutSeconds ?? toPositiveInt(process.env.RENDER_SANDBOX_IDLE_TIMEOUT_SECONDS, 900);

    const body: Record<string, unknown> = {
      ownerId,
      plan: process.env.RENDER_SANDBOX_PLAN || "1c-2g",
      timeoutSeconds,
      idleTimeoutSeconds,
    };
    if (options.name) body.name = options.name.slice(0, 64).replace(/^sbx-/, "app-");
    if (options.env) body.env = options.env;
    if (options.exposedPorts?.length) {
      body.exposedPorts = options.exposedPorts.map((port) => ({ protocol: "tcp", port }));
    }

    const response = await renderApi("/sandboxes", token, {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`Render Sandbox create failed (${response.status}): ${text.slice(0, 300)}`);
    }
    const created = (await response.json()) as { id?: string; status?: string };
    if (!created.id) throw new Error("Render Sandbox did not return an ID");

    const sandboxId = created.id;
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const check = await renderApi(
        `/sandboxes/${encodeURIComponent(sandboxId)}?ownerId=${encodeURIComponent(ownerId)}`,
        token,
      );
      if (check.ok) {
        const info = (await check.json()) as { status?: string };
        if (info.status === "running") return { id: sandboxId, ownerId };
        if (info.status === "failed" || info.status === "terminated") {
          throw new Error(`Render Sandbox ended with status ${info.status}`);
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    throw new Error("Render Sandbox did not start in time");
  }

  async terminateSandbox(sandboxId: string, ownerId?: string): Promise<void> {
    const token = this.apiKey;
    if (!token) return;
    try {
      const owner = ownerId || (await this.getOwnerId(token));
      await renderApi(
        `/sandboxes/${encodeURIComponent(sandboxId)}/terminate?ownerId=${encodeURIComponent(owner)}`,
        token,
        { method: "POST" },
      );
    } catch (error) {
      console.warn("[sandbox] terminate failed:", error);
    }
  }

  /** Upload one file into the sandbox via a short-lived upload token. */
  async uploadFile(sandboxId: string, ownerId: string, path: string, content: string): Promise<void> {
    const token = this.apiKey!;
    const cleanPath = path.replace(/^\/+/, "");
    const mint = await renderApi(
      `/sandboxes/${encodeURIComponent(sandboxId)}/files/upload/token?ownerId=${encodeURIComponent(ownerId)}&path=${encodeURIComponent(cleanPath)}`,
      token,
      { method: "POST" },
    );
    if (!mint.ok) {
      const text = await mint.text().catch(() => "");
      throw new Error(`Sandbox upload token failed (${mint.status}): ${text.slice(0, 200)}`);
    }
    const grant = (await mint.json()) as { uri: string; token: string; method?: string };
    const upload = await fetch(grant.uri, {
      method: grant.method || "PUT",
      headers: {
        Authorization: `Bearer ${grant.token}`,
        "Content-Type": "application/octet-stream",
      },
      body: content,
    });
    if (!upload.ok) {
      const text = await upload.text().catch(() => "");
      throw new Error(`Sandbox file upload failed (${upload.status}) for ${path}: ${text.slice(0, 200)}`);
    }
  }

  /** Run a shell command in the sandbox and collect its output and exit code. */
  async exec(
    sandboxId: string,
    ownerId: string,
    command: string,
    timeoutMs = 180_000,
  ): Promise<{ exitCode: number; output: string }> {
    const token = this.apiKey!;
    const mint = await renderApi(
      `/sandboxes/${encodeURIComponent(sandboxId)}/runs/stream/token?ownerId=${encodeURIComponent(ownerId)}`,
      token,
      { method: "POST" },
    );
    if (!mint.ok) {
      const text = await mint.text().catch(() => "");
      throw new Error(`Sandbox exec token failed (${mint.status}): ${text.slice(0, 200)}`);
    }
    const grant = (await mint.json()) as { uri: string; token: string; method?: string };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(grant.uri, {
        method: grant.method || "POST",
        headers: {
          Accept: "text/event-stream",
          "Content-Type": "application/json",
          Authorization: `Bearer ${grant.token}`,
        },
        body: JSON.stringify({ command }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`Sandbox exec failed (${response.status}): ${text.slice(0, 300)}`);
      }

      let output = "";
      let exitCode = 0;
      let eventName = "";
      let dataLines: string[] = [];

      const flush = (): void => {
        if (!eventName && dataLines.length === 0) return;
        const data = dataLines.join("\n");
        const name = eventName;
        eventName = "";
        dataLines = [];
        if (name === "exit") {
          try {
            const parsed = JSON.parse(data) as { exit_code?: number; exitCode?: number; code?: number };
            exitCode = parsed.exit_code ?? parsed.exitCode ?? parsed.code ?? 0;
          } catch {
            exitCode = 1;
          }
        } else if (name === "error") {
          output += `\n${data}`;
          exitCode = 1;
        } else if (name === "output") {
          try {
            const parsed = JSON.parse(data) as { data?: string; output?: string; text?: string };
            output += parsed.data ?? parsed.output ?? parsed.text ?? "";
          } catch {
            output += data;
          }
        }
      };

      const reader = response.body?.getReader();
      if (reader) {
        const decoder = new TextDecoder();
        let buffer = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let newline = buffer.indexOf("\n");
          while (newline !== -1) {
            const line = buffer.slice(0, newline).replace(TRAILING_CARRIAGE_RETURN, "");
            buffer = buffer.slice(newline + 1);
            if (line === "") {
              flush();
            } else if (line.startsWith("event:")) {
              eventName = line.slice("event:".length).trim();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice("data:".length).replace(LEADING_SPACE, ""));
            }
            newline = buffer.indexOf("\n");
          }
        }
      }
      flush();
      return { exitCode, output };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Get the public HTTPS URL for an exposed sandbox port. */
  async getPortUrl(sandboxId: string, ownerId: string, port = 3000): Promise<string | null> {
    const token = this.apiKey!;
    try {
      const response = await renderApi(
        `/sandboxes/${encodeURIComponent(sandboxId)}/ports/${port}?ownerId=${encodeURIComponent(ownerId)}`,
        token,
      );
      if (!response.ok) return null;
      const data = (await response.json()) as { url?: string };
      return data.url || null;
    } catch {
      return null;
    }
  }

  /**
   * Verify a set of files by building them in a Render Sandbox.
   */
  async verifyProject(
    files: Record<string, string>,
    options: { timeoutMs?: number } = {},
  ): Promise<SandboxResult> {
    const fileCount = Object.keys(files).length;
    if (fileCount === 0) {
      return {
        success: false,
        buildOutput: "No files to verify",
        typeErrors: ["Project contains no files"],
        runtimeErrors: [],
      };
    }

    if (!this.apiKey) {
      console.warn("⚠️ RENDER_API_KEY not configured. Performing local structural validation.");
      return localStructuralValidation(files);
    }

    let sandboxId: string | null = null;
    let ownerId = "";
    try {
      const created = await this.createSandbox({ name: "verify" });
      sandboxId = created.id;
      ownerId = created.ownerId;

      // Create directories first, then upload files.
      const dirs = Array.from(
        new Set(
          Object.keys(files)
            .map((p) => p.replace(/^\/+/, "").split("/").slice(0, -1).join("/"))
            .filter(Boolean),
        ),
      );
      if (dirs.length > 0) {
        await this.exec(sandboxId, ownerId, `mkdir -p ${dirs.map((d) => `'${d.replace(/'/g, "'\\''")}'`).join(" ")}`, 30_000);
      }

      for (const [path, content] of Object.entries(files)) {
        await this.uploadFile(sandboxId, ownerId, path, content);
      }

      let command: string;
      if (files["package.json"]) {
        command = "npm install --no-audit --no-fund >/tmp/npm-install.log 2>&1 && npm run build";
      } else {
        command = "echo 'No package.json — files uploaded successfully'";
      }

      const execTimeoutMs = options.timeoutMs ?? 180_000;
      const result = await this.exec(sandboxId, ownerId, command, execTimeoutMs);

      if (result.exitCode === 0) {
        return {
          success: true,
          buildOutput: result.output.slice(-4000) || `Render Sandbox build passed for ${fileCount} files.`,
          typeErrors: [],
          runtimeErrors: [],
        };
      }

      let logTail = result.output.slice(-3000);
      if (!logTail && files["package.json"]) {
        try {
          const log = await this.exec(sandboxId, ownerId, "tail -n 80 /tmp/npm-install.log", 10_000);
          logTail = log.output.slice(-3000);
        } catch {
          // ignore
        }
      }

      return {
        success: false,
        buildOutput: `Render Sandbox build failed (exit ${result.exitCode}).`,
        typeErrors: [],
        runtimeErrors: logTail ? [logTail] : ["Sandbox build exited with a non-zero status"],
      };
    } catch (error) {
      console.warn("[sandbox] Render Sandbox verification failed, using local validation:", error);
      return {
        ...localStructuralValidation(files),
        buildOutput: `Render Sandbox unavailable (${error instanceof Error ? error.message : "unknown error"}). Local structural validation completed for ${fileCount} files.`,
      };
    } finally {
      if (sandboxId) await this.terminateSandbox(sandboxId, ownerId);
    }
  }

  /**
   * Create a preview sandbox: upload files, install dependencies, start the
   * dev server on port 3000 and return the public URL.
   */
  async createPreviewSandbox(
    files: Record<string, string>,
    projectId: string,
  ): Promise<PreviewSandboxResult> {
    const token = this.apiKey;
    if (!token) throw new Error("Render Sandbox not configured. Set RENDER_API_KEY.");

    const deployFiles = withDefaultPackageJson(files, `sandbox-${projectId.slice(0, 8)}`);
    const created = await this.createSandbox({
      name: `preview-${projectId.slice(0, 8)}`,
      exposedPorts: [3000],
      env: { NODE_ENV: "development", PORT: "3000", HOSTNAME: "0.0.0.0" },
    });

    try {
      const dirs = Array.from(
        new Set(
          Object.keys(deployFiles)
            .map((p) => p.replace(/^\/+/, "").split("/").slice(0, -1).join("/"))
            .filter(Boolean),
        ),
      );
      if (dirs.length > 0) {
        await this.exec(created.id, created.ownerId, `mkdir -p ${dirs.map((d) => `'${d.replace(/'/g, "'\\''")}'`).join(" ")}`, 30_000);
      }

      for (const [path, content] of Object.entries(deployFiles)) {
        await this.uploadFile(created.id, created.ownerId, path, content);
      }

      // Install dependencies, then start the dev server in the background.
      await this.exec(
        created.id,
        created.ownerId,
        "npm install --no-audit --no-fund >/tmp/npm-install.log 2>&1 && (nohup npm run dev >/tmp/dev.log 2>&1 &) && echo started",
        180_000,
      );

      const url =
        (await this.getPortUrl(created.id, created.ownerId, 3000)) ||
        `https://port-3000-${created.id}.onrender.com`;

      return { sandboxId: created.id, url };
    } catch (error) {
      await this.terminateSandbox(created.id, created.ownerId);
      throw error;
    }
  }
}

export const codeSandbox = new CodeSandbox();
