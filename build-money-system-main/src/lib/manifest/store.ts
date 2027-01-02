import "server-only";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { ManifestLog } from "@/lib/types";
import { saveProjectDB } from "@/lib/supabase/db";
import type { Project } from "@/lib/types";
import {
  applyResumeStart,
  applyStageComplete,
  readActiveStage,
  readPending,
  readResume,
  resolveResumeStage,
  type FailureAction,
} from "./lifecycle";
import type { StageName } from "./stages-order";

export type ManifestStage =
  | "queued"
  | "intent-classify"
  | "intent-scout"
  | "intent-architect"
  | "intent"
  | "generate"
  | "generate-plan"
  | "plan-outline"
  | "plan-details"
  | "generate-build-code"
  | "generate-build-fix"
  | "generate-build"
  | "polish-analyze"
  | "polish-launch"
  | "polish"
  | "polish-parallel"
  | "verify-build"
  | "persist"
  | "complete"
  | "error";

export type ManifestStatus = "pending" | "running" | "complete" | "error";

export interface ManifestationRow {
  id: string;
  org_id: string | null;
  user_id: string | null;
  prompt: string;
  options: Record<string, unknown>;
  status: ManifestStatus;
  current_stage: ManifestStage;
  logs: ManifestLog[];
  state: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: string | null;
  project_id: string | null;
  created_at: string;
  updated_at: string;
}

function nowIso(now: number = Date.now()): string {
  return new Date(now).toISOString();
}

function logLine(level: ManifestLog["level"], text: string): ManifestLog {
  return { ts: nowIso(), level, text };
}

/** Strictly newer timestamp so a compare-and-swap token always changes. */
function nextUpdatedAt(previous: string): string {
  const prev = Date.parse(previous);
  const next = Math.max(Date.now(), Number.isFinite(prev) ? prev + 1 : 0);
  return new Date(next).toISOString();
}

/** Update a row only when its updated_at still matches the value we read. */
async function casUpdate(
  id: string,
  expectedUpdatedAt: string,
  patch: Record<string, unknown>,
): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from("manifestations")
    .update({ ...patch, updated_at: nextUpdatedAt(expectedUpdatedAt) })
    .eq("id", id)
    .eq("updated_at", expectedUpdatedAt)
    .select("id");
  if (error) throw new Error(`Failed to update manifestation: ${error.message}`);
  return Array.isArray(data) && data.length > 0;
}

export async function createManifestation(input: {
  orgId: string | null;
  userId: string | null;
  prompt: string;
  options: Record<string, unknown>;
}): Promise<ManifestationRow> {
  const { data, error } = await supabaseAdmin
    .from("manifestations")
    .insert({
      org_id: input.orgId,
      user_id: input.userId,
      prompt: input.prompt,
      options: input.options,
      status: "pending",
      current_stage: "queued",
      logs: [logLine("info", "Manifestation queued.")],
    })
    .select()
    .single();

  if (error || !data) {
    throw new Error(`Failed to create manifestation: ${error?.message}`);
  }
  return data as ManifestationRow;
}

export async function loadManifestation(id: string): Promise<ManifestationRow | null> {
  const { data, error } = await supabaseAdmin
    .from("manifestations")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(`Failed to load manifestation: ${error.message}`);
  return (data as ManifestationRow | null) ?? null;
}

export async function appendLog(id: string, level: ManifestLog["level"], text: string): Promise<void> {
  const row = await loadManifestation(id);
  if (!row) return;
  const next = [...row.logs, logLine(level, text)];
  await supabaseAdmin
    .from("manifestations")
    .update({ logs: next, updated_at: nowIso() })
    .eq("id", id);
}

export async function setStage(
  id: string,
  stage: ManifestStage,
  patch: Partial<Pick<ManifestationRow, "status" | "state" | "result" | "error" | "project_id">> = {},
  logText?: string,
): Promise<void> {
  const row = await loadManifestation(id);
  if (!row) return;
  // A cancelled job must never be moved back to running by a stage that was
  // already in flight when the cancel arrived.
  const wasCancelled = (row.state as { cancelled?: boolean } | null)?.cancelled === true;
  if (wasCancelled && patch.status !== "complete") return;

  const logs = logText ? [...row.logs, logLine("info", logText)] : row.logs;
  await supabaseAdmin
    .from("manifestations")
    .update({
      current_stage: stage,
      logs,
      updated_at: nowIso(),
      ...patch,
    })
    .eq("id", id);
}

/**
 * Update the job heartbeat so the stale reaper knows the job is alive.
 *
 * This is a timestamp-only UPDATE. It never reads or writes `state`, so it
 * cannot overwrite state written by a running stage between the read and the
 * write. The row must still be running, and the timestamp never moves back.
 */
export async function heartbeat(id: string): Promise<void> {
  const now = nowIso();
  await supabaseAdmin
    .from("manifestations")
    .update({ updated_at: now })
    .eq("id", id)
    .eq("status", "running")
    .lte("updated_at", now);
}

/**
 * Claim a stage execution with a lease so a duplicate dispatch cannot run the
 * same stage twice at the same time.
 */
/** True when the database does not have our lock RPC yet (migration not applied). */
function isMissingRpc(error: unknown): boolean {
  const e = error as { code?: string; message?: string } | null;
  if (!e) return false;
  if (e.code === "PGRST202" || e.code === "42883") return true;
  return /could not find the function|function .* does not exist/i.test(e.message ?? "");
}

function dispatchGraceMs(): number {
  const parsed = parseInt(process.env.MANIFEST_DISPATCH_GRACE_MS ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 30_000;
}

function dispatchLeaseMs(): number {
  const parsed = parseInt(process.env.MANIFEST_DISPATCH_LEASE_MS ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 60_000;
}

type StageClaimResult = "claimed" | "duplicate" | "cancelled" | "missing";

/**
 * Claim the runner lock for a stage. Uses the atomic Postgres function
 * `claim_manifestation_stage` (row lock with SELECT ... FOR UPDATE). Falls back
 * to compare-and-swap only when the migration is not applied yet.
 */
export async function tryClaimStage(
  id: string,
  stage: StageName,
  leaseMs: number = Number(process.env.MANIFEST_STAGE_LEASE_MS ?? 6 * 60 * 1000),
): Promise<StageClaimResult> {
  try {
    const { data, error } = await supabaseAdmin.rpc("claim_manifestation_stage", {
      p_id: id,
      p_stage: stage,
      p_lease_ms: leaseMs,
    });
    if (!error && typeof data === "string") {
      return data as StageClaimResult;
    }
    if (error && !isMissingRpc(error)) {
      throw new Error(`Stage claim RPC failed: ${error.message}`);
    }
  } catch (err) {
    if (!isMissingRpc(err)) throw err;
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await loadManifestation(id);
    if (!row) return "missing";
    if (row.status === "complete" || row.status === "error" || row.state?.cancelled === true) {
      return "cancelled";
    }

    const lease = readActiveStage(row.state);
    if (lease && lease.stage === stage && Date.parse(lease.leaseUntil) > Date.now()) {
      return "duplicate";
    }

    const now = Date.now();
    const state = {
      ...(row.state ?? {}),
      activeStage: { stage, leaseUntil: new Date(now + leaseMs).toISOString() },
      pendingStage: null,
      dispatch: null,
    };
    if (await casUpdate(id, row.updated_at, { state })) return "claimed";
    // Another writer changed the row. Re-read and try again.
  }
  throw new Error(`Could not claim stage "${stage}" for job ${id} after 5 attempts.`);
}

export async function releaseStage(id: string, stage: StageName): Promise<void> {
  try {
    const { error } = await supabaseAdmin.rpc("release_manifestation_stage", {
      p_id: id,
      p_stage: stage,
    });
    if (!error) return;
    if (!isMissingRpc(error)) {
      console.warn(`[manifest/store] release_manifestation_stage RPC failed: ${error.message}`);
      return;
    }
  } catch (err) {
    if (!isMissingRpc(err)) {
      console.warn("[manifest/store] release_manifestation_stage RPC failed:", err);
      return;
    }
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await loadManifestation(id);
    if (!row) return;
    const lease = readActiveStage(row.state);
    if (!lease || lease.stage !== stage) return;
    const state = { ...(row.state ?? {}), activeStage: null };
    if (await casUpdate(id, row.updated_at, { state })) return;
  }
}

/**
 * Record a completed stage checkpoint and its duration in the job log.
 * Uses compare-and-swap and never writes after a cancel: a stage that was in
 * flight when the user cancelled must not erase the cancelled flag.
 */
export async function saveStageCheckpoint(
  id: string,
  stage: StageName,
  durationMs: number,
): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await loadManifestation(id);
    if (!row) return false;
    if (row.state?.cancelled === true) return false;
    const state = applyStageComplete(row.state, stage, durationMs);
    const logs = [...row.logs, logLine("info", `Stage "${stage}" completed in ${(durationMs / 1000).toFixed(1)}s.`)];
    if (await casUpdate(id, row.updated_at, { state, logs })) return true;
  }
  return false;
}

/**
 * Record a stage failure without refunding. Retry keeps the job running and
 * pauses at the failed stage; pause sets status "error" but keeps the
 * checkpoint and reserved credits so the job can be resumed.
 */
export async function markStageFailure(
  id: string,
  stage: StageName,
  message: string,
  action: FailureAction,
  attempt: number,
  max: number,
): Promise<void> {
  const row = await loadManifestation(id);
  if (!row) return;
  const resume = readResume(row.state);
  const state = {
    ...(row.state ?? {}),
    resume: {
      ...resume,
      failedStage: stage,
      error: message,
      pausedAt: nowIso(),
      attempts: { ...resume.attempts, [stage]: attempt },
    },
    activeStage: null,
    dispatch: null,
    pendingStage: null,
  };
  const logs = [
    ...row.logs,
    logLine("error", message),
    logLine(
      "info",
      action === "retry"
        ? `Stage "${stage}" will auto-resume (attempt ${attempt}/${max}). Charged credits are kept.`
        : `Stage "${stage}" is paused after ${attempt}/${max} attempts. Credits are kept. Resume the job to continue from this stage.`,
    ),
  ];
  await supabaseAdmin
    .from("manifestations")
    .update({
      status: action === "retry" ? "running" : "error",
      current_stage: stage,
      error: action === "retry" ? null : message,
      state,
      logs,
      updated_at: nowIso(),
    })
    .eq("id", id);
}

/**
 * Pause a running job that stalled or could not be dispatched. No refund.
 * Returns false when another writer changed the row first, so overlapping
 * maintenance runs act on the job only once.
 */
export async function markPaused(
  id: string,
  stage: string,
  message: string,
  expectedUpdatedAt?: string,
): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await loadManifestation(id);
    if (!row) return false;
    const token = expectedUpdatedAt ?? row.updated_at;
    const resume = readResume(row.state);
    const state = {
      ...(row.state ?? {}),
      resume: {
        ...resume,
        failedStage: resolveResumeStage(row.state, row.current_stage) ?? resume.failedStage,
        error: message,
        pausedAt: nowIso(),
      },
      pendingStage: null,
      activeStage: null,
      dispatch: null,
    };
    const logs = [
      ...row.logs,
      logLine("error", message),
      logLine("info", "Credits are kept. Resume the job to continue from the last checkpoint."),
    ];
    const ok = await casUpdate(id, token, {
      status: "error",
      current_stage: stage,
      error: message,
      state,
      logs,
    });
    if (ok) return true;
    // With an explicit token this is a single compare-and-swap attempt: the
    // row changed since the caller read it, so do not re-apply stale decisions.
    if (expectedUpdatedAt) return false;
  }
  return false;
}

/**
 * Mark a job as resumed from its failed stage and clear the pause error.
 * Returns false when the compare-and-swap loses to another writer (for example
 * a second overlapping maintenance run), so only one caller triggers the stage.
 */
export async function markResumed(
  id: string,
  stage: StageName,
  attempt: number,
  max: number,
  reason: string,
  expectedUpdatedAt?: string,
): Promise<boolean> {
  for (let attemptNo = 0; attemptNo < 5; attemptNo++) {
    const row = await loadManifestation(id);
    if (!row) return false;
    if (row.status !== "running" || row.state?.cancelled === true) return false;
    const token = expectedUpdatedAt ?? row.updated_at;
    const state = applyResumeStart(row.state, stage);
    const resume = readResume(state);
    state.resume = {
      ...resume,
      failedStage: null,
      error: null,
      pausedAt: null,
      attempts: { ...resume.attempts, [stage]: attempt },
      resumeCount: resume.resumeCount,
    };
    const logs = [
      ...row.logs,
      logLine("warn", reason),
      logLine("info", `Resuming from stage "${stage}" (attempt ${Math.min(attempt, max)}/${max}).`),
    ];
    const ok = await casUpdate(id, token, {
      status: "running",
      current_stage: stage,
      error: null,
      state,
      logs,
    });
    if (ok) return true;
    // An explicit token means the caller made a decision from that snapshot.
    // If the row changed, another run or a heartbeat got there first.
    if (expectedUpdatedAt) return false;
  }
  return false;
}

/** Store or refresh the pending stage marker used by the durable sweep. */
export async function setPendingStage(
  id: string,
  stage: StageName,
  dueAtIso: string,
  attempts: number,
): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await loadManifestation(id);
    if (!row) return;
    const state = {
      ...(row.state ?? {}),
      pendingStage: { stage, dueAt: dueAtIso, attempts },
    };
    if (await casUpdate(id, row.updated_at, { state })) return;
  }
}

export interface DispatchClaimOptions {
  /** When true, the stored pendingStage must exist and be due (sweep path). */
  requireDue?: boolean;
  graceMs?: number;
  leaseMs?: number;
}

export interface DispatchClaimResult {
  claimed: boolean;
  attempts: number;
  reason?: string;
}

/**
 * Claim the dispatcher lock for a stage and mark it pending. Uses the atomic
 * Postgres function `claim_manifestation_dispatch` (SELECT ... FOR UPDATE), so
 * only one dispatcher (web timer, worker timer, or status poll) can send a
 * stage at a time. Falls back to compare-and-swap only when the migration is
 * not applied yet.
 */
export async function claimStageDispatch(
  id: string,
  stage: StageName,
  opts: DispatchClaimOptions = {},
): Promise<DispatchClaimResult> {
  const requireDue = opts.requireDue ?? false;
  const graceMs = opts.graceMs ?? dispatchGraceMs();
  const leaseMs = opts.leaseMs ?? dispatchLeaseMs();

  try {
    const { data, error } = await supabaseAdmin.rpc("claim_manifestation_dispatch", {
      p_id: id,
      p_stage: stage,
      p_require_due: requireDue,
      p_grace_ms: graceMs,
      p_lease_ms: leaseMs,
    });
    if (!error && data) {
      const result = (typeof data === "string" ? JSON.parse(data) : data) as DispatchClaimResult;
      return {
        claimed: Boolean(result.claimed),
        attempts: Number(result.attempts ?? 0),
        reason: result.reason,
      };
    }
    if (error && !isMissingRpc(error)) {
      throw new Error(`Dispatch claim RPC failed: ${error.message}`);
    }
  } catch (err) {
    if (!isMissingRpc(err)) throw err;
  }

  // Fallback compare-and-swap path (only before the migration is applied).
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await loadManifestation(id);
    if (!row) return { claimed: false, attempts: 0, reason: "missing" };
    if (row.status !== "pending" && row.status !== "running") {
      return { claimed: false, attempts: 0, reason: "not_running" };
    }
    if (row.state?.cancelled === true) return { claimed: false, attempts: 0, reason: "cancelled" };

    const now = Date.now();
    const lease = readActiveStage(row.state);
    if (lease && lease.stage === stage && Date.parse(lease.leaseUntil) > now) {
      return { claimed: false, attempts: 0, reason: "runner_active" };
    }
    const dispatch = row.state?.dispatch as { stage?: string; leaseUntil?: string } | null | undefined;
    if (dispatch && typeof dispatch.leaseUntil === "string" && Date.parse(dispatch.leaseUntil) > now) {
      return { claimed: false, attempts: 0, reason: "dispatch_leased" };
    }
    const pending = readPending(row.state);
    let attempts = 1;
    if (pending) {
      if (pending.stage !== stage) return { claimed: false, attempts: 0, reason: "other_pending" };
      if (requireDue && Date.parse(pending.dueAt) > now) {
        return { claimed: false, attempts: 0, reason: "not_due" };
      }
      attempts = pending.attempts + 1;
    } else if (requireDue) {
      return { claimed: false, attempts: 0, reason: "not_pending" };
    }

    const state = {
      ...(row.state ?? {}),
      dispatch: { stage, leaseUntil: new Date(now + leaseMs).toISOString() },
      pendingStage: { stage, dueAt: new Date(now + graceMs).toISOString(), attempts },
    };
    if (await casUpdate(id, row.updated_at, { state })) {
      return { claimed: true, attempts };
    }
  }
  return { claimed: false, attempts: 0, reason: "contended" };
}

export async function listStaleRunning(cutoffIso: string, limit: number): Promise<ManifestationRow[]> {
  const { data, error } = await supabaseAdmin
    .from("manifestations")
    .select("*")
    .eq("status", "running")
    .lt("updated_at", cutoffIso)
    .order("updated_at", { ascending: true })
    .limit(limit);
  if (error || !data) return [];
  return data as ManifestationRow[];
}

/** Jobs that can still be dispatched or run: pending (first stage) and running. */
export async function listActiveManifestations(limit: number): Promise<ManifestationRow[]> {
  const { data, error } = await supabaseAdmin
    .from("manifestations")
    .select("*")
    .in("status", ["pending", "running"])
    .order("updated_at", { ascending: true })
    .limit(limit);
  if (error || !data) return [];
  return data as ManifestationRow[];
}

export async function isJobCancelled(id: string): Promise<boolean> {
  const row = await loadManifestation(id);
  return row?.state?.cancelled === true || row?.status === "complete";
}

/**
 * Manually resume a paused/error job from its failed stage. Only an error job
 * can be resumed; a running job is owned by the worker and auto-resume/reaper.
 */
export async function resumeManifestation(
  id: string,
): Promise<{ stage: StageName; row: ManifestationRow }> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await loadManifestation(id);
    if (!row) throw new Error("Manifestation not found.");
    if (row.status === "complete") throw new Error("Manifestation is already complete.");
    if (row.state?.cancelled === true) throw new Error("Manifestation was cancelled.");
    if (row.status === "running") throw new Error("Job is still running.");

    const stage = resolveResumeStage(row.state, row.current_stage);
    if (!stage) {
      throw new Error(
        `Nothing to resume: no stage checkpoint or failed stage is recorded (current stage "${row.current_stage}").`,
      );
    }

    const state = applyResumeStart(row.state, stage);
    const logs = [
      ...row.logs,
      logLine("info", `Manual resume requested from stage "${stage}". Credits are kept; no new charge.`),
    ];
    const ok = await casUpdate(id, row.updated_at, {
      status: "running",
      current_stage: stage,
      error: null,
      state,
      logs,
    });
    if (ok) {
      const updated = await loadManifestation(id);
      if (!updated) throw new Error("Manifestation not found after resume.");
      return { stage, row: updated };
    }
  }
  throw new Error("Failed to resume manifestation: concurrent updates. Try again.");
}

/** Refund the reserved credits once. Returns true only when the RPC refunded. */
async function refundReservedCredits(row: ManifestationRow, logs: ManifestLog[]): Promise<boolean> {
  if (!row.org_id) return false;
  const state = (row.state ?? {}) as { creditsReserved?: boolean; dynamicCost?: number };
  if (!state.creditsReserved || typeof state.dynamicCost !== "number") return false;
  try {
    const { data: refunded, error: rpcError } = await supabaseAdmin.rpc(
      "refund_manifestation_credits",
      { p_manifestation_id: row.id },
    );
    if (rpcError) throw rpcError;
    if (refunded) {
      logs.push(logLine("info", `Refunded ${state.dynamicCost} reserved credits after failure.`));
      return true;
    }
    return false;
  } catch (err) {
    logs.push(logLine("warn", `Credit refund failed: ${(err as Error).message}`));
    return false;
  }
}

/**
 * Cancel a pending or running job. Marks it cancelled first (compare-and-swap),
 * then refunds credits. The refund RPC runs after the cancel write so its
 * creditsRefunded flag is not overwritten by the cancel state, and only the
 * caller that wins the cancel write refunds.
 */
export async function cancelManifestation(
  id: string,
  message: string = "Cancelled by user.",
): Promise<{ refunded: boolean; alreadyStopped: boolean }> {
  let cancelledRow: ManifestationRow | null = null;
  let alreadyStopped = false;

  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await loadManifestation(id);
    if (!row) throw new Error("Manifestation not found.");
    if (row.status === "complete") throw new Error("Manifestation is already complete.");
    if (row.state?.cancelled === true) {
      alreadyStopped = true;
      break;
    }

    const logs = [...row.logs, logLine("warn", message)];
    const state = {
      ...(row.state ?? {}),
      cancelled: true,
      cancelledAt: nowIso(),
      pendingStage: null,
      activeStage: null,
      dispatch: null,
    };
    const ok = await casUpdate(id, row.updated_at, {
      status: "error",
      current_stage: "error",
      error: message,
      state,
      logs,
    });
    if (ok) {
      cancelledRow = row;
      break;
    }
  }

  if (!cancelledRow) {
    if (alreadyStopped) return { refunded: false, alreadyStopped: true };
    throw new Error("Failed to cancel manifestation: concurrent updates. Try again.");
  }

  const refundLogs: ManifestLog[] = [];
  const refunded = await refundReservedCredits(cancelledRow, refundLogs);
  for (const line of refundLogs) {
    await appendLog(id, line.level, line.text).catch(() => {});
  }
  return { refunded, alreadyStopped: false };
}

/**
 * Permanently fail a job. Refunds reserved credits and creates a draft project
 * when no project exists. Used only when a job cannot be resumed or cancelled.
 */
export async function failManifestation(id: string, message: string): Promise<void> {
  const row = await loadManifestation(id);
  const logs = [...(row?.logs ?? []), logLine("error", message)];

  if (row) await refundReservedCredits(row, logs);

  // If no project was created before the failure, create a draft project so the
  // user always sees an entry on /projects. This ensures that even early-stage
  // failures (e.g. plan-outline timeout) still produce a visible record.
  let projectId = row?.project_id ?? null;
  if (!projectId && row) {
    try {
      const state = (row.state ?? {}) as Record<string, unknown>;
      const mode = (state.mode as string) || ((row.options as Record<string, unknown>)?.mode as string) || "universal";
      const draftProject = await saveProjectDB({
        id: crypto.randomUUID(),
        files: (state.files as Record<string, string>) || {},
        description: row.prompt,
        prompt: row.prompt,
        userId: row.user_id ?? undefined,
        orgId: row.org_id ?? undefined,
        createdAt: new Date().toISOString(),
        manifest: {
          mode,
          protocol: (state.protocol as string) || "unknown",
          strategy: (state.strategyMarkdown as string) || undefined,
          specSource: "error_fallback",
        },
        metadata: { specSource: "error_fallback", failedAtStage: row.current_stage },
      } as Project);
      projectId = draftProject.id;
      logs.push(logLine("info", `Draft project ${projectId} created despite pipeline failure.`));
    } catch (projErr) {
      logs.push(logLine("warn", `Failed to create draft project on error: ${(projErr as Error).message}`));
    }
  }

  await supabaseAdmin
    .from("manifestations")
    .update({
      status: "error",
      current_stage: "error",
      error: message,
      logs,
      updated_at: nowIso(),
      ...(projectId ? { project_id: projectId } : {}),
    })
    .eq("id", id);

  if (row) {
    logger.warn("Manifestation failed", { jobId: id, stage: row.current_stage });
  }
}
