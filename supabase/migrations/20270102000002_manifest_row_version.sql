-- Add an integer row version for compare-and-swap updates and make the stage
-- lock functions bump it. Timestamp equality is no longer used as a lock token.
--
-- Every conditional write in the app now uses:
--   UPDATE manifestations SET ..., version = version + 1
--   WHERE id = $1 AND version = $2
-- The claim functions below still use SELECT ... FOR UPDATE for a row lock, and
-- they also increment version so any concurrent version-based update sees the
-- row as changed.

ALTER TABLE public.manifestations
  ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 0;

-- Runner claim: only one worker may execute `p_stage` for a job.
CREATE OR REPLACE FUNCTION public.claim_manifestation_stage(
  p_id UUID,
  p_stage TEXT,
  p_lease_ms INTEGER DEFAULT 360000
) RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.manifestations%ROWTYPE;
  v_state JSONB;
  v_active JSONB;
  v_now TIMESTAMPTZ := clock_timestamp();
  v_lease_until TIMESTAMPTZ;
BEGIN
  SELECT * INTO v_row FROM public.manifestations WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'missing';
  END IF;

  v_state := COALESCE(v_row.state, '{}'::jsonb);
  IF v_row.status NOT IN ('pending', 'running') OR COALESCE((v_state->>'cancelled')::boolean, false) THEN
    RETURN 'cancelled';
  END IF;

  v_active := v_state->'activeStage';
  IF v_active IS NOT NULL
     AND v_active->>'stage' = p_stage
     AND COALESCE((v_active->>'leaseUntil')::timestamptz, to_timestamp(0)) > v_now THEN
    RETURN 'duplicate';
  END IF;

  v_lease_until := v_now + make_interval(secs => GREATEST(p_lease_ms, 0) / 1000.0);
  v_state := jsonb_set(
    v_state,
    '{activeStage}',
    jsonb_build_object(
      'stage', p_stage,
      'leaseUntil', to_char(v_lease_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    )
  );
  v_state := jsonb_set(v_state, '{pendingStage}', 'null'::jsonb);
  v_state := jsonb_set(v_state, '{dispatch}', 'null'::jsonb);
  v_state := jsonb_set(v_state, '{heartbeatAt}', to_jsonb(to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));

  UPDATE public.manifestations
  SET state = v_state,
      version = version + 1,
      updated_at = GREATEST(v_now, v_row.updated_at + interval '1 millisecond')
  WHERE id = p_id;

  RETURN 'claimed';
END;
$$;

-- Runner release: clears the active lease only if this runner still owns it.
CREATE OR REPLACE FUNCTION public.release_manifestation_stage(
  p_id UUID,
  p_stage TEXT
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.manifestations%ROWTYPE;
  v_state JSONB;
  v_active JSONB;
  v_now TIMESTAMPTZ := clock_timestamp();
BEGIN
  SELECT * INTO v_row FROM public.manifestations WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  v_state := COALESCE(v_row.state, '{}'::jsonb);
  v_active := v_state->'activeStage';
  IF v_active IS NULL OR v_active->>'stage' IS DISTINCT FROM p_stage THEN
    RETURN FALSE;
  END IF;

  v_state := jsonb_set(v_state, '{activeStage}', 'null'::jsonb);
  UPDATE public.manifestations
  SET state = v_state,
      version = version + 1,
      updated_at = GREATEST(v_now, v_row.updated_at + interval '1 millisecond')
  WHERE id = p_id;

  RETURN TRUE;
END;
$$;

-- Dispatcher claim: only one dispatcher may send `p_stage` to a worker.
-- Returns { claimed: true, attempts } or { claimed: false, reason }.
CREATE OR REPLACE FUNCTION public.claim_manifestation_dispatch(
  p_id UUID,
  p_stage TEXT,
  p_require_due BOOLEAN DEFAULT FALSE,
  p_grace_ms INTEGER DEFAULT 30000,
  p_lease_ms INTEGER DEFAULT 60000
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.manifestations%ROWTYPE;
  v_state JSONB;
  v_active JSONB;
  v_dispatch JSONB;
  v_pending JSONB;
  v_now TIMESTAMPTZ := clock_timestamp();
  v_attempt INTEGER;
  v_due TIMESTAMPTZ;
  v_lease TIMESTAMPTZ;
BEGIN
  SELECT * INTO v_row FROM public.manifestations WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'missing');
  END IF;

  IF v_row.status NOT IN ('pending', 'running') THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'not_running');
  END IF;

  v_state := COALESCE(v_row.state, '{}'::jsonb);
  IF COALESCE((v_state->>'cancelled')::boolean, false) THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'cancelled');
  END IF;

  v_active := v_state->'activeStage';
  IF v_active IS NOT NULL
     AND v_active->>'stage' = p_stage
     AND COALESCE((v_active->>'leaseUntil')::timestamptz, to_timestamp(0)) > v_now THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'runner_active');
  END IF;

  v_dispatch := v_state->'dispatch';
  IF v_dispatch IS NOT NULL
     AND COALESCE((v_dispatch->>'leaseUntil')::timestamptz, to_timestamp(0)) > v_now THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'dispatch_leased');
  END IF;

  v_pending := v_state->'pendingStage';
  IF v_pending IS NOT NULL AND jsonb_typeof(v_pending) = 'object' THEN
    IF v_pending->>'stage' IS DISTINCT FROM p_stage THEN
      RETURN jsonb_build_object('claimed', false, 'reason', 'other_pending');
    END IF;
    IF p_require_due AND COALESCE((v_pending->>'dueAt')::timestamptz, to_timestamp(0)) > v_now THEN
      RETURN jsonb_build_object('claimed', false, 'reason', 'not_due');
    END IF;
    v_attempt := COALESCE((v_pending->>'attempts')::int, 0) + 1;
  ELSE
    IF p_require_due THEN
      RETURN jsonb_build_object('claimed', false, 'reason', 'not_pending');
    END IF;
    v_attempt := 1;
  END IF;

  v_due := v_now + make_interval(secs => GREATEST(p_grace_ms, 0) / 1000.0);
  v_lease := v_now + make_interval(secs => GREATEST(p_lease_ms, 0) / 1000.0);

  v_state := jsonb_set(
    v_state,
    '{dispatch}',
    jsonb_build_object(
      'stage', p_stage,
      'leaseUntil', to_char(v_lease AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    )
  );
  v_state := jsonb_set(
    v_state,
    '{pendingStage}',
    jsonb_build_object(
      'stage', p_stage,
      'dueAt', to_char(v_due AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'attempts', v_attempt
    )
  );

  UPDATE public.manifestations
  SET state = v_state,
      version = version + 1,
      updated_at = GREATEST(v_now, v_row.updated_at + interval '1 millisecond')
  WHERE id = p_id;

  RETURN jsonb_build_object('claimed', true, 'attempts', v_attempt);
END;
$$;

GRANT EXECUTE ON FUNCTION public.claim_manifestation_stage(UUID, TEXT, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.release_manifestation_stage(UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_manifestation_dispatch(UUID, TEXT, BOOLEAN, INTEGER, INTEGER) TO service_role;
