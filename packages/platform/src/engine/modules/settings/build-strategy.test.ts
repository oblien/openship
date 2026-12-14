import { expect, it, vi } from "vitest";
import { resolveStrategy, getBuildMode } from "./settings.service";

const env = vi.hoisted(() => ({ DEPLOY_MODE: "desktop", CLOUD_MODE: false }));
vi.mock("../../config/index", () => ({ env }));
vi.mock("@repo/db", () => ({
  repos: { settings: { findByUser: async () => ({ buildMode: "local" }) } },
}));

it("uses the destination for explicit, saved and inferred Desktop builds", async () => {
  expect(await getBuildMode("operator")).toBe("server");
  expect(await resolveStrategy("node", "local", { deployTarget: "server" })).toBe("server");
  expect(await resolveStrategy("node", "local")).toBe("server");
  expect(await resolveStrategy("node", undefined, { deployTarget: "server" })).toBe("server");
});

it("keeps the operator's preference on self-hosted installations", async () => {
  env.DEPLOY_MODE = "selfhosted";
  try {
    expect(await getBuildMode("operator")).toBe("local");
    expect(await resolveStrategy("node", "local", { deployTarget: "server" })).toBe("local");
  } finally {
    env.DEPLOY_MODE = "desktop";
  }
});
