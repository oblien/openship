import { env } from "@repo/platform/engine/config/index";
import { composeSourceRevision } from "@repo/platform/engine/modules/deployments/compose-review";
import { createConfigurationSecrets } from "@repo/db/configuration-secrets";
import { createEncryption } from "@repo/db/encryption";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const {
  assertGitHubRepoAccess,
  canUseGitHubRepo,
  githubFetch,
  getCommitByRef,
  getForwardGitToServer,
  getLatestCommit,
  requireClusterDeploymentTarget,
  kickoffBuild,
  queueActionDeployment,
  repos,
  resolveProjectInfo,
  resolveProjectSourceEnv,
  resolveFolderSessionSourceEnv,
  scanFolderSession,
  resolveProjectRouteState,
  resolveServicePipelineMode,
  resolveSmartRoute,
  resolveStrategy,
  runPreflightChecks,
  syncProjectRouteState,
} = vi.hoisted(() => ({
  assertGitHubRepoAccess: vi.fn(),
  canUseGitHubRepo: vi.fn(),
  githubFetch: vi.fn(),
  getCommitByRef: vi.fn(),
  getForwardGitToServer: vi.fn(),
  getLatestCommit: vi.fn(),
  requireClusterDeploymentTarget: vi.fn(),
  kickoffBuild: vi.fn(),
  queueActionDeployment: vi.fn(),
  repos: {
    domain: { listByProject: vi.fn(async (): Promise<unknown[]> => []) },
    routeProtection: { list: vi.fn(async () => []) },
    actions: { deploymentForActionRequest: vi.fn() },
    projectConnection: { listByTarget: vi.fn(async () => []) },
    project: {
      findById: vi.fn(),
      listEnvVars: vi.fn().mockResolvedValue([]),
      bulkSetEnvVars: vi.fn(),
      mergeEnvVars: vi.fn(),
      fillMissingEnvVars: vi.fn(),
      listEnvVarChangeMeta: vi.fn(),
      update: vi.fn(),
    },
    deployment: {
      listPendingRoleHandovers: vi.fn(async () => []),
      findById: vi.fn(),
      findLatestByProject: vi.fn(),
      findInProgressByCommit: vi.fn(),
      listInFlightByProject: vi.fn(),
      listByProject: vi.fn(),
      getLatestSuccessfulForBranch: vi.fn(),
      create: vi.fn(),
      createBuildSession: vi.fn(),
      supersedeReconciling: vi.fn(),
      supersedePendingDecisions: vi.fn(),
    },
    service: {
      listByProject: vi.fn(),
      reconcileFromCompose: vi.fn(),
      syncFromCompose: vi.fn(),
      seedDraftAppResourceDefaults: vi.fn(),
    },
    customAppTemplate: { findByAppId: vi.fn(async () => undefined) },
    serviceDeployment: {
      latestByProject: vi.fn(),
    },
    updateStatus: {
      upsert: vi.fn(async () => {}),
    },
    server: {
      getInOrganization: vi.fn(),
    },
  },
  resolveProjectInfo: vi.fn(),
  resolveProjectSourceEnv: vi.fn(),
  resolveFolderSessionSourceEnv: vi.fn(),
  scanFolderSession: vi.fn(),
  resolveProjectRouteState: vi.fn(),
  resolveServicePipelineMode: vi.fn(),
  resolveSmartRoute: vi.fn(),
  resolveStrategy: vi.fn(),
  runPreflightChecks: vi.fn(),
  syncProjectRouteState: vi.fn(),
}));

// Partial, not a replacement: the graph reaches `lib/auth`, which reads `schema` and
// `getDriver()` at module scope. Only `repos` is under test.
// The existing /srv/my-stack fixtures model the installation operator.
vi.mock("@repo/platform/engine/lib/instance-authorization", async () => {
  const { createInstanceAuthorization } = await import("@repo/platform");
  return {
    instanceAuthorization: createInstanceAuthorization({
      findUserRole: async (id) => id === "user-1" ? "admin" : "user",
    }),
  };
});

vi.mock("@repo/db", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  repos,
}));

vi.mock("@repo/platform/engine/modules/actions/deployment-gate", () => ({ queueActionDeployment }));

vi.mock("@repo/platform/engine/modules/deployments/preflight", () => ({
  runPreflightChecks,
}));

vi.mock("@repo/platform/engine/lib/cluster-deployment-target", () => ({ requireClusterDeploymentTarget }));

vi.mock("@repo/platform/engine/modules/deployments/prepare.service", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@repo/platform/engine/modules/deployments/prepare.service")
  >()),
  resolveProjectInfo,
  resolveProjectSourceEnv,
}));

vi.mock("@repo/platform/engine/modules/projects/folder/folder.service", () => ({
  scanFolderSession,
  resolveFolderSessionSourceEnv,
}));

vi.mock("@repo/platform/engine/modules/deployments/build-pipeline", () => ({
  kickoffBuild,
  resolveServicePipelineMode,
}));

vi.mock("@repo/platform/engine/modules/domains/project-route.service", () => ({
  listProjectRouteRows: vi.fn(),
  resolveProjectRouteState,
  syncProjectRouteState,
}));

vi.mock("@repo/platform/engine/modules/github/github-access", () => ({
  assertGitHubRepoAccess,
  canUseGitHubRepo,
}));

vi.mock("@repo/platform/engine/modules/github/github.auth", async (original) => ({
  ...await original<typeof import("@repo/platform/engine/modules/github/github.auth")>(),
  githubFetch,
}));

vi.mock("@repo/platform/engine/modules/github/github.service", () => ({
  getCommitByRef,
  getLatestCommit,
  getRepository: vi.fn(),
}));

vi.mock("@repo/platform/engine/modules/settings/settings.service", () => ({
  resolveStrategy,
  getForwardGitToServer,
}));

vi.mock("@repo/platform/engine/modules/deployments/smart-route", () => ({
  resolveSmartRoute,
}));

import {
  applyReleaseSourceToSnapshot,
  buildConfigSnapshot,
  redeployBuildSession,
  requestBuildAccess,
  resolveSnapshotTarget,
  startBuild,
  triggerDeployment,
  type DeploymentConfigSnapshot,
} from "@repo/platform/engine/modules/deployments/build.service";
import { createServiceRepo, toComposeSpec, type Database, type Project, type Deployment } from "@repo/db";
import type { CommandExecutor } from "@repo/adapters";
import { createBuildConfig } from "@repo/platform/engine/modules/deployments/build-config";
import { ENV_MASK, getAppTemplate, type ReleaseSource, type ResourceValues } from "@repo/core";
import { cloudDockerResources } from "@repo/platform/engine/lib/resources";
import {
  newFolderSessionId,
  putFolderSession,
} from "@repo/platform/engine/modules/projects/folder/session-store";
import { ComposeConfigurationError } from "@repo/platform/engine/modules/deployments/compose-configuration-error";
import { decrypt, encrypt } from "@repo/platform/engine/lib/encryption";
import * as projectConnections from "@repo/platform/engine/modules/projects/project-connection.service";

const ctx = { userId: "user-1", organizationId: "org-1" } as any;

function baseProject(overrides: Record<string, unknown> = {}) {
  return {
    id: "project-1",
    organizationId: "org-1",
    environmentType: "production",
    appTemplateId: null,
    activeDeploymentId: null,
    gitUrl: null,
    localPath: "/srv/my-stack",
    gitProvider: "local",
    gitOwner: null,
    gitRepo: null,
    gitBranch: "main",
    slug: "my-stack",
    framework: "docker-compose",
    packageManager: "npm",
    installCommand: null,
    buildCommand: null,
    outputDirectory: null,
    productionPaths: null,
    rootDirectory: null,
    startCommand: null,
    buildImage: null,
    productionMode: "host",
    port: 3000,
    hasServer: true,
    hasBuild: true,
    resources: null,
    buildResources: null,
    workspaceId: null,
    runtimeMode: "docker",
    defaultRollbackStrategy: "git",
    ...overrides,
  };
}

const composeServices = [
  {
    id: "svc-web",
    kind: "compose",
    enabled: true,
    name: "web",
    image: undefined,
    build: ".",
    dockerfile: "Dockerfile",
    buildArgs: { APP_PACKAGE: "@myorg/web" },
    advanced: { buildArgTemplateKeys: [] },
    ports: ["3000:3000"],
    dependsOn: [],
    environment: {},
    volumes: [],
    exposed: true,
    exposedPort: "3000",
    domainType: "free",
  },
];

/**
 * Put the REAL service repository reconciler behind build.service's mocked DB
 * seam. The rest of a deployment stays mocked (no clone/build/Docker), while
 * service writes are stateful and observable across the full trigger boundary.
 */
const testEncryption = createEncryption("repository-test-secret");
const configuration = createConfigurationSecrets(testEncryption);

function installStatefulComposeRepo<T extends Record<string, unknown>>(initial: T) {
  let stored = structuredClone(initial);
  const writes: Array<Record<string, unknown>> = [];
  const db = {
    transaction: async (run: (tx: Database) => Promise<unknown>) => run(db),
    select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({
      for: async () => [{ deletionInProgress: false, cloudPromotion: null }],
    }) }) }) }),
    query: { service: { findMany: async () => [stored] } },
    update: () => ({
      set: (data: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            writes.push(configuration.openService(data));
            stored = { ...stored, ...data } as T;
            return [stored];
          },
        }),
      }),
    }),
  } as unknown as Database;
  const real = createServiceRepo(db, testEncryption);
  repos.service.listByProject.mockImplementation(real.listByProject.bind(real));
  repos.service.reconcileFromCompose.mockImplementation(real.reconcileFromCompose.bind(real));
  return { stored: () => configuration.openService(stored), writes };
}

const criticalApiEnvironment = {
  NODE_ENV: "production",
  PORT: "4000",
  BETTER_AUTH_SECRET: "must-survive",
  GITHUB_CLIENT_SECRET: "must-survive-too",
  SMTP_HOST: "smtp.example.com",
};

function criticalApiService() {
  const compose = {
    image: "example/api:1",
    ports: ["4000"],
    environment: criticalApiEnvironment,
    volumes: ["api_data:/data"],
  };
  return {
    id: "svc-api",
    projectId: "project-1",
    name: "api",
    kind: "compose",
    enabled: true,
    exposed: false,
    exposedPort: null,
    domain: null,
    customDomain: null,
    domainType: "free",
    publicEndpoints: [],
    driftSpec: null,
    ...compose,
    importedSpec: toComposeSpec(compose),
  };
}

function baseSnapshot(): DeploymentConfigSnapshot {
  return {
    organizationId: "org-1",
    repoUrl: "",
    branch: "main",
    framework: "docker-compose",
    buildImage: null as unknown as string,
    runtimeImage: "docker:latest",
    packageManager: "npm",
    installCommand: null as unknown as string,
    buildCommand: null as unknown as string,
    outputDirectory: null as unknown as string,
    productionPaths: [],
    rootDirectory: "",
    port: 3000,
    startCommand: null as unknown as string,
    resources: null,
    buildResources: null,
    hasServer: true,
    hasBuild: true,
    localPath: "/srv/my-stack",
    deployTarget: "server",
    runtimeMode: "docker",
    composeServices: composeServices as any,
  };
}

function releaseSnapshot(
  overrides: Partial<DeploymentConfigSnapshot> = {},
): DeploymentConfigSnapshot {
  return {
    ...baseSnapshot(),
    repoUrl: "https://github.com/acme/app.git",
    branch: "main",
    framework: "node",
    buildImage: "node:22-custom-builder",
    runtimeImage: "node:22-alpine",
    installCommand: "npm ci",
    buildCommand: "npm run build",
    outputDirectory: "dist",
    productionPaths: ["dist", "node_modules"],
    volumes: [],
    startCommand: "npm start",
    hasServer: true,
    hasBuild: true,
    source: "git",
    build: "buildpack",
    workload: "web",
    localPath: "/srv/old-source",
    composeServices: undefined,
    ...overrides,
  };
}

describe("buildConfigSnapshot", () => {
  it("defaults new static snapshots to Pages and freezes an explicit managed-server choice", () => {
    const project = baseProject({ workloadType: "static", hasServer: false });
    const pages = buildConfigSnapshot(project);
    expect(pages.cloudStaticHosting).toBe("pages");
    const server = buildConfigSnapshot({ ...project, cloudStaticHosting: "server" });
    expect(server.cloudStaticHosting).toBe("server");
    project.cloudStaticHosting = "server";
    expect(pages.cloudStaticHosting).toBe("pages");
  });
  it.each(["web", "worker"])("keeps the full Ruby builder image for a %s runtime", (workloadType) => {
    const snapshot = buildConfigSnapshot(baseProject({
      framework: "rails", packageManager: "bundler", buildImage: "ruby:3.4.1-alpine",
      workloadType, hasServer: workloadType === "web",
    }) as never);
    expect(snapshot.buildImage).toBe("ruby:3.4.1-alpine");
    expect(snapshot.runtimeImage).toBe(snapshot.buildImage);
  });
  it("uses the static runtime for explicitly static Ruby builds", () => {
    const snapshot = buildConfigSnapshot(baseProject({
      framework: "rails", packageManager: "bundler", buildImage: "ruby:3.4.1-slim",
      workloadType: "static", hasServer: false,
    }) as never);
    expect(snapshot.buildImage).toBe("ruby:3.4.1-slim");
    expect(snapshot.runtimeImage).toBe("ubuntu:22.04");
  });

  it("clones git snapshots instead of packaging their saved checkout path (#748)", () => {
    const snapshot = buildConfigSnapshot(
      baseProject({ gitProvider: "github", gitUrl: "https://github.com/acme/app.git" }) as never,
    );

    expect(snapshot).toMatchObject({ source: "git", localPath: undefined });
  });

  it("keeps the source path for local folder snapshots", () => {
    expect(buildConfigSnapshot(baseProject() as never).localPath).toBe("/srv/my-stack");
  });
});

describe("applyReleaseSourceToSnapshot", () => {
  it("freezes the normalized version, raw tag, and rendered image without repurposing buildImage", async () => {
    const source: ReleaseSource = {
      mode: "github",
      artifactKind: "image",
      repo: "acme/app",
      imageTemplate: "ghcr.io/acme/app:{tag}",
      pinnedVersion: "v1.2.3",
    };
    const project = baseProject({
      gitProvider: "release",
      releaseSource: source,
      localPath: null,
      framework: "node",
    });
    const snapshot = releaseSnapshot();

    await expect(applyReleaseSourceToSnapshot(project as never, snapshot)).resolves.toBe("1.2.3");

    expect(snapshot).toMatchObject({
      releaseVersion: "1.2.3",
      releaseTag: "v1.2.3",
      releaseImageRef: "ghcr.io/acme/app:v1.2.3",
      releaseRepo: "acme/app",
      repoUrl: "",
      installCommand: "",
      buildCommand: "",
      hasBuild: false,
      source: "image",
      build: "prebuilt",
      runtimeMode: "docker",
    });
    expect(snapshot.localPath).toBeUndefined();
    // buildImage is the source-build sandbox, never the application artifact.
    expect(snapshot.buildImage).toBe("node:22-custom-builder");
    expect(snapshot.runtimeImage).toBe("node:22-alpine");
    // A caller-supplied image command remains an intentional override.
    expect(snapshot.startCommand).toBe("npm start");
  });

  it("keeps legacy archive releases on the extracted-directory path", async () => {
    const previousDataDir = process.env.OPENSHIP_DATA_DIR;
    const dataDir = mkdtempSync(join(tmpdir(), "openship-release-archive-"));
    const extracted = join(dataDir, "project-1-dist", "v2.4.0");
    mkdirSync(extracted, { recursive: true });
    process.env.OPENSHIP_DATA_DIR = dataDir;

    try {
      const source: ReleaseSource = {
        mode: "github",
        // Deliberately omitted: legacy rows default to archive.
        repo: "acme/archive-app",
        pinnedVersion: "v2.4.0",
      };
      const project = baseProject({
        gitProvider: "release",
        releaseSource: source,
        localPath: null,
        framework: "node",
      });
      const snapshot = releaseSnapshot({ source: "image", build: "prebuilt" });

      await expect(applyReleaseSourceToSnapshot(project as never, snapshot)).resolves.toBe("2.4.0");

      expect(snapshot).toMatchObject({
        releaseVersion: "2.4.0",
        releaseTag: "v2.4.0",
        releaseRepo: "acme/archive-app",
        localPath: extracted,
        repoUrl: "",
        buildCommand: "",
        installCommand: "npm ci",
        hasBuild: true,
      });
      expect(snapshot.releaseImageRef).toBeUndefined();
      expect(snapshot.buildImage).toBe("node:22-custom-builder");
    } finally {
      if (previousDataDir === undefined) delete process.env.OPENSHIP_DATA_DIR;
      else process.env.OPENSHIP_DATA_DIR = previousDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("rejects a container release configured as a static-file workload", async () => {
    const source: ReleaseSource = {
      mode: "github",
      artifactKind: "image",
      repo: "acme/app",
      imageTemplate: "ghcr.io/acme/app:{version}",
      pinnedVersion: "1.2.3",
    };
    const project = baseProject({
      gitProvider: "release",
      releaseSource: source,
      localPath: null,
      framework: "static",
    });
    const snapshot = releaseSnapshot({
      framework: "static",
      workload: "static",
      build: "static",
      hasServer: false,
      startCommand: "",
    });

    await expect(applyReleaseSourceToSnapshot(project as never, snapshot)).rejects.toMatchObject({
      statusCode: 400,
      code: "RELEASE_IMAGE_STATIC_UNSUPPORTED",
    });
    expect(snapshot.releaseImageRef).toBeUndefined();
  });
});

/**
 * The single place that decides a snapshot's target. The durable `project.serverId`
 * (Fix 2a) is what stops a server-hosted project from regressing to "local" on a
 * fresh/partial snapshot — the root of the Access-URL-shows-localhost bug — so the
 * priority order here is load-bearing, not cosmetic.
 */
describe("resolveSnapshotTarget", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function project(overrides: Record<string, unknown> = {}) {
    return {
      id: "project-1",
      organizationId: "org-1",
      activeDeploymentId: null,
      workspaceId: null,
      serverId: null,
      runtimeMode: null,
      ...overrides,
    } as any;
  }

  it("uses the durable project.serverId even when there is no active deployment", async () => {
    const t = await resolveSnapshotTarget(project({ serverId: "srv_1" }));
    expect(t).toMatchObject({ deployTarget: "server", serverId: "srv_1", runtimeMode: "docker" });
    expect(repos.deployment.findById).not.toHaveBeenCalled();
  });

  // The regression itself: the last deploy mis-resolved and stamped "local", but the
  // project is durably bound to a server, so the NEXT deploy must stay on the server
  // rather than inherit the bad "local" from active meta.
  it("keeps a server-bound project on the server even when active meta says local", async () => {
    repos.deployment.findById.mockResolvedValue({
      id: "dep_old", projectId: "project-1", organizationId: "org-1",
      meta: { deployTarget: "local" } as DeploymentConfigSnapshot,
    });
    const t = await resolveSnapshotTarget(
      project({ activeDeploymentId: "dep_old", serverId: "srv_1" }),
    );
    expect(t).toMatchObject({ deployTarget: "server", serverId: "srv_1" });
  });

  it("keeps the managed server identity on a Cloud target", async () => {
    const t = await resolveSnapshotTarget(project({ workspaceId: "ws_1", serverId: "srv_1" }));
    expect(t.deployTarget).toBe("cloud");
    expect(t.serverId).toBe("srv_1");
    expect(t.runtimeMode).toBe("docker");
  });

  it("only applies a native Bare installation's explicit runtime to its local workloads", async () => {
    const mode = env.DEPLOY_MODE;
    try {
      env.DEPLOY_MODE = "bare";
      vi.stubEnv("OPENSHIP_NATIVE", "false");
      expect((await resolveSnapshotTarget(project())).runtimeMode).toBe("docker");
      vi.stubEnv("OPENSHIP_NATIVE", "true");
      vi.stubEnv("OPENSHIP_NATIVE_ALLOW_HOST_EXECUTION", "true");
      expect((await resolveSnapshotTarget(project())).runtimeMode).toBe("bare");
      expect((await resolveSnapshotTarget(project({ serverId: "srv_1" }))).runtimeMode).toBe("docker");
    } finally {
      env.DEPLOY_MODE = mode;
      vi.unstubAllEnvs();
    }
  });

  it("keeps the saved runtime and respects explicit changes in either direction", async () => {
    const saved = project({ serverId: "srv_1", runtimeMode: "bare" });
    expect((await resolveSnapshotTarget(saved)).runtimeMode).toBe("bare");
    expect((await resolveSnapshotTarget(saved, { runtimeMode: "docker" })).runtimeMode).toBe("docker");
    expect((await resolveSnapshotTarget(project(), { runtimeMode: "bare" })).runtimeMode).toBe("bare");
  });

  it("keeps an existing Bare release when the project has no saved choice", async () => {
    repos.deployment.findById.mockResolvedValue({
      id: "dep_old", projectId: "project-1", organizationId: "org-1",
      meta: { deployTarget: "server", serverId: "srv_1", runtimeMode: "bare" },
    });
    const target = await resolveSnapshotTarget(project({ activeDeploymentId: "dep_old" }));
    expect(target).toMatchObject({ serverId: "srv_1", runtimeMode: "bare" });
  });

  it("lets an explicit override win over the durable binding", async () => {
    const t = await resolveSnapshotTarget(project({ serverId: "srv_1" }), {
      deployTarget: "server",
      serverId: "srv_override",
    });
    expect(t).toMatchObject({ deployTarget: "server", serverId: "srv_override" });
  });

  // Legacy rows not yet backfilled with project.serverId still resolve via the
  // active deployment's stamped meta — step 5 in the precedence.
  it("infers server from legacy active-meta serverId when the column is empty", async () => {
    repos.deployment.findById.mockResolvedValue({
      id: "dep_old", projectId: "project-1", organizationId: "org-1",
      meta: { serverId: "srv_legacy" } as DeploymentConfigSnapshot,
    });
    const t = await resolveSnapshotTarget(
      project({ activeDeploymentId: "dep_old", serverId: null }),
    );
    expect(t).toMatchObject({ deployTarget: "server", serverId: "srv_legacy" });
  });

  it("resolves to local (undefined target, no serverId) with no cloud, no server, no meta", async () => {
    const t = await resolveSnapshotTarget(project());
    expect(t.deployTarget).toBeUndefined();
    expect(t.serverId).toBeUndefined();
    expect(t.runtimeMode).toBe("docker");
  });
  it("freezes the ready Kubernetes installation and replica intent, clearing a former Docker host", async () => {
    requireClusterDeploymentTarget.mockResolvedValue({ runtime: { id: "runtime-1" } });
    const value = await resolveSnapshotTarget(project({ clusterId: "cluster-1", clusterConfig: { replicas: 3, imageRepository: "ghcr.io/team/api" }, serverId: "old-host" }));
    expect(value).toMatchObject({ deployTarget: "cluster", clusterId: "cluster-1", clusterRuntimeId: "runtime-1", clusterProjectId: "project-1", clusterConfig: { replicas: 3 }, runtimeMode: "docker" });
    expect(value.serverId).toBeUndefined();
    expect(requireClusterDeploymentTarget).toHaveBeenCalledWith("org-1", "cluster-1");
  });
  it("does not override a saved cluster target through an old deployment wizard", async () => {
    await expect(resolveSnapshotTarget(project({ clusterId: "cluster-1" }), { deployTarget: "server", serverId: "a" })).rejects.toMatchObject({ code: "CLUSTER_TARGET_CONFLICT" });
  });
  it("does not restore a removed cluster binding from the active release", async () => {
    repos.deployment.findById.mockResolvedValue({ id: "old", projectId: "project-1", organizationId: "org-1", meta: { deployTarget: "cluster", clusterId: "old-cluster" } });
    const value = await resolveSnapshotTarget(project({ activeDeploymentId: "old" }));
    expect(value.deployTarget).toBe("local");
    expect(value.clusterId).toBeUndefined();
  });
});

/**
 * Release commands are FROZEN onto the deployment, for the same reason `volumes`
 * is: a redeploy of an old deployment must replay the commands that release
 * declared, not whatever the project says today. The absent case matters just as
 * much — the key must not appear at all, so a snapshot from a project with no
 * release phase is byte-identical to one written before the field existed (and a
 * redeploy of a pre-existing deployment stays a no-op).
 */
describe("buildConfigSnapshot — release commands", () => {
  it("freezes the project's declared commands onto the snapshot", () => {
    const snapshot = buildConfigSnapshot(
      baseProject({ releaseCommands: ["php artisan migrate --force", "php artisan db:seed --force"] }) as any,
    );
    expect(snapshot.releaseCommands).toEqual([
      "php artisan migrate --force",
      "php artisan db:seed --force",
    ]);
  });

  it("omits the key entirely for null, [] and a project that never declared any", () => {
    for (const releaseCommands of [null, [], undefined]) {
      const snapshot = buildConfigSnapshot(baseProject({ releaseCommands }) as any);
      expect("releaseCommands" in snapshot).toBe(false);
    }
  });
});

/**
 * Runtime roles (#935) follow the release-commands rule: frozen only when the
 * project has some, so a project without roles snapshots byte-identical to
 * before. when/unless are preset gating and never reach a snapshot.
 */
describe("buildConfigSnapshot: roles", () => {
  const worker = { name: "jobs", kind: "worker", command: "bin/jobs", replicas: 2 };

  it("freezes the project's declared roles onto the snapshot", () => {
    const scheduler = { name: "cron", kind: "scheduler", command: "bin/cron", singleton: true };
    const snapshot = buildConfigSnapshot(baseProject({ roles: [worker, scheduler] }) as any);
    expect(snapshot.roles).toEqual([worker, scheduler]);
  });

  it("omits the key entirely for null, [] and a project that never declared any", () => {
    for (const roles of [null, [], undefined]) {
      const snapshot = buildConfigSnapshot(baseProject({ roles }) as any);
      expect("roles" in snapshot).toBe(false);
    }
  });

  it("never carries the preset-only when/unless fields", () => {
    const snapshot = buildConfigSnapshot(
      baseProject({
        roles: [
          { ...worker, when: { deps: ["solid_queue"] }, unless: { deps: ["sidekiq"] } },
        ],
      }) as any,
    );
    expect(snapshot.roles).toEqual([worker]);
    expect(snapshot.roles?.[0]).not.toHaveProperty("when");
    expect(snapshot.roles?.[0]).not.toHaveProperty("unless");
  });
});

describe("triggerDeployment", () => {
  it("rechecks the saved source when a different caller starts a queued build", async () => {
    repos.project.findById.mockResolvedValue(baseProject({ localPath: null }));
    repos.deployment.findById.mockResolvedValueOnce({
      id: "dep-queued", projectId: "project-1", organizationId: "org-1", status: "queued",
      meta: { localPath: "/srv/my-stack", runtimeMode: "docker" },
    });
    await expect(startBuild({ ...ctx, userId: "member" }, "dep-queued"))
      .rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
    expect(resolveProjectInfo).not.toHaveBeenCalled();
  });

  it("checks stored host paths before using the project or a frozen deployment", async () => {
    const member = { ...ctx, userId: "member" };
    const denied = { code: "FORBIDDEN", statusCode: 403 };
    repos.project.findById.mockResolvedValue(baseProject());
    await expect(requestBuildAccess(member, { projectId: "project-1" })).rejects.toMatchObject(denied);
    await expect(triggerDeployment(member, { projectId: "project-1" })).rejects.toMatchObject(denied);
    repos.project.findById.mockResolvedValue(baseProject({ localPath: null }));
    repos.deployment.findById.mockResolvedValueOnce({
      id: "dep-old", projectId: "project-1", organizationId: "org-1",
      meta: { localPath: "/srv/my-stack" },
    });
    await expect(redeployBuildSession(member, "dep-old")).rejects.toMatchObject(denied);
    expect(repos.deployment.create).not.toHaveBeenCalled();
    expect(resolveProjectInfo).not.toHaveBeenCalled();
  });

  it.each(["wizard", "deploy", "redeploy"] as const)("resolves an unpinned private prebuilt release for %s", async (entry) => {
    const releaseSource: ReleaseSource = {
      mode: "github", artifactKind: "image", repo: "acme/app", imageTemplate: "ghcr.io/acme/app:{tag}",
    };
    repos.project.findById.mockResolvedValue(baseProject({
      gitProvider: "release", releaseSource, localPath: null, framework: "node",
    }));
    resolveServicePipelineMode.mockResolvedValue({
      useServicePipeline: false, servicePreflightServices: [], useSingleAppPipeline: true,
    });
    syncProjectRouteState.mockResolvedValueOnce({ publicEndpoints: [] });
    canUseGitHubRepo.mockResolvedValueOnce(true);
    githubFetch.mockResolvedValueOnce({ tag_name: "v1.2.3" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404 }));
    try {
      if (entry === "wizard") await requestBuildAccess(ctx, { projectId: "project-1" });
      if (entry === "deploy") await triggerDeployment(ctx, { projectId: "project-1" });
      if (entry === "redeploy") {
        repos.deployment.findById.mockResolvedValueOnce({
          id: "dep-old", projectId: "project-1", organizationId: "org-1", branch: "main",
          environment: "production", meta: releaseSnapshot({ releaseImageRef: "ghcr.io/acme/app:v1.0.0" }),
        });
        await redeployBuildSession(ctx, "dep-old");
      }
      expect(repos.deployment.create).toHaveBeenCalledWith(expect.objectContaining({
        meta: expect.objectContaining({
          releaseImageRef: "ghcr.io/acme/app:v1.2.3", releaseTag: "v1.2.3",
          source: "image", build: "prebuilt", hasBuild: false,
        }),
      }));
      expect(githubFetch).toHaveBeenCalledOnce();
      expect(githubFetch).toHaveBeenCalledWith(expect.objectContaining({ ctx, owner: "acme", repo: "app" }));
      expect(getCommitByRef).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reviews a source edit then deploys only the exact revision accepted in the modal", async () => {
    repos.project.findById.mockResolvedValue(baseProject({
      composePath: "compose.yml", localPath: null,
      gitProvider: "github", gitUrl: "https://github.com/acme/app.git", gitOwner: "acme", gitRepo: "app",
    }));
    const original = composeServices[0]!;
    repos.service.listByProject.mockResolvedValue([
      { ...original, projectId: "project-1", importedSpec: toComposeSpec(original) },
    ]);
    const source = [{ ...original, image: "ghcr.io/acme/review:2" }];
    resolveProjectInfo.mockResolvedValue({ services: source });
    let review: any;
    try { await triggerDeployment(ctx, { projectId: "project-1", smartRoute: true }); }
    catch (error) { review = error; }
    expect(review).toMatchObject({ code: "COMPOSE_REVIEW_REQUIRED", details: {
      composeRevision: composeSourceRevision("project-1", source),
      composeChanges: { changed: [original.name] },
      composeDiff: [expect.objectContaining({ name: original.name, fields: expect.arrayContaining([
        expect.objectContaining({ path: "image", after: "ghcr.io/acme/review:2" }),
      ]) })],
    } });
    expect(repos.deployment.create).not.toHaveBeenCalled();
    expect(repos.service.reconcileFromCompose).not.toHaveBeenCalled();
    await expect(triggerDeployment(ctx, { projectId: "project-1", composeRevision: "f".repeat(64) })).rejects.toMatchObject({ code: "COMPOSE_REVIEW_REQUIRED" });
    expect(repos.deployment.create).not.toHaveBeenCalled();
    await triggerDeployment(ctx, { projectId: "project-1", smartRoute: true, composeRevision: review.details.composeRevision });
    expect(repos.service.reconcileFromCompose).toHaveBeenCalledExactlyOnceWith("project-1", source);
    expect(repos.deployment.create).toHaveBeenCalledOnce();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    queueActionDeployment.mockReset().mockResolvedValue(undefined);
    repos.actions.deploymentForActionRequest.mockReset().mockResolvedValue(undefined);
    repos.deployment.findLatestByProject.mockReset().mockResolvedValue(undefined);
    repos.deployment.listInFlightByProject.mockResolvedValue([]);

    repos.project.findById.mockResolvedValue(baseProject());
    repos.project.listEnvVars.mockResolvedValue([]);
    repos.project.listEnvVarChangeMeta.mockResolvedValue([]);
    // Read by the required Compose source reconcile (git projects).
    repos.service.listByProject.mockResolvedValue([]);
    repos.service.reconcileFromCompose.mockResolvedValue({ driftedNames: [] });
    repos.serviceDeployment.latestByProject.mockResolvedValue(new Map());
    repos.deployment.listByProject.mockResolvedValue({ rows: [] });
    repos.deployment.findInProgressByCommit.mockResolvedValue(null);
    repos.deployment.getLatestSuccessfulForBranch.mockResolvedValue(null);
    repos.deployment.create.mockResolvedValue({ id: "dep-1", projectId: "project-1" });
    repos.deployment.createBuildSession.mockResolvedValue(undefined);
    repos.deployment.supersedeReconciling.mockResolvedValue(undefined);
    repos.deployment.supersedePendingDecisions.mockResolvedValue(undefined);
    repos.server.getInOrganization.mockResolvedValue({ purpose: "deployment", id: "srv_remote" });

    assertGitHubRepoAccess.mockResolvedValue(undefined);
    resolveProjectRouteState.mockResolvedValue({
      primaryCustomDomain: undefined,
      primaryDomainType: undefined,
      primarySlug: undefined,
      publicEndpoints: [],
    });
    resolveProjectInfo.mockResolvedValue({ services: composeServices });
    resolveProjectSourceEnv.mockResolvedValue(undefined);
    resolveServicePipelineMode.mockResolvedValue({
      useServicePipeline: true,
      servicePreflightServices: composeServices,
      useSingleAppPipeline: false,
    });
    resolveStrategy.mockResolvedValue("local");
    resolveSmartRoute.mockResolvedValue({
      forceAll: undefined,
      serviceIds: undefined,
      changedPaths: undefined,
    });
    runPreflightChecks.mockResolvedValue({ ok: true, checks: [] });
    kickoffBuild.mockResolvedValue("session-1");
  });

  it("rejects a stale wizard revision even after another review advanced the saved baseline", async () => {
    const original = criticalApiService();
    const current = { ...original, image: "example/api:2" };
    const state = installStatefulComposeRepo({ ...current, importedSpec: toComposeSpec(current) });
    resolveProjectInfo.mockResolvedValue({ services: [current] });
    await expect(requestBuildAccess(ctx, {
      projectId: "project-1", composeRevision: composeSourceRevision("project-1", [original]),
    })).rejects.toMatchObject({ statusCode: 409, code: "COMPOSE_REVIEW_REQUIRED" });
    expect(state.writes).toEqual([]);
    expect(repos.deployment.create).not.toHaveBeenCalled();
    expect(kickoffBuild).not.toHaveBeenCalled();
  });

  it.each(
    ["manual", "retry", "latest retry"].flatMap((entry) =>
      ["compose", "single"].map((mode) => ({ entry, mode })),
    ),
  )(
    "keeps $mode source configuration at the selected commit during $entry",
    async ({ entry, mode }) => {
      const sha = "a".repeat(40);
      const project = baseProject({
        gitProvider: "github",
        gitOwner: "acme",
        gitRepo: "app",
        gitUrl: "https://github.com/acme/app.git",
        localPath: null,
        framework: mode === "compose" ? "docker-compose" : "node",
        composePath: mode === "compose" ? "compose.production.yml" : null,
      });
      repos.project.findById.mockResolvedValue(project);
      const currentEnv = { MANUAL_ENV: encrypt("current-setting") };
      repos.project.listEnvVars.mockResolvedValue(Object.entries(currentEnv).map(([key, value]) => ({ key, value })));
      const selected = { ...criticalApiService(), image: "example/api:selected-commit" };
      const state = mode === "compose" ? installStatefulComposeRepo({
        ...selected, importedSpec: toComposeSpec(selected),
      }) : undefined;
      resolveProjectInfo.mockImplementation(async ({ branch }) => {
        // HEAD has since removed the deployment's Compose file. Reading it
        // must not block rebuilding the selected commit where it still exists.
        if (branch !== sha)
          throw new ComposeConfigurationError("Compose file no longer exists at HEAD");
        return {
          services: [{ ...criticalApiService(), image: "example/api:selected-commit" }],
          openshipEnv: { SOURCE_DEFAULT: "selected-commit" },
        };
      });
      resolveProjectSourceEnv.mockImplementation(async ({ branch }) => ({
        openshipEnv: { SOURCE_DEFAULT: branch === sha ? "selected-commit" : "wrong-head" },
      }));
      const actualPipeline = await vi.importActual<
        typeof import("@repo/platform/engine/modules/deployments/build-pipeline")
      >("@repo/platform/engine/modules/deployments/build-pipeline");
      resolveServicePipelineMode.mockImplementation(actualPipeline.resolveServicePipelineMode);
      if (entry === "manual") {
        await triggerDeployment(ctx, { projectId: project.id, branch: "main", commitSha: sha });
      } else {
        repos.deployment.findById.mockResolvedValue({
          id: "dep-old",
          projectId: project.id,
          organizationId: project.organizationId,
          branch: "main",
          environment: "production",
          commitSha: sha,
          envVars: { MANUAL_ENV: encrypt("old-release-setting") },
          meta: {
            ...baseSnapshot(),
            localPath: undefined,
            repoUrl: project.gitUrl,
            serviceDeploymentMode: mode === "single" ? "single" : "services",
          },
        });
        if (entry === "latest retry")
          getLatestCommit.mockResolvedValueOnce({ sha, message: "selected commit" });
        await redeployBuildSession(ctx, "dep-old", { useExistingCommit: entry === "retry" });
      }
      const queued = repos.deployment.create.mock.calls.at(-1)![0];
      expect(queued).toMatchObject({ branch: "main", commitSha: sha });
      expect(decrypt(queued.envVars.SOURCE_DEFAULT)).toBe("selected-commit");
      expect(decrypt(queued.envVars.MANUAL_ENV)).toBe("current-setting");
      if (mode === "compose") {
        expect(state!.stored().image).toBe("example/api:selected-commit");
        expect(queued.meta.composeServices).toEqual([
          expect.objectContaining({ image: "example/api:selected-commit" }),
        ]);
      } else {
        expect(resolveProjectInfo).not.toHaveBeenCalled();
      }
      expect(kickoffBuild).toHaveBeenCalledOnce();
    },
  );

  it("returns a required-check receipt without starting a deployment or reconciling configuration", async () => {
    queueActionDeployment.mockResolvedValue({ id: "receipt-1", status: "waiting" });
    const result = await triggerDeployment(ctx, { projectId: "project-1", trigger: "webhook", branch: "main", commitSha: "a".repeat(40) });
    expect(result).toMatchObject({ awaitingActions: { id: "receipt-1" }, skipped: true });
    expect(repos.deployment.create).not.toHaveBeenCalled();
    expect(resolveProjectInfo).not.toHaveBeenCalled();
    expect(kickoffBuild).not.toHaveBeenCalled();
  });

  it("uses the checked commit for Compose and lifecycle reads before the normal deployment pipeline", async () => {
    const sha = "a".repeat(40);
    repos.project.findById.mockResolvedValue(baseProject({ gitOwner: "acme", gitRepo: "app", gitUrl: "https://github.com/acme/app", gitProvider: "github", localPath: null }));
    await triggerDeployment(ctx, { projectId: "project-1", trigger: "actions", branch: "main", commitSha: sha, actionRequestId: "receipt-1", actionLeaseOwner: "controller-1" });
    expect(resolveProjectInfo).toHaveBeenCalledWith(expect.objectContaining({ branch: sha }));
    expect(repos.deployment.create).toHaveBeenCalledWith(expect.objectContaining({
      branch: "main", commitSha: sha, actionRequestId: "receipt-1",
      queuedBuild: expect.objectContaining({ actionLeaseOwner: "controller-1" }),
    }));
    expect(kickoffBuild).toHaveBeenCalledOnce();
  });

  it("recovers queue submission for an accepted Actions deployment without creating another one", async () => {
    const existing = { id: "dep-accepted", projectId: "project-1", status: "queued" };
    repos.actions.deploymentForActionRequest.mockResolvedValue(existing);
    const result = await triggerDeployment(ctx, { projectId: "project-1", trigger: "actions", actionRequestId: "receipt-1", actionLeaseOwner: "controller-2" });
    expect(result.deployment).toEqual(existing);
    expect(repos.deployment.create).not.toHaveBeenCalled();
    expect(kickoffBuild).toHaveBeenCalledWith(expect.objectContaining({ id: "project-1" }), existing);
  });

  it.each(["trigger", "refresh", "build-access"])(
    "rejects a preview variable set on the production runtime before %s side effects (#195)",
    async (entry) => {
      const input = { projectId: "project-1", environment: "preview" };
      const operation = entry === "build-access"
        ? requestBuildAccess(ctx, { ...input, envVars: { DATABASE_URL: "preview-only" } })
        : triggerDeployment(ctx, { ...input, refresh: entry === "refresh" });

      await expect(operation).rejects.toMatchObject({
        code: "DEPLOYMENT_ENVIRONMENT_TARGET_MISMATCH",
      });
      expect(repos.project.listEnvVars).not.toHaveBeenCalled();
      expect(repos.project.update).not.toHaveBeenCalled();
      expect(repos.project.bulkSetEnvVars).not.toHaveBeenCalled();
      expect(repos.project.mergeEnvVars).not.toHaveBeenCalled();
      expect(repos.service.reconcileFromCompose).not.toHaveBeenCalled();
      expect(syncProjectRouteState).not.toHaveBeenCalled();
      expect(repos.deployment.create).not.toHaveBeenCalled();
      expect(kickoffBuild).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, "production", "preview"])(
    "keeps an isolated preview target on its own project with variable set %s (#195)",
    async (environment) => {
      const preview = baseProject({ id: "project-preview", environmentType: "preview" });
      repos.project.findById.mockResolvedValue(preview);
      repos.deployment.create.mockResolvedValue({ id: "dep-preview", projectId: preview.id });

      await triggerDeployment(ctx, { projectId: preview.id, environment });

      expect(repos.project.listEnvVars).toHaveBeenCalledWith(preview.id, environment ?? "production", null);
      expect(repos.deployment.create).toHaveBeenCalledWith(expect.objectContaining({
        projectId: preview.id,
        environment: environment ?? "production",
      }));
      expect(kickoffBuild).toHaveBeenCalledWith(preview, expect.objectContaining({ projectId: preview.id }));
    },
  );

  it("passes compose service mode into preflight for manual services deploys", async () => {
    await triggerDeployment(ctx, {
      projectId: "project-1",
      branch: "main",
      commitSha: "abc123",
    });

    expect(resolveServicePipelineMode).toHaveBeenCalledWith(
      expect.objectContaining({ id: "project-1" }),
      expect.objectContaining({ framework: "docker-compose" }),
    );
    expect(runPreflightChecks).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        multiService: true,
        composeServices,
      }),
    );
  });

  it("rejects a project that moved out of the authorized tenant before the engine read it", async () => {
    repos.project.findById.mockResolvedValue(baseProject({ organizationId: "another-org" }));
    await expect(triggerDeployment(ctx, { projectId: "project-1" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(assertGitHubRepoAccess).not.toHaveBeenCalled();
    expect(repos.project.listEnvVars).not.toHaveBeenCalled();
    expect(repos.deployment.create).not.toHaveBeenCalled();
    expect(kickoffBuild).not.toHaveBeenCalled();
  });

  it("uses the same frozen project env for Compose reconciliation and the deployment", async () => {
    const encryptedVersion = encrypt("1.2.3");
    repos.project.listEnvVars.mockResolvedValue([{ key: "MY_VERSION", value: encryptedVersion }]);

    await triggerDeployment(ctx, {
      projectId: "project-1",
      branch: "main",
      commitSha: "abc123",
    });

    expect(resolveProjectInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "local",
        path: "/srv/my-stack",
        env: { MY_VERSION: "1.2.3" },
      }),
    );
    expect(repos.deployment.create).toHaveBeenCalledWith(
      expect.objectContaining({ envVars: { MY_VERSION: encryptedVersion } }),
    );
  });

  it("applies openship.json env to a single-app trigger without parsing Compose", async () => {
    repos.project.findById.mockResolvedValue(baseProject({ framework: "nextjs" }));
    resolveProjectSourceEnv.mockResolvedValueOnce({
      rootEnv: { NEXT_PUBLIC_API_URL: "https://api.example.com" },
      openshipEnv: { NEXT_PUBLIC_API_URL: "https://api.example.com" },
    });
    resolveServicePipelineMode.mockResolvedValueOnce({
      useServicePipeline: false,
      servicePreflightServices: [],
      useSingleAppPipeline: true,
    });

    await triggerDeployment(ctx, {
      projectId: "project-1",
      branch: "main",
      commitSha: "abc123",
    });

    expect(resolveProjectInfo).not.toHaveBeenCalled();
    expect(resolveProjectSourceEnv).toHaveBeenCalledWith(
      { source: "local", path: "/srv/my-stack" },
      "",
    );
    const captured = repos.deployment.create.mock.calls.at(-1)?.[0]?.envVars;
    expect(decrypt(captured.NEXT_PUBLIC_API_URL)).toBe("https://api.example.com");
    expect(repos.project.fillMissingEnvVars).toHaveBeenCalledWith(
      "project-1",
      "production",
      [expect.objectContaining({ key: "NEXT_PUBLIC_API_URL", isSecret: false })],
    );
  });

  it.each(
    ["manual", "webhook", "build-access", "redeploy"].flatMap((entry) =>
      ["github", "local"].map((source) => ({ entry, source })),
    ),
  )("deploys an app with an attached database via $entry from $source (#959)", async ({ entry, source }) => {
    const project = baseProject({
      framework: source === "github" ? "vite" : "node",
      composePath: null,
      localPath: source === "local" ? "/srv/app" : null,
      gitProvider: source,
      gitOwner: source === "github" ? "acme" : null,
      gitRepo: source === "github" ? "app" : null,
      gitUrl: source === "github" ? "https://github.com/acme/app.git" : null,
    });
    const services = [
      { id: "svc-app", name: "app", kind: "monorepo", enabled: true, rootDirectory: "./" },
      {
        id: "svc-db", name: "postgres", kind: "compose", enabled: true,
        image: "postgres:16-alpine", build: null, importedSpec: null,
        environment: { POSTGRES_PASSWORD: "saved-production-password" },
        volumes: ["postgres_data:/var/lib/postgresql/data"],
      },
    ];
    repos.project.findById.mockResolvedValue(project);
    repos.service.listByProject.mockResolvedValue(services);
    repos.project.listEnvVars.mockResolvedValue([{ key: "SHARED", value: encrypt("production") }]);
    // This is the real scan result for an app whose repo also contains a
    // local-development Compose file (covered by prepare.service.test.ts).
    resolveProjectInfo.mockResolvedValue({
      stack: project.framework,
      projectType: "app",
      services: source === "local" ? [] : undefined,
      openshipEnv: { SHARED: "repository-default", FROM_REPO: "source-default" },
    });
    syncProjectRouteState.mockResolvedValue({ publicEndpoints: [] });

    if (entry === "redeploy") {
      repos.deployment.findById.mockResolvedValue({
        id: "dep-old", projectId: project.id, organizationId: project.organizationId,
        branch: "main", environment: "production", commitSha: "old-sha",
        meta: releaseSnapshot({ framework: project.framework as string }),
      });
      await redeployBuildSession(ctx, "dep-old", { useExistingCommit: true });
    } else {
      const actualPipeline = await vi.importActual<
        typeof import("@repo/platform/engine/modules/deployments/build-pipeline")
      >("@repo/platform/engine/modules/deployments/build-pipeline");
      resolveServicePipelineMode.mockImplementationOnce(actualPipeline.resolveServicePipelineMode);

      if (entry === "build-access") {
        await requestBuildAccess(ctx, { projectId: project.id });
      } else {
        await triggerDeployment(ctx, {
          projectId: project.id,
          branch: "main",
          commitSha: "1eeaf7692a19ee6e7ecb64b9d1a5c3ee7c0ac2f5",
          ...(entry === "webhook" ? { trigger: "webhook" as const, changedPaths: ["src/main.ts"] } : {}),
        });
      }
    }

    expect(repos.service.reconcileFromCompose).not.toHaveBeenCalled();
    expect(repos.service.syncFromCompose).not.toHaveBeenCalled();
    expect(repos.deployment.create).toHaveBeenCalledOnce();
    const deployment = repos.deployment.create.mock.calls[0][0];
    expect(deployment.meta.composeServices).toEqual([
      expect.objectContaining({ name: "app", kind: "monorepo", rootDirectory: "./" }),
      expect.objectContaining({
        name: "postgres", image: services[1].image,
        environment: services[1].environment, volumes: services[1].volumes,
      }),
    ]);
    expect(decrypt(deployment.envVars.SHARED)).toBe("production");
    expect(decrypt(deployment.envVars.FROM_REPO)).toBe("source-default");
    expect(kickoffBuild).toHaveBeenCalledOnce();
  });

  it.each(["compose-path", "compose-framework", "imported-baseline", "detected-services"])(
    "still rejects an empty source required by %s (#959)", async (source) => {
      repos.project.findById.mockResolvedValue(baseProject({
        framework: source === "compose-framework" ? "docker-compose" : "vite",
        composePath: source === "compose-path" ? "compose.yml" : null,
      }));
      repos.service.listByProject.mockResolvedValue(source === "compose-path" ? [] : [{
        ...composeServices[0],
        importedSpec: source === "imported-baseline" ? toComposeSpec(composeServices[0]) : null,
      }]);
      resolveProjectInfo.mockResolvedValue({
        projectType: source === "detected-services" ? "services" : "app",
        services: [],
      });

      await expect(triggerDeployment(ctx, { projectId: "project-1" })).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining("contains no services"),
      });
      expect(repos.service.reconcileFromCompose).not.toHaveBeenCalled();
      expect(repos.deployment.create).not.toHaveBeenCalled();
      expect(kickoffBuild).not.toHaveBeenCalled();
    },
  );

  it.each([null, "  "])(
    "reconciles an imported Compose project behind app markers with an unset path %j (#1020)",
    async (composePath) => {
      const localPath = mkdtempSync(join(tmpdir(), "openship-compose-app-markers-"));
      try {
        writeFileSync(
          join(localPath, "package.json"),
          JSON.stringify({ devDependencies: { vite: "^6.0.0" } }),
        );
        writeFileSync(join(localPath, "vite.config.ts"), "export default {};\n");
        writeFileSync(join(localPath, "Dockerfile"), "FROM node:22-alpine\n");
        writeFileSync(
          join(localPath, "compose.yaml"),
          [
            "services:",
            "  web:",
            "    build: .",
            "    environment:",
            "      SOURCE_VALUE: refreshed",
          ].join("\n"),
        );
        const baseline = { ...composeServices[0], buildArgs: {}, environment: {} };
        const state = installStatefulComposeRepo({
          ...baseline,
          projectId: "project-1",
          environment: { OPERATOR_VALUE: "keep-me" },
          importedSpec: toComposeSpec(baseline),
        });
        repos.project.findById.mockResolvedValue(
          baseProject({
            framework: "docker",
            composePath,
            localPath,
          }),
        );
        const actualPrepare = await vi.importActual<
          typeof import("@repo/platform/engine/modules/deployments/prepare.service")
        >("@repo/platform/engine/modules/deployments/prepare.service");
        resolveProjectInfo.mockImplementationOnce(actualPrepare.resolveProjectInfo);
        const actualPipeline = await vi.importActual<
          typeof import("@repo/platform/engine/modules/deployments/build-pipeline")
        >("@repo/platform/engine/modules/deployments/build-pipeline");
        resolveServicePipelineMode.mockImplementationOnce(
          actualPipeline.resolveServicePipelineMode,
        );

        const project = await repos.project.findById("project-1");
        const preview = await actualPrepare.resolveProjectInfo({
          source: "local", path: localPath, rootDirectory: project.rootDirectory ?? undefined,
          composePath: project.composePath?.trim() || undefined, expectCompose: true,
        });
        await requestBuildAccess(ctx, {
          projectId: "project-1", composeRevision: composeSourceRevision("project-1", preview.services!),
        });

        expect(state.stored().environment).toEqual({
          SOURCE_VALUE: "refreshed",
          OPERATOR_VALUE: "keep-me",
        });
        expect(repos.service.reconcileFromCompose).toHaveBeenCalledOnce();
        expect(repos.deployment.create).toHaveBeenCalledOnce();
        expect(repos.deployment.create.mock.calls[0]![0].meta.composeServices).toEqual([
          expect.objectContaining({
            name: "web",
            build: ".",
            environment: { SOURCE_VALUE: "refreshed", OPERATOR_VALUE: "keep-me" },
          }),
        ]);
        expect(kickoffBuild).toHaveBeenCalledOnce();
      } finally {
        rmSync(localPath, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { framework: "node", importedSpec: toComposeSpec(composeServices[0]) },
    { framework: "unknown", importedSpec: null },
  ])("keeps source reconciliation for $framework service projects (#959)", async ({ framework, importedSpec }) => {
    repos.project.findById.mockResolvedValue(baseProject({ framework, composePath: null }));
    repos.service.listByProject.mockResolvedValue([{ ...composeServices[0], importedSpec }]);
    // Native openship.json services retain their detected framework. Migrated
    // projects can start with an unknown framework and no imported baseline.
    resolveProjectInfo.mockResolvedValue({ projectType: "services", services: composeServices });

    await triggerDeployment(ctx, { projectId: "project-1" });

    expect(repos.service.reconcileFromCompose).toHaveBeenCalledWith("project-1", composeServices);
    expect(kickoffBuild).toHaveBeenCalledOnce();
  });

  it.each(["repository", "subfolder"])(
    "refreshes a subfolder deployment from its %s manifest using the real parser and reconciler",
    async (manifestLocation) => {
      const localPath = mkdtempSync(join(tmpdir(), "openship-subfolder-deploy-"));
      try {
        mkdirSync(join(localPath, "go-api"));
        writeFileSync(join(localPath, "go-api", "Dockerfile"), "FROM node:22-alpine\n");
        // This belongs to local development, not the native production services.
        writeFileSync(
          join(localPath, "go-api", "compose.yaml"),
          "services:\n  dev-db:\n    image: postgres:16\n    network_mode: host\n",
        );
        const config = {
          rootDirectory: manifestLocation === "repository" ? "go-api" : "./",
          env: { API_URL: "https://source.example.com" },
          services: [{ name: "web", build: ".", env: { SOURCE_VALUE: "refreshed" } }],
        };
        writeFileSync(
          join(localPath, "openship.json"),
          JSON.stringify(
            manifestLocation === "repository"
              ? config
              : { framework: "fastapi", env: { OTHER_APP_SECRET: "not-for-this-project" } },
          ),
        );
        if (manifestLocation === "subfolder") {
          writeFileSync(join(localPath, "go-api", "openship.json"), JSON.stringify(config));
        }

        const baseline = { ...composeServices[0], buildArgs: {}, environment: {} };
        const state = installStatefulComposeRepo({
          ...baseline,
          projectId: "project-1",
          environment: { OPERATOR_VALUE: "keep-me" },
          importedSpec: toComposeSpec(baseline),
        });
        repos.project.findById.mockResolvedValue(
          baseProject({
            localPath,
            rootDirectory: "go-api",
            composePath: null,
          }),
        );
        const actualPrepare = await vi.importActual<
          typeof import("@repo/platform/engine/modules/deployments/prepare.service")
        >("@repo/platform/engine/modules/deployments/prepare.service");
        resolveProjectInfo.mockImplementationOnce(actualPrepare.resolveProjectInfo);
        const actualPipeline = await vi.importActual<
          typeof import("@repo/platform/engine/modules/deployments/build-pipeline")
        >("@repo/platform/engine/modules/deployments/build-pipeline");
        resolveServicePipelineMode.mockImplementationOnce(
          actualPipeline.resolveServicePipelineMode,
        );

        const project = await repos.project.findById("project-1");
        const preview = await actualPrepare.resolveProjectInfo({
          source: "local", path: localPath, rootDirectory: project.rootDirectory ?? undefined,
          composePath: project.composePath?.trim() || undefined, expectCompose: true,
        });
        await requestBuildAccess(ctx, {
          projectId: "project-1", composeRevision: composeSourceRevision("project-1", preview.services!),
        });

        expect(state.stored().environment).toEqual({
          SOURCE_VALUE: "refreshed",
          OPERATOR_VALUE: "keep-me",
        });
        expect(repos.service.reconcileFromCompose).toHaveBeenCalledOnce();
        expect(repos.deployment.create).toHaveBeenCalledOnce();
        const queued = repos.deployment.create.mock.calls[0]![0];
        expect(queued.meta.rootDirectory).toBe("go-api");
        expect(queued.meta.composeServices).toEqual([
          expect.objectContaining({
            name: "web",
            build: ".",
            environment: { SOURCE_VALUE: "refreshed", OPERATOR_VALUE: "keep-me" },
          }),
        ]);
        expect(decrypt(queued.envVars.API_URL)).toBe("https://source.example.com");
        expect(queued.envVars.OTHER_APP_SECRET).toBeUndefined();
        expect(kickoffBuild).toHaveBeenCalledOnce();
      } finally {
        rmSync(localPath, { recursive: true, force: true });
      }
    },
  );

  it("reconciles a code-only webhook when a persisted image expression depends on env", async () => {
    repos.project.findById.mockResolvedValue(
      baseProject({
        gitProvider: "github",
        gitUrl: "https://github.com/acme/app.git",
        gitOwner: "acme",
        gitRepo: "app",
        localPath: null,
      }),
    );
    repos.service.listByProject.mockResolvedValue([
      {
        id: "svc-api",
        name: "api",
        kind: "compose",
        enabled: true,
        advanced: {
          imageTemplate: {
            expression: "ghcr.io/acme/api:${MY_VERSION}",
            unresolvedVariables: [],
          },
        },
        importedSpec: { buildArgs: {} },
      },
    ]);

    const [saved] = await repos.service.listByProject("project-1");
    const source = { ...saved, importedSpec: undefined };
    saved.importedSpec = toComposeSpec(source);
    resolveProjectInfo.mockResolvedValue({ services: [source] });

    await triggerDeployment(ctx, {
      projectId: "project-1",
      trigger: "webhook",
      commitSha: "1eeaf7692a19ee6e7ecb64b9d1a5c3ee7c0ac2f5",
      changedPaths: ["src/index.ts"],
    });

    expect(resolveProjectInfo).toHaveBeenCalledOnce();
  });

  it("re-reads a templated stage on a code-only push without demanding review for an env change", async () => {
    repos.project.findById.mockResolvedValue(baseProject({ gitUrl: "https://github.com/acme/app.git", gitProvider: "github", gitOwner: "acme", gitRepo: "app", localPath: null }));
    const template = { expression: "${STAGE}" };
    const service = { name: "api", build: ".", advanced: { buildTarget: "dev", buildTargetTemplate: template } };
    const row = { ...criticalApiService(), ...service, image: null, importedSpec: toComposeSpec(service) };
    repos.service.listByProject.mockResolvedValue([row]);
    const next = { ...service, advanced: { ...service.advanced, buildTarget: "release" } };
    resolveProjectInfo.mockResolvedValue({ services: [next] });
    await triggerDeployment(ctx, { projectId: "project-1", trigger: "webhook", changedPaths: ["src/main.ts"] });
    expect(repos.service.reconcileFromCompose).toHaveBeenCalledWith("project-1", [next]);
  });

  it("reconciles a legacy image-only row before its first provenance-aware deploy", async () => {
    repos.project.findById.mockResolvedValue(
      baseProject({
        gitProvider: "github",
        gitUrl: "https://github.com/acme/app.git",
        gitOwner: "acme",
        gitRepo: "app",
        localPath: null,
      }),
    );
    repos.service.listByProject.mockResolvedValue([
      {
        id: "svc-api",
        name: "api",
        kind: "compose",
        enabled: true,
        image: "ghcr.io/acme/api:",
        build: null,
        advanced: null,
        importedSpec: { image: "ghcr.io/acme/api:", buildArgs: {} },
      },
    ]);

    const [saved] = await repos.service.listByProject("project-1");
    const source = { ...saved, importedSpec: undefined };
    saved.importedSpec = toComposeSpec(source);
    resolveProjectInfo.mockResolvedValue({ services: [source] });

    await triggerDeployment(ctx, {
      projectId: "project-1",
      trigger: "webhook",
      commitSha: "1eeaf7692a19ee6e7ecb64b9d1a5c3ee7c0ac2f5",
      changedPaths: ["src/index.ts"],
    });

    expect(resolveProjectInfo).toHaveBeenCalledOnce();
  });

  it.each([
    { entry: "smart redeploy", trigger: "manual", smartRoute: true, explicit: false, strict: false, wholeApp: true },
    { entry: "push", trigger: "webhook", smartRoute: false, explicit: true, strict: false, wholeApp: true },
    { entry: "exact hook", trigger: "webhook", smartRoute: false, explicit: true, strict: true, wholeApp: false },
    { entry: "service action", trigger: "manual", smartRoute: false, explicit: true, strict: false, wholeApp: false },
  ])("keeps primary-app release/role orchestration during $entry without broadening an explicit scope", async ({ trigger, smartRoute, explicit, strict, wholeApp }) => {
    const targets = ["svc-app", "svc-db"];
    repos.service.listByProject.mockResolvedValue(targets.map(id => ({ id, name: id, enabled: true, advanced: null })));
    resolveServicePipelineMode.mockResolvedValue({
      useServicePipeline: false,
      useSingleAppPipeline: false,
      primaryApp: { app: { id: "svc-app", name: "app" }, infrastructure: [{ id: "svc-db" }] },
      servicePreflightServices: [
        { name: "app", kind: "monorepo" },
        { name: "db", kind: "compose", image: "postgres:16" },
      ],
    });
    resolveSmartRoute.mockResolvedValue({ forceAll: false, serviceIds: targets, changedPaths: ["src/app.php"] });
    await triggerDeployment(ctx, {
      projectId: "project-1", trigger, smartRoute,
      ...(explicit ? { serviceIds: targets } : {}),
      strictServiceScope: strict,
    });
    const saved = repos.deployment.create.mock.calls.at(-1)![0];
    expect(saved.meta).toMatchObject({ primaryAppServiceName: "app" });
    if (wholeApp) {
      expect(saved.meta.targetServiceIds).toBeUndefined();
      expect(saved.meta.refreshServiceIds).toBeUndefined();
      expect(saved.forceAll).toBe(true);
    } else {
      expect(saved.meta.targetServiceIds).toEqual(targets);
      if (strict) expect(saved.meta.strictServiceScope).toBe(true);
    }
  });

  it.each([
    { trigger: "manual", smartRoute: true, routed: true },
    { trigger: "webhook", smartRoute: false, routed: true },
    { trigger: "manual", smartRoute: false, routed: false },
  ] as const)("preserves carry checks for routed targets only ($trigger, smart=$smartRoute)", async ({ trigger, smartRoute, routed }) => {
    const targets = ["svc-web", "svc-db"];
    repos.service.listByProject.mockResolvedValue(targets.map(id => ({ id, name: id, enabled: true, advanced: null })));
    const paths = ["web/index.ts"];
    resolveSmartRoute.mockResolvedValue({ forceAll: false, serviceIds: targets, changedPaths: smartRoute ? paths : undefined });
    await triggerDeployment(ctx, {
      projectId: "project-1", trigger, smartRoute,
      ...(!smartRoute && { serviceIds: targets }),
      ...(trigger === "webhook" && { routedFromDeploymentId: "dep-live", changedPaths: paths }),
    });
    const { meta, queuedBuild, changedPaths, changedPathsTruncated } = repos.deployment.create.mock.calls.at(-1)![0];
    expect(queuedBuild.expectedActiveDeploymentId).toBe(trigger === "webhook" ? "dep-live" : smartRoute ? null : undefined);
    expect(changedPaths).toEqual(routed ? paths : null);
    expect(changedPathsTruncated).toBe(false);
    expect(meta.targetServiceIds).toEqual(targets);
    expect(meta.keepUnchangedTargets).toBe(routed ? true : undefined);
  });

  it("rejects a scoped update combined with a config refresh before reconciliation", async () => {
    await expect(triggerDeployment(ctx, {
      projectId: "project-1", smartRoute: true, refresh: true, updateRevision: "a".repeat(64),
    })).rejects.toThrow("cannot be combined");
    expect(repos.deployment.create).not.toHaveBeenCalled();
  });

  it.each(["webhook", "update"])("persists the exact service scope for an %s deployment", async (trigger) => {
    const targets = ["svc-api", "svc-worker"];
    repos.service.listByProject.mockResolvedValue([
      { id: "svc-api", name: "api", enabled: true, advanced: null },
      { id: "svc-worker", name: "worker", enabled: true, advanced: null },
      { id: "svc-db", name: "db", enabled: true, advanced: null },
    ]);
    resolveSmartRoute.mockResolvedValue({
      forceAll: false,
      serviceIds: targets,
      changedPaths: undefined,
    });

    await triggerDeployment(ctx, {
      projectId: "project-1",
      serviceIds: targets,
      strictServiceScope: true,
      forcePullImages: trigger === "webhook",
      trigger,
    });

    expect(repos.deployment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger,
        meta: expect.objectContaining({
          targetServiceIds: targets,
          strictServiceScope: true,
          ...(trigger === "webhook" ? { forcePullImages: true } : {}),
        }),
      }),
    );
  });

  it("persists force-pull intent for a whole-project incoming hook", async () => {
    await triggerDeployment(ctx, {
      projectId: "project-1",
      forcePullImages: true,
      trigger: "webhook",
    });

    const meta = repos.deployment.create.mock.calls.at(-1)?.[0]?.meta;
    expect(meta).toMatchObject({ forcePullImages: true });
    expect(meta.targetServiceIds).toBeUndefined();
    expect(meta.strictServiceScope).toBeUndefined();
  });

  it.each(["webhook", "update"])("%s rejects a stale exact target after compose reconciliation and queues nothing", async (trigger) => {
    repos.service.listByProject.mockResolvedValue([
      { id: "svc-api", name: "api", enabled: true, advanced: null },
    ]);

    await expect(
      triggerDeployment(ctx, {
        projectId: "project-1",
        serviceIds: ["svc-api", "svc-deleted"],
        strictServiceScope: true,
        forcePullImages: true,
        trigger,
      }),
    ).rejects.toThrow(/svc-deleted/);

    expect(repos.deployment.create).not.toHaveBeenCalled();
    expect(kickoffBuild).not.toHaveBeenCalled();
  });

  it.each(["webhook", "update"])("%s rejects replacing a namespace provider without its dependent", async (trigger) => {
    repos.service.listByProject.mockResolvedValue([
      { id: "svc-vpn", name: "vpn", enabled: true, advanced: null },
      {
        id: "svc-sidecar",
        name: "sidecar",
        enabled: true,
        advanced: { networkMode: "service:vpn" },
      },
    ]);

    await expect(
      triggerDeployment(ctx, {
        projectId: "project-1",
        serviceIds: ["svc-vpn"],
        strictServiceScope: true,
        forcePullImages: true,
        trigger,
      }),
    ).rejects.toThrow(/svc-sidecar/);

    expect(repos.deployment.create).not.toHaveBeenCalled();
  });

  it("uses an explicit CLI server target in preflight and the frozen deployment snapshot", async () => {
    await triggerDeployment(ctx, {
      projectId: "project-1",
      branch: "main",
      commitSha: "abc123",
      serverId: "srv_remote",
    });

    expect(runPreflightChecks).toHaveBeenCalledWith(
      expect.objectContaining({
        deployTarget: "server",
        serverId: "srv_remote",
      }),
      expect.any(Object),
    );
    expect(repos.server.getInOrganization).toHaveBeenCalledWith("srv_remote", "org-1");
    expect(repos.deployment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        meta: expect.objectContaining({
          deployTarget: "server",
          serverId: "srv_remote",
        }),
      }),
    );
  });

  it("rejects a foreign explicit target before reconciliation or queue creation", async () => {
    repos.server.getInOrganization.mockResolvedValue(null);

    await expect(
      triggerDeployment(ctx, {
        projectId: "project-1",
        branch: "main",
        commitSha: "abc123",
        serverId: "srv_foreign",
      }),
    ).rejects.toMatchObject({ statusCode: 404, code: "SERVER_TARGET_UNAVAILABLE" });

    expect(repos.service.reconcileFromCompose).not.toHaveBeenCalled();
    expect(repos.deployment.create).not.toHaveBeenCalled();
    expect(kickoffBuild).not.toHaveBeenCalled();
  });

  it("bootstraps a declared composePath even when the first webhook changed another file (#689)", async () => {
    const commitSha = "1eeaf7692a19ee6e7ecb64b9d1a5c3ee7c0ac2f5";
    let storedRows: Record<string, unknown>[] = [];
    repos.service.listByProject.mockImplementation(async () => storedRows);
    repos.service.reconcileFromCompose.mockImplementation(async (_projectId, parsed) => {
      storedRows = parsed.map((service: Record<string, unknown>, index: number) => ({
        ...service,
        id: `svc-${index}`,
        projectId: "project-1",
        kind: "compose",
        enabled: true,
        exposed: service.exposed ?? false,
      }));
      return { services: storedRows, driftedNames: [] };
    });
    const actualPipeline = await vi.importActual<
      typeof import("@repo/platform/engine/modules/deployments/build-pipeline")
    >("@repo/platform/engine/modules/deployments/build-pipeline");
    resolveServicePipelineMode.mockImplementationOnce(actualPipeline.resolveServicePipelineMode);
    repos.project.findById.mockResolvedValue(
      baseProject({
        framework: "docker",
        composePath: "deploy/stack.yml",
        gitProvider: "github",
        gitUrl: "https://github.com/acme/app.git",
        gitOwner: "acme",
        gitRepo: "app",
        localPath: null,
        rootDirectory: "deploy",
      }),
    );

    await triggerDeployment(ctx, {
      projectId: "project-1",
      branch: "main",
      commitSha,
      trigger: "webhook",
      changedPaths: ["apps/api/src/index.ts"],
    });

    expect(resolveProjectInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "git",
        provider: "github",
        owner: "acme",
        repo: "app",
        branch: commitSha,
        composePath: "deploy/stack.yml",
        rootDirectory: "deploy",
      }),
    );
    expect(repos.service.reconcileFromCompose).toHaveBeenCalledWith("project-1", composeServices);
    expect(runPreflightChecks).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        multiService: true,
        composeServices: expect.arrayContaining([
          expect.objectContaining({ name: "web", build: ".", dockerfile: "Dockerfile" }),
        ]),
      }),
    );
    expect(repos.deployment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        meta: expect.objectContaining({
          serviceDeploymentMode: "services",
          composeServices: expect.arrayContaining([
            expect.objectContaining({ name: "web", build: ".", dockerfile: "Dockerfile" }),
          ]),
        }),
      }),
    );
    expect(syncProjectRouteState).not.toHaveBeenCalled();
    expect(kickoffBuild).toHaveBeenCalledWith(
      expect.objectContaining({ id: "project-1" }),
      expect.objectContaining({ id: "dep-1" }),
    );
  });

  it("bootstraps and reconciles a local-path compose project through the shared parser (#751)", async () => {
    let storedRows: Record<string, unknown>[] = [];
    repos.service.listByProject.mockImplementation(async () => storedRows);
    repos.service.reconcileFromCompose.mockImplementation(async (_projectId, parsed) => {
      storedRows = parsed.map((service: Record<string, unknown>, index: number) => ({
        ...service,
        id: `svc-local-${index}`,
        projectId: "project-1",
        kind: "compose",
        enabled: true,
      }));
      return { services: storedRows, driftedNames: [] };
    });
    const actualPipeline = await vi.importActual<
      typeof import("@repo/platform/engine/modules/deployments/build-pipeline")
    >("@repo/platform/engine/modules/deployments/build-pipeline");
    resolveServicePipelineMode.mockImplementationOnce(actualPipeline.resolveServicePipelineMode);
    repos.project.findById.mockResolvedValue(
      baseProject({
        composePath: "deploy/stack.yml",
        localPath: "/opt/apps/payments",
        rootDirectory: "deploy",
        gitProvider: "local",
        gitOwner: null,
        gitRepo: null,
      }),
    );

    await triggerDeployment(ctx, {
      projectId: "project-1",
      branch: "main",
      // A GitHub-only optimization must never skip a local filesystem refresh.
      changedPaths: ["src/index.ts"],
    });

    expect(resolveProjectInfo).toHaveBeenCalledWith({
      source: "local",
      path: "/opt/apps/payments",
      composePath: "deploy/stack.yml",
      rootDirectory: "deploy",
      env: {},
    });
    expect(repos.service.reconcileFromCompose).toHaveBeenCalledWith("project-1", composeServices);
    expect(runPreflightChecks).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        multiService: true,
        composeServices: expect.arrayContaining([expect.objectContaining({ name: "web" })]),
      }),
    );
    expect(repos.deployment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        meta: expect.objectContaining({
          serviceDeploymentMode: "services",
          composeServices: expect.arrayContaining([expect.objectContaining({ name: "web" })]),
        }),
      }),
    );
  });

  it("backfills pre-buildArgs compose baselines on a code-only webhook (#689)", async () => {
    repos.project.findById.mockResolvedValue(
      baseProject({
        composePath: "deploy/stack.yml",
        gitProvider: "github",
        gitUrl: "https://github.com/acme/app.git",
        gitOwner: "acme",
        gitRepo: "app",
        localPath: null,
      }),
    );
    repos.service.listByProject.mockResolvedValue([
      {
        ...composeServices[0],
        projectId: "project-1",
        // A real baseline written before #689 has no `buildArgs` key at all.
        importedSpec: (() => { const base = toComposeSpec(composeServices[0]); delete base.buildArgs; return base; })(),
      },
    ]);

    await triggerDeployment(ctx, {
      projectId: "project-1",
      branch: "main",
      commitSha: "1eeaf7692a19ee6e7ecb64b9d1a5c3ee7c0ac2f5",
      trigger: "webhook",
      changedPaths: ["apps/api/src/index.ts"],
    });

    expect(resolveProjectInfo).toHaveBeenCalledOnce();
    expect(repos.service.reconcileFromCompose).toHaveBeenCalledWith("project-1", composeServices);
  });

  it("keeps the code-only webhook fast path after the compose baseline is current", async () => {
    repos.project.findById.mockResolvedValue(
      baseProject({
        composePath: "deploy/stack.yml",
        gitProvider: "github",
        gitUrl: "https://github.com/acme/app.git",
        gitOwner: "acme",
        gitRepo: "app",
        localPath: null,
      }),
    );
    repos.service.listByProject.mockResolvedValue([
      {
        ...composeServices[0],
        projectId: "project-1",
        importedSpec: toComposeSpec(composeServices[0]),
      },
    ]);

    await triggerDeployment(ctx, {
      projectId: "project-1",
      branch: "main",
      commitSha: "1eeaf7692a19ee6e7ecb64b9d1a5c3ee7c0ac2f5",
      trigger: "webhook",
      changedPaths: ["apps/api/src/index.ts"],
    });

    expect(resolveProjectInfo).not.toHaveBeenCalled();
    expect(repos.service.reconcileFromCompose).not.toHaveBeenCalled();
  });

  it.each(["", "go-api"])(
    "reconciles native services when openship.json changes under %j",
    async (rootDirectory) => {
      repos.project.findById.mockResolvedValue(
        baseProject({
          gitProvider: "github",
          gitUrl: "https://github.com/acme/app.git",
          gitOwner: "acme",
          gitRepo: "app",
          localPath: null,
          rootDirectory,
        }),
      );
      repos.service.listByProject.mockResolvedValue([
        {
          ...composeServices[0],
          projectId: "project-1",
          importedSpec: toComposeSpec(composeServices[0]),
        },
      ]);

      await triggerDeployment(ctx, {
        projectId: "project-1",
        trigger: "webhook",
        commitSha: "1eeaf7692a19ee6e7ecb64b9d1a5c3ee7c0ac2f5",
        changedPaths: [rootDirectory ? `${rootDirectory}/openship.json` : "openship.json"],
      });

      expect(resolveProjectInfo).toHaveBeenCalledOnce();
      expect(resolveProjectInfo).toHaveBeenCalledWith(
        expect.objectContaining({
          source: "git",
          provider: "github",
          rootDirectory,
        }),
      );
      expect(repos.service.reconcileFromCompose).toHaveBeenCalledWith("project-1", composeServices);
    },
  );

  it.each(["deploy/stack.yml", "deploy\\stack.yml"])("refuses unsafe changes to the declared Compose file %s", async (composePath) => {
    repos.project.findById.mockResolvedValue(
      baseProject({
        composePath,
        gitProvider: "github",
        gitUrl: "https://github.com/acme/app.git",
        gitOwner: "acme",
        gitRepo: "app",
        localPath: null,
      }),
    );
    repos.service.listByProject.mockResolvedValue([
      {
        ...composeServices[0],
        projectId: "project-1",
        importedSpec: toComposeSpec(composeServices[0]),
      },
    ]);
    resolveProjectInfo.mockRejectedValueOnce(
      new ComposeConfigurationError(
        "The Docker Compose file declares options Openship can't deploy faithfully: build.ssh",
      ),
    );

    await expect(
      triggerDeployment(ctx, {
        projectId: "project-1",
        branch: "main",
        commitSha: "1eeaf7692a19ee6e7ecb64b9d1a5c3ee7c0ac2f5",
        trigger: "webhook",
        changedPaths: ["deploy/stack.yml"],
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("build.ssh"),
    });

    expect(repos.service.reconcileFromCompose).not.toHaveBeenCalled();
    expect(repos.deployment.create).not.toHaveBeenCalled();
    expect(kickoffBuild).not.toHaveBeenCalled();
  });

  it.each(["ECONNRESET", "GitHub API unavailable"])(
    "stops before queuing when a required Compose source refresh fails: %s (#893)", async (message) => {
      repos.project.findById.mockResolvedValue(baseProject({
        composePath: "compose.yml", localPath: null,
        gitOwner: "acme", gitRepo: "app", gitProvider: "github", gitUrl: "https://github.com/acme/app.git",
      }));
      repos.service.listByProject.mockResolvedValue(composeServices);
      resolveProjectInfo.mockRejectedValueOnce(new Error(message));
      await expect(triggerDeployment(ctx, { projectId: "project-1", branch: "main" }))
        .rejects.toMatchObject({ statusCode: 502, message: expect.stringContaining(message) });
      expect(repos.deployment.create).not.toHaveBeenCalled();
      expect(kickoffBuild).not.toHaveBeenCalled();
    },
  );

  it("falls back to stored image-only Compose services when localPath is unreadable with ENOENT (#1583)", async () => {
    const enoent = Object.assign(new Error("ENOENT: no such file or directory, stat '/home/ubuntu/calrs'"), {
      code: "ENOENT",
    });
    repos.project.findById.mockResolvedValue(baseProject({
      composePath: "docker-compose.yml",
      localPath: "/home/ubuntu/calrs",
      gitOwner: null,
      gitRepo: null,
      gitProvider: "local",
      gitUrl: null,
    }));
    repos.service.listByProject.mockResolvedValue([
      {
        ...composeServices[0],
        build: undefined,
        dockerfile: undefined,
        image: "ghcr.io/olivierlambert/calrs:latest",
      },
    ]);
    resolveProjectInfo.mockRejectedValueOnce(enoent);
    await expect(triggerDeployment(ctx, { projectId: "project-1", branch: "main" }))
      .resolves.toBeDefined();
    expect(repos.deployment.create).toHaveBeenCalled();
    expect(kickoffBuild).toHaveBeenCalled();
  });

  it.each([null, "poisoned"])(
    "preserves a %s legacy Compose value without blocking code-only webhooks (#893)",
    async (baseline) => {
      const parsed = {
        ...composeServices[0],
        environment: { MY_VAR: "B" },
        environmentTemplates: { MY_VAR: "${MY_VAR}" },
        advanced: { ...composeServices[0].advanced, environmentTemplateKeys: ["MY_VAR"] },
      };
      const state = installStatefulComposeRepo({
        ...parsed,
        environmentTemplates: undefined,
        projectId: "project-1",
        environment: { MY_VAR: "cached-private-value" },
        importedSpec: baseline ? toComposeSpec(parsed) : null,
        driftSpec: null,
      });
      repos.project.findById.mockResolvedValue(
        baseProject({
          composePath: "compose.yml",
          localPath: null,
          gitOwner: "acme",
          gitRepo: "app",
          gitProvider: "github",
          gitUrl: "https://github.com/acme/app.git",
        }),
      );
      resolveProjectInfo.mockResolvedValueOnce({ services: [parsed] });
      await triggerDeployment(ctx, {
        projectId: "project-1",
        branch: "main",
        trigger: "webhook",
        changedPaths: ["src/index.ts"],
      });
      expect(state.stored().environment).toEqual({ MY_VAR: "cached-private-value" });
      expect(state.stored().advanced?.environmentOverrideKeys).toContain("MY_VAR");
      expect(state.stored().driftSpec).toBeNull();
      expect(repos.deployment.create).toHaveBeenCalled();
      expect(kickoffBuild).toHaveBeenCalled();
    },
  );

  it("keeps configuration and credentials untouched until changed source is reviewed", async () => {
    const state = installStatefulComposeRepo(criticalApiService());
    repos.project.findById.mockResolvedValue(
      baseProject({
        composePath: "compose.yml",
        gitProvider: "github",
        gitUrl: "https://github.com/acme/app.git",
        gitOwner: "acme",
        gitRepo: "app",
        localPath: null,
      }),
    );
    const proposed = {
      name: "api",
      image: "example/api:2",
      ports: ["4000"],
      // The regression: a repo edit kept only baseline runtime keys and removed
      // auth/SMTP credentials from the Compose-owned map.
      environment: { NODE_ENV: "production", PORT: "4000" },
      volumes: ["api_data:/data"],
    };
    resolveProjectInfo.mockResolvedValue({ services: [proposed] });
    const actualPipeline = await vi.importActual<
      typeof import("@repo/platform/engine/modules/deployments/build-pipeline")
    >("@repo/platform/engine/modules/deployments/build-pipeline");
    resolveServicePipelineMode.mockImplementationOnce(actualPipeline.resolveServicePipelineMode);

    await expect(
      triggerDeployment(ctx, {
        projectId: "project-1",
        branch: "main",
        commitSha: "1eeaf7692a19ee6e7ecb64b9d1a5c3ee7c0ac2f5",
        changedPaths: ["compose.yml"],
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: "COMPOSE_REVIEW_REQUIRED" });

    expect(state.stored().environment).toEqual(criticalApiEnvironment);
    expect(state.stored().image).toBe("example/api:1");
    expect(state.stored().importedSpec).toEqual(criticalApiService().importedSpec);
    expect(state.writes).toEqual([]);
    expect(runPreflightChecks).not.toHaveBeenCalled();
    expect(repos.deployment.create).not.toHaveBeenCalled();
    expect(kickoffBuild).not.toHaveBeenCalled();
  });

  /**
   * `commitSha` is a free string on the wire (`openship deploy --commit 1eeaf76`,
   * the MCP deploy tool, a CI script) and git checks out an abbreviation happily —
   * so the deploy is right while the row records a name no value comparison can
   * match. That row is what the drift banner reads, which is how a project
   * deployed at `1eeaf76` came to be offered `1eeaf76` as a new commit forever.
   */
  it("stores the full sha for an abbreviated --commit ref", async () => {
    const full = "1eeaf7692a19ee6e7ecb64b9d1a5c3ee7c0ac2f5";
    repos.project.findById.mockResolvedValue(
      baseProject({ gitProvider: "github", gitOwner: "acme", gitRepo: "app", localPath: null }),
    );
    getCommitByRef.mockResolvedValue({ sha: full, message: "feat: queue" });

    await triggerDeployment(ctx, {
      projectId: "project-1",
      branch: "main",
      commitSha: "1eeaf76",
    });

    expect(getCommitByRef).toHaveBeenCalledWith(ctx, "acme", "app", "1eeaf76", {});
    expect(repos.deployment.create).toHaveBeenCalledWith(
      expect.objectContaining({ commitSha: full }),
    );
  });

  it("keeps an unresolvable ref verbatim rather than failing the deploy", async () => {
    repos.project.findById.mockResolvedValue(
      baseProject({ gitProvider: "github", gitOwner: "acme", gitRepo: "app", localPath: null }),
    );
    getCommitByRef.mockResolvedValue(null); // rate limited / no credential / bad ref

    await triggerDeployment(ctx, {
      projectId: "project-1",
      branch: "main",
      commitSha: "1eeaf76",
    });

    expect(repos.deployment.create).toHaveBeenCalledWith(
      expect.objectContaining({ commitSha: "1eeaf76" }),
    );
  });

  it("preserves the pinned commit message on a dashboard update without substituting new HEAD", async () => {
    const full = "1eeaf7692a19ee6e7ecb64b9d1a5c3ee7c0ac2f5";
    repos.project.findById.mockResolvedValue(
      baseProject({ gitProvider: "github", gitOwner: "acme", gitRepo: "app", localPath: null }),
    );
    getCommitByRef.mockResolvedValue({ sha: full, message: "Improve homepage" });
    await triggerDeployment(ctx, { projectId: "project-1", smartRoute: true, commitSha: full });
    expect(repos.deployment.create.mock.calls.at(-1)![0]).toMatchObject({ commitSha: full, commitMessage: "Improve homepage" });
    expect(getLatestCommit).not.toHaveBeenCalled();
  });

  it("spends no lookup on a sha that is already canonical", async () => {
    const full = "1eeaf7692a19ee6e7ecb64b9d1a5c3ee7c0ac2f5";
    repos.project.findById.mockResolvedValue(
      baseProject({ gitProvider: "github", gitOwner: "acme", gitRepo: "app", localPath: null }),
    );

    await triggerDeployment(ctx, { projectId: "project-1", branch: "main", commitSha: full });

    expect(getCommitByRef).not.toHaveBeenCalled();
    expect(repos.deployment.create).toHaveBeenCalledWith(
      expect.objectContaining({ commitSha: full }),
    );
  });

  it("resolves service mode before preflight for reused snapshots", async () => {
    await triggerDeployment(ctx, {
      projectId: "project-1",
      branch: "main",
      commitSha: "abc123",
      reuseSnapshot: {
        meta: baseSnapshot(),
        envVars: null,
      },
    });

    expect(resolveServicePipelineMode).toHaveBeenCalledWith(
      expect.objectContaining({ id: "project-1" }),
      expect.objectContaining({ composeServices }),
    );
    expect(runPreflightChecks).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        multiService: true,
        composeServices,
      }),
    );
  });

  it("keeps a rollback on its frozen image expression and environment", async () => {
    const frozenEnv = { MY_VERSION: encrypt("1.2.3") };
    const frozenSnapshot = baseSnapshot();
    frozenSnapshot.envPhases = { PRIVATE_KEY: "runtime" };
    frozenSnapshot.securityApproval = { deploymentId: "old-source", approvedBy: "previous-approver", expiresAt: "2026-10-25T00:00:00Z", serviceId: "old-service", image: "node@sha256:old", environmentFingerprint: "old" };
    frozenSnapshot.composeServices = [
      {
        name: "api",
        image: "ghcr.io/acme/api:",
        ports: [],
        dependsOn: [],
        environment: {},
        volumes: [],
        advanced: {
          imageTemplate: {
            expression: "ghcr.io/acme/api:${MY_VERSION}",
            unresolvedVariables: ["MY_VERSION"],
          },
        },
      },
    ];
    repos.project.listEnvVars.mockResolvedValue([{ key: "MY_VERSION", value: encrypt("9.9.9") }]);

    await triggerDeployment(ctx, {
      projectId: "project-1",
      trigger: "rollback",
      reuseSnapshot: { meta: frozenSnapshot, envVars: frozenEnv },
    });

    expect(repos.project.listEnvVars).not.toHaveBeenCalled();
    expect(repos.deployment.create.mock.calls.at(-1)?.[0].meta.envPhases).toEqual(frozenSnapshot.envPhases);
    expect(repos.deployment.create.mock.calls.at(-1)?.[0].meta).not.toHaveProperty("securityApproval");
    expect(resolveProjectInfo).not.toHaveBeenCalled();
    expect(repos.deployment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        envVars: frozenEnv,
        meta: expect.objectContaining({
          composeServices: [
            expect.objectContaining({
              image: "ghcr.io/acme/api:",
              advanced: expect.objectContaining({
                imageTemplate: expect.objectContaining({
                  expression: "ghcr.io/acme/api:${MY_VERSION}",
                }),
              }),
            }),
          ],
        }),
      }),
    );
  });

  it("replays a frozen release image without authorizing a repository linked later", async () => {
    repos.project.findById.mockResolvedValue(
      baseProject({
        gitProvider: "github",
        gitUrl: "https://github.com/acme/current-source.git",
        gitOwner: "acme",
        gitRepo: "current-source",
        localPath: null,
        framework: "node",
      }),
    );
    const frozenImage = `ghcr.io/acme/release-app@sha256:${"c".repeat(64)}`;
    const frozenSnapshot = releaseSnapshot({
      repoUrl: "",
      localPath: undefined,
      hasBuild: false,
      source: "image",
      build: "prebuilt",
      workload: "web",
      releaseImageRef: frozenImage,
      composeServices: undefined,
    });
    resolveServicePipelineMode.mockResolvedValueOnce({
      useServicePipeline: false,
      servicePreflightServices: [],
      useSingleAppPipeline: true,
    });

    await triggerDeployment(ctx, {
      projectId: "project-1",
      branch: "frozen-release-branch",
      trigger: "rollback",
      reuseSnapshot: {
        meta: frozenSnapshot,
        envVars: { API_KEY: "encrypted-frozen" },
      },
    });

    expect(assertGitHubRepoAccess).not.toHaveBeenCalled();
    expect(getCommitByRef).not.toHaveBeenCalled();
    expect(repos.deployment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        commitSha: undefined,
        meta: expect.objectContaining({ releaseImageRef: frozenImage }),
      }),
    );
  });

  it("refreshes a single app from its active artifact with zero service rows (#674)", async () => {
    repos.project.findById.mockResolvedValue(
      baseProject({
        activeDeploymentId: "dep-live",
        framework: "nextjs",
        gitProvider: "github",
        gitUrl: "https://github.com/acme/app.git",
        gitOwner: "acme",
        gitRepo: "app",
        localPath: null,
      }),
    );
    repos.deployment.findById.mockResolvedValue({
      id: "dep-live", projectId: "project-1", organizationId: "org-1",
      imageRef: "openship/app:bld_live",
      commitSha: "abc123",
      commitMessage: "live commit",
      createdAt: new Date("2026-08-23T00:00:00Z"),
    });
    repos.service.listByProject.mockResolvedValue([]);
    resolveServicePipelineMode.mockResolvedValue({
      useServicePipeline: false,
      servicePreflightServices: [],
      useSingleAppPipeline: true,
    });

    await triggerDeployment(ctx, {
      projectId: "project-1",
      environment: "production",
      refresh: true,
    });

    expect(repos.deployment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        commitSha: "abc123",
        forceAll: false,
        meta: expect.objectContaining({
          refreshAppDeploymentId: "dep-live",
          handoverAppImage: "openship/app:bld_live",
        }),
      }),
    );
    const meta = repos.deployment.create.mock.calls.at(-1)?.[0]?.meta;
    expect(meta.targetServiceIds).toBeUndefined();
    expect(meta.refreshServiceIds).toBeUndefined();
  });

  it.each([
    { serviceIds: undefined, expected: ["svc-api", "svc-worker", "svc-db"] },
    { serviceIds: ["svc-api"], expected: ["svc-api"] },
  ])("keeps a forced topology refresh at its requested scope ($expected)", async ({ serviceIds, expected }) => {
    repos.project.findById.mockResolvedValue(baseProject({ activeDeploymentId: "dep-live" }));
    repos.deployment.findById.mockResolvedValue({
      id: "dep-live", projectId: "project-1", organizationId: "org-1", commitSha: "running-commit", createdAt: new Date("2026-08-20T00:00:00Z"),
    });
    repos.service.listByProject.mockResolvedValue([
      { id: "svc-api", name: "api", enabled: true, image: "acme/api:1" },
      { id: "svc-worker", name: "worker", enabled: true, image: "acme/worker:1" },
      { id: "svc-db", name: "db", enabled: true, image: "postgres:16" },
      { id: "svc-off", name: "disabled", enabled: false, image: "redis:7" },
    ]);
    // Without the explicit-all override this unrelated edit narrows an
    // environment resource resize to just the worker.
    repos.project.listEnvVarChangeMeta.mockResolvedValue([
      { key: "LOG_LEVEL", serviceId: "svc-worker", updatedAt: new Date("2026-08-21T00:00:00Z") },
    ]);
    await triggerDeployment(ctx, { projectId: "project-1", refresh: true, forceAll: true, serviceIds });
    expect(repos.deployment.create).toHaveBeenCalledWith(expect.objectContaining({
      commitSha: "running-commit", forceAll: false,
      meta: expect.objectContaining({ targetServiceIds: expected, refreshServiceIds: expected }),
    }));
  });

  it("returns an actionable 409 for a services project with nothing enabled", async () => {
    repos.project.findById.mockResolvedValue(baseProject({ activeDeploymentId: "dep-live" }));
    repos.deployment.findById.mockResolvedValue({
      id: "dep-live", projectId: "project-1", organizationId: "org-1",
      createdAt: new Date("2026-08-23T00:00:00Z"),
    });
    repos.service.listByProject.mockResolvedValue([]);

    await expect(
      triggerDeployment(ctx, { projectId: "project-1", refresh: true }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(repos.deployment.create).not.toHaveBeenCalled();
  });

  it.each([false, true])("requires an active deployment to refresh (service pipeline: %s)", async (useServicePipeline) => {
    repos.project.findById.mockResolvedValue(
      baseProject({
        framework: "nextjs",
        activeDeploymentId: null,
      }),
    );
    resolveServicePipelineMode.mockResolvedValue({
      useServicePipeline,
      servicePreflightServices: [],
      useSingleAppPipeline: !useServicePipeline,
    });

    await expect(
      triggerDeployment(ctx, { projectId: "project-1", refresh: true }),
    ).rejects.toMatchObject({ statusCode: 409, message: "Nothing to refresh yet — deploy the project first." });
    expect(repos.deployment.create).not.toHaveBeenCalled();
  });

  it("returns an actionable 409 for a static single-app project", async () => {
    repos.project.findById.mockResolvedValue(
      baseProject({
        framework: "nextjs",
        activeDeploymentId: "dep-live",
        productionMode: "static",
        hasServer: false,
      }),
    );
    repos.deployment.findById.mockResolvedValue({
      id: "dep-live", projectId: "project-1", organizationId: "org-1",
      createdAt: new Date("2026-08-23T00:00:00Z"),
    });
    resolveServicePipelineMode.mockResolvedValue({
      useServicePipeline: false,
      servicePreflightServices: [],
      useSingleAppPipeline: true,
    });

    await expect(
      triggerDeployment(ctx, { projectId: "project-1", refresh: true }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(repos.deployment.create).not.toHaveBeenCalled();
  });

  it("returns an actionable 409 for a cloud single-app project", async () => {
    repos.project.findById.mockResolvedValue(
      baseProject({
        framework: "nextjs",
        activeDeploymentId: "dep-live",
        workspaceId: "ws-live",
      }),
    );
    repos.deployment.findById.mockResolvedValue({
      id: "dep-live", projectId: "project-1", organizationId: "org-1",
      imageRef: "ws-live",
      createdAt: new Date("2026-08-23T00:00:00Z"),
    });
    resolveServicePipelineMode.mockResolvedValue({
      useServicePipeline: false,
      servicePreflightServices: [],
      useSingleAppPipeline: true,
    });

    await expect(
      triggerDeployment(ctx, { projectId: "project-1", refresh: true }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(repos.deployment.create).not.toHaveBeenCalled();
  });
});

describe("redeployBuildSession environment snapshot", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    repos.deployment.listInFlightByProject.mockResolvedValue([]);
    const project = baseProject({ activeDeploymentId: "dep-old" });
    repos.deployment.findById.mockResolvedValue({
      id: "dep-old",
      projectId: project.id,
      organizationId: project.organizationId,
      branch: "main",
      environment: "production",
      framework: "docker-compose",
      commitSha: "old-sha",
      commitMessage: "old commit",
      envVars: { FROM_OLD_RELEASE: "stale" },
      meta: baseSnapshot(),
    });
    repos.project.findById.mockResolvedValue(project);
    repos.project.listEnvVars.mockResolvedValue([{ key: "MANUAL_ENV", value: "keep-me" }]);
    repos.service.listByProject.mockResolvedValue([]);
    repos.deployment.listByProject.mockResolvedValue({ rows: [] });
    repos.deployment.getLatestSuccessfulForBranch.mockResolvedValue(null);
    repos.deployment.create.mockResolvedValue({ id: "dep-new", projectId: project.id });
    repos.deployment.createBuildSession.mockResolvedValue(undefined);
    repos.deployment.supersedeReconciling.mockResolvedValue(undefined);
    repos.deployment.supersedePendingDecisions.mockResolvedValue(undefined);
    assertGitHubRepoAccess.mockResolvedValue(undefined);
    resolveProjectSourceEnv.mockResolvedValue(undefined);
    resolveStrategy.mockResolvedValue("local");
    kickoffBuild.mockResolvedValue("session-new");
  });

  it("refuses to replay a legacy preview deployment on the production runtime (#195)", async () => {
    const old = await repos.deployment.findById();
    repos.deployment.findById.mockResolvedValue({ ...old, environment: "preview" });

    await expect(redeployBuildSession(ctx, "dep-old")).rejects.toMatchObject({
      code: "DEPLOYMENT_ENVIRONMENT_TARGET_MISMATCH",
    });
    expect(repos.project.listEnvVars).not.toHaveBeenCalled();
    expect(repos.deployment.create).not.toHaveBeenCalled();
    expect(kickoffBuild).not.toHaveBeenCalled();
  });

  it("uses current project env and keeps service scopes out of the flat snapshot", async () => {
    await redeployBuildSession(ctx, "dep-old");
    expect(repos.project.listEnvVars).toHaveBeenCalledWith("project-1", "production", null);
    expect(repos.deployment.create).toHaveBeenCalledWith(
      expect.objectContaining({ envVars: { MANUAL_ENV: "keep-me" } }),
    );
  });

  it("keeps missing service limits unset when freezing a Cloud app retry", async () => {
    const project = baseProject({
      appTemplateId: "supabase",
      isApp: true,
      deployTarget: "cloud",
      gitProvider: null,
      localPath: null,
      hasBuild: false,
    });
    const services = getAppTemplate("supabase")!.services!.map((service) => ({
      id: `svc-${service.name}`,
      projectId: project.id,
      name: service.name,
      kind: "compose",
      enabled: true,
      image: service.image,
      advanced: { stopGracePeriod: "30s" } as Record<string, unknown>,
    }));
    const previous = {
      ...baseSnapshot(),
      deployTarget: "cloud",
      serviceDeploymentMode: "services",
      composeServices: services.map((service) => ({ ...service, advanced: { ...service.advanced } })),
    };
    repos.project.findById.mockResolvedValue(project);
    repos.deployment.findById.mockResolvedValue({
      id: "dep-old", projectId: project.id, organizationId: project.organizationId,
      branch: "main", environment: "production", framework: "docker-compose", status: "failed",
      meta: previous,
    });
    repos.service.listByProject.mockResolvedValue(services);
    repos.service.seedDraftAppResourceDefaults.mockImplementationOnce(async ({ profiles }) => {
      for (const service of services) {
        const profile = profiles.find((entry: { name: string }) => entry.name === service.name);
        if (profile) service.advanced.resources = { ...profile.resources };
      }
    });

    await redeployBuildSession(ctx, "dep-old");

    const queued = repos.deployment.create.mock.calls[0]![0];
    expect(cloudDockerResources({
      resources: queued.meta.resources,
      services: queued.meta.composeServices.map((service: { advanced: { resources: ResourceValues } }) => ({
        resources: service.advanced.resources,
      })),
    })).toEqual({ cpuCores: 0.25, memoryMb: 1024, diskMb: 8192 });
    expect(repos.service.seedDraftAppResourceDefaults).not.toHaveBeenCalled();
    expect(queued.meta.composeServices.every((service: { advanced: { resources?: ResourceValues } }) =>
      service.advanced.resources === undefined)).toBe(true);
    expect(queued.envVars).toEqual({ MANUAL_ENV: "keep-me" });
    expect(queued.meta.composeServices.every((service: { advanced: { stopGracePeriod: string } }) =>
      service.advanced.stopGracePeriod === "30s")).toBe(true);
    expect(previous.composeServices.every((service) => service.advanced.resources === undefined)).toBe(true);
  });

  it("refreshes openship.json env for a single-app redeploy without parsing Compose", async () => {
    repos.deployment.findById.mockResolvedValue({
      id: "dep-old",
      projectId: "project-1",
      organizationId: "org-1",
      branch: "main",
      environment: "production",
      framework: "nextjs",
      commitSha: "old-sha",
      commitMessage: "old commit",
      envVars: null,
      meta: { ...baseSnapshot(), framework: "nextjs", serviceDeploymentMode: "single" },
    });
    resolveProjectSourceEnv.mockResolvedValueOnce({
      openshipEnv: { NEXT_PUBLIC_API_URL: "https://api.example.com" },
    });

    await redeployBuildSession(ctx, "dep-old");

    expect(resolveProjectInfo).not.toHaveBeenCalled();
    const captured = repos.deployment.create.mock.calls.at(-1)?.[0]?.envVars;
    expect(decrypt(captured.NEXT_PUBLIC_API_URL)).toBe("https://api.example.com");
  });

  it("updates update_status cache when resolving a new commit on redeploy", async () => {
    const project = baseProject({
      id: "project-1",
      organizationId: "org-1",
      activeDeploymentId: "dep-old",
      gitProvider: "github",
      gitOwner: "oblien",
      gitRepo: "openship",
      gitBranch: "main",
    });
    repos.project.findById.mockResolvedValue(project);
    getLatestCommit.mockResolvedValue({
      sha: "new-sha-123456789012345678901234567890",
      message: "feat: new commit",
    });

    await redeployBuildSession(ctx, "dep-old");

    expect(repos.updateStatus.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: project.organizationId,
        projectId: project.id,
        kind: "commit",
        checkedAt: expect.any(Date),
        detail: expect.objectContaining({
          key: "oblien/openship#main",
          latestSha: "new-sha-123456789012345678901234567890",
          latestMessage: "feat: new commit",
        }),
      }),
    );
  });

  it("re-resolves a Compose image from the current project env on redeploy", async () => {
    const project = baseProject({
      activeDeploymentId: "dep-old",
      composePath: "compose.yml",
      gitProvider: "github",
      gitUrl: "https://github.com/acme/app.git",
      gitOwner: "acme",
      gitRepo: "app",
      localPath: null,
    });
    repos.project.findById.mockResolvedValue(project);
    const imageTemplate = {
      expression: "ghcr.io/acme/api:${MY_VERSION}",
      unresolvedVariables: [],
    };
    const initial = {
      name: "api",
      image: "ghcr.io/acme/api:1.0.0",
      ports: ["4000"],
      dependsOn: [],
      environment: {},
      volumes: [],
      advanced: { imageTemplate },
    };
    const state = installStatefulComposeRepo({
      id: "svc-api",
      projectId: "project-1",
      kind: "compose",
      enabled: true,
      exposed: false,
      exposedPort: null,
      domain: null,
      customDomain: null,
      domainType: "free",
      publicEndpoints: [],
      driftSpec: null,
      ...initial,
      importedSpec: toComposeSpec(initial),
    });
    const next = { ...initial, image: "ghcr.io/acme/api:2.0.0" };
    const encryptedVersion = encrypt("2.0.0");
    repos.project.listEnvVars.mockResolvedValue([{ key: "MY_VERSION", value: encryptedVersion }]);
    resolveProjectInfo.mockResolvedValue({ services: [next] });
    getLatestCommit.mockResolvedValue({ sha: "new-sha", message: "release 2.0.0" });

    await redeployBuildSession(ctx, "dep-old");

    expect(resolveProjectInfo).toHaveBeenCalledWith(
      expect.objectContaining({ env: { MY_VERSION: "2.0.0" } }),
    );
    expect(state.stored().image).toBe("ghcr.io/acme/api:2.0.0");
    expect(repos.deployment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        envVars: { MY_VERSION: encryptedVersion },
        meta: expect.objectContaining({
          composeServices: [
            expect.objectContaining({
              image: "ghcr.io/acme/api:2.0.0",
              advanced: expect.objectContaining({ imageTemplate }),
            }),
          ],
        }),
      }),
    );
  });

  it("requires review without changing saved env when the new Compose file deletes critical keys", async () => {
    const project = baseProject({
      activeDeploymentId: "dep-old",
      composePath: "compose.yml",
      gitProvider: "github",
      gitUrl: "https://github.com/acme/app.git",
      gitOwner: "acme",
      gitRepo: "app",
      localPath: null,
    });
    repos.project.findById.mockResolvedValue(project);
    const state = installStatefulComposeRepo(criticalApiService());
    const proposed = {
      name: "api",
      image: "example/api:2",
      ports: ["4000"],
      environment: { NODE_ENV: "production", PORT: "4000" },
      volumes: ["api_data:/data"],
    };
    resolveProjectInfo.mockResolvedValue({ services: [proposed] });
    getLatestCommit.mockResolvedValue({ sha: "new-sha", message: "remove legacy inline env" });

    await expect(redeployBuildSession(ctx, "dep-old")).rejects.toMatchObject({
      statusCode: 409, code: "COMPOSE_REVIEW_REQUIRED",
    });
    expect(state.stored().environment).toEqual(criticalApiEnvironment);
    expect(state.stored().image).toBe("example/api:1");
    expect(state.writes).toEqual([]);
    expect(repos.deployment.create).not.toHaveBeenCalled();
    expect(kickoffBuild).not.toHaveBeenCalled();
  });
});

/**
 * Folder-upload deploys (#334): the scan parses the uploaded compose file, but
 * the documented session → scan → ensure → deploy flow has no step that hands
 * those services back — so the deploy must take them off the upload session or
 * the project deploys with zero service rows.
 */
describe("requestBuildAccess — folder-upload compose services", () => {
  it.each([false, true])("retains a source expression across the wizard handoff unless edited (manual=%s)", async (manual) => {
    repos.project.findById.mockResolvedValue(baseProject({ composePath: "compose.yml",
      gitProvider: "github", gitUrl: "https://github.com/acme/app.git", gitOwner: "acme", gitRepo: "app", localPath: null }));
    const draft = { ...scannedServices[0], environment: { TITLE: "Site" } };
    const source = { ...draft, environmentTemplates: { TITLE: "${TITLE:-Site}" },
      advanced: { environmentTemplateKeys: ["TITLE"] } };
    installStatefulComposeRepo({ ...draft, id: "svc-api", projectId: "project-1", kind: "compose",
      enabled: true, exposed: false, importedSpec: null, driftSpec: null });
    resolveProjectInfo.mockResolvedValue({ services: [source] });
    getLatestCommit.mockResolvedValue({ sha: "new-sha", message: "release" });
    await requestBuildAccess(ctx, { projectId: "project-1",
      services: [manual ? { ...draft, environment: { TITLE: "Pinned" } } : draft] as any,
      serviceDeploymentMode: "services" });
    const submitted = repos.service.syncFromCompose.mock.calls.at(-1)?.[1]?.[0];
    expect(submitted.environment).toEqual({ TITLE: manual ? "Pinned" : "${TITLE:-Site}" });
    expect(submitted.advanced?.environmentTemplateKeys).toEqual(manual ? [] : ["TITLE"]);
  });

  it.each([false, true])("preserves wizard command ownership through an environment refresh (manual=%s)", async (manual) => {
    repos.project.findById.mockResolvedValue(baseProject({ composePath: "compose.yml",
      gitProvider: "github", gitUrl: "https://github.com/acme/app.git", gitOwner: "acme", gitRepo: "app", localPath: null }));
    const initial = { ...scannedServices[0], command: "echo ", commandArgv: ["echo", ""],
      advanced: { commandTemplate: { expression: ["echo", "${VALUE}"], unresolvedVariables: ["VALUE"] } } };
    const refreshed = { ...initial, command: "echo new", commandArgv: ["echo", "new"],
      advanced: { commandTemplate: { expression: ["echo", "${VALUE}"], unresolvedVariables: [] } } };
    installStatefulComposeRepo({ ...initial, id: "svc-api", projectId: "project-1", kind: "compose",
      enabled: true, exposed: false, importedSpec: toComposeSpec(initial), driftSpec: null });
    resolveProjectInfo.mockResolvedValue({ services: [refreshed] });
    getLatestCommit.mockResolvedValue({ sha: "new-sha", message: "release" });
    await requestBuildAccess(ctx, { projectId: "project-1", envVars: { VALUE: "new" },
      services: [manual ? { ...initial, command: "echo literal", commandArgv: ["echo", "literal"] } : initial] as any,
      serviceDeploymentMode: "services" });
    const submitted = repos.service.syncFromCompose.mock.calls.at(-1)?.[1]?.[0];
    expect(submitted.advanced?.commandTemplate).toEqual(manual ? undefined : refreshed.advanced.commandTemplate);
    expect(submitted.commandArgv).toEqual(["echo", manual ? "literal" : "new"]);
  });
  it("preserves file-only command defaults through the trusted upload flow", async () => {
    const initial = {
      ...scannedServices[0], command: "echo file-only", commandArgv: ["echo", "file-only"],
      advanced: { commandTemplate: {
        expression: ["echo", "${FILE_ONLY:?required}"], unresolvedVariables: [],
        sourceValue: "echo file-only", sourceEnvironment: { FILE_ONLY: "file-only" },
      } },
    };
    const uploadSessionId = seedSession({ services: [initial] });
    scanFolderSession.mockResolvedValueOnce({ services: [initial] });
    await requestBuildAccess(ctx, { projectId: "project-1", uploadSessionId, services: [initial] as any });
    const written = repos.service.syncFromCompose.mock.calls.at(-1)?.[1]?.[0];
    expect(written.advanced.commandTemplate.sourceEnvironment).toEqual({ FILE_ONLY: "file-only" });
    expect(written.advanced.commandTemplate.sourceEnvironment).not.toBe(initial.advanced.commandTemplate.sourceEnvironment);
  });

  it("does not rewrite source settings merely because map keys were reordered", async () => {
    const initial = { ...scannedServices[0], buildArgs: { FIRST: "one", SECOND: "two" },
      advanced: { buildArgTemplateKeys: [] } };
    const refreshed = { ...initial, buildArgs: { SECOND: "two", FIRST: "one" } };
    const uploadSessionId = seedSession({ services: [initial] });
    repos.service.listByProject.mockResolvedValue([{ ...initial, id: "svc-api", projectId: "project-1", kind: "compose", enabled: true }]);
    scanFolderSession.mockResolvedValueOnce({ services: [refreshed] });
    await requestBuildAccess(ctx, { projectId: "project-1", uploadSessionId });
    expect(repos.service.syncFromCompose).not.toHaveBeenCalled();
  });

  it.each(["release", null])("refreshes an uploaded Compose target to %s", async (target) => {
    const initial = { ...scannedServices[0], build: ".", advanced: { buildTarget: "dev" } };
    const refreshed = { ...initial, advanced: target ? { buildTarget: target } : {} };
    const uploadSessionId = seedSession({ services: [initial] });
    repos.service.listByProject.mockResolvedValue([{ ...initial, id: "svc-api", projectId: "project-1", kind: "compose", enabled: true }]);
    scanFolderSession.mockResolvedValueOnce({ services: [refreshed] });
    await requestBuildAccess(ctx, { projectId: "project-1", uploadSessionId });
    expect(repos.service.syncFromCompose.mock.calls.at(-1)?.[1]?.[0]?.advanced?.buildTarget).toBe(target);
  });

  it("refreshes command-only changes without a services payload", async () => {
    const initial = { ...scannedServices[0], command: "echo old", commandArgv: ["echo", "old"] };
    const refreshed = { ...initial, command: "echo new", commandArgv: ["echo", "new"] };
    const uploadSessionId = seedSession({ services: [initial] });
    repos.service.listByProject.mockResolvedValue([{ ...initial, id: "svc-api", projectId: "project-1", kind: "compose", enabled: true }]);
    scanFolderSession.mockResolvedValueOnce({ services: [refreshed] });
    await requestBuildAccess(ctx, { projectId: "project-1", uploadSessionId });
    expect(repos.service.syncFromCompose).toHaveBeenCalledWith("project-1",
      [expect.objectContaining({ command: "echo new", commandArgv: ["echo", "new"] })], { removeMissing: false });
  });
  /** The scan's parsed compose, as stored on the session. */
  const scannedServices = [
    {
      name: "api",
      image: "ghcr.io/acme/api:1",
      ports: ["8080:8080"],
      dependsOn: [],
      environment: {},
      volumes: [],
    },
  ];

  /** Seed a self-hosted (relay) upload session that has already been scanned. */
  function seedSession(overrides: Record<string, unknown> = {}): string {
    const id = newFolderSessionId();
    putFolderSession({
      id,
      orgId: "org-1",
      userId: "user-1",
      mode: "api-relay",
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      stagingDir: "/tmp/openship-upload-x",
      uploadTicket: "ticket",
      uploaded: true,
      services: scannedServices as any,
      ...overrides,
    } as any);
    return id;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    repos.deployment.listInFlightByProject.mockResolvedValue([]);

    // An uploaded folder: no git source, framework detected as docker-compose.
    repos.project.findById.mockResolvedValue(
      baseProject({ gitProvider: "upload", localPath: null, runtimeMode: null }),
    );
    repos.project.listEnvVars.mockResolvedValue([]);
    repos.project.bulkSetEnvVars.mockResolvedValue(undefined);
    repos.project.mergeEnvVars.mockResolvedValue(undefined);
    repos.deployment.findById.mockResolvedValue(null);
    repos.deployment.listByProject.mockResolvedValue({ rows: [] });
    repos.deployment.getLatestSuccessfulForBranch.mockResolvedValue(null);
    repos.deployment.create.mockResolvedValue({ id: "dep-1", projectId: "project-1" });
    repos.deployment.createBuildSession.mockResolvedValue(undefined);
    repos.deployment.supersedeReconciling.mockResolvedValue(undefined);
    repos.deployment.supersedePendingDecisions.mockResolvedValue(undefined);
    // No service rows yet — the state right after projects/ensure created it.
    repos.service.listByProject.mockResolvedValue([]);
    repos.service.syncFromCompose.mockResolvedValue([]);
    repos.server.getInOrganization.mockResolvedValue({ purpose: "deployment", id: "srv_remote" });

    assertGitHubRepoAccess.mockResolvedValue(undefined);
    getForwardGitToServer.mockResolvedValue(false);
    const emptyRouteState = {
      primaryCustomDomain: undefined,
      primaryDomainType: undefined,
      primarySlug: undefined,
      publicEndpoints: [],
    };
    resolveProjectRouteState.mockResolvedValue(emptyRouteState);
    // Only reached on the non-services paths (which default a project domain).
    syncProjectRouteState.mockResolvedValue(emptyRouteState);
    resolveServicePipelineMode.mockResolvedValue({
      useServicePipeline: true,
      servicePreflightServices: scannedServices,
      useSingleAppPipeline: false,
    });
    resolveStrategy.mockResolvedValue("server");
    runPreflightChecks.mockResolvedValue({ ok: true, checks: [] });
    kickoffBuild.mockResolvedValue("session-1");
    scanFolderSession.mockImplementation(async (session) => ({ services: session.services }));
    resolveFolderSessionSourceEnv.mockResolvedValue(undefined);
    resolveProjectSourceEnv.mockResolvedValue(undefined);
  });

  it("rejects a foreign folder target before service or deployment writes", async () => {
    const uploadSessionId = seedSession();
    repos.server.getInOrganization.mockResolvedValue(null);

    await expect(
      requestBuildAccess(ctx, {
        projectId: "project-1",
        uploadSessionId,
        deployTarget: "server",
        serverId: "srv_foreign",
      }),
    ).rejects.toMatchObject({ statusCode: 404, code: "SERVER_TARGET_UNAVAILABLE" });

    expect(repos.service.reconcileFromCompose).not.toHaveBeenCalled();
    expect(repos.service.syncFromCompose).not.toHaveBeenCalled();
    expect(repos.deployment.create).not.toHaveBeenCalled();
  });

  it("rejects removing another service's redirect target before deployment writes", async () => {
    const uploadSessionId = seedSession();
    repos.service.listByProject.mockResolvedValue([
      {
        ...scannedServices[0],
        id: "svc-api",
        exposed: true,
        customDomain: "old.example.com",
        domainType: "custom",
      },
    ]);
    repos.domain.listByProject.mockResolvedValueOnce([
      { hostname: "old.example.com", serviceId: "svc-api", redirectTo: null },
      { hostname: "www.old.example.com", serviceId: "svc-alias", redirectTo: "old.example.com" },
    ]);

    await expect(
      requestBuildAccess(ctx, {
        projectId: "project-1",
        uploadSessionId,
        services: [
          {
            ...scannedServices[0],
            exposed: true,
            publicEndpoints: [
              { port: "8080", domainType: "custom", customDomain: "new.example.com" },
            ],
          },
        ],
      }),
    ).rejects.toThrow("can only redirect to another domain");
    expect(repos.service.syncFromCompose).not.toHaveBeenCalled();
    expect(repos.deployment.create).not.toHaveBeenCalled();
  });

  it("adopts the session's scanned services when the caller sent none", async () => {
    const uploadSessionId = seedSession();

    const result = await requestBuildAccess(ctx, { projectId: "project-1", uploadSessionId });

    expect(result.deployment_id).toBe("dep-1");
    // Persisted as real service rows...
    expect(repos.service.syncFromCompose).toHaveBeenCalledWith("project-1", scannedServices, {
      removeMissing: false,
    });
    // ...and carried in the snapshot, in services mode.
    expect(resolveServicePipelineMode).toHaveBeenCalledWith(
      expect.objectContaining({ id: "project-1" }),
      expect.objectContaining({
        serviceDeploymentMode: "services",
        composeServices: scannedServices,
      }),
    );
  });

  it("re-scans uploaded Compose build inputs with the submitted project env", async () => {
    const initial = {
      ...scannedServices[0],
      image: "ghcr.io/acme/api:base-",
      buildArgs: { RELEASE_CHANNEL: "old" },
      advanced: {
        buildArgTemplateKeys: [],
        imageTemplate: {
          expression: "ghcr.io/acme/api:${BASE}-${MY_VERSION}",
          unresolvedVariables: ["MY_VERSION"],
        },
      },
    };
    const refreshed = {
      ...initial,
      image: "ghcr.io/acme/api:base-1.2.3",
      buildArgs: { RELEASE_CHANNEL: "stable", API_ORIGIN: "${API_ORIGIN}" },
      advanced: {
        buildArgTemplateKeys: ["API_ORIGIN"],
        imageTemplate: {
          expression: "ghcr.io/acme/api:${BASE}-${MY_VERSION}",
          unresolvedVariables: [],
        },
      },
    };
    const uploadSessionId = seedSession({ services: [initial] });
    scanFolderSession.mockResolvedValueOnce({ services: [refreshed] });

    await requestBuildAccess(ctx, {
      projectId: "project-1",
      uploadSessionId,
      envVars: { MY_VERSION: "1.2.3" },
      services: [initial] as any,
    });

    expect(scanFolderSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: uploadSessionId }),
      {
        env: { MY_VERSION: "1.2.3" },
        composePath: undefined,
        rememberServices: false,
      },
    );
    expect(repos.service.syncFromCompose).toHaveBeenCalledWith(
      "project-1",
      [
        expect.objectContaining({
          image: "ghcr.io/acme/api:base-1.2.3",
          buildArgs: refreshed.buildArgs,
          advanced: expect.objectContaining({
            buildArgTemplateKeys: ["API_ORIGIN"],
            imageTemplate: expect.objectContaining({ unresolvedVariables: [] }),
          }),
        }),
      ],
      { removeMissing: false },
    );
    expect(repos.deployment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        meta: expect.objectContaining({
          composeServices: [
            expect.objectContaining({
              image: "ghcr.io/acme/api:base-1.2.3",
              buildArgs: refreshed.buildArgs,
              advanced: expect.objectContaining({ buildArgTemplateKeys: ["API_ORIGIN"] }),
            }),
          ],
        }),
      }),
    );
  });

  it("#795 carries openship.json env through the deployment snapshot for Docker builds", async () => {
    const sourceServices = [
      {
        ...scannedServices[0],
        image: undefined,
        build: ".",
        dockerfile: "Dockerfile",
        buildArgs: {
          DATABASE_URI: null,
          PAYLOAD_SECRET: null,
          SERVER_URL: null,
        },
      },
    ];
    const uploadSessionId = seedSession({
      services: sourceServices,
      rootEnv: {
        DATABASE_URI: "postgres://db/app",
        PAYLOAD_SECRET: "payload-secret",
        SERVER_URL: "https://admin.example.com",
      },
      openshipEnv: {
        DATABASE_URI: { value: "postgres://db/app", secret: true },
        PAYLOAD_SECRET: { value: "payload-secret", secret: true },
        SERVER_URL: "https://admin.example.com",
      },
    });
    scanFolderSession.mockResolvedValueOnce({
      services: sourceServices,
      rootEnv: {
        DATABASE_URI: "postgres://db/app",
        PAYLOAD_SECRET: "payload-secret",
        SERVER_URL: "https://admin.example.com",
      },
      openshipEnv: {
        DATABASE_URI: { value: "postgres://db/app", secret: true },
        PAYLOAD_SECRET: { value: "payload-secret", secret: true },
        SERVER_URL: "https://admin.example.com",
      },
    });

    await requestBuildAccess(ctx, { projectId: "project-1", uploadSessionId });

    const captured = repos.deployment.create.mock.calls.at(-1)?.[0]?.envVars;
    expect(decrypt(captured.DATABASE_URI)).toBe("postgres://db/app");
    expect(decrypt(captured.PAYLOAD_SECRET)).toBe("payload-secret");
    expect(decrypt(captured.SERVER_URL)).toBe("https://admin.example.com");
    expect(repos.project.fillMissingEnvVars).toHaveBeenCalledWith(
      "project-1",
      "production",
      expect.arrayContaining([
        expect.objectContaining({ key: "DATABASE_URI", isSecret: true }),
        expect.objectContaining({ key: "PAYLOAD_SECRET", isSecret: true }),
        expect.objectContaining({ key: "SERVER_URL", isSecret: false }),
      ]),
    );
    expect(repos.service.syncFromCompose).toHaveBeenCalledWith(
      "project-1",
      [expect.objectContaining({ buildArgs: sourceServices[0]!.buildArgs })],
      { removeMissing: false },
    );
  });

  it("keeps a linked runtime key out of source defaults and the build snapshot", async () => {
    const uploadSessionId = seedSession({ openshipEnv: { DATABASE_URL: "source-default" } });
    repos.project.listEnvVars.mockResolvedValue([{
      key: "DATABASE_URL", isSecret: true, value: encrypt(""), serviceId: null,
      externalSecret: { connectionId: "connection", path: "database", field: "url" },
    }]);
    scanFolderSession.mockResolvedValueOnce({ services: scannedServices, openshipEnv: { DATABASE_URL: "source-default" } });
    await requestBuildAccess(ctx, { projectId: "project-1", uploadSessionId, envVars: { DATABASE_URL: ENV_MASK } });
    expect(repos.deployment.create.mock.calls.at(-1)?.[0]?.envVars ?? {}).not.toHaveProperty("DATABASE_URL");
    expect(repos.project.fillMissingEnvVars).not.toHaveBeenCalled();
    expect(repos.project.mergeEnvVars.mock.calls.flatMap(call => call[2])).toEqual([]);
  });

  it("keeps an operator project-env override above openship.json defaults", async () => {
    const uploadSessionId = seedSession({
      openshipEnv: { SERVER_URL: "https://source.example.com" },
      rootEnv: { SERVER_URL: "https://source.example.com" },
    });
    scanFolderSession.mockResolvedValueOnce({
      services: scannedServices,
      openshipEnv: { SERVER_URL: "https://source.example.com" },
      rootEnv: { SERVER_URL: "https://source.example.com" },
    });

    await requestBuildAccess(ctx, {
      projectId: "project-1",
      uploadSessionId,
      envVars: { SERVER_URL: "https://override.example.com" },
    });

    const captured = repos.deployment.create.mock.calls.at(-1)?.[0]?.envVars;
    expect(decrypt(captured.SERVER_URL)).toBe("https://override.example.com");
    expect(repos.project.mergeEnvVars).toHaveBeenCalledExactlyOnceWith(
      "project-1",
      "production",
      [expect.objectContaining({ key: "SERVER_URL" })],
      [],
      null,
      {},
    );
    expect(decrypt(repos.project.mergeEnvVars.mock.calls[0][2][0].value)).toBe(
      "https://override.example.com",
    );
  });

  it("recovers only explicitly imported root .env keys from the trusted source scan", async () => {
    const uploadSessionId = seedSession({
      rootEnv: { IMPORTED: "from-dotenv", NOT_IMPORTED: "leave-out" },
    });
    scanFolderSession.mockResolvedValueOnce({
      services: scannedServices,
      rootEnv: { IMPORTED: "from-dotenv", NOT_IMPORTED: "leave-out" },
    });

    await requestBuildAccess(ctx, {
      projectId: "project-1",
      uploadSessionId,
      envVars: { IMPORTED: ENV_MASK },
    });

    const captured = repos.deployment.create.mock.calls.at(-1)?.[0]?.envVars;
    expect(decrypt(captured.IMPORTED)).toBe("from-dotenv");
    expect(captured.NOT_IMPORTED).toBeUndefined();
  });

  it("imports selected root .env keys without replacing an existing project env", async () => {
    const storedSecret = encrypt("keep-me");
    const uploadSessionId = seedSession({
      rootEnv: { IMPORTED: "from-dotenv", NOT_IMPORTED: "leave-out" },
    });
    scanFolderSession.mockResolvedValueOnce({
      services: scannedServices,
      rootEnv: { IMPORTED: "from-dotenv", NOT_IMPORTED: "leave-out" },
    });
    repos.project.listEnvVars.mockResolvedValue([{ key: "AUTH_SECRET", value: storedSecret }]);

    await requestBuildAccess(ctx, {
      projectId: "project-1",
      uploadSessionId,
      sourceEnvKeys: ["IMPORTED"],
    });

    const captured = repos.deployment.create.mock.calls.at(-1)?.[0]?.envVars;
    expect(captured.AUTH_SECRET).toBe(storedSecret);
    expect(decrypt(captured.IMPORTED)).toBe("from-dotenv");
    expect(captured.NOT_IMPORTED).toBeUndefined();
    expect(repos.project.bulkSetEnvVars).not.toHaveBeenCalled();
    expect(repos.project.fillMissingEnvVars).toHaveBeenCalledWith(
      "project-1",
      "production",
      [expect.objectContaining({ key: "IMPORTED" })],
    );
  });

  it("keeps a literal image override made after folder scan", async () => {
    const initial = {
      ...scannedServices[0],
      image: "ghcr.io/acme/api:1",
      advanced: {
        imageTemplate: {
          expression: "ghcr.io/acme/api:${MY_VERSION}",
          unresolvedVariables: ["MY_VERSION"],
        },
      },
    };
    const refreshed = {
      ...initial,
      image: "ghcr.io/acme/api:2",
      advanced: {
        imageTemplate: {
          expression: "ghcr.io/acme/api:${MY_VERSION}",
          unresolvedVariables: [],
        },
      },
    };
    const uploadSessionId = seedSession({ services: [initial] });
    scanFolderSession.mockResolvedValueOnce({ services: [refreshed] });

    await requestBuildAccess(ctx, {
      projectId: "project-1",
      uploadSessionId,
      envVars: { MY_VERSION: "2" },
      services: [{ ...initial, image: "registry.example.com/acme/api:manual" }] as any,
    });

    const persisted = repos.service.syncFromCompose.mock.calls.at(-1)?.[1]?.[0];
    expect(persisted.image).toBe("registry.example.com/acme/api:manual");
    expect(persisted.advanced?.imageTemplate).toBeUndefined();
  });

  it("does not let a stale first-deploy payload overwrite reconciled build inputs", async () => {
    repos.project.findById.mockResolvedValue(
      baseProject({
        composePath: "compose.yml",
        gitProvider: "github",
        gitUrl: "https://github.com/acme/app.git",
        gitOwner: "acme",
        gitRepo: "app",
        localPath: null,
      }),
    );
    const initial = {
      name: "api",
      image: "ghcr.io/acme/api:",
      ports: [],
      dependsOn: [],
      environment: {},
      volumes: [],
      buildArgs: { RELEASE_CHANNEL: "old" },
      advanced: {
        buildArgTemplateKeys: [],
        imageTemplate: {
          expression: "ghcr.io/acme/api:${MY_VERSION}",
          unresolvedVariables: ["MY_VERSION"],
        },
      },
    };
    const refreshed = {
      ...initial,
      image: "ghcr.io/acme/api:1.2.3",
      buildArgs: { RELEASE_CHANNEL: "stable", API_ORIGIN: "${API_ORIGIN}" },
      advanced: {
        buildArgTemplateKeys: ["API_ORIGIN"],
        imageTemplate: {
          expression: "ghcr.io/acme/api:${MY_VERSION}",
          unresolvedVariables: [],
        },
      },
    };
    const state = installStatefulComposeRepo({
      id: "svc-api",
      projectId: "project-1",
      kind: "compose",
      enabled: true,
      exposed: false,
      exposedPort: null,
      domain: null,
      customDomain: null,
      domainType: "free",
      publicEndpoints: [],
      driftSpec: null,
      ...initial,
      importedSpec: toComposeSpec(initial),
    });
    resolveProjectInfo.mockResolvedValue({ services: [refreshed] });
    getLatestCommit.mockResolvedValue({ sha: "new-sha", message: "release 1.2.3" });

    await requestBuildAccess(ctx, {
      projectId: "project-1",
      composeRevision: composeSourceRevision("project-1", [refreshed]),
      envVars: { MY_VERSION: "1.2.3" },
      services: [initial] as any,
      serviceDeploymentMode: "services",
    });

    expect(state.stored().image).toBe("ghcr.io/acme/api:1.2.3");
    expect(repos.service.syncFromCompose).toHaveBeenCalledWith(
      "project-1",
      [
        expect.objectContaining({
          image: "ghcr.io/acme/api:1.2.3",
          buildArgs: refreshed.buildArgs,
          advanced: expect.objectContaining({ buildArgTemplateKeys: ["API_ORIGIN"] }),
        }),
      ],
      { removeMissing: false },
    );
    expect(repos.deployment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        meta: expect.objectContaining({
          composeServices: [
            expect.objectContaining({
              image: "ghcr.io/acme/api:1.2.3",
              buildArgs: refreshed.buildArgs,
              advanced: expect.objectContaining({ buildArgTemplateKeys: ["API_ORIGIN"] }),
            }),
          ],
        }),
      }),
    );
  });

  it.each([{}, { DATABASE_URL: "stale-value" }])("refreshes connection-owned values in a submitted environment %j", async submitted => {
    const uploadSessionId = seedSession();
    const value = "postgresql://user:current@shared-db:5432/app";
    const refresh = vi.spyOn(projectConnections, "refreshConnectionEnv").mockResolvedValueOnce({ DATABASE_URL: value });
    repos.project.listEnvVars.mockResolvedValue([{ key: "DATABASE_URL", value: encrypt(value), isSecret: true, environment: "production", serviceId: null }]);
    try {
      await requestBuildAccess(ctx, {
        projectId: "project-1", uploadSessionId, environment: "production",
        envVars: { PUBLIC_SETTING: "keep", ...submitted },
      });
      const captured = repos.deployment.create.mock.calls.at(-1)?.[0]?.envVars;
      expect(decrypt(captured.DATABASE_URL)).toBe(value);
      expect(decrypt(captured.PUBLIC_SETTING)).toBe("keep");
    } finally { refresh.mockRestore(); }
  });

  it("#801: preserves a stored secret submitted as the mask sentinel", async () => {
    const uploadSessionId = seedSession();
    const storedSecret = encrypt("runtime-secret");
    repos.project.listEnvVars.mockResolvedValue([
      {
        key: "AUTH_SECRET",
        value: storedSecret,
        isSecret: true,
        environment: "production",
        serviceId: null,
      },
      {
        key: "PUBLIC_SETTING",
        value: encrypt("old-value"),
        isSecret: false,
        environment: "production",
        serviceId: null,
      },
    ]);

    await requestBuildAccess(ctx, {
      projectId: "project-1",
      uploadSessionId,
      environment: "production",
      envVars: { AUTH_SECRET: ENV_MASK, PUBLIC_SETTING: "new-value" },
    });

    const captured = repos.deployment.create.mock.calls.at(-1)?.[0]?.envVars;
    expect(decrypt(captured.AUTH_SECRET)).toBe("runtime-secret");
    expect(decrypt(captured.PUBLIC_SETTING)).toBe("new-value");
    expect(repos.project.mergeEnvVars).toHaveBeenCalledWith(
      "project-1",
      "production",
      expect.arrayContaining([
        expect.objectContaining({ key: "AUTH_SECRET", value: storedSecret, isSecret: true }),
      ]),
      [],
      null,
      {},
    );
  });

  it("keeps saved project values in the deployment and storage when the caller submits only one changed key", async () => {
    const uploadSessionId = seedSession();
    const saved = encrypt("saved-credential");
    repos.project.listEnvVars.mockResolvedValue([
      {
        key: "DATABASE_CREDENTIAL",
        value: saved,
        isSecret: true,
        environment: "production",
        serviceId: null,
      },
      {
        key: "LOG_LEVEL",
        value: encrypt("info"),
        isSecret: false,
        environment: "production",
        serviceId: null,
      },
    ]);
    await requestBuildAccess(ctx, {
      projectId: "project-1",
      uploadSessionId,
      environment: "production",
      envVars: { LOG_LEVEL: "debug" },
    });
    const captured = repos.deployment.create.mock.calls.at(-1)?.[0]?.envVars;
    expect(decrypt(captured.DATABASE_CREDENTIAL)).toBe("saved-credential");
    expect(decrypt(captured.LOG_LEVEL)).toBe("debug");
    expect(repos.project.bulkSetEnvVars).not.toHaveBeenCalled();
    expect(repos.project.mergeEnvVars).toHaveBeenCalledWith(
      "project-1",
      "production",
      [expect.objectContaining({ key: "LOG_LEVEL" })],
      [],
      null,
      {},
    );
  });

  it("keeps an explicitly submitted empty secret distinct from the mask sentinel", async () => {
    const uploadSessionId = seedSession();
    repos.project.listEnvVars.mockResolvedValue([
      {
        key: "AUTH_SECRET",
        value: encrypt("old-secret"),
        isSecret: true,
        environment: "production",
        serviceId: null,
      },
    ]);

    await requestBuildAccess(ctx, {
      projectId: "project-1",
      uploadSessionId,
      envVars: { AUTH_SECRET: "" },
    });

    const captured = repos.deployment.create.mock.calls.at(-1)?.[0]?.envVars;
    expect(decrypt(captured.AUTH_SECRET)).toBe("");
  });

  it("prefers the caller's services over the session's", async () => {
    const uploadSessionId = seedSession();
    const requested = [
      { name: "web", image: "nginx", ports: [], dependsOn: [], environment: {}, volumes: [] },
    ];

    await requestBuildAccess(ctx, {
      projectId: "project-1",
      uploadSessionId,
      services: requested as any,
    });

    expect(repos.service.syncFromCompose).toHaveBeenCalledWith("project-1", requested, {
      removeMissing: false,
    });
  });

  it("accepts migration handover pins only through the internal options", async () => {
    const uploadSessionId = seedSession();

    await requestBuildAccess(
      ctx,
      { projectId: "project-1", uploadSessionId },
      {
        handoverImages: { api: "ghcr.io/acme/api:migrated" },
        handoverAppImage: "ghcr.io/acme/api:migrated",
      },
    );

    expect(repos.deployment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        meta: expect.objectContaining({
          handoverImages: { api: "ghcr.io/acme/api:migrated" },
          handoverAppImage: "ghcr.io/acme/api:migrated",
        }),
      }),
    );
  });

  it("ignores handover pins injected into the public request body", async () => {
    const uploadSessionId = seedSession();

    await requestBuildAccess(ctx, {
      projectId: "project-1",
      uploadSessionId,
      handoverImages: { api: "attacker/image:latest" },
      handoverAppImage: "attacker/app:latest",
    } as never);

    const meta = repos.deployment.create.mock.calls.at(-1)?.[0]?.meta;
    expect(meta.handoverImages).toBeUndefined();
    expect(meta.handoverAppImage).toBeUndefined();
  });

  it.each([
    { missing: "ghcr.io/acme/api:migrated" },
    { api: "" },
    { api: "/opt/openship/static/releases/forged" },
  ])("rejects invalid internal migration handover %o", async (handoverImages) => {
    const uploadSessionId = seedSession();

    await expect(
      requestBuildAccess(ctx, { projectId: "project-1", uploadSessionId }, { handoverImages }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(repos.deployment.create).not.toHaveBeenCalled();
  });

  it("preserves saved service variables omitted by a partial deployment form", async () => {
    const uploadSessionId = seedSession();
    repos.service.listByProject.mockResolvedValue([
      {
        ...scannedServices[0],
        id: "svc-api",
        projectId: "project-1",
        kind: "compose",
        enabled: true,
        environment: {
          TOKEN: "saved-service-secret",
          NODE_ENV: "production",
          URL: "${ORIGIN}/api",
        },
        advanced: { environmentTemplateKeys: ["URL"], environmentOverrideKeys: ["TOKEN"] },
      },
    ]);
    await requestBuildAccess(ctx, {
      projectId: "project-1",
      uploadSessionId,
      services: [{ ...scannedServices[0], environment: { NODE_ENV: "staging" } }] as any,
    });
    const persisted = repos.service.syncFromCompose.mock.calls.at(-1)?.[1]?.[0];
    expect(persisted.environment).toEqual({
      TOKEN: "saved-service-secret",
      NODE_ENV: "staging",
      URL: "${ORIGIN}/api",
    });
    expect(persisted.advanced).toMatchObject({
      environmentTemplateKeys: ["URL"],
      environmentOverrideKeys: ["TOKEN"],
    });
    expect(
      repos.deployment.create.mock.calls.at(-1)?.[0]?.meta.composeServices[0].environment,
    ).toEqual(persisted.environment);
  });

  // #336: the wizard sees env masked, so a deploy request can echo "••••••••".
  // The real value must be recovered (from the pre-mask session scan / stored
  // rows) before persistence — else the container launches with KEY=••••••••.
  it("#336: recovers the real env when the caller echoes the mask sentinel", async () => {
    const uploadSessionId = seedSession({
      services: [
        {
          name: "api",
          image: "ghcr.io/acme/api:1",
          ports: [],
          dependsOn: [],
          environment: { API_TOKEN: "real-token" },
          volumes: [],
        },
      ],
    });
    const requested = [
      {
        name: "api",
        image: "ghcr.io/acme/api:1",
        ports: [],
        dependsOn: [],
        environment: { API_TOKEN: "••••••••" },
        volumes: [],
      },
    ];

    await requestBuildAccess(ctx, {
      projectId: "project-1",
      uploadSessionId,
      services: requested as any,
    });

    expect(repos.service.syncFromCompose).toHaveBeenCalledWith(
      "project-1",
      [expect.objectContaining({ name: "api", environment: { API_TOKEN: "real-token" } })],
      { removeMissing: false },
    );
  });

  it("#336: drops a masked value with no recovery source (never persists the sentinel)", async () => {
    const uploadSessionId = seedSession({ services: [] });
    repos.service.listByProject.mockResolvedValue([]);
    const requested = [
      {
        name: "api",
        image: "x",
        ports: [],
        dependsOn: [],
        environment: { GHOST: "••••••••", REAL: "keep" },
        volumes: [],
      },
    ];

    await requestBuildAccess(ctx, {
      projectId: "project-1",
      uploadSessionId,
      services: requested as any,
    });

    expect(repos.service.syncFromCompose).toHaveBeenCalledWith(
      "project-1",
      [expect.objectContaining({ name: "api", environment: { REAL: "keep" } })],
      { removeMissing: false },
    );
  });

  it.each(["upload", "stored"])(
    "#854: restores build-arg-only masks from the %s before saving the deploy snapshot",
    async (source) => {
      const service = {
        name: "api",
        image: "ghcr.io/acme/api:1",
        build: ".",
        ports: [],
        dependsOn: [],
        environment: {},
        volumes: [],
        buildArgs: { TOKEN: "original-token", INHERITED: null },
      };
      const uploadSessionId = seedSession({ services: source === "upload" ? [service] : [] });
      if (source === "stored") {
        repos.service.listByProject.mockResolvedValue([
          { ...service, id: "svc-1", kind: "compose", enabled: true },
        ]);
      }
      await requestBuildAccess(ctx, {
        projectId: "project-1",
        uploadSessionId,
        services: [
          { ...service, buildArgs: { TOKEN: ENV_MASK, INHERITED: null, GHOST: ENV_MASK } },
        ],
      } as any);
      const meta = repos.deployment.create.mock.calls.at(-1)?.[0].meta as any;
      expect(meta.composeServices[0].buildArgs).toEqual({
        TOKEN: "original-token",
        INHERITED: null,
      });
      expect(JSON.stringify(meta)).not.toContain(ENV_MASK);
    },
  );

  it("leaves an existing services project's own rows alone", async () => {
    const uploadSessionId = seedSession();
    repos.service.listByProject.mockResolvedValue([
      { id: "svc-1", name: "api", kind: "compose", enabled: true },
    ]);

    await requestBuildAccess(ctx, { projectId: "project-1", uploadSessionId });

    expect(repos.service.syncFromCompose).not.toHaveBeenCalled();
    // …and a redeploy of a service-first project must NOT default a
    // project-level free domain (services expose per service).
    expect(syncProjectRouteState).not.toHaveBeenCalled();
  });

  it("still defaults a project domain for a single-app upload", async () => {
    const uploadSessionId = seedSession({ services: undefined });
    repos.project.findById.mockResolvedValue(
      baseProject({ gitProvider: "upload", localPath: null, framework: "nextjs" }),
    );

    await requestBuildAccess(ctx, { projectId: "project-1", uploadSessionId });

    expect(repos.service.syncFromCompose).not.toHaveBeenCalled();
    expect(syncProjectRouteState).toHaveBeenCalledWith(
      expect.objectContaining({ id: "project-1" }),
      expect.objectContaining({
        nextPublicEndpoints: [expect.objectContaining({ domain: "my-stack", domainType: "free" })],
      }),
    );
  });

  it("respects an explicit single-app deploy", async () => {
    const uploadSessionId = seedSession();

    await requestBuildAccess(ctx, {
      projectId: "project-1",
      uploadSessionId,
      serviceDeploymentMode: "single",
    });

    expect(repos.service.syncFromCompose).not.toHaveBeenCalled();
    expect(resolveServicePipelineMode).toHaveBeenCalledWith(
      expect.objectContaining({ id: "project-1" }),
      expect.objectContaining({ serviceDeploymentMode: "single" }),
    );
  });

  it("applies openship.json env for an unscanned single-app upload", async () => {
    const uploadSessionId = seedSession({ services: undefined });
    repos.project.findById.mockResolvedValue(
      baseProject({ gitProvider: "upload", localPath: null, framework: "nextjs" }),
    );
    resolveFolderSessionSourceEnv.mockResolvedValueOnce({
      openshipEnv: {
        NEXT_PUBLIC_API_URL: "https://api.example.com",
        AUTH_SECRET: { value: "source-secret", secret: true },
      },
    });
    resolveServicePipelineMode.mockResolvedValueOnce({
      useServicePipeline: false,
      servicePreflightServices: [],
      useSingleAppPipeline: true,
    });

    await requestBuildAccess(ctx, {
      projectId: "project-1",
      uploadSessionId,
      serviceDeploymentMode: "single",
    });

    expect(scanFolderSession).not.toHaveBeenCalled();
    expect(resolveFolderSessionSourceEnv).toHaveBeenCalledWith(
      expect.objectContaining({ id: uploadSessionId }),
      "",
    );
    const captured = repos.deployment.create.mock.calls.at(-1)?.[0]?.envVars;
    expect(decrypt(captured.NEXT_PUBLIC_API_URL)).toBe("https://api.example.com");
    expect(decrypt(captured.AUTH_SECRET)).toBe("source-secret");
  });

  it("does not parse or materialize compose for an explicit single-app deploy (#689)", async () => {
    const actualPipeline = await vi.importActual<
      typeof import("@repo/platform/engine/modules/deployments/build-pipeline")
    >("@repo/platform/engine/modules/deployments/build-pipeline");
    resolveServicePipelineMode.mockImplementationOnce(actualPipeline.resolveServicePipelineMode);
    repos.project.findById.mockResolvedValue(
      baseProject({
        framework: "docker",
        composePath: "deploy/stack.yml",
        gitProvider: "github",
        gitUrl: "https://github.com/acme/app.git",
        gitOwner: "acme",
        gitRepo: "app",
        localPath: null,
      }),
    );

    await requestBuildAccess(ctx, {
      projectId: "project-1",
      serviceDeploymentMode: "single",
    });

    expect(resolveProjectInfo).not.toHaveBeenCalled();
    expect(resolveProjectSourceEnv).toHaveBeenCalledOnce();
    expect(repos.service.reconcileFromCompose).not.toHaveBeenCalled();
    expect(repos.service.syncFromCompose).not.toHaveBeenCalled();
    expect(runPreflightChecks).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ multiService: false, composeServices: [] }),
    );
    const meta = repos.deployment.create.mock.calls.at(-1)?.[0]?.meta;
    expect(meta.serviceDeploymentMode).toBe("single");
    expect(meta.composeServices).toBeUndefined();
    expect(syncProjectRouteState).toHaveBeenCalled();
    expect(kickoffBuild).toHaveBeenCalledWith(
      expect.objectContaining({ id: "project-1" }),
      expect.objectContaining({ id: "dep-1" }),
    );
  });

  it("rejects an unknown or expired upload session", async () => {
    await expect(
      requestBuildAccess(ctx, { projectId: "project-1", uploadSessionId: "nope" }),
    ).rejects.toThrow(/Upload session not found/);
  });

  it("opts in to local Git only for the project's authorized checkout", () => {
    const build = (snapshot: DeploymentConfigSnapshot) => createBuildConfig({
      project: baseProject() as Project, dep: { branch: "main" } as Deployment, sessionId: "build-1",
      snapshot, envVars: {}, resources: { cpuCores: 1, memoryMb: 512, diskMb: 1024 },
    });
    const source = baseSnapshot();
    expect(build(source).trustedGitRoot).toBe(source.localPath);
    expect(build({ ...source, uploadSessionId: "session" }).trustedGitRoot).toBeUndefined();
    expect(build({ ...source, releaseVersion: "1.0.0" }).trustedGitRoot).toBeUndefined();
    expect(build({ ...source, localPath: "/staging" }).trustedGitRoot).toBeUndefined();
  });

  describe("Cloud upload destinations", () => {
    beforeEach(async () => {
      const { env } = await import("@repo/platform/engine/config/env");
      const original = env.CLOUD_MODE;
      env.CLOUD_MODE = true;
      return () => { env.CLOUD_MODE = original; };
    });

    it.each([null, "workspace-1"])("transfers only the selected server's source (workspace %s)", async (workspaceId) => {
      const project = baseProject({ serverId: "selected", workspaceId, localPath: null }) as Project;
      const localPath = "/tmp/openship-upload-x";
      const uploadSessionId = seedSession({
        projectId: project.id, serverId: project.serverId, managedWorkspaceId: workspaceId, stagingDir: localPath,
      });
      const build = (serverId: string) => createBuildConfig({
        project, dep: { branch: "main" } as Deployment, sessionId: "build-1",
        snapshot: { ...baseSnapshot(), uploadSessionId, localPath, serverId },
        envVars: {}, resources: { cpuCores: 1, memoryMb: 512, diskMb: 1024 },
      });
      const transferIn = vi.fn();
      const executor = { transferIn } as unknown as CommandExecutor;
      const log = vi.fn();
      await expect(build("other").sourceTransfer!(executor, "/work", log))
        .rejects.toMatchObject({ code: "SOURCE_UPLOAD_UNAVAILABLE" });
      expect(transferIn).not.toHaveBeenCalled();

      const selected = build("selected");
      expect(selected.localPath).toBeUndefined();
      expect(selected.trustedGitRoot).toBeUndefined();
      await selected.sourceTransfer!(executor, "/work", log);
      expect(transferIn).toHaveBeenCalledExactlyOnceWith(localPath, "/work", log);
    });

    it("refuses a Cloud destination override before scanning or queueing a connected server upload", async () => {
      repos.project.findById.mockResolvedValue(baseProject({
        gitProvider: "upload", localPath: null, serverId: "selected", workspaceId: null,
      }));
      const uploadSessionId = seedSession({ serverId: "selected", managedWorkspaceId: null });
      await expect(requestBuildAccess(ctx, {
        projectId: "project-1", uploadSessionId, deployTarget: "server", serverId: "srv_remote",
      })).rejects.toMatchObject({ code: "CLOUD_WORKSPACE_TARGET_CONFLICT" });
      expect(scanFolderSession).not.toHaveBeenCalled();
      expect(repos.deployment.create).not.toHaveBeenCalled();
    });
  });

  it.each([{ orgId: "org-other" }, { userId: "another-member" }, { projectId: "other-project" }])(
    "rejects an upload session belonging to another scope: %j", async (scope) => {
      const uploadSessionId = seedSession(scope);
      await expect(
        requestBuildAccess(ctx, { projectId: "project-1", uploadSessionId }),
      ).rejects.toThrow(/Upload session not found/);
    },
  );
});
