export const dynamic = "force-dynamic";
import { requireAuth, isAuthError } from "@/lib/api-auth";
import { NextRequest, NextResponse } from "next/server";
import { isGitHubAvailable, sanitizeGitHubError } from "@/lib/github";
import { createGithubExportJob, queueGithubExportJob } from "@/lib/github-jobs";
import { loadProjectById } from "@/lib/project-store";
import { z } from "zod";


export const runtime = "nodejs";
export const maxDuration = 280;

const githubExportSchema = z.object({
  projectId: z.string().uuid("Invalid project ID"),
  repoName: z.string()
    .min(1, "Repository name is required")
    .max(100, "Repository name too long")
    .regex(/^[a-zA-Z0-9._-]+$/, "Repository name contains invalid characters"),
});

/**
 * POST /api/github
 * Queue a project export to GitHub and return at once.
 */
export async function POST(request: NextRequest): Promise<Response> {
  const authResult = await requireAuth();
  if (isAuthError(authResult)) return authResult;

  try {
    const body = await request.json();
    const parsed = githubExportSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: "Validation failed", issues: parsed.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    const { projectId, repoName } = parsed.data;

    if (!isGitHubAvailable()) {
      return NextResponse.json(
        { error: "GitHub integration not configured." },
        { status: 503 }
      );
    }

    const project = await loadProjectById(projectId);
    if (!project) {
      return NextResponse.json(
        { error: "Project not found" },
        { status: 404 }
      );
    }

    const job = await createGithubExportJob({
      userId: authResult.user.id,
      projectId,
      repoName,
    });
    queueGithubExportJob(job.id);

    return NextResponse.json(
      {
        success: true,
        queued: true,
        jobId: job.id,
        statusUrl: `/api/github/status/${job.id}`,
      },
      { status: 202 }
    );
  } catch (error) {
    const safeMessage = sanitizeGitHubError(error instanceof Error ? error.message : "Unknown error");
    console.error("GitHub export error:", safeMessage);

    if (error instanceof Error && error.message.includes("already exists")) {
      return NextResponse.json(
        { error: "Repository already exists" },
        { status: 409 }
      );
    }

    return NextResponse.json(
      { error: "GitHub export failed" },
      { status: 500 }
    );
  }
}

/**
 * GET /api/github
 * Check GitHub integration status
 */
export async function GET(): Promise<Response> {
  return NextResponse.json({
    available: isGitHubAvailable(),
    message: isGitHubAvailable() 
      ? "GitHub integration is configured" 
      : "GitHub integration not configured.",
  });
}
