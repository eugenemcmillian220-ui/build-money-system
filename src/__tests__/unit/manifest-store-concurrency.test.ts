import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

interface FakeRow {
  id: string;
  status: string;
  current_stage: string;
  updated_at: string;
  state: Record<string, unknown>;
  version: number;
  logs: unknown[];
  error: string | null;
  project_id: string | null;
  org_id: string | null;
  user_id: string | null;
  prompt: string;
  options: Record<string, unknown>;
  result: Record<string, unknown> | null;
  created_at: string;
}

interface RpcResult {
  data: unknown;
  error: { code?: string; message?: string } | null;
}

const hoisted = vi.hoisted(() => {
  const db = {
    row: null as FakeRow | null,
    updatePatches: [] as Array<Record<string, unknown>>,
    rpcCalls: [] as Array<{ name: string; args: Record<string, unknown> }>,
    beforeUpdate: null as null | (() => void),
    rpcImpl: (_name: string, _args: Record<string, unknown>): Promise<RpcResult> =>
      Promise.resolve({ data: null, error: { message: "unexpected rpc call" } }),
  };
  return { db };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock("@/lib/supabase/db", () => ({ saveProjectDB: vi.fn() }));

function matches(row: FakeRow, filters: Array<{ op: string; col: keyof FakeRow; value: unknown }>): boolean {
  return filters.every(({ op, col, value }) => {
    const current = row[col] as string;
    if (op === "eq") return current === value;
    if (op === "lte") return String(current) <= String(value);
    if (op === "lt") return String(current) < String(value);
    return true;
  });
}

vi.mock("@/lib/supabase/admin", () => {
  const from = () => ({
    select: () => {
      const filters: Array<{ op: string; col: keyof FakeRow; value: unknown }> = [];
      const query = {
        eq(col: keyof FakeRow, value: unknown) {
          filters.push({ op: "eq", col, value });
          return query;
        },
        maybeSingle: async () => {
          await Promise.resolve();
          const row = hoisted.db.row;
          return { data: row && matches(row, filters) ? structuredClone(row) : null, error: null };
        },
        single: async () => {
          await Promise.resolve();
          const row = hoisted.db.row;
          return { data: row && matches(row, filters) ? structuredClone(row) : null, error: null };
        },
      };
      return query;
    },
    update: (patch: Record<string, unknown>) => {
      const filters: Array<{ op: string; col: keyof FakeRow; value: unknown }> = [];
      let wantSelect = false;
      const apply = () => {
        const hook = hoisted.db.beforeUpdate;
        if (hook) {
          hoisted.db.beforeUpdate = null;
          hook();
        }
        hoisted.db.updatePatches.push(structuredClone(patch));
        if (!hoisted.db.row || !matches(hoisted.db.row, filters)) {
          return { data: wantSelect ? [] : null, error: null };
        }
        hoisted.db.row = { ...hoisted.db.row, ...patch } as FakeRow;
        return { data: wantSelect ? [{ id: hoisted.db.row.id }] : null, error: null };
      };
      const query = {
        eq(col: keyof FakeRow, value: unknown) {
          filters.push({ op: "eq", col, value });
          return query;
        },
        lte(col: keyof FakeRow, value: unknown) {
          filters.push({ op: "lte", col, value });
          return query;
        },
        lt(col: keyof FakeRow, value: unknown) {
          filters.push({ op: "lt", col, value });
          return query;
        },
        select() {
          wantSelect = true;
          return query;
        },
        then(resolve: (v: unknown) => void) {
          // Yield once so overlapping callers read the row before the write lands.
          Promise.resolve().then(() => resolve(apply()));
        },
      };
      return query;
    },
  });
  const rpc = (name: string, args: Record<string, unknown>) => {
    hoisted.db.rpcCalls.push({ name, args });
    return hoisted.db.rpcImpl(name, args);
  };
  return { supabaseAdmin: { from, rpc } };
});

import {
  appendLog,
  cancelManifestation,
  claimStageDispatch,
  heartbeat,
  saveStageCheckpoint,
  setStage,
  tryClaimStage,
} from "@/lib/manifest/store";

function seedRow(overrides: Partial<FakeRow> = {}): FakeRow {
  const row: FakeRow = {
    id: "job-1",
    status: "running",
    current_stage: "polish-parallel",
    updated_at: "2027-01-02T00:00:00.000Z",
    state: {},
    version: 0,
    logs: [],
    error: null,
    project_id: null,
    org_id: null,
    user_id: null,
    prompt: "test",
    options: {},
    result: null,
    created_at: "2027-01-02T00:00:00.000Z",
    ...overrides,
  };
  hoisted.db.row = row;
  return row;
}

function atomicRpc(name: string, args: Record<string, unknown>): Promise<RpcResult> {
  const row = hoisted.db.row;
  const now = Date.now();
  if (name === "claim_manifestation_stage") {
    if (!row) return Promise.resolve({ data: "missing", error: null });
    const state = row.state as {
      cancelled?: boolean;
      activeStage?: {stage?: string; leaseUntil?: string} | null;
    };
    if ((row.status !== "pending" && row.status !== "running") || state.cancelled === true) {
      return Promise.resolve({ data: "cancelled", error: null });
    }
    const active = state.activeStage;
    if (active?.stage === args.p_stage && Date.parse(active.leaseUntil ?? "") > now) {
      return Promise.resolve({ data: "duplicate", error: null });
    }
    row.state = {
      ...row.state,
      activeStage: {
        stage: args.p_stage,
        leaseUntil: new Date(now + Number(args.p_lease_ms ?? 0)).toISOString(),
      },
      pendingStage: null,
      dispatch: null,
    };
    row.version += 1;
    row.updated_at = new Date(now).toISOString();
    return Promise.resolve({ data: "claimed", error: null });
  }
  if (name === "claim_manifestation_dispatch") {
    if (!row) return Promise.resolve({ data: { claimed: false, attempts: 0, reason: "missing" }, error: null });
    if (row.status !== "pending" && row.status !== "running") {
      return Promise.resolve({ data: { claimed: false, attempts: 0, reason: "not_running" }, error: null });
    }
    const state = row.state as {
      cancelled?: boolean;
      activeStage?: {stage?: string; leaseUntil?: string} | null;
      dispatch?: {stage?: string; leaseUntil?: string} | null;
      pendingStage?: {stage?: string; dueAt?: string; attempts?: number} | null;
    };
    if (state.cancelled === true) {
      return Promise.resolve({ data: { claimed: false, attempts: 0, reason: "cancelled" }, error: null });
    }
    const active = state.activeStage;
    if (active?.stage === args.p_stage && Date.parse(active.leaseUntil ?? "") > now) {
      return Promise.resolve({ data: { claimed: false, attempts: 0, reason: "runner_active" }, error: null });
    }
    const dispatch = state.dispatch;
    if (dispatch && Date.parse(dispatch.leaseUntil ?? "") > now) {
      return Promise.resolve({ data: { claimed: false, attempts: 0, reason: "dispatch_leased" }, error: null });
    }
    const pending = state.pendingStage;
    let attempts = 1;
    if (pending && typeof pending === "object") {
      if (pending.stage !== args.p_stage) {
        return Promise.resolve({ data: { claimed: false, attempts: 0, reason: "other_pending" }, error: null });
      }
      if (args.p_require_due && Date.parse(pending.dueAt ?? "") > now) {
        return Promise.resolve({ data: { claimed: false, attempts: 0, reason: "not_due" }, error: null });
      }
      attempts = (pending.attempts ?? 0) + 1;
    } else if (args.p_require_due) {
      return Promise.resolve({ data: { claimed: false, attempts: 0, reason: "not_pending" }, error: null });
    }
    row.state = {
      ...row.state,
      dispatch: { stage: args.p_stage, leaseUntil: new Date(now + Number(args.p_lease_ms ?? 0)).toISOString() },
      pendingStage: {
        stage: args.p_stage,
        dueAt: new Date(now + Number(args.p_grace_ms ?? 0)).toISOString(),
        attempts,
      },
    };
    row.version += 1;
    row.updated_at = new Date(now).toISOString();
    return Promise.resolve({ data: { claimed: true, attempts }, error: null });
  }
  return Promise.resolve({ data: null, error: { message: `unexpected rpc ${name}` } });
}

describe("Manifest store concurrency", () => {
  beforeEach(() => {
    hoisted.db.updatePatches.length = 0;
    hoisted.db.rpcCalls.length = 0;
    hoisted.db.beforeUpdate = null;
    hoisted.db.rpcImpl = atomicRpc;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("heartbeat is timestamp-only and does not write state", async () => {
    const state = { files: { "src/app/page.tsx": "stage output" }, step: "mid-stage" };
    const row = seedRow({ state });
    const before = row.updated_at;

    await heartbeat("job-1");

    expect(hoisted.db.updatePatches).toHaveLength(1);
    expect(hoisted.db.updatePatches[0]).not.toHaveProperty("state");
    expect(Object.keys(hoisted.db.updatePatches[0])).toEqual(["updated_at"]);
    expect(hoisted.db.row!.state).toEqual(state);
    expect(hoisted.db.row!.updated_at > before).toBe(true);
  });

  test("heartbeat skips a job that is no longer running", async () => {
    seedRow({ status: "error", state: { files: { "a.ts": "keep" } } });
    const before = hoisted.db.row!.updated_at;

    await heartbeat("job-1");

    expect(hoisted.db.row!.updated_at).toBe(before);
    expect(hoisted.db.row!.state).toEqual({ files: { "a.ts": "keep" } });
  });

  test("overlapping stage claims let only one caller win", async () => {
    seedRow();

    const results = await Promise.all([
      tryClaimStage("job-1", "polish-parallel", 60_000),
      tryClaimStage("job-1", "polish-parallel", 60_000),
    ]);

    expect(results.filter((r) => r === "claimed")).toHaveLength(1);
    expect(results.filter((r) => r === "duplicate")).toHaveLength(1);
    const active = hoisted.db.row!.state.activeStage as { stage: string; leaseUntil: string };
    expect(active.stage).toBe("polish-parallel");
    expect(hoisted.db.row!.version).toBe(1);
  });

  test("a stage claim RPC error throws and does not write", async () => {
    seedRow();
    hoisted.db.rpcImpl = async () => ({
      data: null,
      error: { message: "function claim_manifestation_stage does not exist" },
    });

    await expect(tryClaimStage("job-1", "polish-parallel", 60_000)).rejects.toThrow(
      /Stage claim RPC failed/,
    );
    expect(hoisted.db.updatePatches).toHaveLength(0);
  });

  test("overlapping pending dispatch claims let only one sweep trigger", async () => {
    const now = Date.now();
    seedRow({
      updated_at: new Date(now - 60_000).toISOString(),
      state: { pendingStage: { stage: "polish-parallel", dueAt: new Date(now - 1000).toISOString(), attempts: 1 } },
    });

    const [first, second] = await Promise.all([
      claimStageDispatch("job-1", "polish-parallel", { requireDue: true, graceMs: 30_000 }),
      claimStageDispatch("job-1", "polish-parallel", { requireDue: true, graceMs: 30_000 }),
    ]);

    expect([first.claimed, second.claimed].filter(Boolean)).toHaveLength(1);
    const pending = hoisted.db.row!.state.pendingStage as { attempts: number };
    expect(pending.attempts).toBe(2);
    expect(hoisted.db.row!.version).toBe(1);
  });

  test("stage claim uses the atomic SQL function when it exists", async () => {
    seedRow();
    hoisted.db.rpcImpl = async (name) => {
      if (name === "claim_manifestation_stage") return { data: "claimed", error: null };
      return { data: null, error: { message: "missing" } };
    };

    const result = await tryClaimStage("job-1", "polish-parallel", 1234);

    expect(result).toBe("claimed");
    expect(hoisted.db.rpcCalls).toEqual([
      {
        name: "claim_manifestation_stage",
        args: { p_id: "job-1", p_stage: "polish-parallel", p_lease_ms: 1234 },
      },
    ]);
    expect(hoisted.db.updatePatches).toHaveLength(0);
  });

  test("a duplicate stage claim returns duplicate from the SQL function", async () => {
    seedRow();
    hoisted.db.rpcImpl = async () => ({ data: "duplicate", error: null });

    expect(await tryClaimStage("job-1", "polish-parallel", 1234)).toBe("duplicate");
    expect(hoisted.db.updatePatches).toHaveLength(0);
  });

  test("dispatch claim uses the atomic SQL function and returns the attempt count", async () => {
    seedRow();
    hoisted.db.rpcImpl = async (name) => {
      if (name === "claim_manifestation_dispatch") {
        return { data: { claimed: true, attempts: 3 }, error: null };
      }
      return { data: null, error: { message: "missing" } };
    };

    const result = await claimStageDispatch("job-1", "polish-parallel", {
      requireDue: true,
      graceMs: 2000,
      leaseMs: 5000,
    });

    expect(result).toEqual({ claimed: true, attempts: 3, reason: undefined });
    expect(hoisted.db.rpcCalls).toEqual([
      {
        name: "claim_manifestation_dispatch",
        args: {
          p_id: "job-1",
          p_stage: "polish-parallel",
          p_require_due: true,
          p_grace_ms: 2000,
          p_lease_ms: 5000,
        },
      },
    ]);
    expect(hoisted.db.updatePatches).toHaveLength(0);
  });

  test("a losing dispatch claim from the SQL function does not write", async () => {
    seedRow();
    hoisted.db.rpcImpl = async () => ({
      data: { claimed: false, reason: "dispatch_leased" },
      error: null,
    });

    const result = await claimStageDispatch("job-1", "polish-parallel", { requireDue: true });
    expect(result.claimed).toBe(false);
    expect(result.reason).toBe("dispatch_leased");
    expect(hoisted.db.updatePatches).toHaveLength(0);
  });

  test("a dispatch claim RPC error throws and does not write", async () => {
    seedRow();
    hoisted.db.rpcImpl = async () => ({
      data: null,
      error: { message: "function claim_manifestation_dispatch does not exist" },
    });

    await expect(claimStageDispatch("job-1", "polish-parallel", { requireDue: true })).rejects.toThrow(
      /Dispatch claim RPC failed/,
    );
    expect(hoisted.db.updatePatches).toHaveLength(0);
  });

  test("cancel retries when state changes concurrently and keeps the new state", async () => {
    seedRow({ state: { files: { "a.ts": "old" } } });
    // Simulate another writer changing state and bumping the version between
    // the cancel read and its first compare-and-swap write.
    hoisted.db.beforeUpdate = () => {
      const row = hoisted.db.row!;
      row.version += 1;
      row.state = { ...row.state, files: { "a.ts": "old", "b.ts": "concurrent" } };
    };

    const result = await cancelManifestation("job-1");

    expect(result.alreadyStopped).toBe(false);
    const state = hoisted.db.row!.state as { cancelled?: boolean; files?: Record<string, string> };
    expect(state.cancelled).toBe(true);
    expect(state.files).toEqual({ "a.ts": "old", "b.ts": "concurrent" });
    expect(hoisted.db.row!.status).toBe("error");
    // Version 1 from the concurrent writer, 2 from the winning cancel write.
    expect(hoisted.db.row!.version).toBe(2);
  });

  test("stage checkpoint retries on a concurrent state change and keeps it", async () => {
    seedRow({ state: { files: { "a.ts": "old" } } });
    hoisted.db.beforeUpdate = () => {
      const row = hoisted.db.row!;
      row.version += 1;
      row.state = { ...row.state, files: { "a.ts": "old", "b.ts": "concurrent" } };
    };

    const saved = await saveStageCheckpoint("job-1", "polish-parallel", 1234);

    expect(saved).toBe(true);
    const state = hoisted.db.row!.state as {
      files?: Record<string, string>;
      checkpoints?: Record<string, { durationMs: number }>;
    };
    expect(state.files).toEqual({ "a.ts": "old", "b.ts": "concurrent" });
    expect(state.checkpoints?.["polish-parallel"]?.durationMs).toBe(1234);
    expect(hoisted.db.row!.version).toBe(2);
  });

  test("a stage write does not overwrite a cancel that lands mid-write", async () => {
    seedRow({ state: { files: { "a.ts": "old" } } });
    hoisted.db.beforeUpdate = () => {
      const row = hoisted.db.row!;
      row.version += 1;
      row.status = "error";
      row.state = { ...row.state, cancelled: true, cancelledAt: "2027-01-02T00:01:00.000Z" };
    };

    await setStage("job-1", "polish-parallel", { status: "running", state: { files: { "a.ts": "stale" } } }, "Stage message");

    const state = hoisted.db.row!.state as { cancelled?: boolean; files?: Record<string, string> };
    expect(state.cancelled).toBe(true);
    expect(state.files).toEqual({ "a.ts": "old" });
    expect(hoisted.db.row!.status).toBe("error");
    expect(hoisted.db.row!.logs).toHaveLength(0);
  });

  test("appendLog retries and keeps a concurrent state change", async () => {
    seedRow({ state: { files: { "a.ts": "old" } } });
    hoisted.db.beforeUpdate = () => {
      const row = hoisted.db.row!;
      row.version += 1;
      row.state = { ...row.state, files: { "a.ts": "old", "b.ts": "concurrent" } };
    };

    await appendLog("job-1", "info", "hello");

    const state = hoisted.db.row!.state as { files?: Record<string, string> };
    expect(state.files).toEqual({ "a.ts": "old", "b.ts": "concurrent" });
    expect(hoisted.db.row!.logs).toHaveLength(1);
    expect(hoisted.db.row!.version).toBe(2);
  });
});
