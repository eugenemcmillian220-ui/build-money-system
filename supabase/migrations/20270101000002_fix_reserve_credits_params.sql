-- Fix reserve_credits parameter names to match PostgREST RPC calls
-- (p_org_id, p_amount). The app calls supabase.rpc("reserve_credits", {
-- p_org_id, p_amount }), but the old function used (org_id, amount), so
-- PostgREST returned "function not found in schema cache".

DROP FUNCTION IF EXISTS public.reserve_credits(uuid, numeric);

CREATE OR REPLACE FUNCTION public.reserve_credits(p_org_id uuid, p_amount numeric)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  rows_affected INTEGER;
BEGIN
  UPDATE public.organizations
  SET credit_balance = credit_balance - p_amount,
      updated_at = NOW()
  WHERE id = p_org_id AND credit_balance >= p_amount;

  GET DIAGNOSTICS rows_affected = ROW_COUNT;
  RETURN rows_affected > 0;
END;
$$;

GRANT EXECUTE ON FUNCTION public.reserve_credits(uuid, numeric) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
