import { NextRequest, NextResponse } from "next/server";
import { requireAuth, isAuthError } from "@/lib/api-auth";
import { rateLimit } from "@/lib/rate-limit";
import { loadManifestation, resumeManifestation } from "@/lib/manifest/store";
import { resolvePublicBaseUrl, triggerStage } from "@/lib/manifest/chain";
import { userCanAccessOrg } from "@/lib/manifest/org-access";
import { isCancelledState } from "@/lib/manifest/lifecycle";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** Manually resume a paused job from its failed stage. No new charge. */
export async function POST(request: NextRequest) {
  const authResult = await requireAuth();
  if (isAuthError(authResult)) return authResult;

  const userId = (authResult as { user?: { id?: string } }).user?.id;
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { success } = await rateLimit(`manifest:resume:${userId}`, 10, 60000);
  if (!success) return NextResponse.json({ error: "Too many resume requests." }, { status: 429 });

  const body = await request.json().catch(() => ({}));
  const jobId = (body as { jobId?: string }).jobId;
  if (!jobId) return NextResponse.json({ error: "jobId required" }, { status: 400 });

  const row = await loadManifestation(jobId);
  if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const isCreator = Boolean(row.user_id && row.user_id === userId);
  const isOrgPeer = !isCreator && row.org_id ? await userCanAccessOrg(userId, row.org_id) : false;
  if (!isCreator && !isOrgPeer) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  if (row.status === "complete") {
    return NextResponse.json({ error: "Job is already complete." }, { status: 409 });
  }
  if (isCancelledState(row.state)) {
    return NextResponse.json({ error: "Job was cancelled." }, { status: 409 });
  }
  if (row.status === "running" && !row.error) {
    return NextResponse.json({ error: "Job is still running. Wait or cancel it first." }, { status: 409 });
  }

  try {
    const { stage } = await resumeManifestation(jobId);
    const baseUrl = resolvePublicBaseUrl(new URL(request.url).origin);
    triggerStage(baseUrl, stage, jobId);
    return NextResponse.json({
      ok: true,
      jobId,
      stage,
      statusUrl: `${baseUrl}/api/manifest/status?id=${jobId}`,
    });
  } catch (err) {
    const message = (err as Error).message;
    const status =
      message.includes("Nothing to resume") ||
      message.includes("already complete") ||
      message.includes("cancelled") ||
      message.includes("still running")
        ? 409
        : 500;
    return NextResponse.json({ error: message }, { status });
  }
}
