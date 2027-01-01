export const dynamic = "force-dynamic";
import { requireAuth, isAuthError } from "@/lib/api-auth";
import { ok, fail } from "@/lib/api/response";
import { NextRequest } from "next/server";
import {
  loadProjectById,
  saveProjectRecord,
  deleteProjectRecord,
} from "@/lib/project-store";
import { Project } from "@/lib/types";


export const runtime = "nodejs";

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/projects/[id]
 * Get a single project
 */
export async function GET(
  request: NextRequest,
  { params }: RouteParams
): Promise<Response> {
  const authResult = await requireAuth();
  if (isAuthError(authResult)) return authResult;

  try {
    const { id } = await params;
    const project = await loadProjectById(id, authResult.user.id);

    if (!project) {
      return fail("PROJECT_NOT_FOUND", "Project not found", 404);
    }

    return ok({ project });
  } catch (error) {
    console.error("Failed to load project:", error);
    return fail("PROJECT_LOAD_FAILED", "Failed to load project", 500);
  }
}

/**
 * PUT /api/projects/[id]
 * Update a project
 */
export async function PUT(
  request: NextRequest,
  { params }: RouteParams
): Promise<Response> {
  const authResult = await requireAuth();
  if (isAuthError(authResult)) return authResult;

  try {
    const { id } = await params;
    const body = await request.json();
    const { files, description, schema, integrations, status, deployment, githubRepo } = body;

    const project = await loadProjectById(id, authResult.user.id);

    if (!project) {
      return fail("PROJECT_NOT_FOUND", "Project not found", 404);
    }

    const updatedProject: Project = {
      ...project,
      files: files || project.files,
      description: description !== undefined ? description : project.description,
      schema: schema !== undefined ? schema : project.schema,
      integrations: integrations || project.integrations,
      status: status || project.status,
      deployment: deployment || project.deployment,
      githubRepo: githubRepo !== undefined ? githubRepo : project.githubRepo,
    };

    await saveProjectRecord(updatedProject);
    return ok({ project: updatedProject });
  } catch (error) {
    console.error("Failed to update project:", error);
    return fail("PROJECT_UPDATE_FAILED", "Failed to update project", 500);
  }
}

/**
 * DELETE /api/projects/[id]
 * Delete a project
 */
export async function DELETE(
  request: NextRequest,
  { params }: RouteParams
): Promise<Response> {
  const authResult = await requireAuth();
  if (isAuthError(authResult)) return authResult;

  try {
    const { id } = await params;
    const project = await loadProjectById(id, authResult.user.id);
    if (!project) {
      return fail("PROJECT_NOT_FOUND", "Project not found", 404);
    }

    await deleteProjectRecord(id, authResult.user.id);
    return ok({ deleted: true });
  } catch (error) {
    console.error("Failed to delete project:", error);
    return fail("PROJECT_DELETE_FAILED", "Failed to delete project", 500);
  }
}
