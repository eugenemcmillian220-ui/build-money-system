import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { requireAuth, isAuthError } from "@/lib/api-auth";
import { loadProjectById } from "@/lib/project-store";
import { codeSandbox } from "@/lib/sandbox";

export const runtime = "nodejs";
export const maxDuration = 280;
export const dynamic = "force-dynamic";

/**
 * Sandbox Environment Creator (Render Sandbox, public beta)
 * Creates an isolated preview sandbox for a project's generated files.
 */
export async function POST(request: NextRequest) {
  const authResult = await requireAuth();
  if (isAuthError(authResult)) return authResult;

  try {
    const { projectId, orgId } = await request.json();

    if (!projectId) return NextResponse.json({ error: "projectId required" }, { status: 400 });

    if (!codeSandbox.isAvailable()) {
      return NextResponse.json(
        { error: "Render Sandbox not configured. Set RENDER_API_KEY." },
        { status: 503 }
      );
    }

    const project = await loadProjectById(projectId, authResult.user.id);
    if (!project) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    const sandbox = await codeSandbox.createPreviewSandbox(project.files, projectId);

    const timeoutSeconds = parseInt(process.env.RENDER_SANDBOX_TIMEOUT_SECONDS || "3600", 10);
    const expiresAt = new Date(Date.now() + (Number.isFinite(timeoutSeconds) ? timeoutSeconds : 3600) * 1000).toISOString();

    let deploymentId: string | null = null;
    if (supabaseAdmin) {
      const { data: deployment, error } = await supabaseAdmin
        .from("deployments")
        .insert({
          project_id: projectId,
          org_id: orgId ?? null,
          url: sandbox.url,
          status: "ready",
          metadata: {
            type: "sandbox",
            provider: "render-sandbox",
            sandbox_id: sandbox.sandboxId,
            expires_at: expiresAt,
          },
        })
        .select()
        .single();

      if (error) {
        console.warn("[sandbox/create] failed to save deployment record:", error.message);
      } else {
        deploymentId = deployment?.id ?? null;
      }
    }

    return NextResponse.json({
      success: true,
      sandboxId: sandbox.sandboxId,
      sandboxUrl: sandbox.url,
      deploymentId,
    });
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 500 });
  }
}
