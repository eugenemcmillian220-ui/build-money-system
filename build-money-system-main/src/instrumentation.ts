import { registerOTel } from "@vercel/otel";

declare global {
  // eslint-disable-next-line no-var
  var __manifestMaintenanceTimer: ReturnType<typeof setInterval> | undefined;
}

/**
 * Start a periodic manifest maintenance sweep on the Node.js web runtime.
 * The sweep resumes stalled jobs from their failed stage and re-dispatches
 * queued stages. It calls the cron HTTP endpoint so the recovery triggers run
 * inside a normal request scope.
 */
function startManifestMaintenanceTimer() {
  if (globalThis.__manifestMaintenanceTimer) return;
  const secret = process.env.CRON_SECRET;
  const baseUrl = (
    process.env.NEXT_PUBLIC_SITE_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    (process.env.RENDER_EXTERNAL_HOSTNAME ? `https://${process.env.RENDER_EXTERNAL_HOSTNAME}` : "")
  ).trim().replace(/\/+$/, "");
  if (!secret || !baseUrl || /^https?:\/\/(localhost|127\.)/i.test(baseUrl)) {
    console.log("[manifest] maintenance timer disabled (CRON_SECRET or public base URL missing).");
    return;
  }
  const intervalMs = Number(process.env.MANIFEST_MAINTENANCE_INTERVAL_MS ?? 120_000);
  globalThis.__manifestMaintenanceTimer = setInterval(async () => {
    try {
      const res = await fetch(`${baseUrl}/api/cron/manifest`, {
        headers: { Authorization: `Bearer ${secret}` },
      });
      if (!res.ok) console.warn(`[manifest] maintenance timer returned HTTP ${res.status}`);
    } catch (err) {
      console.warn("[manifest] maintenance timer failed:", (err as Error).message);
    }
  }, intervalMs);
  if (typeof globalThis.__manifestMaintenanceTimer.unref === "function") {
    globalThis.__manifestMaintenanceTimer.unref();
  }
  console.log(`[manifest] maintenance timer enabled every ${intervalMs}ms -> ${baseUrl}/api/cron/manifest`);
}

export function register() {
  registerOTel({
    serviceName: "build-money-system-sovereign",
  });

  // Lazy-load Sentry only at runtime, not during build
  if (process.env.NEXT_PUBLIC_SENTRY_DSN) {
    import("@sentry/nextjs").then((Sentry) => {
      Sentry.init({
        dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
        tracesSampleRate: 0.1,
        debug: false,
      });
    });
  }

  if (process.env.NEXT_RUNTIME === "nodejs") {
    startManifestMaintenanceTimer();
  }
}
