/**
 * Pure checkpoint, resume and cancellation helpers for the manifest pipeline.
 * No database or server imports live here, so these rules are easy to test.
 */
import { isStageName, type StageName } from "./stages-order";

export interface StageCheckpoint {
  completedAt: string;
  durationMs: number;
}

export interface ResumeMeta {
  failedStage: StageName | null;
  error: string | null;
  pausedAt: string | null;
  /** Failed or stalled attempts counted per stage since the last success. */
  attempts: Record<string, number>;
  /** How many times this job was resumed (manual or automatic). */
  resumeCount: number;
}

export interface PendingStage {
  stage: StageName;
  dueAt: string;
  attempts: number;
}

export interface StageFailurePlan {
  action: "retry" | "pause";
  attempt: number;
  max: number;
  delayMs: number;
  resume: ResumeMeta;
}

export interface StalePlan {
  action: "resume" | "pause";
  stage: StageName;
  attempt: number;
  max: number;
}

export type FailureAction = "retry" | "pause";

/** Thrown when a stage stopped but the job must not be marked failed/refunded. */
export class StagePausedError extends Error {
  constructor(
    public readonly stage: StageName,
    message: string,
    public readonly retryDelayMs: number = 0,
    public readonly action: FailureAction = "pause",
  ) {
    super(message);
    this.name = "StagePausedError";
  }
}

function readPositiveInt(raw: string | undefined, fallback: number, allowZero = false): number {
  const parsed = parseInt(raw ?? "", 10);
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed < 0) return fallback;
  if (parsed === 0 && !allowZero) return fallback;
  return parsed;
}

/** Auto-resume budget per stage before the job pauses for a manual resume. */
export function maxAutoResumes(): number {
  return readPositiveInt(process.env.MANIFEST_MAX_AUTO_RESUMES, 2, true);
}

/** Auto-resume backoff: base * 2^(attempt-1), capped at 60s. */
export function autoResumeDelayMs(attempt: number, baseMs?: number): number {
  const base = baseMs ?? readPositiveInt(process.env.MANIFEST_RESUME_BASE_MS, 5000);
  const exp = Math.min(Math.max(attempt - 1, 0), 20);
  return Math.min(base * Math.pow(2, exp), 60_000);
}

/** Pending dispatch attempts before the job pauses for a manual resume. */
export function maxDispatchAttempts(): number {
  return readPositiveInt(process.env.MANIFEST_MAX_DISPATCH_ATTEMPTS, 8);
}

/** Time a dispatched stage may sit unclaimed before the sweeper re-dispatches it. */
export function dispatchGraceMs(): number {
  return readPositiveInt(process.env.MANIFEST_DISPATCH_GRACE_MS, 30_000, true);
}

/** Time with no heartbeat before a running job counts as stalled. */
export function staleJobMs(): number {
  return readPositiveInt(process.env.MANIFEST_STALE_JOB_MS, 12 * 60 * 1000);
}

export function readResume(state: Record<string, unknown> | null | undefined): ResumeMeta {
  const raw = (state?.resume ?? {}) as Partial<ResumeMeta>;
  const attempts: Record<string, number> = {};
  if (raw.attempts && typeof raw.attempts === "object") {
    for (const [key, value] of Object.entries(raw.attempts)) {
      if (typeof value === "number" && value > 0) attempts[key] = value;
    }
  }
  return {
    failedStage: isStageName(raw.failedStage) ? raw.failedStage : null,
    error: typeof raw.error === "string" ? raw.error : null,
    pausedAt: typeof raw.pausedAt === "string" ? raw.pausedAt : null,
    attempts,
    resumeCount: typeof raw.resumeCount === "number" ? raw.resumeCount : 0,
  };
}

export function readCheckpoints(state: Record<string, unknown> | null | undefined): Record<string, StageCheckpoint> {
  const raw = state?.checkpoints;
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, StageCheckpoint> = {};
  for (const [stage, value] of Object.entries(raw as Record<string, unknown>)) {
    const cp = value as Partial<StageCheckpoint> | null;
    if (cp && typeof cp.completedAt === "string" && typeof cp.durationMs === "number") {
      out[stage] = { completedAt: cp.completedAt, durationMs: cp.durationMs };
    }
  }
  return out;
}

export function readStageTimings(state: Record<string, unknown> | null | undefined): Record<string, number> {
  const raw = state?.stageTimings;
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, number> = {};
  for (const [stage, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "number") out[stage] = value;
  }
  return out;
}

export function readPending(state: Record<string, unknown> | null | undefined): PendingStage | null {
  const raw = state?.pendingStage as Partial<PendingStage> | null | undefined;
  if (!raw || !isStageName(raw.stage) || typeof raw.dueAt !== "string") return null;
  return {
    stage: raw.stage,
    dueAt: raw.dueAt,
    attempts: typeof raw.attempts === "number" && raw.attempts > 0 ? raw.attempts : 0,
  };
}

export function isCancelledState(state: Record<string, unknown> | null | undefined): boolean {
  return Boolean(state && (state as { cancelled?: unknown }).cancelled === true);
}

/** The stage a resume should start from: the failed stage, else the current stage. */
export function resolveResumeStage(
  state: Record<string, unknown> | null | undefined,
  currentStage: string,
): StageName | null {
  const failed = readResume(state).failedStage;
  if (failed) return failed;
  if (isStageName(currentStage)) return currentStage;
  return null;
}

/** Decide whether a failed stage retries automatically or pauses for manual resume. */
export function planStageFailure(
  state: Record<string, unknown> | null | undefined,
  stage: StageName,
  opts: { maxAutoResumes?: number; now?: number } = {},
): StageFailurePlan {
  const resume = readResume(state);
  const max = opts.maxAutoResumes ?? maxAutoResumes();
  const attempt = (resume.attempts[stage] ?? 0) + 1;
  const action: FailureAction = attempt <= max ? "retry" : "pause";
  const now = opts.now ?? Date.now();
  return {
    action,
    attempt,
    max,
    delayMs: action === "retry" ? autoResumeDelayMs(attempt) : 0,
    resume: {
      ...resume,
      failedStage: stage,
      pausedAt: new Date(now).toISOString(),
      attempts: { ...resume.attempts, [stage]: attempt },
    },
  };
}

/** Decide what to do with a running job that stopped sending heartbeats. */
export function planStaleRecovery(
  state: Record<string, unknown> | null | undefined,
  currentStage: string,
  opts: { maxAutoResumes?: number } = {},
): StalePlan | null {
  const stage = resolveResumeStage(state, currentStage);
  if (!stage) return null;
  const resume = readResume(state);
  const max = opts.maxAutoResumes ?? maxAutoResumes();
  const attempt = (resume.attempts[stage] ?? 0) + 1;
  return {
    action: attempt <= max ? "resume" : "pause",
    stage,
    attempt,
    max,
  };
}

/** State patch written after a stage completes successfully. */
export function applyStageComplete(
  state: Record<string, unknown> | null | undefined,
  stage: StageName,
  durationMs: number,
  now: number = Date.now(),
): Record<string, unknown> {
  const base = { ...(state ?? {}) };
  const resume = readResume(base);
  const completedAt = new Date(now).toISOString();
  return {
    ...base,
    checkpoints: { ...readCheckpoints(base), [stage]: { completedAt, durationMs } },
    stageTimings: { ...readStageTimings(base), [stage]: durationMs },
    resume: {
      ...resume,
      failedStage: null,
      error: null,
      pausedAt: null,
      attempts: { ...resume.attempts, [stage]: 0 },
    },
    pendingStage: null,
    activeStage: null,
    dispatch: null,
    heartbeatAt: completedAt,
  };
}

/** State patch written when a resume starts for `stage`. */
export function applyResumeStart(
  state: Record<string, unknown> | null | undefined,
  stage: StageName,
  now: number = Date.now(),
): Record<string, unknown> {
  const base = { ...(state ?? {}) };
  const resume = readResume(base);
  return {
    ...base,
    cancelled: false,
    resume: {
      ...resume,
      failedStage: null,
      error: null,
      pausedAt: null,
      attempts: { ...resume.attempts, [stage]: 0 },
      resumeCount: resume.resumeCount + 1,
    },
    pendingStage: null,
    activeStage: null,
    dispatch: null,
    heartbeatAt: new Date(now).toISOString(),
  };
}

export interface ActiveStageLease {
  stage: StageName;
  leaseUntil: string;
}

export function readActiveStage(state: Record<string, unknown> | null | undefined): ActiveStageLease | null {
  const raw = state?.activeStage as Partial<ActiveStageLease> | null | undefined;
  if (!raw || !isStageName(raw.stage) || typeof raw.leaseUntil !== "string") return null;
  return { stage: raw.stage, leaseUntil: raw.leaseUntil };
}

export function isLeaseActive(
  state: Record<string, unknown> | null | undefined,
  stage: StageName,
  now: number = Date.now(),
): boolean {
  const lease = readActiveStage(state);
  return Boolean(lease && lease.stage === stage && Date.parse(lease.leaseUntil) > now);
}
