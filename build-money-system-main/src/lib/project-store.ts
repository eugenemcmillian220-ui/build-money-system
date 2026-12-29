import { Project } from "@/lib/types";
import {
  isDatabaseAvailable,
  listProjectsDB,
  loadProjectDB,
  saveProjectDB,
  deleteProjectDB,
} from "@/lib/supabase/db";
import {
  getAllProjects,
  loadProject,
  saveProject,
  deleteProject,
} from "@/lib/memory";

/**
 * Project storage entry points.
 *
 * Use the database when it is configured; otherwise use the in-memory
 * fallback. Pick one source per request so DB and memory data never mix.
 */
export async function listProjects(): Promise<Project[]> {
  return isDatabaseAvailable() ? listProjectsDB() : getAllProjects();
}

export async function loadProjectById(id: string): Promise<Project | null> {
  if (isDatabaseAvailable()) return loadProjectDB(id);
  return loadProject(id) ?? null;
}

export async function saveProjectRecord(project: Project): Promise<Project> {
  if (isDatabaseAvailable()) return saveProjectDB(project);
  return saveProject(project);
}

export async function deleteProjectRecord(id: string): Promise<void> {
  if (isDatabaseAvailable()) {
    await deleteProjectDB(id);
    return;
  }
  deleteProject(id);
}
