import { supabaseAdmin } from "./supabase/admin";

export type ProposalType = "investment" | "tech_adoption" | "governance" | "treasury";
export type ProposalStatus = "open" | "approved" | "rejected" | "executed" | "expired";
export type VoteType = "for" | "against";
export type TokenType = "AGT" | "UGT";

export interface DaoProposal {
  id: string;
  title: string;
  description: string | null;
  proposed_by: string | null;
  proposal_type: string | null;
  status: ProposalStatus;
  votes_for: number;
  votes_against: number;
  quorum_required: number;
  execution_payload: Record<string, unknown> | null;
  metadata: Record<string, unknown> | null;
  org_id: string | null;
  created_at: string;
  expires_at: string | null;
  executed_at: string | null;
}

export interface TokenBalance {
  id: string;
  user_id: string;
  token_type: TokenType;
  balance: number;
  total_earned: number;
  total_spent: number;
  last_updated: string;
}

export interface VoteRecord {
  id: string;
  proposal_id: string;
  voter_id: string;
  vote: VoteType;
  tokens_used: number;
  voted_at: string;
}

export class DaoEngine {
  /**
   * Create a new DAO proposal.
   * The proposal insert and proposer reward run in one RPC transaction.
   */
  async createProposal(params: {
    title: string;
    description: string;
    proposedBy: string;
    type: ProposalType;
    orgId?: string;
    quorumRequired?: number;
    executionPayload?: Record<string, unknown>;
    expiresInDays?: number;
    metadata?: Record<string, unknown>;
  }): Promise<DaoProposal> {
    const expiresAt = params.expiresInDays
      ? new Date(Date.now() + params.expiresInDays * 86400000).toISOString()
      : new Date(Date.now() + 7 * 86400000).toISOString(); // default 7 days

    const { data, error } = await supabaseAdmin.rpc("create_dao_proposal", {
      p_title: params.title,
      p_description: params.description,
      p_proposed_by: params.proposedBy,
      p_proposal_type: params.type,
      p_org_id: params.orgId || null,
      p_quorum_required: params.quorumRequired || 10,
      p_execution_payload: params.executionPayload || null,
      p_metadata: params.metadata || {},
      p_expires_at: expiresAt,
    });

    if (error) throw new Error(`Failed to create proposal: ${error.message}`);

    const proposal = data as DaoProposal;
    console.log(`[DAO] Proposal created: ${proposal.id} "${params.title}"`);
    return proposal;
  }

  /**
   * Get proposals with optional filtering
   */
  async getProposals(params?: {
    status?: ProposalStatus;
    orgId?: string;
    limit?: number;
    offset?: number;
  }): Promise<DaoProposal[]> {
    let query = supabaseAdmin
      .from("dao_proposals")
      .select("*")
      .order("created_at", { ascending: false });

    if (params?.status) query = query.eq("status", params.status);
    if (params?.orgId) query = query.eq("org_id", params.orgId);
    if (params?.limit) query = query.limit(params.limit);
    if (params?.offset) query = query.range(params.offset, params.offset + (params?.limit || 20) - 1);

    const { data, error } = await query;
    if (error) throw new Error(`Failed to fetch proposals: ${error.message}`);
    return (data || []) as DaoProposal[];
  }

  /**
   * Get a single proposal by ID
   */
  async getProposal(proposalId: string): Promise<DaoProposal> {
    const { data, error } = await supabaseAdmin
      .from("dao_proposals")
      .select("*")
      .eq("id", proposalId)
      .single();

    if (error) throw new Error(`Proposal not found: ${error.message}`);
    return data as DaoProposal;
  }

  /**
   * Cast a vote on a proposal.
   * Vote insert, tally, auto-approval and rewards run in one RPC transaction.
   */
  async castVote(params: {
    proposalId: string;
    voterId: string;
    vote: VoteType;
    tokensUsed?: number;
  }): Promise<{ proposal: DaoProposal; vote: VoteRecord }> {
    const { data, error } = await supabaseAdmin.rpc("cast_vote_atomic", {
      p_proposal_id: params.proposalId,
      p_voter_id: params.voterId,
      p_vote: params.vote,
      p_tokens_used: params.tokensUsed || 1,
    });

    if (error) {
      if (error.message.includes("Already voted")) {
        throw new Error("Already voted on this proposal");
      }
      throw new Error(`Failed to cast vote: ${error.message}`);
    }

    const result = data as { proposal: DaoProposal; vote: VoteRecord };
    console.log(`[DAO] Vote cast on ${params.proposalId}: ${params.vote} by ${params.voterId}`);
    return result;
  }

  /**
   * Get voting history for a proposal or voter
   */
  async getVotes(params: {
    proposalId?: string;
    voterId?: string;
  }): Promise<VoteRecord[]> {
    let query = supabaseAdmin
      .from("voting_history")
      .select("*")
      .order("voted_at", { ascending: false });

    if (params.proposalId) query = query.eq("proposal_id", params.proposalId);
    if (params.voterId) query = query.eq("voter_id", params.voterId);

    const { data, error } = await query;
    if (error) throw new Error(`Failed to fetch votes: ${error.message}`);
    return (data || []) as VoteRecord[];
  }

  /**
   * Distribute Governance Tokens (AGT or UGT).
   * The RPC locks any existing balance rows with SELECT ... FOR UPDATE.
   */
  async distributeTokens(params: {
    ownerId: string;
    type: TokenType;
    amount: number;
    orgId?: string;
  }): Promise<void> {
    const { error } = await supabaseAdmin.rpc("upsert_token_balance", {
      p_org_id: params.orgId || null,
      p_owner_id: params.ownerId,
      p_token_type: params.type,
      p_amount: params.amount,
    });

    if (error) {
      console.error(`[DAO] Token distribution failed: ${error.message}`);
      // Non-fatal — don't throw, just log
    }
  }

  /**
   * Get token balances for a user
   */
  async getBalances(userId: string): Promise<{ AGT: number; UGT: number }> {
    const { data, error } = await supabaseAdmin
      .from("token_ledger")
      .select("token_type, balance")
      .eq("user_id", userId);

    if (error) throw new Error(`Failed to fetch balances: ${error.message}`);

    const balances = { AGT: 0, UGT: 0 };
    for (const row of data || []) {
      if (row.token_type === "AGT") balances.AGT = Number(row.balance);
      if (row.token_type === "UGT") balances.UGT = Number(row.balance);
    }
    return balances;
  }

  /**
   * Execute an approved proposal.
   * Execution, proposer reward and voter rewards run in one RPC transaction.
   */
  async executeProposal(proposalId: string): Promise<DaoProposal> {
    const { data, error } = await supabaseAdmin.rpc("execute_proposal", {
      p_proposal_id: proposalId,
    });

    if (error) throw new Error(`Failed to execute proposal: ${error.message}`);

    console.log(`[DAO] Proposal ${proposalId} executed`);
    return data as unknown as DaoProposal;
  }

  /**
   * Expire stale proposals (for cron job)
   */
  async expireStaleProposals(): Promise<number> {
    const { data, error } = await supabaseAdmin
      .from("dao_proposals")
      .update({ status: "expired" })
      .eq("status", "open")
      .lt("expires_at", new Date().toISOString())
      .select("id");

    if (error) throw new Error(`Failed to expire proposals: ${error.message}`);
    const count = data?.length || 0;
    if (count > 0) console.log(`[DAO] Expired ${count} stale proposals`);
    return count;
  }

  /**
   * Get DAO statistics
   */
  async getStats(): Promise<{
    totalProposals: number;
    openProposals: number;
    approvedProposals: number;
    totalVotes: number;
    totalAGTDistributed: number;
    totalUGTDistributed: number;
  }> {
    const [proposals, votes, agtData, ugtData] = await Promise.all([
      supabaseAdmin.from("dao_proposals").select("status"),
      supabaseAdmin.from("voting_history").select("id", { count: "exact", head: true }),
      supabaseAdmin.from("token_ledger").select("total_earned").eq("token_type", "AGT"),
      supabaseAdmin.from("token_ledger").select("total_earned").eq("token_type", "UGT"),
    ]);

    const allProposals = proposals.data || [];
    return {
      totalProposals: allProposals.length,
      openProposals: allProposals.filter((p) => p.status === "open").length,
      approvedProposals: allProposals.filter((p) => p.status === "approved" || p.status === "executed").length,
      totalVotes: votes.count || 0,
      totalAGTDistributed: (agtData.data || []).reduce((sum, r) => sum + Number(r.total_earned), 0),
      totalUGTDistributed: (ugtData.data || []).reduce((sum, r) => sum + Number(r.total_earned), 0),
    };
  }
}

export const daoEngine = new DaoEngine();
