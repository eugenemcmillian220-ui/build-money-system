import { describe, expect, test } from "vitest";
import { acceptFixesForBrokenFiles } from "@/lib/llm";

describe("Fix-pass filter", () => {
  test("keeps only fixes for files in the broken list", () => {
    const fixed = {
      "src/app/page.tsx": "fixed page",
      "src/app/unrelated.tsx": "should be ignored",
      "src/components/Hero.tsx": "fixed hero",
      "src/app/empty.tsx": "   ",
    };
    const { accepted, dropped } = acceptFixesForBrokenFiles(fixed, [
      "src/app/page.tsx",
      "src/components/Hero.tsx",
      "src/app/empty.tsx",
    ]);

    expect(accepted).toEqual({
      "src/app/page.tsx": "fixed page",
      "src/components/Hero.tsx": "fixed hero",
    });
    expect(dropped).toEqual(["src/app/unrelated.tsx"]);
  });

  test("drops every file when the model returns no broken paths", () => {
    const { accepted, dropped } = acceptFixesForBrokenFiles(
      { "src/lib/db.ts": "changed" },
      ["src/app/page.tsx"]
    );
    expect(accepted).toEqual({});
    expect(dropped).toEqual(["src/lib/db.ts"]);
  });

  test("ignores empty replacement content for broken files", () => {
    const { accepted, dropped } = acceptFixesForBrokenFiles(
      { "src/app/page.tsx": "" },
      ["src/app/page.tsx"]
    );
    expect(accepted).toEqual({});
    expect(dropped).toEqual([]);
  });
});
