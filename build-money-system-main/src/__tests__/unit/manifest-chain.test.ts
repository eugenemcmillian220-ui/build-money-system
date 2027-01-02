import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  const afterQueue: Array<Promise<unknown>> = [];
  const directCalls: string[] = [];
  return { afterQueue, directCalls };
});

vi.mock("server-only", () => ({}));

vi.mock("next/server", () => ({
  after: (fn: () => unknown) => {
    hoisted.afterQueue.push(Promise.resolve().then(fn));
  },
}));

vi.mock("../../lib/manifest/store", () => ({
  appendLog: vi.fn(async () => {}),
  claimStageDispatch: vi.fn(async () => ({ claimed: true, attempts: 1 })),
  markPaused: vi.fn(async () => {}),
  setPendingStage: vi.fn(async () => {}),
}));

vi.mock("../../lib/manifest/stages", () => {
  const exportNames: Record<string, string> = {
    "intent-classify": "runIntentClassifyStage",
    "intent-scout": "runIntentScoutStage",
    "intent-architect": "runIntentArchitectStage",
    intent: "runIntentStage",
    generate: "runGenerateStage",
    "generate-plan": "runGeneratePlanStage",
    "plan-outline": "runPlanOutlineStage",
    "plan-details": "runPlanDetailsStage",
    "generate-build-code": "runGenerateBuildCodeStage",
    "generate-build-fix": "runGenerateBuildFixStage",
    "generate-build": "runGenerateBuildStage",
    "polish-analyze": "runPolishAnalyzeStage",
    "polish-launch": "runPolishLaunchStage",
    polish: "runPolishStage",
    "polish-parallel": "runPolishParallelStage",
    "verify-build": "runVerifyBuildStage",
    persist: "runPersistStage",
  };
  const mod: Record<string, unknown> = {};
  for (const [stage, name] of Object.entries(exportNames)) {
    mod[name] = async () => {
      hoisted.directCalls.push(stage);
    };
  }
  return mod;
});

import {
  appendLog,
  claimStageDispatch,
  markPaused,
  setPendingStage,
} from "../../lib/manifest/store";
import {
  dispatchClaimedStage,
  resolvePublicBaseUrl,
  scheduleStage,
  triggerStage,
} from "../../lib/manifest/chain";

async function flushAfterQueue(): Promise<void> {
  let guard = 0;
  while (hoisted.afterQueue.length > 0 && guard < 100) {
    guard++;
    const batch = hoisted.afterQueue.splice(0, hoisted.afterQueue.length);
    await Promise.all(batch);
  }
}

describe("resolvePublicBaseUrl", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "");
    vi.stubEnv("RENDER_EXTERNAL_URL", "");
    vi.stubEnv("RENDER_EXTERNAL_HOSTNAME", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("prefers NEXT_PUBLIC_SITE_URL and strips trailing slashes", () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://sovereign-forge-sviy.onrender.com///");
    expect(resolvePublicBaseUrl("https://localhost:10000")).toBe("https://sovereign-forge-sviy.onrender.com");
  });

  test("falls back to RENDER_EXTERNAL_URL, then RENDER_EXTERNAL_HOSTNAME", () => {
    vi.stubEnv("RENDER_EXTERNAL_URL", "https://external.example/");
    expect(resolvePublicBaseUrl("http://localhost:10000")).toBe("https://external.example");

    vi.stubEnv("RENDER_EXTERNAL_URL", "");
    vi.stubEnv("RENDER_EXTERNAL_HOSTNAME", "host.example");
    expect(resolvePublicBaseUrl("http://localhost:10000")).toBe("https://host.example");
  });

  test("rejects localhost config and returns the request origin instead", () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "http://localhost:3000");
    expect(resolvePublicBaseUrl("https://app.example/")).toBe("https://app.example");

    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "http://127.0.0.1:3000");
    expect(resolvePublicBaseUrl("https://app.example")).toBe("https://app.example");
  });
});

describe("Stage dispatch retry and fallback", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(claimStageDispatch).mockResolvedValue({ claimed: true, attempts: 1 });
    hoisted.afterQueue.length = 0;
    hoisted.directCalls.length = 0;
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("WORKER_SHARED_SECRET", "test-secret");
    vi.stubEnv("RENDER_WORKER_URL", "https://worker.example");
    vi.stubEnv("WORKER_BASE_URL", "");
    vi.stubEnv("MANIFEST_STAGE_MAX_RETRIES", "2");
    vi.stubEnv("MANIFEST_STAGE_RETRY_BASE_MS", "1");
    vi.stubEnv("MANIFEST_STAGE_TIMEOUT_MS", "5000");
    vi.stubEnv("MANIFEST_DISPATCH_GRACE_MS", "1000");
    vi.stubEnv("MANIFEST_INLINE_FALLBACK", "false");
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test("dispatches to the worker with the secret and idempotency key", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 202 }));

    triggerStage("https://app.example", "plan-outline", "job-1");
    await flushAfterQueue();

    expect(claimStageDispatch).toHaveBeenCalledWith("job-1", "plan-outline", {
      requireDue: false,
      graceMs: 1000,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://worker.example/run-manifest");
    expect(init.method).toBe("POST");
    expect(init.headers["X-Worker-Secret"]).toBe("test-secret");
    expect(init.headers["Idempotency-Key"]).toBe("job-1:plan-outline");
    expect(JSON.parse(init.body)).toEqual({
      baseUrl: "https://app.example",
      jobId: "job-1",
      stage: "plan-outline",
    });
    expect(hoisted.directCalls).toEqual([]);
    expect(setPendingStage).not.toHaveBeenCalled();
    expect(markPaused).not.toHaveBeenCalled();
  });

  test("retries a failed fetch and succeeds without running the stage inline", async () => {
    fetchMock
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED"))
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED"))
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 202 }));

    triggerStage("https://app.example", "plan-outline", "job-1");
    await flushAfterQueue();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(hoisted.directCalls).toEqual([]);
    expect(appendLog).toHaveBeenCalledWith(
      "job-1",
      "warn",
      expect.stringContaining("Dispatch attempt 1"),
    );
    expect(setPendingStage).not.toHaveBeenCalled();
  });

  test("after all retries fail, the stage stays queued and is not run inline", async () => {
    fetchMock.mockRejectedValue(new Error("fetch failed"));

    triggerStage("https://app.example", "plan-outline", "job-1");
    await flushAfterQueue();

    // 1 initial attempt + 2 retries.
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(hoisted.directCalls).toEqual([]);
    expect(setPendingStage).toHaveBeenCalledWith(
      "job-1",
      "plan-outline",
      expect.any(String),
      1,
    );
    expect(appendLog).toHaveBeenCalledWith(
      "job-1",
      "warn",
      expect.stringContaining("stays queued for retry"),
    );
    expect(markPaused).not.toHaveBeenCalled();
  });

  test("HTTP 5xx responses from the worker are retried and then queued", async () => {
    fetchMock.mockImplementation(async () => new Response("worker at capacity", { status: 503 }));

    triggerStage("https://app.example", "plan-outline", "job-1");
    await flushAfterQueue();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(hoisted.directCalls).toEqual([]);
    expect(setPendingStage).toHaveBeenCalledWith("job-1", "plan-outline", expect.any(String), 1);
    expect(markPaused).not.toHaveBeenCalled();
  });

  test("a permanent worker rejection pauses the job without a refund or retry", async () => {
    fetchMock.mockResolvedValue(new Response("invalid secret", { status: 403 }));

    triggerStage("https://app.example", "plan-outline", "job-1");
    await flushAfterQueue();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(markPaused).toHaveBeenCalledWith(
      "job-1",
      "plan-outline",
      expect.stringContaining("HTTP 403"),
    );
    expect(setPendingStage).not.toHaveBeenCalled();
    expect(hoisted.directCalls).toEqual([]);
  });

  test("inline fallback runs the stage only when MANIFEST_INLINE_FALLBACK=true", async () => {
    vi.stubEnv("MANIFEST_INLINE_FALLBACK", "true");
    fetchMock.mockResolvedValue(new Response("bad gateway", { status: 502 }));

    triggerStage("https://app.example", "persist", "job-1");
    await flushAfterQueue();

    // 1 initial attempt + 2 retries, then inline fallback.
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(hoisted.directCalls).toEqual(["persist"]);
    expect(appendLog).toHaveBeenCalledWith(
      "job-1",
      "warn",
      expect.stringContaining("running it inline"),
    );
    expect(markPaused).not.toHaveBeenCalled();
  });

  test("without a worker URL, dispatch goes to the web worker route", async () => {
    vi.stubEnv("RENDER_WORKER_URL", "");
    vi.stubEnv("WORKER_BASE_URL", "");
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    triggerStage("https://app.example", "plan-outline", "job-1");
    await flushAfterQueue();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("https://app.example/api/manifest/worker?stage=plan-outline");
  });

  test("missing worker secret pauses the job instead of failing and refunding", async () => {
    vi.stubEnv("WORKER_SHARED_SECRET", "");
    vi.stubEnv("RAILWAY_INTERNAL_SECRET", "");

    triggerStage("https://app.example", "plan-outline", "job-1");
    await flushAfterQueue();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(markPaused).toHaveBeenCalledWith(
      "job-1",
      "plan-outline",
      expect.stringContaining("WORKER_SHARED_SECRET is not configured"),
    );
  });

  test("a stage already claimed by another dispatcher is not sent again", async () => {
    vi.mocked(claimStageDispatch).mockResolvedValueOnce({
      claimed: false,
      attempts: 0,
      reason: "dispatch_leased",
    });

    triggerStage("https://app.example", "plan-outline", "job-1");
    await flushAfterQueue();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(hoisted.directCalls).toEqual([]);
    expect(setPendingStage).not.toHaveBeenCalled();
    expect(markPaused).not.toHaveBeenCalled();
  });

  test("dispatchClaimedStage skips the claim step for a sweep-owned dispatch", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 202 }));

    dispatchClaimedStage("https://app.example", "plan-outline", "job-1");
    await flushAfterQueue();

    expect(claimStageDispatch).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("scheduleStage waits before dispatching", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 202 }));

    scheduleStage("https://app.example", "plan-outline", "job-1", 5);
    await flushAfterQueue();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("development mode runs the stage directly and chains to the next stage", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("MANIFEST_INLINE_FALLBACK", "false");

    triggerStage("https://app.example", "verify-build", "job-1");
    await flushAfterQueue();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(hoisted.directCalls).toEqual(["verify-build", "persist"]);
  });
});
