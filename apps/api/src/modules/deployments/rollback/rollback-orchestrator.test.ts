import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FROZEN_RELEASE_IMAGE = `ghcr.io/acme/app@sha256:${"b".repeat(64)}`;

interface TriggerRequest {
  projectId: string;
  branch?: string | null;
  trigger: string;
  forceAll: boolean;
  commitSha?: string;
  commitShaBefore?: string;
  reuseSnapshot: {
    envVars: Record<string, string> | null;
    meta: Record<string, unknown>;
  };
}

const h = vi.hoisted(() => ({
  imagePresent: false,
  missingImages: new Set<string>(),
  inspectedImages: [] as string[],
  triggerDeployment: vi.fn(),
  target: null as Record<string, unknown> | null,
  active: null as Record<string, unknown> | null,
  project: null as Record<string, unknown> | null,
  runtimeName: "docker",
  localHost: false,
  runtimeDisposed: false,
  pathExists: vi.fn(),
  serviceImages: [] as Array<{ serviceId: string; serviceName: string; imageRef: string }>,
  liveServices: vi.fn(),
}));

vi.mock("@repo/db", () => ({
  repos: {
    deployment: {
      findById: async (id: string) =>
        id === h.target?.id ? h.target : id === h.active?.id ? h.active : null,
    },
    project: { findById: async () => h.project },
    service: { listByDeployment: async () => h.serviceImages, listByProject: h.liveServices },
    serviceDeployment: { latestByProject: async () => new Map(), effectiveImagesAsOf: async () => new Map() },
  },
}));

vi.mock("@repo/adapters", async (original) => {
  const actual = await original<typeof import("@repo/adapters")>();
  class DockerRuntime {
    get name() { return h.runtimeName; }

    supports(): boolean {
      return false;
    }

    async imageExistsLocally(ref: string): Promise<boolean> {
      h.inspectedImages.push(ref);
      return h.imagePresent && !h.missingImages.has(ref);
    }

    async dispose(): Promise<void> { h.runtimeDisposed = true; }
  }

  return { ...actual, DockerRuntime };
});

vi.mock("@repo/platform/engine/lib/deployment-runtime", async () => {
  const { DockerRuntime } = await import("@repo/adapters");
  return {
    // The production class intentionally has a private constructor; the mock
    // factory supplies a public test double at runtime, so instantiate it from
    // its prototype without weakening the production constructor contract.
    resolveDeploymentRuntime: async () => ({
      runtime: Object.create(DockerRuntime.prototype),
      localHost: h.localHost,
      executor: { exists: h.pathExists },
    }),
    resolveServerExecutor: async () => {
      if ((h.target?.meta as { deployTarget?: string })?.deployTarget === "cloud")
        throw new Error("Managed servers require the deployment destination");
      return { executor: { exists: h.pathExists }, isLocal: h.localHost };
    },
  };
});

vi.mock("@repo/platform/engine/modules/deployments/build.service", () => ({
  checkNoActiveBuild: vi.fn(),
  triggerDeployment: h.triggerDeployment,
}));

import { buildBackgroundContext } from "@repo/platform/engine/lib/background-context";
import { planNeedsRepository, resolveRestorePlan, rollback } from "@repo/platform/engine/modules/deployments/rollback/rollback-orchestrator";
import { snapshotNeedsGitSource, withoutPinnedArtifacts } from "@repo/platform/engine/modules/deployments/pinned-artifacts";

const ctx = buildBackgroundContext({ userId: "requester", organizationId: "org-1" });

beforeEach(() => {
  h.runtimeName = "docker";
  h.localHost = false;
  h.runtimeDisposed = false;
  h.pathExists.mockReset();
  h.pathExists.mockResolvedValue(false);
  h.serviceImages = [];
  h.liveServices.mockReset().mockResolvedValue([]);
  h.imagePresent = false;
  h.missingImages.clear();
  h.inspectedImages = [];
  h.triggerDeployment.mockReset();
  h.triggerDeployment.mockResolvedValue({ deployment: { id: "dep-restored" } });

  h.target = {
    id: "dep-target",
    projectId: "project-1",
    organizationId: "org-1",
    status: "ready",
    containerId: "old-container",
    imageRef: "ghcr.io/acme/app:v1.2.3",
    commitSha: null,
    commitShaBefore: null,
    commitMessage: "Release v1.2.3",
    branch: null,
    environment: "production",
    envVars: { API_KEY: "encrypted-frozen" },
    artifactRetainedAt: new Date("2026-08-01T00:00:00Z"),
    createdAt: new Date("2026-08-01T00:00:00Z"),
    meta: {
      framework: "docker",
      branch: "frozen-release-branch",
      source: "image",
      build: "prebuilt",
      workload: "web",
      serviceDeploymentMode: "single",
      releaseVersion: "1.2.3",
      releaseTag: "v1.2.3",
      releaseImageRef: FROZEN_RELEASE_IMAGE,
      // A pin from an earlier restore must not turn reacquisition into a local
      // handover. The planner proved the local image is absent.
      handoverAppImage: "ghcr.io/acme/app:stale-local-pin",
    },
  };
  h.active = {
    id: "dep-active",
    projectId: "project-1", organizationId: "org-1",
    commitSha: "newer-commit",
  };
  h.project = {
    id: "project-1",
    organizationId: "org-1",
    activeDeploymentId: "dep-active",
    defaultRollbackStrategy: "snapshot",
    gitProvider: "release",
    // Deliberately different from the frozen ref. Rollback must not render this
    // current template or resolve its current tag.
    releaseSource: {
      mode: "github",
      artifactKind: "image",
      repo: "acme/app",
      imageTemplate: "ghcr.io/acme/app:changed-{tag}",
    },
  };
});

it("rejects a pre-migration Docker release after switching to a cluster", async () => {
  h.project!.clusterId = "swarm-1";
  await expect(resolveRestorePlan("dep-target")).rejects.toMatchObject({
    code: "CLUSTER_TARGET_CONFLICT",
  });
});

describe("static rollback inspects the selected deployment's filesystem", () => {
  function staticTarget(path: string, deployTarget: "cloud" | "server" | "local") {
    h.target!.containerId = path;
    h.target!.imageRef = null;
    h.target!.meta = {
      workload: "static", runtimeMode: "bare", deployTarget,
      ...(deployTarget === "local" ? {} : { serverId: "server-1" }),
      staticServeOutputDir: "apps/site/out",
    };
  }

  it.each(["cloud", "server"] as const)("finds retained files through the %s executor before disposing it", async target => {
    const path = "/only-on-the-selected-server/releases/dep-target";
    staticTarget(path, target);
    h.pathExists.mockImplementation(async () => {
      expect(h.runtimeDisposed).toBe(false);
      return true;
    });
    const { plan } = await resolveRestorePlan("dep-target");
    expect(plan).toMatchObject({ mode: "redeploy-pinned", handoverStaticDir: path });
    expect(h.pathExists).toHaveBeenCalledExactlyOnceWith(path);
    expect(h.runtimeDisposed).toBe(true);
  });

  it.each([false, "unreachable"])("never substitutes local files when the server reports %s", async result => {
    const path = await mkdtemp(join(tmpdir(), "openship-remote-restore-"));
    try {
      staticTarget(path, "cloud");
      if (result === "unreachable") h.pathExists.mockRejectedValue(new Error("server unreachable"));
      const { plan } = await resolveRestorePlan("dep-target");
      expect(plan).toMatchObject({ mode: "ineligible", code: "ROLLBACK_ARTIFACT_GONE" });
      expect(h.pathExists).toHaveBeenCalledExactlyOnceWith(path);
      expect(h.runtimeDisposed).toBe(true);
    } finally {
      await rm(path, { recursive: true, force: true });
    }
  });

  it("reads a local static mount without needing the host SSH channel", async () => {
    const path = await mkdtemp(join(tmpdir(), "openship-local-restore-"));
    try {
      staticTarget(path, "local");
      h.localHost = true;
      h.pathExists.mockRejectedValue(new Error("host channel disabled"));
      expect((await resolveRestorePlan("dep-target")).plan)
        .toMatchObject({ mode: "redeploy-pinned", handoverStaticDir: path });
      expect(h.pathExists).not.toHaveBeenCalled();
      expect(h.runtimeDisposed).toBe(true);
    } finally {
      await rm(path, { recursive: true, force: true });
    }
  });
});

describe("rollback — reacquire a frozen release image", () => {
  it("restores a cluster digest without changing the source used by a later redeploy", async () => {
    h.runtimeName = "kubernetes";
    h.target!.imageRef = FROZEN_RELEASE_IMAGE;
    h.target!.commitSha = "abc1234";
    h.target!.meta = {
      deployTarget: "cluster", clusterId: "cluster-1", clusterRuntimeId: "runtime-1",
      clusterProjectId: "project-1", clusterConfig: { replicas: 3 },
      source: "git", repoUrl: "https://github.com/acme/app", branch: "main",
      framework: "node", serviceDeploymentMode: "single",
    };
    await rollback(ctx, "dep-target");
    const [, request] = h.triggerDeployment.mock.calls[0] as [unknown, TriggerRequest];
    expect(request.commitSha).toBeUndefined();
    expect(request.reuseSnapshot.meta).toMatchObject({
      clusterId: "cluster-1", clusterRuntimeId: "runtime-1", clusterConfig: { replicas: 3 },
      source: "git", handoverAppImage: FROZEN_RELEASE_IMAGE,
    });
    expect(request.reuseSnapshot.meta.releaseImageRef).toBeUndefined();
    expect(snapshotNeedsGitSource(request.reuseSnapshot.meta)).toBe(false);
    expect(snapshotNeedsGitSource(withoutPinnedArtifacts(request.reuseSnapshot.meta))).toBe(true);
    expect(request.reuseSnapshot.envVars).toEqual({ API_KEY: "encrypted-frozen" });
  });

  it("pins Cloud Docker service images while retaining the original shared workspace and volume configuration", async () => {
    h.runtimeName = "cloud";
    h.imagePresent = true;
    h.serviceImages = [{ serviceId: "web", serviceName: "web", imageRef: "openship/app-web:bld_v1" }];
    const binding = { projectId: "project-1", workspaceId: "shared-vm" };
    const services = [{ id: "web", name: "web", volumes: ["data:/data"] }];
    h.target!.imageRef = "compose";
    h.target!.meta = { deployTarget: "cloud", runtimeMode: "docker", buildStrategy: "server",
      serviceDeploymentMode: "services", workspaceId: "shared-vm", cloudDockerWorkspace: binding, composeServices: services };
    await rollback(ctx, "dep-target");
    const [, request] = h.triggerDeployment.mock.calls[0] as [unknown, TriggerRequest];
    expect(request.reuseSnapshot.meta).toMatchObject({
      cloudDockerWorkspace: binding, workspaceId: "shared-vm", composeServices: services,
      handoverImages: { web: "openship/app-web:bld_v1" }, buildStrategy: "server", deployTarget: "cloud",
    });
    expect(request.reuseSnapshot.envVars).toEqual({ API_KEY: "encrypted-frozen" });
  });
  it("replays the immutable snapshot without a commit, repository, or stale local pin", async () => {
    await rollback(ctx, "dep-target");

    expect(h.inspectedImages).toEqual(["ghcr.io/acme/app:v1.2.3"]);
    expect(h.triggerDeployment).toHaveBeenCalledTimes(1);
    const [, request] = h.triggerDeployment.mock.calls[0] as [unknown, TriggerRequest];

    expect(request).toMatchObject({
      projectId: "project-1",
      branch: "frozen-release-branch",
      trigger: "rollback",
      forceAll: true,
      commitShaBefore: "newer-commit",
    });
    expect(request.commitSha).toBeUndefined();
    expect(request.reuseSnapshot.envVars).toEqual({ API_KEY: "encrypted-frozen" });
    expect(request.reuseSnapshot.meta.releaseImageRef).toBe(FROZEN_RELEASE_IMAGE);
    expect(request.reuseSnapshot.meta.releaseTag).toBe("v1.2.3");
    expect(request.reuseSnapshot.meta.handoverAppImage).toBeUndefined();
    expect(JSON.stringify(request.reuseSnapshot.meta)).not.toContain("changed-{tag}");
  });
});

describe("mixed Compose rollback", () => {
  const worker = { name: "worker", build: "./worker" };

  beforeEach(() => {
    h.imagePresent = true;
    h.missingImages.add("worker:old");
    h.serviceImages = [
      { serviceId: "web", serviceName: "web", imageRef: "web:old" },
      { serviceId: "worker", serviceName: "worker", imageRef: "worker:old" },
    ];
    h.project!.gitProvider = "github";
    h.target!.imageRef = "compose";
    h.target!.branch = "main";
    h.target!.meta = {
      serviceDeploymentMode: "services",
      composeServices: [{ name: "web", build: "./web" }, worker],
      handoverImages: { worker: "worker:stale" },
    };
  });

  describe.each(["absent", "empty"])("with an %s frozen service list", (list) => {
    beforeEach(() => {
      h.target!.meta = {
        serviceDeploymentMode: "services",
        ...(list === "empty" ? { composeServices: [] } : {}),
        handoverImages: { worker: "worker:stale" },
      };
    });

    function savedServices(config: Record<string, unknown>) {
      h.liveServices.mockResolvedValue([
        { id: "web", name: "web", kind: "compose", enabled: true, build: "./web" },
        { id: "worker", name: "worker", kind: "compose", enabled: true, ...config },
      ]);
    }

    it("refuses a missing saved source build before starting a rollback", async () => {
      savedServices({ build: "./worker" });
      await expect(resolveRestorePlan("dep-target")).resolves.toMatchObject({
        plan: { mode: "ineligible", code: "ROLLBACK_ARTIFACT_GONE" },
      });
      await expect(rollback(ctx, "dep-target")).rejects.toMatchObject({
        code: "ROLLBACK_ARTIFACT_GONE",
      });
      expect(h.triggerDeployment).not.toHaveBeenCalled();
    });

    it.each([
      [{ build: "./worker" }, true],
      [{ image: "redis:7" }, false],
    ] as const)("checks repository access for live services with %j", async (config, expected) => {
      h.target!.imageRef = "app:old";
      h.target!.commitSha = "a".repeat(40);
      h.serviceImages = [];
      h.liveServices.mockResolvedValue([
        { id: "worker", name: "worker", kind: "compose", enabled: true, ...config },
      ]);
      const { plan } = await resolveRestorePlan("dep-target");
      expect(plan).toMatchObject({ mode: "redeploy-pinned", rebuildServices: [] });
      expect(planNeedsRepository(plan)).toBe(expected);
    });

    it("checks a live source worker even without any deployment service rows", async () => {
      h.target!.imageRef = "app:old";
      h.serviceImages = [];
      h.liveServices.mockResolvedValue([
        { id: "worker", name: "worker", kind: "compose", enabled: true, build: "./worker" },
      ]);
      await expectMissingCommit();
    });

    it("keeps explicit single-app restores independent of live workers", async () => {
      h.target!.imageRef = "app:old";
      h.serviceImages = [];
      (h.target!.meta as Record<string, unknown>).serviceDeploymentMode = "single";
      savedServices({ build: "./worker" });
      await rollback(ctx, "dep-target");
      expect(h.triggerDeployment).toHaveBeenCalledOnce();
      expect(h.liveServices).not.toHaveBeenCalled();
    });

    it("checks missing service builds when only the app image survived", async () => {
      h.target!.imageRef = "app:old";
      h.serviceImages = h.serviceImages.filter(row => row.serviceName === "worker");
      savedServices({ build: "./worker" });
      await expect(rollback(ctx, "dep-target")).rejects.toMatchObject({
        code: "ROLLBACK_ARTIFACT_GONE",
      });
      expect(h.triggerDeployment).not.toHaveBeenCalled();
    });

    it.each([
      ["registry", { image: "redis:7" }],
      ["inline", { build: ".", advanced: { build: { dockerfile: "FROM alpine" } } }],
      ["retained", { build: "./worker" }],
      ["recorded commit", { build: "./worker" }],
    ] as const)("allows the saved %s worker", async (kind, config) => {
      savedServices(config);
      if (kind === "retained") h.missingImages.clear();
      if (kind === "recorded commit") h.target!.commitSha = "a".repeat(40);
      await rollback(ctx, "dep-target");
      const [, request] = h.triggerDeployment.mock.calls[0] as [unknown, TriggerRequest];
      expect(request.commitSha).toBe(h.target!.commitSha ?? undefined);
      expect(request.reuseSnapshot.meta.handoverImages).toEqual(
        kind === "retained" ? { web: "web:old", worker: "worker:old" } : { web: "web:old" },
      );
    });
  });

  async function expectMissingCommit() {
    expect((await resolveRestorePlan("dep-target")).plan).toMatchObject({
      mode: "ineligible", code: "ROLLBACK_ARTIFACT_GONE",
    });
    await expect(rollback(ctx, "dep-target")).rejects.toMatchObject({
      code: "ROLLBACK_ARTIFACT_GONE",
    });
    expect(h.triggerDeployment).not.toHaveBeenCalled();
  }

  describe("with a frozen primary app", () => {
    const database = { id: "db", name: "db", kind: "compose", enabled: true, image: "postgres:16" };

    beforeEach(() => {
      h.target!.imageRef = "app:old";
      h.serviceImages = [];
      h.project!.slug = "web";
      h.target!.meta = {
        framework: "docker",
        serviceDeploymentMode: "services",
        primaryAppServiceName: "web",
        composeServices: [{ name: "web", kind: "monorepo" }, { name: "db", image: "postgres:16" }],
      };
      h.liveServices.mockResolvedValue([database]);
    });

    it("uses the live primary for a legacy frozen list without a primary name", async () => {
      h.project!.slug = "app";
      h.target!.meta = {
        framework: "docker",
        composeServices: [{ name: "app", kind: "monorepo" }, { name: "db", image: "postgres:16" }],
      };
      h.liveServices.mockResolvedValue([
        { id: "app", name: "app", kind: "monorepo", enabled: true, sortOrder: -1 },
        database,
      ]);
      const { resolveServicePipelineMode } = await import("@repo/platform/engine/modules/deployments/build-pipeline");
      const mode = await resolveServicePipelineMode(
        h.project as Parameters<typeof resolveServicePipelineMode>[0],
        h.target!.meta as Parameters<typeof resolveServicePipelineMode>[1],
      );
      expect(mode.primaryApp?.app.name).toBe("app");
      expect(mode.primaryApp?.infrastructure.map(service => service.name)).toEqual(["db"]);
      expect((await resolveRestorePlan("dep-target")).plan).toMatchObject({
        mode: "redeploy-pinned", handoverAppImage: "app:old", handoverImages: {},
      });
      await rollback(ctx, "dep-target");
      const [, request] = h.triggerDeployment.mock.calls[0] as [unknown, TriggerRequest];
      expect(request.commitSha).toBeUndefined();
      expect(request.reuseSnapshot.meta.handoverAppImage).toBe("app:old");
    });

    it("rejects a frozen source worker even when single mode skips service discovery", async () => {
      h.target!.meta = { serviceDeploymentMode: "single", composeServices: [worker] };
      await expectMissingCommit();
      expect(h.liveServices).not.toHaveBeenCalled();
    });

    it("requires a web pin after the live primary is removed", expectMissingCommit);

    it("accepts the app image when web is still the live primary", async () => {
      h.liveServices.mockResolvedValue([
        { id: "web", name: "web", kind: "monorepo", enabled: true, sortOrder: -1 },
        database,
      ]);
      await rollback(ctx, "dep-target");
      expect(h.triggerDeployment).toHaveBeenCalledOnce();
    });

    it.each(["matching pin", "recorded commit"])("allows a %s", async (kind) => {
      if (kind === "matching pin") {
        h.serviceImages = [{ serviceId: "web", serviceName: "web", imageRef: "web:old" }];
      } else {
        h.target!.commitSha = "a".repeat(40);
      }
      await rollback(ctx, "dep-target");
      const [, request] = h.triggerDeployment.mock.calls[0] as [unknown, TriggerRequest];
      expect(request.commitSha).toBe(h.target!.commitSha ?? undefined);
      if (kind === "matching pin") expect(request.reuseSnapshot.meta.handoverImages).toEqual({ web: "web:old" });
    });
  });

  it("refuses to rebuild a missing service from branch HEAD without a release commit", async () => {
    await expect(rollback(ctx, "dep-target")).rejects.toMatchObject({
      code: "ROLLBACK_ARTIFACT_GONE",
    });
    expect(h.triggerDeployment).not.toHaveBeenCalled();
    expect((await resolveRestorePlan("dep-target")).plan).toMatchObject({
      mode: "ineligible", code: "ROLLBACK_ARTIFACT_GONE",
    });
  });

  it("rebuilds only from the recorded commit and retains the surviving pin", async () => {
    h.target!.commitSha = "a".repeat(40);
    const { plan } = await resolveRestorePlan("dep-target");
    expect(planNeedsRepository(plan)).toBe(true);
    await rollback(ctx, "dep-target");
    const [, request] = h.triggerDeployment.mock.calls[0] as [unknown, TriggerRequest];
    expect(request.commitSha).toBe(h.target!.commitSha);
    expect(request.reuseSnapshot.meta.handoverImages).toEqual({ web: "web:old" });
    expect(snapshotNeedsGitSource(request.reuseSnapshot.meta)).toBe(true);
  });

  it.each([
    ["image-only", { image: "redis:7" }],
    ["inline", { build: ".", advanced: { build: { dockerfile: "FROM alpine" } } }],
    ["retained", { build: "./worker" }],
  ] as const)("allows a commit-free restore with a %s worker", async (kind, config) => {
    if (kind === "retained") h.missingImages.clear();
    (h.target!.meta as Record<string, unknown>).composeServices = [
      { name: "web", build: "./web" }, { name: "worker", ...config },
    ];
    const { plan } = await resolveRestorePlan("dep-target");
    expect(planNeedsRepository(plan)).toBe(false);
    await rollback(ctx, "dep-target");
    const [, request] = h.triggerDeployment.mock.calls[0] as [unknown, TriggerRequest];
    expect(request.commitSha).toBeUndefined();
    expect(snapshotNeedsGitSource(request.reuseSnapshot.meta)).toBe(false);
  });
});

describe("legacy Compose configuration integrity (#985)", () => {
  it.each([true, false])(
    "refuses damaged frozen credentials before starting a rollback (current service exists=%s)",
    async (hasLiveService) => {
      const frozen = {
        composeServices: [
          { name: "app", environment: { DATABASE_URL: "postgresql://***@db:5432/app" } },
          { name: "db", environment: { POSTGRES_PASSWORD: "release-password" } },
        ],
      };
      h.target!.meta = frozen;
      h.target!.commitSha = "a".repeat(40);
      h.target!.imageRef = "compose";
      h.serviceImages = [{ serviceId: "app", serviceName: "app", imageRef: "app:old" }];
      h.imagePresent = true;
      h.liveServices.mockResolvedValue(
        hasLiveService
          ? [
              {
                name: "app",
                kind: "compose",
                environment: {
                  DATABASE_URL:
                    "postgresql://app:current-password@different-db:5432/other-database",
                },
              },
            ]
          : [],
      );
      const { plan } = await resolveRestorePlan("dep-target");
      expect(plan).toMatchObject({ mode: "ineligible", code: "ROLLBACK_CONFIGURATION_REDACTED" });
      expect(JSON.stringify(plan)).not.toContain("release-password");
      await expect(rollback(ctx, "dep-target")).rejects.toMatchObject({
        code: "ROLLBACK_CONFIGURATION_REDACTED",
      });
      expect(h.triggerDeployment).not.toHaveBeenCalled();
      expect(h.liveServices).not.toHaveBeenCalled();
      expect(h.target!.meta).toEqual(frozen);
      expect(h.project!.activeDeploymentId).toBe("dep-active");
    },
  );
});
