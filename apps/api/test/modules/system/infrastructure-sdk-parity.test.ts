import { afterEach, describe, expect, it, vi } from "vitest";
import { seedOwner, seedServer, type SeededOwner } from "../jobs/_harness";
import * as deploymentRuntime from "@repo/platform/engine/lib/deployment-runtime";
import * as serverExecution from "@repo/platform/engine/lib/server-execution";
import { seedDeployment, seedProject, setActive } from "../../helpers/seed";
import { Hono } from "hono";
import { db, schema, repos, RESOURCE_BUCKET_MINUTES } from "@repo/db";
import { createShip } from "@repo/sdk/native";
import { OpenshipClient } from "@repo/sdk/client";
import { mintPatToken } from "@repo/platform/engine/lib/pat";
import { getPlatformKernel } from "@repo/platform/engine/lib/platform";
import { sshManager } from "@repo/platform/engine/lib/ssh-manager";
import { serverResourceRoutes } from "../../../src/modules/system/server-resource.routes";
import { serverManagementRoutes } from "../../../src/modules/system/server-management.routes";
import { handleApiError } from "../../../src/middleware/error-handler";
import { projectRoutes } from "../../../src/modules/projects/project.routes";
import { healthRoutes } from "../../../src/modules/health/health.routes";
import { createHash } from "node:crypto";
import { clusterRuntimeSteps, normalizeManagedNetworkInput } from "@repo/core";
import * as setupLifecycle from "@repo/platform/engine/modules/system/network-setup-lifecycle";
import { managedPreparationFixture } from "../../../../../packages/contracts/test/managed-network-fixtures";
import {
  networkPreparationCollection,
  presentNetworkPreparation,
} from "@repo/platform/engine/modules/system/network-preparation.operations";

const app = new Hono()
  .onError(handleApiError)
  .route("/api/health", healthRoutes)
  .route("/api/projects", projectRoutes)
  .route("/api/system", serverResourceRoutes)
  .route("/api/system", serverManagementRoutes);
async function clients(owner: SeededOwner) {
  const user = (await repos.user.findById(owner.userId))!;
  const ship = createShip({
    platform: getPlatformKernel(),
    identity: {
      resolve: async () => ({
        user: { id: user.id, email: user.email, name: user.name },
        sessionId: "infrastructure-test",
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
  return { native: native.servers, remote: remote.servers, projects: remote.projects };
}
async function restrictedClients(owner: SeededOwner, grants: ["server" | "project", string][]) {
  const reader = await seedOwner({ bound: false });
  await db.insert(schema.member).values({
    id: crypto.randomUUID(), organizationId: owner.orgId, userId: reader.userId, role: "restricted",
  });
  for (const [resourceType, resourceId] of grants) {
    await repos.resourceGrant.upsert({
      organizationId: owner.orgId, userId: reader.userId, resourceType, resourceId,
      permissions: ["read"], grantedByUserId: owner.userId,
    });
  }
  return clients({ ...reader, orgId: owner.orgId });
}
const nativeInput = (serverIds: string[], cidr = "10.20.0.0/24") => ({
  requestId: crypto.randomUUID(),
  name: "Private production",
  network: {
    mode: "native" as const,
    cidrs: [cidr],
    mtu: 1400,
    probePort: 51821,
    source: { providerId: "custom" as const },
  },
  members: serverIds.map((serverId, index) => ({
    serverId,
    providerId: "custom" as const,
    privateIp: cidr.replace("0/24", String(index + 1)),
  })),
});
afterEach(() => vi.restoreAllMocks());

describe("independent infrastructure through native SDK and HTTP", () => {
  it("shares one read across both clients without sharing access or loading disk on a compute request", async () => {
    const owner = await seedOwner();
    const serverId = await seedServer(owner.orgId);
    const { native, remote } = await clients(owner);
    const other = await clients(await seedOwner());
    const project = await seedProject(owner.orgId, { serverId, name: "store" });
    const release = await seedDeployment(project);
    await setActive(project.id, release.id);
    const control = await seedProject(owner.orgId, { serverId, name: "control", appTemplateId: "openship" });
    await setActive(control.id, (await seedDeployment(control)).id);
    const container = (id: string, projectId: string, state = "running") =>
      ({ id, state, labels: { "openship.project": projectId, "openship.service": id } });
    const runtime = {
      listAllContainers: vi.fn(async () => [
        container("web", project.id), container("worker", project.id), container("old", project.id, "exited"),
        container("control", control.id), container("unrelated", "unknown"),
      ]),
      getUsage: vi.fn(async () => ({ cpuPercent: 40, memoryMb: 150 })),
      docker: {
        info: vi.fn(async () => ({ Driver: "overlay2" })),
        df: vi.fn(async () => ({
          Containers: [{ SizeRw: 1024, Labels: { "openship.project": project.id } }],
          Volumes: [{ Name: "files", Labels: { "openship.project": project.id }, UsageData: { Size: 1024 } }],
        })),
      },
      dispose: vi.fn(),
    };
    const create = vi.spyOn(deploymentRuntime, "createServerDockerRuntime").mockResolvedValue(runtime as never);
    const readHost = vi.spyOn(serverExecution, "withServerExecution").mockResolvedValue({
      host: { cpuPercent: 67, cpuCores: 4, cpuByCore: [{ id: 0, percent: 50 }], memoryUsedMb: 2048, memoryTotalMb: 4096, diskUsedMb: 2048, diskTotalMb: 10000 },
      detail: { cores: 4, processes: [{ pid: 30, name: "node", cpuPercent: 200, memoryMb: 65 }] },
    });
    const [snapshot, http] = await Promise.all([
      native.usageConsumers(serverId, { resource: "compute" }),
      remote.usageConsumers(serverId, { resource: "compute" }),
    ]);
    expect(http).toEqual(snapshot);
    expect(snapshot.projects).toMatchObject([
      { id: project.id, deploymentId: release.id, cpuPercent: 20, memoryMb: 300, diskBytes: null, canStop: true, canDelete: true },
      { id: control.id, canStop: false, canDelete: false },
    ]);
    expect(snapshot.host).toMatchObject({
      memoryTotalMb: 4096, cpuCores: 4, cpuByCore: [{ id: 0, percent: 50 }],
    });
    expect(snapshot.projects[0].containers).toEqual([
      { service: "web", cpuPercent: 10, memoryMb: 150 },
      { service: "worker", cpuPercent: 10, memoryMb: 150 },
    ]);
    expect(snapshot.processes).toEqual([{ pid: 30, name: "node", cpuPercent: 50, memoryMb: 65 }]);
    expect(runtime.getUsage).toHaveBeenCalledTimes(3);
    expect(runtime.docker.info).not.toHaveBeenCalled();
    expect(runtime.docker.df).not.toHaveBeenCalled();
    expect(runtime.dispose).toHaveBeenCalledTimes(1);
    const disk = await remote.usageConsumers(serverId, { resource: "disk" });
    expect(disk.projects).toMatchObject([{ id: project.id, diskBytes: 2048, cpuPercent: null, memoryMb: null }]);
    expect(disk.processes).toEqual([]);
    expect(disk.projects[0].storage).toEqual({ layers: 1024, volumes: 1024 });
    expect(disk.storage).toMatchObject({ layers: 1024, volumes: 1024 });
    expect(runtime.docker.df).toHaveBeenCalledTimes(1);
    expect(runtime.listAllContainers).toHaveBeenCalledTimes(1);
    expect(runtime.dispose).toHaveBeenCalledTimes(2);
    for (const client of [other.native, other.remote]) {
      await expect(client.usageConsumers(serverId, { resource: "compute" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    await expect(remote.usageConsumers(serverId, { resource: "other" as never })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const scoped = await restrictedClients(owner, [["server", serverId], ["project", project.id]]);
    const restricted = await scoped.native.usageConsumers(serverId, { resource: "compute" });
    expect(restricted.projects).toMatchObject([{ id: project.id, canStop: false, canDelete: false }]);
    expect(restricted.processes).toEqual([]);
    expect(restricted.host).toBeUndefined();
    const review = { expectedDeploymentId: release.id };
    await expect(scoped.projects.disable(project.id, review)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(scoped.projects.remove(project.id, review)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await scoped.native.usageConsumers(serverId, { resource: "disk" })).storage).toBeUndefined();
    for (const client of [scoped.native, scoped.remote]) {
      const abort = new AbortController();
      try {
        const stream = client.monitor(serverId, { format: "compute", signal: abort.signal });
        const iterator = stream[Symbol.asyncIterator]();
        const event = (await iterator.next()).value;
        expect(event?.event).toBe("consumers");
        expect(JSON.parse(event.data)).toEqual(restricted);
        abort.abort();
        await iterator.return?.();
      } finally {
        abort.abort();
      }
    }
    expect(create).toHaveBeenCalledTimes(2);
    expect(readHost).toHaveBeenCalledTimes(2);
  });

  it("includes default local-target Docker apps in Activity compute, disk, and recent-sample fallback on This Server", async () => {
    const owner = await seedOwner();
    const localServerId = crypto.randomUUID();
    await db.insert(schema.servers).values({
      id: localServerId,
      organizationId: owner.orgId,
      name: "This Server",
      sshHost: "127.0.0.1",
      isLocal: true,
    });
    const { native, remote } = await clients(owner);
    const localApp = await seedProject(owner.orgId, { serverId: null, name: "local-web" });
    const release = await seedDeployment(localApp, { meta: { deployTarget: "local", runtimeMode: "docker" } });
    await setActive(localApp.id, release.id);
    const remoteServerId = await seedServer(owner.orgId, "Remote");
    const remoteApp = await seedProject(owner.orgId, { serverId: remoteServerId, name: "remote-web" });
    await setActive(remoteApp.id, (await seedDeployment(remoteApp, { meta: { deployTarget: "server", serverId: remoteServerId } })).id);

    const runtime = {
      listAllContainers: vi.fn(async () => [
        { id: "c-local", state: "running", labels: { "openship.project": localApp.id, "openship.service": "web" } },
        { id: "c-remote", state: "running", labels: { "openship.project": remoteApp.id, "openship.service": "web" } },
      ]),
      getUsage: vi.fn(async () => ({ cpuPercent: 60, memoryMb: 200 })),
      docker: {
        info: vi.fn(async () => ({ Driver: "overlay2" })),
        df: vi.fn(async () => ({
          LayersSize: 4096,
          Containers: [{ SizeRw: 2048, Labels: { "openship.project": localApp.id } }],
          Volumes: [{ Name: "local-vol", Labels: { "openship.project": localApp.id }, UsageData: { Size: 1024 } }],
        })),
      },
      dispose: vi.fn(),
    };
    vi.spyOn(deploymentRuntime, "createServerDockerRuntime").mockResolvedValue(runtime as never);
    vi.spyOn(serverExecution, "withServerExecution").mockResolvedValue({
      host: { cpuPercent: 40, cpuCores: 4, cpuByCore: [{ id: 0, percent: 40 }], memoryUsedMb: 1024, memoryTotalMb: 4096, diskUsedMb: 1024, diskTotalMb: 10000 },
      detail: { cores: 4, processes: [{ pid: 11, name: "node", cpuPercent: 100, memoryMb: 80 }] },
    });

    const compute = await native.usageConsumers(localServerId, { resource: "compute" });
    expect(compute.projects).toMatchObject([
      {
        id: localApp.id,
        name: "local-web",
        deploymentId: release.id,
        cpuPercent: 15,
        memoryMb: 200,
        diskBytes: null,
      },
    ]);
    expect(compute.projects[0]?.containers).toEqual([{ service: "web", cpuPercent: 15, memoryMb: 200 }]);

    const disk = await remote.usageConsumers(localServerId, { resource: "disk" });
    expect(disk.projects).toMatchObject([
      {
        id: localApp.id,
        name: "local-web",
        diskBytes: 3072,
        storage: { layers: 2048, volumes: 1024 },
      },
    ]);
    expect(disk.storage).toMatchObject({ images: 4096, layers: 2048, volumes: 1024 });

    // Over-budget fallback on a busy local host also reads null-server resource_usage rows.
    const localBusy = await seedProject(owner.orgId, { serverId: null, name: "local-busy" });
    await setActive(localBusy.id, (await seedDeployment(localBusy, { meta: { deployTarget: "local", runtimeMode: "docker" } })).id);
    const minute = Math.floor(Date.now() / (60_000 * RESOURCE_BUCKET_MINUTES)) * RESOURCE_BUCKET_MINUTES;
    await repos.serverUsage.insertSample({ serverId: localServerId, minute, cpuPercent: 50, cpuCores: 4 });
    await repos.resourceUsage.insertSamples([
      { serverId: null, minute, serviceKey: "__app__", projectId: localBusy.id, cpuPercent: 80, memoryMb: 320 },
    ]);
    runtime.listAllContainers.mockResolvedValueOnce(
      Array.from({ length: 40 }, (_, i) => ({
        id: `busy-${i}`,
        state: "running",
        labels: { "openship.project": localBusy.id },
      })),
    );
    const fallback = await remote.usageConsumers(localServerId, { resource: "compute" });
    expect(fallback).toMatchObject({
      partial: true,
      recorded: true,
      projects: [{ id: localBusy.id, cpuPercent: 20, memoryMb: 320 }],
    });
  });

  it("refuses stale Stop and Delete confirmations after a redeploy, even with force", async () => {
    const owner = await seedOwner();
    const { projects } = await clients(owner);
    const project = await seedProject(owner.orgId, { serverId: await seedServer(owner.orgId) });
    const before = await seedDeployment(project);
    const after = await seedDeployment(project);
    await setActive(project.id, after.id);
    const review = { expectedDeploymentId: before.id };
    await expect(projects.disable(project.id, review)).rejects.toMatchObject({ code: "DEPLOYMENT_NOT_ACTIVE" });
    await expect(projects.remove(project.id, { ...review, force: true })).rejects.toMatchObject({ code: "DEPLOYMENT_NOT_ACTIVE" });
    expect(await repos.project.findById(project.id)).toMatchObject({
      activeDeploymentId: after.id, disabledAt: null, deletionInProgress: false,
    });
  });

  it("uses a bounded recent sample on a large host and skips costly fuse-overlayfs disk walks", async () => {
    const owner = await seedOwner();
    const serverId = await seedServer(owner.orgId);
    const { remote } = await clients(owner);
    const project = await seedProject(owner.orgId, { serverId });
    await setActive(project.id, (await seedDeployment(project)).id);
    const minute = Math.floor(Date.now() / (60_000 * RESOURCE_BUCKET_MINUTES)) * RESOURCE_BUCKET_MINUTES;
    await repos.serverUsage.insertSample({ serverId, minute, cpuPercent: 55, cpuCores: 4 });
    await repos.resourceUsage.insertSamples([
      { serverId, minute, serviceKey: "api", projectId: project.id, cpuPercent: 100, memoryMb: 250 },
      { serverId, minute, serviceKey: "db", projectId: project.id, cpuPercent: 20, memoryMb: 100 },
    ]);
    const runtime = {
      listAllContainers: async () => Array.from({ length: 150 }, (_, i) => ({
        id: String(i), state: "running", labels: { "openship.project": project.id },
      })),
      docker: { info: vi.fn(async () => ({ Driver: "fuse-overlayfs" })), df: vi.fn() },
      getUsage: vi.fn(),
      dispose: vi.fn(),
    };
    vi.spyOn(deploymentRuntime, "createServerDockerRuntime").mockResolvedValue(runtime as never);
    const host = vi.spyOn(serverExecution, "withServerExecution").mockRejectedValue(new Error("Unexpected host work"));
    const reading = await remote.usageConsumers(serverId, { resource: "compute" });
    expect(reading).toMatchObject({
      measuredAt: new Date(minute * 60_000).toISOString(),
      partial: true,
      host: { cpuCores: 4 },
      projects: [{ id: project.id, cpuPercent: 30, memoryMb: 350 }],
    });
    await expect(remote.usageConsumers(serverId, { resource: "disk" })).rejects.toMatchObject({ code: "SERVER_USAGE_UNAVAILABLE" });
    expect(host).not.toHaveBeenCalled();
    expect(runtime.getUsage).not.toHaveBeenCalled();
    expect(runtime.docker.df).not.toHaveBeenCalled();
    expect(runtime.dispose).toHaveBeenCalledTimes(2);
    host.mockResolvedValueOnce({ detail: null });

    // A failed read must not poison the shared cache for a later retry.
    runtime.docker.info.mockResolvedValueOnce({ Driver: "overlay2" });
    runtime.docker.df.mockResolvedValueOnce({ LayersSize: 4096, Containers: [], Volumes: [] });
    expect((await remote.usageConsumers(serverId, { resource: "disk" })).storage?.images).toBe(4096);
    expect(runtime.docker.df).toHaveBeenCalledTimes(1);
    expect(runtime.dispose).toHaveBeenCalledTimes(3);
  });

  it("reads stored server usage through both clients without opening SSH or crossing tenants", async () => {
    const owner = await seedOwner();
    const serverId = await seedServer(owner.orgId, "Usage");
    const { native, remote } = await clients(owner);
    const other = await clients(await seedOwner());
    const hostWork = vi.spyOn(sshManager, "withExecutor").mockRejectedValue(new Error("Unexpected host work"));
    const minute = 30_000_000;
    const range = { from: new Date(minute * 60_000).toISOString(), to: new Date((minute + 5) * 60_000).toISOString() };
    await repos.serverUsage.insertSample({
      serverId, minute, cpuPercent: 35, cpuCores: 2,
      topProcesses: [{ name: "private-worker", pid: 45, cpuPercent: 30, memoryMb: 128 }],
    });

    const history = await native.usageHistory(serverId, range);
    expect(history.buckets).toMatchObject([
      { minute, cpuPercent: 35, processes: [{ name: "private-worker", pid: 45, cpuPercent: 15 }] },
      { hasData: false },
    ]);
    expect(await remote.usageHistory(serverId, range)).toEqual(history);
    const scoped = await restrictedClients(owner, [["server", serverId]]);
    // A server-scoped token issued by the owner must not inherit owner visibility.
    const pat = mintPatToken();
    const token = await repos.personalAccessToken.createWithGrants({
      userId: owner.userId, organizationId: owner.orgId, name: "Server charts",
      tokenPrefix: pat.tokenPrefix, tokenHash: pat.tokenHash, scoped: true, readOnly: true, expiresAt: null,
    }, [{ resourceType: "server", resourceId: serverId, permissions: ["read"] }]);
    const { remote: tokenClient } = await clients({ ...owner, token: pat.token });
    for (const client of [scoped.native, scoped.remote, tokenClient]) {
      const reading = await client.usageHistory(serverId, range);
      expect(reading.buckets[0]).toMatchObject({ minute, cpuPercent: 35, processes: [] });
    }
    await repos.patGrant.deleteByToken(token.id);
    await expect(tokenClient.usageHistory(serverId, range)).rejects.toMatchObject({ code: "NOT_FOUND" });
    for (const client of [native, remote])
      await expect(client.usageHistory(serverId, { from: "bad-date" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    for (const client of [other.native, other.remote])
      await expect(client.usageHistory(serverId, range)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(hostWork).not.toHaveBeenCalled();
  });

  it("shares durable runtime setup, SSE, retry and cleanup across native and HTTP clients", async () => {
    const hostWork = vi
      .spyOn(sshManager, "withExecutor")
      .mockRejectedValue(new Error("Unexpected host work"));
    const dispatch = vi.spyOn(setupLifecycle, "deferNetworkSetupWork").mockResolvedValue(undefined);
    const owner = await seedOwner();
    const servers = await Promise.all([
      seedServer(owner.orgId, "One"),
      seedServer(owner.orgId, "Two"),
      seedServer(owner.orgId, "Three"),
    ]);
    const { native, remote } = await clients(owner);
    const network = await native.createNetwork(nativeInput(servers));
    const cluster = await remote.createComputeCluster({
      name: "Runtime pool",
      networkId: network.id,
      serverIds: servers,
      requestId: crypto.randomUUID(),
    });
    const clusterId = cluster.id;
    expect(cluster.scaling).toBeNull();
    const input = { clusterId, revision: cluster.revision, requestId: crypto.randomUUID() };
    expect(await native.getClusterRuntime({ clusterId })).toBeNull();
    await expect(
      remote.setupClusterRuntime({ ...input, revision: input.revision + 1 }),
    ).rejects.toMatchObject({ code: "CLUSTER_RUNTIME_CONFLICT" });
    const started = await remote.setupClusterRuntime(input);
    expect(started).toMatchObject({
      status: "setting_up",
      generation: 1,
      plan: { networkId: network.id, version: null },
    });
    expect(started.plan.hosts.map((host) => host.role)).toEqual(["server", "server", "server"]);
    expect(await native.setupClusterRuntime(input)).toEqual(started);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      kind: "runtime",
      id: started.id,
      clusterId,
      generation: 1,
    });
    for (const client of [native, remote]) {
      const summary = { id: clusterId, scaling: { status: "setting_up", verifiedAt: null } };
      expect(await client.getComputeCluster({ clusterId })).toMatchObject(summary);
      expect(await client.listComputeClusters()).toMatchObject([summary]);
      const overviewAbort = new AbortController();
      const overview = client
        .clusterEvents({ signal: overviewAbort.signal })
        [Symbol.asyncIterator]();
      try {
        const event = await overview.next();
        expect(JSON.parse(event.value!.data).run.computeClusters).toMatchObject([summary]);
      } finally {
        overviewAbort.abort();
        await overview.return?.();
      }
      const abort = new AbortController();
      const stream = client
        .clusterRuntimeEvents(clusterId, { signal: abort.signal })
        [Symbol.asyncIterator]();
      try {
        const event = await stream.next();
        expect(JSON.parse(event.value!.data).run).toEqual(started);
      } finally {
        abort.abort();
        await stream.return?.();
      }
    }
    const other = await clients(await seedOwner());
    for (const client of [other.native, other.remote])
      await expect(client.getClusterRuntime({ clusterId })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    await expect(
      remote.removeComputeCluster({ clusterId, revision: cluster.revision }),
    ).rejects.toMatchObject({ code: "CLUSTER_RUNTIME_IN_USE" });
    await repos.clusterRuntime.finish(
      started.id,
      started.generation,
      started.plan,
      "setup",
      "A prerequisite failed",
    );
    const failed = (await native.getClusterRuntime({ clusterId }))!;
    expect(failed.status).toBe("failed");
    await expect(
      remote.retryClusterRuntime({ clusterId, sequence: failed.sequence - 1 }),
    ).rejects.toMatchObject({ code: "CLUSTER_RUNTIME_CONFLICT" });
    const retried = await native.retryClusterRuntime({ clusterId, sequence: failed.sequence });
    expect(retried).toMatchObject({ id: started.id, generation: 2, status: "setting_up" });
    await repos.clusterRuntime.finish(
      retried.id,
      retried.generation,
      retried.plan,
      "setup",
      "Still unavailable",
    );
    const stopped = (await remote.getClusterRuntime({ clusterId }))!;
    const removing = await remote.removeClusterRuntime({ clusterId, sequence: stopped.sequence });
    expect(removing).toMatchObject({ generation: 3, status: "removing", intent: "remove" });
    const plan = structuredClone(removing.plan);
    for (const host of plan.hosts)
      host.steps = clusterRuntimeSteps(["remove"]).map((step) => ({
        ...step,
        status: "completed",
      }));
    await repos.clusterRuntime.finish(removing.id, removing.generation, plan, "remove", null);
    expect(await native.getClusterRuntime({ clusterId })).toMatchObject({ status: "removed" });
    await native.removeComputeCluster({ clusterId, revision: cluster.revision });
    expect(await remote.getNetwork({ networkId: network.id })).toMatchObject({ id: network.id });
    expect(hostWork).not.toHaveBeenCalled();
  });
  it("publishes connection revisions through HTTP and replays them through the native SDK", async () => {
    const hostWork = vi
      .spyOn(sshManager, "withExecutor")
      .mockRejectedValue(new Error("Unexpected host work"));
    const owner = await seedOwner();
    const ids = await Promise.all([
      seedServer(owner.orgId, "Hub"),
      seedServer(owner.orgId, "Data"),
    ]);
    const fixture = managedPreparationFixture(ids);
    const input = normalizeManagedNetworkInput({
      ...fixture.input,
      requestId: crypto.randomUUID(),
    });
    const started = await repos.networkPreparation.start(
      owner.orgId,
      owner.userId,
      createHash("sha256").update(JSON.stringify(input)).digest("hex"),
      input,
      fixture.hosts,
    );
    await repos.networkPreparation.finish(
      input.requestId,
      started.preparation.generation,
      fixture.hosts,
      null,
      "Server preparation is paused",
    );
    const source = await repos.networkPreparation.get(owner.orgId, input.requestId);
    // Exercise the real contracts, routes, authorization and transaction. Host bootstrap
    // is independently covered by the worker tests and must not run in this HTTP fixture.
    const prepare = vi
      .spyOn(networkPreparationCollection, "prepareManagedNetwork")
      .mockImplementation(async (ctx, next) =>
        presentNetworkPreparation(
          await repos.networkPreparation.get(ctx.organizationId, next.requestId),
        ),
      );
    const { native, remote } = await clients(owner);
    const request = {
      preparationId: source.id,
      sequence: source.sequence,
      requestId: crypto.randomUUID(),
      access: {
        version: 1 as const,
        rules: [{ sourceServerId: ids[0]!, targetServerId: ids[1]! }],
      },
    };
    const revised = await remote.reviseManagedNetworkAccess(request);
    expect(revised).toMatchObject({
      id: request.requestId,
      status: "pending",
      input: { access: request.access },
    });
    expect(revised.input.members.map((member) => member.serverId)).toEqual([...ids].sort());
    expect(await native.reviseManagedNetworkAccess(request)).toEqual(revised);
    expect(await remote.getManagedNetworkPreparation({ preparationId: source.id })).toMatchObject({
      status: "cancelled",
      replacementPreparationId: revised.id,
      input: source.input,
    });
    const other = await clients(await seedOwner());
    for (const client of [other.native, other.remote])
      await expect(client.reviseManagedNetworkAccess(request)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(hostWork).not.toHaveBeenCalled();
  });
  it("shares persisted networks and cluster references without launching host work", async () => {
    const hostWork = vi
      .spyOn(sshManager, "withExecutor")
      .mockRejectedValue(new Error("Unexpected host work"));
    const owner = await seedOwner();
    const servers = await Promise.all([
      seedServer(owner.orgId, "API"),
      seedServer(owner.orgId, "Worker"),
      seedServer(owner.orgId, "Data"),
    ]);
    const { native, remote } = await clients(owner);
    const network = await remote.createNetwork(nativeInput(servers));
    expect(await native.getNetwork({ networkId: network.id })).toEqual(network);
    expect(await remote.getCluster({ clusterId: network.id })).toEqual(network);
    expect(await remote.listComputeClusters()).toEqual([]);
    const input = {
      name: "Application pool",
      networkId: network.id,
      serverIds: servers.slice(0, 2),
      requestId: crypto.randomUUID(),
    };
    const cluster = await native.createComputeCluster(input);
    expect(await remote.createComputeCluster(input)).toEqual(cluster);
    expect(await remote.getComputeCluster({ clusterId: cluster.id })).toEqual(cluster);
    expect(await native.infrastructure(servers[0]!)).toEqual(
      await remote.infrastructure(servers[0]!),
    );
    expect(await remote.infrastructure(servers[0]!)).toMatchObject({
      canBrowse: true,
      cluster: { id: cluster.id },
      networks: [{ id: network.id }],
    });
    // A second independent network can attach to the same servers.
    const second = await native.createNetwork(nativeInput(servers, "10.30.0.0/24"));
    expect((await remote.infrastructure(servers[0]!)).networks).toHaveLength(2);
    const updated = await remote.updateComputeCluster({
      clusterId: cluster.id,
      revision: cluster.revision,
      name: "Apps",
      networkId: network.id,
      serverIds: input.serverIds,
    });
    expect(await native.getComputeCluster({ clusterId: cluster.id })).toEqual(updated);
    expect((await remote.getNetwork({ networkId: network.id })).revision).toBe(network.revision);
    for (const client of [native, remote])
      await expect(
        client.removeNetwork({ networkId: network.id, revision: network.revision }),
      ).rejects.toMatchObject({ code: "NETWORK_IN_USE" });
    const abort = new AbortController();
    const stream = remote.clusterEvents({ signal: abort.signal })[Symbol.asyncIterator]();
    try {
      const frame = await stream.next();
      const overview = JSON.parse(frame.value!.data).run;
      expect(overview.networks).toHaveLength(2);
      expect(overview.computeClusters).toMatchObject([{ id: cluster.id, networkId: network.id }]);
      expect(overview.preparations).toEqual([]);
    } finally {
      abort.abort();
      await stream.return?.();
    }
    await remote.removeComputeCluster({ clusterId: cluster.id, revision: updated.revision });
    expect(await native.listComputeClusters()).toEqual([]);
    expect((await native.getNetwork({ networkId: network.id })).members).toHaveLength(3);
    expect((await remote.infrastructure(servers[0]!)).cluster).toBeNull();
    await native.removeNetwork({ networkId: network.id, revision: network.revision });
    expect((await remote.listNetworks()).map((network) => network.id)).toEqual([second.id]);
    expect(hostWork).not.toHaveBeenCalled();
  });

  it("conceals foreign networks, pools and server associations across both transports", async () => {
    const alice = await seedOwner(),
      bob = await seedOwner();
    const ids = await Promise.all([seedServer(alice.orgId), seedServer(alice.orgId)]);
    const a = await clients(alice),
      b = await clients(bob);
    const network = await a.native.createNetwork(nativeInput(ids));
    const pool = await a.native.createComputeCluster({
      name: "Private pool",
      networkId: network.id,
      serverIds: ids,
      requestId: crypto.randomUUID(),
    });
    for (const client of [b.native, b.remote]) {
      expect(await client.listNetworks()).toEqual([]);
      expect(await client.listComputeClusters()).toEqual([]);
      await expect(client.getNetwork({ networkId: network.id })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(client.getComputeCluster({ clusterId: pool.id })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(client.infrastructure(ids[0]!)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        client.removeComputeCluster({ clusterId: pool.id, revision: pool.revision }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
  });
});
