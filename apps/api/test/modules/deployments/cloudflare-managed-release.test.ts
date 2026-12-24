import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { db, eq, repos, schema } from "@repo/db";
import { seedOrg } from "../../helpers/seed";
import { buildBackgroundContext } from "@repo/platform/engine/lib/background-context";
import * as prepare from "@repo/platform/engine/modules/deployments/prepare.service";
import { getBuildSessionStatus } from "@repo/platform/engine/modules/deployments/build-status.service";
import {
  buildConfigSnapshot,
  cancelBuildSession,
  requestBuildAccess,
  redeployBuildSession,
} from "@repo/platform/engine/modules/deployments/build.service";
import { recoverDeploymentsAfterRestart } from "@repo/platform/engine/modules/deployments/deployment-recovery";
import { drainBackgroundWork } from "@repo/platform/engine/lib/background-work";
import { getSession, removeSession } from "@repo/platform/engine/modules/deployments/session-manager";
import { tryWithDeploymentExecutionOwnership } from "@repo/platform/engine/lib/deployment-execution-ownership";
import { githubProvider } from "@repo/platform/engine/modules/git/providers/github";
import {
  ensureProject,
  getProject,
  updateOptions,
  updateProject,
} from "@repo/platform/engine/modules/projects/project-crud.service";
import {
  disableProject,
  enableProject,
} from "@repo/platform/engine/modules/projects/project-runtime.service";
import { teardownProject } from "@repo/platform/engine/modules/projects/project-teardown";
import { hostingDomainOperations } from "@repo/platform/engine/modules/projects/hosting-domains.operations";
import { providerDependencies } from "@repo/platform/engine/modules/compute/provider.operations";
import { writeCredentialSecrets } from "@repo/platform/engine/modules/credentials/credential.service";
import { getAnalyticsOverview } from "@repo/platform/engine/modules/analytics/analytics.service";
import { getProjectGeo } from "@repo/platform/engine/modules/analytics/geo.service";

// Exercise the real project, account resolver, checkout grant, queue, publisher
// fence and database. Only the container and remote provider calls are simulated.
const remote = vi.hoisted(() => ({
  review: vi.fn(),
  build: vi.fn(),
  cancel: vi.fn(),
  publish: vi.fn(),
  recover: vi.fn(),
  domains: vi.fn(),
  detach: vi.fn(),
  checkRemoval: vi.fn(),
  remove: vi.fn(),
  traffic: vi.fn(),
  delivery: { setEnabled: vi.fn() },
}));
vi.mock("@repo/adapters/compute", async (original) => ({
  ...(await original<object>()),
  readExistingWorker: remote.review,
  buildCloudflare: remote.build,
  cancelCloudflareBuild: remote.cancel,
  cloudflareWorkers: (account: string) => ({ account, kind: "worker", managed: remote }),
}));
vi.mock("@repo/platform/engine/modules/git/provider", async (original) => ({
  ...(await original<object>()),
  projectRepository: () => ({
    latestCommit: async () => ({ sha: "a".repeat(40), message: "fixture" }),
  }),
}));

const hostname = "site.example.org";
const domain = "site.team.workers.dev";
const url = "https://" + domain;
const primary = "https://" + hostname;
const receipt = { url, resource: "site", revision: "revision-1" };
const zoneId = "b".repeat(32);
const from = "2026-01-01T00:00:00.000Z",
  to = "2026-01-01T01:00:00.000Z";
const token = "provider-only-fixture";

beforeEach(() => {
  vi.spyOn(githubProvider, "resolveCloneCredentials").mockResolvedValue({
    token: "git-only-fixture",
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (target: string, options: RequestInit) => {
      if (target.startsWith("https://api.github.com/repos/acme/site/zipball/")) {
        expect(options.headers).toHaveProperty("Authorization", "Bearer git-only-fixture");
        expect(options.redirect).toBe("manual");
        return new Response(null, {
          status: 302,
          headers: { location: "https://codeload.github.com/acme/site/zip/" },
        });
      }
      if (target === "https://api.cloudflare.com/client/v4/graphql") {
        const { variables, query } = JSON.parse(String(options.body));
        expect(variables).toMatchObject({
          zone: zoneId,
          filter: { clientRequestHTTPHost: hostname, requestSource: "eyeball" },
        });
        expect(query).not.toContain("clientRequestPath");
        return Response.json({
          data: {
            viewer: {
              zones: [
                {
                  series: [
                    {
                      dimensions: { datetimeHour: from },
                      count: 31,
                      sum: { visits: 4, edgeResponseBytes: 900, edgeRequestBytes: 80 },
                    },
                  ],
                  countries: [
                    { dimensions: { clientCountryName: "IT" }, count: 31, sum: { visits: 4 } },
                  ],
                  statuses: [{ dimensions: { edgeResponseStatus: 200 }, count: 31 }],
                },
              ],
            },
          },
        });
      }
      throw new Error("Unexpected network request " + target);
    }),
  );
  let aliases: string[] = [];
  remote.domains.mockImplementation(async (_id, _domain, change) => {
    if (change) aliases = [...new Set<string>([...aliases, ...change.hostnames])];
    return { domain, aliases, revision: "r1", pending: false, zones: { [hostname]: zoneId } };
  });
  remote.detach.mockImplementation(async (_project, _domain, hostname) => {
    aliases = aliases.filter((item) => item !== hostname);
  });
  remote.build.mockImplementation(async (r) => {
    expect(await r.checkout(r.signal)).toMatchObject({ method: "archive" });
    expect(r).not.toHaveProperty("runtimeEnv");
    expect(JSON.stringify(r)).not.toContain(token);
    r.onPhaseMeasured("buildCommand", 100);
    return { assets: [], modules: [] };
  });
  remote.publish.mockImplementation(async (_project, id) => {
    expect((await repos.deployment.findById(id))?.status).toBe("deploying");
    expect(await repos.deployment.cancelInFlight(id)).toBe(false);
    return receipt;
  });
  remote.recover.mockResolvedValue(receipt);
  remote.delivery.setEnabled.mockResolvedValue({ pending: false });
  remote.traffic.mockResolvedValue([{ timestamp: Date.parse(from) / 1000, requests: 2 }]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function fixture(kind: "static" | "node", framework: string, manageDns = "on") {
  const { userId, organizationId } = await seedOrg();
  const credentialId = "worker-" + organizationId;
  await db.insert(schema.credential).values({
    id: credentialId,
    organizationId,
    provider: "cloudflare",
    name: "Workers",
    status: "active",
    publicFields: { accountId: "a".repeat(32), manageWorkers: "on", manageDns },
    secretsEnc: writeCredentialSecrets({ apiToken: token }),
  });
  const ctx = buildBackgroundContext({ userId, organizationId, role: "owner" });
  const destination = {
    credentialId,
    kind,
    ...(framework === "cloudflare-worker" && { wranglerEnv: "staging" }),
  };
  const { project_id: id } = await ensureProject(
    {
      name: "worker-" + kind,
      cloudflareRelease: destination,
      framework,
      gitOwner: "acme",
      gitRepo: "site",
      gitProvider: "github",
      gitBranch: "main",
      projectType: "app",
      hasServer: kind === "node",
      hasBuild: true,
      outputDirectory: "dist",
      startCommand: kind === "node" && framework !== "cloudflare-worker" ? "node index.js" : "",
      publicEndpoints: [],
    },
    organizationId,
    ctx,
  );
  const project = (await repos.project.findById(id))!;
  expect(project.cloudflareRelease).toEqual(destination);
  return { ctx, organizationId, project, destination };
}

it("checks the reviewed Worker before reserving its name and allows a fresh review", async () => {
  const { ctx, organizationId, destination } = await fixture("node", "cloudflare-worker");
  const live = { name: "orders", version: "v2", fingerprint: "b".repeat(64) };
  remote.review.mockResolvedValue({ review: { ...live, bindings: [], blocked: [] } });
  const create = (linkedWorker: typeof live) =>
    ensureProject(
      {
        name: "orders",
        gitProvider: "github",
        gitOwner: "acme",
        gitRepo: "orders",
        gitBranch: "main",
        framework: "cloudflare-worker",
        projectType: "app",
        hasServer: true,
        publicEndpoints: [],
        cloudflareRelease: { ...destination, linkedWorker },
      },
      organizationId,
      ctx,
    );

  await expect(create({ ...live, fingerprint: "a".repeat(64) })).rejects.toThrow(/review it again/i);
  expect((await repos.project.workerOwners(organizationId, "a".repeat(32))).has(live.name)).toBe(false);
  const { project_id } = await create(live);
  expect((await repos.project.workerOwners(organizationId, "a".repeat(32))).get(live.name)).toEqual([
    { id: project_id, kind: "git" },
  ]);
  expect(remote.review).toHaveBeenCalledTimes(2);
  expect(remote.publish).not.toHaveBeenCalled();
});

it.each([
  { workloadType: "worker" as const, hasServer: true },
  { workloadType: "static" as const },
  { hasServer: false },
  { productionMode: "static" as const },
])(
  "rejects incompatible native Worker creation before inserting a project or group (%j)",
  async (intent) => {
    const { ctx, organizationId, destination, project } = await fixture(
      "node",
      "cloudflare-worker",
    );
    await expect(
      ensureProject(
        {
          name: "rejected",
          gitProvider: "github",
          gitOwner: "acme",
          gitRepo: "rejected",
          gitBranch: "main",
          projectType: "app",
          publicEndpoints: [],
          framework: "cloudflare-worker",
          cloudflareRelease: destination,
          ...intent,
        },
        organizationId,
        ctx,
      ),
    ).rejects.toThrow(/web workload/);
    expect(
      await db
        .select({ id: schema.projectGroup.id })
        .from(schema.projectGroup)
        .where(eq(schema.projectGroup.organizationId, organizationId)),
    ).toEqual([{ id: project.groupId }]);
    expect(
      await db
        .select({ id: schema.project.id })
        .from(schema.project)
        .where(eq(schema.project.organizationId, organizationId)),
    ).toEqual([{ id: project.id }]);
  },
);

it.each([{}, { workloadType: "web" as const, hasServer: false }])(
  "validates and persists the same native Worker workload (%j)",
  async (intent) => {
    const { ctx, organizationId, destination } = await fixture("node", "cloudflare-worker");
    const { project_id } = await ensureProject(
      {
        name: "accepted",
        gitProvider: "github",
        gitOwner: "acme",
        gitRepo: "accepted",
        gitBranch: "main",
        projectType: "app",
        publicEndpoints: [],
        framework: "cloudflare-worker",
        cloudflareRelease: destination,
        ...intent,
      },
      organizationId,
      ctx,
    );
    expect(await repos.project.findById(project_id)).toMatchObject({
      workloadType: "web",
      hasServer: true,
    });
  },
);

it.each([
  { gitOwner: "another" },
  { gitRepo: "another" },
  { gitProvider: "gitlab" },
  { rootDirectory: "other" },
])("does not merge a same-name Worker import from a different source (%j)", async (source) => {
  const { ctx, organizationId, project, destination } = await fixture("node", "cloudflare-worker");
  await expect(
    ensureProject(
      {
        name: project.name,
        gitProvider: "github",
        gitOwner: "acme",
        gitRepo: "site",
        gitBranch: "main",
        projectType: "app",
        publicEndpoints: [],
        framework: "cloudflare-worker",
        cloudflareRelease: destination,
        buildCommand: "echo wrong-source",
        ...source,
      },
      organizationId,
      ctx,
    ),
  ).rejects.toThrow(/different source/);
  expect((await repos.project.findById(project.id))?.buildCommand).toBe(project.buildCommand);
});

it("allows same-source Worker retries with the default provider and equivalent repository root", async () => {
  const { ctx, organizationId, project, destination } = await fixture("node", "cloudflare-worker");
  const result = await ensureProject(
    {
      name: project.name,
      gitOwner: "acme",
      gitRepo: "site",
      gitBranch: "main",
      rootDirectory: "./",
      projectType: "app",
      publicEndpoints: [],
      framework: "cloudflare-worker",
      cloudflareRelease: destination,
    },
    organizationId,
    ctx,
  );
  expect(result.project_id).toBe(project.id);
});

it("refuses a native Worker on a non-Cloudflare destination before creating or editing a project", async () => {
  const { userId, organizationId } = await seedOrg();
  const ctx = buildBackgroundContext({ userId, organizationId, role: "owner" });
  const source = {
    name: "locked",
    gitOwner: "acme",
    gitRepo: "site",
    gitBranch: "main",
    gitProvider: "github",
    projectType: "app" as const,
    publicEndpoints: [],
    workloadType: "web" as const,
  };
  const worker = { framework: "cloudflare-worker", buildCommand: "echo rejected" };
  await expect(ensureProject({ ...source, ...worker }, organizationId, ctx)).rejects.toThrow(
    /Select Cloudflare Workers/,
  );
  expect(
    await db
      .select()
      .from(schema.projectGroup)
      .where(eq(schema.projectGroup.organizationId, organizationId)),
  ).toEqual([]);
  const { project_id } = await ensureProject(
    {
      ...source,
      framework: "node",
      startCommand: "node index.js",
      buildCommand: "echo saved",
    },
    organizationId,
    ctx,
  );
  await expect(updateOptions(project_id, worker, organizationId)).rejects.toThrow(
    /Select Cloudflare Workers/,
  );
  await expect(
    ensureProject({ ...source, ...worker, projectId: project_id }, organizationId, ctx),
  ).rejects.toThrow(/Select Cloudflare Workers/);
  expect(await repos.project.findById(project_id)).toMatchObject({
    framework: "node",
    buildCommand: "echo saved",
  });
});

it.each([
  { gitOwner: undefined, gitRepo: undefined },
  { gitProvider: "upload" },
  { gitProvider: "local" },
  { releaseCommands: ["echo deploy"] },
  { roles: [{ name: "jobs", kind: "worker" as const, command: "bin/jobs" }] },
  { buildKind: "dockerfile" as const },
])("blocks invalid native Worker builds before creating a project (%j)", async (fields) => {
  const { ctx, organizationId, destination, project } = await fixture("node", "cloudflare-worker");
  await expect(
    ensureProject(
      {
        name: "bad-worker",
        gitOwner: "acme",
        gitRepo: "site",
        gitBranch: "main",
        gitProvider: "github",
        projectType: "app",
        publicEndpoints: [],
        framework: "cloudflare-worker",
        cloudflareRelease: destination,
        ...fields,
      },
      organizationId,
      ctx,
    ),
  ).rejects.toThrow(/Git repository|release commands|background roles|Dockerfile/);
  expect(
    await db
      .select({ id: schema.projectGroup.id })
      .from(schema.projectGroup)
      .where(eq(schema.projectGroup.organizationId, organizationId)),
  ).toEqual([{ id: project.groupId }]);
});

it("keeps the canonical framework and rejects incompatible Worker options before writing", async () => {
  const { organizationId, project } = await fixture("node", "cloudflare-worker");
  for (const framework of ["CLOUDFLARE-WORKER", "Cloudflare Worker"]) {
    await updateOptions(project.id, { framework }, organizationId);
    expect((await repos.project.findById(project.id))?.framework).toBe("cloudflare-worker");
  }
  await updateProject(project.id, { framework: "Cloudflare Worker" }, organizationId);
  const saved = await repos.project.findById(project.id);
  expect(saved?.framework).toBe("cloudflare-worker");
  await expect(updateOptions(project.id, { framework: 42 }, organizationId)).rejects.toThrow(
    /valid framework/,
  );
  for (const fields of [
    { releaseCommands: ["echo deploy"] },
    { roles: [{ name: "jobs", kind: "worker" as const, command: "bin/jobs" }] },
    { buildKind: "dockerfile" as const },
    { sourceKind: "upload" as const },
  ]) {
    await expect(
      updateOptions(project.id, { ...fields, buildCommand: "echo rejected" }, organizationId),
    ).rejects.toThrow(/Git repository|release commands|background roles|Dockerfile/);
  }
  expect(await repos.project.findById(project.id)).toEqual(saved);
});

it("rejects inherited Worker names before saving submitted or imported defaults", async () => {
  const { ctx, project, destination } = await fixture("node", "cloudflare-worker");
  const linkedWorker = {
    name: "existing",
    version: "one",
    fingerprint: "a".repeat(64),
    secrets: ["KEEP"],
  };
  await repos.project.update(project.id, { cloudflareRelease: { ...destination, linkedWorker } });
  const input = {
    projectId: project.id,
    deployTarget: "cloudflare" as const,
    branch: "main",
    publicEndpoints: [],
    serviceDeploymentMode: "single" as const,
  };
  await expect(
    requestBuildAccess(ctx, { ...input, envVars: { KEEP: "submitted" } }),
  ).rejects.toThrow(/inherited Worker secrets/);
  const source = vi.spyOn(prepare, "resolveProjectSourceEnv");
  source.mockResolvedValueOnce({ openshipEnv: { KEEP: "source" } });
  await expect(requestBuildAccess(ctx, input)).rejects.toThrow(/source default/);
  source.mockResolvedValueOnce({ rootEnv: { KEEP: "source" } });
  await expect(requestBuildAccess(ctx, { ...input, sourceEnvKeys: ["KEEP"] })).rejects.toThrow(
    /source default/,
  );
  expect(await repos.project.listEnvVars(project.id, "production", null)).toEqual([]);
  expect(await repos.deployment.findLatestByProject(project.id)).toBeFalsy();
});

it("fences Worker draft corrections by saved selections and deployment history", async () => {
  const { ctx, organizationId, project, destination } = await fixture("node", "cloudflare-worker");
  const corrected = { ...destination, wranglerEnv: "test" };
  const input = {
    name: project.name,
    projectId: project.id,
    framework: "cloudflare-worker",
    hasServer: true,
    gitProvider: "github",
    gitOwner: "acme",
    gitRepo: "site",
    gitBranch: "main",
    publicEndpoints: [],
    projectType: "app" as const,
    expectedWorkerDraft: destination,
    expectDraft: true,
    cloudflareRelease: corrected,
  };
  await ensureProject(input, organizationId, ctx);
  await expect(
    ensureProject({ ...input, cloudflareRelease: destination }, organizationId, ctx),
  ).rejects.toThrow(/draft changed/);
  await db.insert(schema.deployment).values({
    id: "attempt-" + project.id,
    organizationId,
    projectId: project.id,
    status: "failed",
    branch: "main",
  });
  await expect(
    ensureProject(
      { ...input, expectedWorkerDraft: corrected, cloudflareRelease: destination },
      organizationId,
      ctx,
    ),
  ).rejects.toThrow(/no longer a draft/);
  expect((await repos.project.findById(project.id))?.cloudflareRelease).toEqual(corrected);
});

it("accepts native Worker settings without server commands and rejects incompatible edits atomically", async () => {
  const { ctx, organizationId, project, destination } = await fixture("node", "cloudflare-worker");
  const settings = {
    framework: "cloudflare-worker",
    hasServer: true,
    hasBuild: true,
    startCommand: "",
    installCommand: "",
    buildCommand: "echo updated",
    gitBranch: "main",
    workloadType: "web" as const,
  };
  await updateOptions(project.id, settings, organizationId);
  await ensureProject(
    {
      ...settings,
      projectId: project.id,
      name: project.name,
      cloudflareRelease: destination,
      gitProvider: "github",
      gitOwner: "acme",
      gitRepo: "site",
      projectType: "app",
      publicEndpoints: [],
    },
    organizationId,
    ctx,
  );
  await expect(
    updateOptions(project.id, { framework: "node", buildCommand: "echo rejected" }, organizationId),
  ).rejects.toThrow(/Cloudflare Worker framework/);
  await expect(
    updateOptions(project.id, { workloadType: "static" }, organizationId),
  ).rejects.toThrow(/web workload/);
  expect(await repos.project.findById(project.id)).toMatchObject({
    framework: "cloudflare-worker",
    cloudflareRelease: destination,
    buildCommand: "echo updated",
  });
});

it("continues to require a start command for regular Node projects", async () => {
  const { organizationId, project } = await fixture("node", "node");
  await expect(updateOptions(project.id, { startCommand: "" }, organizationId)).rejects.toThrow(
    /Start command/,
  );
});

async function waitForRelease(id: string, expected = "ready") {
  return vi.waitFor(
    async () => {
      const current = await repos.deployment.findById(id);
      expect(current?.status, current?.errorMessage ?? "").toBe(expected);
      return current!;
    },
    { timeout: 12000 },
  );
}

it.each([
  ["static", "vite"],
  ["node", "express"],
  ["node", "nextjs"],
] as const)(
  "deploys and updates a %s %s project through the managed release queue",
  async (kind, framework) => {
    const { ctx, organizationId, project, destination } = await fixture(kind, framework);
    const projectId = project.id;
    const { deployment_id: id } = await requestBuildAccess(ctx, {
      projectId,
      deployTarget: "cloudflare",
      branch: "main",
      publicEndpoints: [],
      hostingDomains: [{ hostname }],
      envVars: { SHARED: "both", BUILD_ONLY: "compiler", RUNTIME_ONLY: "http" },
      envPhases: { BUILD_ONLY: "build", RUNTIME_ONLY: "runtime" },
    });
    const release = await waitForRelease(id);
    await expect(hostingDomainOperations.updateHostingRoutes(ctx, projectId, {
      deploymentId: id, live: [], saved: [], routes: [], confirmPublicAccessChange: false,
    })).rejects.toMatchObject({ code: "HOSTING_DELIVERY_UNAVAILABLE" });
    expect(release).toMatchObject({
      url: primary,
      containerId: null,
      meta: {
        deployTarget: "cloudflare",
        cloudflareRelease: destination,
        cloudflarePublication: { ...receipt, primaryHostname: hostname },
      },
    });
    expect(release.meta).not.toHaveProperty("awsBuildId");
    expect(await getBuildSessionStatus(id)).toMatchObject({
      publishedUrl: primary,
      phaseDurations: { buildCommand: 100 },
      config: { deployTarget: "cloudflare", cloudflareRelease: destination },
    });
    const request = remote.build.mock.calls[0][0];
    expect(request.instructions).toMatchObject({ kind, stack: framework });
    expect(request.buildEnv).toMatchObject({ SHARED: "both", BUILD_ONLY: "compiler" });
    expect(request.buildEnv).not.toHaveProperty("RUNTIME_ONLY");
    expect(remote.publish.mock.calls[0][3]).toEqual(
      kind === "node" ? { SHARED: "both", RUNTIME_ONLY: "http" } : {},
    );
    expect(
      await repos.credential.usedByManagedRelease(organizationId, destination.credentialId),
    ).toBe(true);
    expect(await getProject(projectId, organizationId)).toMatchObject({
      deployTarget: "cloudflare",
      providerUrl: url,
      primaryUrl: primary,
    });
    expect(
      await providerDependencies.listProviderResources(ctx, { provider: "cloudflare" }),
    ).toContainEqual(
      expect.objectContaining({
        id: projectId,
        hosting: kind,
        region: "global",
        credentialId: destination.credentialId,
      }),
    );
    const overview = await getAnalyticsOverview(ctx, projectId, from, to, "other.example.org");
    expect(overview.summary).toMatchObject({
      totalRequests: 31,
      bandwidthIn: 80,
      bandwidthOut: 900,
      uniqueVisitors: null,
    });
    expect(await getProjectGeo(ctx, projectId, from, to)).toMatchObject({
      source: "cloudflare",
      visits: 4,
      pathsEnabled: false,
    });
    expect(remote.traffic).not.toHaveBeenCalled();
    remote.domains.mockClear();
    const next = await redeployBuildSession(ctx, id, { useExistingCommit: true });
    expect((await waitForRelease(next.deployment_id)).url).toBe(primary);
    expect(remote.domains).not.toHaveBeenCalled();
    remote.build.mockRejectedValueOnce(new Error("Failed compilation"));
    const bad = await redeployBuildSession(ctx, id, { useExistingCommit: true });
    await waitForRelease(bad.deployment_id, "failed");
    expect(remote.publish).toHaveBeenCalledTimes(2);
    expect((await repos.project.findById(projectId))?.activeDeploymentId).toBe(next.deployment_id);
    await disableProject(projectId, organizationId);
    expect(remote.delivery.setEnabled).toHaveBeenCalledWith(
      { project: projectId, kind, url },
      false,
    );
    await expect(redeployBuildSession(ctx, id, {})).rejects.toMatchObject({
      code: "PROJECT_DELIVERY_PAUSED",
    });
    await enableProject(projectId, organizationId);
    await expect(
      hostingDomainOperations.detachHostingDomain(ctx, projectId, { hostname, revision: "old" }),
    ).rejects.toMatchObject({ code: "HOSTING_DOMAIN_CHANGED" });
    await hostingDomainOperations.detachHostingDomain(ctx, projectId, { hostname, revision: "r1" });
    expect(await getProject(projectId, organizationId)).toMatchObject({ primaryUrl: url });
    expect((await getAnalyticsOverview(ctx, projectId, from, to)).summary.totalRequests).toBe(
      kind === "node" ? 2 : 0,
    );
    await hostingDomainOperations.attachHostingDomain(ctx, projectId, { hostname, revision: "r1" });
    expect(await getProject(projectId, organizationId)).toMatchObject({ primaryUrl: primary });
    const second = "docs.example.org";
    await hostingDomainOperations.attachHostingDomain(ctx, projectId, {
      hostname: second,
      revision: "r1",
    });
    expect(await getProject(projectId, organizationId)).toMatchObject({ primaryUrl: primary });
    await hostingDomainOperations.detachHostingDomain(ctx, projectId, { hostname, revision: "r1" });
    expect(await getProject(projectId, organizationId)).toMatchObject({
      primaryUrl: "https://" + second,
    });
    expect((await teardownProject(ctx, projectId, {})).ok).toBe(true);
    expect(remote.checkRemoval).toHaveBeenCalledWith(projectId, undefined);
    expect(remote.remove).toHaveBeenCalledWith(projectId);
  },
);

it("rejects a foreign DNS connection or disabled DNS before starting a build", async () => {
  const { project, ctx } = await fixture("static", "vite", "off");
  const input = {
    projectId: project.id,
    deployTarget: "cloudflare" as const,
    branch: "main",
    publicEndpoints: [],
  };
  await expect(
    requestBuildAccess(ctx, { ...input, hostingDomains: [{ hostname, dnsCredentialId: "other" }] }),
  ).rejects.toThrow("hosting account");
  await expect(
    requestBuildAccess(ctx, { ...input, hostingDomains: [{ hostname }] }),
  ).rejects.toMatchObject({ code: "WORKER_DOMAIN_ACCESS" });
  expect(remote.build).not.toHaveBeenCalled();
});

it.each(["building", "deploying", "cancelled"] as const)(
  "recovers an interrupted %s session without repeating checkout or publication",
  async (status) => {
    const { project, organizationId } = await fixture("static", "vite");
    const dep = (await repos.deployment.create({
      projectId: project.id,
      organizationId,
      status,
      commitSha: "c".repeat(40),
      branch: "main",
      environment: "production",
      buildDurationMs: 1234,
      meta: buildConfigSnapshot(project),
    }))!;
    await repos.deployment.createBuildSession({
      projectId: project.id,
      deploymentId: dep.id,
      startedAt: new Date(),
      status,
      executionFenced: true,
    });
    await recoverDeploymentsAfterRestart("API restart");
    await drainBackgroundWork();
    if (status === "deploying") {
      expect(remote.recover).toHaveBeenCalledWith(
        project.id,
        dep.id,
        undefined,
        expect.any(Object),
        expect.any(Function),
        undefined,
      );
      expect(await repos.deployment.findById(dep.id)).toMatchObject({
        status: "ready",
        url,
        buildDurationMs: 1234,
        meta: { cloudflarePublication: receipt },
      });
    } else {
      expect(remote.cancel).toHaveBeenCalledWith(project.id, dep.id);
      expect((await repos.deployment.findById(dep.id))?.status).toBe(status === "cancelled" ? "cancelled" : "failed");
    }
    expect(await repos.deployment.hasLiveBuildExecution(dep.id, project.id)).toBe(false);
    expect(remote.build).not.toHaveBeenCalled();
    expect(remote.publish).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("preserves a live upload across a database outage, release worker exit and controller restart", async () => {
  const { project, ctx } = await fixture("static", "vite");
  const save = vi.spyOn(repos.deployment, "recordManagedPublication")
    .mockRejectedValueOnce(new Error("database unavailable"));
  const { deployment_id: id } = await requestBuildAccess(ctx, {
    projectId: project.id, deployTarget: "cloudflare", branch: "main", publicEndpoints: [],
  });
  await vi.waitFor(async () => {
    expect(save).toHaveBeenCalledOnce();
    expect(await tryWithDeploymentExecutionOwnership(id, async () => true)).toBe(true);
  }, { timeout: 12000 });
  expect(await repos.deployment.hasLiveBuildExecution(id, project.id)).toBe(true);
  expect((await repos.deployment.findById(id))?.status).toBe("deploying");
  expect(getSession(id)?.status).toBe("deploying");
  expect((await repos.project.findById(project.id))?.activeDeploymentId).toBeNull();
  removeSession(id);
  await recoverDeploymentsAfterRestart("API restart");
  await drainBackgroundWork();
  expect(await repos.deployment.findById(id)).toMatchObject({
    status: "ready", url, meta: { cloudflarePublication: receipt },
  });
  expect((await repos.project.findById(project.id))?.activeDeploymentId).toBe(id);
  expect(await repos.deployment.hasLiveBuildExecution(id, project.id)).toBe(false);
  expect(remote.recover).toHaveBeenCalledExactlyOnceWith(
    project.id,
    id,
    undefined,
    expect.any(Object),
    expect.any(Function),
    undefined,
  );
  expect(remote.publish).toHaveBeenCalledOnce();
  expect(remote.build).toHaveBeenCalledOnce();
});

it.each(["receipt", "inspection"])(
  "keeps the execution open when publication confirmation fails (%s), then recovers the exact revision",
  async (failure) => {
    const { project, organizationId } = await fixture("static", "vite");
    const dep = (await repos.deployment.create({
      projectId: project.id, organizationId, status: "deploying", branch: "main",
      commitSha: "c".repeat(40), environment: "production", meta: buildConfigSnapshot(project),
    }))!;
    const session = await repos.deployment.createBuildSession({
      projectId: project.id, deploymentId: dep.id, startedAt: new Date(), status: "deploying", executionFenced: true,
    });
    if (failure === "receipt") remote.recover.mockResolvedValueOnce({ url });
    if (failure === "inspection") remote.recover.mockRejectedValueOnce(new Error("Cloudflare unavailable"));
    await recoverDeploymentsAfterRestart("Native restart");
    await drainBackgroundWork();
    expect((await repos.deployment.findById(dep.id))?.status).toBe("deploying");
    expect((await repos.project.findById(project.id))?.activeDeploymentId).toBeNull();
    expect(await repos.deployment.findBuildSession(session.id)).toMatchObject({ finishedAt: null, status: "deploying" });
    expect(getSession(dep.id)?.status).not.toBe("ready");
    await recoverDeploymentsAfterRestart("Native restart");
    await drainBackgroundWork();
    expect(await repos.deployment.findById(dep.id)).toMatchObject({
      status: "ready", url, meta: { cloudflarePublication: receipt },
    });
    expect((await repos.project.findById(project.id))?.activeDeploymentId).toBe(dep.id);
    expect(await repos.deployment.hasLiveBuildExecution(dep.id, project.id)).toBe(false);
    expect(remote.recover).toHaveBeenCalledTimes(2);
    expect(remote.publish).not.toHaveBeenCalled();
    expect(remote.build).not.toHaveBeenCalled();
  },
);

it("stops the owned build before acknowledging cancellation and never publishes its output", async () => {
  const { project, ctx } = await fixture("node", "express");
  remote.build.mockImplementationOnce(async ({ signal }: { signal: AbortSignal }) => {
    signal.throwIfAborted();
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    signal.throwIfAborted();
  });
  const { deployment_id: id } = await requestBuildAccess(ctx, {
    projectId: project.id,
    branch: "main",
    deployTarget: "cloudflare",
    publicEndpoints: [],
  });
  await vi.waitFor(() => expect(remote.build).toHaveBeenCalledOnce(), { timeout: 10000 });
  remote.cancel.mockImplementationOnce(async () => {
    expect(await repos.deployment.hasLiveBuildExecution(id, project.id)).toBe(true);
  });
  expect(await cancelBuildSession(id)).toMatchObject({ success: true, pending: false });
  expect(remote.cancel).toHaveBeenCalledExactlyOnceWith(project.id, id);
  expect(remote.publish).not.toHaveBeenCalled();
  expect((await repos.deployment.findById(id))?.status).toBe("cancelled");
});

it("keeps workers.dev as primary when a custom hostname cannot be attached", async () => {
  const { ctx, project, organizationId } = await fixture("static", "vite");
  remote.domains.mockRejectedValueOnce(new Error("The hostname has existing DNS records"));
  const { deployment_id: id } = await requestBuildAccess(ctx, {
    projectId: project.id,
    branch: "main",
    deployTarget: "cloudflare",
    hostingDomains: [{ hostname }],
  });
  const release = await waitForRelease(id);
  expect(release.meta).toMatchObject({
    cloudflarePublication: { primaryHostname: null },
    deployWarning: expect.stringContaining("existing DNS records"),
  });
  expect(await getProject(project.id, organizationId)).toMatchObject({
    primaryUrl: url,
    providerUrl: url,
  });
});
