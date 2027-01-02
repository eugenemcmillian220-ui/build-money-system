import { NextResponse } from "next/server";
import { validateCriticalEnv } from "@/lib/env";
import { getProviderHealth } from "@/lib/ai";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface HealthStatus {
  status: "healthy" | "degraded" | "unhealthy";
  timestamp: string;
  version: string;
  checks: Record<string, { ok: boolean; message?: string }>;
}

export async function GET() {
  const startTime = Date.now();
  const checks: HealthStatus["checks"] = {};

  // 1. Environment variables
  const envResult = validateCriticalEnv();
  checks["env"] = {
    ok: envResult.valid,
    message: envResult.valid
      ? "All critical env vars present"
      : `Missing: ${envResult.missing.join(", ")}`,
  };
  if (envResult.warnings.length > 0) {
    checks["env"].message = `${checks["env"].message} | Warnings: ${envResult.warnings.join(" | ")}`;
  }

  // 2. Supabase connectivity
  try {
    const { getSupabaseAdmin } = await import("@/lib/supabase/admin");
    const admin = getSupabaseAdmin();
    const { error } = await admin.from("organizations").select("id").limit(1);
    checks["supabase"] = {
      ok: !error,
      message: error ? `DB error: ${error.message}` : "Connected",
    };
  } catch (err) {
    checks["supabase"] = {
      ok: false,
      message: `Not available: ${(err as Error).message}`,
    };
  }

  // 3. Stripe connectivity
  try {
    if (process.env.STRIPE_SECRET_KEY) {
      const Stripe = (await import("stripe")).default;
      const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
        apiVersion: "2026-04-22.dahlia",
      });
      await stripe.balance.retrieve();
      checks["stripe"] = { ok: true, message: "Connected" };
    } else {
      checks["stripe"] = { ok: false, message: "STRIPE_SECRET_KEY not set" };
    }
  } catch (err) {
    checks["stripe"] = {
      ok: false,
      message: `Error: ${(err as Error).message}`,
    };
  }

  // 4. AI provider health
  try {
    const aiHealth = getProviderHealth();
    const activeProviders = (aiHealth.activeProviders as number) || 0;
    checks["ai_providers"] = {
      ok: activeProviders > 0,
      message: activeProviders > 0
        ? `${activeProviders} provider(s) active`
        : "No AI providers configured",
    };
  } catch {
    checks["ai_providers"] = { ok: false, message: "Failed to check AI providers" };
  }

  // 5. Worker config and reachability. The worker does not auto-deploy on web
  // pushes, so a version mismatch is reported here to catch drift early.
  const workerBase = (
    process.env.RENDER_WORKER_URL ||
    process.env.WORKER_BASE_URL ||
    process.env.RENDER_BACKEND_URL ||
    ""
  )
    .trim()
    .replace(/\/+$/, "");
  const webVersion = (process.env.RENDER_GIT_COMMIT || process.env.RENDER_GIT_COMMIT_SHA)?.slice(0, 7) || "dev";
  const workerSecretSet = Boolean(process.env.WORKER_SHARED_SECRET || process.env.RAILWAY_INTERNAL_SECRET);
  checks["worker_config"] = {
    ok: workerSecretSet,
    message: workerSecretSet
      ? `Worker URL: ${workerBase || "not set"} | secret configured`
      : "WORKER_SHARED_SECRET is not set",
  };
  if (!workerBase) {
    checks["worker"] = { ok: false, message: "RENDER_WORKER_URL / WORKER_BASE_URL not set" };
  } else {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      let res: Response;
      try {
        res = await fetch(`${workerBase}/health`, { cache: "no-store", signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) {
        checks["worker"] = { ok: false, message: `Worker health returned HTTP ${res.status}` };
      } else {
        const body = (await res.json().catch(() => ({}))) as {
          version?: string;
          secretConfigured?: boolean;
        };
        const workerVersion = body.version || "unknown";
        const match = workerVersion === "unknown" || webVersion === "dev" || workerVersion === webVersion;
        checks["worker"] = {
          ok: match && body.secretConfigured !== false,
          message: match
            ? `Worker reachable | version ${workerVersion}${body.secretConfigured === false ? " | secret missing on worker" : ""}`
            : `Worker version ${workerVersion} does not match web version ${webVersion}. Redeploy the worker.`,
        };
      }
    } catch (err) {
      checks["worker"] = {
        ok: false,
        message: `Worker unreachable: ${(err as Error).message}`,
      };
    }
  }

  // Overall status
  const allOk = Object.values(checks).every((c) => c.ok);
  const someOk = Object.values(checks).some((c) => c.ok);
  const status: HealthStatus["status"] = allOk
    ? "healthy"
    : someOk
    ? "degraded"
    : "unhealthy";

  const health: HealthStatus = {
    status,
    timestamp: new Date().toISOString(),
    version: webVersion,
    checks,
  };

  const httpStatus = status === "unhealthy" ? 503 : 200;

  return NextResponse.json(health, {
    status: httpStatus,
    headers: {
      "Cache-Control": "no-store",
      "X-Response-Time": `${Date.now() - startTime}ms`,
    },
  });
}
