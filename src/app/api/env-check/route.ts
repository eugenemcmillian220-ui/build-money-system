export const dynamic = "force-dynamic";
import { NextResponse } from "next/server";
import { keyManager } from "@/lib/key-manager";

export const runtime = "nodejs";

/**
 * GET /api/env-check
 * Check environment variable configuration (safe exposure only - no key values)
 */
export async function GET(): Promise<Response> {
  const envStatus = {
    supabase: {
      url: { configured: !!process.env.NEXT_PUBLIC_SUPABASE_URL },
      anonKey: { configured: !!process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY },
      serviceRole: { configured: !!process.env.SUPABASE_SERVICE_ROLE_KEY },
    },
    aiProviders: {
      ollama: {
        configured: keyManager.isConfigured("ollama"),
        baseUrl: process.env.OLLAMA_BASE_URL || "https://ollama.com/v1",
      },
    },
    deployment: {
      render: { configured: !!process.env.RENDER_API_KEY },
      github: { configured: !!process.env.GITHUB_TOKEN || !!process.env.GITHUB_ACCESS_TOKEN },
    },
    services: {
      renderSandbox: { configured: !!process.env.RENDER_API_KEY },
      stripe: { configured: !!process.env.STRIPE_SECRET_KEY },
      cron: { configured: !!process.env.CRON_SECRET },
      admin: { configured: !!process.env.ADMIN_API_KEYS },
    },
    publicEnv: {
      NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL || null,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
        ? "***configured***"
        : null,
      NEXT_PUBLIC_SITE_URL: process.env.NEXT_PUBLIC_SITE_URL || null,
    },
  };

  const aiConfigured = envStatus.aiProviders.ollama.configured;

  return NextResponse.json({
    ...envStatus,
    ready: aiConfigured,
    message: aiConfigured
      ? "Ollama Cloud configured."
      : "Ollama Cloud not configured. Set OLLAMA_API_KEY.",
    note: "Only configuration status is exposed. Actual key values are never returned.",
  });
}
