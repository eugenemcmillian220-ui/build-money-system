export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { requireAuth, isAuthError } from "@/lib/api-auth";
import { getSwarmBuildJob } from "@/lib/swarm-jobs";

export const runtime = "nodejs";

interface RouteParams {
  params: Promise<{ jobId: string }>;
}

/**
 * GET /api/swarm/status/[jobId]
 * Check the status of a queued swarm build.
 */
export async function GET(
  request: NextRequest,
  { params }: RouteParams
): Promise<Response> {
  const authResult = await requireAuth();
  if (isAuthError(authResult)) return authResult;

  try {
    const { jobId } = await params;
    const job = await getSwarmBuildJob(jobId);

    if (!job) {
      return NextResponse.json({ error: "Job not found" }, { status: 404 });
    }
    if (job.user_id !== authResult.user.id) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    return NextResponse.json({
      jobId: job.id,
      status: job.status,
      projectId: job.project_id,
      files: job.files,
      tasks: job.tasks,
      error: job.error,
      createdAt: job.created_at,
      updatedAt: job.updated_at,
    });
  } catch (error) {
    console.error("Failed to load swarm build job:", error);
    return NextResponse.json(
      { error: "Failed to load swarm build job" },
      { status: 500 }
    );
  }
}
