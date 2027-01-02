/**
 * Stale-job recovery and durable pending-stage sweep.
 *
 * Both functions depend on a small store interface, so tests can drive them
 * with an in-memory fake and check that stalled jobs resume instead of being
 * failed and refunded.
 *
 * Overlapping runs are safe: each candidate read carries its row `version`
 * into a compare-and-swap store call, and pending dispatch goes through an
 * atomic claim (a row lock in Postgres). Only the caller that wins the claim
 * triggers a stage.
 */
import {
  dispatchGraceMs,
  isCancelledState,
  isLeaseActive,
  maxDispatchAttempts,
  planStaleRecovery,
  readPending,
  staleJobMs,
} from "./lifecycle";
import type { StageName } from "./stages-order";

export interface RecoveryRow {
  id: string;
  status: string;
  current_stage: string;
  updated_at: string;
  version?: number;
  state: Record<string, unknown> | null;
}

export interface RecoveryStore {
  listStale(cutoffIso: string, limit: number): Promise<RecoveryRow[]>;
  listActive(limit: number): Promise<RecoveryRow[]>;
  load(id: string): Promise<RecoveryRow | null>;
  /** Compare-and-swap on `expectedVersion`. Returns false when the row changed. */
  markResumed(
    id: string,
    stage: StageName,
    attempt: number,
    max: number,
    reason: string,
    expectedVersion: number,
  ): Promise<boolean>;
  /** Compare-and-swap on `expectedVersion`. Returns false when the row changed. */
  markPaused(id: string, stage: StageName, message: string, expectedVersion: number): Promise<boolean>;
  /**
   * Atomic dispatcher claim. Returns true only for the caller that owns the
   * dispatch. `requireDue` is true for the sweep path (pending stage must be
   * due) and false for a resume that queues the stage now.
   */
  claimStageDispatch(
    id: string,
    stage: StageName,
    opts: { requireDue: boolean; graceMs?: number },
  ): Promise<boolean>;
  trigger(baseUrl: string, stage: StageName, jobId: string): void;
  now(): number;
}

export interface RecoveryOptions {
  limit?: number;
  maxAutoResumes?: number;
  staleMs?: number;
  maxDispatchAttempts?: number;
  graceMs?: number;
}

export interface StaleRecoverySummary {
  resumed: string[];
  paused: string[];
}

export interface PendingSweepSummary {
  dispatched: string[];
  paused: string[];
}

/** Resume running jobs that stopped updating, or pause them when retries run out. */
export async function recoverStaleJobs(
  store: RecoveryStore,
  baseUrl: string,
  opts: RecoveryOptions = {},
): Promise<StaleRecoverySummary> {
  const limit = opts.limit ?? 20;
  const staleMs = opts.staleMs ?? staleJobMs();
  const now = store.now();
  const cutoff = new Date(now - staleMs).toISOString();
  const rows = await store.listStale(cutoff, limit);
  const resumed: string[] = [];
  const paused: string[] = [];

  for (const row of rows) {
    const fresh = await store.load(row.id);
    if (!fresh || fresh.status !== "running" || fresh.updated_at !== row.updated_at) continue;
    if (isCancelledState(fresh.state)) continue;
    const expectedVersion = fresh.version ?? 0;

    const plan = planStaleRecovery(fresh.state, fresh.current_stage, {
      maxAutoResumes: opts.maxAutoResumes,
    });

    if (!plan) {
      const won = await store.markPaused(
        row.id,
        row.current_stage as StageName,
        `Job stalled at stage "${row.current_stage}" with no resumable stage.`,
        expectedVersion,
      );
      if (won) paused.push(row.id);
      continue;
    }

    if (plan.action === "resume") {
      const won = await store.markResumed(
        row.id,
        plan.stage,
        plan.attempt,
        plan.max,
        `Job stalled at stage "${plan.stage}" (no update since ${fresh.updated_at}). Auto-resuming attempt ${plan.attempt}/${plan.max}.`,
        expectedVersion,
      );
      // Only the run that wins the compare-and-swap tries to claim dispatch.
      if (!won) continue;
      const claimed = await store.claimStageDispatch(row.id, plan.stage, { requireDue: false });
      if (!claimed) continue;
      store.trigger(baseUrl, plan.stage, row.id);
      resumed.push(row.id);
    } else {
      const won = await store.markPaused(
        row.id,
        plan.stage,
        `Job stalled at stage "${plan.stage}" and used all ${plan.max} auto-resume attempts. Resume it manually.`,
        expectedVersion,
      );
      if (won) paused.push(row.id);
    }
  }

  return { resumed, paused };
}

/**
 * Re-dispatch pending (first stage) or running jobs whose queued stage was
 * never claimed. Includes status "pending" so a failed first dispatch is retried.
 */
export async function sweepPendingJobs(
  store: RecoveryStore,
  baseUrl: string,
  opts: RecoveryOptions = {},
): Promise<PendingSweepSummary> {
  const limit = opts.limit ?? 50;
  const maxAttempts = opts.maxDispatchAttempts ?? maxDispatchAttempts();
  const graceMs = opts.graceMs ?? dispatchGraceMs();
  const now = store.now();
  const rows = await store.listActive(limit);
  const dispatched: string[] = [];
  const paused: string[] = [];

  for (const row of rows) {
    const fresh = await store.load(row.id);
    if (!fresh || (fresh.status !== "pending" && fresh.status !== "running")) continue;
    if (isCancelledState(fresh.state)) continue;

    const pending = readPending(fresh.state);
    if (!pending) {
      // A pending job that never got its first dispatch (lost before the claim)
      // has no pending marker. Re-dispatch the first stage once it is stale.
      const staleMs = opts.staleMs ?? staleJobMs();
      if (
        fresh.status === "pending" &&
        fresh.current_stage === "queued" &&
        now - Date.parse(fresh.updated_at) >= staleMs
      ) {
        const claimed = await store.claimStageDispatch(row.id, "intent-classify", {
          requireDue: false,
          graceMs,
        });
        if (claimed) {
          store.trigger(baseUrl, "intent-classify", row.id);
          dispatched.push(row.id);
        }
      }
      continue;
    }
    if (Date.parse(pending.dueAt) > now) continue;
    if (isLeaseActive(fresh.state, pending.stage, now)) continue;

    if (pending.attempts >= maxAttempts) {
      const won = await store.markPaused(
        row.id,
        pending.stage,
        `Stage "${pending.stage}" could not be dispatched after ${maxAttempts} attempts. Resume it manually.`,
        fresh.version ?? 0,
      );
      if (won) paused.push(row.id);
      continue;
    }

    // Atomic dispatcher claim: two overlapping sweeps both reach this line,
    // but only one gets `true` and triggers the stage.
    const claimed = await store.claimStageDispatch(row.id, pending.stage, {
      requireDue: true,
      graceMs,
    });
    if (!claimed) continue;

    store.trigger(baseUrl, pending.stage, row.id);
    dispatched.push(row.id);
  }

  return { dispatched, paused };
}
