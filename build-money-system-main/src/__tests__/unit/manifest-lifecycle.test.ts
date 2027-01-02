import { describe, expect, test } from "vitest";
import {
  applyResumeStart,
  applyStageComplete,
  autoResumeDelayMs,
  isCancelledState,
  isLeaseActive,
  planStageFailure,
  planStaleRecovery,
  readCheckpoints,
  readPending,
  readResume,
  resolveResumeStage,
  StagePausedError,
} from "@/lib/manifest/lifecycle";

describe("Manifest checkpoints and resume planning", () => {
  test("a completed stage records a checkpoint, timing, and clears the failed stage", () => {
    const state = {
      resume: { failedStage: "polish-parallel", error: "boom", pausedAt: "2027-01-01T00:00:00.000Z", attempts: { "polish-parallel": 2 }, resumeCount: 1 },
      pendingStage: { stage: "polish-parallel", dueAt: "2027-01-01T00:00:00.000Z", attempts: 1 },
      activeStage: { stage: "polish-parallel", leaseUntil: "2027-01-01T00:10:00.000Z" },
    };
    const next = applyStageComplete(state, "polish-parallel", 4200, Date.parse("2027-01-02T00:00:00.000Z"));

    expect(readCheckpoints(next)).toEqual({
      "polish-parallel": { completedAt: "2027-01-02T00:00:00.000Z", durationMs: 4200 },
    });
    expect((next.stageTimings as Record<string, number>)["polish-parallel"]).toBe(4200);
    expect(readResume(next)).toMatchObject({ failedStage: null, error: null, pausedAt: null });
    expect(readPending(next)).toBeNull();
    expect(next.activeStage).toBeNull();
  });

  test("a failed stage retries within budget, then pauses", () => {
    const first = planStageFailure({}, "generate-build-code", { maxAutoResumes: 2, now: 0 });
    expect(first).toMatchObject({ action: "retry", attempt: 1, max: 2 });
    expect(first.delayMs).toBeGreaterThan(0);

    const second = planStageFailure({ resume: first.resume }, "generate-build-code", { maxAutoResumes: 2, now: 0 });
    expect(second).toMatchObject({ action: "retry", attempt: 2, max: 2 });

    const third = planStageFailure({ resume: second.resume }, "generate-build-code", { maxAutoResumes: 2, now: 0 });
    expect(third).toMatchObject({ action: "pause", attempt: 3, max: 2 });
    expect(third.delayMs).toBe(0);
    expect(third.resume.failedStage).toBe("generate-build-code");
    expect(third.resume.attempts["generate-build-code"]).toBe(3);
  });

  test("a success resets the attempt counter for that stage only", () => {
    const state = {
      resume: { failedStage: "polish-parallel", error: "x", pausedAt: null, attempts: { "polish-parallel": 2, "plan-outline": 1 }, resumeCount: 0 },
    };
    const next = applyStageComplete(state, "polish-parallel", 10, 0);
    const resume = readResume(next);
    expect(resume.attempts["polish-parallel"] ?? 0).toBe(0);
    expect(resume.attempts["plan-outline"]).toBe(1);
  });

  test("resume starts from the failed stage first, else the current stage", () => {
    expect(resolveResumeStage({ resume: { failedStage: "plan-details" } }, "plan-outline")).toBe("plan-details");
    expect(resolveResumeStage({}, "generate-build-code")).toBe("generate-build-code");
    expect(resolveResumeStage({}, "error")).toBeNull();
    expect(resolveResumeStage({}, "queued")).toBeNull();
  });

  test("applyResumeStart clears cancel and pause flags and counts the resume", () => {
    const state = {
      cancelled: true,
      resume: { failedStage: "persist", error: "failed", pausedAt: "2027-01-01T00:00:00.000Z", attempts: { persist: 2 }, resumeCount: 3 },
    };
    const next = applyResumeStart(state, "persist", 0);
    expect(isCancelledState(next)).toBe(false);
    expect(readResume(next)).toMatchObject({ failedStage: null, error: null, pausedAt: null, resumeCount: 4 });
    expect(readResume(next).attempts.persist ?? 0).toBe(0);
  });

  test("stale recovery resumes with budget and pauses when it runs out", () => {
    expect(planStaleRecovery({}, "polish-parallel", { maxAutoResumes: 2 })).toMatchObject({
      action: "resume",
      stage: "polish-parallel",
      attempt: 1,
      max: 2,
    });
    expect(
      planStaleRecovery(
        { resume: { failedStage: "polish-parallel", attempts: { "polish-parallel": 2 } } },
        "polish-parallel",
        { maxAutoResumes: 2 },
      ),
    ).toMatchObject({ action: "pause", stage: "polish-parallel", attempt: 3 });
    expect(planStaleRecovery({}, "error")).toBeNull();
  });

  test("backoff doubles and caps at 60s", () => {
    expect(autoResumeDelayMs(1, 5000)).toBe(5000);
    expect(autoResumeDelayMs(2, 5000)).toBe(10000);
    expect(autoResumeDelayMs(10, 5000)).toBe(60000);
  });

  test("stage lease blocks only the same stage while active", () => {
    const state = { activeStage: { stage: "polish-parallel", leaseUntil: "2027-01-01T00:10:00.000Z" } };
    const now = Date.parse("2027-01-01T00:05:00.000Z");
    expect(isLeaseActive(state, "polish-parallel", now)).toBe(true);
    expect(isLeaseActive(state, "persist", now)).toBe(false);
    expect(isLeaseActive(state, "polish-parallel", Date.parse("2027-01-01T00:11:00.000Z"))).toBe(false);
  });

  test("StagePausedError keeps its stage and retry delay", () => {
    const err = new StagePausedError("polish-parallel", "failed", 5000, "retry");
    expect(err).toBeInstanceOf(Error);
    expect(err).toMatchObject({ stage: "polish-parallel", message: "failed", retryDelayMs: 5000, action: "retry" });
  });
});
