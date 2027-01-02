import { describe, expect, test } from "vitest";
import {
  recoverStaleJobs,
  sweepPendingJobs,
  type RecoveryRow,
  type RecoveryStore,
} from "@/lib/manifest/recovery";
import type { StageName } from "@/lib/manifest/stages-order";

interface FakeJob extends RecoveryRow {
  refunds: number;
  pausedMessages: string[];
  resumedCalls: Array<{ stage: StageName; attempt: number; max: number }>;
}

function createFakeStore(seed: Array<Partial<FakeJob> & { id: string }>, nowMs: number) {
  const jobs = new Map<string, FakeJob>();
  for (const item of seed) {
    jobs.set(item.id, {
      status: "running",
      current_stage: "polish-parallel",
      updated_at: new Date(nowMs - 60 * 60 * 1000).toISOString(),
      version: 0,
      state: {},
      refunds: 0,
      pausedMessages: [],
      resumedCalls: [],
      ...item,
    });
  }
  const triggers: Array<{ baseUrl: string; stage: StageName; jobId: string }> = [];

  const store: RecoveryStore = {
    now: () => nowMs,
    async listStale(cutoffIso, limit) {
      return [...jobs.values()]
        .filter((j) => j.status === "running" && j.updated_at < cutoffIso)
        .slice(0, limit)
        .map((j) => ({ ...j }));
    },
    async listActive(limit) {
      return [...jobs.values()]
        .filter((j) => j.status === "running" || j.status === "pending")
        .slice(0, limit)
        .map((j) => ({ ...j }));
    },
    async load(id) {
      const j = jobs.get(id);
      return j ? { ...j } : null;
    },
    async markResumed(id, stage, attempt, max, reason, expectedVersion) {
      const j = jobs.get(id);
      // Compare-and-swap on the row version the caller read.
      if (!j || (j.version ?? 0) !== expectedVersion || j.status !== "running") return false;
      if ((j.state as { cancelled?: boolean } | null)?.cancelled === true) return false;
      j.resumedCalls.push({ stage, attempt, max });
      j.status = "running";
      j.current_stage = stage;
      j.version = expectedVersion + 1;
      j.updated_at = new Date(nowMs + 1).toISOString();
      j.state = { ...(j.state ?? {}), lastResumeReason: reason };
      return true;
    },
    async markPaused(id, stage, message, expectedVersion) {
      const j = jobs.get(id);
      if (!j || (j.version ?? 0) !== expectedVersion) return false;
      j.version = expectedVersion + 1;
      j.updated_at = new Date(nowMs + 1).toISOString();
      j.status = "error";
      j.current_stage = stage;
      j.pausedMessages.push(message);
      return true;
    },
    async claimStageDispatch(id, stage, opts) {
      const j = jobs.get(id);
      if (!j || (j.status !== "running" && j.status !== "pending")) return false;
      const state = (j.state ?? {}) as {
        cancelled?: boolean;
        pendingStage?: { stage: string; dueAt: string; attempts: number };
        activeStage?: { stage: string; leaseUntil: string };
        dispatch?: { stage: string; leaseUntil: string };
      };
      if (state.cancelled) return false;
      const lease = state.activeStage;
      if (lease && lease.stage === stage && Date.parse(lease.leaseUntil) > nowMs) return false;
      const dispatch = state.dispatch;
      if (dispatch && Date.parse(dispatch.leaseUntil) > nowMs) return false;
      const pending = state.pendingStage;
      let attempts = 1;
      if (pending && pending.stage === stage) {
        if (opts.requireDue && Date.parse(pending.dueAt) > nowMs) return false;
        attempts = pending.attempts + 1;
      } else if (pending) {
        return false;
      } else if (opts.requireDue) {
        return false;
      }
      const graceMs = opts.graceMs ?? 30_000;
      j.state = {
        ...state,
        dispatch: { stage, leaseUntil: new Date(nowMs + 60_000).toISOString() },
        pendingStage: { stage, dueAt: new Date(nowMs + graceMs).toISOString(), attempts },
      };
      j.version = (j.version ?? 0) + 1;
      j.updated_at = new Date(nowMs + 1).toISOString();
      return true;
    },
    trigger(baseUrl, stage, jobId) {
      triggers.push({ baseUrl, stage, jobId });
    },
  };

  return { store, jobs, triggers };
}

describe("Stale job reaper", () => {
  const now = Date.parse("2027-01-02T12:00:00.000Z");
  const hourAgo = new Date(now - 60 * 60 * 1000).toISOString();

  test("a stalled job resumes from its failed stage and is not refunded", async () => {
    const { store, jobs, triggers } = createFakeStore(
      [
        {
          id: "job-1",
          current_stage: "polish-parallel",
          updated_at: hourAgo,
          state: { resume: { failedStage: null, attempts: {} } },
        },
      ],
      now,
    );

    const result = await recoverStaleJobs(store, "https://app.example", { staleMs: 60_000, maxAutoResumes: 2 });

    expect(result).toEqual({ resumed: ["job-1"], paused: [] });
    expect(triggers).toEqual([
      { baseUrl: "https://app.example", stage: "polish-parallel", jobId: "job-1" },
    ]);
    const job = jobs.get("job-1")!;
    expect(job.refunds).toBe(0);
    expect(job.status).toBe("running");
    expect(job.resumedCalls).toHaveLength(1);
    expect(job.resumedCalls[0]).toMatchObject({ stage: "polish-parallel", attempt: 1, max: 2 });
    expect(job.pausedMessages).toHaveLength(0);
  });

  test("a stalled job with a recorded failed stage resumes that stage, not current_stage", async () => {
    const { store, triggers } = createFakeStore(
      [
        {
          id: "job-2",
          current_stage: "verify-build",
          updated_at: hourAgo,
          state: { resume: { failedStage: "polish-parallel", attempts: { "polish-parallel": 1 } } },
        },
      ],
      now,
    );

    await recoverStaleJobs(store, "https://app.example", { staleMs: 60_000, maxAutoResumes: 2 });

    expect(triggers[0].stage).toBe("polish-parallel");
  });

  test("when auto-resume attempts run out the job pauses without a refund", async () => {
    const { store, jobs, triggers } = createFakeStore(
      [
        {
          id: "job-3",
          current_stage: "polish-parallel",
          updated_at: hourAgo,
          state: { resume: { failedStage: "polish-parallel", attempts: { "polish-parallel": 2 } } },
        },
      ],
      now,
    );

    const result = await recoverStaleJobs(store, "https://app.example", { staleMs: 60_000, maxAutoResumes: 2 });

    expect(result).toEqual({ resumed: [], paused: ["job-3"] });
    expect(triggers).toHaveLength(0);
    const job = jobs.get("job-3")!;
    expect(job.status).toBe("error");
    expect(job.refunds).toBe(0);
    expect(job.pausedMessages[0]).toMatch(/used all 2 auto-resume attempts/);
  });

  test("fresh, completed, and cancelled jobs are untouched", async () => {
    const { store, triggers } = createFakeStore(
      [
        { id: "fresh", updated_at: new Date(now - 1000).toISOString() },
        { id: "done", updated_at: hourAgo, status: "complete" },
        { id: "cancelled", updated_at: hourAgo, state: { cancelled: true } },
      ],
      now,
    );

    const result = await recoverStaleJobs(store, "https://app.example", { staleMs: 60_000 });
    expect(result).toEqual({ resumed: [], paused: [] });
    expect(triggers).toHaveLength(0);
  });

  test("two overlapping maintenance runs resume a stalled job only once", async () => {
    const { store, jobs, triggers } = createFakeStore(
      [{ id: "job-overlap", current_stage: "polish-parallel", updated_at: hourAgo }],
      now,
    );

    const [first, second] = await Promise.all([
      recoverStaleJobs(store, "https://app.example", { staleMs: 60_000, maxAutoResumes: 2 }),
      recoverStaleJobs(store, "https://app.example", { staleMs: 60_000, maxAutoResumes: 2 }),
    ]);

    const resumed = [...first.resumed, ...second.resumed];
    expect(resumed).toEqual(["job-overlap"]);
    expect(triggers).toHaveLength(1);
    expect(jobs.get("job-overlap")!.resumedCalls).toHaveLength(1);
  });

  test("a stale job that changes mid-check is skipped", async () => {
    const { store, triggers, jobs } = createFakeStore(
      [{ id: "race", updated_at: hourAgo }],
      now,
    );
    const originalLoad = store.load.bind(store);
    store.load = async (id) => {
      const row = await originalLoad(id);
      jobs.get(id)!.updated_at = new Date(now).toISOString();
      return row ? { ...row, updated_at: new Date(now).toISOString() } : null;
    };

    const result = await recoverStaleJobs(store, "https://app.example", { staleMs: 60_000 });
    expect(result).toEqual({ resumed: [], paused: [] });
    expect(triggers).toHaveLength(0);
  });
});

describe("Pending stage sweep", () => {
  const now = Date.parse("2027-01-02T12:00:00.000Z");
  const past = new Date(now - 1000).toISOString();

  test("a queued stage that was never claimed is dispatched again", async () => {
    const { store, triggers, jobs } = createFakeStore(
      [
        {
          id: "job-q",
          updated_at: new Date(now - 120_000).toISOString(),
          state: { pendingStage: { stage: "polish-parallel", dueAt: past, attempts: 1 } },
        },
      ],
      now,
    );

    const result = await sweepPendingJobs(store, "https://app.example", { maxDispatchAttempts: 8, graceMs: 30_000 });
    expect(result).toEqual({ dispatched: ["job-q"], paused: [] });
    expect(triggers[0]).toMatchObject({ stage: "polish-parallel", jobId: "job-q" });
    expect((jobs.get("job-q")!.state!.pendingStage as { attempts: number }).attempts).toBe(2);
    expect((jobs.get("job-q")!.state!.dispatch as { stage: string }).stage).toBe("polish-parallel");
  });

  test("a pending stage with an active lease is not dispatched twice", async () => {
    const { store, triggers } = createFakeStore(
      [
        {
          id: "job-lease",
          state: {
            pendingStage: { stage: "polish-parallel", dueAt: past, attempts: 0 },
            activeStage: { stage: "polish-parallel", leaseUntil: new Date(now + 60_000).toISOString() },
          },
        },
      ],
      now,
    );

    const result = await sweepPendingJobs(store, "https://app.example");
    expect(result.dispatched).toEqual([]);
    expect(triggers).toHaveLength(0);
  });

  test("a pending stage stops dispatching after the attempt cap and pauses", async () => {
    const { store, triggers, jobs } = createFakeStore(
      [
        {
          id: "job-cap",
          state: { pendingStage: { stage: "polish-parallel", dueAt: past, attempts: 8 } },
        },
      ],
      now,
    );

    const result = await sweepPendingJobs(store, "https://app.example", { maxDispatchAttempts: 8 });
    expect(result).toEqual({ dispatched: [], paused: ["job-cap"] });
    expect(triggers).toHaveLength(0);
    expect(jobs.get("job-cap")!.status).toBe("error");
    expect(jobs.get("job-cap")!.refunds).toBe(0);
  });

  test("two overlapping sweeps dispatch a pending stage only once", async () => {
    const { store, triggers } = createFakeStore(
      [
        {
          id: "job-sweep-overlap",
          updated_at: new Date(now - 120_000).toISOString(),
          state: { pendingStage: { stage: "polish-parallel", dueAt: past, attempts: 1 } },
        },
      ],
      now,
    );

    const [first, second] = await Promise.all([
      sweepPendingJobs(store, "https://app.example", { maxDispatchAttempts: 8, graceMs: 30_000 }),
      sweepPendingJobs(store, "https://app.example", { maxDispatchAttempts: 8, graceMs: 30_000 }),
    ]);

    expect([...first.dispatched, ...second.dispatched]).toEqual(["job-sweep-overlap"]);
    expect(triggers).toHaveLength(1);
  });

  test("a pending first-stage job with a queued stage is dispatched", async () => {
    const { store, triggers } = createFakeStore(
      [
        {
          id: "job-pending",
          status: "pending",
          current_stage: "intent-classify",
          updated_at: new Date(now - 120_000).toISOString(),
          state: { pendingStage: { stage: "intent-classify", dueAt: past, attempts: 0 } },
        },
      ],
      now,
    );

    const result = await sweepPendingJobs(store, "https://app.example", { maxDispatchAttempts: 8, graceMs: 30_000 });
    expect(result).toEqual({ dispatched: ["job-pending"], paused: [] });
    expect(triggers[0]).toMatchObject({ stage: "intent-classify", jobId: "job-pending" });
  });

  test("a stale pending job with no queued marker gets its first stage again", async () => {
    const stale = createFakeStore(
      [
        {
          id: "job-lost-start",
          status: "pending",
          current_stage: "queued",
          updated_at: new Date(now - 60 * 60 * 1000).toISOString(),
          state: {},
        },
      ],
      now,
    );
    const staleResult = await sweepPendingJobs(stale.store, "https://app.example", { staleMs: 60_000 });
    expect(staleResult).toEqual({ dispatched: ["job-lost-start"], paused: [] });
    expect(stale.triggers[0]).toMatchObject({ stage: "intent-classify", jobId: "job-lost-start" });

    const fresh = createFakeStore(
      [
        {
          id: "job-new-start",
          status: "pending",
          current_stage: "queued",
          updated_at: new Date(now - 1000).toISOString(),
          state: {},
        },
      ],
      now,
    );
    const freshResult = await sweepPendingJobs(fresh.store, "https://app.example", { staleMs: 60_000 });
    expect(freshResult.dispatched).toEqual([]);
    expect(fresh.triggers).toHaveLength(0);
  });

  test("a pending stage that is not due yet waits", async () => {
    const { store, triggers } = createFakeStore(
      [
        {
          id: "job-later",
          state: { pendingStage: { stage: "polish-parallel", dueAt: new Date(now + 60_000).toISOString(), attempts: 0 } },
        },
      ],
      now,
    );

    const result = await sweepPendingJobs(store, "https://app.example");
    expect(result.dispatched).toEqual([]);
    expect(triggers).toHaveLength(0);
  });
});
