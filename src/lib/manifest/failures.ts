import "server-only";
import { logger } from "@/lib/logger";
import {
  StagePausedError,
  maxAutoResumes,
  planStageFailure,
} from "./lifecycle";
import { loadManifestation, markStageFailure } from "./store";
import type { StageName } from "./stages-order";

/**
 * Handle a failed stage: auto-resume it when the stage still has attempt
 * budget, otherwise pause the job. Never refunds the whole run here; the
 * checkpoint and reserved credits stay so a resume can continue.
 *
 * Returns the StagePausedError the caller must throw so the stage runner stop
 * and the worker route does not chain to the next stage.
 */
export async function handleStageFailure(
  jobId: string,
  stage: StageName,
  err: unknown,
): Promise<StagePausedError> {
  const message = err instanceof Error ? err.message : String(err);
  const fullMessage = `Stage "${stage}" failed: ${message}`;

  try {
    const row = await loadManifestation(jobId);
    if (!row) return new StagePausedError(stage, fullMessage, 0, "pause");
    if (row.state?.cancelled === true) {
      return new StagePausedError(stage, "Manifestation was cancelled.", 0, "pause");
    }

    const plan = planStageFailure(row.state, stage, { maxAutoResumes: maxAutoResumes() });
    await markStageFailure(jobId, stage, fullMessage, plan.action, plan.attempt, plan.max);
    logger.warn("Manifest stage failed", {
      jobId,
      stage,
      action: plan.action,
      attempt: plan.attempt,
      max: plan.max,
      error: message,
    });
    return new StagePausedError(
      stage,
      fullMessage,
      plan.action === "retry" ? plan.delayMs : 0,
      plan.action,
    );
  } catch (storeErr) {
    logger.error("Could not record stage failure", {
      jobId,
      stage,
      error: (storeErr as Error).message,
    });
    return new StagePausedError(stage, fullMessage, 0, "pause");
  }
}
