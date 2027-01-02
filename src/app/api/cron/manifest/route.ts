import { NextRequest, NextResponse } from "next/server";
import { isAuthorizedCron } from "@/lib/cron-auth";
import { resolvePublicBaseUrl } from "@/lib/manifest/chain";
import { runManifestMaintenance } from "@/lib/manifest/maintenance";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 55;

/**
 * Timer entry point for the manifest recovery sweep: resumes stalled jobs from
 * their failed stage and re-dispatches queued stages. Called by the Render cron
 * job, the worker timer, or instrumentation on the web service.
 */
export async function GET(request: NextRequest) {
  if (!isAuthorizedCron(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const baseUrl = resolvePublicBaseUrl(new URL(request.url).origin);
    const summary = await runManifestMaintenance(baseUrl);
    console.log("[cron/manifest] maintenance", JSON.stringify(summary));
    return NextResponse.json({ ok: true, ...summary });
  } catch (err) {
    console.error("[cron/manifest] maintenance failed:", err);
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
