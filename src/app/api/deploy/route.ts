export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { isRenderAvailable } from "@/lib/agent";
import { listProjects, loadProjectById, saveProjectRecord } from "@/lib/project-store";
import { createRenderDeploy, getDeploymentStatus } from "@/lib/deploy";
import { z } from "zod";
import { requireAuth, isAuthError } from "@/lib/api-auth";

export const runtime = "nodejs";
export const maxDuration = 280;

const deployRequestSchema = z.object({
  projectId: z.string().uuid("Invalid project ID"),
});

/**
 * POST /api/deploy
 * Deploy a project to Render
 */
export async function POST(request: NextRequest): Promise<Response> {
  try {
    // SECURITY FIX: Enforce authentication before any deployment action
    const authResult = await requireAuth();
    if (isAuthError(authResult)) return authResult;

    const body = await request.json();
    const parsed = deployRequestSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: "Validation failed", issues: parsed.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    const { projectId } = parsed.data;

    if (!isRenderAvailable()) {
      return NextResponse.json(
        { error: "Render integration not configured. Set RENDER_API_KEY environment variable." },
        { status: 503 }
      );
    }

    const project = await loadProjectById(projectId, authResult.user.id);

    if (!project) {
      return NextResponse.json(
        { error: "Project not found" },
        { status: 404 }
      );
    }

    // Extract owner/repo from URL if it's a URL
    let githubRepo = project.githubRepo || "";
    if (githubRepo.startsWith("http")) {
      try {
        const url = new URL(githubRepo);
        githubRepo = url.pathname.slice(1);
        if (githubRepo.endsWith("/")) githubRepo = githubRepo.slice(0, -1);
      } catch {
        // Fallback to raw string
      }
    }

    // Create Render deployment (syncs files to GitHub first)
    const result = await createRenderDeploy(
      projectId,
      project.files,
      project.name || project.description?.slice(0, 50),
      {
        GITHUB_REPO: githubRepo,
      }
    );

    if (!result.success) {
      return NextResponse.json(
        { error: result.error || "Deployment failed" },
        { status: 500 }
      );
    }

    if (result.deployment) {
      await saveProjectRecord({ ...project, deployment: result.deployment });
    }

    return NextResponse.json({
      success: true,
      deployment: result.deployment
    });
  } catch (error) {
    console.error("Deployment error:", error);
    return NextResponse.json(
      { error: "Deployment failed" },
      { status: 500 }
    );
  }
}

/**
 * GET /api/deploy?deploymentId=xxx
 * Get deployment status
 */
export async function GET(request: NextRequest): Promise<Response> {
  try {
    // SECURITY FIX: Enforce authentication for deployment status check
    const authResult = await requireAuth();
    if (isAuthError(authResult)) return authResult;

    const { searchParams } = new URL(request.url);
    const deploymentId = searchParams.get("deploymentId");

    if (!deploymentId) {
      return NextResponse.json(
        { error: "deploymentId query parameter is required" },
        { status: 400 }
      );
    }

    if (!isRenderAvailable()) {
      return NextResponse.json(
        { error: "Render integration not configured" },
        { status: 503 }
      );
    }

    const projects = await listProjects(authResult.user.id);
    const ownedProject = projects.find((project) => project.deployment?.id === deploymentId);
    if (!ownedProject) {
      return NextResponse.json(
        { error: "Deployment not found" },
        { status: 404 }
      );
    }

    const deployment = await getDeploymentStatus(deploymentId);

    if (!deployment) {
      return NextResponse.json(
        { error: "Deployment not found" },
        { status: 404 }
      );
    }

    return NextResponse.json({ deployment });
  } catch (error) {
    console.error("Failed to get deployment status:", error);
    return NextResponse.json(
      { error: "Failed to get deployment status" },
      { status: 500 }
    );
  }
}
