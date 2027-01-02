import "server-only";
import { after } from "next/server";
import { withStageTimeout } from "@/lib/pipeline-timeout";
import { nextStage, type StageName } from "./stages-order";
import { StagePausedError } from "./lifecycle";
import { handleStageFailure } from "./failures";
import {
  appendLog,
  claimStageDispatch,
  markPaused,
  setPendingStage,
} from "./store";

/**
 * Timeout when dispatching a stage trigger to the external worker.
 *
 * The Railway `/run-manifest` endpoint waits for the downstream
 * `/api/manifest/worker` callback before returning 202, so a tiny timeout here
 * causes false failures and fallback execution in-app.
 */
function stageTimeoutMs(): number {
  return Number(process.env.MANIFEST_STAGE_TIMEOUT_MS ?? 310_000);
}
function stageMaxRetries(): number {
  const parsed = parseInt(process.env.MANIFEST_STAGE_MAX_RETRIES ?? "3", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 3;
}
function stageRetryBaseMs(): number {
  const parsed = parseInt(process.env.MANIFEST_STAGE_RETRY_BASE_MS ?? "500", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 500;
}

/** How long a queued stage waits before the sweeper re-dispatches it. */
function dispatchGraceMs(): number {
  const parsed = parseInt(process.env.MANIFEST_DISPATCH_GRACE_MS ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 30_000;
}

function getWorkerBaseUrl(): string | null {
  const configured =
    process.env.RENDER_WORKER_URL ||
    process.env.WORKER_BASE_URL ||
    process.env.RENDER_BACKEND_URL ||
    process.env.RAILWAY_BACKEND_URL ||
    process.env.RAILWAY_PUBLIC_DOMAIN;
  if (!configured) return null;

  const trimmed = configured.trim().replace(/\/+$/, "");
  if (!trimmed) return null;

  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

/**
 * Public base URL used for stage callbacks and chaining. On Render the request
 * origin seen inside the app is the private localhost port, which the worker
 * cannot reach. Prefer the configured public site URL.
 */
export function resolvePublicBaseUrl(fallbackOrigin: string): string {
  const configured =
    process.env.NEXT_PUBLIC_SITE_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    (process.env.RENDER_EXTERNAL_HOSTNAME ? `https://${process.env.RENDER_EXTERNAL_HOSTNAME}` : "");
  const trimmed = configured.trim().replace(/\/+$/, "");
  if (trimmed && !/^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(trimmed)) {
    return trimmed;
  }
  return fallbackOrigin.replace(/\/+$/, "");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

async function runStageDirectly(stage: StageName, jobId: string, baseUrl: string): Promise<void> {
  const stages = await import("./stages");

  const RUNNERS: Record<StageName, (id: string, base: string) => Promise<void>> = {
    "intent-classify": stages.runIntentClassifyStage,
    "intent-scout": stages.runIntentScoutStage,
    "intent-architect": stages.runIntentArchitectStage,
    intent: stages.runIntentStage,
    generate: stages.runGenerateStage,
    "generate-plan": stages.runGeneratePlanStage,
    "plan-outline": stages.runPlanOutlineStage,
    "plan-details": stages.runPlanDetailsStage,
    "generate-build-code": stages.runGenerateBuildCodeStage,
    "generate-build-fix": stages.runGenerateBuildFixStage,
    "generate-build": stages.runGenerateBuildStage,
    "polish-analyze": stages.runPolishAnalyzeStage,
    "polish-launch": stages.runPolishLaunchStage,
    polish: stages.runPolishStage,
    "polish-parallel": stages.runPolishParallelStage,
    "verify-build": stages.runVerifyBuildStage,
    persist: stages.runPersistStage,
  };

  const runner = RUNNERS[stage];
  if (!runner) {
    console.warn(`[manifest/chain] unknown stage "${stage}" for job ${jobId}`);
    return;
  }

  await runner(jobId, baseUrl);

  const next = nextStage[stage];
  if (next) {
    triggerStage(baseUrl, next, jobId);
  }
}

class DispatchError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "DispatchError";
  }
}

/** Fetch the worker and turn transient HTTP responses into errors so the retry loop runs. */
async function dispatchWithRetryableErrors(
  baseUrl: string,
  stage: StageName,
  jobId: string,
  workerSecret: string,
): Promise<Response> {
  const res = await dispatchStageFetch(baseUrl, stage, jobId, workerSecret);
  if (res.status === 408 || res.status === 429 || res.status >= 500) {
    const body = await res.text().catch(() => "");
    throw new DispatchError(res.status, body || `HTTP ${res.status}`);
  }
  return res;
}

async function dispatchStageFetch(baseUrl: string, stage: StageName, jobId: string, workerSecret: string): Promise<Response> {
  const workerBaseUrl = getWorkerBaseUrl();

  if (workerBaseUrl) {
    return fetch(`${workerBaseUrl}/run-manifest`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Worker-Secret": workerSecret,
        "Idempotency-Key": `${jobId}:${stage}`,
      },
      body: JSON.stringify({ baseUrl, jobId, stage }),
    });
  }

  return fetch(`${baseUrl}/api/manifest/worker?stage=${stage}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Worker-Secret": workerSecret,
    },
    body: JSON.stringify({ jobId }),
  });
}

/**
 * Inline fallback is off in production by default. Heavy stages must not run
 * inside the web instance's `after()` hook, where a restart kills them. Set
 * MANIFEST_INLINE_FALLBACK=true only to opt back in for an emergency.
 */
function inlineFallbackEnabled(): boolean {
  return process.env.MANIFEST_INLINE_FALLBACK === "true";
}

async function runStageDirectlyGuarded(stage: StageName, jobId: string, baseUrl: string): Promise<void> {
  try {
    await runStageDirectly(stage, jobId, baseUrl);
  } catch (err) {
    if (err instanceof StagePausedError) {
      if (err.retryDelayMs > 0) {
        await sleep(err.retryDelayMs);
        await runTrigger(baseUrl, stage, jobId);
      }
      return;
    }
    console.error(`[manifest/chain] direct runner ${stage} failed for job ${jobId}:`, err);
    const paused = await handleStageFailure(jobId, stage, err);
    if (paused.retryDelayMs > 0) {
      await sleep(paused.retryDelayMs);
      await runTrigger(baseUrl, stage, jobId);
    }
  }
}

async function handleDispatchFailure(
  baseUrl: string,
  stage: StageName,
  jobId: string,
  status: number,
  message: string,
  attempts: number,
): Promise<void> {
  if (inlineFallbackEnabled()) {
    console.info(`[manifest/chain] inline fallback for stage ${stage} (job ${jobId})`);
    await appendLog(jobId, "warn", `Worker unavailable for stage "${stage}"; running it inline as configured.`);
    await runStageDirectlyGuarded(stage, jobId, baseUrl);
    return;
  }

  // Configuration and auth errors will not heal by retrying. Pause the job
  // without refunding so it can resume after the config is fixed.
  const permanent = status >= 400 && status < 500 && status !== 408 && status !== 429;
  if (permanent) {
    await markPaused(
      jobId,
      stage,
      `Worker rejected stage "${stage}" with HTTP ${status}: ${message.slice(0, 200)}. Fix the worker configuration, then resume the job.`,
    );
    return;
  }

  // Keep the stage queued in the database. The dispatcher sweep re-sends it even
  // if this web instance dies before the next attempt.
  await setPendingStage(jobId, stage, new Date(Date.now() + dispatchGraceMs()).toISOString(), attempts);
  await appendLog(
    jobId,
    "warn",
    `Worker dispatch for stage "${stage}" failed (${message.slice(0, 200)}). Stage stays queued for retry. Credits are kept.`,
  );
}

async function runTrigger(
  baseUrl: string,
  stage: StageName,
  jobId: string,
  alreadyClaimed: boolean = false,
): Promise<void> {
  if (process.env.NODE_ENV !== "production") {
    await runStageDirectlyGuarded(stage, jobId, baseUrl);
    return;
  }

  const workerSecret = process.env.WORKER_SHARED_SECRET || process.env.RAILWAY_INTERNAL_SECRET;
  if (!workerSecret) {
    console.error(`[manifest/chain] WORKER_SHARED_SECRET or RAILWAY_INTERNAL_SECRET is not set — stage "${stage}" for job ${jobId} will not run in production!`);
    await appendLog(jobId, "error", `Pipeline trigger failed at "${stage}": WORKER_SHARED_SECRET is not configured.`);
    await markPaused(
      jobId,
      stage,
      `Pipeline trigger failed at "${stage}": WORKER_SHARED_SECRET is not configured in production.`,
    );
    return;
  }

  // Dispatcher ownership: only one caller may send this stage. The claim is a
  // single row-locked SQL function, so overlapping timers and status polls
  // cannot both dispatch.
  let dispatchAttempts = 1;
  if (!alreadyClaimed) {
    try {
      const claim = await claimStageDispatch(jobId, stage, {
        requireDue: false,
        graceMs: dispatchGraceMs(),
      });
      if (!claim.claimed) {
        console.info(
          `[manifest/chain] skipping dispatch for stage ${stage} (job ${jobId}): ${claim.reason ?? "already claimed"}`,
        );
        return;
      }
      dispatchAttempts = Math.max(claim.attempts, 1);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[manifest/chain] could not claim dispatch lock for stage ${stage} (job ${jobId}):`, err);
      await appendLog(jobId, "error", `Could not claim the dispatcher lock for stage "${stage}": ${message}`).catch(() => {});
      return;
    }
  }

  const workerBaseUrl = getWorkerBaseUrl();
  if (workerBaseUrl) {
    console.info(`[manifest/chain] dispatching ${stage} for job ${jobId} to Render worker ${workerBaseUrl}`);
  }

  try {
    const res = await withStageTimeout(
      () => dispatchWithRetryableErrors(baseUrl, stage, jobId, workerSecret),
      {
        stage: `triggerStage-${stage}`,
        budgetMs: stageTimeoutMs(),
        maxRetries: stageMaxRetries(),
        retryBaseMs: stageRetryBaseMs(),
        onAttempt: (attempt, err) => {
          if (err) {
            console.warn(`[manifest/chain] triggerStage-${stage} attempt ${attempt} failed: ${err.message}`);
            void appendLog(
              jobId,
              "warn",
              `Dispatch attempt ${attempt - 1} for stage "${stage}" failed: ${err.message}; retrying.`,
            ).catch(() => {});
          }
        },
      },
    );

    if (res.ok) return;

    const errorBody = await res.text().catch(() => "No error body");
    console.error(
      `[manifest/chain] trigger ${stage} returned HTTP ${res.status} for job ${jobId}. Body: ${errorBody}`,
    );
    await appendLog(
      jobId,
      "error",
      `Worker dispatch for stage "${stage}" returned HTTP ${res.status}: ${errorBody.slice(0, 300)}`,
    );
    await handleDispatchFailure(baseUrl, stage, jobId, res.status, errorBody, dispatchAttempts);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status = err instanceof DispatchError ? err.status : 0;
    console.error(`[manifest/chain] trigger ${stage} failed for job ${jobId}:`, err);
    await appendLog(jobId, "error", `Worker dispatch for stage "${stage}" failed: ${message}`);
    await handleDispatchFailure(baseUrl, stage, jobId, status, message, dispatchAttempts);
  }
}

/**
 * Queue and dispatch a stage. Uses Next.js `after()` so the outbound fetch
 * survives after the response is sent. In development it runs the stage
 * directly. In production it dispatches to the worker; when dispatch fails the
 * stage stays marked pending in the database and the sweeper retries it.
 */
export function triggerStage(
  baseUrl: string,
  stage: StageName,
  jobId: string,
): void {
  after(async () => {
    await runTrigger(baseUrl, stage, jobId);
  });
}

/**
 * Dispatch a stage whose dispatcher lock is already held by the caller (for
 * example the pending sweep or stale reaper). Skips the claim step so the
 * atomic claim is not attempted twice.
 */
export function dispatchClaimedStage(
  baseUrl: string,
  stage: StageName,
  jobId: string,
): void {
  after(async () => {
    await runTrigger(baseUrl, stage, jobId, true);
  });
}

/** Dispatch a stage after a delay. Used for auto-resume backoff. */
export function scheduleStage(
  baseUrl: string,
  stage: StageName,
  jobId: string,
  delayMs: number,
): void {
  after(async () => {
    if (delayMs > 0) await sleep(delayMs);
    await runTrigger(baseUrl, stage, jobId);
  });
}
