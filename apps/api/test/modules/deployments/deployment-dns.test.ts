import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { db, repos, schema } from "@repo/db";
import { eq } from "drizzle-orm";
import { seedOrg, seedProject } from "../../helpers/seed";
import { buildBackgroundContext } from "@repo/platform/engine/lib/background-context";
import { requestBuildAccess, type DeploymentConfigSnapshot } from "@repo/platform/engine/modules/deployments/build.service";
import { onSuccess } from "@repo/platform/engine/modules/deployments/deployment-lifecycle";
import { getBuildSessionStatus } from "@repo/platform/engine/modules/deployments/build-status.service";
import { presentDeployment } from "@repo/platform/engine/modules/deployments/deployment.service";
import { cloudflareDnsProvider } from "@repo/platform/engine/modules/dns/providers/cloudflare.provider";
import { writeCredentialSecrets } from "@repo/platform/engine/modules/credentials/credential.service";
import { hostingDns, releaseHostingDns } from "@repo/platform/engine/modules/dns/hosting-domain-dns";
import { inspectDnsRoute } from "@repo/platform/engine/modules/dns/route-review";

const { preflight, kickoff, serverHost } = vi.hoisted(() => ({
  preflight: vi.fn(), kickoff: vi.fn(), serverHost: vi.fn(),
}));
vi.mock("@repo/platform/engine/modules/deployments/preflight", async original => ({
  ...await original<object>(), runPreflightChecks: preflight,
}));
vi.mock("@repo/platform/engine/modules/deployments/build-pipeline", () => ({
  kickoffBuild: kickoff,
  resolveServicePipelineMode: async () => ({ useServicePipeline: false, servicePreflightServices: [] }),
}));
vi.mock("@repo/platform/engine/lib/platform-config", () => ({
  platform: () => ({ target: "selfhosted" }),
}));
vi.mock("@repo/platform/engine/lib/server-target", async original => ({
  ...await original<object>(), localServerAddress: () => null, resolveInstancePublicIp: serverHost,
}));

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Unexpected network call"); }));
  serverHost.mockResolvedValue("198.51.100.77");
  preflight.mockResolvedValue({ ok: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function fixture() {
  const { organizationId, userId } = await seedOrg();
  const project = await seedProject(organizationId, {
    framework: "vite", gitProvider: "upload", outputDirectory: "dist", hasServer: false, hasBuild: true,
  });
  const ctx = buildBackgroundContext({ userId, organizationId });
  const hostname = project.id.replaceAll("_", "-") + ".example.org";
  const credentialId = "cf-" + organizationId;
  await db.insert(schema.credential).values({
    organizationId, id: credentialId, provider: "cloudflare", name: "Fixture DNS",
    secretsEnc: writeCredentialSecrets({ apiToken: "fixture-secret" }),
  });
  const findZone = vi.spyOn(cloudflareDnsProvider, "findZone").mockResolvedValue({
    id: "zone", name: "example.org", status: "active",
  });
  const records = vi.spyOn(cloudflareDnsProvider, "listRecords").mockResolvedValue([]);
  const upsert = vi.spyOn(cloudflareDnsProvider, "upsertRecord").mockImplementation(async (_c, zoneId, input) =>
    ({ ...input, zoneId, id: "new", proxied: false, ttl: 300 }));
  const deploy = (replacement?: string) => requestBuildAccess(ctx, {
    projectId: project.id,
    serviceDeploymentMode: "single", deployTarget: "local",
    publicEndpoints: [{ domainType: "custom", customDomain: hostname, port: 80 }],
    routingDns: [{ hostname, credentialId, replacement }],
  });
  return { ctx, project, organizationId, hostname, credentialId, findZone, records, upsert, deploy };
}

it.each(["preflight", "queue"])("keeps DNS untouched when %s rejects the deployment", async failure => {
  const f = await fixture();
  if (failure === "preflight") preflight.mockResolvedValueOnce({
    ok: false, checks: [{ label: "Fixture", message: "preflight blocked", status: "fail" }],
  });
  else vi.spyOn(repos.deployment, "create").mockResolvedValueOnce(undefined);
  await expect(f.deploy()).rejects.toThrow(failure === "preflight" ? "preflight blocked" : "already in progress");
  expect(f.upsert).not.toHaveBeenCalled();
  expect(kickoff).not.toHaveBeenCalled();
});

it.each(["ready", "cancelled", "route failed", "authority revoked", "hostname changed", "record changed", "target changed", "credential rotated"])(
  "rechecks the saved DNS review at publication (%s)", async state => {
    const f = await fixture();
    const previous = {
      id: "old", type: "A" as const, name: f.hostname, content: "192.0.2.7",
      zoneId: "zone", ttl: 300, proxied: false,
    };
    f.records.mockResolvedValue([previous]);
    const { replacement } = await inspectDnsRoute(f.organizationId, f.credentialId, f.hostname, "A");
    const { deployment_id: id } = await f.deploy(replacement);
    expect(kickoff).toHaveBeenCalledTimes(1);
    expect(f.upsert).not.toHaveBeenCalled();
    const dep = (await repos.deployment.findById(id))!;
    const session = (await repos.deployment.findBuildSessionByDeploymentId(id))!;
    const meta = dep.meta as DeploymentConfigSnapshot;
    expect(meta.routingDnsPlan).toMatchObject({ deploymentId: id, projectId: f.project.id,
      routes: [{ hostname: f.hostname, replacement, review: { credentialId: f.credentialId, zoneId: "zone" } }] });
    expect(JSON.stringify(meta)).not.toContain("fixture-secret");
    expect(presentDeployment(dep).meta).not.toHaveProperty("routingDnsPlan");
    const raw = await db.query.deployment.findFirst({ where: eq(schema.deployment.id, id) });
    expect(raw?.meta).toMatchObject({ routingDnsPlan: expect.stringMatching(/^openship:config:/) });
    if (state === "cancelled") await repos.deployment.cancelInFlight(id);
    if (state === "authority revoked") await db.update(schema.member)
      .set({ role: "member" }).where(eq(schema.member.organizationId, f.organizationId));
    if (state === "hostname changed") await db.delete(schema.domain).where(eq(schema.domain.hostname, f.hostname));
    if (state === "record changed") f.records.mockResolvedValue([{ ...previous, id: "someone-else" }]);
    if (state === "target changed") serverHost.mockResolvedValue("192.0.2.123");
    if (state === "credential rotated") await db.update(schema.credential)
      .set({ secretsEnc: writeCredentialSecrets({ apiToken: "changed" }) }).where(eq(schema.credential.id, f.credentialId));
    const logger = { log: vi.fn() };
    await onSuccess({ dep, project: f.project, buildSessionId: session.id, logger, persistLogs: () => [], provisioned: {} }, {
      durationMs: 100, routedHostnames: state === "route failed" ? [] : [f.hostname],
    });
    const finished = (await repos.deployment.findById(id))!;
    expect(finished.status).toBe(state === "cancelled" ? "cancelled" : "ready");
    if (state !== "cancelled") expect(finished.meta).not.toHaveProperty("routingDnsPlan");
    if (state === "ready") {
      expect(finished.meta).not.toHaveProperty("routingDnsWarning");
      expect(f.upsert).toHaveBeenCalledExactlyOnceWith({ apiToken: "fixture-secret" }, "zone",
        { name: f.hostname, type: "A", content: "198.51.100.77", ttl: 300 }, expect.any(String));
    } else {
      expect(f.upsert).not.toHaveBeenCalled();
      if (state !== "cancelled") {
        expect(finished.meta).toMatchObject({ routingDnsWarning: expect.stringContaining("DNS setup needs attention") });
        expect((await getBuildSessionStatus(id)).warningMessage).toContain("DNS setup needs attention");
        expect(logger.log).toHaveBeenCalledWith(expect.stringContaining("DNS setup needs attention"), "warn");
      }
    }
  },
);

it("retains exact hosted DNS ownership through overlapping account changes and clears it with the project", async () => {
  const f = await fixture();
  const site = { domain: "fixture.cloudfront.net", pending: false };
  const create = vi.spyOn(cloudflareDnsProvider, "createRecord").mockImplementation(async (_c, zoneId, input) =>
    ({ ...input, zoneId, id: "the-record", proxied: false, ttl: 300 }));
  await hostingDns(f.organizationId, f.project.id, site, f.hostname, true, false, f.credentialId);
  expect(await repos.domain.usesHostedDnsCredential(f.organizationId, f.credentialId)).toBe(true);
  const [owner] = await repos.domain.listHostedDnsRecords(f.organizationId, f.project.id);
  expect(owner).toMatchObject({ credentialId: f.credentialId, zoneId: "zone", recordId: "the-record" });
  const other = await seedOrg();
  await expect(repos.domain.saveHostedDnsRecord({ ...owner, organizationId: other.organizationId })).rejects.toThrow();
  await db.insert(schema.credential).values({
    organizationId: f.organizationId, id: "other-" + f.organizationId, provider: "cloudflare", name: "Other",
    secretsEnc: writeCredentialSecrets({ apiToken: "other" }), createdAt: new Date(0),
  });
  f.findZone.mockImplementation(async (cred, name, zoneId) =>
    cred.apiToken === "fixture-secret" && name === "example.org" && zoneId === "zone"
      ? { id: "zone", name, status: "pending" }
      : { id: "child", name: f.hostname, status: "active" });
  const issued = await create.mock.results[0].value;
  f.records.mockResolvedValue([issued, { ...issued, id: "recreated" }]);
  const remove = vi.spyOn(cloudflareDnsProvider, "deleteRecord").mockResolvedValue(undefined);
  await releaseHostingDns(f.organizationId, f.project.id, site.domain, [f.hostname]);
  expect(remove).toHaveBeenCalledExactlyOnceWith({ apiToken: "fixture-secret" }, "zone", "the-record");
  await repos.project.deleteHard(f.project.id);
  expect(await repos.domain.usesHostedDnsCredential(f.organizationId, f.credentialId)).toBe(false);
});
