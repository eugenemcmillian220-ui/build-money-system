-- Fix DA-034 and DA-035:
-- - Wrap DAO multi-table updates in single RPC transactions.
-- - Lock token balance rows with SELECT ... FOR UPDATE before distribution.
-- Also aligns the DAO schema with src/lib/dao-engine.ts.

-- =============================================================================
-- Schema alignment
-- =============================================================================

-- dao_proposals columns expected by the DAO engine
ALTER TABLE public.dao_proposals ADD COLUMN IF NOT EXISTS proposed_by TEXT;
ALTER TABLE public.dao_proposals ADD COLUMN IF NOT EXISTS proposal_type TEXT;
ALTER TABLE public.dao_proposals ADD COLUMN IF NOT EXISTS quorum_required INTEGER;
ALTER TABLE public.dao_proposals ADD COLUMN IF NOT EXISTS execution_payload JSONB;
ALTER TABLE public.dao_proposals ADD COLUMN IF NOT EXISTS executed_at TIMESTAMPTZ;

UPDATE public.dao_proposals
SET proposed_by = COALESCE(proposed_by, proposer_id::text),
    proposal_type = COALESCE(proposal_type, type),
    quorum_required = COALESCE(quorum_required, threshold, 10)
WHERE proposed_by IS NULL OR proposal_type IS NULL OR quorum_required IS NULL;

ALTER TABLE public.dao_proposals ALTER COLUMN quorum_required SET DEFAULT 10;

-- Legacy status constraint only allowed active/passed/rejected/executed.
DO $$
DECLARE
    c RECORD;
BEGIN
    FOR c IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'public.dao_proposals'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) ILIKE '%status%'
    LOOP
        EXECUTE format('ALTER TABLE public.dao_proposals DROP CONSTRAINT %I', c.conname);
    END LOOP;
END $$;

-- Map legacy statuses before adding the new constraint.
UPDATE public.dao_proposals
SET status = CASE status
    WHEN 'active' THEN 'open'
    WHEN 'passed' THEN 'approved'
    ELSE status
END
WHERE status IN ('active', 'passed');

ALTER TABLE public.dao_proposals
    ADD CONSTRAINT dao_proposals_status_check
    CHECK (status IN ('open', 'approved', 'rejected', 'executed', 'expired'));

-- token_ledger columns expected by the DAO engine
ALTER TABLE public.token_ledger ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE public.token_ledger ADD COLUMN IF NOT EXISTS total_earned NUMERIC;
ALTER TABLE public.token_ledger ADD COLUMN IF NOT EXISTS total_spent NUMERIC DEFAULT 0;
ALTER TABLE public.token_ledger ADD COLUMN IF NOT EXISTS last_updated TIMESTAMPTZ;
ALTER TABLE public.token_ledger ALTER COLUMN owner_id DROP NOT NULL;

UPDATE public.token_ledger
SET user_id = COALESCE(user_id, owner_id::text, org_id::text),
    total_earned = COALESCE(total_earned, balance, 0),
    last_updated = COALESCE(last_updated, updated_at, now())
WHERE user_id IS NULL OR total_earned IS NULL OR last_updated IS NULL;

ALTER TABLE public.token_ledger ALTER COLUMN total_earned SET DEFAULT 0;
ALTER TABLE public.token_ledger ALTER COLUMN last_updated SET DEFAULT now();

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'token_ledger_user_type_unique') THEN
        ALTER TABLE public.token_ledger ADD CONSTRAINT token_ledger_user_type_unique UNIQUE (user_id, token_type);
    END IF;
END $$;

-- Voting history table (voter_id is text to match Supabase auth user IDs)
CREATE TABLE IF NOT EXISTS public.voting_history (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    proposal_id UUID NOT NULL REFERENCES public.dao_proposals(id) ON DELETE CASCADE,
    voter_id TEXT NOT NULL,
    vote TEXT NOT NULL CHECK (vote IN ('for', 'against')),
    tokens_used INTEGER NOT NULL DEFAULT 1 CHECK (tokens_used > 0),
    voted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    reward_paid BOOLEAN NOT NULL DEFAULT false,
    UNIQUE (proposal_id, voter_id)
);

ALTER TABLE public.voting_history ADD COLUMN IF NOT EXISTS reward_paid BOOLEAN NOT NULL DEFAULT false;

-- Projects metadata used by the DB-backed memory route
ALTER TABLE public.projects ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;

-- =============================================================================
-- upsert_token_balance: lock existing balance rows before distribution
-- =============================================================================
CREATE OR REPLACE FUNCTION public.upsert_token_balance(
    p_org_id uuid DEFAULT NULL,
    p_owner_id text DEFAULT NULL,
    p_token_type text DEFAULT 'AGT',
    p_amount numeric DEFAULT 0
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
AS $$
DECLARE
    v_user_id text := COALESCE(p_owner_id, p_org_id::text);
BEGIN
    IF v_user_id IS NULL THEN
        RAISE EXCEPTION 'Token owner is required';
    END IF;
    IF p_amount <= 0 THEN
        RAISE EXCEPTION 'Token amount must be positive';
    END IF;

    -- Lock any existing balance rows before updating them (DA-035)
    PERFORM 1
    FROM public.token_ledger
    WHERE user_id = v_user_id AND token_type = p_token_type
    FOR UPDATE;

    INSERT INTO public.token_ledger (user_id, token_type, balance, total_earned, last_updated, org_id)
    VALUES (v_user_id, p_token_type, p_amount, p_amount, now(), p_org_id)
    ON CONFLICT (user_id, token_type)
    DO UPDATE SET
        balance = public.token_ledger.balance + EXCLUDED.balance,
        total_earned = public.token_ledger.total_earned + EXCLUDED.total_earned,
        last_updated = now();
END;
$$;

-- =============================================================================
-- distribute_voting_rewards: idempotent, locks history and token rows
-- =============================================================================
CREATE OR REPLACE FUNCTION public.distribute_voting_rewards(
    p_proposal_id uuid
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
AS $$
DECLARE
    voter RECORD;
BEGIN
    FOR voter IN
        SELECT id, voter_id
        FROM public.voting_history
        WHERE proposal_id = p_proposal_id AND reward_paid = false
        ORDER BY voted_at
        FOR UPDATE
    LOOP
        PERFORM public.upsert_token_balance(
            p_owner_id := voter.voter_id,
            p_token_type := 'UGT',
            p_amount := 1
        );
        UPDATE public.voting_history
        SET reward_paid = true
        WHERE id = voter.id;
    END LOOP;
END;
$$;

-- =============================================================================
-- create_dao_proposal: insert proposal + proposer reward in one transaction
-- =============================================================================
CREATE OR REPLACE FUNCTION public.create_dao_proposal(
    p_title text,
    p_description text,
    p_proposed_by text,
    p_proposal_type text,
    p_org_id uuid DEFAULT NULL,
    p_quorum_required integer DEFAULT 10,
    p_execution_payload jsonb DEFAULT NULL,
    p_metadata jsonb DEFAULT '{}'::jsonb,
    p_expires_at timestamptz DEFAULT (now() + interval '7 days')
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
AS $$
DECLARE
    v_proposal public.dao_proposals;
BEGIN
    INSERT INTO public.dao_proposals (
        title,
        description,
        proposed_by,
        proposal_type,
        org_id,
        quorum_required,
        execution_payload,
        metadata,
        expires_at,
        status
    )
    VALUES (
        p_title,
        p_description,
        p_proposed_by,
        p_proposal_type,
        p_org_id,
        COALESCE(p_quorum_required, 10),
        p_execution_payload,
        COALESCE(p_metadata, '{}'::jsonb),
        COALESCE(p_expires_at, now() + interval '7 days'),
        'open'
    )
    RETURNING * INTO v_proposal;

    PERFORM public.upsert_token_balance(
        p_org_id := p_org_id,
        p_owner_id := p_proposed_by,
        p_token_type := 'AGT',
        p_amount := 5
    );

    RETURN to_jsonb(v_proposal);
END;
$$;

-- =============================================================================
-- cast_vote_atomic: vote insert, tally, auto-approval, rewards in one transaction
-- =============================================================================
CREATE OR REPLACE FUNCTION public.cast_vote_atomic(
    p_proposal_id uuid,
    p_voter_id text,
    p_vote text,
    p_tokens_used integer DEFAULT 1
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
AS $$
DECLARE
    v_proposal public.dao_proposals;
    v_vote public.voting_history;
BEGIN
    IF p_vote NOT IN ('for', 'against') THEN
        RAISE EXCEPTION 'Invalid vote: %', p_vote;
    END IF;
    IF p_tokens_used IS NULL OR p_tokens_used < 1 THEN
        RAISE EXCEPTION 'tokens_used must be at least 1';
    END IF;

    -- Lock the proposal row to serialize concurrent votes and auto-approval
    SELECT * INTO v_proposal
    FROM public.dao_proposals
    WHERE id = p_proposal_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Proposal not found';
    END IF;
    IF v_proposal.status != 'open' THEN
        RAISE EXCEPTION 'Proposal is %, not open', v_proposal.status;
    END IF;
    IF v_proposal.expires_at IS NOT NULL AND v_proposal.expires_at < now() THEN
        RAISE EXCEPTION 'Proposal has expired';
    END IF;

    IF EXISTS (
        SELECT 1 FROM public.voting_history
        WHERE proposal_id = p_proposal_id AND voter_id = p_voter_id
    ) THEN
        RAISE EXCEPTION 'Already voted on this proposal';
    END IF;

    INSERT INTO public.voting_history (proposal_id, voter_id, vote, tokens_used, reward_paid)
    VALUES (p_proposal_id, p_voter_id, p_vote, p_tokens_used, true)
    RETURNING * INTO v_vote;

    IF p_vote = 'for' THEN
        UPDATE public.dao_proposals
        SET votes_for = votes_for + p_tokens_used
        WHERE id = p_proposal_id
        RETURNING * INTO v_proposal;
    ELSE
        UPDATE public.dao_proposals
        SET votes_against = votes_against + p_tokens_used
        WHERE id = p_proposal_id
        RETURNING * INTO v_proposal;
    END IF;

    IF v_proposal.status = 'open' THEN
        IF v_proposal.votes_for >= v_proposal.quorum_required THEN
            UPDATE public.dao_proposals
            SET status = 'approved', executed_at = now()
            WHERE id = p_proposal_id
            RETURNING * INTO v_proposal;
        ELSIF v_proposal.votes_against >= v_proposal.quorum_required THEN
            UPDATE public.dao_proposals
            SET status = 'rejected', executed_at = now()
            WHERE id = p_proposal_id
            RETURNING * INTO v_proposal;
        END IF;
    END IF;

    -- Reward voter with UGT in the same transaction
    PERFORM public.upsert_token_balance(
        p_owner_id := p_voter_id,
        p_token_type := 'UGT',
        p_amount := 1
    );

    IF v_proposal.status = 'approved' THEN
        PERFORM public.distribute_voting_rewards(p_proposal_id);
    END IF;

    RETURN jsonb_build_object(
        'proposal', to_jsonb(v_proposal),
        'vote', to_jsonb(v_vote)
    );
END;
$$;

-- =============================================================================
-- execute_proposal: lock, execute, reward proposer and voters in one transaction
-- =============================================================================
CREATE OR REPLACE FUNCTION public.execute_proposal(
    p_proposal_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
AS $$
DECLARE
    proposal public.dao_proposals;
    result jsonb;
BEGIN
    SELECT * INTO proposal
    FROM public.dao_proposals
    WHERE id = p_proposal_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Proposal not found: %', p_proposal_id;
    END IF;
    IF proposal.status != 'approved' THEN
        RAISE EXCEPTION 'Proposal status is %, not approved', proposal.status;
    END IF;

    UPDATE public.dao_proposals
    SET status = 'executed', executed_at = now()
    WHERE id = p_proposal_id
    RETURNING to_jsonb(dao_proposals.*) INTO result;

    PERFORM public.upsert_token_balance(
        p_owner_id := proposal.proposed_by,
        p_token_type := 'AGT',
        p_amount := 10
    );

    PERFORM public.distribute_voting_rewards(p_proposal_id);

    RETURN result;
END;
$$;
