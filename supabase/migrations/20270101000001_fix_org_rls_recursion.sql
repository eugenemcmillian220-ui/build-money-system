-- Fix infinite recursion in organizations / org_members / organization_members RLS.
-- Older migrations left policies that query org_members or organizations inside
-- each other's policies. Replace them with SECURITY DEFINER helpers.

CREATE OR REPLACE FUNCTION public.check_is_org_member(org_uuid UUID)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.org_members om
    WHERE om.org_id = org_uuid AND om.user_id = auth.uid()
  ) OR EXISTS (
    SELECT 1 FROM public.organizations o
    WHERE o.id = org_uuid AND o.owner_id = auth.uid()
  );
$$;

CREATE OR REPLACE FUNCTION public.check_is_org_owner(org_uuid UUID)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.org_members om
    WHERE om.org_id = org_uuid AND om.user_id = auth.uid() AND om.role = 'owner'
  ) OR EXISTS (
    SELECT 1 FROM public.organizations o
    WHERE o.id = org_uuid AND o.owner_id = auth.uid()
  );
$$;

-- organizations: drop policies that query org_members / organization_members directly
DROP POLICY IF EXISTS "Members can view their organizations" ON public.organizations;
DROP POLICY IF EXISTS "org_select_member" ON public.organizations;

-- org_members: drop self-referencing and cross-table policies, recreate with helpers
DROP POLICY IF EXISTS "Members can view org membership" ON public.org_members;
DROP POLICY IF EXISTS "Owners can manage org members" ON public.org_members;
CREATE POLICY "Owners can manage org members" ON public.org_members
  FOR ALL
  USING (public.check_is_org_owner(org_id))
  WITH CHECK (public.check_is_org_owner(org_id));

-- organization_members (legacy table): replace cross-table policies with helpers
DROP POLICY IF EXISTS "orgmem_select_member" ON public.organization_members;
DROP POLICY IF EXISTS "orgmem_insert_admin" ON public.organization_members;
DROP POLICY IF EXISTS "orgmem_delete_admin" ON public.organization_members;
CREATE POLICY "orgmem_select_member" ON public.organization_members
  FOR SELECT
  USING (user_id = auth.uid() OR public.check_is_org_member(organization_id));
CREATE POLICY "orgmem_insert_admin" ON public.organization_members
  FOR INSERT
  WITH CHECK (user_id = auth.uid() OR public.check_is_org_owner(organization_id));
CREATE POLICY "orgmem_delete_admin" ON public.organization_members
  FOR DELETE
  USING (public.check_is_org_owner(organization_id));
