import { after } from "next/server";
import { supabaseAdmin, isDatabaseAvailable, updateProjectGitHubRepo } from "@/lib/supabase/db";
import { exportToGitHub, sanitizeGitHubError } from "@/lib/github";
import { loadProjectById } from "@/lib/project-store";

export type GithubExportJobStatus = "queued" | "running" | "completed" | "failed";

export interface GithubExportJob {
  id: string;
  user_id: string;
  project_id: string;
  repo_name: string;
  status: GithubExportJobStatus;
  repo_url: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

// Local dev fallback when Supabase is not configured.
const memoryJobs = new Map<string, GithubExportJob>();

export async function createGithubExportJob(input: {
  userId: string;
  projectId: string;
  repoName: string;
}): Promise<GithubExportJob> {
  if (isDatabaseAvailable() && supabaseAdmin) {
    const { data, error } = await supabaseAdmin
      .from("github_export_jobs")
      .insert({
        user_id: input.userId,
        project_id: input.projectId,
        repo_name: input.repoName,
        status: "queued",
      })
      .select()
      .single();

    if (error) throw new Error(`Failed to create GitHub export job: ${error.message}`);
    return data as GithubExportJob;
  }

  const now = new Date().toISOString();
  const job: GithubExportJob = {
    id: crypto.randomUUID(),
    user_id: input.userId,
    project_id: input.projectId,
    repo_name: input.repoName,
    status: "queued",
    repo_url: null,
    error: null,
    created_at: now,
    updated_at: now,
  };
  memoryJobs.set(job.id, job);
  return job;
}

export async function getGithubExportJob(jobId: string): Promise<GithubExportJob | null> {
  if (isDatabaseAvailable() && supabaseAdmin) {
    const { data, error } = await supabaseAdmin
      .from("github_export_jobs")
      .select("*")
      .eq("id", jobId)
      .maybeSingle();

    if (error) throw new Error(`Failed to load GitHub export job: ${error.message}`);
    return (data as GithubExportJob | null) ?? null;
  }

  return memoryJobs.get(jobId) ?? null;
}

async function updateGithubExportJob(
  jobId: string,
  updates: Partial<Pick<GithubExportJob, "status" | "repo_url" | "error">>,
): Promise<void> {
  const updatedAt = new Date().toISOString();

  if (isDatabaseAvailable() && supabaseAdmin) {
    const { error } = await supabaseAdmin
      .from("github_export_jobs")
      .update({ ...updates, updated_at: updatedAt })
      .eq("id", jobId);

    if (error) throw new Error(`Failed to update GitHub export job: ${error.message}`);
    return;
  }

  const job = memoryJobs.get(jobId);
  if (job) memoryJobs.set(jobId, { ...job, ...updates, updated_at: updatedAt });
}

async function runGithubExportJob(jobId: string): Promise<void> {
  try {
    const job = await getGithubExportJob(jobId);
    if (!job) return;

    await updateGithubExportJob(jobId, { status: "running" });

    const project = await loadProjectById(job.project_id);
    if (!project) throw new Error("Project not found");

    const result = await exportToGitHub(job.repo_name, project.files, project.description, job.user_id);
    if (!result.success) {
      await updateGithubExportJob(jobId, {
        status: "failed",
        error: sanitizeGitHubError(result.error || "GitHub export failed"),
      });
      return;
    }

    if (isDatabaseAvailable()) {
      try {
        await updateProjectGitHubRepo(job.project_id, result.repoUrl);
      } catch (error) {
        console.error("Failed to update project with GitHub info:", error);
      }
    }

    await updateGithubExportJob(jobId, {
      status: "completed",
      repo_url: result.repoUrl,
      error: null,
    });
  } catch (error) {
    const message = sanitizeGitHubError(
      error instanceof Error ? error.message : "GitHub export failed"
    );
    console.error("GitHub export job error:", message);
    await updateGithubExportJob(jobId, { status: "failed", error: message });
  }
}

/**
 * Run the export after the response is sent, so the request returns at once.
 */
export function queueGithubExportJob(jobId: string): void {
  after(async () => {
    await runGithubExportJob(jobId);
  });
}
