import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Whole-server usage over time, split by who used it.
 *
 * Each invariant has a wrong version that still draws a believable chart:
 *   - per-core CPU (projects, processes) must be converted to a share of the server,
 *     or a 4-core host shows one app at 200% of a 100% axis
 *   - "other" is what the projects do not explain, and a project the caller cannot
 *     read must land there instead of being named
 *   - cumulative counters are differenced and clamped across a reboot
 *   - an unreachable stretch stays an explicit gap
 */

const h = vi.hoisted(() => ({
  server: { id: "s1" } as Record<string, unknown> | null,
  projects: [] as Array<{ id: string; name: string }>,
  readable: new Set<string>(),
  host: [] as Array<Record<string, unknown>>,
  usage: [] as Array<Record<string, unknown>>,
  queried: [] as string[],
}));

vi.mock("@repo/db", () => ({
  RESOURCE_BUCKET_MINUTES: 5,
  SINGLE_APP_SERVICE_KEY: "__app__",
  repos: {
    server: { getInOrganization: vi.fn(async () => h.server) },
    project: { listActiveByServer: vi.fn(async () => h.projects) },
    serverUsage: {
      querySamples: vi.fn(async (q: { fromMinute: number; toMinute: number }) =>
        h.host.filter((r) => (r.minute as number) >= q.fromMinute && (r.minute as number) <= q.toMinute),
      ),
    },
    resourceUsage: {
      querySamplesForProjects: vi.fn(async (q: { serverId: string; projectIds: string[] }) => {
        h.queried = q.projectIds;
        return h.usage.filter((r) => r.serverId === q.serverId && q.projectIds.includes(r.projectId as string));
      }),
    },
  },
}));
vi.mock("@repo/platform/engine/lib/authorization", () => ({
  authorization: {
    checkPermissionOnResource: vi.fn(async (_ctx: unknown, target: { resourceId: string }) =>
      h.readable.has(target.resourceId),
    ),
  },
}));

const { getServerUsageHistory } = await import("@repo/platform/engine/modules/monitoring/server-usage-history");

const ctx = { organizationId: "org1" } as never;
const BASE = 1_000_000;
const range = { from: new Date(BASE * 60_000).toISOString(), to: new Date((BASE + 15) * 60_000).toISOString() };

const host = (minute: number, over: Record<string, unknown> = {}) => ({
  minute, cpuPercent: 50, cpuCores: 4, load1: 1, memoryUsedMb: 4000, memoryTotalMb: 8000,
  diskUsedMb: 100, diskTotalMb: 1000, networkRxBytes: 0, networkTxBytes: 0,
  diskReadBytes: 0, diskWriteBytes: 0, topProcesses: [], ...over,
});
const app = (minute: number, projectId: string, cpuPercent: number, memoryMb: number, serviceKey = "__app__") =>
  ({ minute, projectId, serverId: "s1", serviceKey, cpuPercent, memoryMb });

beforeEach(() => {
  h.server = { id: "s1" };
  h.projects = [{ id: "p1", name: "shop" }, { id: "p2", name: "secret" }];
  h.readable = new Set(["p1"]);
  h.host = [];
  h.usage = [];
});

describe("getServerUsageHistory", () => {
  it("rejects a server outside the caller's organization", async () => {
    h.server = null;
    await expect(getServerUsageHistory(ctx, "s1", range)).rejects.toThrow();
  });

  it.each([{ workspaceId: "managed" }, { purpose: "migration_source" }])("excludes ineligible hosts %o", async (server) => {
    h.server = { id: "s1", ...server };
    await expect(getServerUsageHistory(ctx, "s1", range)).rejects.toThrow();
  });

  it("does not attribute an earlier server's samples to the new host", async () => {
    h.host = [host(BASE)];
    h.usage = [{ ...app(BASE, "p1", 100, 1000), serverId: "s2" }];
    const { buckets } = await getServerUsageHistory(ctx, "s1", range);
    expect(buckets[0]?.projects).toEqual([]);
  });

  it("does not report a lifetime counter when host detail recovers", async () => {
    h.host = [host(BASE, { cpuCores: 0 }), host(BASE + 5, { networkRxBytes: 1000000 })];
    const { buckets } = await getServerUsageHistory(ctx, "s1", range);
    expect(buckets[1]?.networkRxBytes).toBe(0);
  });

  it("converts per-core project CPU to a share of the server and reports the remainder", async () => {
    h.host = [host(BASE)];
    // Two services of one project, 80% + 40% of a core on a 4-core host = 30% of it.
    h.usage = [app(BASE, "p1", 80, 500, "web"), app(BASE, "p1", 40, 300, "db")];
    const { buckets } = await getServerUsageHistory(ctx, "s1", range);
    expect(buckets[0]).toMatchObject({
      hasData: true,
      cpuPercent: 50,
      projects: [{ id: "p1", cpuPercent: 30, memoryMb: 800 }],
      otherCpuPercent: 20,
      otherMemoryMb: 3200,
    });
  });

  it("keeps a project the caller cannot read out of the names and inside the remainder", async () => {
    h.host = [host(BASE)];
    h.usage = [app(BASE, "p2", 100, 1000)];
    const result = await getServerUsageHistory(ctx, "s1", range);
    expect(result.projects).toEqual([{ id: "p1", name: "shop" }]);
    expect(h.queried).toEqual(["p1"]);
    expect(result.buckets[0]).toMatchObject({ projects: [], otherCpuPercent: 50, otherMemoryMb: 4000 });
  });

  it("never reports a negative remainder when the parts briefly exceed the total", async () => {
    h.host = [host(BASE, { cpuPercent: 10, memoryUsedMb: 100 })];
    h.usage = [app(BASE, "p1", 400, 500)];
    const { buckets } = await getServerUsageHistory(ctx, "s1", range);
    expect(buckets[0]).toMatchObject({ otherCpuPercent: 0, otherMemoryMb: 0 });
  });

  it("differences cumulative counters and treats a reboot as zero, not negative traffic", async () => {
    h.host = [
      host(BASE, { networkRxBytes: 1000, diskWriteBytes: 500 }),
      host(BASE + 5, { networkRxBytes: 1600, diskWriteBytes: 900 }),
      host(BASE + 10, { networkRxBytes: 200, diskWriteBytes: 100 }),
    ];
    const { buckets } = await getServerUsageHistory(ctx, "s1", range);
    expect(buckets.map((b) => b.networkRxBytes)).toEqual([0, 600, 0, 0]);
    expect(buckets.map((b) => b.diskWriteBytes)).toEqual([0, 400, 0, 0]);
  });

  it("leaves an unreachable stretch as an explicit gap", async () => {
    h.host = [host(BASE), host(BASE + 15)];
    const { buckets, granularityMinutes } = await getServerUsageHistory(ctx, "s1", range);
    expect(granularityMinutes).toBe(5);
    expect(buckets.map((b) => b.hasData)).toEqual([true, false, false, true]);
  });

  it("shows processes as a share of the server", async () => {
    h.host = [host(BASE, { topProcesses: [{ pid: 7, name: "node", cpuPercent: 200, memoryMb: 300 }] })];
    const { buckets } = await getServerUsageHistory(ctx, "s1", range);
    expect(buckets[0]!.processes).toEqual([{ pid: 7, name: "node", cpuPercent: 50, memoryMb: 300 }]);
  });

  it("leaves per-core figures out when the host did not report its cores", async () => {
    h.host = [host(BASE, { cpuCores: 0 })];
    h.usage = [app(BASE, "p1", 80, 500)];
    const { buckets } = await getServerUsageHistory(ctx, "s1", range);
    expect(buckets[0]!.projects).toEqual([{ id: "p1", cpuPercent: 0, memoryMb: 500 }]);
  });

  it("returns no buckets for an inverted range", async () => {
    const { buckets } = await getServerUsageHistory(ctx, "s1", { from: range.to, to: range.from });
    expect(buckets).toEqual([]);
  });
});
