import "../mail/_setup-env";
import { beforeEach, describe, expect, it, vi } from "vitest";

const domainRepo = vi.hoisted(() => ({
  findPendingVerification: vi.fn(),
  findPendingSsl: vi.fn(),
  findById: vi.fn(),
  listByProjects: vi.fn(),
}));
const projectRepo = vi.hoisted(() => ({
  findById: vi.fn(),
  listByOrganization: vi.fn(),
}));
const ssl = vi.hoisted(() => ({
  manageDomainSsl: vi.fn(),
  tlsIssuedElsewhere: vi.fn(),
}));

vi.mock("@repo/db", () => ({
  runOutsideAdvisoryLock: <T>(run: () => T) => run(),
  withAdvisoryLock: async <T>(_key: string, run: () => Promise<T>) => run(),
  repos: {
    domain: domainRepo,
    project: projectRepo,
    deployment: { listPendingRoleHandovers: async () => [] },
  },
}));

vi.mock("@repo/platform/engine/lib/provision-lock", () => ({
  createProvisionLock: () => ({ run: (work: () => Promise<unknown>) => work() }),
}));

vi.mock("@repo/platform/engine/lib/domain-ssl", () => ({
  manageDomainSsl: ssl.manageDomainSsl,
  tlsIssuedElsewhere: ssl.tlsIssuedElsewhere,
  installDomainCert: vi.fn(),
  provisionDomainCertForVerify: vi.fn(),
  verifyExistingCert: vi.fn(),
}));

vi.mock("../../../src/lib/controller-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/lib/controller-helpers")>();
  return {
    ...actual,
    platform: () => ({ target: "desktop", runtime: {} }),
  };
});

vi.mock("@repo/platform/engine/lib/route-apply.service", () => ({
  reconcileProjectRoutes: vi.fn(),
}));

vi.mock("@repo/platform/engine/lib/server-target", () => ({
  resolveProjectServerHost: vi.fn(),
}));

vi.mock("@repo/platform/engine/lib/ssh-manager", () => ({
  sshManager: {
    probeReachable: vi.fn(),
    withExecutor: vi.fn(),
    withHostExecutor: vi.fn(),
  },
}));

import { withDomainVerification } from "@repo/platform/engine/modules/domains/domain-verification-lock";
import { verifyPendingDomains, verifyDomainSsl, renewOrgCerts } from "@repo/platform/engine/modules/domains/domain.service";

describe("automatic SSL completion", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    domainRepo.findPendingVerification.mockResolvedValue([]);
    projectRepo.findById.mockResolvedValue({
      id: "proj_1",
      organizationId: "org_1",
    });
  });

  it("skips a domain already being checked without reporting a DNS failure or starting an SSL recheck", async () => {
    const current = { id: "busy", hostname: "busy.example.com", projectId: "proj_1" };
    domainRepo.findPendingVerification.mockResolvedValue([current]);
    domainRepo.findPendingSsl.mockResolvedValue([]);
    await withDomainVerification("other", current.id, async () => {
      expect(await verifyPendingDomains()).toMatchObject({
        total: 1, failed: 0, stillPending: 1, details: [{ hostname: current.hostname, status: "still_pending" }],
      });
      const ctx = { organizationId: "org_1", userId: "user_1" } as any;
      await expect(verifyDomainSsl(ctx, current.id)).rejects.toMatchObject({ statusCode: 409 });
      expect(ssl.manageDomainSsl).not.toHaveBeenCalled();
    });
  });

  it("retries issuance for a verified domain whose first certificate attempt failed", async () => {
    domainRepo.findPendingSsl.mockResolvedValue([
      {
        id: "dom_issue",
        projectId: "proj_1",
        hostname: "app.example.com",
        domainType: "custom",
        verified: true,
        sslStatus: "provisioning",
        externalIngress: false,
        manualSsl: false,
      },
    ]);
    ssl.manageDomainSsl.mockResolvedValue({
      domain: "app.example.com",
      verified: true,
      expiresAt: "2026-10-01T00:00:00.000Z",
      issuer: "Let's Encrypt",
    });
    domainRepo.findById.mockResolvedValue({
      id: "dom_issue",
      sslStatus: "active",
    });

    const result = await verifyPendingDomains();

    expect(ssl.manageDomainSsl).toHaveBeenCalledWith("app.example.com", {
      action: "provision",
      projectId: "proj_1",
    });
    expect(result.sslIssued).toBe(1);
    expect(result.sslRetrying).toBe(0);
  });

  it("backs off a failed automatic issuance instead of requiring a redeploy", async () => {
    domainRepo.findPendingSsl.mockResolvedValue([
      {
        id: "dom_retry",
        projectId: "proj_1",
        hostname: "retry.example.com",
        domainType: "custom",
        verified: true,
        sslStatus: "provisioning",
        externalIngress: false,
        manualSsl: false,
      },
    ]);
    ssl.manageDomainSsl.mockRejectedValue(new Error("ACME temporarily unavailable"));

    const result = await verifyPendingDomains();

    expect(result.sslIssued).toBe(0);
    expect(result.sslRetrying).toBe(1);
  });

  it("counts an unsuccessful check of a retained active certificate as retrying", async () => {
    domainRepo.findPendingSsl.mockResolvedValue([
      {
        id: "dom_expired",
        projectId: "proj_1",
        hostname: "expired.example.com",
        domainType: "custom",
        verified: true,
        sslStatus: "active",
        sslExpiresAt: new Date(Date.now() - 60_000),
      },
    ]);
    ssl.manageDomainSsl.mockResolvedValue({
      verified: false,
      expiresAt: "",
      reason: "read_error",
    });
    domainRepo.findById.mockResolvedValue({ id: "dom_expired", sslStatus: "active" });

    expect(await verifyPendingDomains()).toMatchObject({ sslIssued: 0, sslRetrying: 1 });
  });

  it("keeps both sweep phases inside the caller's organization", async () => {
    const foreign = {
      id: "dom_foreign",
      projectId: "proj_foreign",
      hostname: "other-tenant.example.com",
    };
    domainRepo.findPendingVerification.mockResolvedValue([foreign]);
    domainRepo.findPendingSsl.mockResolvedValue([foreign]);
    projectRepo.findById.mockResolvedValue({ id: "proj_foreign", organizationId: "org_2" });

    const result = await verifyPendingDomains({ organizationId: "org_1", limit: 12 });

    expect(domainRepo.findPendingVerification).toHaveBeenCalledWith(expect.any(Date), 12, "org_1");
    expect(domainRepo.findPendingSsl).toHaveBeenCalledWith(12, "org_1");
    expect(ssl.manageDomainSsl).not.toHaveBeenCalled();
    expect(result).toMatchObject({ total: 0, details: [], sslIssued: 0, sslRetrying: 0 });
  });

  it("rechecks caller access before issuing TLS for an already verified domain", async () => {
    domainRepo.findPendingSsl.mockResolvedValue([{
      id: "dom_revoked",
      projectId: "proj_1",
      hostname: "revoked.example.com",
    }]);
    const contextFor = vi.fn().mockResolvedValue(null);

    await verifyPendingDomains({ organizationId: "org_1" }, contextFor);

    expect(contextFor).toHaveBeenCalledWith("dom_revoked", "provision");
    expect(ssl.manageDomainSsl).not.toHaveBeenCalled();
  });
});

// The application seams moved with the shared engine.
vi.mock("@repo/platform/engine/lib/platform-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/lib/controller-helpers")>();
  return {
    ...actual,
    platform: () => ({ target: "desktop", runtime: {} }),
  };
});

vi.mock("@repo/platform/engine/lib/resource-access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/lib/controller-helpers")>();
  return {
    ...actual,
    platform: () => ({ target: "desktop", runtime: {} }),
  };
});

describe("bulk SSL renewal after a transient failure (#196)", () => {
  const ctx = { userId: "user_1", organizationId: "org_1" } as any;
  const inDays = (days: number) => new Date(Date.now() + days * 86_400_000);
  const row = (id: string, sslStatus = "error", days = 5) => ({
    id, projectId: "proj_1", hostname: `${id}.example.com`, sslStatus, sslExpiresAt: inDays(days),
  });
  const listDomains = (rows: ReturnType<typeof row>[]) =>
    domainRepo.listByProjects.mockResolvedValue(new Map([["proj_1", rows]]));
  beforeEach(() => {
    vi.clearAllMocks();
    projectRepo.listByOrganization.mockResolvedValue({ rows: [{ id: "proj_1", organizationId: "org_1" }], total: 1 });
    projectRepo.findById.mockResolvedValue({ id: "proj_1", organizationId: "org_1" });
    ssl.tlsIssuedElsewhere.mockReturnValue(null);
    ssl.manageDomainSsl.mockResolvedValue({ verified: true, expiresAt: inDays(90).toISOString() });
    domainRepo.findById.mockImplementation(async (id: string) => row(id));
  });

  it("retries due errors while respecting certificate ownership and per-domain access", async () => {
    listDomains([
      row("active", "active"), row("retry"), row("fresh", "error", 60),
      { ...row("unissued"), sslExpiresAt: null }, row("external", "external"),
      row("manual", "active"), row("denied"), { ...row("observed", "active"), verified: false, status: "dns_unconfirmed" },
    ]);
    ssl.tlsIssuedElsewhere.mockImplementation((domain) => domain.id === "manual" ? "manual" : null);
    const result = await renewOrgCerts(ctx, async (id) => id === "denied" ? null : ctx);

    expect(ssl.manageDomainSsl.mock.calls.map(([host]) => host)).toEqual(["active.example.com", "retry.example.com"]);
    expect(result).toMatchObject({ renewed: 2, results: [{ status: "renewed" }, { status: "renewed" }] });
  });

  it("reports an unverified provider result as failed instead of renewed", async () => {
    listDomains([row("active", "active")]);
    ssl.manageDomainSsl.mockResolvedValue({ verified: false, reason: "missing" });

    const result = await renewOrgCerts(ctx);

    expect(result).toMatchObject({ renewed: 0, results: [{ domain: "active.example.com", status: "failed" }] });
  });

  it("reads the domains of a whole project page at once, in project order", async () => {
    const projects = ["a", "foreign", "b", "empty"].map((id) => ({
      id,
      organizationId: id === "foreign" ? "org_2" : "org_1",
    }));
    projectRepo.listByOrganization.mockResolvedValue({ rows: projects, total: projects.length });
    domainRepo.listByProjects.mockResolvedValue(
      new Map([
        ["b", [row("second")]],
        ["a", [row("first")]],
      ]),
    );

    const { results } = await renewOrgCerts(ctx);

    expect(results.map(({ domain }) => domain)).toEqual(["first.example.com", "second.example.com"]);
    expect(domainRepo.listByProjects.mock.calls).toEqual([[["a", "b", "empty"]]]);
  });

  it("counts only active certificates in a mixed renewal batch", async () => {
    listDomains([
      row("issued", "active"),
      row("queued", "active"),
      row("missing", "active"),
    ]);
    ssl.manageDomainSsl
      .mockResolvedValueOnce({ verified: true, reason: "issued", expiresAt: inDays(90).toISOString() })
      .mockResolvedValueOnce({ verified: false, reason: "pending", expiresAt: null })
      .mockResolvedValueOnce({ verified: false, reason: "missing", expiresAt: null });

    expect(await renewOrgCerts(ctx)).toMatchObject({
      renewed: 1,
      results: [
        { domain: "issued.example.com", status: "renewed" },
        { domain: "queued.example.com", status: "pending" },
        { domain: "missing.example.com", status: "failed" },
      ],
    });
  });
});
