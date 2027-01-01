import { NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { ok, fail } from '@/lib/api/response'
import { ErrorCode } from '@/lib/error-codes'
import { pipelineStartSchema } from '@/lib/schemas'
import { checkAndDeductCredits, refundCredits } from '@/lib/credits'
import { createClient as createSvcClient } from '@supabase/supabase-js'

export const maxDuration = 55
export const dynamic = 'force-dynamic'

const PIPELINE_COST_CREDITS = 10
const HANDOFF_TIMEOUT_MS = 10_000

function svc() {
  return createSvcClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false } })
}

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return fail(ErrorCode.NOT_AUTHENTICATED, 'Unauthorized', 401)

  const body = await req.json().catch(() => null)
  const parsed = pipelineStartSchema.safeParse({ projectId: crypto.randomUUID(), spec: body?.spec })
  if (!parsed.success) return fail(ErrorCode.INVALID_INPUT, 'Invalid pipeline start payload', 400, parsed.error.flatten())
  const { spec } = parsed.data

  const workerUrl = process.env.RENDER_WORKER_URL || process.env.RENDER_BACKEND_URL || process.env.RAILWAY_BACKEND_URL
  const workerSecret = process.env.RENDER_INTERNAL_SECRET || process.env.RAILWAY_INTERNAL_SECRET || process.env.WORKER_SHARED_SECRET
  if (!workerUrl || !workerSecret) {
    console.error('[pipeline/start] RENDER_WORKER_URL or WORKER_SHARED_SECRET not set')
    return fail(ErrorCode.INTERNAL_ERROR, 'Pipeline service not configured', 503)
  }

  const creditResult = await checkAndDeductCredits(user.id, PIPELINE_COST_CREDITS)
  if (!creditResult.success) {
    return fail(ErrorCode.FORBIDDEN, creditResult.error ?? 'Insufficient credits', 402, { remainingCredits: 0 })
  }

  const { data: job, error: jobError } = await supabase.from('pipeline_jobs').insert({
    user_id: user.id, status: 'queued', spec, current_phase: 0,
    completed_phases: [], created_at: new Date().toISOString(),
  }).select().single()

  if (jobError || !job) {
    await refundCredits(user.id, PIPELINE_COST_CREDITS).catch((e) =>
      console.error('[pipeline/start] refund after job create failure:', e))
    return fail(ErrorCode.INTERNAL_ERROR, 'Failed to create job', 500)
  }

  try {
    const ctrl = new AbortController()
    const tid = setTimeout(() => ctrl.abort(), HANDOFF_TIMEOUT_MS)
    const workerRes = await fetch(workerUrl.replace(/\/+$/, '') + '/pipeline/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + workerSecret },
      body: JSON.stringify({ jobId: job.id, userId: user.id, spec }),
      signal: ctrl.signal,
    })
    clearTimeout(tid)
    if (!workerRes.ok) {
      const errText = await workerRes.text().catch(() => '')
      throw new Error('Render worker ' + workerRes.status + ': ' + errText.slice(0, 200))
    }
  } catch (handoffErr) {
    const msg = handoffErr instanceof Error ? handoffErr.message : String(handoffErr)
    console.error('[pipeline/start] Render worker handoff failed:', msg)
    await svc().from('pipeline_jobs')
      .update({ status: 'failed', error: 'Render worker handoff failed: ' + msg, updated_at: new Date().toISOString() })
      .eq('id', job.id)
    await refundCredits(user.id, PIPELINE_COST_CREDITS).catch((e) =>
      console.error('[pipeline/start] refund after handoff failure:', e))
    return fail(ErrorCode.INTERNAL_ERROR, 'Pipeline service unavailable. Credits refunded.', 503, { jobId: job.id })
  }

  return ok({ jobId: job.id, remainingCredits: creditResult.remainingCredits }, 202)
}
