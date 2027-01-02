import express from 'express';
import cors from 'cors';
import { executePipeline } from './pipeline/executor.js';
import { markFailed } from './pipeline/state.js';
import { createServiceClient } from './lib/supabase.js';

process.on('uncaughtException', (err) => { console.error('[FATAL] Uncaught:', err); process.exit(1); });
process.on('unhandledRejection', (r) => { console.error('[FATAL] Unhandled rejection:', r); process.exit(1); });

const app = express();
app.use(express.json({ limit: '2mb' }));

const allowedOrigin = process.env.NEXT_PUBLIC_APP_URL || process.env.RENDER_EXTERNAL_URL
  || (process.env.RENDER_EXTERNAL_HOSTNAME ? 'https://' + process.env.RENDER_EXTERNAL_HOSTNAME : undefined) || '*';
app.use(cors({ origin: allowedOrigin, methods: ['POST', 'GET'] }));

const MAX_CONCURRENT = Number(process.env.WORKER_MAX_CONCURRENCY ?? 3);
let inFlight = 0;

// ─── Auth helpers ────────────────────────────────────────────────────────────

function getSecret(): string | undefined {
  return process.env.RAILWAY_INTERNAL_SECRET || process.env.WORKER_SHARED_SECRET;
}

/** Bearer-token auth (used by /pipeline/execute and /pipeline/status) */
function authCheck(req: express.Request, res: express.Response): boolean {
  const secret = getSecret();
  if (!secret) { res.status(503).json({ error: 'Server misconfigured: secret not set' }); return false; }
  if (!req.headers.authorization || req.headers.authorization !== 'Bearer ' + secret) {
    res.status(401).json({ error: 'Unauthorized' }); return false;
  }
  return true;
}

/** Header-based auth (used by /run-manifest — matches Vercel chain.ts) */
function workerSecretCheck(req: express.Request, res: express.Response): boolean {
  const secret = getSecret();
  if (!secret) { res.status(503).json({ error: 'Server misconfigured: secret not set' }); return false; }
  const provided = req.headers['x-worker-secret'];
  if (!provided || provided !== secret) {
    res.status(401).json({ error: 'Unauthorized' }); return false;
  }
  return true;
}

// ─── Health / ready / metrics ─────────────────────────────────────────────────

app.get('/health', (_req, res) => {
  const secret = getSecret();
  res.json({
    status: 'ok',
    version: (process.env.RENDER_GIT_COMMIT || process.env.RENDER_GIT_COMMIT_SHA || 'dev').slice(0, 7),
    secretConfigured: Boolean(secret),
    appUrl: (process.env.NEXT_PUBLIC_APP_URL || process.env.NEXT_PUBLIC_SITE_URL || '').trim() || null,
    inFlight,
    maxConcurrent: MAX_CONCURRENT,
    timestamp: new Date().toISOString(),
  });
});

app.get('/ready', (_req, res) => {
  const secret = getSecret();
  const ready = Boolean(secret) && inFlight < MAX_CONCURRENT;
  res.status(ready ? 200 : 503).json({
    ready,
    checks: {
      sharedSecretConfigured: Boolean(secret),
      underConcurrencyLimit: inFlight < MAX_CONCURRENT,
    },
    timestamp: new Date().toISOString(),
  });
});

app.get('/metrics', (_req, res) => {
  res.json({
    inflightJobs: inFlight,
    maxConcurrentJobs: MAX_CONCURRENT,
    timestamp: new Date().toISOString(),
  });
});

// ─── /run-manifest — manifest pipeline stage dispatch ────────────────────────
// App chain.ts sends: POST /run-manifest
//   headers: X-Worker-Secret, Idempotency-Key
//   body: { baseUrl, jobId, stage }
//
// This endpoint calls back to Vercel's /api/manifest/worker?stage=<stage>
// so each pipeline stage runs in its own Vercel serverless invocation.

/** The web app can report a private localhost origin. Use the public app URL
 *  in that case so the stage callback can reach the web service. */
function resolveCallbackBaseUrl(baseUrl: string): string {
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])/i.test(baseUrl);
  const configured = (process.env.NEXT_PUBLIC_APP_URL || process.env.NEXT_PUBLIC_SITE_URL || '').trim().replace(/\/+$/, '');
  if (isLocal && configured) return configured;
  return baseUrl.replace(/\/+$/, '');
}

const idempotencyCache = new Map<string, { expiresAt: number; response: Record<string, unknown> }>();
const IDEMPOTENCY_TTL_MS = 5 * 60 * 1000; // 5 min
const STAGE_CALLBACK_TIMEOUT_MS = Number(process.env.WORKER_STAGE_CALLBACK_TIMEOUT_MS ?? 300_000);

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of idempotencyCache) { if (v.expiresAt <= now) idempotencyCache.delete(k); }
}, 30_000).unref();

app.post('/run-manifest', async (req, res) => {
  if (!workerSecretCheck(req, res)) return;

  const idempotencyKey = (req.headers['idempotency-key'] as string | undefined)?.trim();
  if (!idempotencyKey) {
    res.status(400).json({ error: 'Missing idempotency-key header' }); return;
  }

  const cached = idempotencyCache.get(idempotencyKey);
  if (cached && cached.expiresAt > Date.now()) {
    res.status(200).json({ ...cached.response, deduped: true }); return;
  }

  if (inFlight >= MAX_CONCURRENT) {
    res.status(429).json({ error: 'Worker at capacity', inFlight, maxConcurrent: MAX_CONCURRENT }); return;
  }

  const { baseUrl, jobId, stage } = req.body as { baseUrl?: string; jobId?: string; stage?: string };
  if (!baseUrl || !jobId || !stage) {
    res.status(400).json({ error: 'Missing baseUrl, jobId, or stage' }); return;
  }

  const secret = getSecret()!;
  const callbackBaseUrl = resolveCallbackBaseUrl(baseUrl);
  inFlight++;
  const startedAt = new Date().toISOString();

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), STAGE_CALLBACK_TIMEOUT_MS);

    let callbackRes: Response;
    try {
      callbackRes = await fetch(
        `${callbackBaseUrl}/api/manifest/worker?stage=${encodeURIComponent(stage)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Worker-Secret': secret,
          },
          body: JSON.stringify({ jobId }),
          signal: controller.signal,
        },
      );
    } finally {
      clearTimeout(timer);
    }

    const responseText = await callbackRes.text().catch(() => '');
    if (!callbackRes.ok) {
      throw new Error(`Manifest stage callback HTTP ${callbackRes.status}: ${responseText.slice(0, 300)}`);
    }

    let callback: unknown = responseText;
    try { callback = JSON.parse(responseText); } catch { /* keep as text */ }

    const response = {
      ok: true,
      deduped: false,
      startedAt,
      finishedAt: new Date().toISOString(),
      jobId,
      stage,
      callback,
    };

    idempotencyCache.set(idempotencyKey, { expiresAt: Date.now() + IDEMPOTENCY_TTL_MS, response });
    res.status(202).json(response);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const cause = err instanceof Error ? (err as Error & { cause?: { message?: string; code?: string } }).cause : undefined;
    const causeText = cause ? ` (cause: ${cause.code || cause.message || String(cause)})` : '';
    console.error(`[run-manifest] stage=${stage} job=${jobId} callback=${callbackBaseUrl}/api/manifest/worker error:`, message + causeText);
    res.status(502).json({ error: message, callbackBaseUrl });
  } finally {
    inFlight--;
  }
});

// ─── /pipeline/execute — worker-hosted 25-phase pipeline ─────────────────────

app.get('/pipeline/status/:jobId', async (req, res) => {
  if (!authCheck(req, res)) return;
  try {
    const supabase = createServiceClient();
    const { data, error } = await supabase.from('pipeline_jobs')
      .select('id,status,current_phase,current_phase_name,completed_phases,error,created_at,updated_at,completed_at')
      .eq('id', req.params.jobId).single();
    if (error || !data) { res.status(404).json({ error: 'Job not found' }); return; }
    res.json(data);
  } catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
});

app.post('/pipeline/execute', async (req, res) => {
  if (!authCheck(req, res)) return;
  const { jobId, userId, spec } = req.body as { jobId?: string; userId?: string; spec?: Record<string, unknown> };
  if (!jobId || !userId || !spec) { res.status(400).json({ error: 'Missing jobId, userId, or spec' }); return; }
  if (inFlight >= MAX_CONCURRENT) {
    res.status(503).json({ error: 'Pipeline worker at capacity. Retry in a moment.', inFlight, maxConcurrent: MAX_CONCURRENT });
    return;
  }
  res.status(202).json({ message: 'Pipeline started', jobId });
  inFlight++;
  executePipeline({ jobId, userId, spec })
    .catch(async (err) => {
      console.error('[server] pipeline', jobId, 'fatal:', err);
      await markFailed(jobId, err instanceof Error ? err.message : String(err));
    })
    .finally(() => { inFlight--; });
});

if (!getSecret()) {
  console.error('[worker] WARNING: WORKER_SHARED_SECRET / RAILWAY_INTERNAL_SECRET is not set. All stage callbacks will be rejected with 503.');
}

// Timer: call the web app's manifest maintenance endpoint so stalled jobs resume
// and queued stages are re-dispatched even when no user polls job status.
const CRON_SECRET = process.env.CRON_SECRET;
const MAINTENANCE_URL = (process.env.NEXT_PUBLIC_APP_URL || process.env.NEXT_PUBLIC_SITE_URL || '').trim().replace(/\/+$/, '');
if (CRON_SECRET && MAINTENANCE_URL) {
  const INTERVAL_MS = Number(process.env.WORKER_MAINTENANCE_INTERVAL_MS ?? 120_000);
  setInterval(async () => {
    try {
      const res = await fetch(`${MAINTENANCE_URL}/api/cron/manifest`, {
        headers: { Authorization: `Bearer ${CRON_SECRET}` },
      });
      if (!res.ok) console.warn('[worker] manifest maintenance returned HTTP ' + res.status);
    } catch (err) {
      console.warn('[worker] manifest maintenance failed:', err instanceof Error ? err.message : String(err));
    }
  }, INTERVAL_MS).unref();
  console.log('Manifest maintenance timer enabled every ' + INTERVAL_MS + 'ms -> ' + MAINTENANCE_URL + '/api/cron/manifest');
} else {
  console.warn('[worker] Manifest maintenance timer disabled (set CRON_SECRET and NEXT_PUBLIC_APP_URL).');
}

const PORT = Number(process.env.PORT || 3001);
app.listen(PORT, '0.0.0.0', () => {
  console.log('Render pipeline worker running on port ' + PORT);
  console.log('CORS origin: ' + allowedOrigin);
  console.log('Max concurrent: ' + MAX_CONCURRENT);
  console.log('Routes: /health /ready /metrics /run-manifest /pipeline/execute /pipeline/status/:id');
});
