import "server-only";
import { dispatchClaimedStage, resolvePublicBaseUrl } from "./chain";
import {
  recoverStaleJobs,
  sweepPendingJobs,
  type RecoveryRow,
  type RecoveryStore,
  type RecoveryOptions,
} from "./recovery";
import {
  claimStageDispatch,
  listActiveManifestations,
  listStaleRunning,
  loadManifestation,
  markPaused,
  markResumed,
} from "./store";
import type { ManifestationRow } from "./store";

function toRecoveryRow(row: ManifestationRow): RecoveryRow {
  return {
    id: row.id,
    status: row.status,
    current_stage: row.current_stage,
    updated_at: row.updated_at,
    version: row.version ?? 0,
    state: (row.state ?? null) as Record<string, unknown> | null,
  };
}

/**
 * Store adapter. `trigger` dispatches a stage that recovery already claimed, so
 * the chain must not claim it a second time. Requests run inside a route scope
 * because `dispatchClaimedStage` uses `after()`.
 */
export const manifestRecoveryStore: RecoveryStore = {
  async listStale(cutoffIso, limit) {
    return (await listStaleRunning(cutoffIso, limit)).map(toRecoveryRow);
  },
  async listActive(limit) {
    return (await listActiveManifestations(limit)).map(toRecoveryRow);
  },
  async load(id) {
    const row = await loadManifestation(id);
    return row ? toRecoveryRow(row) : null;
  },
  async markResumed(id, stage, attempt, max, reason, expectedVersion) {
    return markResumed(id, stage, attempt, max, reason, expectedVersion);
  },
  async markPaused(id, stage, message, expectedVersion) {
    return markPaused(id, stage, message, expectedVersion);
  },
  async claimStageDispatch(id, stage, opts) {
    const result = await claimStageDispatch(id, stage, opts);
    return result.claimed;
  },
  trigger(baseUrl, stage, jobId) {
    dispatchClaimedStage(baseUrl, stage, jobId);
  },
  now() {
    return Date.now();
  },
};

export interface MaintenanceSummary {
  resumed: string[];
  paused: string[];
  dispatched: string[];
}

/**
 * Reap stalled jobs (resume from the failed stage, never refund the whole run)
 * and re-dispatch queued stages whose dispatch was lost. Safe to run from the
 * web timer, the worker timer, and status polls at the same time.
 */
export async function runManifestMaintenance(
  baseUrl?: string,
  opts: RecoveryOptions = {},
): Promise<MaintenanceSummary> {
  const resolvedBase = baseUrl ?? resolvePublicBaseUrl("http://localhost:3000");
  const stale = await recoverStaleJobs(manifestRecoveryStore, resolvedBase, opts);
  const pending = await sweepPendingJobs(manifestRecoveryStore, resolvedBase, opts);
  return {
    resumed: stale.resumed,
    paused: [...stale.paused, ...pending.paused],
    dispatched: pending.dispatched,
  };
}
