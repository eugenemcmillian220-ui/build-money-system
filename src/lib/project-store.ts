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
export async function listProjects(userId?: string): Promise<Project[]> {
  if (isDatabaseAvailable()) return listProjectsDB(100, 0, undefined, userId);
  const projects = getAllProjects();
  return userId ? projects.filter((project) => project.userId === userId) : projects;
}

export async function loadProjectById(id: string, userId?: string): Promise<Project | null> {
  if (isDatabaseAvailable()) return loadProjectDB(id, undefined, userId);
  const project = loadProject(id) ?? null;
  if (project && userId && project.userId !== userId) return null;
  return project;
}

export async function saveProjectRecord(project: Project): Promise<Project> {
  if (isDatabaseAvailable()) return saveProjectDB(project);
  return saveProject(project);
}

export async function deleteProjectRecord(id: string, userId?: string): Promise<void> {
  if (isDatabaseAvailable()) {
    await deleteProjectDB(id, userId);
    return;
  }
  const project = loadProject(id);
  if (project && (!userId || project.userId === userId)) deleteProject(id);
}
