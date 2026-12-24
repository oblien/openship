import { describe, expect, it, vi } from "vitest";
import { projectMatchesChanges } from "@repo/platform/engine/modules/git/changed-files";
import { compareForRouting } from "@repo/platform/engine/modules/deployments/smart-route";

describe("projectMatchesChanges", () => {
  it("ignores a sibling project while matching the selected project", () => {
    expect(projectMatchesChanges("services/backend", ["services/client/page.tsx"])).toBe(false);
    expect(projectMatchesChanges("services/backend", ["services/backend/src/index.ts"])).toBe(true);
  });

  it.each(["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"])(
    "treats repository-wide build input %s as relevant",
    (file) => {
      expect(projectMatchesChanges("services/backend", [file])).toBe(true);
    },
  );

  it("matches explicitly configured shared paths", () => {
    expect(
      projectMatchesChanges(
        "services/backend",
        ["packages/shared/src/index.ts"],
        ["packages/shared"],
      ),
    ).toBe(true);
  });
});

describe("compareForRouting", () => {
  it("does not use an incomplete comparison for service selection", async () => {
    const compare = vi.fn().mockResolvedValue({ files: ["services/client/page.tsx"], truncated: true });
    await expect(compareForRouting({ compare }, "before", "after")).resolves.toBeNull();
  });
});
