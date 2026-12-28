import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, repos, schema, type NewServerUsage } from "@repo/db";
import type { ExecutionContext } from "@repo/platform";
import { getServerUsageHistory } from "@repo/platform/engine/modules/monitoring/server-usage-history";
import { isInfrastructureServer } from "@repo/platform/engine/modules/system/server-access";
import { seedDeployment, seedOrg, seedProject, setActive } from "../../helpers/seed";

let ctx: ExecutionContext;
let ownerCtx: ExecutionContext;
const BASE = 1_000_000;
const iso = (minute: number) => new Date(minute * 60_000).toISOString();
const range = { from: iso(BASE), to: iso(BASE + 15) };
const read = (minutes = 15, caller = ctx) => getServerUsageHistory(caller, "s1", { ...range, to: iso(BASE + minutes) });
const host = (minute: number, over: Partial<NewServerUsage> = {}): NewServerUsage => ({
  serverId: "s1", minute, cpuPercent: 50, cpuCores: 4, load1: 1, memoryUsedMb: 4000, memoryTotalMb: 8000,
  diskUsedMb: 100, diskTotalMb: 1000, ...over,
});
const app = (minute: number, projectId: string, cpuPercent: number, memoryMb: number, serviceKey = "__app__") =>
  ({ minute, projectId, serverId: "s1", serviceKey, cpuPercent, memoryMb });

// Exercise the migrated tables, deployment bindings and real grant resolver.
beforeAll(async () => {
  const { organizationId, userId: owner } = await seedOrg();
  ownerCtx = { organizationId, userId: owner, role: "owner", scopeMode: "fixed" } as ExecutionContext;
  const { userId } = await seedOrg();
  await db.insert(schema.member).values({ id: "reader", userId, organizationId, role: "restricted" });
  ctx = { organizationId, userId, role: "restricted", scopeMode: "fixed" } as ExecutionContext;
  await db.insert(schema.servers).values(["s1", "s2"].map(id => ({ id, organizationId, sshHost: id + ".example.test" })));
  for (const [id, name] of [["p1", "shop"], ["p2", "secret"]] as const) {
    const project = await seedProject(organizationId, { id, name, serverId: "s1" });
    await setActive(project.id, (await seedDeployment(project)).id);
  }
  for (const [resourceType, resourceId] of [["server", "s1"], ["project", "p1"]] as const) {
    await repos.resourceGrant.upsert({ organizationId, userId, resourceType, resourceId, permissions: ["read"], grantedByUserId: owner });
  }
});

beforeEach(async () => {
  await db.delete(schema.resourceUsage);
  await db.delete(schema.serverUsage);
});

describe("getServerUsageHistory", () => {
  it("rejects a server outside the caller's organization", async () => {
    await expect(getServerUsageHistory({ ...ctx, organizationId: "other" }, "s1", range)).rejects.toThrow();
  });

  it.each([{ workspaceId: "managed" }, { purpose: "migration_source" }, { oblienCredentialId: "vm" }])(
    "excludes ineligible hosts %o", server => expect(isInfrastructureServer(server as never)).toBe(false),
  );

  it("averages over host readings, matching each project sample to the exact host size and minute", async () => {
    await db.insert(schema.serverUsage).values([host(BASE), host(BASE + 5, { cpuCores: 8 }), host(BASE + 10)]);
    await repos.resourceUsage.insertSamples([
      app(BASE, "p1", 80, 600), app(BASE + 5, "p1", 80, 300),
      // No host reading here. It must contribute nothing to the chart.
      app(BASE + 15, "p1", 400, 7000),
    ]);
    const result = await read(3600);
    expect(result.granularityMinutes).toBe(20);
    expect(result.buckets[0]).toMatchObject({
      projects: [{ id: "p1", cpuPercent: 10, memoryMb: 300 }],
      otherCpuPercent: 40, otherMemoryMb: 3700,
    });
  });

  it("uses the busiest sample's own core count for its process list", async () => {
    await db.insert(schema.serverUsage).values([
      host(BASE, { cpuPercent: 70, topProcesses: [{ pid: 7, name: "node", cpuPercent: 200, memoryMb: 300 }] }),
      host(BASE + 5, { cpuCores: 8 }),
    ]);
    const { buckets } = await read(1440, ownerCtx);
    expect(buckets[0]?.processes[0]?.cpuPercent).toBe(50);
  });

  it("does not attribute an earlier server's samples to the new host", async () => {
    await db.insert(schema.serverUsage).values([host(BASE)]);
    await repos.resourceUsage.insertSamples([{ ...app(BASE, "p1", 100, 1000), serverId: "s2" }]);
    const { buckets } = await read();
    expect(buckets[0]?.projects).toEqual([]);
  });

  it("does not report a lifetime counter when host detail recovers", async () => {
    await db.insert(schema.serverUsage).values([host(BASE, { cpuCores: 0 }), host(BASE + 5, { networkRxBytes: 1000000 })]);
    const { buckets } = await read();
    expect(buckets[1]?.networkRxBytes).toBe(0);
  });

  it("converts per-core project CPU to a share of the server and reports the remainder", async () => {
    await db.insert(schema.serverUsage).values([host(BASE)]);
    // Two services of one project, 80% + 40% of a core on a 4-core host = 30% of it.
    await repos.resourceUsage.insertSamples([app(BASE, "p1", 80, 500, "web"), app(BASE, "p1", 40, 300, "db")]);
    const { buckets } = await read();
    expect(buckets[0]).toMatchObject({
      hasData: true,
      cpuPercent: 50,
      projects: [{ id: "p1", cpuPercent: 30, memoryMb: 800 }],
      otherCpuPercent: 20,
      otherMemoryMb: 3200,
    });
  });

  it("keeps a project the caller cannot read out of the names and inside the remainder", async () => {
    await db.insert(schema.serverUsage).values([host(BASE)]);
    await repos.resourceUsage.insertSamples([app(BASE, "p2", 100, 1000)]);
    const result = await read();
    expect(result.projects).toEqual([{ id: "p1", name: "shop" }]);
    expect(result.buckets[0]).toMatchObject({ projects: [], otherCpuPercent: 50, otherMemoryMb: 4000 });
  });

  it("never reports a negative remainder when the parts briefly exceed the total", async () => {
    await db.insert(schema.serverUsage).values([host(BASE, { cpuPercent: 10, memoryUsedMb: 100 })]);
    await repos.resourceUsage.insertSamples([app(BASE, "p1", 400, 500)]);
    const { buckets } = await read();
    expect(buckets[0]).toMatchObject({ otherCpuPercent: 0, otherMemoryMb: 0 });
  });

  it("counts only consecutive intervals when computing network and disk rates", async () => {
    await db.insert(schema.serverUsage).values([
      host(BASE), host(BASE + 5, { networkRxBytes: 3000 }), host(BASE + 15, { networkRxBytes: 7000 }),
    ]);
    expect((await read(3600)).buckets[0]).toMatchObject({ counterSeconds: 300, networkRxBytes: 3000 });
  });

  it("differences cumulative counters and treats a reboot as zero, not negative traffic", async () => {
    await db.insert(schema.serverUsage).values([
      host(BASE, { networkRxBytes: 1000, diskWriteBytes: 500 }),
      host(BASE + 5, { networkRxBytes: 1600, diskWriteBytes: 900 }),
      host(BASE + 10, { networkRxBytes: 200, diskWriteBytes: 100 }),
    ]);
    const { buckets } = await read();
    expect(buckets.map((b) => b.networkRxBytes)).toEqual([0, 600, 0, 0]);
    expect(buckets.map((b) => b.diskWriteBytes)).toEqual([0, 400, 0, 0]);
  });

  it("leaves an unreachable stretch as an explicit gap", async () => {
    await db.insert(schema.serverUsage).values([host(BASE), host(BASE + 15)]);
    const { buckets, granularityMinutes } = await read();
    expect(granularityMinutes).toBe(5);
    expect(buckets.map((b) => b.hasData)).toEqual([true, false, false, true]);
  });

  it("keeps per-process shares for owners and omits host processes for restricted readers", async () => {
    await db.insert(schema.serverUsage).values([host(BASE, { topProcesses: [{ pid: 7, name: "node", cpuPercent: 200, memoryMb: 300 }] })]);
    const { buckets } = await read(15, ownerCtx);
    expect(buckets[0]!.processes).toEqual([{ pid: 7, name: "node", cpuPercent: 50, memoryMb: 300 }]);
    expect((await read()).buckets[0]).toMatchObject({ cpuPercent: 50, processes: [] });
  });

  it("leaves per-core figures out when the host did not report its cores", async () => {
    await db.insert(schema.serverUsage).values([host(BASE, { cpuCores: 0 })]);
    await repos.resourceUsage.insertSamples([app(BASE, "p1", 80, 500)]);
    const { buckets } = await read();
    expect(buckets[0]!.projects).toEqual([{ id: "p1", cpuPercent: 0, memoryMb: 500 }]);
  });

  it("returns no buckets for an inverted range", async () => {
    const { buckets } = await getServerUsageHistory(ctx, "s1", { from: range.to, to: range.from });
    expect(buckets).toEqual([]);
  });

  it("attributes unbound local-target projects and null-server samples to the local server without leaking across hosts", async () => {
    const orgId = ownerCtx.organizationId;
    await db.insert(schema.servers).values({
      id: "local_srv",
      organizationId: orgId,
      name: "This Server",
      sshHost: "127.0.0.1",
      isLocal: true,
    });
    const localApp = await seedProject(orgId, { id: "p_local", name: "local-app", serverId: null });
    const localDep = await seedDeployment(localApp, { meta: { deployTarget: "local", runtimeMode: "docker" } });
    await setActive(localApp.id, localDep.id);
    const localHidden = await seedProject(orgId, { id: "p_local_hidden", name: "local-secret", serverId: null });
    const localHiddenDep = await seedDeployment(localHidden, { meta: { deployTarget: "local", runtimeMode: "docker" } });
    await setActive(localHidden.id, localHiddenDep.id);
    await repos.resourceGrant.upsert({
      organizationId: orgId,
      userId: ctx.userId,
      resourceType: "server",
      resourceId: "local_srv",
      permissions: ["read"],
      grantedByUserId: ownerCtx.userId,
    });
    await repos.resourceGrant.upsert({
      organizationId: orgId,
      userId: ctx.userId,
      resourceType: "project",
      resourceId: localApp.id,
      permissions: ["read"],
      grantedByUserId: ownerCtx.userId,
    });

    await db.insert(schema.serverUsage).values([
      host(BASE, { serverId: "local_srv" }),
      host(BASE + 5, { serverId: "local_srv" }),
      host(BASE, { serverId: "s1" }),
    ]);
    await repos.resourceUsage.insertSamples([
      // Default local sweep writes serverId: null.
      { minute: BASE, projectId: localApp.id, serverId: null, serviceKey: "__app__", cpuPercent: 80, memoryMb: 600 },
      { minute: BASE, projectId: localHidden.id, serverId: null, serviceKey: "__app__", cpuPercent: 40, memoryMb: 400 },
      // An older sample from a different server must never be attributed to This Server.
      { minute: BASE + 5, projectId: localApp.id, serverId: "s2", serviceKey: "__app__", cpuPercent: 120, memoryMb: 900 },
      // A null-server sample for a project now on s1 must not be attributed to remote s1.
      { minute: BASE, projectId: "p1", serverId: null, serviceKey: "__app__", cpuPercent: 80, memoryMb: 500 },
    ]);

    const ownerHistory = await getServerUsageHistory(ownerCtx, "local_srv", range);
    expect(ownerHistory.projects.map((p) => p.id).sort()).toEqual([localApp.id, localHidden.id]);
    expect(ownerHistory.buckets[0]).toMatchObject({
      hasData: true,
      cpuPercent: 50,
      projects: [
        { id: localApp.id, cpuPercent: 20, memoryMb: 600 },
        { id: localHidden.id, cpuPercent: 10, memoryMb: 400 },
      ],
      otherCpuPercent: 20,
      otherMemoryMb: 3000,
    });
    expect(ownerHistory.buckets[1]?.projects).toEqual([]);

    // Restricted reader sees only granted local projects; ungranted local projects stay in other.
    const restrictedHistory = await getServerUsageHistory(ctx, "local_srv", range);
    expect(restrictedHistory.projects).toEqual([{ id: localApp.id, name: "local-app" }]);
    expect(restrictedHistory.buckets[0]).toMatchObject({
      projects: [{ id: localApp.id, cpuPercent: 20, memoryMb: 600 }],
      otherCpuPercent: 30,
      otherMemoryMb: 3400,
    });

    // Non-local server s1 still ignores null-server samples.
    const remoteHistory = await read();
    expect(remoteHistory.buckets[0]?.projects).toEqual([]);
  });
});
