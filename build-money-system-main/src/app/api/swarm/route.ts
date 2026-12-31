export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { requireAuth, isAuthError } from "@/lib/api-auth";
import { createSwarmBuildJob, queueSwarmBuildJob } from "@/lib/swarm-jobs";
import { z } from "zod";

export const runtime = "nodejs";

const swarmRequestSchema = z.object({
  prompt: z.string().min(1, "A prompt string is required"),
  projectId: z.string().min(1, "A projectId string is required"),
  webhookUrl: z
    .string()
    .url("Invalid webhook URL")
    .refine((url) => {
      const protocol = new URL(url).protocol;
      return protocol === "https:" || protocol === "http:";
    }, "Webhook URL must use http or https")
    .optional(),
});

/**
 * POST /api/swarm
 * Queue a swarm build and return at once.
 */
export async function POST(req: NextRequest): Promise<Response> {
  const authResult = await requireAuth();
  if (isAuthError(authResult)) return authResult;

  try {
    const body = await req.json();
    const parsed = swarmRequestSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: "Validation failed", issues: parsed.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    const { prompt, projectId, webhookUrl } = parsed.data;
    const job = await createSwarmBuildJob({
      userId: authResult.user.id,
      projectId,
      prompt,
      webhookUrl,
    });
    queueSwarmBuildJob(job.id);

    return NextResponse.json(
      {
        success: true,
        queued: true,
        jobId: job.id,
        statusUrl: `/api/swarm/status/${job.id}`,
      },
      { status: 202 }
    );
  } catch (error) {
    console.error("Swarm Error:", error);
    return NextResponse.json(
      { error: "Swarm build failed to queue" },
      { status: 500 }
    );
  }
}
