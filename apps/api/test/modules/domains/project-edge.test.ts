import { beforeEach, describe, expect, it, vi } from "vitest";
import { db, repos, schema } from "@repo/db";
import type { CommandExecutor } from "@repo/adapters";
import type { ExecutionContext } from "@repo/platform";
import { getRoutingBaseDomain } from "@repo/platform/engine/lib/routing-domains";
import { seedDeployment, seedOrg, seedProject, seedService, seedServiceDeployment, setActive } from "../../helpers/seed";

const io = vi.hoisted(() => ({
  events: [] as string[],
  reuse: vi.fn(),
  verify: vi.fn(),
  provision: vi.fn(),
  scanEdge: vi.fn(),
  runtime: {
    name: "docker",
    supports: (capability: string) => capability === "containerInfo",
    getContainerInfo: vi.fn(),
  },
  withRuntime: vi.fn(),
}));
vi.mock("@repo/adapters", async (original) => ({
  ...(await original<typeof import("@repo/adapters")>()),
  resolveOurEdgeContainer: async () => "serving-edge",
  scanRunningOpenshipEdge: io.scanEdge,
}));
vi.mock("@repo/platform/engine/lib/server-execution", () => ({
  withServerExecution: async (_org: string, _server: string, fn: (executor: unknown) => unknown) => fn({}),
}));
vi.mock("@repo/platform/engine/lib/deployment-runtime", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  withDeploymentRuntime: io.withRuntime,
  withDeploymentPlatform: async (_deployment: unknown, run: (platform: unknown) => unknown) =>
    run({ routing: {} }),
}));
vi.mock("@repo/platform/engine/lib/platform-config", async (original) => ({
  ...(await original<typeof import("@repo/platform/engine/lib/platform-config")>()),
  platform: () => ({ target: "selfhosted" }),
}));
vi.mock("@repo/platform/engine/lib/edge-challenge", () => ({
  ensureEdgeChallengeReady: async () => {
    io.events.push("challenge");
  },
}));
vi.mock("@repo/platform/engine/lib/edge-vhost-repair", () => ({
  repairEdgeVhosts: async () => {
    io.events.push("repair");
  },
}));
vi.mock("@repo/platform/engine/lib/self-app-routing", () => ({
  canRouteSelfApp: async () => false,
}));
vi.mock("@repo/platform/engine/modules/domains/project-route.service", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  reapplyProjectLiveRoutes: async () => {
    io.events.push("project routes");
  },
}));
vi.mock("@repo/platform/engine/modules/domains/routing-apply.service", () => ({
  applyProjectRouting: async () => {
    io.events.push("service paths");
  },
}));
vi.mock("@repo/platform/engine/modules/domains/domain.service", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  reuseServerCertForDomain: io.reuse,
  verifyDomain: io.verify,
}));
vi.mock("@repo/platform/engine/lib/domain-ssl", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  manageDomainSsl: io.provision,
}));

import { applyProjectEdgeRoutes, repairRestartedUpstreams, resolveProjectServer, staleProjectEdgeUpstreams } from "@repo/platform/engine/modules/domains/project-edge.service";

describe("pending domains recover after edge setup without a restart", () => {
  let ctx: ExecutionContext;
  let projectId: string;
  let sequence = 0;
  beforeEach(async () => {
    vi.clearAllMocks();
    io.events.length = 0;
    ctx = (await seedOrg()) as ExecutionContext;
    const server = await repos.server.create({
      organizationId: ctx.organizationId,
      sshHost: "192.0.2.20",
    });
    io.withRuntime.mockImplementation((_deployment, run) => run(io.runtime, server.id));
    const project = await seedProject(ctx.organizationId, { serverId: server.id });
    projectId = project.id;
    const deployment = await seedDeployment(project, {
      containerId: "restarted",
      meta: { deployTarget: "server", serverId: server.id },
    });
    await setActive(projectId, deployment.id);
    io.reuse.mockImplementation(async (_ctx, id: string) => {
      io.events.push(`reuse ${id}`);
      return false;
    });
    io.verify.mockImplementation(async (_ctx, id: string) => {
      io.events.push(`verify ${id}`);
      await repos.domain.update(id, { verified: true, sslStatus: "active" });
      return { verified: true };
    });
    io.provision.mockImplementation(async (hostname: string) => {
      io.events.push(`provision ${hostname}`);
      return { verified: true };
    });
  }, 30_000);

  async function domain(overrides: Partial<typeof schema.domain.$inferInsert> = {}) {
    const id = `edge-test-${sequence++}`;
    const [row] = await db
      .insert(schema.domain)
      .values({
        id,
        hostname: `${id}.example.com`,
        projectId,
        verificationToken: "test",
        domainType: "custom",
        ...overrides,
      })
      .returning();
    return row;
  }

  it("applies complete service paths before reusing a carried certificate or retrying verification", async () => {
    const carried = await domain();
    const fresh = await domain();
    io.reuse.mockImplementation(async (_ctx, id: string) => {
      io.events.push(`reuse ${id}`);
      if (id !== carried.id) return false;
      await repos.domain.update(id, { verified: true, sslStatus: "active" });
      return true;
    });
    expect(await applyProjectEdgeRoutes(ctx, projectId, { onLog: () => {} })).toEqual([]);
    expect(io.events.slice(0, 4)).toEqual([
      "challenge",
      "repair",
      "project routes",
      "service paths",
    ]);
    expect(io.verify).toHaveBeenCalledTimes(1);
    expect(io.verify).toHaveBeenCalledWith(ctx, fresh.id, expect.any(Object));
    expect((await repos.domain.findById(carried.id))?.sslStatus).toBe("active");
    expect((await repos.domain.findById(fresh.id))?.verified).toBe(true);
  });

  it("retries a verified domain's failed first certificate, while respecting manual and external TLS", async () => {
    const pending = await domain({ verified: true, sslStatus: "error" });
    await domain({ verified: true, sslStatus: "none", manualSsl: true });
    await domain({ verified: true, sslStatus: "external", externalIngress: true });
    await domain({ verified: true, sslStatus: "active" });
    await domain({ verified: true, sslStatus: "none", domainType: "free" });
    expect(await applyProjectEdgeRoutes(ctx, projectId, { onLog: () => {} })).toEqual([]);
    expect(io.provision).toHaveBeenCalledExactlyOnceWith(pending.hostname, {
      action: "provision",
      projectId,
    });
    expect(io.reuse).not.toHaveBeenCalled();
    expect(io.verify).not.toHaveBeenCalled();
  });

  it("reports remaining verification failures while leaving the active workload and saved domains intact", async () => {
    const pending = await domain();
    const before = await repos.project.findById(projectId);
    io.verify.mockResolvedValue({
      verified: false,
      message: "The challenge could not reach this server",
    });
    expect(await applyProjectEdgeRoutes(ctx, projectId, { onLog: () => {} })).toEqual([
      `${pending.hostname}: The challenge could not reach this server`,
    ]);
    expect((await repos.project.findById(projectId))?.activeDeploymentId).toBe(
      before?.activeDeploymentId,
    );
    expect(await repos.domain.findById(pending.id)).toBeDefined();
    expect(io.events).toContain("service paths");
  });

  async function restartFixture() {
    await repos.project.update(projectId, { routeStrategy: "container-ip", port: 80 });
    const target = await resolveProjectServer(projectId, ctx.organizationId);
    if ("error" in target) throw new Error(target.error);
    const { serverId, deployment } = target;
    const { hostname } = await domain({ targetPort: 80, verified: true });
    io.scanEdge.mockResolvedValue({
      sites: [{ serverNames: [hostname], target: { kind: "proxy", url: "http://172.19.0.2:80" } }],
    });
    const run = (org = ctx.organizationId, server = serverId, release = deployment.id, active = true) =>
      repairRestartedUpstreams(org, server, new Map([[projectId, release]]), () => active);
    return { project: target.project, run };
  }

  it("repairs proven restart drift under the project lock without SSL or provisioning", async () => {
    const { run } = await restartFixture();
    await run("unrelated");
    await run(undefined, "wrong-server");
    await run(undefined, undefined, "stale-release");
    await run(undefined, undefined, undefined, false);
    expect(io.scanEdge).not.toHaveBeenCalled();

    io.runtime.getContainerInfo.mockResolvedValue({ status: "running", ip: "172.19.0.2" });
    await run();
    expect(io.runtime.getContainerInfo).toHaveBeenCalledWith("restarted");
    expect(io.events).toEqual([]);
    io.runtime.getContainerInfo.mockResolvedValue({ status: "running", ip: "172.19.0.5" });
    await run();
    expect(io.events).toEqual(["project routes", "service paths"]);
  });

  it("leaves restart repair to an in-flight rollout even if a newer history row is terminal", async () => {
    const { project, run } = await restartFixture();
    io.runtime.getContainerInfo.mockResolvedValue({ status: "running", ip: "172.19.0.5" });
    await seedDeployment(project, { status: "deploying", createdAt: new Date(0) });
    await run();
    expect(io.events).toEqual([]);
  });

  it("checks direct service routes and resolves a project domain by its published port", async () => {
    await repos.project.update(projectId, { routeStrategy: "container-ip" });
    const scoped = await resolveProjectServer(projectId, ctx.organizationId);
    if ("error" in scoped) throw new Error(scoped.error);
    const { project } = scoped;
    const hostname = "owned-edge.example.com";
    const freeHostname = `edge-drift.${getRoutingBaseDomain()}`;
    const web = await seedService(project.id, {
      name: "web",
      exposed: true,
      enabled: true,
      ports: ["8080:80"],
      publicEndpoints: [
        { domainType: "custom", customDomain: hostname, port: 80 },
        { domainType: "free", domain: "edge-drift", port: 80 },
      ],
    });
    const staticHost = "static-edge.example.com";
    const staticSite = await seedService(project.id, {
      name: "static-site", exposed: true, enabled: true,
      publicEndpoints: [{ domainType: "custom", customDomain: staticHost, port: 80 }],
    });
    await seedServiceDeployment(project.activeDeploymentId!, staticSite, {
      imageRef: "/var/lib/openship/artifacts/static-site", containerId: "old-static-container",
    });
    await domain({ serviceId: staticSite.id, hostname: staticHost, targetPort: 80 });
    const internal = await seedService(project.id, { name: "internal", ports: ["9000"] });
    await seedServiceDeployment(project.activeDeploymentId!, web, {
      containerId: "current-web",
      ip: "172.19.0.2",
    });
    await seedServiceDeployment(project.activeDeploymentId!, internal, {
      containerId: "internal",
      ip: "172.19.0.4",
    });
    const routed = await domain({ serviceId: web.id, hostname, targetPort: 80 });
    const free = await domain({
      serviceId: web.id, hostname: freeHostname, targetPort: 80, domainType: "free",
    });
    const projectRoute = await domain({ targetPort: 8080 });
    const loopback = await domain({ targetPort: 8080 });
    const redirect = await domain({ targetPort: 8080, redirectTo: projectRoute.hostname });
    const removedPeer = await domain({ targetPort: 8080, redirectTo: "removed.example.com" });
    const unconfigured = await domain({ serviceId: web.id, targetPort: 80 });
    const site = (host: string, url: string) => ({
      serverNames: [host],
      target: { kind: "proxy", url },
    });
    io.scanEdge.mockReturnValue({
      sites: [
        site(routed.hostname, "http://172.19.0.2:80"),
        site(staticHost, "http://172.19.0.2:80"),
        site(free.hostname, "http://172.19.0.2:80"),
        site(projectRoute.hostname, "http://172.19.0.2:80"),
        site(loopback.hostname, "http://127.0.0.1:80"),
        site(unconfigured.hostname, "http://172.19.0.2:80"),
        site(redirect.hostname, "http://172.19.0.2:80"),
        site(removedPeer.hostname, "http://172.19.0.2:80"),
      ],
    });
    io.runtime.getContainerInfo.mockResolvedValue({ status: "running", ip: "172.19.0.5" });
    const executor = {} as CommandExecutor;

    expect(await staleProjectEdgeUpstreams(scoped, executor, "serving-edge"))
      .toEqual([routed.hostname, free.hostname, projectRoute.hostname, removedPeer.hostname].sort());
    expect(io.scanEdge).toHaveBeenCalledExactlyOnceWith(executor, "serving-edge");
    expect(io.runtime.getContainerInfo).toHaveBeenCalledExactlyOnceWith("current-web");
    expect(io.withRuntime.mock.calls[0][0].id).toBe(project.activeDeploymentId);
    expect(await staleProjectEdgeUpstreams({ ...scoped, project: { ...project, routeStrategy: "loopback-port" } }, executor, "serving-edge"))
      .toEqual([]);

    io.scanEdge.mockClear();
    io.runtime.getContainerInfo.mockClear();
    for (const runtimeServer of [null, "other-server"]) {
      io.withRuntime.mockImplementationOnce((_deployment, run) => run(io.runtime, runtimeServer));
      expect(await staleProjectEdgeUpstreams(scoped, executor, "serving-edge")).toEqual([]);
    }
    expect(io.scanEdge).not.toHaveBeenCalled();
    expect(io.runtime.getContainerInfo).not.toHaveBeenCalled();

    io.scanEdge.mockReturnValue({
      sites: [
        site(routed.hostname, "http://172.19.0.5:80"),
        site(free.hostname, "http://172.19.0.5:80"),
        site(projectRoute.hostname, "http://172.19.0.5:80"),
      ],
    });
    expect(await staleProjectEdgeUpstreams(scoped, executor, "serving-edge")).toEqual([]);
  });
});
