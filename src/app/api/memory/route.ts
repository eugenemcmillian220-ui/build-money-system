export const dynamic = "force-dynamic";
import { requireAuth, isAuthError } from "@/lib/api-auth";
import { NextRequest, NextResponse } from "next/server";
import { listProjects, saveProjectRecord } from "@/lib/project-store";
import { Project } from "@/lib/types";
import crypto from "crypto";


export const runtime = "nodejs";

/**
 * GET /api/memory
 * Get all memory data (projects, learning data)
 */
export async function GET(): Promise<Response> {
  const authResult = await requireAuth();
  if (isAuthError(authResult)) return authResult;

  try {
    const projects = await listProjects(authResult.user.id);

    return NextResponse.json({ 
      projects,
      totalProjects: projects.length,
    });
  } catch (error) {
    console.error("Failed to get memory:", error);
    return NextResponse.json(
      { error: "Failed to get memory data" },
      { status: 500 }
    );
  }
}

/**
 * POST /api/memory
 * Store learning data in memory
 */
export async function POST(request: NextRequest): Promise<Response> {
  const authResult = await requireAuth();
  if (isAuthError(authResult)) return authResult;

  try {
    const body = await request.json();
    const { type, data } = body;

    if (!type || data === undefined || data === null) {
      return NextResponse.json(
        { error: "type and data are required" },
        { status: 400 }
      );
    }

    if (type !== "learning") {
      return NextResponse.json(
        { error: "Unsupported memory type" },
        { status: 400 }
      );
    }

    // Learning data is stored as a project-like entry.
    const learningEntry: Project = {
      id: crypto.randomUUID(),
      files: {},
      description: `Learning: ${JSON.stringify(data).slice(0, 100)}`,
      timestamp: Date.now(),
      createdAt: new Date().toISOString(),
      userId: authResult.user.id,
      metadata: { learningType: type, data },
    };

    await saveProjectRecord(learningEntry);
    return NextResponse.json({ success: true, entry: learningEntry }, { status: 201 });
  } catch (error) {
    console.error("Failed to store memory:", error);
    return NextResponse.json(
      { error: "Failed to store memory" },
      { status: 500 }
    );
  }
}
