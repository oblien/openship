import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@repo/db", () => ({
  repos: {
    domain: {
      update: vi.fn(),
      updateSsl: vi.fn(),
      recordSslFailure: vi.fn(),
      markVerifiedActive: vi.fn(),
      findOrCreate: vi.fn(),
      findOrCreateWithStatus: vi.fn(),
      findByHostname: vi.fn(),
    },
  },
}));

vi.mock("@repo/platform/engine/lib/domain-claims", () => ({
  routableWithoutOwnership: vi.fn().mockResolvedValue(false),
}));

// The per-host ACME lock talks to Postgres in prod; make it a pass-through here.
vi.mock("@repo/platform/engine/lib/provision-lock", () => ({
  createProvisionLock: () => ({ run: (fn: () => unknown) => fn() }),
}));

import { repos } from "@repo/db";
import type { SslProvider, SslResult } from "@repo/adapters";
import {
  buildProjectRouteDomains,
  toRoutedDomainInputs,
  buildServiceRouteDomain,
  buildServiceRouteDomains,
  collectUncertifiedRouteWarnings,
  routeWarningHostnames,
  serviceCustomHostnames,
  getRoutingBaseDomain,
  createTrackedSslProvider,
  ensureRouteDomainRecord,
  resolveRouteDestination,
  resolveServiceEndpointHostname,
  withEnsuredDomainRecord,
} from "@repo/platform/engine/lib/routing-domains";

describe("tracked SSL provisioning progress", () => {
  beforeEach(() => vi.clearAllMocks());
  const missing: SslResult = {
    domain: "app.example.com", verified: false, expiresAt: "", issuer: "", reason: "missing",
  };
  const active: SslResult = {
    domain: missing.domain, verified: true,
    expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(), issuer: "Let's Encrypt",
  };
  const create = (onDisk: SslResult = missing, issueError?: Error) => {
    const lines: string[] = [];
    const ssl: SslProvider = {
      verifyCert: vi.fn().mockResolvedValue(onDisk),
      provisionCert: vi.fn(async () => {
        lines.push("issuing");
        if (issueError) throw issueError;
        return active;
      }),
      renewCert: vi.fn(), installCert: vi.fn(), activateCert: vi.fn(),
    };
    const rows = new Map([[missing.domain, { id: "dom_1", verified: true, sslStatus: "active" }]]) as Parameters<typeof createTrackedSslProvider>[1];
    return { ssl, rows, lines, tracked: createTrackedSslProvider(ssl, rows, line => lines.push(line)) };
  };

  it("explains the HTTP certificate window before issuing, without promising a completion time", async () => {
    const { tracked, lines } = create();
    await tracked.provisionCert(missing.domain);
    expect(lines[0]).toBe(`No HTTPS certificate found for ${missing.domain}; the HTTP route is configured while certificate issuance is in progress.`);
    expect(lines[1]).toBe("issuing");
    expect(lines.at(-1)).toBe(`SSL certificate issued for ${missing.domain}.`);
    expect(lines.join(" ")).not.toMatch(/~1 min|is live on|is now live/);
  });

  it.each([active, { ...missing, reason: "read_error" as const }, { ...missing, reason: "invalid" as const }, { ...missing, reason: "not_local" as const }])(
    "does not claim a missing certificate for $reason / verified=$verified", async onDisk => {
      const { tracked, lines } = create(onDisk);
      await tracked.provisionCert(missing.domain);
      expect(lines[0]).toBe(onDisk.verified
        ? `Reusing the verified HTTPS certificate for ${missing.domain} (expires ${onDisk.expiresAt}).`
        : `Checking or renewing SSL certificate for ${missing.domain}…`);
      expect(lines.join(" ")).not.toContain("HTTP route is configured");
    },
  );

  it("reuses a valid certificate without bypassing activation or the final verification", async () => {
    const { ssl, tracked } = create(active);
    await tracked.provisionCert(missing.domain);
    await expect(tracked.verifyCert(missing.domain)).resolves.toEqual(active);
    expect(ssl.verifyCert).toHaveBeenCalledTimes(2);
    expect(ssl.provisionCert).not.toHaveBeenCalled();
    expect(ssl.activateCert).toHaveBeenCalledExactlyOnceWith(missing.domain);
  });

  it("still activates an existing certificate when the caller did not register its route", async () => {
    const { ssl, tracked } = create(active);
    await tracked.provisionCert(missing.domain);
    expect(ssl.activateCert).toHaveBeenCalledExactlyOnceWith(missing.domain);
    expect(ssl.provisionCert).not.toHaveBeenCalled();
  });

  it("does not reuse successful issuance evidence after the certificate disappears", async () => {
    const { ssl, tracked } = create(active);
    await tracked.provisionCert(missing.domain);
    vi.mocked(ssl.verifyCert).mockResolvedValue(missing);
    await expect(tracked.verifyCert(missing.domain)).resolves.toEqual(missing);
    await tracked.provisionCert(missing.domain);
    expect(ssl.provisionCert).toHaveBeenCalledOnce();
  });

  it("records activation failures even when the certificate itself is valid", async () => {
    const { ssl, tracked } = create(active);
    vi.mocked(ssl.activateCert!).mockRejectedValue(new Error("nginx reload failed"));
    await expect(tracked.provisionCert(missing.domain)).resolves.toMatchObject({ verified: false, reason: "read_error" });
    expect(repos.domain.recordSslFailure).toHaveBeenCalledWith("dom_1", "nginx reload failed", "unknown");
  });

  it("keeps the renewal path for certificates inside the existing renewal window", async () => {
    const { ssl, tracked } = create({ ...active, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    await tracked.provisionCert(missing.domain);
    expect(ssl.provisionCert).toHaveBeenCalledExactlyOnceWith(missing.domain);
  });

  it("does not let a failed read-only progress probe block issuance", async () => {
    const { ssl, tracked, lines } = create();
    vi.mocked(ssl.verifyCert).mockRejectedValue(new Error("temporary transport failure"));
    await expect(tracked.provisionCert(missing.domain)).resolves.toEqual(active);
    expect(ssl.provisionCert).toHaveBeenCalledOnce();
    expect(lines.join(" ")).not.toContain("No HTTPS certificate found");
  });

  it("keeps the current failure reason and does not report HTTPS success after an issuance failure", async () => {
    const { tracked, lines } = create(missing, new Error("DNS problem: NXDOMAIN"));
    await tracked.provisionCert(missing.domain);
    expect(lines.some(line => line.includes("DNS problem: NXDOMAIN"))).toBe(true);
    expect(lines.join(" ")).not.toContain("SSL certificate issued");
    expect(repos.domain.recordSslFailure).toHaveBeenCalledWith("dom_1", "DNS problem: NXDOMAIN", "invalid");
  });

  it("does not add a progress read when no logger is attached", async () => {
    const { ssl, rows } = create();
    await createTrackedSslProvider(ssl, rows).provisionCert(missing.domain);
    expect(ssl.verifyCert).not.toHaveBeenCalled();
  });
});

describe("ensureRouteDomainRecord", () => {
  const route = {
    hostname: "app.example.com",
    domainType: "custom",
    targetPort: 3000,
    createIfMissing: true,
  } as any;

  beforeEach(() => {
    vi.mocked(repos.domain.findByHostname).mockReset().mockResolvedValue(undefined);
    vi.mocked(repos.domain.findOrCreateWithStatus).mockReset();
  });

  it("returns database-authoritative creation provenance", async () => {
    const domain = {
      id: "dom_app",
      projectId: "proj_a",
      hostname: route.hostname,
      domainType: "custom",
    } as any;
    vi.mocked(repos.domain.findOrCreateWithStatus).mockResolvedValue({ domain, created: true });
    const domainByHostname = new Map();

    await expect(
      ensureRouteDomainRecord({ projectId: "proj_a", route, domainByHostname }),
    ).resolves.toEqual({ domain, created: true });
    expect(domainByHostname.get(route.hostname)).toBe(domain);
  });

  it("rejects a foreign project that wins the create race", async () => {
    const raced = {
      id: "dom_foreign",
      projectId: "proj_b",
      hostname: route.hostname,
      domainType: "custom",
    } as any;
    vi.mocked(repos.domain.findOrCreateWithStatus).mockResolvedValue({
      domain: raced,
      created: false,
    });
    const domainByHostname = new Map();

    await expect(
      ensureRouteDomainRecord({ projectId: "proj_a", route, domainByHostname }),
    ).rejects.toThrow("another project");
    expect(domainByHostname.size).toBe(0);
  });
});

const customSvc = {
  id: "svc_web",
  name: "web",
  exposed: true,
  exposedPort: "8080",
  domainType: "custom",
  customDomain: "api.example.com",
  publicEndpoints: [],
} as any;

describe("buildProjectRouteDomains", () => {
  it.each([
    { publicEndpoints: [] },
    { publicEndpoints: [{ port: 3000, domainType: "custom", customDomain: "other.example.com" }] },
  ])(
    "routes a verified Domains-tab hostname through the single app when endpoints are %j (#1281)",
    ({ publicEndpoints }) => {
      const planned = buildProjectRouteDomains({
        project: { slug: "laravel" } as any,
        projectDomains: [{
          hostname: "app.example.com", domainType: "custom", verified: true,
          targetPort: null, targetPath: null, sslStatus: "active",
        }] as any,
        publicEndpoints: publicEndpoints as any,
        defaultTargetPort: 8080,
        runtimeName: "docker",
        usesManagedRouting: false,
      });
      expect(planned).toContainEqual(expect.objectContaining({
        hostname: "app.example.com", targetPort: 8080, tls: true, verified: true,
      }));
    },
  );

  it.each([
    { verified: false },
    { verified: true, serviceId: "database" },
    { verified: true, targetPath: "/docs" },
  ])("does not infer a single-app destination for %j", (extra) => {
    expect(buildProjectRouteDomains({
      project: { slug: "laravel" } as any,
      projectDomains: [{
        hostname: "app.example.com", domainType: "custom", targetPort: null,
        targetPath: null, ...extra,
      }] as any,
      defaultTargetPort: 8080,
      runtimeName: "docker",
      usesManagedRouting: false,
    })).toEqual([]);
  });

  it("preserves an explicitly mapped port instead of the single-app default", () => {
    expect(buildProjectRouteDomains({
      project: { slug: "laravel" } as any,
      projectDomains: [{
        hostname: "app.example.com", domainType: "custom", verified: true,
        targetPort: 9000, sslStatus: "active",
      }] as any,
      defaultTargetPort: 8080,
      runtimeName: "docker",
      usesManagedRouting: false,
    })).toEqual([expect.objectContaining({ targetPort: 9000 })]);
  });

  it("routes a CLI custom domain only after its public endpoint is attached", () => {
    const input = {
      project: { slug: "cli-app" } as any,
      projectDomains: [{ hostname: "app.example.com", domainType: "custom", targetPort: null, targetPath: null }] as any,
      runtimeName: "bare",
      usesManagedRouting: false,
      isStatic: false,
    };
    expect(buildProjectRouteDomains(input)).toEqual([]);
    expect(buildProjectRouteDomains({
      ...input,
      publicEndpoints: [{ domainType: "custom", customDomain: "app.example.com", port: 3000 }],
    })).toEqual([expect.objectContaining({ hostname: "app.example.com", targetPort: 3000 })]);
  });

  it("keeps a Cloud web endpoint when local managed routing is disabled", () => {
    const input = {
      project: { slug: "cloud-app" } as any,
      projectDomains: [],
      publicEndpoints: [{ domain: "cloud-app", domainType: "free" as const, port: 3000 }],
      runtimeName: "docker",
      usesManagedRouting: false,
      isStatic: false,
    };
    const planned = buildProjectRouteDomains({ ...input, certificateManagement: "provider" });
    expect(planned).toHaveLength(1);
    expect(planned[0]).toMatchObject({
      hostname: `cloud-app.${getRoutingBaseDomain()}`,
      targetPort: 3000,
      requiresSslTooling: false,
      provisionSsl: false,
    });
    expect(buildProjectRouteDomains(input)).toEqual([]);
  });

  it.each([true, false])(
    "routes container-served static roots during deploy and retry (endpoints=%s)",
    (withEndpoints) => {
      const planned = buildProjectRouteDomains({
        project: { slug: "static-site" } as any,
        projectDomains: [
          {
            hostname: "static-site.opsh.io",
            targetPath: "/",
            targetPort: null,
            domainType: "free",
            verified: true,
            isPrimary: true,
          } as any,
        ],
        managedSlug: "static-site",
        ...(withEndpoints
          ? {
              publicEndpoints: [
                { domain: "static-site", domainType: "free" as const, targetPath: "/" },
              ],
            }
          : {}),
        runtimeName: "docker",
        certificateManagement: "provider",
        usesManagedRouting: true,
        isStatic: false,
        staticContainerPort: 3000,
      });
      expect(planned).toHaveLength(1);
      expect(planned[0]).toMatchObject({ hostname: "static-site.opsh.io", targetPort: 3000 });
      expect(planned[0].targetPath).toBeUndefined();
    },
  );

  it("does not turn stale paths on ordinary web apps into public ports", () => {
    expect(resolveRouteDestination({ targetPath: "/", targetPort: null }, false)).toBeUndefined();
    expect(resolveRouteDestination({ targetPath: "/docs" }, true, 3000)).toEqual({
      targetPath: "/docs",
    });
    expect(() => resolveRouteDestination({ targetPath: "/docs" }, false, 3000)).toThrow("root (/)");
    expect(resolveRouteDestination({}, false, 3000)).toBeUndefined();
  });

  it("uses public endpoints as the only app routing source when they are provided", () => {
    const planned = buildProjectRouteDomains({
      project: { slug: "my-app" } as any,
      projectDomains: [{ hostname: "stale.example.com", verified: true } as any],
      managedSlug: "my-app",
      publicEndpoints: [
        { port: 3000, domain: "my-app", domainType: "free" },
        { port: 4000, customDomain: "admin.example.com", domainType: "custom" },
      ],
      runtimeName: "bare",
      usesManagedRouting: true,
    });

    expect(planned.map((domain) => domain.hostname)).toEqual([
      `my-app.${getRoutingBaseDomain()}`,
      "admin.example.com",
    ]);
    expect(planned.find((domain) => domain.hostname === `my-app.${getRoutingBaseDomain()}`)?.targetPort).toBe(3000);
    expect(planned.find((domain) => domain.hostname === "admin.example.com")?.targetPort).toBe(4000);
  });

  it("does NOT attach the free .opsh.io fallback when an endpoint has a custom domain", () => {
    // Regression: a self-hosted deploy with a manual/custom domain was
    // still synthesizing <slug>.opsh.io as the primary route, which then
    // forced a (failing) cloud edge-proxy sync. The custom domain must be
    // the only — and primary — route.
    const planned = buildProjectRouteDomains({
      project: { slug: "girls-collage" } as any,
      projectDomains: [],
      managedSlug: "girls-collage",
      publicEndpoints: [
        { port: 3000, customDomain: "azharmedicinegirls.org", domainType: "custom" },
      ],
      runtimeName: "bare",
      usesManagedRouting: true,
    });

    expect(planned.map((domain) => domain.hostname)).toEqual(["azharmedicinegirls.org"]);
    expect(planned.some((domain) => domain.hostname.endsWith(getRoutingBaseDomain()))).toBe(false);
    expect(planned.some((domain) => domain.isCloud)).toBe(false);
    const custom = planned.find((domain) => domain.hostname === "azharmedicinegirls.org");
    expect(custom?.domainType).toBe("custom");
    expect(custom?.isPrimary).toBe(true);
    expect(custom?.requiresSslTooling).toBe(true);
    expect(custom?.provisionSsl).toBe(false);
  });

  const pendingCustomRoute = (sslStatus: string | undefined) =>
    buildProjectRouteDomains({
      project: { slug: "my-app" } as any,
      projectDomains: [
        {
          hostname: "app.example.com",
          verified: false,
          externalIngress: false,
          manualSsl: false,
          ...(sslStatus !== undefined ? { sslStatus } : {}),
        } as any,
      ],
      publicEndpoints: [{ port: 3000, customDomain: "app.example.com", domainType: "custom" }],
      runtimeName: "docker",
      usesManagedRouting: true,
    })[0];

  it("attempts SSL on the FIRST deploy of a pending custom route (sslStatus none)", () => {
    // sslStatus "none" = no issuance attempt yet, by any path. On self-hosted,
    // issuing IS the verification, so the first deploy attempts it (waited+logged)
    // instead of deferring to Verify / the 13-min cron. Tooling is prepared either way.
    expect(pendingCustomRoute("none")).toMatchObject({
      hostname: "app.example.com",
      requiresSslTooling: true,
      provisionSsl: true,
      verified: false,
    });
  });

  it("does NOT re-attempt SSL once a first attempt has already run", () => {
    // error/provisioning/active all mean "an attempt happened" — the deploy must
    // not re-fire ACME every redeploy (rate-limit loop). Tooling stays prepared;
    // the verify-pending cron / manual Verify drive any retry.
    for (const sslStatus of ["error", "provisioning", "active"]) {
      expect(pendingCustomRoute(sslStatus)).toMatchObject({
        requiresSslTooling: true,
        provisionSsl: false,
        verified: false,
      });
    }
  });

  it("keeps the managed www redirect when the operator takes over the apex", () => {
    const domain = { domainType: "custom", externalIngress: true, verified: true, targetPort: 3000 };
    const apex = { ...domain, hostname: "example.com", operatorManagedOrigin: true };
    const www = { ...domain, hostname: "www.example.com", redirectTo: apex.hostname, redirectStatus: 301 };
    const planned = buildProjectRouteDomains({
      project: { slug: "my-app" } as never, projectDomains: [apex, www] as never,
      runtimeName: "docker", usesManagedRouting: true,
    });

    const owners = new Map([[apex.hostname, apex]]);
    expect(toRoutedDomainInputs(planned, owners)).toMatchObject([{
      hostname: www.hostname, redirectHost: { target: apex.hostname, statusCode: 301 },
    }]);
    apex.verified = false;
    expect(toRoutedDomainInputs(planned, owners)[0]).not.toHaveProperty("redirectHost");
    owners.clear();
    expect(toRoutedDomainInputs(planned, owners)[0]).not.toHaveProperty("redirectHost");
  });

  it("does not plan an operator-managed project vhost from either a row or a saved endpoint", () => {
    const hostname = "query.example.com";
    expect(buildProjectRouteDomains({
      project: { slug: "my-app" } as never,
      projectDomains: [{ hostname, verified: true, externalIngress: true, operatorManagedOrigin: true }] as never,
      publicEndpoints: [{ port: 3000, customDomain: hostname, domainType: "custom" }],
      defaultTargetPort: 3000,
      runtimeName: "docker",
      usesManagedRouting: true,
    })).toEqual([]);
  });

  it("does not prepare certbot for external-ingress custom routes", () => {
    const [route] = buildProjectRouteDomains({
      project: { slug: "my-app" } as any,
      projectDomains: [
        {
          hostname: "app.example.com",
          verified: false,
          externalIngress: true,
          manualSsl: false,
        } as any,
      ],
      publicEndpoints: [
        { port: 3000, customDomain: "app.example.com", domainType: "custom" },
      ],
      runtimeName: "docker",
      usesManagedRouting: true,
    });

    expect(route).toMatchObject({
      requiresSslTooling: false,
      provisionSsl: false,
      tls: false,
    });
  });

  it("still attaches the free .opsh.io fallback when there is no custom domain", () => {
    const planned = buildProjectRouteDomains({
      project: { slug: "girls-collage" } as any,
      projectDomains: [],
      managedSlug: "girls-collage",
      publicEndpoints: [
        { port: 3000, domain: "girls-collage", domainType: "free" },
      ],
      runtimeName: "bare",
      usesManagedRouting: true,
    });

    expect(planned.map((domain) => domain.hostname)).toEqual([
      `girls-collage.${getRoutingBaseDomain()}`,
    ]);
    expect(planned[0]?.isCloud).toBe(true);
  });

  it("keeps static path targets on planned routes", () => {
    const planned = buildProjectRouteDomains({
      project: { slug: "docs" } as any,
      projectDomains: [],
      managedSlug: "docs",
      publicEndpoints: [
        { targetPath: "/docs", domain: "docs", domainType: "free" },
      ],
      runtimeName: "bare",
      usesManagedRouting: true,
      // A path target is only a destination on a STATIC deploy. The single
      // production caller always states this (build-pipeline passes
      // `isStaticFileServe`); omitting it here exercised a combination that
      // cannot occur, and relied on a stale path outranking a live port.
      isStatic: true,
    });

    expect(planned).toEqual([
      expect.objectContaining({
        hostname: `docs.${getRoutingBaseDomain()}`,
        targetPath: "/docs",
        domainType: "free",
      }),
    ]);
  });

  it("routes a destination-less custom domain at the release root for a static deploy (#345)", () => {
    // The bug: a static (file-served) deploy has no port, so a Domains-tab
    // custom row carried neither targetPath nor targetPort. It was dropped as
    // "unroutable", leaving sites-enabled empty → every request hit the edge
    // default_server 404 even though the files were built. A static deploy must
    // default such a row to serving the release root.
    const planned = buildProjectRouteDomains({
      project: { slug: "portfolio" } as any,
      projectDomains: [
        { hostname: "site.example.com", domainType: "custom", verified: true } as any,
      ],
      publicEndpoints: [],
      runtimeName: "static",
      usesManagedRouting: true,
      isStatic: true,
    });

    expect(planned).toEqual([
      expect.objectContaining({
        hostname: "site.example.com",
        targetPath: "/",
        domainType: "custom",
      }),
    ]);
  });

  it("drops a destination-less custom domain for a NON-static deploy (no port/path to route)", () => {
    // Guard the fix: a port-app deploy with a destination-less row still has
    // nothing to proxy to, so it must keep being dropped — the "/" default is
    // static-only.
    const planned = buildProjectRouteDomains({
      project: { slug: "portfolio" } as any,
      projectDomains: [
        { hostname: "site.example.com", domainType: "custom", verified: true } as any,
      ],
      publicEndpoints: [],
      runtimeName: "docker",
      usesManagedRouting: true,
    });

    expect(planned).toEqual([]);
  });

  it("still routes a Domains-tab custom row alongside configured endpoints on a static deploy (#345)", () => {
    // Even when a static deploy DOES have public endpoints, a custom domain row
    // added later via the Domains tab never appears in publicEndpoints — so the
    // static path must fall through to the project's own domain rows too (the
    // `seen` set dedups anything already routed above).
    const planned = buildProjectRouteDomains({
      project: { slug: "portfolio" } as any,
      projectDomains: [
        { hostname: "extra.example.com", domainType: "custom", verified: true } as any,
      ],
      managedSlug: "portfolio",
      publicEndpoints: [{ targetPath: "/", domain: "portfolio", domainType: "free" }],
      runtimeName: "static",
      usesManagedRouting: true,
      isStatic: true,
    });

    const hostnames = planned.map((domain) => domain.hostname);
    expect(hostnames).toContain(`portfolio.${getRoutingBaseDomain()}`);
    expect(hostnames).toContain("extra.example.com");
    expect(planned.find((domain) => domain.hostname === "extra.example.com")?.targetPath).toBe("/");
  });

  it("keeps service route target ports on the planned route", () => {
    const planned = buildServiceRouteDomain({
      project: { slug: "my-app", name: "My App" } as any,
      service: {
        id: "svc_web",
        name: "web",
        exposed: true,
        exposedPort: "8080",
        customDomain: "api.example.com",
        domainType: "custom",
      } as any,
      runtimeName: "bare",
      usesManagedRouting: true,
    });

    expect(planned?.hostname).toBe("api.example.com");
    expect(planned?.targetPort).toBe(8080);
    expect(planned?.domainType).toBe("custom");
  });
});

describe("buildServiceRouteDomains — custom-domain SSL gate", () => {
  const project = { slug: "my-app", name: "My App" } as any;

  it("skips an operator-managed Compose route without losing its upstream port", () => {
    const hostname = "api.example.com";
    const context = {
      project, service: customSvc, runtimeName: "docker", usesManagedRouting: true,
      domainByHostname: new Map([[hostname, { hostname, verified: true, externalIngress: true, operatorManagedOrigin: true } as never]]),
    };
    expect(buildServiceRouteDomains(context)).toEqual([]);
    expect(buildServiceRouteDomains({ ...context, includeOperatorManaged: true })).toMatchObject([{ hostname }]);
  });

  it("does NOT provision SSL for a custom domain with no verified row (pending)", () => {
    // No domain map → row unknown → treated as unverified → no certbot attempt.
    const [route] = buildServiceRouteDomains({
      project,
      service: customSvc,
      runtimeName: "bare",
      usesManagedRouting: true,
    });
    expect(route?.hostname).toBe("api.example.com");
    expect(route?.domainType).toBe("custom");
    expect(route?.requiresSslTooling).toBe(true);
    expect(route?.provisionSsl).toBe(false);
    expect(route?.verified).toBe(false);
  });

  it("provisions SSL only once the custom domain row is verified", () => {
    const domainByHostname = new Map<string, any>([
      ["api.example.com", { hostname: "api.example.com", verified: true }],
    ]);
    const [route] = buildServiceRouteDomains({
      project,
      service: customSvc,
      runtimeName: "bare",
      usesManagedRouting: true,
      domainByHostname,
    });
    expect(route?.requiresSslTooling).toBe(true);
    expect(route?.provisionSsl).toBe(true);
    expect(route?.verified).toBe(true);
  });

  it("canonicalizes a scheme/slash-dressed custom domain to the stored host", () => {
    const [route] = buildServiceRouteDomains({
      project,
      service: { ...customSvc, customDomain: "HTTPS://Api.Example.com/" },
      runtimeName: "bare",
      usesManagedRouting: true,
    });
    // Matches the normalized row key so verify/SSL/register all agree.
    expect(route?.hostname).toBe("api.example.com");
  });
});

// The atomic invariant: an EXPOSED free service is never silently unrouted just
// because no slug was chosen. Before the fix the empty-free primary was dropped
// by resolveServicePublicEndpoints, so a compose service deployed running but
// with no route. Now buildServiceRouteDomains synthesizes the default subdomain.
describe("buildServiceRouteDomains — exposed free service with no slug", () => {
  const project = { slug: "my-app", name: "My App" } as any;
  const freeSvc = {
    id: "svc_api",
    name: "api",
    exposed: true,
    exposedPort: "3000",
    domain: null,
    domainType: "free",
    publicEndpoints: [],
  } as any;

  it("plans a route at the default <project>-<service> subdomain", () => {
    const [route] = buildServiceRouteDomains({
      project,
      service: freeSvc,
      runtimeName: "bare",
      usesManagedRouting: true,
    });
    expect(route?.hostname).toBe(`my-app-api.${getRoutingBaseDomain()}`);
    expect(route?.domainType).toBe("free");
    expect(route?.targetPort).toBe(3000);
  });

  it("collapses a 'web' service to the bare project label (compose shortcut)", () => {
    const [route] = buildServiceRouteDomains({
      project,
      service: { ...freeSvc, id: "svc_web", name: "web" },
      runtimeName: "bare",
      usesManagedRouting: true,
    });
    expect(route?.hostname).toBe(`my-app.${getRoutingBaseDomain()}`);
  });

  it("still plans nothing on a box that does not do managed routing", () => {
    expect(
      buildServiceRouteDomains({
        project,
        service: freeSvc,
        runtimeName: "bare",
        usesManagedRouting: false,
      }),
    ).toEqual([]);
  });
});

describe("resolveRouteDestination", () => {
  // Pins the caveats the dedup audit flagged as load-bearing when this ternary
  // was collapsed out of buildProjectRouteDomains' two loops.
  it("prefers an explicit path over a port ON A STATIC DEPLOY", () => {
    expect(resolveRouteDestination({ targetPath: "/api", targetPort: 3000 }, true)).toEqual({
      targetPath: "/api",
    });
  });

  /**
   * THE REGRESSION THAT SHIPPED. `domain.targetPath` is persisted, so a hostname
   * that once served a static subpath keeps it forever. When a port-based app was
   * later deployed to that same hostname, the row carried BOTH — violating the
   * "exactly one of port / targetPath" invariant — and this function used to test
   * `targetPath` first and unconditionally, so the stale path won.
   *
   * The consequence was not a partial vhost: `registerRoute` overwrote the file
   * completely and correctly, as STATIC. Redeploying a Next.js server app onto a
   * hostname that had once served static files brought the OLD static site back,
   * while the new container ran healthy and the deploy reported green.
   *
   * It was self-healing in the wrong direction too: the plan derived `targetPath`
   * from the row and the reconcile wrote the plan back to the row, so
   * `expected === existing` and the stale column could never be cleared.
   */
  it("ignores a stale path and uses the live port on a NON-static deploy", () => {
    expect(resolveRouteDestination({ targetPath: "/api", targetPort: 3000 }, false)).toEqual({
      targetPort: 3000,
    });
  });

  it("treats an unstated deploy shape as non-static — a dropped route is visible, wrong content is not", () => {
    // Production always states it. If a future caller forgets, failing toward "no
    // destination" surfaces as an unrouted domain; failing toward the stored path
    // would silently serve a previous project's files.
    expect(resolveRouteDestination({ targetPath: "/api", targetPort: 3000 })).toEqual({
      targetPort: 3000,
    });
  });

  it("a non-static deploy with ONLY a stale path has no destination at all", () => {
    // Nothing to proxy to and files are not what this deploy serves — better an
    // unrouted domain the operator can see than the old static site coming back.
    expect(resolveRouteDestination({ targetPath: "/docs" }, false)).toBeUndefined();
  });

  it("uses an explicit port when there is no path", () => {
    expect(resolveRouteDestination({ targetPort: 8080 })).toEqual({ targetPort: 8080 });
  });

  it("treats a NULL port (portless nullable DB row) as absent — never {targetPort: null}", () => {
    // The whole reason the check is `!= null` not `!== undefined`: a null here
    // must NOT produce a route with a broken upstream.
    expect(resolveRouteDestination({ targetPort: null })).toBeUndefined();
  });

  it("keeps port 0 as an explicit port (not falsy-dropped)", () => {
    expect(resolveRouteDestination({ targetPort: 0 })).toEqual({ targetPort: 0 });
  });

  it("lets an empty-string path fall through to the port branch", () => {
    expect(resolveRouteDestination({ targetPath: "", targetPort: 5000 })).toEqual({
      targetPort: 5000,
    });
  });

  it("falls back to the release root only for a static deploy", () => {
    expect(resolveRouteDestination({}, true)).toEqual({ targetPath: "/" });
    expect(resolveRouteDestination({})).toBeUndefined();
    expect(resolveRouteDestination({ targetPort: null }, true)).toEqual({ targetPath: "/" });
  });
});

describe("resolveServiceEndpointHostname", () => {
  const project = { slug: "my-app", name: "My App" } as any;
  const service = { name: "web", kind: "compose" } as any;

  it("normalizes a custom endpoint's domain", () => {
    expect(
      resolveServiceEndpointHostname(
        project,
        service,
        { domainType: "custom", customDomain: "HTTPS://Api.Example.com/" },
        true,
      ),
    ).toBe("api.example.com");
  });

  it("returns null for a custom endpoint with no customDomain — even when managed routing is on (terminal branch, must NOT fall through to a free hostname)", () => {
    expect(
      resolveServiceEndpointHostname(project, service, { domainType: "custom" }, true),
    ).toBeNull();
  });

  it("builds a managed <label>.<baseDomain> host for a free endpoint under managed routing", () => {
    expect(
      resolveServiceEndpointHostname(project, service, { domainType: "free", domain: "web" }, true),
    ).toBe(`web.${getRoutingBaseDomain()}`);
  });

  it("returns null for a free endpoint when the box does not do managed routing", () => {
    expect(
      resolveServiceEndpointHostname(project, service, { domainType: "free", domain: "web" }, false),
    ).toBeNull();
  });
});

describe("serviceCustomHostnames", () => {
  it("returns configured custom hostnames regardless of exposed state", () => {
    expect(serviceCustomHostnames(customSvc)).toEqual(["api.example.com"]);
    // Unexposed but still configured → hostname is still reported (drives the
    // config-based domain-row lifecycle, not routing state).
    expect(serviceCustomHostnames({ ...customSvc, exposed: false })).toEqual(["api.example.com"]);
  });

  it("is empty for a free/host-managed service", () => {
    expect(
      serviceCustomHostnames({ ...customSvc, domainType: "free", customDomain: null, domain: "web" } as any),
    ).toEqual([]);
  });
});

describe("createTrackedSslProvider (deploy-time issuance)", () => {
  beforeEach(() => vi.clearAllMocks());

  const sslWith = (result: any, opts: { throws?: string } = {}) =>
    ({
      provisionCert: vi.fn(async () => {
        if (opts.throws) throw new Error(opts.throws);
        return result;
      }),
      renewCert: vi.fn(),
      verifyCert: vi.fn().mockResolvedValue(
        result ?? {
          domain: "app.example.com",
          verified: false,
          expiresAt: "",
          issuer: "",
          reason: "missing",
        },
      ),
      installCert: vi.fn(),
    }) as any;

  const mapWith = (row: any) => new Map([["app.example.com", row]]) as any;

  it("marks an unverified domain verified+active on a successful first issuance", async () => {
    const ssl = sslWith({
      domain: "app.example.com",
      verified: true,
      expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(),
      issuer: "Let's Encrypt",
    });
    const tracked = createTrackedSslProvider(
      ssl,
      mapWith({ id: "dom_1", verified: false, sslStatus: "none" }),
    );
    const r = await tracked.provisionCert("app.example.com");
    expect(r.verified).toBe(true);
    expect(repos.domain.markVerifiedActive).toHaveBeenCalledWith(
      "dom_1",
      expect.objectContaining({ sslStatus: "active", sslIssuer: "Let's Encrypt" }),
    );
    // No promote (never steal an existing primary) and no error write on success.
    expect((repos.domain.markVerifiedActive as any).mock.calls[0][1].promote).toBeUndefined();
    expect(repos.domain.updateSsl).not.toHaveBeenCalled();
  });

  it("marks Action Required (sslStatus=error + reason) when a first attempt fails", async () => {
    const ssl = sslWith(null, { throws: "DNS is not pointing here yet" });
    const tracked = createTrackedSslProvider(
      ssl,
      mapWith({ id: "dom_1", verified: false, sslStatus: "none" }),
    );
    const r = await tracked.provisionCert("app.example.com");
    expect(r.verified).toBe(false);
    expect(repos.domain.recordSslFailure).toHaveBeenCalledWith(
      "dom_1",
      expect.stringContaining("DNS is not pointing here"),
      "invalid",
    );
    expect(repos.domain.markVerifiedActive).not.toHaveBeenCalled();
  });

  it("records a verified domain's failed issuance instead of leaving it provisioning", async () => {
    const ssl = sslWith({
      domain: "app.example.com",
      verified: false,
      expiresAt: "",
      issuer: "",
      reason: "missing",
    });
    const tracked = createTrackedSslProvider(
      ssl,
      mapWith({ id: "dom_1", verified: true, sslStatus: "active" }),
    );
    await tracked.provisionCert("app.example.com");
    expect(repos.domain.recordSslFailure).toHaveBeenCalledWith(
      "dom_1",
      expect.stringContaining("No usable HTTPS certificate"),
      "invalid",
    );
    expect(repos.domain.updateSsl).not.toHaveBeenCalled();
  });

  it("writes nothing when TLS is handled elsewhere (not_local)", async () => {
    const ssl = sslWith({
      domain: "app.example.com",
      verified: true,
      expiresAt: "",
      issuer: "",
      reason: "not_local",
    });
    const tracked = createTrackedSslProvider(
      ssl,
      mapWith({ id: "dom_1", verified: false, sslStatus: "none" }),
    );
    await tracked.provisionCert("app.example.com");
    expect(repos.domain.updateSsl).not.toHaveBeenCalled();
    expect(repos.domain.markVerifiedActive).not.toHaveBeenCalled();
  });

  it("does not replace a failed issuance with provisioning during a later read-only probe", async () => {
    const tracked = createTrackedSslProvider(
      sslWith({ verified: false, expiresAt: "", reason: "missing" }),
      mapWith({ id: "dom_1", verified: true, sslStatus: "error" }),
    );
    await tracked.verifyCert("app.example.com");
    expect(repos.domain.updateSsl).not.toHaveBeenCalled();
    expect(repos.domain.recordSslFailure).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The first-deploy issuance hole. Both pipelines build the route plan from the
// domain rows read BEFORE they ensure a row per planned route, so a hostname the
// deploy mints itself was planned with `domainRow === undefined` and the
// `sslStatus === "none"` half of the gate evaluated `undefined === "none"` →
// false. `provisionSsl` came out FALSE for exactly the case it exists to cover,
// and registerResolvedRoutes then skipped issuance in silence — no cert, no log
// line, domain left Pending. Compose felt it every time: `syncFromCompose` writes
// a service's routing columns and no domain row, so the row is ALWAYS created by
// the deploy.
// ─────────────────────────────────────────────────────────────────────────────
describe("withEnsuredDomainRecord", () => {
  const plannedCustom = (over: Record<string, unknown> = {}) =>
    ({
      hostname: "api.example.com",
      tls: true,
      requiresSslTooling: true,
      provisionSsl: false,
      terminatesTlsLocally: true,
      isCloud: false,
      targetPort: 4010,
      domainType: "custom",
      verified: false,
      ...over,
    }) as any;

  it("turns provisionSsl ON for a row this deploy just minted (sslStatus none)", () => {
    const out = withEnsuredDomainRecord(plannedCustom(), {
      id: "dom_1",
      verified: false,
      sslStatus: "none",
    } as any);
    expect(out.provisionSsl).toBe(true);
    expect(out.verified).toBe(false);
  });

  it("treats a MISSING sslStatus as 'none' — a row assembled from insert values carries undefined", () => {
    const out = withEnsuredDomainRecord(plannedCustom(), {
      id: "dom_1",
      verified: false,
    } as any);
    expect(out.provisionSsl).toBe(true);
  });

  it("does NOT re-attempt an unverified row whose first issuance already failed", () => {
    const out = withEnsuredDomainRecord(plannedCustom(), {
      id: "dom_1",
      verified: false,
      sslStatus: "error",
    } as any);
    expect(out.provisionSsl).toBe(false);
  });

  it("issues for a verified row regardless of its ssl state", () => {
    const out = withEnsuredDomainRecord(plannedCustom(), {
      id: "dom_1",
      verified: true,
      sslStatus: "provisioning",
    } as any);
    expect(out.provisionSsl).toBe(true);
    expect(out.verified).toBe(true);
  });

  it("never issues when the route needs no certbot (external ingress / manual SSL / free host)", () => {
    const out = withEnsuredDomainRecord(
      plannedCustom({ requiresSslTooling: false }),
      { id: "dom_1", verified: true, sslStatus: "none" } as any,
    );
    expect(out.provisionSsl).toBe(false);
  });

  it("leaves the plan untouched when there is no row to write cert status onto", () => {
    const route = plannedCustom();
    expect(withEnsuredDomainRecord(route, null)).toBe(route);
  });

  it("keeps a managed *.opsh.io route verified even if its row says otherwise", () => {
    const out = withEnsuredDomainRecord(
      plannedCustom({ isCloud: true, verified: true, requiresSslTooling: false }),
      { id: "dom_1", verified: false, sslStatus: "none" } as any,
    );
    expect(out.verified).toBe(true);
    expect(out.provisionSsl).toBe(false);
  });
});

// A registered route with no certificate was the one routing outcome nothing
// reported: registerRoute SUCCEEDS without a cert (the edge keeps a bootstrap
// self-signed cert on :443) and the issuance failure is caught and only logged,
// so the deploy went green with HTTPS serving a self-signed cert.
describe("collectUncertifiedRouteWarnings", () => {
  const route = (hostname: string, over: Record<string, unknown> = {}) =>
    ({
      hostname,
      tls: true,
      requiresSslTooling: true,
      provisionSsl: true,
      terminatesTlsLocally: true,
      isCloud: false,
      targetPort: 4010,
      domainType: "custom",
      ...over,
    }) as any;
  const rows = (...entries: Array<[string, Record<string, unknown>]>) =>
    new Map(entries.map(([hostname, row]) => [hostname, { hostname, ...row } as any]));

  it("flags a routed custom domain that holds no certificate", () => {
    const out = collectUncertifiedRouteWarnings(
      [route("api.example.com")],
      rows(["api.example.com", { verified: false, sslStatus: "none" }]),
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("api.example.com");
    expect(out[0]).toContain("no usable HTTPS certificate was found");
    expect(out[0]).not.toContain("DNS");
  });

  it("prefers the row's recorded failure reason when there is one", () => {
    const out = collectUncertifiedRouteWarnings(
      [route("api.example.com")],
      rows([
        "api.example.com",
        { verified: false, sslStatus: "error", lastVerifyError: "rate limited by Let's Encrypt" },
      ]),
    );
    expect(out).toEqual(["api.example.com: rate limited by Let's Encrypt"]);
  });

  it("says nothing about a domain whose certificate is active", () => {
    expect(
      collectUncertifiedRouteWarnings(
        [route("api.example.com")],
        rows(["api.example.com", { verified: true, sslStatus: "active" }]),
      ),
    ).toEqual([]);
  });

  it("says nothing about a host whose TLS terminates upstream (managed edge / external ingress)", () => {
    expect(
      collectUncertifiedRouteWarnings(
        [route("app.opsh.io", { terminatesTlsLocally: false })],
        rows(["app.opsh.io", { verified: true, sslStatus: "none" }]),
      ),
    ).toEqual([]);
  });

  it("says nothing about a route with no recorded row", () => {
    expect(collectUncertifiedRouteWarnings([route("api.example.com")], rows())).toEqual([]);
  });

  it("reports a hostname once even when several services route it", () => {
    const out = collectUncertifiedRouteWarnings(
      [route("api.example.com"), route("API.example.com")],
      rows(["api.example.com", { verified: false, sslStatus: "none" }]),
    );
    expect(out).toHaveLength(1);
  });

  it("says nothing about a host whose TLS is recorded as terminated upstream", () => {
    expect(
      collectUncertifiedRouteWarnings(
        [route("api.example.com")],
        rows(["api.example.com", { verified: true, sslStatus: "external" }]),
      ),
    ).toEqual([]);
  });

  // Telling the operator both "isn't routed" and "is routed but has no HTTPS"
  // about ONE hostname is two contradictory instructions for one problem. The
  // unrouted report wins — a host with no vhost has no certificate either.
  it("stays silent about a hostname already reported as unrouted", () => {
    const out = collectUncertifiedRouteWarnings(
      [route("api.example.com")],
      rows(["api.example.com", { verified: false, sslStatus: "none" }]),
      new Set(["api.example.com"]),
    );
    expect(out).toEqual([]);
  });

  it("still reports the OTHER hostnames of a deploy that had one unrouted", () => {
    const out = collectUncertifiedRouteWarnings(
      [route("api.example.com"), route("app.example.com")],
      rows(
        ["api.example.com", { verified: false, sslStatus: "none" }],
        ["app.example.com", { verified: false, sslStatus: "none" }],
      ),
      new Set(["api.example.com"]),
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("app.example.com");
  });
});

describe("routeWarningHostnames", () => {
  it("reads the hostname out of the shared `<hostname>: <reason>` shape", () => {
    expect([
      ...routeWarningHostnames([
        "api.example.com: DNS problem: NXDOMAIN looking up A for api.example.com",
        "app.example.com: Timeout during connect",
      ]),
    ]).toEqual(["api.example.com", "app.example.com"]);
  });

  it("lowercases so it matches the route keys the audit compares against", () => {
    expect(routeWarningHostnames(["API.Example.com: boom"]).has("api.example.com")).toBe(true);
  });

  it("takes the whole string when a warning carries no reason", () => {
    expect(routeWarningHostnames(["api.example.com"]).has("api.example.com")).toBe(true);
  });

  it("drops an empty prefix rather than adding a blank hostname", () => {
    expect(routeWarningHostnames([": orphaned reason", ""]).size).toBe(0);
  });
});
