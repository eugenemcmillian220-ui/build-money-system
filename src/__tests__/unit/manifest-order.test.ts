import { describe, expect, test } from "vitest";
import { STAGE_NAMES, nextStage, stageSequence, isStageName } from "@/lib/manifest/stages-order";

describe("Manifest stage order", () => {
  test("the main path runs classify -> intent -> plan -> build -> fix -> polish -> verify -> persist", () => {
    expect(stageSequence("intent-classify")).toEqual([
      "intent-classify",
      "intent-scout",
      "intent-architect",
      "plan-outline",
      "plan-details",
      "generate-build-code",
      "generate-build-fix",
      "polish-parallel",
      "verify-build",
      "persist",
    ]);
  });

  test("every stage has an order entry and only persist ends the chain", () => {
    for (const stage of STAGE_NAMES) {
      expect(nextStage[stage]).toBeDefined();
    }
    const endings = STAGE_NAMES.filter((stage) => nextStage[stage] === null);
    expect(endings).toEqual(["persist"]);
  });

  test("the chain has no cycles and reaches persist from every stage", () => {
    for (const stage of STAGE_NAMES) {
      const seen = new Set<string>();
      let current: string | null = stage;
      while (current) {
        expect(seen.has(current)).toBe(false);
        seen.add(current);
        current = nextStage[current as keyof typeof nextStage] ?? null;
      }
      expect(seen.has("persist")).toBe(true);
    }
  });

  test("verify-build sits between polish and persist", () => {
    expect(nextStage["polish-parallel"]).toBe("verify-build");
    expect(nextStage["verify-build"]).toBe("persist");
  });

  test("stage name guard accepts known stages and rejects others", () => {
    expect(isStageName("verify-build")).toBe(true);
    expect(isStageName("queued")).toBe(false);
    expect(isStageName(null)).toBe(false);
  });
});
