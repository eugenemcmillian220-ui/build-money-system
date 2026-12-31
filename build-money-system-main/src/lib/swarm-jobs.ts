import { after } from "next/server";
import { supabaseAdmin, isDatabaseAvailable } from "@/lib/supabase/db";
import { AgentSwarm, type SwarmTask } from "@/lib/agent-swarm";
import { FileMap, ProjectStatus } from "@/lib/types";

export type SwarmJobStatus = "queued" | "running" | "completed" | "failed";

export interface SwarmBuildJob {
  id: string;
  user_id: string;
  project_id: string;
  prompt: string;
  webhook_url: string | null;
  status: SwarmJobStatus;
  files: FileMap | null;
  tasks: SwarmTask[] | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

// Local dev fallback when Supabase is not configured.
const memoryJobs = new Map<string, SwarmBuildJob>();

export async function createSwarmBuildJob(input: {
  userId: string;
  projectId: string;
  prompt: string;
  webhookUrl?: string;
}): Promise<SwarmBuildJob> {
  if (isDatabaseAvailable() && supabaseAdmin) {
    const { data, error } = await supabaseAdmin
      .from("swarm_build_jobs")
      .insert({
        user_id: input.userId,
        project_id: input.projectId,
        prompt: input.prompt,
        webhook_url: input.webhookUrl || null,
        status: "queued",
      })
      .select()
      .single();

    if (error) throw new Error(`Failed to create swarm build job: ${error.message}`);
    return data as SwarmBuildJob;
  }

  const now = new Date().toISOString();
  const job: SwarmBuildJob = {
    id: crypto.randomUUID(),
    user_id: input.userId,
    project_id: input.projectId,
    prompt: input.prompt,
    webhook_url: input.webhookUrl || null,
    status: "queued",
    files: null,
    tasks: null,
    error: null,
    created_at: now,
    updated_at: now,
  };
  memoryJobs.set(job.id, job);
  return job;
}

export async function getSwarmBuildJob(jobId: string): Promise<SwarmBuildJob | null> {
  if (isDatabaseAvailable() && supabaseAdmin) {
    const { data, error } = await supabaseAdmin
      .from("swarm_build_jobs")
      .select("*")
      .eq("id", jobId)
      .maybeSingle();

    if (error) throw new Error(`Failed to load swarm build job: ${error.message}`);
    return (data as SwarmBuildJob | null) ?? null;
  }

  return memoryJobs.get(jobId) ?? null;
}

async function updateSwarmBuildJob(
  jobId: string,
  updates: Partial<Pick<SwarmBuildJob, "status" | "files" | "tasks" | "error">>,
): Promise<void> {
  const updatedAt = new Date().toISOString();

  if (isDatabaseAvailable() && supabaseAdmin) {
    const { error } = await supabaseAdmin
      .from("swarm_build_jobs")
      .update({ ...updates, updated_at: updatedAt })
      .eq("id", jobId);

    if (error) throw new Error(`Failed to update swarm build job: ${error.message}`);
    return;
  }

  const job = memoryJobs.get(jobId);
  if (job) memoryJobs.set(jobId, { ...job, ...updates, updated_at: updatedAt });
}

async function notifyWebhook(job: SwarmBuildJob): Promise<void> {
  if (!job.webhook_url) return;
  try {
    await fetch(job.webhook_url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jobId: job.id,
        status: job.status,
        projectId: job.project_id,
        files: job.files,
        tasks: job.tasks,
        error: job.error,
      }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (error) {
    console.error("Swarm webhook delivery failed:", error instanceof Error ? error.message : error);
  }
}

async function runSwarmBuildJob(jobId: string): Promise<void> {
  let job: SwarmBuildJob | null = null;
  try {
    job = await getSwarmBuildJob(jobId);
    if (!job) return;

    await updateSwarmBuildJob(jobId, { status: "running" });
    job = { ...job, status: "running" };

    const swarm = new AgentSwarm(job.project_id);
    const files = await swarm.executeSwarmBuild(job.prompt, (status: ProjectStatus) => {
      console.log(`[Swarm Progress] ${status.phase}: ${status.message}`);
    });

    job = { ...job, status: "completed", files, tasks: swarm.getTasks(), error: null };
    await updateSwarmBuildJob(jobId, {
      status: "completed",
      files,
      tasks: swarm.getTasks(),
      error: null,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Swarm build failed";
    console.error("Swarm build job error:", message);
    if (job) job = { ...job, status: "failed", error: message };
    try {
      await updateSwarmBuildJob(jobId, { status: "failed", error: message });
    } catch (updateError) {
      console.error("Failed to record swarm job failure:", updateError);
    }
  } finally {
    if (job) await notifyWebhook(job);
  }
}

/**
 * Run the build after the response is sent, so the request returns at once.
 */
export function queueSwarmBuildJob(jobId: string): void {
  after(async () => {
    await runSwarmBuildJob(jobId);
  });
}
