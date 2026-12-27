import { beforeEach, describe, expect, it, vi } from "vitest";
import { SwarmRuntime, type DeployEnvironment } from "@repo/adapters";
import type { DeployPhaseInputs } from "@repo/platform/engine/modules/deployments/runtime-release/deploy";
import { withSwarmMigration } from "@repo/platform/engine/modules/deployments/runtime-release/swarm-migration";

const h = vi.hoisted(() => ({
  find: vi.fn(),
  active: vi.fn(),
  services: vi.fn(),
  inventory: vi.fn(),
}));
vi.mock("@repo/db", () => ({
  repos: {
    project: { findById: h.find },
    service: { listByProject: h.services, listByDeployment: h.inventory },
  },
}));
vi.mock("@repo/platform/engine/lib/active-deployment", () => ({ findActiveDeployment: h.active }));
vi.mock("@repo/platform/engine/lib/platform-mode", () => ({ isOblienConfigured: () => false }));
vi.mock("@repo/platform/engine/lib/project-runtime-lock", () => ({
  withProjectRuntimeTransition: (_id: string, run: () => Promise<void>) => run(),
}));

const updatedAt = new Date("2026-09-12T00:00:00Z");
const project = {
  id: "project",
  serverId: "host",
  updatedAt,
  hasServer: true,
  activeDeploymentId: "docker",
};
const move = {
  serverId: project.serverId,
  deploymentId: project.activeDeploymentId,
  containerId: "a".repeat(64),
  clusterId: "cluster",
  runtimeId: "manager",
  expectedUpdatedAt: updatedAt.toISOString(),
  config: { replicas: 2 },
};
const previous = {
  id: move.deploymentId,
  status: "ready",
  imageRef: "app:v1",
  containerId: move.containerId,
  meta: { deployTarget: "server", serverId: "host", workload: "web", hasServer: true },
};

function fixture() {
  const phase = {
    ctx: {},
    project,
    dep: { id: "swarm" },
    buildResult: { imageRef: "app:v1" },
    runtime: Object.create(SwarmRuntime.prototype),
    usesManagedRouting: true,
    logger: { log: vi.fn() },
  } as unknown as DeployPhaseInputs;
  const restore = vi.fn();
  const base = {
    canOverlap: false,
    restorePublishedRoutes: restore,
  } as unknown as DeployEnvironment;
  const checks = {
    routableDomains: [{ hostname: "app.test" }],
    domainClaimWarnings: [],
    obsoleteProjectDomains: [],
    complete: vi.fn(),
  };
  const publish = () =>
    withSwarmMigration(phase, move, async (active, handover) => {
      expect(active).toBe(previous);
      const env = handover.environment(base, checks);
      expect(env).toMatchObject({ canOverlap: true, requireSuccessfulRoutes: true });
      expect(base.canOverlap).toBe(false);
      try {
        await env.commitVerified!("candidate");
      } catch (error) {
        await env.restorePublishedRoutes!();
        throw error;
      }
    });
  return { checks, phase, publish, restore };
}

describe("verified Docker to Swarm handover", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    h.find.mockResolvedValue(project);
    h.active.mockResolvedValue(previous);
    h.services.mockResolvedValue([]);
    h.inventory.mockResolvedValue([]);
  });

  it("revalidates the reviewed project and its inventory inside the runtime lock", async () => {
    const { publish, checks } = fixture();
    h.find.mockResolvedValueOnce({ ...project, updatedAt: new Date(updatedAt.getTime() + 1) });
    await expect(publish()).rejects.toMatchObject({ code: "CLUSTER_WORKLOAD_CONFLICT" });
    h.inventory.mockResolvedValueOnce([{ containerId: "unreviewed" }]);
    await expect(publish()).rejects.toThrow("application changed");
    h.active.mockResolvedValueOnce({ ...previous, containerId: "b".repeat(64) });
    await expect(publish()).rejects.toThrow("application changed");
    expect(checks.complete).not.toHaveBeenCalled();
  });

  it("requires a managed route before starting the cutover", async () => {
    const { checks, publish } = fixture();
    checks.routableDomains = [];
    await expect(publish()).rejects.toThrow("OpenShip routes");
    expect(checks.complete).not.toHaveBeenCalled();
  });

  it("restores Docker after a rejected commit while Docker still owns the route", async () => {
    const { checks, publish, restore } = fixture();
    checks.complete.mockRejectedValue(new Error("commit failed"));
    await expect(publish()).rejects.toThrow("commit failed");
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it("reads back a committed release after a lost acknowledgment without restoring Docker", async () => {
    const { checks, phase, publish, restore } = fixture();
    h.find
      .mockResolvedValueOnce(project)
      .mockResolvedValue({ activeDeploymentId: "swarm", clusterId: move.clusterId });
    checks.complete.mockRejectedValue(new Error("lost connection"));
    await publish();
    expect(phase.ctx.settled).toBe("ready");
    expect(checks.complete).toHaveBeenCalledTimes(1);
    expect(restore).not.toHaveBeenCalled();
  });

  it("refuses to overwrite routes when neither release owns the project", async () => {
    const { checks, publish, restore } = fixture();
    h.find
      .mockResolvedValueOnce(project)
      .mockResolvedValue({ ...project, activeDeploymentId: "other" });
    checks.complete.mockRejectedValue(new Error("lost connection"));
    await expect(publish()).rejects.toThrow("Cannot confirm");
    expect(restore).not.toHaveBeenCalled();
  });
});
