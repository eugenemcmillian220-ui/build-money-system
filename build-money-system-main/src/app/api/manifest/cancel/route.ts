import { NextRequest, NextResponse } from "next/server";
import { requireAuth, isAuthError } from "@/lib/api-auth";
import { rateLimit } from "@/lib/rate-limit";
import { cancelManifestation, loadManifestation } from "@/lib/manifest/store";
import { userCanAccessOrg } from "@/lib/manifest/org-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** Cancel a pending or running job and refund its reserved credits. */
export async function POST(request: NextRequest) {
  const authResult = await requireAuth();
  if (isAuthError(authResult)) return authResult;

  const userId = (authResult as { user?: { id?: string } }).user?.id;
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { success } = await rateLimit(`manifest:cancel:${userId}`, 20, 60000);
  if (!success) return NextResponse.json({ error: "Too many cancel requests." }, { status: 429 });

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

  try {
    const result = await cancelManifestation(jobId, "Cancelled by user.");
    return NextResponse.json({
      ok: true,
      jobId,
      status: "cancelled",
      alreadyStopped: result.alreadyStopped,
      refunded: result.refunded,
    });
  } catch (err) {
    const message = (err as Error).message;
    const status = message.includes("already complete")
      ? 409
      : message.includes("not found")
        ? 404
        : 500;
    return NextResponse.json({ error: message }, { status });
  }
}
