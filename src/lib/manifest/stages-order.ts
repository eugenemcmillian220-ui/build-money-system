/**
 * Pure stage order for the manifest pipeline. Kept free of server imports so
 * tests can import it directly.
 */
export type StageName =
  | "intent-classify"
  | "intent-scout"
  | "intent-architect"
  | "intent"
  | "generate"
  | "generate-plan"
  | "plan-outline"
  | "plan-details"
  | "generate-build-code"
  | "generate-build-fix"
  | "generate-build"
  | "polish-analyze"
  | "polish-launch"
  | "polish"
  | "polish-parallel"
  | "verify-build"
  | "persist";

export const STAGE_NAMES: StageName[] = [
  "intent-classify",
  "intent-scout",
  "intent-architect",
  "intent",
  "generate",
  "generate-plan",
  "plan-outline",
  "plan-details",
  "generate-build-code",
  "generate-build-fix",
  "generate-build",
  "polish-analyze",
  "polish-launch",
  "polish",
  "polish-parallel",
  "verify-build",
  "persist",
];

export const nextStage: Record<StageName, StageName | null> = {
  "intent-classify": "intent-scout",
  "intent-scout": "intent-architect",
  "intent-architect": "plan-outline",
  intent: "plan-outline",
  "generate-plan": "generate-build-code",
  "plan-outline": "plan-details",
  "plan-details": "generate-build-code",
  "generate-build-code": "generate-build-fix",
  "generate-build-fix": "polish-parallel",
  "generate-build": "polish-parallel",
  generate: "polish-parallel",
  "polish-analyze": "polish-launch",
  "polish-launch": "persist",
  polish: "persist",
  "polish-parallel": "verify-build",
  "verify-build": "persist",
  persist: null,
};

export function isStageName(value: unknown): value is StageName {
  return typeof value === "string" && (STAGE_NAMES as string[]).includes(value);
}

/** Ordered stages from `start` to the end of the pipeline. */
export function stageSequence(start: StageName): StageName[] {
  const out: StageName[] = [];
  let current: StageName | null = start;
  while (current) {
    out.push(current);
    current = nextStage[current];
  }
  return out;
}
