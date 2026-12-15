import { beforeEach, describe, expect, it, vi } from "vitest";
import { repos } from "@repo/db";
import { assertProjectRepositoryAccess, projectRepository } from "@repo/platform/engine/modules/git/provider";
import { buildBackgroundContext } from "@repo/platform/engine/lib/background-context";
import { triggerDeployment, type DeploymentConfigSnapshot } from "@repo/platform/engine/modules/deployments/build.service";

const latestCommit = vi.hoisted(() => vi.fn(async () => { throw new Error("Unexpected branch HEAD lookup"); }));

vi.mock("@repo/db", () => ({
  repos: {
    deployment: { listInFlightByProject: async () => [], findLatestByProject: async () => null },
    project: { findById: async () => ({
      id: "project", organizationId: "org", gitProvider: "github",
      gitUrl: "https://github.com/acme/app.git", gitBranch: null, framework: "docker-compose",
    }) },
    service: { listByProject: vi.fn(async () => [
      { id: "web", name: "web", kind: "compose", enabled: true, build: "./web" },
      { id: "worker", name: "worker", kind: "compose", enabled: true, build: "./worker" },
    ]) },
    serviceDeployment: { latestByProject: async () => new Map() },
  },
}));
vi.mock("@repo/platform/engine/modules/git/provider", () => ({
  assertProjectRepositoryAccess: vi.fn(),
  hasProjectRepository: () => true,
  projectRepository: vi.fn(() => ({ latestCommit })),
}));
vi.mock("@repo/platform/engine/modules/domains/project-route.service", () => ({
  resolveProjectRouteState: async () => ({ publicEndpoints: [] }),
}));
vi.mock("@repo/platform/engine/modules/settings/settings.service", () => ({ resolveStrategy: async () => "server" }));
vi.mock("@repo/platform/engine/modules/deployments/runtime-access", () => ({ assertBuildRuntimeAccess: vi.fn() }));
vi.mock("@repo/platform/engine/modules/deployments/preflight", () => ({ runPreflightChecks: async () => ({ ok: true }) }));

describe("rollback admission after service resolution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function setup(list: string) {
    const ctx = buildBackgroundContext({ userId: "user", organizationId: "org" });
    const meta: DeploymentConfigSnapshot = {
      repoUrl: "https://github.com/acme/app.git", branch: "main",
      buildImage: "", runtimeImage: "docker:latest", packageManager: "npm",
      installCommand: "", buildCommand: "", outputDirectory: "", productionPaths: [],
      volumes: [], rootDirectory: "", port: 3000, startCommand: "",
      resources: null, buildResources: null, hasServer: true, hasBuild: true,
      framework: "docker-compose", serviceDeploymentMode: "services",
      ...(list === "empty" ? { composeServices: [] } : {}),
      handoverImages: { web: "web:old" },
    };
    return { ctx, meta };
  }

  it("checks repository access before rebuilding a newly discovered worker", async () => {
    const { ctx, meta } = setup("absent");
    meta.handoverAppImage = "app:old";
    const denied = new Error("Repository access denied");
    vi.mocked(assertProjectRepositoryAccess).mockRejectedValueOnce(denied);
    await expect(triggerDeployment(ctx, {
      projectId: "project", trigger: "rollback", commitSha: "abcdef0",
      reuseSnapshot: { meta, envVars: null },
    })).rejects.toBe(denied);
    expect(repos.service.listByProject).toHaveBeenCalledWith("project");
    expect(assertProjectRepositoryAccess).toHaveBeenCalledTimes(1);
    expect(projectRepository).not.toHaveBeenCalled();
  });

  it.each(["absent", "empty"])("never fetches HEAD for an %s frozen list with an unpinned build", async (list) => {
    const { ctx, meta } = setup(list);
    const result = triggerDeployment(ctx, {
      projectId: "project", trigger: "rollback", branch: "main",
      reuseSnapshot: { meta, envVars: null },
    });
    await expect(result).rejects.toMatchObject({ code: "ROLLBACK_ARTIFACT_GONE" });
    expect(repos.service.listByProject).toHaveBeenCalledWith("project");
    expect(latestCommit).not.toHaveBeenCalled();
  });
});
