import { NextRequest, NextResponse } from "next/server";
import { requireAuth, isAuthError } from "@/lib/api-auth";
import { rateLimit } from "@/lib/rate-limit";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { createManifestation } from "@/lib/manifest/store";
import { triggerStage, resolvePublicBaseUrl } from "@/lib/manifest/chain";
import { userCanAccessOrg } from "@/lib/manifest/org-access";

function tooMany(message: string, limit: number, remaining: number, reset: number) {
  return NextResponse.json(
    { error: message },
    {
      status: 429,
      headers: {
        "X-RateLimit-Limit": limit.toString(),
        "X-RateLimit-Remaining": remaining.toString(),
        "X-RateLimit-Reset": reset.toString(),
      },
    },
  );
}

interface ManifestationHandlerOptions {
  maxDuration: number;
  includeStatusUrl?: boolean;
}

export async function handleManifestationRequest(
  request: NextRequest,
  options: ManifestationHandlerOptions
) {
  const authResult = await requireAuth();
  if (isAuthError(authResult)) return authResult;

  const ip = request.headers.get("x-forwarded-for") || "unknown";
  const { success, limit, remaining, reset } = await rateLimit(ip, 5, 60000);
  if (!success) {
    return NextResponse.json(
      { error: "Too many requests. Neural bridge cooling down." },
      {
        status: 429,
        headers: {
          "X-RateLimit-Limit": limit.toString(),
          "X-RateLimit-Remaining": remaining.toString(),
          "X-RateLimit-Reset": reset.toString(),
        },
      },
    );
  }

  const body = await request.json().catch(() => ({}));
  const { prompt, orgId, options: manifestationOptions } = body as {
    prompt?: string;
    orgId?: string;
    options?: Record<string, unknown>;
  };
  if (!prompt) return NextResponse.json({ error: "Prompt is required" }, { status: 400 });

  const userId = (authResult as { user?: { id?: string } }).user?.id ?? null;

  if (orgId) {
    if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const allowed = await userCanAccessOrg(userId, orgId);
    if (!allowed) {
      return NextResponse.json(
        { error: "You do not have access to this organization." },
        { status: 403 },
      );
    }
  }

  // Per-user and per-org limits on top of the per-IP limit above. They protect
  // the model budget when many runs start at once.
  if (userId) {
    const userLimit = Number(process.env.MANIFEST_USER_RATE_LIMIT ?? 10);
    const userRl = await rateLimit(`manifest:user:${userId}`, userLimit, 60000);
    if (!userRl.success) {
      return tooMany("Too many build requests from this account. Try again in a minute.", userRl.limit, userRl.remaining, userRl.reset);
    }
  }
  if (orgId) {
    const orgLimit = Number(process.env.MANIFEST_ORG_RATE_LIMIT ?? 20);
    const orgRl = await rateLimit(`manifest:org:${orgId}`, orgLimit, 60000);
    if (!orgRl.success) {
      return tooMany("Too many build requests for this organization. Try again in a minute.", orgRl.limit, orgRl.remaining, orgRl.reset);
    }
  }

  // Cap concurrent active builds per user so one account cannot drain credits
  // or overload the worker.
  if (userId) {
    const maxActive = Number(process.env.MANIFEST_MAX_ACTIVE_JOBS ?? 2);
    try {
      const { count } = await supabaseAdmin
        .from("manifestations")
        .select("id", { count: "exact", head: true })
        .eq("user_id", userId)
        .in("status", ["pending", "running"]);
      if ((count ?? 0) >= maxActive) {
        return NextResponse.json(
          { error: `You already have ${count} active build(s). Wait for one to finish or cancel it before starting another.` },
          { status: 429 },
        );
      }
    } catch (err) {
      console.warn("[manifest/handler] active job count failed, continuing:", (err as Error).message);
    }
  }

  const row = await createManifestation({
    orgId: orgId ?? null,
    userId,
    prompt,
    options: manifestationOptions ?? {},
  });

  const baseUrl = resolvePublicBaseUrl(new URL(request.url).origin);
  // Fire-and-forget: first stage runs in its own serverless invocation.
  const workerSecret = process.env.WORKER_SHARED_SECRET || process.env.RAILWAY_INTERNAL_SECRET;
  const isProd = process.env.NODE_ENV === "production";

  if (!workerSecret && isProd) {
    console.error("[manifest/handler] CRITICAL: WORKER_SHARED_SECRET is missing in production.");
    return NextResponse.json(
      { error: "Pipeline misconfigured: WORKER_SHARED_SECRET or RAILWAY_INTERNAL_SECRET not set. Contact support." },
      { status: 503 }
    );
  }

  console.info(`[manifest/handler] Initiating manifestation pipeline for job ${row.id} at ${baseUrl}`);
  try {
    triggerStage(baseUrl, "intent-classify", row.id);
  } catch (err) {
    console.error(`[manifest/handler] Failed to trigger initial stage for job ${row.id}:`, err);
  }

  const response: Record<string, unknown> = {
    jobId: row.id,
    status: row.status,
  };

  if (options.includeStatusUrl) {
    response.statusUrl = `${baseUrl}/api/manifest/status?jobId=${row.id}`;
  }

  return NextResponse.json(response);
}
