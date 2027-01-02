import { NextRequest, NextResponse } from "next/server";
import { requireAuth, isAuthError } from "@/lib/api-auth";
import { loadManifestation } from "@/lib/manifest/store";
import { userCanAccessOrg } from "@/lib/manifest/org-access";
import { resolvePublicBaseUrl } from "@/lib/manifest/chain";
import { runManifestMaintenance } from "@/lib/manifest/maintenance";
import {
  isCancelledState,
  readCheckpoints,
  readPending,
  readStageTimings,
  resolveResumeStage,
} from "@/lib/manifest/lifecycle";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 10;

export async function GET(request: NextRequest) {
  const authResult = await requireAuth();
  if (isAuthError(authResult)) return authResult;

  const id = new URL(request.url).searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });

  // Resume stalled jobs from their failed stage and re-dispatch queued stages.
  const baseUrl = resolvePublicBaseUrl(new URL(request.url).origin);
  await runManifestMaintenance(baseUrl).catch((err) => {
    console.warn("[manifest/status] maintenance failed:", err);
  });

  const row = await loadManifestation(id);
  if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const userId = (authResult as { user?: { id?: string } }).user?.id;
  // Mirror the SELECT RLS policy on manifestations: the authenticated user must
  // be the creator, an org member, or the org owner. loadManifestation uses the
  // service role (bypasses RLS) so this check is the sole gate.
  const isCreator = Boolean(row.user_id && userId && row.user_id === userId);
  let isOrgPeer = false;
  if (!isCreator && row.org_id && userId) {
    isOrgPeer = await userCanAccessOrg(userId, row.org_id);
  }
  if (!isCreator && !isOrgPeer) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const state = (row.state ?? {}) as Record<string, unknown>;
  const files = (state.files ?? null) as Record<string, string> | null;
  const spec = state.spec as { name?: string; features?: string[] } | undefined;
  const cancelled = isCancelledState(state);
  const failedStage = resolveResumeStage(state, row.current_stage);
  const resumable = row.status === "error" && !cancelled && Boolean(failedStage);

  return NextResponse.json({
    id: row.id,
    status: row.status,
    current_stage: row.current_stage,
    logs: row.logs,
    project_id: row.project_id,
    result: row.result,
    error: row.error,
    updated_at: row.updated_at,
    files: files ?? undefined,
    spec: spec ? { name: spec.name, featureCount: spec.features?.length } : undefined,
    cancelled,
    resumable,
    failed_stage: resumable ? failedStage : null,
    checkpoints: readCheckpoints(state),
    stage_timings: readStageTimings(state),
    pending_stage: readPending(state),
  });
}
