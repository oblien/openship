import "../mail/_setup-env";
import { beforeEach, describe, expect, it, vi } from "vitest";

const domainRepo = vi.hoisted(() => ({
  findById: vi.fn(),
  findByHostnameForProject: vi.fn(),
  recordVerifyFailure: vi.fn(),
  recordUnconfirmedDns: vi.fn(),
  listByProject: vi.fn(),
  markVerifiedActive: vi.fn(),
}));

const projectRepo = vi.hoisted(() => ({
  findById: vi.fn(),
}));

const serverTarget = vi.hoisted(() => ({
  findLocal: vi.fn(),
  withExecutor: vi.fn(),
}));

const cloud = vi.hoisted(() => ({
  enabled: false, inspectHostname: vi.fn(), getClient: vi.fn(), verify: vi.fn(), workspaceForServer: vi.fn(),
  findDeployment: vi.fn(), authorize: vi.fn(), requireAdmin: vi.fn(),
}));
const edge = vi.hoisted(() => ({
  resolveRecords: vi.fn(), verifyCert: vi.fn(), issueCert: vi.fn(),
  resolveServer: vi.fn(), probeReachable: vi.fn(),
}));
vi.mock("@repo/platform/engine/lib/cloud-route.service", () => ({ inspectCloudProjectHostname: cloud.inspectHostname }));
vi.mock("@repo/platform/engine/lib/dns-resolver", async (original) => ({
  ...(await original<typeof import("@repo/platform/engine/lib/dns-resolver")>()),
  resolveRecords: edge.resolveRecords,
}));
vi.mock("@repo/platform/engine/lib/domain-ssl", async (original) => ({
  ...(await original<typeof import("@repo/platform/engine/lib/domain-ssl")>()),
  verifyExistingCert: edge.verifyCert, provisionDomainCertForVerify: edge.issueCert,
}));
vi.mock("@repo/platform/engine/lib/ssh-manager", async (original) => ({
  ...(await original<typeof import("@repo/platform/engine/lib/ssh-manager")>()),
  sshManager: { diagnoseReachability: async (id: string) => ({ reachable: await edge.probeReachable(id) }), withExecutor: serverTarget.withExecutor },
}));
vi.mock("@repo/platform/engine/lib/cloud-workspace-scope", () => ({
  workspaceForServer: cloud.workspaceForServer,
  requireCloudWorkspace: vi.fn(async (_org, id) => ({ id })),
}));
vi.mock("@repo/platform/engine/lib/audit-emitter", () => ({
  audit: { recordAsync: vi.fn() },
  operationAuditContext: (ctx: unknown) => ctx,
}));
vi.mock("@repo/platform/engine/lib/authorization", () => ({
  authorization: { authorize: cloud.authorize },
}));
vi.mock("@repo/platform/engine/lib/execution-authority", () => ({
  captureExecutionAuthority: async (ctx: object) => ctx,
  resolveExecutionAuthority: async (ctx: object) => ctx,
}));
vi.mock("@repo/platform/engine/lib/organization-authorization", () => ({
  requireOrganizationAdmin: cloud.requireAdmin,
}));
vi.mock("@repo/platform/engine/lib/openship-cloud", () => ({ getNamespaceClient: cloud.getClient }));

vi.mock("@repo/db", () => ({
  runOutsideAdvisoryLock: <T>(run: () => T) => run(),
  withAdvisoryLock: async <T>(_key: string, run: () => Promise<T>) => run(),
  repos: {
    domain: domainRepo, project: projectRepo, deployment: { findById: cloud.findDeployment },
    server: { getInOrganization: edge.resolveServer, findLocal: serverTarget.findLocal },
    ingress: { forDomain: vi.fn().mockResolvedValue(null) },
    job: { findByKey: vi.fn().mockResolvedValue(null) },
  },
}));

vi.mock("../../../src/lib/controller-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/lib/controller-helpers")>();
  return { ...actual, platform: () => ({ target: cloud.enabled ? "cloud" : "local", runtime: {} }) };
});

vi.mock("@repo/platform/engine/lib/server-target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@repo/platform/engine/lib/server-target")>()),
  resolveInstancePublicIp: vi.fn().mockResolvedValue(null),
}));

// Capture what the domain layer hands the DNS primitives — the mapping (which
// hostname, which records) is the whole contract this file guards. The primitives
// themselves are covered in dns-credential.service.test.ts.
const planRecords = vi.fn().mockResolvedValue({ status: "none", records: [] });
const dnsLookup = vi.hoisted(() => vi.fn());
const provisionRecords = vi.fn().mockResolvedValue({ provisioned: true, records: [] });
vi.mock("@repo/platform/engine/modules/dns/dns-credential.service", () => ({
  resolveDnsManager: dnsLookup,
  planRecords: (...args: unknown[]) => planRecords(...args),
  reviewDeploymentRecords: (...args: unknown[]) => planRecords(...args),
  applyReviewedPlan: (...args: unknown[]) => provisionRecords(...args),
  applyReviewedRecords: (...args: unknown[]) => provisionRecords(...args),
  releaseRecords: vi.fn().mockResolvedValue({ deleted: 0 }),
}));

import { inspectDnsRoute } from "@repo/platform/engine/modules/dns/route-review";
import { reviewDeploymentDns, applyDeploymentDns } from "@repo/platform/engine/modules/deployments/deployment-dns";
import {
  applyDomainDns,
  getDomainRecords,
  planDomainDns,
  previewRecords,
  verifyDomain,
} from "@repo/platform/engine/modules/domains/domain.service";
import { verifyProjectRoutingDomains } from "@repo/platform/engine/modules/domains/domain.operations";
import { generateToken } from "@repo/platform/engine/lib/domain-token";

const ctx = { organizationId: "org_123", userId: "user_123" } as any;

const project = { id: "proj_123", organizationId: "org_123" };

const domain = {
  id: "dom_1",
  projectId: project.id,
  serviceId: null,
  hostname: "example.com",
  verificationToken: "verify-1",
  externalIngress: false,
  isPrimary: true,
  verified: false,
  status: "pending",
  domainType: "custom",
};

describe("domain DNS plan/apply mapping", () => {
  const local = { id: "server_local", purpose: "deployment", isLocal: true, sshHost: "203.0.113.10" };
  const remote = { id: "server_new", purpose: "deployment", isLocal: false, sshHost: "198.51.100.42" };
  const ipv6 = "2606:4700:100::8";

  function enableIpv6() {
    serverTarget.withExecutor.mockImplementation(async (_id, run) =>
      run({ exec: async () => "2: eth0 inet6 " + ipv6 + "/64 scope global permanent" }));
  }

  beforeEach(() => {
    cloud.enabled = false;
    domainRepo.findById.mockReset();
    domainRepo.findById.mockResolvedValue(domain);
    projectRepo.findById.mockReset();
    projectRepo.findById.mockResolvedValue(project);
    serverTarget.findLocal.mockReset().mockResolvedValue(local);
    edge.resolveServer.mockReset().mockResolvedValue(remote);
    serverTarget.withExecutor.mockReset().mockResolvedValue(null);
    cloud.findDeployment.mockReset();
    planRecords.mockClear();
    provisionRecords.mockClear();
  });

  async function publish(plan: Awaited<ReturnType<typeof reviewDeploymentDns>>) {
    projectRepo.findById.mockResolvedValue({ ...project, serverId: "selected-server", activeDeploymentId: plan.deploymentId });
    cloud.findDeployment.mockResolvedValue({
      id: plan.deploymentId, organizationId: project.organizationId, projectId: project.id,
      status: "ready", meta: { serverId: "selected-server" },
    });
    return applyDeploymentDns(ctx.organizationId, project.id, plan.deploymentId, plan, [domain.hostname]);
  }

  it.each(["create", "adopt"])("auto DNS pins the chosen connection and handles %s on the selected server", async action => {
    domainRepo.findByHostnameForProject.mockResolvedValue(domain);
    const hostname = domain.hostname;
    dnsLookup.mockResolvedValue({
      status: "matched",
      manager: {
        credentialId: "my-dns", credentials: {}, zone: { id: "zone", name: hostname },
        provider: { listRecords: vi.fn().mockResolvedValue([]) },
      },
    });
    planRecords.mockResolvedValueOnce({
      status: "matched", review: { credentialId: "my-dns" },
      records: [{ action, type: "A", name: hostname, desired: "198.51.100.42" }],
    });
    const request = reviewDeploymentDns(ctx, project as any, [{ hostname: domain.hostname, credentialId: "my-dns" }], "selected-server");
    if (action === "adopt") {
      await expect(request).rejects.toThrow("Review the existing DNS records");
      expect(provisionRecords).not.toHaveBeenCalled();
    } else {
      const plan = await request;
      expect(provisionRecords).not.toHaveBeenCalled();
      expect(planRecords).toHaveBeenCalledWith(ctx.organizationId, domain.hostname,
        [{ type: "A", name: domain.hostname, content: "198.51.100.42" }],
        "my-dns");
      await publish(plan);
      expect(provisionRecords.mock.calls[0].slice(-2)).toEqual([
        { credentialId: "my-dns" }, expect.objectContaining({ replacement: undefined }),
      ]);
    }
  });

  it("only adopts a self-hosted address matching the reviewed account, hostname and value", async () => {
    const record = { id: "record", type: "A", name: domain.hostname, content: "192.0.2.8", ttl: 300 };
    const provider = { name: "cloudflare", listRecords: vi.fn().mockResolvedValue([record]) };
    dnsLookup.mockResolvedValue({status:"matched", manager:{provider, credentials:{}, credentialId:"team", revision:"1", zone:{id:"zone",name:domain.hostname}}});
    const { replacement } = await inspectDnsRoute(ctx.organizationId, "team", domain.hostname, "A");
    domainRepo.findByHostnameForProject.mockResolvedValue(domain);
    const plan = { status:"matched", review: { credentialId: "team" }, records:[{type:"A", name:domain.hostname, action:"adopt", desired:"198.51.100.42", current:record.content}] };
    planRecords.mockResolvedValueOnce(plan).mockResolvedValueOnce(plan);
    const deploy = () => reviewDeploymentDns(ctx, project as any, [{hostname:domain.hostname, credentialId:"team", replacement}], "selected-server");
    provider.listRecords.mockResolvedValueOnce([{...record, content:"192.0.2.19"}]);
    await expect(deploy()).rejects.toMatchObject({code:"DNS_PLAN_STALE"});
    expect(provisionRecords).not.toHaveBeenCalled();
    const approved = await deploy();
    expect(provisionRecords).not.toHaveBeenCalled();
    await publish(approved);
    expect(provisionRecords.mock.calls[0].slice(-2)).toEqual([
      { credentialId: "team" }, expect.objectContaining({ replacement }),
    ]);
  });

  it("plans exactly this domain's own record — the apex A pointing at the box", async () => {
    const out = await planDomainDns(ctx, "dom_1");

    expect(planRecords).toHaveBeenCalledTimes(1);
    const [org, hostname, inputs] = planRecords.mock.calls[0] as [string, string, unknown[]];
    expect(org).toBe("org_123");
    expect(hostname).toBe("example.com");
    // Self-hosted apex: a single A record, no ownership TXT (verification is
    // ACME-driven), and never a sibling's name.
    expect(inputs).toEqual([{ type: "A", name: "example.com", content: "203.0.113.10" }]);
    // Read-only: apply's writer is not touched by a plan.
    expect(provisionRecords).not.toHaveBeenCalled();
    // The primitive's result passes straight through.
    expect(out).toEqual({ status: "none", records: [] });
  });

  it("applies the SAME inputs the plan previewed — one source of truth", async () => {
    await planDomainDns(ctx, "dom_1");
    await applyDomainDns(ctx, "dom_1", "review-1");

    const planned = (planRecords.mock.calls[0] as unknown[])[2];
    const applied = (provisionRecords.mock.calls[0] as unknown[])[2];
    expect(applied).toEqual(planned);
  });

  it("plans and applies the serving edge’s IPv6 address alongside IPv4", async () => {
    enableIpv6();
    await planDomainDns(ctx, "dom_1", "server_new");
    await applyDomainDns(ctx, "dom_1", "review-1", "server_new");
    expect(serverTarget.withExecutor).toHaveBeenCalledWith(remote.id, expect.any(Function));
    const records = [
      { type: "A", name: "example.com", content: "198.51.100.42" },
      { type: "AAAA", name: "example.com", content: "2606:4700:100::8" },
    ];
    expect((planRecords.mock.calls[0] as unknown[])[2]).toEqual(records);
    expect((provisionRecords.mock.calls[0] as unknown[])[2]).toEqual(records);
  });

  it("does not suggest an A record when the serving edge only has IPv6", async () => {
    serverTarget.findLocal.mockResolvedValue({ ...local, sshHost: ipv6 });
    enableIpv6();
    const { records } = await getDomainRecords(ctx, "dom_1");
    expect(records).toEqual([
      { type: "AAAA", host: "@", name: "example.com", value: "2606:4700:100::8" },
    ]);
  });

  it.each([
    ["local release without a server ID", "local", local],
    ["remote release with a different next target", "server", remote],
    ["remote draft without a deployment", null, remote],
  ] as const)("uses the same edge for preview, saved records, plan and apply on a %s", async (_, deployTarget, server) => {
    enableIpv6();
    const selected = {
      ...project, serverId: deployTarget ? "next-server" : remote.id,
      activeDeploymentId: deployTarget ? "release" : null,
    };
    projectRepo.findById.mockResolvedValue(selected);
    cloud.findDeployment.mockResolvedValue({
      id: "release", projectId: project.id, organizationId: ctx.organizationId,
      meta: { deployTarget, serverId: deployTarget === "server" ? remote.id : undefined },
    });
    const preview = await previewRecords(domain.hostname, ctx.organizationId, false, undefined, selected.id);
    expect(preview.records.map(r => r.value)).toEqual([server.sshHost, ipv6]);
    expect(await getDomainRecords(ctx, domain.id)).toEqual(preview);
    await planDomainDns(ctx, domain.id);
    await applyDomainDns(ctx, domain.id, "review-1");
    const inputs = [
      { type: "A", name: domain.hostname, content: server.sshHost },
      { type: "AAAA", name: domain.hostname, content: ipv6 },
    ];
    expect(planRecords).toHaveBeenCalledWith(ctx.organizationId, domain.hostname, inputs, { domainId: domain.id, userId: ctx.userId, serverId: undefined }, undefined);
    expect(provisionRecords).toHaveBeenCalledWith(ctx.organizationId, domain.hostname, inputs, { domainId: domain.id, userId: ctx.userId, serverId: undefined }, "review-1", undefined);
    expect(serverTarget.withExecutor.mock.calls.map(([id]) => id)).toEqual(Array(4).fill(server.id));
    if (server.isLocal) {
      expect(edge.resolveServer).not.toHaveBeenCalled();
    } else {
      expect(serverTarget.findLocal).not.toHaveBeenCalled();
      expect(edge.resolveServer.mock.calls.map(([id]) => id)).toEqual(Array(4).fill(remote.id));
    }
  });

  it("never guesses local or the next server for a missing active release", async () => {
    projectRepo.findById.mockResolvedValue({ ...project, activeDeploymentId: "missing", serverId: remote.id });
    await planDomainDns(ctx, domain.id);
    expect(planRecords).toHaveBeenCalledWith(ctx.organizationId, domain.hostname, [], { domainId: domain.id, userId: ctx.userId, serverId: undefined }, undefined);
    expect(serverTarget.findLocal).not.toHaveBeenCalled();
    expect(edge.resolveServer).not.toHaveBeenCalled();
    expect(serverTarget.withExecutor).not.toHaveBeenCalled();
  });

  it("never falls back to this machine for an unavailable remote server", async () => {
    edge.resolveServer.mockResolvedValue(null);
    await expect(applyDomainDns(ctx, domain.id, "review-1", "missing")).rejects.toMatchObject({ code: "SERVER_TARGET_UNAVAILABLE" });
    expect(serverTarget.findLocal).not.toHaveBeenCalled();
    expect(serverTarget.withExecutor).not.toHaveBeenCalled();
    expect(provisionRecords).not.toHaveBeenCalled();
  });

  it("uses the explicit pre-deploy server for records, plan and apply", async () => {
    const records = await getDomainRecords(ctx, "dom_1", "server_new");
    await planDomainDns(ctx, "dom_1", "server_new");
    await applyDomainDns(ctx, "dom_1", "review-1", "server_new");

    expect(edge.resolveServer).toHaveBeenCalledTimes(3);
    expect(edge.resolveServer).toHaveBeenCalledWith("server_new", "org_123");
    expect(records.records).toEqual([
      { type: "A", host: "@", name: "example.com", value: "198.51.100.42" },
    ]);
    expect((planRecords.mock.calls[0] as unknown[])[2]).toEqual([
      { type: "A", name: "example.com", content: "198.51.100.42" },
    ]);
    expect((provisionRecords.mock.calls[0] as unknown[])[2]).toEqual([
      { type: "A", name: "example.com", content: "198.51.100.42" },
    ]);
  });

  it("drops a record whose target is unknown rather than planning an empty write", async () => {
    // No resolvable server IP → buildRecords emits value "" for the A record;
    // desiredDnsInputs must filter it out, leaving nothing to plan.
    serverTarget.findLocal.mockResolvedValue(null);

    await planDomainDns(ctx, "dom_1");

    const inputs = (planRecords.mock.calls[0] as unknown[])[2];
    expect(inputs).toEqual([]);
  });
});

describe("managed Cloud domain records", () => {
  const parentProof = { host: "_opsh.example.com", value: "verify=workspace-proof" };
  const route = { host: "www.example.com", target: "edge.example.com" };

  beforeEach(() => {
    cloud.enabled = true;
    cloud.getClient.mockReset().mockResolvedValue({ client: { domain: { verify: cloud.verify } } });
    cloud.verify.mockReset();
    cloud.authorize.mockReset().mockResolvedValue(ctx);
    cloud.requireAdmin.mockReset().mockResolvedValue(undefined);
    cloud.workspaceForServer.mockReset();
    cloud.findDeployment.mockReset();
    domainRepo.listByProject.mockResolvedValue([]);
    domainRepo.findById.mockResolvedValue({ ...domain, hostname: "www.example.com" });
    projectRepo.findById.mockResolvedValue({ ...project, workspaceId: "workspace-1" });
    planRecords.mockClear();
    provisionRecords.mockClear();
  });

  it("shows and appends the exact parent TXT through the same plan and apply", async () => {
    cloud.verify.mockResolvedValue({
      verified: false, cname: true, ownership: false,
      required_records: { cname: route, txt: parentProof },
    });
    const { records } = await getDomainRecords(ctx, domain.id);
    expect(records).toEqual([expect.objectContaining({
      type: "TXT", host: "_opsh", name: "_opsh.example.com", value: parentProof.value,
    })]);
    await planDomainDns(ctx, domain.id);
    await applyDomainDns(ctx, domain.id, "review-1");
    const inputs = [{ type: "TXT", name: parentProof.host, content: parentProof.value, append: true }];
    expect(planRecords).toHaveBeenCalledWith(
      ctx.organizationId,
      "www.example.com",
      inputs,
      expect.objectContaining({ userId: ctx.userId, domainId: domain.id }),
      undefined,
    );
    expect(provisionRecords).toHaveBeenCalledWith(
      ctx.organizationId,
      "www.example.com",
      inputs,
      expect.objectContaining({ userId: ctx.userId, domainId: domain.id }),
      "review-1",
      undefined,
    );
    expect(cloud.getClient).toHaveBeenCalledWith(ctx.organizationId, "workspace-1");
    expect(cloud.verify).toHaveBeenCalledWith({ domain: "www.example.com" });
    expect(cloud.authorize).toHaveBeenCalledWith(expect.objectContaining({ scopeMode: "fixed" }), {
      resourceType: "settings", resourceId: "*", action: "admin",
    });
    expect(cloud.requireAdmin).toHaveBeenCalledWith(ctx);
  });

  it.each(["scope", "role"])(
    "blocks a zone proof write if the DNS %s check fails",
    async (deniedBy) => {
      cloud.verify.mockResolvedValue({
        verified: false,
        cname: true,
        ownership: false,
        required_records: { cname: route, txt: parentProof },
      });
      (deniedBy === "scope" ? cloud.authorize : cloud.requireAdmin).mockRejectedValueOnce(
        Object.assign(new Error("Requires DNS administration"), { statusCode: 403 }),
      );
      // DNS instructions are still available for manual setup.
      expect((await getDomainRecords(ctx, domain.id)).records).toHaveLength(1);
      await expect(applyDomainDns(ctx, domain.id, "review-1")).rejects.toMatchObject({
        statusCode: 403,
      });
      expect(provisionRecords).not.toHaveBeenCalled();
    },
  );

  it("resolves a legacy project's managed server before showing a proof", async () => {
    projectRepo.findById.mockResolvedValue({ ...project, workspaceId: null, serverId: "legacy-server" });
    cloud.workspaceForServer.mockResolvedValue({ workspace: { id: "legacy-workspace" } });
    cloud.verify.mockResolvedValue({
      verified: false, cname: true, ownership: false, required_records: { cname: route, txt: parentProof },
    });
    expect((await getDomainRecords(ctx, domain.id)).records).toMatchObject([{ name: parentProof.host }]);
    expect(cloud.workspaceForServer).toHaveBeenCalledWith(ctx.organizationId, "legacy-server");
    expect(cloud.getClient).toHaveBeenCalledWith(ctx.organizationId, "legacy-workspace");
  });

  it("uses an owned active release's managed server for older project records", async () => {
    projectRepo.findById.mockResolvedValue({ ...project, workspaceId: null, activeDeploymentId: "dep-live" });
    cloud.findDeployment.mockResolvedValue({
      id: "dep-live", projectId: project.id, organizationId: ctx.organizationId,
      meta: { deployTarget: "cloud", serverId: "legacy-server" },
    });
    cloud.workspaceForServer.mockResolvedValue({ workspace: { id: "legacy-workspace" } });
    cloud.verify.mockResolvedValue({ verified: true, cname: true, ownership: true });
    expect(await verifyDomain(ctx, domain.id, { deferSsl: true })).toMatchObject({ verified: true });
    expect(cloud.getClient).toHaveBeenCalledWith(ctx.organizationId, "legacy-workspace");
  });

  it("asks for a managed server when the project has no authoritative target", async () => {
    projectRepo.findById.mockResolvedValue({ ...project, workspaceId: null });
    await expect(getDomainRecords(ctx, domain.id)).rejects.toMatchObject({ code: "CLOUD_DOMAIN_SERVER_REQUIRED" });
    await expect(applyDomainDns(ctx, domain.id, "review-1")).rejects.toMatchObject({
      code: "CLOUD_DOMAIN_SERVER_REQUIRED",
    });
    expect(cloud.getClient).not.toHaveBeenCalled();
    expect(provisionRecords).not.toHaveBeenCalled();
  });

  it("omits the TXT prompt and still requires routing for a sibling", async () => {
    cloud.verify.mockResolvedValue({
      verified: false, cname: false, ownership: true,
      required_records: { cname: route, txt: parentProof },
    });
    expect((await getDomainRecords(ctx, domain.id)).records).toEqual([
      { type: "CNAME", host: "www", name: "www.example.com", value: route.target },
    ]);
    await applyDomainDns(ctx, domain.id, "review-1");
    expect(cloud.authorize).not.toHaveBeenCalled();
    expect(cloud.requireAdmin).not.toHaveBeenCalled();
    expect(provisionRecords).toHaveBeenCalledWith(
      ctx.organizationId,
      "www.example.com",
      [{ type: "CNAME", name: "www.example.com", content: route.target }],
      expect.objectContaining({ userId: ctx.userId, domainId: domain.id }),
      "review-1",
      undefined,
    );
    domainRepo.recordVerifyFailure.mockResolvedValueOnce(1);
    expect(await verifyDomain(ctx, domain.id)).toMatchObject({
      verified: false, cnameVerified: false, txtVerified: true,
      message: "Add CNAME www.example.com → edge.example.com to verify www.example.com.",
    });
  });

  describe("an existing project behind a DNS proxy", () => {
    beforeEach(() => {
      vi.clearAllMocks();
      projectRepo.findById.mockResolvedValue({ ...project, workspaceId: "workspace-1", activeDeploymentId: "dep-live" });
      cloud.findDeployment.mockResolvedValue({ id: "dep-live", projectId: project.id, organizationId: ctx.organizationId,
        meta: { deployTarget: "cloud", managedWorkspaceId: "workspace-1" } });
      cloud.verify.mockResolvedValue({ verified: false, cname: false, ownership: true, required_records: { cname: route } });
      cloud.inspectHostname.mockReset().mockResolvedValue({ verified: true, expiresAt: "2030-01-01T00:00:00Z", issuer: "Test CA" });
    });

    const behindProxy = {
      verified: false, cname: false, ownership: true, required_records: { cname: route },
      records: { A: ["192.0.2.1"], AAAA: [], CNAME: [] },
    };

    it("shows a live project certificate without granting verification for a hidden target", async () => {
      cloud.verify.mockResolvedValueOnce(behindProxy);
      planRecords.mockResolvedValueOnce({ status: "none", records: [] });
      domainRepo.recordUnconfirmedDns.mockResolvedValueOnce(2);
      expect(await verifyDomain(ctx, domain.id)).toMatchObject({
        verified: false, cnameVerified: false, txtVerified: true, dnsTargetUnconfirmed: true,
        sslStatus: "active", attempts: 2,
      });
      expect(domainRepo.recordUnconfirmedDns).toHaveBeenCalledWith(domain.id, expect.objectContaining({
        projectId: project.id, hostname: route.host, deploymentId: "dep-live",
        issuer: "Test CA", expiresAt: new Date("2030-01-01T00:00:00Z"),
      }));
      expect(domainRepo.recordVerifyFailure).not.toHaveBeenCalled();
      expect(domainRepo.markVerifiedActive).not.toHaveBeenCalled();
      expect(provisionRecords).not.toHaveBeenCalled();
    });

    function setupProxiedHosts(hosts: string[], previouslyChecked = false) {
      const rows = hosts.map((hostname, i) => ({
        ...domain, id: `dom_${i}`, hostname,
        ...(previouslyChecked && { status: "dns_unconfirmed", sslStatus: "active" }),
      }));
      domainRepo.listByProject.mockResolvedValue(rows);
      domainRepo.findById.mockImplementation(async id => rows.find(row => row.id === id));
      cloud.verify.mockImplementation(async ({ domain: host }) => ({
        ...behindProxy, required_records: { cname: { ...route, host } },
      }));
      domainRepo.recordUnconfirmedDns.mockResolvedValue(1);
    }

    it("keeps hidden targets unverified without raising a project routing warning", async () => {
      const hosts = ["example.com", "admin.example.com", "api.example.com", "app.example.com"];
      setupProxiedHosts(hosts);
      const log = vi.fn();
      expect(await verifyProjectRoutingDomains(ctx, project.id, log)).toEqual([]);
      expect(domainRepo.recordUnconfirmedDns).toHaveBeenCalledTimes(hosts.length);
      expect(domainRepo.markVerifiedActive).not.toHaveBeenCalled();
      expect(domainRepo.recordVerifyFailure).not.toHaveBeenCalled();
      for (const host of hosts) {
        expect(log).toHaveBeenCalledWith(expect.stringContaining(`${host}: Ownership, this project's route and HTTPS are confirmed.`));
      }
    });

    it("keeps a fresh certificate failure for one host even if both previously had working TLS", async () => {
      setupProxiedHosts(["app.example.com", "api.example.com"], true);
      cloud.inspectHostname.mockResolvedValueOnce({ verified: true, expiresAt: "2030-01-01" })
        .mockResolvedValueOnce({ verified: false, reason: "pending" });

      expect(await verifyProjectRoutingDomains(ctx, project.id)).toEqual([
        expect.stringMatching(/^api\.example\.com: .*certificate is pending/),
      ]);
      expect(domainRepo.recordUnconfirmedDns).toHaveBeenCalledOnce();
      expect(domainRepo.recordVerifyFailure).toHaveBeenCalledOnce();
      expect(domainRepo.markVerifiedActive).not.toHaveBeenCalled();
    });

    it("does not turn a discarded observation into a failure on the replacement deployment", async () => {
      cloud.verify.mockResolvedValueOnce(behindProxy);
      planRecords.mockResolvedValueOnce({ status: "none", records: [] });
      domainRepo.recordUnconfirmedDns.mockResolvedValueOnce(undefined);
      await expect(verifyDomain(ctx, domain.id)).rejects.toMatchObject({ statusCode: 409, code: "DOMAIN_CHECK_STALE" });
      expect(domainRepo.recordVerifyFailure).not.toHaveBeenCalled();
    });

    it.each(["wrong CNAME", "expired", "missing expiry", "conflict", "wrong project"])(
      "keeps a failed check for %s even with public addresses", async kind => {
        cloud.verify.mockResolvedValueOnce(kind === "wrong CNAME"
          ? { ...behindProxy, records: { ...behindProxy.records, CNAME: ["elsewhere.example.org"] } }
          : behindProxy);
        if (kind === "expired") cloud.inspectHostname.mockResolvedValueOnce({ verified: true, expiresAt: "2000-01-01" });
        if (kind === "missing expiry") cloud.inspectHostname.mockResolvedValueOnce({ verified: true });
        if (kind === "wrong project") cloud.inspectHostname.mockResolvedValueOnce({ verified: false, reason: "not_local" });
        if (kind !== "wrong project") planRecords.mockResolvedValueOnce(kind === "conflict"
          ? { status: "matched", provider: "cloudflare", records: [{ action: "conflict" }] }
          : { status: "none", records: [] });
        expect((await verifyDomain(ctx, domain.id)).verified).toBe(false);
        expect(domainRepo.recordVerifyFailure).toHaveBeenCalledOnce();
        expect(domainRepo.recordUnconfirmedDns).not.toHaveBeenCalled();
        expect(domainRepo.markVerifiedActive).not.toHaveBeenCalled();
      },
    );

    it("does not promote a redirect ahead of its apex when www verifies first", async () => {
      domainRepo.findById.mockResolvedValue({ ...domain, hostname: route.host, redirectTo: "example.com" });
      planRecords.mockResolvedValueOnce({ status: "matched", provider: "cloudflare", records: [{ action: "in-sync" }] });
      expect((await verifyDomain(ctx, domain.id)).verified).toBe(true);
      expect(domainRepo.markVerifiedActive.mock.calls[0][1].promote).toBeUndefined();
    });

    it("accepts the proxied CNAME read from the organization's connected zone and the scoped certificate", async () => {
      planRecords.mockResolvedValueOnce({ status: "matched", provider: "cloudflare", records: [{ action: "in-sync" }] });
      expect(await verifyDomain(ctx, domain.id)).toMatchObject({ verified: true, sslStatus: "active" });
      expect(cloud.inspectHostname).toHaveBeenCalledWith(expect.objectContaining({ id: project.id }), "workspace-1", route.host);
      expect(planRecords).toHaveBeenCalledWith(ctx.organizationId, route.host, [
        { type: "CNAME", name: route.host, content: route.target, proxied: true },
      ]);
      expect(provisionRecords).not.toHaveBeenCalled();
    });

    it("accepts the routing record while issuance is still pending", async () => {
      domainRepo.findById.mockResolvedValue({ ...domain, hostname: route.host, sslStatus: "active" });
      cloud.inspectHostname.mockResolvedValueOnce({ verified: false, reason: "pending" });
      planRecords.mockResolvedValueOnce({ status: "matched", provider: "cloudflare", records: [{ action: "in-sync" }] });
      expect(await verifyDomain(ctx, domain.id, { deferSsl: true })).toMatchObject({ verified: true, sslStatus: "provisioning" });
    });

    it.each(["none", "conflict"])("explains an opaque target without accepting unconfirmed DNS (%s)", async status => {
      planRecords.mockResolvedValueOnce(status === "none" ? { status, records: [] }
        : { status: "matched", provider: "cloudflare", records: [{ action: "conflict" }] });
      expect(await verifyDomain(ctx, domain.id)).toMatchObject({ verified: false, cnameVerified: false, txtVerified: true,
        message: expect.stringContaining("this project has a route") });
      expect(domainRepo.markVerifiedActive).not.toHaveBeenCalled();
    });

    it("requires both a current ownership proof and a published project binding", async () => {
      cloud.verify.mockResolvedValueOnce({ verified: false, cname: false, ownership: false, required_records: { cname: route, txt: parentProof } });
      expect((await verifyDomain(ctx, domain.id)).verified).toBe(false);
      expect(cloud.inspectHostname).not.toHaveBeenCalled();
      cloud.inspectHostname.mockResolvedValueOnce(undefined);
      expect((await verifyDomain(ctx, domain.id)).verified).toBe(false);
      expect(planRecords).not.toHaveBeenCalled();
      expect(domainRepo.markVerifiedActive).not.toHaveBeenCalled();
    });
  });

  it("verifies the managed hostname without asking for an OpenShip TXT", async () => {
    domainRepo.listByProject.mockResolvedValue([]);
    cloud.verify.mockResolvedValue({ verified: true, cname: true, ownership: true });
    expect(await verifyDomain(ctx, domain.id, { deferSsl: true })).toMatchObject({
      verified: true, cnameVerified: true, txtVerified: true,
    });
    expect(domainRepo.markVerifiedActive).toHaveBeenCalledWith(domain.id, {
      sslStatus: "provisioning", promote: { projectId: project.id },
    });
  });

  it("does not plan a TXT write for a name outside the requested domain ancestry", async () => {
    cloud.verify.mockResolvedValue({
      verified: false, cname: true, ownership: false,
      required_records: { cname: route, txt: { ...parentProof, host: "_opsh.other.example.com" } },
    });
    await expect(planDomainDns(ctx, domain.id)).rejects.toMatchObject({ code: "CLOUD_DOMAIN_DNS_UNAVAILABLE" });
    expect(planRecords).not.toHaveBeenCalled();
  });
});

describe("connected server domains on SaaS", () => {
  const connectedServer = "connected-server";
  const address = "93.184.216.34";

  beforeEach(() => {
    vi.clearAllMocks();
    cloud.enabled = true;
    cloud.workspaceForServer.mockResolvedValue({ workspace: null, server: { id: connectedServer, sshHost: address, purpose: "deployment" } });
    cloud.authorize.mockReset().mockResolvedValue(ctx);
    cloud.requireAdmin.mockReset().mockResolvedValue(undefined);
    projectRepo.findById.mockResolvedValue({ ...project, serverId: connectedServer });
    domainRepo.findById.mockResolvedValue(domain);
    domainRepo.listByProject.mockResolvedValue([]);
    edge.resolveServer.mockResolvedValue({ id: connectedServer, isLocal: false });
    edge.probeReachable.mockResolvedValue(true);
    edge.verifyCert.mockResolvedValue({ verified: false });
    edge.resolveRecords.mockResolvedValue([generateToken(domain.hostname, ctx.organizationId)]);
    edge.issueCert.mockResolvedValue({ verified: true, expiresAt: "2027-01-01", issuer: "Let's Encrypt" });
    serverTarget.withExecutor.mockReset().mockResolvedValue(null);
  });

  it("plans and applies records for the connected server and does not consult the Cloud edge", async () => {
    const result = await getDomainRecords(ctx, domain.id);
    const proof = generateToken(domain.hostname, ctx.organizationId);
    expect(result).toEqual({ mode: "selfhosted", records: [
      { type: "A", host: "@", name: "example.com", value: address },
      { type: "TXT", host: "_openship-challenge", name: "_openship-challenge.example.com", value: proof, append: true },
    ] });
    const expected = [
      { type: "A", name: "example.com", content: address },
      { type: "TXT", name: "_openship-challenge.example.com", content: proof, append: true },
    ];
    await planDomainDns(ctx, domain.id);
    await applyDomainDns(ctx, domain.id, "review-1");
    expect(planRecords).toHaveBeenCalledWith(ctx.organizationId, "example.com", expected, { domainId: domain.id, userId: ctx.userId, serverId: undefined }, undefined);
    expect(provisionRecords).toHaveBeenCalledWith(ctx.organizationId, "example.com", expected, { domainId: domain.id, userId: ctx.userId, serverId: undefined }, "review-1", undefined);
    expect(cloud.requireAdmin).toHaveBeenCalledWith(ctx);
    expect(cloud.getClient).not.toHaveBeenCalled();
  });

  it.each(["10.0.0.7", "100.64.0.7", "ssh.example.com"])("leaves the A target blank for SSH address %s", async (sshHost) => {
    cloud.workspaceForServer.mockResolvedValueOnce({ workspace: null, server: { id: connectedServer, sshHost, purpose: "deployment" } });
    expect((await getDomainRecords(ctx, domain.id)).records[0]).toMatchObject({ type: "A", value: "" });
  });

  it("blocks automatic proof writes without DNS administration", async () => {
    cloud.requireAdmin.mockRejectedValueOnce(Object.assign(new Error("Requires DNS administration"), { statusCode: 403 }));
    expect((await getDomainRecords(ctx, domain.id)).records.some((record) => record.type === "TXT")).toBe(true);
    await expect(applyDomainDns(ctx, domain.id, "review-1")).rejects.toMatchObject({ statusCode: 403 });
    expect(provisionRecords).not.toHaveBeenCalled();
  });

  it("uses the active release's server if the next deployment has a different destination", async () => {
    projectRepo.findById.mockResolvedValue({
      ...project, serverId: "next-server", workspaceId: "next-workspace", activeDeploymentId: "dep-live",
    });
    cloud.findDeployment.mockResolvedValue({
      id: "dep-live", projectId: project.id, organizationId: ctx.organizationId,
      meta: { deployTarget: "server", serverId: connectedServer },
    });
    expect((await getDomainRecords(ctx, domain.id)).mode).toBe("selfhosted");
    expect(cloud.workspaceForServer).toHaveBeenCalledWith(ctx.organizationId, connectedServer);
    expect(cloud.getClient).not.toHaveBeenCalled();
  });

  it("rejects legacy and other organizations' TXT proofs before accepting a server certificate", async () => {
    edge.resolveRecords.mockResolvedValueOnce([
      domain.verificationToken, generateToken(domain.hostname), generateToken(domain.hostname, "other-org"),
    ]);
    expect(await verifyDomain(ctx, domain.id)).toMatchObject({
      verified: false, txtVerified: false,
      message: "Add the TXT record shown in DNS records for _openship-challenge.example.com to verify domain ownership.",
    });
    expect(edge.verifyCert).not.toHaveBeenCalled();
    expect(edge.issueCert).not.toHaveBeenCalled();
    expect(domainRepo.markVerifiedActive).not.toHaveBeenCalled();
  });

  it("uses a valid and distinct ownership proof for a wildcard at its parent TXT name", async () => {
    const wildcard = "*.example.com";
    const proof = generateToken(wildcard, ctx.organizationId);
    domainRepo.findById.mockResolvedValue({ ...domain, hostname: wildcard, sslChallenge: "dns-01" });
    const { records } = await getDomainRecords(ctx, domain.id);
    expect(records).toContainEqual({
      type: "TXT", host: "_openship-challenge", name: "_openship-challenge.example.com", value: proof, append: true,
    });
    expect(proof).not.toBe(generateToken("example.com", ctx.organizationId));
    await applyDomainDns(ctx, domain.id, "review-1");
    expect(provisionRecords).toHaveBeenCalledWith(ctx.organizationId, wildcard, expect.arrayContaining([
      { type: "TXT", name: "_openship-challenge.example.com", content: proof, append: true },
    ]), { domainId: domain.id, userId: ctx.userId, serverId: undefined }, "review-1", undefined);
    edge.resolveRecords.mockResolvedValue([proof]);
    expect(await verifyDomain(ctx, domain.id)).toMatchObject({ verified: true });
    expect(edge.resolveRecords).toHaveBeenCalledWith("_openship-challenge.example.com", "TXT");
    expect(edge.issueCert).toHaveBeenCalledWith(wildcard, expect.objectContaining({ challenge: "dns-01" }));
  });

  it("rejects an import connection as a DNS destination", async () => {
    cloud.workspaceForServer.mockResolvedValue({
      workspace: null, server: { purpose: "migration_source" },
    });
    await expect(applyDomainDns(ctx, domain.id, "review-1")).rejects.toMatchObject({ code: "MIGRATION_SOURCE_ONLY" });
    await expect(verifyDomain(ctx, domain.id)).rejects.toMatchObject({ code: "MIGRATION_SOURCE_ONLY" });
    expect(provisionRecords).not.toHaveBeenCalled();
    expect(edge.issueCert).not.toHaveBeenCalled();
  });

  it("uses the server's ACME verification after confirming ownership", async () => {
    expect(await verifyDomain(ctx, domain.id)).toMatchObject({ verified: true, sslStatus: "active" });
    expect(edge.resolveRecords).toHaveBeenCalledWith("_openship-challenge.example.com", "TXT");
    expect(edge.probeReachable).toHaveBeenCalledWith(connectedServer);
    expect(edge.issueCert).toHaveBeenCalledWith("example.com", expect.objectContaining({
      projectId: project.id, challenge: "http-01",
    }));
    expect(domainRepo.markVerifiedActive).toHaveBeenCalledOnce();
    expect(cloud.getClient).not.toHaveBeenCalled();
  });

  it("preserves a successful ownership check when the serving host is offline", async () => {
    edge.probeReachable.mockResolvedValueOnce(false);
    expect(await verifyDomain(ctx, domain.id)).toMatchObject({ verified: false, txtVerified: true });
    expect(domainRepo.markVerifiedActive).not.toHaveBeenCalled();
  });

  it("rejects conflicting active release metadata before using the next workspace", async () => {
    projectRepo.findById.mockResolvedValue({
      ...project, workspaceId: "next-workspace", activeDeploymentId: "dep-live",
    });
    cloud.findDeployment.mockResolvedValue({
      id: "dep-live", projectId: project.id, organizationId: ctx.organizationId,
      meta: { deployTarget: "cloud", serverId: connectedServer },
    });
    await expect(applyDomainDns(ctx, domain.id, "review-1")).rejects.toMatchObject({ code: "CLOUD_WORKSPACE_TARGET_CONFLICT" });
    await expect(verifyDomain(ctx, domain.id)).rejects.toMatchObject({ code: "CLOUD_WORKSPACE_TARGET_CONFLICT" });
    expect(cloud.getClient).not.toHaveBeenCalled();
    expect(provisionRecords).not.toHaveBeenCalled();
  });

  it("does not publish DNS to the next server if the active release is missing", async () => {
    projectRepo.findById.mockResolvedValue({ ...project, activeDeploymentId: "dep-missing", serverId: connectedServer });
    cloud.findDeployment.mockResolvedValue(undefined);
    await expect(applyDomainDns(ctx, domain.id, "review-1")).rejects.toMatchObject({ code: "CLOUD_DOMAIN_SERVER_REQUIRED" });
    expect(provisionRecords).not.toHaveBeenCalled();
  });

  it("preserves TXT-only verification when an external proxy terminates TLS", async () => {
    domainRepo.findById.mockResolvedValue({ ...domain, externalIngress: true });
    const proof = generateToken(domain.hostname, ctx.organizationId);
    expect((await getDomainRecords(ctx, domain.id)).records).toEqual([
      { type: "TXT", host: "_openship-challenge", name: "_openship-challenge.example.com", value: proof, append: true },
    ]);
    edge.resolveRecords.mockResolvedValueOnce([domain.verificationToken, generateToken(domain.hostname, "other-org")]);
    expect(await verifyDomain(ctx, domain.id)).toMatchObject({ verified: false, txtVerified: false });
    expect(await verifyDomain(ctx, domain.id)).toMatchObject({ verified: true, sslStatus: "external" });
    expect(edge.issueCert).not.toHaveBeenCalled();
  });
});

// The application seams moved with the shared engine.
vi.mock("@repo/platform/engine/lib/platform-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/lib/controller-helpers")>();
  return { ...actual, platform: () => ({ target: cloud.enabled ? "cloud" : "local", runtime: {} }) };
});

vi.mock("@repo/platform/engine/lib/resource-access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/lib/controller-helpers")>();
  return { ...actual, platform: () => ({ target: cloud.enabled ? "cloud" : "local", runtime: {} }) };
});
