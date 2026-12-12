import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { AppError } from "@repo/core";
import { db, repos, schema } from "@repo/db";
import { seedDeployment, seedOrg, seedProject } from "../../helpers/seed";
import {
  buildConfigSnapshot,
  cancelBuildSession,
  redeployBuildSession,
  requestBuildAccess,
  resolveSnapshotTarget,
} from "@repo/platform/engine/modules/deployments/build.service";
import { buildBackgroundContext } from "@repo/platform/engine/lib/background-context";
import { teardownProject } from "@repo/platform/engine/modules/projects/project-teardown";
import { disableProject, enableProject } from "@repo/platform/engine/modules/projects/project-runtime.service";
import { ensureProject, getProject, updateOptions } from "@repo/platform/engine/modules/projects/project-crud.service";
import { recoverDeploymentExecution, recoverDeploymentsAfterRestart } from "@repo/platform/engine/modules/deployments/deployment-recovery";
import { drainBackgroundWork } from "@repo/platform/engine/lib/background-work";
import { githubProvider } from "@repo/platform/engine/modules/git/providers/github";
import { getBuildSessionStatus } from "@repo/platform/engine/modules/deployments/build-status.service";
import { getSession } from "@repo/platform/engine/modules/deployments/session-manager";
import { encrypt } from "@repo/platform/engine/lib/encryption";
import { providerDependencies } from "@repo/platform/engine/modules/compute/provider.operations";
import { inspectDnsRoute } from "@repo/platform/engine/modules/dns/route-review";
import { cloudflareDnsProvider } from "@repo/platform/engine/modules/dns/providers/cloudflare.provider";
import { digitaloceanDnsProvider } from "@repo/platform/engine/modules/dns/providers/digitalocean.provider";
import { writeCredentialSecrets } from "@repo/platform/engine/modules/credentials/credential.service";
import { hostingDomainOperations } from "@repo/platform/engine/modules/projects/hosting-domains.operations";
import { verifyHostingDomains } from "@repo/platform/engine/modules/projects/hosting-domain-verification";
import { presentDeployment } from "@repo/platform/engine/modules/deployments/deployment.service";
import { validateManagedRelease } from "@repo/platform/engine/modules/deployments/managed-release";
import type { AwsReleaseRequest } from "@repo/adapters/compute";

const fake = vi.hoisted(() => ({ setEnabled: vi.fn(), inspect: vi.fn(), aws: vi.fn(), domains: vi.fn(), connect: vi.fn(), remove: vi.fn(), cancel: vi.fn() }));
vi.mock("@repo/platform/engine/modules/credentials/cloud-account", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveCloudAccount: fake.connect,
}));
vi.mock("@repo/platform/engine/modules/git/provider", async (original) => ({
  ...(await original<object>()),
  projectRepository: () => ({
    latestCommit: async () => ({ sha: "a".repeat(40), message: "fixture" }),
  }),
}));

beforeEach(() => {
  vi.spyOn(githubProvider, "resolveCloneCredentials").mockResolvedValue({ token: "fixture-source-only" });
  fake.connect.mockResolvedValue({
    capabilities: { provider: "aws", delivery: { setEnabled: fake.setEnabled, inspect: fake.inspect }, releases: () => fake.aws, hostingDomains: fake.domains, removeRelease: fake.remove, cancelRelease: fake.cancel },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, options: RequestInit) => {
      if (url.startsWith("https://api.github.com/repos/acme/site/zipball/")) {
        expect(options.redirect).toBe("manual");
        expect(url.split("/").at(-1)).toMatch(/^[a-f0-9]{40}$/);
        expect(options.headers).toHaveProperty("Authorization", "Bearer fixture-source-only");
        return new Response(null, {
          status: 302,
          headers: { location: "https://codeload.github.com/acme/site/zip/" },
        });
      }
      throw new Error("Unexpected network request " + url);
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.each([
  ["static", "vite", "empty"], ["static", "vite", "replace"], ["static", "vite", "changed after review"],
  ["node", "express", "manual"], ["node", "nextjs", "manual"],
] as const)(
  "runs %s hosting for %s through the release queue (DNS %s)",
  async (kind, framework, dnsCase) => {
    const replaceExisting = dnsCase === "replace" || dnsCase === "changed after review";
    let changedAfterReview = false;
    const { organizationId, userId } = await seedOrg();
    const dest = { credentialId: "aws-" + organizationId, region: "us-east-1", kind, buildSize: "medium" as const };
    await db.insert(schema.credential).values({
      id: dest.credentialId,
      organizationId,
      provider: "aws-compute",
      name: "Fixture",
      secretsEnc: "fixture",
    });
    const ctx = buildBackgroundContext({ userId, organizationId, role: "owner" });
    await expect(ensureProject({
      name: "unsupported-routing", awsRelease: dest, routingConfig: { cleanUrls: true },
    }, organizationId, ctx)).rejects.toMatchObject({ code: "PROJECT_ROUTING_UNSUPPORTED" });
    expect((await repos.project.listByOrganization(organizationId)).total).toBe(0);
    const { project_id } = await ensureProject(
      {
        name: "aws-" + kind,
        awsRelease: dest,
        gitOwner: "acme",
        gitRepo: "site",
        gitProvider: "github",
        gitBranch: "main",
        framework,
        hasServer: kind === "node",
        hasBuild: true,
        outputDirectory: "dist",
        projectType: "app",
        startCommand: kind === "node" ? "node index.js" : "",
        publicEndpoints: [],
      },
      organizationId,
      ctx,
    );
    expect((await repos.project.findById(project_id))?.awsRelease?.buildSize).toBe("medium");
    // Exercise the default for Next.js and an explicit opt-out for another Node app.
    const pageCache = kind === "node" && framework !== "express";
    await updateOptions(project_id, { awsBuildSize: "large", ...(framework === "express" && { awsPageCache: false }), awsBuildCache: false }, organizationId);
    const project = await repos.project.findByIdInOrganization(project_id, organizationId);
    if (!project) throw new Error("AWS project was not persisted");
    expect(await resolveSnapshotTarget(project)).toEqual({ deployTarget: "aws" });
    const inventory = () => providerDependencies.listProviderResources(ctx, { provider: "aws", credentialId: dest.credentialId });
    expect(await inventory()).toEqual([]);
    const snapshot = buildConfigSnapshot(project);
    const url = "https://fixture.cloudfront.net";
    const hostname = "app.example.net";
    const site = { domain: "fixture.cloudfront.net", aliases: [] as string[], defaultAddressDisabled: false, pending: false, revision: "r", consoleUrl: "https://console.aws.amazon.com" };
    const dnsCredentialId = framework === "vite" ? "cf-" + organizationId : undefined;
    const secondHostname = "docs.team.example.org";
    const secondAccount = "do-" + organizationId;
    const primary = dnsCredentialId ? "https://" + (dnsCase === "changed after review" ? secondHostname : hostname) : url;
    let replacement: string | undefined;
    const dnsWrites: string[] = [];
    if (dnsCredentialId) {
      await db.insert(schema.credential).values({ id: dnsCredentialId, organizationId, provider: "cloudflare",
        name: "Web DNS", status: "active", secretsEnc: writeCredentialSecrets({ apiToken: "test-zone" }) });
      await db.insert(schema.credential).values({ id: secondAccount, organizationId, provider: "digitalocean",
        name: "Docs DNS", status: "active", secretsEnc: writeCredentialSecrets({ apiToken: "docs-token" }) });
      vi.spyOn(digitaloceanDnsProvider, "findZone").mockResolvedValue({ id: "docs", name: "team.example.org", status: "active" });
      vi.spyOn(digitaloceanDnsProvider, "listRecords").mockResolvedValue([]);
      vi.spyOn(digitaloceanDnsProvider, "createRecord").mockImplementation(async (access, zoneId, input) => {
        expect(access.apiToken).toBe("docs-token");
        expect(zoneId).toBe("docs");
        if (input.type === "CNAME" && input.name === secondHostname) expect(input.content).toBe(site.domain);
        dnsWrites.push(input.name);
        return { ...input, id: input.name, zoneId, ttl: 1 };
      });
      vi.spyOn(cloudflareDnsProvider, "findZone").mockResolvedValue({ id: "zone", name: "example.net", status: "active" });
      const old = { id: "website", zoneId: "zone", type: "A" as const, name: hostname, content: "192.0.2.56", proxied: false, ttl: 300 };
      vi.spyOn(cloudflareDnsProvider, "listRecords").mockImplementation(async (_cred, _zone, filter) =>
        replaceExisting && filter?.name === hostname ? [{ ...old, content: changedAfterReview ? "192.0.2.88" : old.content }] : [],
      );
      if (replaceExisting) {
        replacement = (await inspectDnsRoute(organizationId, dnsCredentialId, hostname, "CNAME")).replacement;
        expect(replacement).toHaveLength(64);
        vi.spyOn(cloudflareDnsProvider, "replaceTrafficType").mockImplementation(async (_access, zoneId, previous, input) => {
          expect(previous).toEqual(old);
          expect(input.content).toBe(site.domain);
          dnsWrites.push(input.name);
          return { ...input, id: "new-route", zoneId, proxied: false, ttl: 300 };
        });
      }
      vi.spyOn(cloudflareDnsProvider, "createRecord").mockImplementation(async (access, zoneId, input) => {
        expect(access.apiToken).toBe("test-zone");
        dnsWrites.push(input.name);
        return { ...input, id: input.name, zoneId, proxied: false, ttl: 1 };
      });
    }
    fake.domains.mockImplementation(async (_id, _domain, change) => {
      if (!change) return site;
      if (change.validation) {
        changedAfterReview = dnsCase === "changed after review";
        for (const name of change.hostnames) await change.validation.write(name, "_proof." + name, "_value.acm-validations.aws");
        return { ...site, aliases: change.hostnames };
      }
      if (framework === "express") throw new Error("An issued certificate is required.");
      return { ...site, aliases: change.hostnames, pending: true, revision: "r2" };
    });
    fake.aws.mockImplementation(async (r: AwsReleaseRequest) => {
      expect(await r.checkout(r.signal)).toEqual({ method: "archive", url: "https://codeload.github.com/acme/site/zip/" });
      expect(r.instructions).toMatchObject({ kind, stack: framework, buildSize: "large", buildCache: false, pageCache });
      expect(r.instructions.entrypoint).toBeUndefined();
      expect(r.buildEnv).not.toHaveProperty("GITHUB_TOKEN");
      expect(r.buildEnv).toMatchObject({ SHARED: "shared", BUILD_ONLY: "compiler" });
      expect(r.buildEnv).not.toHaveProperty("RUNTIME_ONLY");
      expect(r.runtimeEnv).toEqual(kind === "node" ? { SHARED: "shared", RUNTIME_ONLY: "http" } : {});
      await r.saveBuildId("builder:" + project.id);
      const job = "builder:" + project.id;
      const start = new Date(Date.now() - 8000).toISOString();
      expect((await getBuildSessionStatus(r.deploymentId)).buildStartedAt).toBeNull();
      await r.onBuildTiming!(job, start, null);
      expect((await getBuildSessionStatus(r.deploymentId)).buildStartedAt).toBe(start);
      await r.onBuildTiming!(job, start, 2345);
      r.onPhaseMeasured!("installCommand", 800);
      r.onPhaseMeasured!("buildCommand", 300);
      return r.publish(async initial => {
        if (dnsCase === "empty" && initial) {
          expect(initial.hostnames).toEqual([hostname, secondHostname]);
          for (const host of initial.hostnames) await initial.writeValidation(host, "_proof." + host, "_value.acm-validations.aws");
          expect(dnsWrites.every(name => name.startsWith("_proof."))).toBe(true);
          site.aliases = [...initial.hostnames];
        }
        expect(await getBuildSessionStatus(r.deploymentId)).toMatchObject({
          buildDurationMs: 2345, phaseDurations: { installCommand: 800, buildCommand: 300 },
        });
        const saved = await repos.deployment.findBuildSessionByDeploymentId(r.deploymentId);
        expect(saved?.logs).toContainEqual(expect.objectContaining({ phaseTiming: { phase: "buildCommand", durationMs: 300 } }));
        expect(await repos.deployment.cancelInFlight(r.deploymentId)).toBe(false);
        r.onPhaseMeasured!("edgePublish", 200);
        return { url, resource: "fixture-resource", revision: "revision-1" };
      });
    });
    await expect(requestBuildAccess(ctx, {
      projectId: project.id,
      deployTarget: "aws",
      hostingDomain: { hostname: "*.example.net" },
    })).rejects.toMatchObject({ code: "INVALID_HOSTNAME" });
    await expect(requestBuildAccess(ctx, {
      projectId: project.id, deployTarget: "aws", hostingDomains: [{ hostname }, { hostname: hostname.toUpperCase() }],
    })).rejects.toThrow("listed twice");
    await expect(requestBuildAccess(ctx, {
      projectId: project.id, deployTarget: "aws", hostingDomains: [{ hostname, replacement: "a".repeat(64) }],
    })).rejects.toThrow("reviewed connection");
    if (dnsCredentialId && replacement) {
      await expect(requestBuildAccess(ctx, {
        projectId: project.id, deployTarget: "aws", hostingDomains: [{ hostname, dnsCredentialId }],
      })).rejects.toMatchObject({ code: "DNS_PLAN_STALE" });
      changedAfterReview = true;
      await expect(requestBuildAccess(ctx, {
        projectId: project.id, deployTarget: "aws", hostingDomains: [{ hostname, dnsCredentialId, replacement }],
      })).rejects.toMatchObject({ code: "DNS_PLAN_STALE" });
      changedAfterReview = false;
      expect(dnsWrites).toEqual([]);
    }
    expect(fake.aws).not.toHaveBeenCalled();
    const { deployment_id: id } = await requestBuildAccess(ctx, {
      projectId: project.id,
      branch: "main",
      deployTarget: "aws",
      publicEndpoints: [],
      ...(dnsCredentialId ? { hostingDomains: [
        { hostname: hostname.toUpperCase(), dnsCredentialId, replacement },
        { hostname: secondHostname, dnsCredentialId: secondAccount },
      ] } : { hostingDomain: { hostname: hostname.toUpperCase() } }),
      envVars: { SHARED: "shared", BUILD_ONLY: "compiler", RUNTIME_ONLY: "http" },
      envPhases: { BUILD_ONLY: "build", RUNTIME_ONLY: "runtime" },
    });
    await vi.waitFor(
      async () => {
        const current = await repos.deployment.findById(id);
        expect(current?.status, current?.errorMessage ?? "").toBe("ready");
        expect(current?.url).toBe(primary);
        expect(current?.buildDurationMs).toBe(2345);
        expect(await getBuildSessionStatus(id)).toMatchObject({
          publishedUrl: primary, deploymentStartedAt: expect.any(String),
          phaseDurations: { installCommand: 800, buildCommand: 300, edgePublish: 200 },
        });
        expect(current?.containerId).toBeNull();
        expect(current?.meta).toMatchObject({
          awsRelease: { ...dest, buildSize: "large", pageCache },
          awsBuildId: "builder:" + project.id,
          awsPublication: { url },
          hostingDomains: dnsCredentialId
            ? [{ hostname, dnsCredentialId, ...(replacement && { replacement }) }, { hostname: secondHostname, dnsCredentialId: secondAccount }]
            : [{ hostname }],
          ...(dnsCase === "changed after review" && { deployWarning: expect.stringContaining(hostname) }),
          ...(framework === "express" && { deployWarning: expect.stringContaining("An issued certificate is required.") }),
        });
        expect((await repos.project.findById(project.id))?.activeDeploymentId).toBe(id);
      },
      { timeout: 12000 },
    );
    if (dnsCase === "empty") {
      expect(fake.domains).toHaveBeenCalledExactlyOnceWith(project.id, site.domain, undefined);
    } else {
      expect(fake.domains).toHaveBeenCalledWith(project.id, site.domain, expect.objectContaining({ hostnames: dnsCredentialId ? [hostname, secondHostname] : [hostname], revision: "r" }));
    }
    if (dnsCase === "changed after review" || framework === "express") {
      expect(await hostingDomainOperations.getHostingDomains(ctx, project.id)).toMatchObject({
        verification: { phase: "failed", hostnames: [hostname] },
      });
    }
    if (dnsCredentialId) expect(dnsWrites).toEqual([
      "_proof." + hostname, "_proof." + secondHostname, ...(changedAfterReview ? [] : [hostname]), secondHostname,
    ]);
    const linked = [{ id: project.id, name: project.name, provider: "aws", kind: "project",
      hosting: kind, credentialId: dest.credentialId, region: dest.region }];
    expect(await inventory()).toEqual(linked);
    await seedDeployment({ id: project.id, organizationId }, { status: "failed", meta: { awsRelease: dest } });
    expect(await inventory()).toEqual(linked);
    const viewer = await seedOrg();
    await db.insert(schema.member).values({ id: crypto.randomUUID(), organizationId, userId: viewer.userId, role: "restricted" });
    const restricted = buildBackgroundContext({ organizationId, userId: viewer.userId, role: "restricted" });
    expect(await providerDependencies.listProviderResources(restricted, { provider: "aws" })).toEqual([]);
    await repos.resourceGrant.upsert({
      organizationId, userId: viewer.userId, resourceType: "project", resourceId: project.id,
      permissions: ["read"], grantedByUserId: userId,
    });
    expect(await providerDependencies.listProviderResources(restricted, { provider: "aws" })).toEqual(linked);
    expect(await providerDependencies.listProviderResources(ctx, { provider: "aws", credentialId: "another-account" })).toEqual([]);
    expect(await repos.project.listHostedBindings("unrelated-org", "aws-compute", dest.credentialId)).toEqual([]);
    fake.domains.mockResolvedValue({ domain: "fixture.cloudfront.net", aliases: [], pending: false, revision: "r", consoleUrl: "https://console.aws.amazon.com" });
    await expect(hostingDomainOperations.getHostingDomains({ ...ctx, organizationId: "another-org" }, project.id)).rejects.toThrow();
    await expect(hostingDomainOperations.getHostingDomains(ctx, project.id)).resolves.toMatchObject({ domain: "fixture.cloudfront.net" });
    expect(fake.domains).toHaveBeenCalledWith(project.id, "fixture.cloudfront.net", undefined);
    await expect(hostingDomainOperations.configureHostingDomainDns(ctx, project.id, { hostname: "unattached.example.net" })).rejects.toThrow("attached");
    if (framework === "express" || dnsCase === "empty") {
      fake.domains.mockClear();
      const next = await redeployBuildSession(ctx, id, { useExistingCommit: true });
      await vi.waitFor(async () => {
        const release = await repos.deployment.findById(next.deployment_id);
        expect(release?.status, release?.errorMessage ?? "").toBe("ready");
        expect(release?.url).toBe(primary);
        expect(release?.meta).not.toHaveProperty("hostingHostname");
        expect(release?.meta).not.toHaveProperty("hostingDomains");
        expect(release?.meta).not.toHaveProperty("deployWarning");
      }, { timeout: 12000 });
      expect(fake.domains).not.toHaveBeenCalled();
    }
    expect(await repos.credential.usedByManagedRelease(organizationId, dest.credentialId)).toBe(true);
    expect(await repos.credential.usedByManagedRelease("different-org", dest.credentialId)).toBe(false);
    expect(await getProject(project.id, organizationId)).toMatchObject({ deployTarget: "aws", providerUrl: url, primaryUrl: primary });
    expect(fake.connect).toHaveBeenCalledWith(organizationId, dest.credentialId, dest.region);
    await expect(resolveSnapshotTarget(project, { deployTarget: "local" })).rejects.toThrow(
      "different deployment destination",
    );
    expect(() => validateManagedRelease({ ...snapshot, rootDirectory: "../other" })).toThrow(
      "relative",
    );
    await expect(teardownProject(ctx, project.id, { recordOnly: true })).rejects.toThrow(
      "Choose full deletion",
    );
    expect((await repos.project.findById(project.id))?.deletionInProgress).toBe(false);
    const release = { project: project.id, kind, url };
    fake.inspect.mockResolvedValue({ topology: { nodes: [], routes: [], warnings: [] }, domain: "fixture.cloudfront.net", aliases: [] });
    await expect(hostingDomainOperations.getDeliveryTopology({ ...ctx, organizationId: "unrelated-org" }, project.id)).rejects.toThrow();
    expect(fake.inspect).not.toHaveBeenCalled();
    await hostingDomainOperations.getDeliveryTopology(ctx, project.id);
    expect(fake.inspect).toHaveBeenCalledWith(release);
    fake.setEnabled.mockRejectedValueOnce(new Error("AWS fixture interrupted")).mockResolvedValue({ pending: true });
    await expect(disableProject(project.id, organizationId)).rejects.toThrow("AWS fixture interrupted");
    expect((await repos.project.findById(project.id))?.lifecycleOperation).toMatchObject({ kind: "pause", status: "failed" });
    await disableProject(project.id, organizationId);
    expect(fake.setEnabled).toHaveBeenLastCalledWith(release, false);
    expect((await repos.project.findById(project.id))?.disabledAt).toBeTruthy();
    await expect(redeployBuildSession(ctx, id, { useExistingCommit: true })).rejects.toMatchObject({ code: "PROJECT_DELIVERY_PAUSED" });
    await enableProject(project.id, organizationId);
    expect(fake.setEnabled).toHaveBeenLastCalledWith(release, true);
    expect(await repos.project.findById(project.id)).toMatchObject({ disabledAt: null, lifecycleOperation: null });
    if (framework === "express") {
      const publish = vi.fn();
      let ready!: () => void, continueBuild!: () => void;
      const entered = new Promise<void>(resolve => { ready = resolve; });
      const waiting = new Promise<void>(resolve => { continueBuild = resolve; });
      fake.aws.mockImplementationOnce(async (request: AwsReleaseRequest) => {
        ready();
        await waiting;
        return request.publish(publish);
      });
      const original = (await repos.project.findById(project.id))!.activeDeploymentId;
      const racing = await redeployBuildSession(ctx, id, { useExistingCommit: true });
      try {
        await entered;
        await disableProject(project.id, organizationId);
      } finally { continueBuild(); }
      await vi.waitFor(async () => {
        expect((await repos.deployment.findById(racing.deployment_id))?.errorMessage).toContain("Resume the project");
      }, { timeout: 12000 });
      expect(publish).not.toHaveBeenCalled();
      expect((await repos.project.findById(project.id))?.activeDeploymentId).toBe(original);
      await enableProject(project.id, organizationId);
    }
    fake.remove.mockImplementationOnce(async (_project, _kind, progress) => {
      await progress("Waiting for CloudFront.");
      expect((await repos.project.findById(project.id))?.lifecycleOperation).toMatchObject({
        status: "running", progress: "Waiting for CloudFront.", checkedAt: expect.any(String),
      });
      throw new Error("AWS fixture cleanup failed");
    });
    expect((await teardownProject(ctx, project.id, {})).ok).toBe(false);
    expect((await repos.project.findById(project.id))?.lifecycleOperation).toMatchObject({
      status: "failed", error: "AWS fixture cleanup failed",
    });
    expect(await inventory()).toEqual(linked);
    expect((await teardownProject(ctx, project.id, {})).ok).toBe(true);
    expect(await inventory()).toEqual([]);
    expect(fake.remove).toHaveBeenCalledWith(project.id, kind, expect.any(Function));
  },
);

async function seedAwsCredential(organizationId: string) {
  const id = "aws-" + organizationId;
  await db.insert(schema.credential).values({ id, organizationId, provider: "aws-compute", name: "Fixture", secretsEnc: "fixture" });
  return id;
}

it("promotes the first confirmed domain set up after deployment and keeps its CloudFront receipt", async () => {
  const { organizationId, userId } = await seedOrg();
  const ctx = buildBackgroundContext({ userId, organizationId, role: "owner" });
  const dest = { kind: "static" as const, credentialId: await seedAwsCredential(organizationId), region: "us-east-1" };
  const project = await seedProject(organizationId, { awsRelease: dest });
  const domain = "assigned.cloudfront.net", url = "https://" + domain;
  const hosts = ["site.example.org", "docs.example.org"];
  const dep = await seedDeployment(project, { status: "ready", url, meta: {
    deployTarget: "aws", awsRelease: dest, awsPublication: { url, primaryHostname: null, resource: "distribution", revision: "r" },
  } });
  await repos.project.update(project.id, { activeDeploymentId: dep.id });
  await db.insert(schema.credential).values({ id: "cf-" + organizationId, organizationId, provider: "cloudflare",
    name: "Fixture DNS", status: "active", secretsEnc: writeCredentialSecrets({ apiToken: "zone-access" }) });
  vi.spyOn(cloudflareDnsProvider, "findZone").mockResolvedValue({ id: "zone", name: "example.org", status: "active" });
  vi.spyOn(cloudflareDnsProvider, "listRecords").mockImplementation(async (_a, zoneId, filter) => [{
    id: "matching", type: "CNAME", zoneId, name: filter!.name!, content: domain, proxied: false, ttl: 300,
  }]);
  const site = { domain, aliases: hosts, pending: false, revision: "one", consoleUrl: "https://console.aws.amazon.com" };
  fake.domains.mockResolvedValueOnce({ ...site, pending: true }).mockResolvedValue(site);
  const configure = (hostname: string) => hostingDomainOperations.configureHostingDomainDns(ctx, project.id, { hostname });
  await configure(hosts[0]);
  expect((await repos.deployment.findById(dep.id))?.url).toBe(url);
  await configure(hosts[0]);
  await configure(hosts[1]);
  expect(await getProject(project.id, organizationId)).toMatchObject({ primaryUrl: "https://" + hosts[0], providerUrl: url });
  expect((await repos.deployment.findById(dep.id))?.url).toBe("https://" + hosts[0]);
});

it("Stop runs the AWS hook on a live build before acknowledging cancellation", async () => {
  const { organizationId, userId } = await seedOrg();
  const ctx = buildBackgroundContext({ userId, organizationId, role: "owner" });
  const project = await seedProject(organizationId, {
    awsRelease: { kind: "node", credentialId: await seedAwsCredential(organizationId), region: "us-east-1" },
    gitOwner: "acme", gitRepo: "site", gitProvider: "github", gitUrl: "https://github.com/acme/site.git",
    projectType: "app", framework: "express", workloadType: "web",
  });
  let started = false;
  fake.aws.mockImplementation(async (r: AwsReleaseRequest) => {
    await r.saveBuildId("builder:job");
    started = true;
    await new Promise<void>(resolve => r.signal.addEventListener("abort", () => resolve(), { once: true }));
    r.signal.throwIfAborted();
  });
  const { deployment_id: id } = await requestBuildAccess(ctx, {
    projectId: project.id, branch: "main", deployTarget: "aws", publicEndpoints: [],
  });
  await vi.waitFor(() => expect(started).toBe(true));
  fake.cancel.mockImplementationOnce(async () => {
    expect(await repos.deployment.hasLiveBuildExecution(id, project.id)).toBe(true);
  });
  expect(await cancelBuildSession(id)).toMatchObject({ success: true, pending: false });
  expect(fake.cancel).toHaveBeenCalledExactlyOnceWith(project.id, id, "builder:job");
  expect(await repos.deployment.hasLiveBuildExecution(id, project.id)).toBe(false);
  expect(fake.remove).not.toHaveBeenCalled();
});

it("keeps an orphaned AWS cancellation pending until its provider hook succeeds on retry", async () => {
  const { organizationId } = await seedOrg();
  const project = await seedProject(organizationId, {
    awsRelease: { kind: "static", credentialId: await seedAwsCredential(organizationId), region: "us-east-1" },
  });
  const dep = await seedDeployment(project, { status: "cancelled", meta: { ...buildConfigSnapshot(project), awsBuildId: "saved:job" } });
  await repos.deployment.createBuildSession({
    projectId: project.id, deploymentId: dep.id, startedAt: new Date(0), status: "cancelled", executionFenced: true,
  });
  fake.cancel.mockRejectedValueOnce(new Error("AWS cleanup unavailable"));
  await recoverDeploymentsAfterRestart("API restart");
  await drainBackgroundWork();
  expect(await repos.deployment.hasLiveBuildExecution(dep.id, project.id)).toBe(true);
  const { SYSTEM_JOB_BY_KEY } = await import("@repo/platform/engine/modules/jobs/job.registry");
  const job = SYSTEM_JOB_BY_KEY.get("deployments:cloud-build-recovery")!;
  expect(job.available?.() ?? true).toBe(true);
  await job.run();
  await drainBackgroundWork();
  expect(fake.cancel).toHaveBeenCalledTimes(2);
  expect(await repos.deployment.hasLiveBuildExecution(dep.id, project.id)).toBe(false);
});

it("reattaches a newly claimed AWS job after restart, even if the first status check fails", async () => {
  const { organizationId } = await seedOrg();
  const project = await seedProject(organizationId, {
    awsRelease: { kind: "static", credentialId: await seedAwsCredential(organizationId), region: "us-east-1" },
    gitOwner: "acme", gitRepo: "site", gitProvider: "github", gitUrl: "https://github.com/acme/site.git",
    projectType: "app", framework: "vite", workloadType: "static", outputDirectory: "dist",
  });
  const dep = await seedDeployment(project, {
    status: "building", commitSha: "c".repeat(40),
    meta: { ...buildConfigSnapshot(project), awsBuildId: "saved:job" },
  });
  const session = await repos.deployment.createBuildSession({
    projectId: project.id, deploymentId: dep.id, startedAt: new Date(), status: "building", executionFenced: true,
  });
  const publication = { url: "https://restored.cloudfront.net", resource: "distribution", revision: "old-job" };
  fake.aws.mockRejectedValueOnce(new Error("CodeBuild unreachable"))
    .mockImplementationOnce(async (request: AwsReleaseRequest) => request.publish(async () => publication));
  await recoverDeploymentsAfterRestart("API restart");
  await drainBackgroundWork();
  expect((await repos.deployment.findById(dep.id))?.status).toBe("building");
  expect((await repos.deployment.findBuildSession(session.id))?.finishedAt).toBeNull();
  await recoverDeploymentsAfterRestart("Native restart");
  await drainBackgroundWork();
  expect(fake.aws).toHaveBeenCalledTimes(2);
  for (const [request] of fake.aws.mock.calls)
    expect(request).toMatchObject({ previousBuildId: "saved:job", recovering: true, buildCompleted: false });
  expect(await repos.deployment.findById(dep.id)).toMatchObject({
    status: "ready", url: publication.url, meta: { awsPublication: publication, awsBuildId: "saved:job" },
  });
  expect((await repos.project.findById(project.id))?.activeDeploymentId).toBe(dep.id);
  expect((await repos.deployment.findBuildSession(session.id))?.finishedAt).toBeInstanceOf(Date);
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["ready", "failed"])("recovers an interrupted publish and records its %s outcome", async (outcome) => {
  const { organizationId } = await seedOrg();
  const destination = {
    kind: "static" as const,
    credentialId: "aws-" + organizationId,
    region: "us-east-1",
  };
  await db.insert(schema.credential).values({
    id: destination.credentialId,
    organizationId,
    provider: "aws-compute",
    name: "fixture",
    secretsEnc: "fixture",
  });
  const project = await seedProject(organizationId, {
    awsRelease: destination,
    gitOwner: "acme",
    gitRepo: "site",
    gitProvider: "github",
    gitUrl: "https://github.com/acme/site.git",
    projectType: "app",
    framework: "vite",
    workloadType: "static",
    outputDirectory: "dist",
  });
  const dep = await repos.deployment.create({
    projectId: project.id,
    organizationId,
    status: "deploying",
    commitSha: "c".repeat(40),
    branch: "main",
    environment: "production",
    buildDurationMs: 1234,
    envVars: { ACCESS: encrypt("sensitive-test-variable") },
    meta: { ...buildConfigSnapshot(project), awsBuildId: "saved:job" },
  });
  if (!dep) throw new Error("Missing fixture deployment");
  await repos.deployment.createBuildSession({
    projectId: project.id,
    deploymentId: dep.id,
    startedAt: new Date(),
    status: "deploying",
    executionFenced: true,
  });
  const url = "https://restored.cloudfront.net";
  if (outcome === "ready") {
    fake.aws.mockImplementationOnce(async (r: AwsReleaseRequest) => r.publish(async () => {
      throw new AppError("AWS lost the response", 503, "MANAGED_RELEASE_PENDING");
    }));
    await recoverDeploymentsAfterRestart("API restart");
    await drainBackgroundWork();
    expect((await repos.deployment.findById(dep.id))?.status).toBe("deploying");
    expect(await repos.deployment.hasLiveBuildExecution(dep.id, project.id)).toBe(true);
  }
  fake.aws.mockImplementation(async (r: AwsReleaseRequest) => {
    expect(r.previousBuildId).toBe("saved:job");
    expect(r.buildCompleted).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    return r.publish(async () => {
      r.progress("Publishing build output");
      if (outcome === "failed") throw new Error("S3 publication failed for sensitive-test-variable");
      return { url, revision: "existing", resource: "distribution" };
    });
  });
  expect(await recoverDeploymentExecution(dep, project, { recoverInterrupted: true })).toBe(true);
  expect(await repos.deployment.findById(dep.id)).toMatchObject({
    status: outcome,
    buildDurationMs: 1234,
    ...(outcome === "ready" ? { url } : {}),
  });
  expect(fetch).not.toHaveBeenCalled();
  if (outcome === "failed") {
    const persisted = await repos.deployment.findBuildSessionByDeploymentId(dep.id);
    for (const entries of [persisted?.logs, getSession(dep.id)?.logs]) {
      expect(entries).toEqual(expect.arrayContaining([expect.objectContaining({ level: "error", message: expect.stringContaining("S3 publication failed") })]));
      expect(JSON.stringify(entries)).not.toContain("sensitive-test-variable");
    }
  }
});

it("presents existing ready releases with their completed automatic route and leaves unconfirmed routes on the provider URL", () => {
  const url = "https://site.cloudfront.net";
  const meta = { deployTarget: "aws", hostingDomains: [{ hostname: "site.example.com", dnsCredentialId: "dns" }],
    awsPublication: { url, resource: "site", revision: "r" } };
  const dep = { status: "ready", url, meta };
  expect(presentDeployment(dep).url).toBe("https://site.example.com");
  expect(dep.url).toBe(url);
  expect(presentDeployment({ ...dep, meta: { ...meta, deployWarning: "manual setup required" } }).url).toBe(url);
  expect(presentDeployment({ ...dep, meta: { ...meta, awsPublication: { ...meta.awsPublication, primaryHostname: null } } }).url).toBe(url);
  expect(presentDeployment({ ...dep, meta: { ...meta, hostingDomains: [{ hostname: "site.example.com" }] } }).url).toBe(url);
});

it("keeps serving during new hostname verification and hands pending DNS to the next code release", async () => {
  const { organizationId, userId } = await seedOrg();
  const ctx = buildBackgroundContext({ organizationId, userId, role: "owner" });
  const dest = { kind: "node" as const, credentialId: await seedAwsCredential(organizationId), region: "us-east-1" };
  const project = await seedProject(organizationId, {
    awsRelease: dest, gitOwner: "acme", gitRepo: "site", gitUrl: "https://github.com/acme/site.git",
    gitProvider: "github", gitBranch: "main", projectType: "app", framework: "express", workloadType: "web",
  });
  const host = "new.example.org", currentHost = "live.example.org", domain = "fixture.cloudfront.net";
  const url = "https://" + domain, oldUrl = "https://" + currentHost;
  const previous = await seedDeployment(project, { status: "ready", url: oldUrl, meta: {
    deployTarget: "aws", awsRelease: dest, awsPublication: { url, primaryHostname: currentHost },
  } });
  await repos.project.update(project.id, { activeDeploymentId: previous.id });
  const dnsCredentialId = "cf-" + organizationId;
  await db.insert(schema.credential).values({ id: dnsCredentialId, organizationId, provider: "cloudflare",
    name: "DNS", status: "active", secretsEnc: writeCredentialSecrets({ apiToken: "test-zone" }) });
  vi.spyOn(cloudflareDnsProvider, "findZone").mockResolvedValue({ id: "zone", name: "example.org", status: "active" });
  vi.spyOn(cloudflareDnsProvider, "listRecords").mockResolvedValue([]);
  const create = vi.spyOn(cloudflareDnsProvider, "createRecord").mockImplementation(async (_c, zoneId, input) =>
    ({ ...input, id: "record", zoneId, ttl: 300 }));
  const site = { domain, aliases: [currentHost], pending: false, revision: "one", consoleUrl: "https://console.aws.amazon.com" };
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  let checks = 0;
  const attached = vi.fn(async () => {
    site.aliases.push(host);
    site.pending = true;
    return { ...site };
  });
  fake.domains.mockImplementation(async (_id, _domain, change) => {
    if (!change) return site;
    checks++;
    await change.validation.progress("ACM · PENDING_VALIDATION");
    await waiting;
    return change.withMutation(attached);
  });
  fake.aws.mockImplementation((r: AwsReleaseRequest) =>
    r.publish(async () => ({ url, resource: "site", revision: r.deploymentId })));
  const first = await requestBuildAccess(ctx, {
    projectId: project.id, deployTarget: "aws", branch: "main", publicEndpoints: [], hostingDomains: [{ hostname: host, dnsCredentialId }],
  });
  let next: string;
  try {
    await vi.waitFor(async () => {
      expect(await repos.deployment.findById(first.deployment_id)).toMatchObject({ status: "ready", url: oldUrl });
      expect(await hostingDomainOperations.getHostingDomains(ctx, project.id)).toMatchObject({
        primaryHostname: currentHost,
        verification: { hostnames: [host], phase: "certificate", events: expect.arrayContaining([expect.objectContaining({ message: expect.stringMatching(/validate domain ownership/) })]) },
      });
    }, { timeout: 10000 });
    next = (await redeployBuildSession(ctx, first.deployment_id, { useExistingCommit: true })).deployment_id;
    await vi.waitFor(async () => {
      expect(await repos.deployment.findById(next)).toMatchObject({ status: "ready", url: oldUrl });
      expect(checks).toBe(2);
    }, { timeout: 10000 });
    expect(create).not.toHaveBeenCalled();
  } finally { resume(); }
  try {
    await vi.waitFor(async () => {
      expect(await hostingDomainOperations.getHostingDomains(ctx, project.id)).toMatchObject({
        pending: true, primaryHostname: currentHost, verification: { phase: "edge", hostnames: [host] },
      });
    });
    expect((await repos.deployment.findById(next))?.status).toBe("ready");
    expect(create).not.toHaveBeenCalled();
  } finally { site.pending = false; }
  await vi.waitFor(async () => {
    expect(await repos.deployment.findById(next)).toMatchObject({ url: "https://" + host });
    expect((await repos.deployment.findById(next))?.meta).not.toHaveProperty("awsPublication.domainSetup");
  }, { timeout: 14000 });
  expect(attached).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledTimes(1);
  expect((await repos.deployment.findById(first.deployment_id))?.url).toBe(oldUrl);
}, 30000);

it("recovers persisted domain verification and retries a domain failure on the same live release", async () => {
  const { recoverHostingDomainVerifications } = await import("@repo/platform/engine/modules/projects/hosting-domain-verification");
  const { organizationId, userId } = await seedOrg();
  const ctx = buildBackgroundContext({ organizationId, userId, role: "owner" });
  const dest = { kind: "static" as const, credentialId: await seedAwsCredential(organizationId), region: "us-east-1" };
  const project = await seedProject(organizationId, { awsRelease: dest });
  const host = "www.example.org", domain = "fixture.cloudfront.net", url = "https://" + domain;
  const active = await seedDeployment(project, { status: "ready", url, meta: {
    deployTarget: "aws", awsRelease: dest, awsPublication: { url, primaryHostname: null,
      domainSetup: { phase: "certificate", routes: [{ hostname: host }] } },
  } });
  await repos.project.update(project.id, { activeDeploymentId: active.id });
  const site = { domain, aliases: [] as string[], pending: false, revision: "one", consoleUrl: "https://console.aws.amazon.com" };
  fake.domains.mockImplementation(async (_id, _domain, change) => {
    if (change) throw new Error("An issued certificate is required.");
    return site;
  });
  await recoverHostingDomainVerifications();
  expect(await hostingDomainOperations.getHostingDomains(ctx, project.id)).toMatchObject({
    verification: { phase: "failed", detail: "An issued certificate is required." },
  });
  expect(await repos.deployment.findById(active.id)).toMatchObject({ status: "ready", url });
  site.aliases = [host];
  await hostingDomainOperations.retryHostingDomainVerification(ctx, project.id, { hostname: host });
  await vi.waitFor(async () => {
    expect((await repos.deployment.findById(active.id))?.meta).not.toHaveProperty("awsPublication.domainSetup");
  });
  expect(fake.aws).not.toHaveBeenCalled();
});

async function hostedDnsProject(compose?: import("@repo/core").AwsComposeOptions) {
  const { organizationId, userId } = await seedOrg();
  const ctx = buildBackgroundContext({ organizationId, userId, role: "owner" });
  const dest = { ...(compose ? { kind: "compose" as const, compose } : { kind: "node" as const }), credentialId: await seedAwsCredential(organizationId), region: "us-east-1" };
  const project = await seedProject(organizationId, {
    awsRelease: dest, gitOwner: "acme", gitRepo: "site", gitUrl: "https://github.com/acme/site.git",
    gitProvider: "github", gitBranch: "main", projectType: "app", framework: "express", workloadType: "web",
  });
  const dnsCredentialId = "cf-" + organizationId;
  await db.insert(schema.credential).values({ id: dnsCredentialId, organizationId, provider: "cloudflare",
    name: "Fixture DNS", status: "active", secretsEnc: writeCredentialSecrets({ apiToken: "zone-access" }) });
  vi.spyOn(cloudflareDnsProvider, "findZone").mockResolvedValue({ id: "zone", name: "example.org", status: "active" });
  const records = vi.spyOn(cloudflareDnsProvider, "listRecords").mockResolvedValue([]);
  const create = vi.spyOn(cloudflareDnsProvider, "createRecord").mockImplementation(async (_c, zoneId, input) =>
    ({ ...input, id: "record", zoneId, ttl: 300 }));
  const site = { domain: "fixture.cloudfront.net", aliases: [] as string[], defaultAddressDisabled: false, pending: false, revision: "one", consoleUrl: "https://console.aws.amazon.com" };
  const url = "https://" + site.domain;
  async function liveWithPending(hostnames: string[]) {
    site.aliases = hostnames;
    const active = await seedDeployment(project, { status: "ready", url, meta: {
      deployTarget: "aws", awsRelease: dest, awsPublication: { url, primaryHostname: null,
        domainSetup: { phase: "certificate", routes: hostnames.map(hostname => ({ hostname, dnsCredentialId })) } },
    } });
    await repos.project.update(project.id, { activeDeploymentId: active.id });
    return active;
  }
  return { ctx, project, dnsCredentialId, records, create, site, url, liveWithPending };
}

it("publishes a mixed first release while a manual ACM proof is outstanding, then connects only the automatic hostname", async () => {
  const { ctx, project, dnsCredentialId, create, site, url } = await hostedDnsProject();
  const hostname = "manual.example.org", managed = "app.example.org";
  const proof = { hostname, name: "_proof." + hostname, value: "_value.acm-validations.aws" };
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  fake.aws.mockImplementation((r: AwsReleaseRequest) => r.publish(async () => ({ url, resource: "site", revision: r.deploymentId })));
  fake.domains.mockImplementation(async (_id, _domain, change) => {
    if (!change) return site;
    await change.validation.write(hostname, proof.name, proof.value);
    await change.validation.progress("ACM · PENDING_VALIDATION");
    await waiting;
    return change.withMutation(async () => {
      site.aliases = change.hostnames;
      return site;
    });
  });
  const { deployment_id: id } = await requestBuildAccess(ctx, {
    projectId: project.id, deployTarget: "aws", branch: "main", publicEndpoints: [],
    hostingDomains: [{ hostname }, { hostname: managed, dnsCredentialId }],
  });
  try {
    await vi.waitFor(async () => {
      expect(await repos.deployment.findById(id)).toMatchObject({ status: "ready", url });
      const { verification } = await hostingDomainOperations.getHostingDomains(ctx, project.id);
      expect(verification).toEqual({
        phase: "certificate", hostnames: [hostname, managed], replacementHostname: managed, validationRecords: [proof],
        events: expect.arrayContaining([expect.objectContaining({ message: expect.stringMatching(/validate domain ownership/) })]),
      });
    }, { timeout: 10000 });
    expect(create).not.toHaveBeenCalled();
  } finally { resume(); }
  await vi.waitFor(async () => {
    expect((await repos.deployment.findById(id))?.url).toBe("https://" + managed);
  }, { timeout: 8000 });
  expect(create.mock.calls.map(call => call[2].name)).toEqual([managed]);
  expect((await hostingDomainOperations.getHostingDomains(ctx, project.id)).verification).toBeUndefined();
}, 15000);

it("keeps a confirmed primary when a second hostname succeeds on retry", async () => {
  const { ctx, project, records, create, site, liveWithPending } = await hostedDnsProject();
  const host = "app.example.org", second = "docs.example.org";
  const active = await liveWithPending([host, second]);
  fake.domains.mockResolvedValue(site);
  records.mockImplementation(async (_auth, zoneId, filter) => filter?.name === second ? [{
    id: "occupied", name: second, zoneId, type: "A", content: "192.0.2.1", ttl: 300, proxied: false,
  }] : []);
  await verifyHostingDomains(project.id, active.id);
  expect(await hostingDomainOperations.getHostingDomains(ctx, project.id)).toMatchObject({
    primaryHostname: host, verification: { phase: "failed", hostnames: [second] },
  });
  records.mockResolvedValue([]);
  await hostingDomainOperations.retryHostingDomainVerification(ctx, project.id, { hostname: second });
  await vi.waitFor(async () => {
    expect((await repos.deployment.findById(active.id))?.meta).not.toHaveProperty("awsPublication.domainSetup");
  }, { timeout: 8000 });
  expect(create.mock.calls.map(call => call[2].name)).toEqual([host, second]);
  expect((await repos.deployment.findById(active.id))?.url).toBe("https://" + host);
});

it("rechecks CloudFront under the project lock before changing DNS", async () => {
  const { project, create, site, url, liveWithPending } = await hostedDnsProject();
  const active = await liveWithPending(["app.example.org"]);
  fake.domains.mockResolvedValueOnce(site).mockResolvedValue({ ...site, pending: true, revision: "two" });
  await verifyHostingDomains(project.id, active.id);
  expect(create).not.toHaveBeenCalled();
  expect(await repos.deployment.findById(active.id)).toMatchObject({
    url, status: "ready", meta: { awsPublication: { domainSetup: { phase: "failed" } } },
  });
});

it("recovers a lost worker without duplicating traffic writes when the old worker wakes up", async () => {
  const { project, create, site, liveWithPending, url, dnsCredentialId } = await hostedDnsProject();
  const hostname = "app.example.org";
  const active = await liveWithPending([hostname]);
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  fake.domains.mockImplementationOnce(async () => { await waiting; return site; }).mockResolvedValue(site);
  const worker = verifyHostingDomains(project.id, active.id);
  const pending = async () => (await repos.deployment.listPendingHostingDomainSetups()).some(row => row.id === active.id);
  try {
    await vi.waitFor(() => expect(fake.domains).toHaveBeenCalledTimes(1));
    expect(await pending()).toBe(false);
    await verifyHostingDomains(project.id, active.id);
    expect(fake.domains).toHaveBeenCalledTimes(1);
    // Simulate a missed heartbeat without sleeping through a lease or mocking AWS timers.
    await repos.deployment.updateHostingDomainSetup(active.id, project.id, project.organizationId, url, {
      phase: "certificate", routes: [{ hostname, dnsCredentialId }], lease: { owner: "interrupted", until: Date.now() - 1 },
    });
    expect(await pending()).toBe(true);
    await verifyHostingDomains(project.id, active.id);
    expect(create).toHaveBeenCalledTimes(1);
  } finally {
    resume();
    await worker;
  }
  expect(create).toHaveBeenCalledTimes(1);
  expect(await pending()).toBe(false);
  expect((await repos.deployment.findById(active.id))?.url).toBe("https://" + hostname);
});

it("stops in-flight certificate and DNS changes once project teardown starts", async () => {
  const { project, create, site, url, liveWithPending } = await hostedDnsProject();
  const active = await liveWithPending(["app.example.org"]);
  const request = vi.fn();
  fake.domains.mockImplementation(async (_id, _domain, change) => {
    if (!change) return { ...site, aliases: [] };
    await repos.project.update(project.id, { deletionInProgress: true });
    return change.withMutation(request);
  });
  await verifyHostingDomains(project.id, active.id);
  expect(fake.domains).toHaveBeenCalledTimes(2);
  expect(request).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  expect((await repos.deployment.findById(active.id))?.url).toBe(url);
});

it("leaves the shared CloudFront URL primary when only a dedicated service domain is connected", async () => {
  const host = "api.example.org";
  const { project, site, create, liveWithPending, url } = await hostedDnsProject({
    confirmed: true, services: {
      web: {target: "fargate", path: "/", port: 80},
      api: {target: "fargate", path: "/", port: 4000, hostnames: [host]},
    },
  });
  const active = await liveWithPending([host]);
  fake.domains.mockResolvedValue(site);
  await verifyHostingDomains(project.id, active.id);
  expect(create.mock.calls.map(call => call[2].name)).toEqual([host]);
  const result = await repos.deployment.findById(active.id);
  expect(result).toMatchObject({ url, meta: { awsPublication: { primaryHostname: null } } });
  expect(result?.meta).not.toHaveProperty("awsPublication.domainSetup");
});

it("adds a reviewed domain on an existing AWS project through the deployment verifier and can promote another alias", async () => {
  const { ctx, project, dnsCredentialId, records, create, site, url, liveWithPending } = await hostedDnsProject();
  const active = await liveWithPending([]);
  await repos.deployment.updateHostingDomainSetup(active.id, project.id, ctx.organizationId, url, null);
  const hostname = "app.example.org", second = "docs.example.org";
  const input = { hostname, revision: site.revision, dnsCredentialId };
  fake.domains.mockImplementation(async (_id, _domain, change) => {
    if (!change) return site;
    await change.validation.write(hostname, "_proof." + hostname, "_value.acm-validations.aws");
    return change.withMutation(async () => {
      site.aliases = [...change.hostnames, second];
      return site;
    });
  });
  const attach = (patch = {}) => hostingDomainOperations.attachHostingDomain(ctx, project.id, { ...input, ...patch });
  await expect(attach({ revision: "stale" })).rejects.toThrow(/changed/);
  await expect(attach({ dnsCredentialId: "foreign" })).rejects.toThrow();
  await expect(attach({ replacement: "f".repeat(64) })).rejects.toThrow();
  expect(create).not.toHaveBeenCalled();
  expect(await attach()).toMatchObject({ verification: { phase: "certificate", hostnames: [hostname] } });
  await vi.waitFor(async () => {
    expect((await repos.deployment.findById(active.id))?.url).toBe("https://" + hostname);
  }, { timeout: 10000 });
  expect(create.mock.calls.map(call => call[2].name)).toEqual(["_proof." + hostname, hostname]);
  expect(fake.aws).not.toHaveBeenCalled();
  const promote = (name: string) => hostingDomainOperations.setHostingPrimaryDomain(ctx, project.id, {
    hostname: name, revision: site.revision,
  });
  await expect(promote("unattached.example.org")).rejects.toThrow(/shared domain/);
  await expect(promote(second)).rejects.toThrow(/Point this domain/);
  records.mockResolvedValue([{ id: "new", name: second, type: "CNAME", content: site.domain, zoneId: "zone", ttl: 300 }]);
  expect(await promote(second)).toMatchObject({ primaryHostname: second });
  expect((await repos.deployment.findById(active.id))?.url).toBe("https://" + second);
  fake.domains.mockResolvedValue({ ...site, defaultAddressDisabled: true });
  await expect(promote(site.domain)).rejects.toThrow(/Enable/);
  fake.domains.mockResolvedValue(site);
  await promote(site.domain);
  expect((await repos.deployment.findById(active.id))?.url).toBe(url);
}, 30000);

it("defers removing the default until DNS succeeds and restores it without a rebuild", async () => {
  const { ctx, project, site, liveWithPending, create } = await hostedDnsProject();
  const hostname = "shop.example.org";
  const active = await liveWithPending([hostname]);
  const input = { hostname: site.domain, revision: site.revision };
  const changes: boolean[] = [];
  fake.domains.mockImplementation(async (_id, _url, change) => {
    if (change?.defaultAddress) {
      expect(create).toHaveBeenCalledTimes(1);
      site.defaultAddressDisabled = !change.defaultAddress.enabled;
      changes.push(change.defaultAddress.enabled);
    }
    return site;
  });
  const read = () => hostingDomainOperations.getHostingDomains(ctx, project.id);
  expect(await read()).toMatchObject({ verification: { replacementHostname: hostname } });
  expect(await hostingDomainOperations.detachHostingDomain(ctx, project.id, input)).toMatchObject({
    verification: { removeDefaultAfter: hostname },
  });
  expect(changes).toEqual([]);
  await verifyHostingDomains(project.id, active.id);
  await vi.waitFor(async () => {
    const result = await read();
    expect(result).toMatchObject({ defaultAddressDisabled: true, primaryHostname: hostname });
    expect(result.verification).toBeUndefined();
  }, { timeout: 8000 });
  await expect(hostingDomainOperations.detachHostingDomain(ctx, project.id, { ...input, hostname }))
    .rejects.toThrow("restore the default");
  await hostingDomainOperations.attachHostingDomain(ctx, project.id, input);
  await vi.waitFor(async () => {
    const result = await read();
    expect(result).toMatchObject({ defaultAddressDisabled: false, primaryHostname: hostname });
    expect(result.verification).toBeUndefined();
  }, { timeout: 8000 });
  expect(changes).toEqual([false, true]);
  expect((await repos.deployment.findById(active.id))?.url).toBe("https://" + hostname);
});

it("cancels a pending setup without deleting unrelated aliases or writing traffic DNS", async () => {
  const { ctx, project, site, liveWithPending, create } = await hostedDnsProject();
  const hostname = "pending.example.org";
  const active = await liveWithPending([hostname]);
  site.aliases = ["other.example.org"];
  fake.domains.mockResolvedValue(site);
  await hostingDomainOperations.detachHostingDomain(ctx, project.id, { hostname, revision: site.revision });
  await verifyHostingDomains(project.id, active.id);
  expect(create).not.toHaveBeenCalled();
  expect((await repos.deployment.findById(active.id))?.meta).not.toHaveProperty("awsPublication.domainSetup");
  expect(site.aliases).toEqual(["other.example.org"]);
});

it("keeps the default available after a failed DNS cutover and retries an existing alias without another edge update", async () => {
  const { ctx, project, site, liveWithPending, create, records } = await hostedDnsProject();
  const hostname = "retry.example.org";
  const active = await liveWithPending([hostname]);
  fake.domains.mockResolvedValue(site);
  records.mockRejectedValueOnce(new Error("Failed query: private params: credentials"));
  await hostingDomainOperations.detachHostingDomain(ctx, project.id, { hostname: site.domain, revision: site.revision });
  await verifyHostingDomains(project.id, active.id);
  const result = await hostingDomainOperations.getHostingDomains(ctx, project.id);
  expect(result).toMatchObject({ defaultAddressDisabled: false, verification: {
    phase: "failed", events: expect.arrayContaining([expect.objectContaining({ message: expect.stringMatching(/DNS records/) })]),
  } });
  expect(JSON.stringify(result)).not.toMatch(/credentials|Failed query|params:/);
  expect(create).not.toHaveBeenCalled();
  await hostingDomainOperations.retryHostingDomainVerification(ctx, project.id, { hostname });
  await vi.waitFor(async () => {
    expect((await repos.deployment.findById(active.id))?.url).toBe("https://" + hostname);
  }, { timeout: 8000 });
  expect(create).toHaveBeenCalledOnce();
  expect(fake.domains.mock.calls.every(args => !args[2])).toBe(true);
});
