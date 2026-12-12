import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { db, repos, schema } from "@repo/db";
import { seedOrg } from "../../helpers/seed";
import { buildBackgroundContext } from "@repo/platform/engine/lib/background-context";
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
  build: vi.fn(),
  cancel: vi.fn(),
  publish: vi.fn(),
  recover: vi.fn(),
  domains: vi.fn(),
  detach: vi.fn(),
  remove: vi.fn(),
  traffic: vi.fn(),
  delivery: { setEnabled: vi.fn() },
}));
vi.mock("@repo/adapters/compute", async (original) => ({
  ...(await original<object>()),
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
  const destination = { credentialId, kind };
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
      startCommand: kind === "node" ? "node index.js" : "",
      publicEndpoints: [],
    },
    organizationId,
    ctx,
  );
  const project = (await repos.project.findById(id))!;
  expect(project.cloudflareRelease).toEqual(destination);
  return { ctx, organizationId, project, destination };
}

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
      expect(remote.recover).toHaveBeenCalledWith(project.id, dep.id);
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
  expect(remote.recover).toHaveBeenCalledExactlyOnceWith(project.id, id);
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
