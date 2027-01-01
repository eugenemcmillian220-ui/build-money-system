export const dynamic = "force-dynamic";
import { NextResponse } from "next/server";
import { isDatabaseAvailable } from "@/lib/supabase/db";
import { isRenderAvailable } from "@/lib/deploy";
import { isGitHubAvailable } from "@/lib/github";
import { keyManager } from "@/lib/key-manager";

export const runtime = "nodejs";

/**
 * GET /api/status
 * Returns the operational status of all integrations and Ollama Cloud AI.
 */
import { requireAuth, isAuthError } from "@/lib/api-auth";

export async function GET(): Promise<Response> {
  const authResult = await requireAuth();
  if (isAuthError(authResult)) return authResult;

  const aiAvailable = keyManager.isConfigured("ollama");

  return NextResponse.json({
    status: "ok",
    timestamp: new Date().toISOString(),
    ai: {
      available: aiAvailable,
      provider: "ollama",
      message: aiAvailable
        ? "Ollama Cloud AI is available"
        : "Ollama Cloud not configured. Set OLLAMA_API_KEY.",
    },
    integrations: {
      database: {
        available: isDatabaseAvailable(),
        message: isDatabaseAvailable()
          ? "Database persistence is available"
          : "Database not configured. Set SUPABASE_SERVICE_ROLE_KEY.",
      },
      render: {
        available: isRenderAvailable(),
        message: isRenderAvailable()
          ? "Render deployment is available"
          : "Render not configured. Set RENDER_API_KEY.",
      },
      renderSandbox: {
        available: isRenderAvailable(),
        message: isRenderAvailable()
          ? "Render Sandbox is available"
          : "Render Sandbox not configured. Set RENDER_API_KEY.",
      },
      github: {
        available: isGitHubAvailable(),
        message: isGitHubAvailable()
          ? "GitHub export is available"
          : "GitHub not configured. Set GITHUB_TOKEN.",
      },
    },
  });
}
