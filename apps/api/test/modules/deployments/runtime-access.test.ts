import { beforeEach, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@repo/platform";
import type { DeploymentConfigSnapshot } from "@repo/platform/engine/modules/deployments/build.service";
import { assertBuildRuntimeAccess } from "@repo/platform/engine/modules/deployments/runtime-access";

const h = vi.hoisted(() => ({
  env: { CLOUD_MODE: false },
  base: { target: "selfhosted", runtime: { name: "bare" } },
  instance: vi.fn(),
  organization: vi.fn(),
}));
vi.mock("@repo/platform/engine/config/env", async (original) => ({
  ...await original<typeof import("@repo/platform/engine/config/env")>(),
  env: h.env,
}));
vi.mock("@repo/platform/engine/lib/platform-config", () => ({ platform: () => h.base }));
vi.mock("@repo/platform/engine/lib/instance-authorization", () => ({
  instanceAuthorization: { assert: h.instance },
}));
vi.mock("@repo/platform/engine/lib/organization-authorization", () => ({
  requireOrganizationAdmin: h.organization,
}));

const ctx = { organizationId: "org-a", userId: "alice" } as ExecutionContext;
function check(changes: Partial<DeploymentConfigSnapshot>, services = false) {
  return assertBuildRuntimeAccess(ctx, {
    workload: "web", framework: "node", deployTarget: "server", serverId: "server-a",
    ...changes,
  } as DeploymentConfigSnapshot, services);
}

beforeEach(() => {
  vi.resetAllMocks();
  h.env.CLOUD_MODE = false;
  h.instance.mockRejectedValue(new Error("Instance authority required"));
  h.organization.mockRejectedValue(new Error("Organization authority required"));
});

it("checks both a direct snapshot and the host default for legacy snapshots", async () => {
  await expect(check({ runtimeMode: "bare" })).rejects.toThrow("Instance authority required");
  await expect(check({})).rejects.toThrow("Instance authority required");
  expect(h.instance).toHaveBeenCalledWith(ctx);
  expect(h.organization).not.toHaveBeenCalled();
});

it("uses organization authority on a managed server", async () => {
  h.env.CLOUD_MODE = true;
  await expect(check({ runtimeMode: "bare", deployTarget: "cloud" }))
    .rejects.toThrow("Organization authority required");
  expect(h.instance).not.toHaveBeenCalled();
});

it("preserves container and static Docker builds, even with a bare serving identity", async () => {
  await check({ runtimeMode: "docker" });
  await check({ runtimeMode: "bare" }, true);
  await check({ runtimeMode: "bare", workload: "static" });
  await check({ runtimeMode: "bare", releaseImageRef: "example/app:1" });
  expect(h.instance).not.toHaveBeenCalled();
  expect(h.organization).not.toHaveBeenCalled();
});
