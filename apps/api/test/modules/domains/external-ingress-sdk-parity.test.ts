import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { repos, seedOwner } from "../jobs/_harness";
import { seedProject } from "../../helpers/seed";
import { createShip } from "@repo/sdk/native";
import { OpenshipClient } from "@repo/sdk/client";
import { assertProjectRoutingTarget } from "@repo/platform/engine/modules/projects/project-routing-capabilities";
import { getPlatformKernel } from "@repo/platform/engine/lib/platform";
import { domainRoutes } from "../../../src/modules/domains/domain.routes";
import { projectRoutes } from "../../../src/modules/projects/project.routes";
import { healthRoutes } from "../../../src/modules/health/health.routes";
import { handleApiError } from "../../../src/middleware/error-handler";

const external = vi.hoisted(() => ({ dns: vi.fn(), certificate: vi.fn(), installCert: vi.fn(async () => ({ verified: true })) }));
vi.mock("@repo/platform/engine/lib/platform-config", async (original) => ({
  ...(await original<object>()),
  platform: () => ({ target: "local", ssl: { installCert: external.installCert } }),
}));
vi.mock("@repo/platform/engine/lib/dns-resolver", async (original) => ({
  ...(await original<object>()),
  resolveRecords: external.dns,
}));
vi.mock("@repo/platform/engine/lib/domain-ssl", async (original) => ({
  ...(await original<object>()),
  provisionDomainCertForVerify: external.certificate,
}));
const app = new Hono()
  .onError(handleApiError)
  .route("/api/health", healthRoutes)
  .route("/api/projects", projectRoutes)
  .route("/api/domains", domainRoutes);

// The existing self-hosted reverse-proxy mode is the answer to #706. Exercise
// the real shared operation and persisted ownership through both transports.
describe("self-hosted external ingress (#706)", () => {
  it("verifies an operator-owned private hostname without public DNS or local ACME", async () => {
    const owner = await seedOwner();
    const project = await seedProject(owner.orgId);
    const user = (await repos.user.findById(owner.userId))!;
    const ship = createShip({
      platform: getPlatformKernel(),
      identity: {
        resolve: async () => ({
          user: { id: user.id, email: user.email, name: user.name },
          sessionId: "external-ingress-test",
        }),
      },
    });
    const native = await ship.scope({ identity: "verified", organizationId: owner.orgId });
    const remote = new OpenshipClient({
      baseUrl: "http://openship.test",
      token: owner.token,
      organizationId: owner.orgId,
      fetch: ((url, init) => app.request(url as string, init)) as typeof fetch,
    });
    for (const [index, client] of [native, remote].entries()) {
      const domain = await repos.domain.create({
        projectId: project.id,
        hostname: `private-${index}-${project.id}.invalid`,
        domainType: "custom",
        externalIngress: true,
      });
      expect(await client.domains.records(domain.id)).toEqual({ mode: "external", records: [] });
      expect(await client.domains.verify(domain.id)).toMatchObject({
        verified: true,
        sslStatus: "external",
      });
      expect(await repos.domain.findById(domain.id)).toMatchObject({
        verified: true,
        sslStatus: "external",
      });
    }
    expect(external.dns).not.toHaveBeenCalled();
    expect(external.certificate).not.toHaveBeenCalled();
  });

  async function originFixture(hostname: string, externalIngress: boolean) {
    const owner = await seedOwner();
    const project = await seedProject(owner.orgId);
    const domain = await repos.domain.create({
      projectId: project.id, hostname, domainType: "custom", externalIngress, verified: true, status: "active",
    });
    const client = new OpenshipClient({
      baseUrl: "http://openship.test", token: owner.token, organizationId: owner.orgId,
      fetch: ((url, init) => app.request(url as string, init)) as typeof fetch,
    });
    const handoff = () => client.domains.create(project.id, { hostname, externalIngress: true, operatorManagedOrigin: true });
    return { client, project, domain, handoff };
  }

  it("will not transfer an origin that requires Cloudflare even without a password", async () => {
    const hostname = "proxied.example.test";
    const { client, project, handoff } = await originFixture(hostname, false);
    await client.projects.changeRouteProtection(project.id, { hostname, action: "cloudflare", cloudflareOnly: true });
    await expect(handoff()).rejects.toThrow(/Cloudflare/);
    await client.projects.changeRouteProtection(project.id, { hostname, action: "cloudflare", cloudflareOnly: false });
    await handoff();
  });

  it("requires unlocking a protected hostname before handing it to another proxy", async () => {
    const hostname = "protected.example.test";
    const { client, project, domain, handoff } = await originFixture(hostname, false);
    await client.projects.changeRouteProtection(project.id, {
      hostname, action: "protect", password: "test-browser-password",
    });
    const [policy] = await repos.routeProtection.list(project.id);
    await repos.routeProtection.markApplied(project.id, hostname, policy.revision);
    await expect(client.domains.create(project.id, { hostname, externalIngress: true }))
      .rejects.toThrow(/password protection/i);
    await expect(handoff()).rejects.toThrow(/password protection/i);
    expect(await repos.domain.findById(domain.id)).toMatchObject({ externalIngress: false, operatorManagedOrigin: false });
    await client.projects.changeRouteProtection(project.id, { hostname, action: "unlock" });
    await handoff();
    expect((await repos.domain.findById(domain.id))?.operatorManagedOrigin).toBe(true);
  });

  it("checks ownership again if an upload queues behind a handoff", async () => {
    const { client, domain, handoff } = await originFixture("queued.example.test", true);
    const lookup = repos.domain.findByHostname.bind(repos.domain);
    // Switch owners after the authenticated domain read but before SSL takes its lock.
    const spy = vi.spyOn(repos.domain, "findByHostname").mockImplementationOnce(async host => {
      await handoff();
      return lookup(host);
    });
    external.installCert.mockClear();
    try {
      await expect(client.domains.uploadCert(domain.id, { certPem: "fixture", keyPem: "fixture" }))
        .rejects.toThrow(/own origin/i);
    } finally {
      spy.mockRestore();
    }
    expect(external.installCert).not.toHaveBeenCalled();
    expect(await repos.domain.findById(domain.id)).toMatchObject({ operatorManagedOrigin: true, manualSsl: false });
  });

  it("keeps manual origin certificates available when OpenShip manages the local route", async () => {
    const { client, domain, handoff } = await originFixture("manual.example.test", true);
    await client.domains.uploadCert(domain.id, { certPem: "fixture", keyPem: "fixture" });
    await expect(handoff()).rejects.toThrow(/certificate/);
    expect(await repos.domain.findById(domain.id)).toMatchObject({ operatorManagedOrigin: false, manualSsl: true });
  });

  it("hands off an existing hostname without clearing another hostname's alert (#2018)", async () => {
    const owner = await seedOwner();
    const project = await seedProject(owner.orgId);
    const hostname = "query.example.com";
    const domain = await repos.domain.create({
      projectId: project.id, hostname, domainType: "custom", externalIngress: true,
      verified: true, sslStatus: "external", status: "active",
    });
    expect(domain.operatorManagedOrigin).toBe(false);
    const failure = (host: string) => `[route-apply] registerRoute ${host} failed (non-fatal): Permission denied`;
    const other = failure("api.example.com");
    const deployment = (await repos.deployment.create({
      projectId: project.id, organizationId: owner.orgId, branch: "main", status: "ready",
      meta: { deployTarget: "local", edgeUnsynced: true, deployWarning: [failure(hostname), other].join("\n") },
    }))!;
    await repos.project.setActiveDeployment(project.id, deployment.id);
    const client = new OpenshipClient({
      baseUrl: "http://openship.test", token: owner.token, organizationId: owner.orgId,
      fetch: ((url, init) => app.request(url as string, init)) as typeof fetch,
    });
    const input = { hostname, externalIngress: true };
    await client.domains.create(project.id, { ...input, operatorManagedOrigin: true });
    expect(await repos.domain.findById(domain.id)).toMatchObject({
      operatorManagedOrigin: true, verified: true, sslStatus: "external",
    });
    expect((await repos.deployment.findById(deployment.id))?.meta).toMatchObject({
      deployTarget: "local", edgeUnsynced: true, deployWarning: other,
    });
    await expect(assertProjectRoutingTarget(project, "server")).resolves.toBeUndefined();
    for (const target of ["cloud", "cluster", "aws", "cloudflare"] as const) {
      await expect(assertProjectRoutingTarget(project, target)).rejects.toMatchObject({ code: "OPERATOR_ORIGIN_UNSUPPORTED" });
    }
    await client.domains.create(project.id, { ...input, operatorManagedOrigin: false });
    await expect(assertProjectRoutingTarget(project, "cloud")).resolves.toBeUndefined();
    expect(await repos.domain.findById(domain.id)).toMatchObject({ operatorManagedOrigin: false, externalIngress: true });
  });

  it("does not let another organization verify the private domain", async () => {
    const owner = await seedOwner(),
      other = await seedOwner();
    const project = await seedProject(owner.orgId);
    const domain = await repos.domain.create({
      projectId: project.id,
      hostname: `foreign-${project.id}.invalid`,
      domainType: "custom",
      externalIngress: true,
    });
    const response = await app.request(`/api/domains/${domain.id}/verify`, {
      method: "POST",
      headers: { authorization: `Bearer ${other.token}`, "x-organization-id": other.orgId },
    });
    expect(response.status).toBe(404);
    expect((await repos.domain.findById(domain.id))?.verified).toBe(false);
  });
});
