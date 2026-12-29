export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";

export async function GET() {
  if (process.env.NODE_ENV === "production") {
    return NextResponse.json({ error: "debug endpoint disabled in production" }, { status: 404 });
  }
  try {
    const Sentry = await import("@sentry/nextjs");
    Sentry.captureMessage("Sentry test from /api/debug/sentry", "info");
    return NextResponse.json({ ok: true, message: "Sentry test event sent" });
  } catch {
    return NextResponse.json({ ok: false, message: "Sentry not configured" }, { status: 500 });
  }
}
