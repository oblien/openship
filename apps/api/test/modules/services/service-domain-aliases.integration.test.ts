import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ edge: vi.fn(), freeGate: vi.fn() }));
vi.mock("@repo/platform/engine/lib/platform-config", async (original) => ({
  ...(await original<typeof import("@repo/platform/engine/lib/platform-config")>()),
  platform: () => ({ runtime: { name: "docker" } }),
}));
vi.mock("@repo/platform/engine/lib/route-apply.service", async (original) => ({
  ...(await original<typeof import("@repo/platform/engine/lib/route-apply.service")>()),
  reconcileProjectRoutes: h.edge,
}));
vi.mock("@repo/platform/engine/lib/free-domain-guard", async (original) => ({
  ...(await original<typeof import("@repo/platform/engine/lib/free-domain-guard")>()),
  assertFreeEndpointsAllowed: h.freeGate,
}));
vi.mock("@repo/platform/engine/modules/domains/domain.service", async (original) => ({
  ...(await original<typeof import("@repo/platform/engine/modules/domains/domain.service")>()),
  reuseServerCertForDomain: vi.fn().mockResolvedValue(false),
}));

import { repos, seedOwner } from "../jobs/_harness";
import {
  syncComposeServices,
  updateService,
} from "@repo/platform/engine/modules/services/service.service";
import type { ServicePublicEndpoint } from "@repo/db";

beforeEach(() => {
  vi.clearAllMocks();
  h.edge.mockReset().mockResolvedValue(undefined);
  h.freeGate.mockReset().mockResolvedValue(undefined);
});

async function seed(apex = false, cloud = false) {
  const actor = await seedOwner();
  const group = await repos.projectGroup.create({
    organizationId: actor.orgId,
    name: "Aliases",
    slug: actor.orgId,
  });
  const workspace = cloud
    ? await repos.cloudWorkspace.create({ organizationId: actor.orgId, name: "Managed Cloud" })
    : null;
  const server = workspace ? await repos.server.findByWorkspace(workspace.id, actor.orgId) : null;
  const project = await repos.project.create({
    ...(workspace && { workspaceId: workspace.id, serverId: server!.id }),
    organizationId: actor.orgId,
    groupId: group.id,
    name: "Web",
    slug: actor.orgId,
  });
  const label = project.id.replace(/[^a-z0-9]/gi, "").toLowerCase();
  const primary = apex ? `${label}.com` : `${label}.example.com`;
  const alias = apex ? `www.${primary}` : `alias-${label}.example.com`;
  const endpoints: ServicePublicEndpoint[] = [
    { port: 4000, domainType: "custom", customDomain: primary },
  ];
  const service = await repos.service.create({
    projectId: project.id,
    name: "web",
    kind: "compose",
    image: "nginx:alpine",
    enabled: true,
    exposed: true,
    exposedPort: "4000",
    domainType: "custom",
    customDomain: primary,
    publicEndpoints: endpoints,
  });
  const domain = await repos.domain.create({
    projectId: project.id,
    serviceId: service.id,
    hostname: primary,
    targetPort: 4000,
    domainType: "custom",
    isPrimary: true,
    verified: true,
    status: "active",
    sslStatus: "active",
  });
  const storedDomain = (await repos.domain.findById(domain.id))!;
  return {
    ctx: { organizationId: actor.orgId, userId: actor.userId } as never,
    project,
    service,
    domain: storedDomain,
    primary,
    alias,
    endpoints,
  };
}

describe("generated service aliases", () => {
  async function seedAlias() {
    const s = await seed(false, true);
    const routes: ServicePublicEndpoint[] = [
      ...s.endpoints, { port: 4000, domainType: "free", domain: s.primary.split(".")[0] },
    ];
    await updateService(s.ctx, s.project.id, s.service.id, { publicEndpoints: routes });
    const applied = h.edge.mock.calls.at(-1)?.[1];
    const { hostname } = applied.registers.find((r: { hostname: string }) => r.hostname !== s.primary);
    // A successful deployment materializes a generated domain row.
    const row = await repos.domain.create({
      projectId: s.project.id, serviceId: s.service.id, hostname, targetPort: 4000,
      domainType: "free", isPrimary: false, verified: true, status: "active",
    });
    const receipt = { removedHostnames: new Set([hostname]) };
    h.edge.mockResolvedValue(receipt);
    const retire = () => updateService(s.ctx, s.project.id, s.service.id, { publicEndpoints: s.endpoints });
    return { ...s, routes, row, retire, receipt };
  }

  it("retires the released alias and preserves the verified domain on the same port", async () => {
    const s = await seedAlias();
    await s.retire();
    expect(h.edge.mock.calls.at(-1)?.[1].removes).toContainEqual({ hostname: s.row.hostname, isCustomDomain: false });
    expect(await repos.domain.findById(s.domain.id)).toEqual(s.domain);
    expect(await repos.domain.findById(s.row.id)).toBeFalsy();
  });

  it("keeps the row when no managed binding confirmed its removal", async () => {
    const s = await seedAlias();
    h.edge.mockResolvedValueOnce(undefined);
    await s.retire();
    expect(await repos.domain.findById(s.row.id)).toBeTruthy();
  });

  it("keeps the row when Edge removal fails", async () => {
    const s = await seedAlias();
    h.edge.mockRejectedValueOnce(new Error("Edge temporarily unavailable"));
    await s.retire();
    expect(await repos.domain.findById(s.row.id)).toBeTruthy();
  });

  it("keeps the row when the service is paused", async () => {
    const s = await seedAlias();
    await updateService(s.ctx, s.project.id, s.service.id, { enabled: false });
    expect(await repos.domain.findById(s.row.id)).toBeTruthy();
  });

  it("keeps the row if a newer edit restored the alias during Edge removal", async () => {
    const s = await seedAlias();
    h.edge.mockImplementationOnce(async () => {
      await repos.service.update(s.service.id, { publicEndpoints: s.routes });
      return s.receipt;
    });
    await s.retire();
    expect((await repos.service.findById(s.service.id))?.publicEndpoints).toEqual(s.routes);
    expect(await repos.domain.findById(s.row.id)).toBeTruthy();
  });

  it("keeps a row reassigned to the project during Edge removal", async () => {
    const s = await seedAlias();
    h.edge.mockImplementationOnce(async () => {
      await repos.domain.update(s.row.id, { serviceId: null });
      return s.receipt;
    });
    await s.retire();
    expect(await repos.domain.findById(s.row.id)).toMatchObject({ serviceId: null });
  });
});

describe("same-port service domains with real persistence", () => {
  it("allows redirects to a verified operator origin but refuses to redirect that origin", async () => {
    const s = await seed(true);
    await repos.domain.update(s.domain.id, { externalIngress: true, operatorManagedOrigin: true });
    await expect(updateService(s.ctx, s.project.id, s.service.id, {
      publicEndpoints: [
        { ...s.endpoints[0]!, redirectTo: s.alias, redirectStatus: 301 },
        { ...s.endpoints[0]!, customDomain: s.alias },
      ],
    })).rejects.toThrow(/Return the origin route/);
    expect((await repos.service.findById(s.service.id))?.publicEndpoints).toEqual(s.service.publicEndpoints);
    expect(await repos.domain.findByHostname(s.alias)).toBeUndefined();
    expect(h.edge).not.toHaveBeenCalled();

    await updateService(s.ctx, s.project.id, s.service.id, {
      publicEndpoints: [
        ...s.endpoints,
        { ...s.endpoints[0]!, customDomain: s.alias, redirectTo: s.primary, redirectStatus: 301 },
      ],
    });
    expect(await repos.domain.findById(s.domain.id)).toMatchObject({
      operatorManagedOrigin: true, verified: true, redirectTo: null,
    });
    expect(h.edge.mock.calls.at(-1)?.[1].registers).toContainEqual(expect.objectContaining({
      hostname: s.alias, redirectHost: { target: s.primary, statusCode: 301 },
    }));
  });

  it("enables www, changes its direction and disables it without resetting the root certificate", async () => {
    const s = await seed(true);
    const bare = { ...s.endpoints[0]!, redirectTo: "" };
    const www = { ...bare, customDomain: s.alias, redirectTo: s.primary, redirectStatus: 301 };
    await updateService(s.ctx, s.project.id, s.service.id, { publicEndpoints: [bare, www] });
    expect(await repos.domain.findById(s.domain.id)).toEqual({
      ...s.domain,
      updatedAt: expect.any(Date),
    });
    expect(await repos.domain.findByHostname(s.alias)).toMatchObject({
      verified: false,
      redirectTo: s.primary,
      redirectStatus: 301,
    });
    expect(h.edge.mock.calls.at(-1)?.[1].registers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          hostname: s.alias,
          redirectHost: { target: s.primary, statusCode: 301 },
        }),
      ]),
    );

    // Reverse the pair in one write: the newly serving hostname must explicitly
    // clear its previous redirect before the root can redirect to it.
    await updateService(s.ctx, s.project.id, s.service.id, {
      publicEndpoints: [
        { ...bare, customDomain: s.alias },
        { ...bare, redirectTo: s.alias, redirectStatus: 301 },
      ],
    });
    expect(await repos.domain.findByHostname(s.alias)).toMatchObject({ redirectTo: null });
    expect(await repos.domain.findById(s.domain.id)).toMatchObject({
      redirectTo: s.alias,
      verified: true,
      sslStatus: "active",
    });

    await updateService(s.ctx, s.project.id, s.service.id, { publicEndpoints: [bare, www] });
    await updateService(s.ctx, s.project.id, s.service.id, { publicEndpoints: [bare] });
    expect(await repos.domain.findByHostname(s.alias)).toBeUndefined();
    expect(await repos.domain.findById(s.domain.id)).toMatchObject({
      hostname: s.primary,
      redirectTo: null,
      verified: true,
      status: "active",
      sslStatus: "active",
    });
    expect(h.edge.mock.calls.at(-1)?.[1].removes).toEqual([
      { hostname: s.alias, isCustomDomain: true },
    ]);
    expect(
      h.edge.mock.calls.at(-1)?.[1].registers.map((route: { hostname: string }) => route.hostname),
    ).toEqual([s.primary]);
  });

  it("adds an alias without removing the verified primary and removes only the chosen alias", async () => {
    const s = await seed();
    const routes: ServicePublicEndpoint[] = [
      ...s.endpoints,
      { port: 4000, domainType: "custom", customDomain: s.alias },
    ];
    await updateService(s.ctx, s.project.id, s.service.id, { publicEndpoints: routes });
    expect(await repos.service.findById(s.service.id)).toMatchObject({
      exposedPort: "4000",
      customDomain: s.primary,
      publicEndpoints: routes,
    });
    expect(await repos.domain.findById(s.domain.id)).toEqual(s.domain);
    expect(await repos.domain.findByHostname(s.alias)).toMatchObject({
      projectId: s.project.id,
      serviceId: s.service.id,
      targetPort: 4000,
      verified: false,
    });
    const apply = h.edge.mock.calls.at(-1)?.[1];
    expect(apply?.registers.map((route: { hostname: string }) => route.hostname)).toEqual([
      s.primary,
      s.alias,
    ]);
    expect(apply?.removes).toEqual([]);

    await updateService(s.ctx, s.project.id, s.service.id, {
      publicEndpoints: [routes[1]!, routes[0]!],
    });
    expect(await repos.service.findById(s.service.id)).toMatchObject({
      customDomain: s.alias,
      publicEndpoints: [routes[1]!, routes[0]!],
    });
    expect(await repos.domain.findById(s.domain.id)).toEqual(s.domain);
    expect(h.edge.mock.calls.at(-1)?.[1].removes).toEqual([]);

    await updateService(s.ctx, s.project.id, s.service.id, { publicEndpoints: s.endpoints });
    expect(await repos.domain.findByHostname(s.alias)).toBeUndefined();
    expect(await repos.domain.findById(s.domain.id)).toEqual(s.domain);
    expect(h.edge.mock.calls.at(-1)?.[1].removes).toEqual([
      { hostname: s.alias, isCustomDomain: true },
    ]);
  });

  it("refuses a gated alias before changing service configuration or domain rows", async () => {
    const s = await seed();
    const before = await repos.service.findById(s.service.id);
    const alias = `alias-${s.primary.split(".")[0]}`;
    h.freeGate.mockRejectedValueOnce(new Error("Cloud connection required"));
    await expect(
      updateService(s.ctx, s.project.id, s.service.id, {
        publicEndpoints: [...s.endpoints, { port: 4000, domainType: "free", domain: alias }],
      }),
    ).rejects.toThrow("Cloud connection required");
    expect(await repos.service.findById(s.service.id)).toEqual(before);
    expect(await repos.domain.listByProject(s.project.id)).toEqual([s.domain]);
    expect(h.edge).not.toHaveBeenCalled();
    expect(h.freeGate.mock.calls.at(-1)?.[1]).toEqual([
      { port: 4000, domainType: "free", domain: alias },
    ]);
  });

  it("keeps the complete saved configuration and old domain when edge application fails", async () => {
    const s = await seed();
    const routes: ServicePublicEndpoint[] = [
      ...s.endpoints,
      { port: 4000, domainType: "custom", customDomain: s.alias },
    ];
    h.edge.mockRejectedValueOnce(new Error("Edge temporarily unavailable"));
    await updateService(s.ctx, s.project.id, s.service.id, { publicEndpoints: routes });
    expect((await repos.service.findById(s.service.id))?.publicEndpoints).toEqual(routes);
    expect(await repos.domain.findById(s.domain.id)).toEqual(s.domain);
    expect(h.edge.mock.calls.at(-1)?.[1].removes).toEqual([]);
  });
});

it("persists a portless www redirect and registers it through the shared route path", async () => {
  const s = await seed();
  const redirect = {
    domainType: "custom" as const,
    customDomain: s.alias,
    redirectTo: s.primary,
    redirectStatus: 301 as const,
  };
  await updateService(s.ctx, s.project.id, s.service.id, {
    publicEndpoints: [...s.endpoints, redirect],
  });
  const stored = (await repos.service.findById(s.service.id))!;
  expect(stored.publicEndpoints).toEqual([...s.endpoints, redirect]);
  expect(await repos.domain.findByHostname(s.alias)).toMatchObject({
    serviceId: s.service.id,
    redirectTo: s.primary,
    redirectStatus: 301,
  });
  expect(h.edge.mock.calls.at(-1)?.[1].registers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        hostname: s.alias,
        redirectHost: { target: s.primary, statusCode: 301 },
      }),
    ]),
  );
  const { buildServiceRouteDomains } = await import("@repo/platform/engine/lib/routing-domains");
  for (const runtimeName of ["docker", "cloud-docker"]) {
    const planned = buildServiceRouteDomains({
      project: s.project,
      service: stored,
      runtimeName,
      usesManagedRouting: true,
    });
    expect(planned.find((route) => route.hostname === s.alias)).toMatchObject({
      redirectTo: s.primary,
      redirectStatus: 301,
    });
  }
  // Editing to "serve app" clears both saved intent and the derived Domain row.
  h.edge.mockClear();
  await updateService(s.ctx, s.project.id, s.service.id, {
    publicEndpoints: [...s.endpoints, { ...redirect, port: 4000, redirectTo: "" }],
  });
  expect(await repos.domain.findByHostname(s.alias)).toMatchObject({
    redirectTo: null,
    redirectStatus: null,
  });
  expect(
    h.edge.mock.calls
      .at(-1)?.[1]
      .registers.find((route: { hostname: string }) => route.hostname === s.alias),
  ).not.toHaveProperty("redirectHost");
});

it.each(["foreign", "self", "cycle", "invalid status"])(
  "rejects %s redirects before service or domain writes",
  async (kind) => {
    const s = await seed();
    const endpoints = [
      ...structuredClone(s.endpoints),
      {
        domainType: "custom" as const,
        customDomain: s.alias,
        redirectTo:
          kind === "foreign" ? "outside.example.com" : kind === "self" ? s.alias : s.primary,
        redirectStatus: kind === "invalid status" ? 200 : 301,
      },
    ];
    if (kind === "cycle") Object.assign(endpoints[0], { redirectTo: s.alias });
    await expect(
      updateService(s.ctx, s.project.id, s.service.id, { publicEndpoints: endpoints } as never),
    ).rejects.toThrow();
    expect((await repos.service.findById(s.service.id))!.publicEndpoints).toEqual(s.endpoints);
    expect(await repos.domain.findByHostname(s.alias)).toBeUndefined();
    expect(h.edge).not.toHaveBeenCalled();
  },
);

it("preserves a legacy API redirect during unrelated service route edits", async () => {
  const s = await seed();
  await repos.domain.create({
    projectId: s.project.id,
    serviceId: s.service.id,
    hostname: s.alias,
    domainType: "custom",
    redirectTo: s.primary,
    redirectStatus: 308,
  });
  const routes = [...s.endpoints, { ...s.endpoints[0]!, customDomain: s.alias }];
  await repos.service.update(s.service.id, { publicEndpoints: routes });
  await updateService(s.ctx, s.project.id, s.service.id, { exposed: true });
  expect(await repos.domain.findByHostname(s.alias)).toMatchObject({
    redirectTo: s.primary,
    redirectStatus: 308,
  });
  expect(h.edge.mock.calls.at(-1)?.[1].registers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        hostname: s.alias,
        redirectHost: { target: s.primary, statusCode: 308 },
      }),
    ]),
  );
});

it.each([{}, { name: "renamed-web" }])(
  "rejects a scalar hostname edit that removes a redirect target (%j)",
  async (extra) => {
    const s = await seed();
    await updateService(s.ctx, s.project.id, s.service.id, {
      publicEndpoints: [
        ...s.endpoints,
        { domainType: "custom", customDomain: s.alias, redirectTo: s.primary, redirectStatus: 301 },
      ],
    });
    const before = await repos.service.findById(s.service.id);
    h.edge.mockClear();
    await expect(
      updateService(s.ctx, s.project.id, s.service.id, {
        customDomain: `renamed-${s.primary}`,
        ...extra,
      }),
    ).rejects.toThrow();
    expect(await repos.service.findById(s.service.id)).toEqual(before);
    expect(await repos.domain.findById(s.domain.id)).toEqual(s.domain);
    expect(h.edge).not.toHaveBeenCalled();
  },
);
it("preserves an API redirect on an endpoint previously set to serve during unrelated edits", async () => {
  const s = await seed();
  const routes = [
    { ...s.endpoints[0]!, redirectTo: "" },
    { ...s.endpoints[0]!, customDomain: s.alias, redirectTo: "" },
  ];
  await updateService(s.ctx, s.project.id, s.service.id, { publicEndpoints: routes });
  // Exercise the actual POST /domains handler, using external ingress to avoid IP discovery.
  const { addDomain } = await import("@repo/platform/engine/modules/domains/domain.service");
  const result = await addDomain(s.ctx, {
    projectId: s.project.id,
    hostname: s.alias,
    redirectTo: s.primary,
    redirectStatus: 308,
    externalIngress: true,
  });
  expect(result.domain).toMatchObject({ redirectTo: s.primary, redirectStatus: 308 });
  expect((await repos.service.findById(s.service.id))?.publicEndpoints?.[1]).toMatchObject({
    redirectTo: s.primary,
    redirectStatus: 308,
  });
  h.edge.mockClear();
  await updateService(s.ctx, s.project.id, s.service.id, { exposed: true });
  expect(h.edge.mock.calls.at(-1)?.[1].registers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        hostname: s.alias,
        redirectHost: { target: s.primary, statusCode: 308 },
      }),
    ]),
  );
  const statusChange = await addDomain(s.ctx, {
    projectId: s.project.id,
    hostname: s.alias,
    redirectTo: s.primary,
    redirectStatus: 302,
    externalIngress: true,
  });
  expect(statusChange.domain.redirectStatus).toBe(302);
  await updateService(s.ctx, s.project.id, s.service.id, { exposed: true });
  expect(h.edge.mock.calls.at(-1)?.[1].registers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        hostname: s.alias,
        redirectHost: { target: s.primary, statusCode: 302 },
      }),
    ]),
  );
});

it("keeps cross-service redirect targets through route edits and partial Compose syncs", async () => {
  const s = await seed();
  const redirect = await repos.service.create({
    projectId: s.project.id,
    name: "redirect",
    kind: "compose",
    exposed: true,
    publicEndpoints: [{ domainType: "custom", customDomain: s.alias, redirectTo: s.primary }],
  });
  await repos.domain.create({
    projectId: s.project.id,
    serviceId: redirect.id,
    hostname: s.alias,
    domainType: "custom",
    redirectTo: s.primary,
    redirectStatus: 301,
  });
  const before = await repos.service.findById(s.service.id);
  await expect(
    updateService(s.ctx, s.project.id, s.service.id, {
      customDomain: `renamed-${s.primary}`,
    }),
  ).rejects.toThrow("can only redirect to another domain");
  expect(await repos.service.findById(s.service.id)).toEqual(before);
  expect(await repos.domain.findById(s.domain.id)).toEqual(s.domain);
  expect(h.edge).not.toHaveBeenCalled();
  await syncComposeServices(s.ctx, s.project.id, [
    { name: s.service.name, environment: { MODE: "production" } },
  ]);
  expect((await repos.service.findById(s.service.id))?.publicEndpoints).toEqual(s.endpoints);
  expect(await repos.domain.findByHostname(s.alias)).toMatchObject({ redirectTo: s.primary });
});

it("switches the serving hostname and clears the old redirect together", async () => {
  const s = await seed();
  const alias = {
    domainType: "custom" as const,
    customDomain: s.alias,
    redirectTo: s.primary,
    redirectStatus: 301 as const,
  };
  await updateService(s.ctx, s.project.id, s.service.id, {
    publicEndpoints: [...s.endpoints, alias],
  });
  const endpoints = [
    { port: 4000, domainType: "custom" as const, customDomain: s.alias, redirectTo: "" },
    { ...s.endpoints[0]!, redirectTo: s.alias, redirectStatus: 308 as const },
  ];
  await updateService(s.ctx, s.project.id, s.service.id, { publicEndpoints: endpoints });
  expect((await repos.service.findById(s.service.id))?.publicEndpoints).toEqual(endpoints);
  expect(await repos.domain.findByHostname(s.alias)).toMatchObject({
    redirectTo: null,
    redirectStatus: null,
  });
  expect(await repos.domain.findByHostname(s.primary)).toMatchObject({
    redirectTo: s.alias,
    redirectStatus: 308,
  });
});
