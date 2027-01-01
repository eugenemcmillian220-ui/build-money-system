import { FileMap, DeploymentInfo, DeploymentStatus } from "./types";
import { syncFilesToGitHubRepo } from "./github";

export interface RenderDeployResult {
  success: boolean;
  deployment?: DeploymentInfo;
  error?: string;
}

export class RenderError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = "RenderError";
  }
}

const RENDER_API_BASE = "https://api.render.com/v1";

function getRenderToken(): string | null {
  return process.env.RENDER_API_KEY || process.env.RENDER_ACCESS_TOKEN || null;
}

async function renderFetch(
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

/**
 * Resolve the Render workspace (owner) ID.
 * Uses RENDER_WORKSPACE_ID / RENDER_OWNER_ID, else the first workspace on the key.
 */
export async function getRenderOwnerId(token?: string | null): Promise<string> {
  const configured = process.env.RENDER_WORKSPACE_ID || process.env.RENDER_OWNER_ID;
  if (configured?.trim()) return configured.trim();

  const apiToken = token || getRenderToken();
  if (!apiToken) throw new RenderError("RENDER_API_KEY is not configured");

  const response = await renderFetch("/owners?limit=1", apiToken);
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new RenderError(`Render owners lookup failed (${response.status}): ${text.slice(0, 300)}`, response.status);
  }
  const owners = (await response.json()) as Array<{ owner?: { id?: string } }>;
  const ownerId = Array.isArray(owners) ? owners[0]?.owner?.id : undefined;
  if (!ownerId) {
    throw new RenderError("No Render workspace found for RENDER_API_KEY. Set RENDER_WORKSPACE_ID.");
  }
  return ownerId;
}

export function isRenderAvailable(): boolean {
  return !!getRenderToken();
}

/** Backward-compatible alias */
export const isVercelAvailable = isRenderAvailable;

interface RenderService {
  id: string;
  name?: string;
  serviceDetails?: { url?: string };
}

interface RenderDeploy {
  id?: string;
  status?: string;
  createdAt?: string;
  finishedAt?: string;
}

function sanitizeServiceName(name: string | undefined, projectId: string): string {
  const base = (name || `ai-app-${projectId.slice(0, 8)}`)
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  const safe = base || `ai-app-${projectId.slice(0, 8)}`;
  return safe.endsWith("-app") ? safe : safe;
}

/** Add the minimum files Render needs when the generated project is incomplete. */
function ensureDeployableFiles(
  files: FileMap,
  serviceName: string,
): FileMap {
  const out: FileMap = { ...files };

  if (!out["package.json"]) {
    out["package.json"] = JSON.stringify(
      {
        name: serviceName,
        version: "1.0.0",
        private: true,
        scripts: {
          dev: "next dev",
          build: "next build",
          start: "next start",
        },
        engines: { node: "22.x" },
        dependencies: {
          next: "latest",
          react: "latest",
          "react-dom": "latest",
        },
        devDependencies: {
          typescript: "latest",
          "@types/node": "latest",
          "@types/react": "latest",
          "@types/react-dom": "latest",
        },
      },
      null,
      2,
    );
  }

  if (!out["next.config.js"] && !out["next.config.ts"] && !out["next.config.mjs"]) {
    out["next.config.js"] = `/** @type {import('next').NextConfig} */
const nextConfig = {}
module.exports = nextConfig
`;
  }

  return out;
}

/**
 * Create (or update) a Render web service from the project files.
 *
 * Render deploys from Git, so the files are first synced to a GitHub repo.
 * Then the service is created (or reused) and a deploy is triggered.
 */
export async function createRenderDeploy(
  projectId: string,
  files: FileMap,
  name?: string,
  env: Record<string, string> = {},
): Promise<RenderDeployResult> {
  const token = getRenderToken();
  if (!token) {
    return {
      success: false,
      error: "Render token not configured. Set RENDER_API_KEY environment variable.",
    };
  }

  try {
    const serviceName = sanitizeServiceName(name, projectId);
    const deployFiles = ensureDeployableFiles(files, serviceName);

    // Resolve the GitHub repo to deploy from.
    let repoUrl = "";
    let branch = "main";
    const configuredRepo = env.GITHUB_REPO?.trim();

    if (configuredRepo) {
      repoUrl = configuredRepo.startsWith("http")
        ? configuredRepo
        : `https://github.com/${configuredRepo.replace(/^\/+/, "").replace(/\.git$/, "")}`;
    } else {
      const sync = await syncFilesToGitHubRepo(
        serviceName,
        deployFiles,
        name || "Generated by Sovereign Forge",
      );
      if (!sync.success) {
        return {
          success: false,
          error: sync.error || "Failed to sync project files to GitHub for Render deployment.",
        };
      }
      repoUrl = sync.repoUrl;
      branch = sync.branch;
    }

    const ownerId = await getRenderOwnerId(token);

    // Reuse an existing service with the same name in this workspace.
    let service: RenderService | null = null;
    const lookup = await renderFetch(
      `/services?ownerId=${encodeURIComponent(ownerId)}&name=${encodeURIComponent(serviceName)}&limit=20`,
      token,
    );
    if (lookup.ok) {
      const raw = (await lookup.json()) as Array<RenderService | { service?: RenderService }>;
      const list = Array.isArray(raw) ? raw : [];
      const match = list.find((item) => {
        const svc = "service" in item && item.service ? item.service : (item as RenderService);
        return svc?.name?.toLowerCase() === serviceName.toLowerCase();
      });
      if (match) {
        service = "service" in match && match.service ? match.service : (match as RenderService);
      }
    }

    let deployId: string | undefined;

    if (!service) {
      const envVars = [
        { key: "NODE_ENV", value: "production" },
        ...Object.entries(env)
          .filter(([key]) => key !== "GITHUB_REPO")
          .map(([key, value]) => ({ key, value })),
      ];

      const createResponse = await renderFetch("/services", token, {
        method: "POST",
        body: JSON.stringify({
          type: "web_service",
          name: serviceName,
          ownerId,
          repo: repoUrl,
          branch,
          autoDeployTrigger: "off",
          envVars,
          serviceDetails: {
            runtime: "node",
            plan: process.env.RENDER_PLAN || "free",
            region: process.env.RENDER_REGION || "oregon",
            envSpecificDetails: {
              buildCommand: "npm install && npm run build",
              startCommand: "npm start",
            },
            healthCheckPath: "/",
          },
        }),
      });

      if (!createResponse.ok) {
        const text = await createResponse.text().catch(() => "");
        throw new RenderError(
          `Render service create failed (${createResponse.status}): ${text.slice(0, 400)}`,
          createResponse.status,
        );
      }

      const created = (await createResponse.json()) as {
        service?: RenderService;
        deployId?: string;
      };
      service = created.service || null;
      deployId = created.deployId;
      if (!service?.id) {
        throw new RenderError("Render did not return a service ID");
      }
    } else {
      const deployResponse = await renderFetch(`/services/${service.id}/deploys`, token, {
        method: "POST",
        body: JSON.stringify({ clearCache: "do_not_clear" }),
      });
      if (!deployResponse.ok) {
        const text = await deployResponse.text().catch(() => "");
        throw new RenderError(
          `Render deploy trigger failed (${deployResponse.status}): ${text.slice(0, 400)}`,
          deployResponse.status,
        );
      }
      const deploy = (await deployResponse.json()) as RenderDeploy;
      deployId = deploy.id;
    }

    const url = service.serviceDetails?.url || `https://${serviceName}.onrender.com`;
    const deploymentId = deployId ? `${service.id}:${deployId}` : `${service.id}:`;

    return {
      success: true,
      deployment: {
        id: deploymentId,
        url,
        status: deployId ? "pending" : "building",
        createdAt: new Date().toISOString(),
      },
    };
  } catch (err: unknown) {
    console.error("Render deployment error:", err);
    return {
      success: false,
      error: `Deployment failed: ${err instanceof Error ? err.message : "Unknown error"}`,
    };
  }
}

/**
 * Get deployment status from Render.
 * deploymentId format: "<serviceId>:<deployId>"
 */
export async function getDeploymentStatus(deploymentId: string): Promise<DeploymentInfo | null> {
  const token = getRenderToken();
  if (!token) return null;

  const [serviceId, deployId] = deploymentId.split(":");
  if (!serviceId || !deployId) return null;

  try {
    const response = await renderFetch(`/services/${serviceId}/deploys/${deployId}`, token);
    if (!response.ok) return null;

    const deploy = (await response.json()) as RenderDeploy;

    let url = "";
    try {
      const serviceRes = await renderFetch(`/services/${serviceId}`, token);
      if (serviceRes.ok) {
        const service = (await serviceRes.json()) as RenderService;
        url = service.serviceDetails?.url || "";
      }
    } catch {
      // URL is optional
    }

    return {
      id: deploymentId,
      url,
      status: mapRenderStatus(deploy.status || ""),
      createdAt: deploy.createdAt || new Date().toISOString(),
      updatedAt: deploy.finishedAt || new Date().toISOString(),
    };
  } catch (error) {
    console.error("Failed to get deployment status:", error);
    return null;
  }
}

/** Map Render deploy status to our status type */
export function mapRenderStatus(status: string): DeploymentStatus {
  switch (status) {
    case "created":
    case "queued":
      return "pending";
    case "build_in_progress":
    case "update_in_progress":
    case "pre_deploy_in_progress":
      return "building";
    case "live":
      return "ready";
    case "build_failed":
    case "update_failed":
    case "pre_deploy_failed":
      return "error";
    case "canceled":
    case "deactivated":
      return "cancelled";
    default:
      return "pending";
  }
}

/**
 * Delete a Render service (used when removing a deployment).
 */
export async function deleteDeployment(deploymentId: string): Promise<boolean> {
  const token = getRenderToken();
  if (!token) return false;

  const [serviceId] = deploymentId.split(":");
  if (!serviceId) return false;

  try {
    const response = await renderFetch(`/services/${serviceId}`, token, { method: "DELETE" });
    return response.ok;
  } catch (error) {
    console.error("Failed to delete deployment:", error);
    return false;
  }
}
