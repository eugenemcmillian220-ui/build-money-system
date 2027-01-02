import { NextRequest, NextResponse } from "next/server";
import {
  runIntentClassifyStage,
  runIntentScoutStage,
  runIntentArchitectStage,
  runIntentStage,
  runGenerateStage,
  runGeneratePlanStage,
  runPlanOutlineStage,
  runPlanDetailsStage,
  runGenerateBuildCodeStage,
  runGenerateBuildFixStage,
  runGenerateBuildStage,
  runPolishAnalyzeStage,
  runPolishLaunchStage,
  runPolishStage,
  runPolishParallelStage,
  runVerifyBuildStage,
  runPersistStage,
} from "@/lib/manifest/stages";
import { nextStage, type StageName } from "@/lib/manifest/stages-order";
import { resolvePublicBaseUrl, scheduleStage, triggerStage } from "@/lib/manifest/chain";
import { StagePausedError } from "@/lib/manifest/lifecycle";
import { handleStageFailure } from "@/lib/manifest/failures";
import {
  heartbeat,
  isJobCancelled,
  releaseStage,
  saveStageCheckpoint,
  tryClaimStage,
} from "@/lib/manifest/store";
import * as Sentry from "@sentry/nextjs";

export const dynamic = "force-dynamic";
// Render web services allow long-running requests. Give AI codegen stages
// enough time to finish and persist before the worker callback times out.
export const maxDuration = 300;

const parsedHeartbeat = Number(process.env.MANIFEST_HEARTBEAT_MS ?? 30_000);
const HEARTBEAT_INTERVAL_MS = Number.isFinite(parsedHeartbeat) && parsedHeartbeat >= 1000 ? parsedHeartbeat : 30_000;

const RUNNERS: Record<StageName, (id: string, baseUrl: string) => Promise<void>> = {
  "intent-classify": runIntentClassifyStage,
  "intent-scout": runIntentScoutStage,
  "intent-architect": runIntentArchitectStage,
  intent: runIntentStage,
  generate: runGenerateStage,
  "generate-plan": runGeneratePlanStage,
  "plan-outline": runPlanOutlineStage,
  "plan-details": runPlanDetailsStage,
  "generate-build-code": runGenerateBuildCodeStage,
  "generate-build-fix": runGenerateBuildFixStage,
  "generate-build": runGenerateBuildStage,
  "polish-analyze": runPolishAnalyzeStage,
  "polish-launch": runPolishLaunchStage,
  polish: runPolishStage,
  "polish-parallel": runPolishParallelStage,
  "verify-build": runVerifyBuildStage,
  persist: runPersistStage,
};

export async function POST(request: NextRequest) {
  const secret = request.headers.get("x-worker-secret");
  const expected = process.env.WORKER_SHARED_SECRET || process.env.RENDER_INTERNAL_SECRET || process.env.RAILWAY_INTERNAL_SECRET;
  if (!expected) {
    const msg = "[manifest/worker] WORKER_SHARED_SECRET env var is not set. All worker calls will be rejected.";
    console.error(msg);
    Sentry.captureMessage(msg, "error");
    return NextResponse.json({ error: "Worker misconfigured: missing secret" }, { status: 503 });
  }
  if (secret !== expected) {
    console.warn(`[manifest/worker] Unauthorized attempt with secret: ${secret?.slice(0, 3)}...`);
    return NextResponse.json({ error: "Forbidden: invalid secret" }, { status: 403 });
  }

  const body = await request.json().catch(() => ({}));
  const stage = (new URL(request.url).searchParams.get("stage") || (body as { stage?: string }).stage) as StageName | null;
  if (!stage || !(stage in RUNNERS)) {
    return NextResponse.json({ error: "Unknown stage" }, { status: 400 });
  }

  const jobId = (body as { jobId?: string }).jobId;
  if (!jobId) return NextResponse.json({ error: "jobId required" }, { status: 400 });

  const baseUrl = resolvePublicBaseUrl(new URL(request.url).origin);

  // One atomic claim handles missing, cancelled/complete/paused, active runner,
  // and ownership. It also clears the pending and dispatch markers.
  const claim = await tryClaimStage(jobId, stage);
  if (claim === "missing") return NextResponse.json({ error: "Job not found" }, { status: 404 });
  if (claim === "cancelled") return NextResponse.json({ ok: true, stage, cancelled: true, next: null });
  if (claim === "duplicate") {
    return NextResponse.json({ ok: true, stage, deduped: true, next: null });
  }

  const hb = setInterval(() => {
    void heartbeat(jobId).catch(() => {});
  }, HEARTBEAT_INTERVAL_MS);
  if (typeof hb.unref === "function") hb.unref();

  const startedAt = Date.now();
  try {
    await RUNNERS[stage](jobId, baseUrl);

    if (await isJobCancelled(jobId)) {
      await releaseStage(jobId, stage).catch(() => {});
      return NextResponse.json({ ok: true, stage, cancelled: true, next: null });
    }

    await saveStageCheckpoint(jobId, stage, Date.now() - startedAt);
    await releaseStage(jobId, stage).catch(() => {});

    const next = nextStage[stage];
    if (next) {
      triggerStage(baseUrl, next, jobId);
    }

    return NextResponse.json({ ok: true, stage, next });
  } catch (err) {
    await releaseStage(jobId, stage).catch(() => {});

    let paused: StagePausedError;
    if (err instanceof StagePausedError) {
      paused = err;
    } else {
      console.error(`[manifest/worker] ${stage} failed:`, err);
      Sentry.captureException(err, {
        extra: { stage, jobId, baseUrl },
        tags: { pipeline_stage: stage },
      });
      paused = await handleStageFailure(jobId, stage, err);
    }

    if (paused.retryDelayMs > 0) {
      scheduleStage(baseUrl, stage, jobId, paused.retryDelayMs);
    }

    // Return 200 so the chain does not treat a paused stage as a dispatch
    // failure and trigger a duplicate run. The retry is scheduled above.
    return NextResponse.json({
      ok: true,
      stage,
      paused: true,
      next: null,
      action: paused.action,
      retryScheduled: paused.retryDelayMs > 0 ? new Date(Date.now() + paused.retryDelayMs).toISOString() : null,
      error: paused.message,
    });
  } finally {
    clearInterval(hb);
  }
}
