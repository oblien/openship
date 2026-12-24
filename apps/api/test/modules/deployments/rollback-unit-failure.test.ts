import { expect, it, vi } from "vitest";

import { buildBackgroundContext } from "@repo/platform/engine/lib/background-context";
const ctx = buildBackgroundContext({ userId: "requester", organizationId: "org" });

const h = vi.hoisted(() => ({ makeActive: vi.fn(), setActive: vi.fn(), canRestore: true, inspectFails: false, bare: false, trigger: vi.fn() }));
const target = {
  id: "old", projectId: "project", organizationId: "org", status: "ready", pinned: false,
  artifactRetainedAt: new Date(), containerId: "unit-old", imageRef: null,
  commitSha: "old-commit", meta: { framework: "node" },
};
const active = { ...target, id: "live", containerId: "unit-live", commitSha: "live-commit" };
const project = { id: "project", organizationId: "org", activeDeploymentId: "live", defaultRollbackStrategy: "snapshot" };
vi.mock("@repo/db", () => ({
  withAdvisoryLock: async (_key: string, fn: () => Promise<unknown>) => fn(),
  repos: {
    deployment: { findById: async (id: string) => id === "old" ? target : active },
    project: { findById: async () => project, setActiveDeployment: h.setActive },
    service: { listByDeployment: async () => [] },
  },
}));
vi.mock("@repo/platform/engine/modules/deployments/build.service", () => ({
  checkNoActiveBuild: async () => {}, triggerDeployment: h.trigger,
}));
vi.mock("@repo/platform/engine/lib/deployment-runtime", async () => {
  const { BareRuntime } = await import("@repo/adapters");
  const runtime = {
    supports: (cap: string) => cap === "unitRestore",
    makeActive: h.makeActive,
    dispose: async () => {},
    canRestoreUnit: async () => {
      if (h.inspectFails) throw new Error("Host unreachable");
      return h.canRestore;
    },
  };
  return { resolveDeploymentRuntime: async () => ({
    runtime: h.bare ? Object.assign(Object.create(BareRuntime.prototype), runtime) : runtime,
  }) };
});
import { resolveRestorePlan, rollback } from "@repo/platform/engine/modules/deployments/rollback/rollback-orchestrator";

it("restores the previous unit if activating the target fails, without moving the database pointer", async () => {
  h.bare = false;
  h.makeActive.mockRejectedValueOnce(new Error("Target failed to start")).mockResolvedValueOnce({ containerId: "unit-live" });
  await expect(rollback(ctx, "old")).rejects.toThrow("Target failed to start");
  expect(h.makeActive.mock.calls.map(([input]) => [input.from.id, input.to.id])).toEqual([["live", "old"], ["old", "live"]]);
  expect(h.setActive).not.toHaveBeenCalled();
});

it("rebuilds a missing unit as the requesting user with the original credential scope", async () => {
  h.bare = true;
  h.canRestore = false;
  const caller = { ...ctx, credential: { organizationId: "org", readOnly: false } };
  await rollback(caller, "old");
  expect(h.trigger).toHaveBeenCalledWith(caller, expect.objectContaining({ trigger: "rollback", commitSha: "old-commit" }));
});

it("does not promise a unit swap when inspecting the retained unit fails", async () => {
  h.bare = true;
  h.inspectFails = true;
  expect((await resolveRestorePlan("old")).plan).toEqual({ mode: "rebuild", commitSha: "old-commit" });
});
