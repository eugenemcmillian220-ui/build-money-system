-- Background queue for long-running Agent Swarm builds.
CREATE TABLE IF NOT EXISTS public.swarm_build_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  webhook_url TEXT,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  files JSONB,
  tasks JSONB,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_swarm_build_jobs_user_id ON public.swarm_build_jobs(user_id);
CREATE INDEX IF NOT EXISTS idx_swarm_build_jobs_created_at ON public.swarm_build_jobs(created_at DESC);

ALTER TABLE public.swarm_build_jobs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own swarm build jobs" ON public.swarm_build_jobs;
CREATE POLICY "Users can view own swarm build jobs" ON public.swarm_build_jobs
  FOR SELECT USING (user_id = auth.uid());
