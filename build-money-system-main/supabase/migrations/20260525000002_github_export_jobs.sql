-- DA-064: Background job records for GitHub project exports.
CREATE TABLE IF NOT EXISTS public.github_export_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    project_id UUID NOT NULL,
    repo_name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'running', 'completed', 'failed')),
    repo_url TEXT,
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_github_export_jobs_user_created
    ON public.github_export_jobs (user_id, created_at DESC);

ALTER TABLE public.github_export_jobs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own github export jobs" ON public.github_export_jobs;
CREATE POLICY "Users can view own github export jobs"
    ON public.github_export_jobs FOR SELECT
    USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Service role manages github export jobs" ON public.github_export_jobs;
CREATE POLICY "Service role manages github export jobs"
    ON public.github_export_jobs FOR ALL
    USING (auth.role() = 'service_role');
