import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const forwarding = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../../../src/app", () => ({ app: forwarding }));

import { db, schema, seedOwner, seedServer, repos } from "../jobs/_harness";
import { env } from "@repo/platform/engine/config/env";
import { mintPatToken } from "@repo/platform/engine/lib/pat";
import { ComputeDestinationPaths, ConnectedVmPaths } from "@repo/contracts";
import { getRouteRegistry, isPublicSpec } from "../../../src/lib/route-permission";
import { shutdownRateLimit } from "../../../src/lib/rate-limit";
import { clientIpMiddleware } from "../../../src/middleware/client-ip";
import { handleApiError } from "../../../src/middleware/error-handler";
import { jobRoutes } from "../../../src/modules/jobs/job.routes";
import { getMcpTools, resetMcpToolCache } from "../../../src/modules/mcp/mcp-tools";
import { mcpRoutes } from "../../../src/modules/mcp/mcp.routes";
import { mountSystemRoutes } from "../../../src/modules/system/mount-system-routes";
import { mcpTestClient } from "../../helpers/mcp-client";

const originalMode = env.CLOUD_MODE;
const makeApp = () =>
  new Hono()
    .onError(handleApiError)
    .use("*", clientIpMiddleware)
    .route("/api/jobs", jobRoutes)
    .route("/api/mcp", mcpRoutes);
const hosted = makeApp();
const local = makeApp();

beforeAll(async () => {
  vi.stubEnv("OPENSHIP_RATE_LIMIT_STORE", "memory");
  // Use the production mount function without starting app.ts's schedulers.
  env.CLOUD_MODE = true;
  await mountSystemRoutes(hosted);
  env.CLOUD_MODE = false;
  await mountSystemRoutes(local);
  forwarding.fetch.mockImplementation((request: Request) =>
    (env.CLOUD_MODE ? hosted : local).fetch(request),
  );
});
afterEach(() => {
  env.CLOUD_MODE = originalMode;
  resetMcpToolCache();
});
afterAll(async () => {
  await shutdownRateLimit();
  vi.unstubAllEnvs();
});

const key = (route: { method: string; path: string }) => route.method + " " + route.path;
const toolPaths = () => new Set(getMcpTools().map(key));

describe("MCP and the production system routes", () => {
  it.each([true, false])("matches the actual mounts with CLOUD_MODE=%s", (cloud) => {
    env.CLOUD_MODE = cloud;
    const app = cloud ? hosted : local;
    const mounted = new Set(app.routes.map(key));
    const advertised = toolPaths();
    for (const route of getRouteRegistry().filter((r) => r.module === "system")) {
      const expected = !cloud || !route.spec.localOnly;
      expect(mounted.has(key(route)), key(route)).toBe(expected);
      expect(advertised.has(key(route)), key(route)).toBe(
        expected && !isPublicSpec(route.spec) && !!route.spec.mcp,
      );
    }
    for (const tool of getMcpTools().filter((t) => t.path.startsWith("/api/system/"))) {
      expect(mounted.has(key(tool)), key(tool)).toBe(true);
    }
    for (const path of [
      "GET /api/jobs/",
      "POST /api/jobs/",
      "GET /api/system/networks/capabilities",
      "POST /api/system/networks/operations/:operationId/apply",
      "POST /api/system/compute-clusters",
      "POST /api/system/compute-clusters/:id/runtime",
      "POST /api/system/compute-clusters/:id/storage",
      "POST /api/system/servers/:id/network/inspect",
      "GET /api/system/servers/:id/swarm",
      "POST /api/system/servers/:id/swarm/connect",
    ])
      expect(advertised.has(path), path).toBe(true);
    for (const path of [
      "GET /api/system/browse",
      "GET /api/system/servers/:id/tunnels",
      "POST /api/system/servers/:id/github/connect",
      "POST /api/system/setup",
      "POST /api/system/data-transfer/export",
    ])
      expect(mounted.has(path), path).toBe(!cloud);
  });

  it("changes discovery with the mode even after local modules have populated the cache", () => {
    env.CLOUD_MODE = false;
    const selfHosted = toolPaths();
    expect(selfHosted).toContain("GET /api/system/servers/:id/tunnels");
    env.CLOUD_MODE = true;
    const cloud = toolPaths();
    const localOnly = getRouteRegistry()
      .filter(({ spec }) => spec.localOnly && !isPublicSpec(spec) && spec.mcp)
      .map(key);
    expect(new Set([...selfHosted].filter((path) => !cloud.has(path)))).toEqual(new Set(localOnly));
    env.CLOUD_MODE = false;
    expect(toolPaths()).toEqual(selfHosted);
  });

  it("limits Cloud networks, clusters and Swarm to eligible deployment servers", async () => {
    env.CLOUD_MODE = true;
    const actor = await seedOwner();
    const id = await seedServer(actor.orgId);
    const client = mcpTestClient({
      request: (path, init) => hosted.request(path, init),
      token: actor.token,
      organizationId: actor.orgId,
    });
    expect(await client.call("get_system_networks_capabilities")).toMatchObject({
      available: false,
      canManage: false,
      serverIds: [],
    });
    for (const [name, args] of [
      ["post_system_servers_by_id_network_inspect", { id }],
      ["get_system_servers_by_id_swarm", { id }],
      [
        "post_system_servers_by_id_swarm_connect",
        {
          id,
          body: { name: "Swarm", requestId: crypto.randomUUID() },
        },
      ],
    ] as const) {
      expect(await client.result(name, args)).toMatchObject({
        isError: true,
        data: { code: "CAPABILITY_UNAVAILABLE" },
      });
    }

    const organizationId = actor.orgId;
    const serverId = crypto.randomUUID();
    const credentialId = crypto.randomUUID();
    await db.insert(schema.credential).values({
      id: credentialId,
      organizationId,
      provider: "aws-compute",
      name: "Test",
      secretsEnc: "unused",
    });
    await db.insert(schema.servers).values({
      id: serverId,
      organizationId,
      sshHost: "192.0.2.1",
      sshHostKey: "fixture",
    });
    await db.insert(schema.computeDestination).values({
      id: crypto.randomUUID(),
      organizationId,
      serverId,
      credentialId,
      provider: "aws",
      name: "Eligible host",
      account: "test",
      requestId: crypto.randomUUID(),
      requestHash: "fixture",
      state: "ready",
      action: "create",
      spec: { region: "us-east-1", size: "t3.micro", diskGiB: 32 },
    });
    expect(await client.call("get_system_networks_capabilities")).toMatchObject({
      available: true,
      canManage: true,
      serverIds: [serverId],
    });
    expect(await client.call("get_system_networks")).toEqual([]);
    expect(await client.call("get_system_compute_clusters")).toEqual([]);
  });

  it.each([
    ["named", "admin"],
    ["*", "read"],
    ["*", "admin"],
  ] as const)(
    "aligns discovery and provider calls for server %s with %s access",
    async (target, action) => {
      env.CLOUD_MODE = true;
      const actor = await seedOwner();
      const token = mintPatToken();
      const row = await repos.personalAccessToken.create({
        userId: actor.userId,
        organizationId: actor.orgId,
        name: "MCP fleet access",
        tokenPrefix: token.tokenPrefix,
        tokenHash: token.tokenHash,
        scoped: true,
        readOnly: false,
        expiresAt: null,
      });
      await repos.patGrant.createMany(row.id, [
        {
          resourceType: "server",
          resourceId: target === "*" ? "*" : await seedServer(actor.orgId),
          permissions: [action],
        },
      ]);
      const client = mcpTestClient({
        request: (path, init) => hosted.request(path, init),
        token: token.token,
        organizationId: actor.orgId,
      });
      const { tools } = await client.rpc<{ tools: { name: string }[] }>("tools/list");
      const visible = new Set(tools.map((tool) => tool.name));
      const admin = target === "*" && action === "admin";
      const providerPaths = [
        ...Object.values(ComputeDestinationPaths),
        ...Object.values(ConnectedVmPaths),
      ];
      const fleet = getMcpTools().filter((tool) =>
        providerPaths.some((path) => tool.path === "/api/system" + path),
      );
      expect(fleet).toHaveLength(providerPaths.length);
      for (const tool of fleet) expect(visible.has(tool.name), tool.name).toBe(admin);
      expect(visible.has("post_system_servers_by_id_swarm_connect")).toBe(admin);
      expect(visible.has("get_system_networks")).toBe(target === "*");
      expect(visible.has("post_system_compute_clusters")).toBe(admin);
      expect(visible).toContain("get_system_servers_by_id");
      const result = await client.result("get_system_compute_destinations");
      if (admin) expect(result).toMatchObject({ isError: false, data: [] });
      else expect(result).toMatchObject({ isError: true, data: { code: "NOT_FOUND" } });
    },
  );
});
