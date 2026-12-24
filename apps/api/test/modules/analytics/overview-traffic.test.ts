import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  project: { id: "p1", organizationId: "org1", workspaceId: "workspace-one", activeDeploymentId: "d1" as string | null },
  sources: [] as Array<{ kind: string; domain: string; deployTarget?: string; serverId?: string; destination?: { credentialId: string; region: string } }>,
  rows: [] as Array<{
    domain: string;
    minute: number;
    requests: number;
    responseTimeSeconds?: number;
  }>,
  live: [] as Array<{
    domain: string;
    minute: number;
    requests: number;
    responseTimeSeconds?: number;
  }>,
  readLive: vi.fn(),
  query: vi.fn(),
  scrape: vi.fn(async () => {}),
  cloud: vi.fn(),
  account: vi.fn(),
  namespaceAnalytics: vi.fn(),
  linked: vi.fn(),
  cloudClient: vi.fn(),
  env: { CLOUD_MODE: true },
}));

vi.mock("@repo/platform/engine/modules/credentials/cloud-account", () => ({ resolveCloudAccount: h.account }));
vi.mock("@repo/db", () => ({ repos: {
  project: { findById: async () => h.project },
  analytics: { queryBuckets: h.query },
} }));
vi.mock("@repo/platform/engine/lib/project-analytics", () => ({
  resolveProjectTrafficSources: async (_id: string, options: { domain?: string }) =>
    h.sources.filter((source) => !options.domain || source.domain === options.domain),
}));
vi.mock("@repo/platform/engine/lib/edge-management", () => ({
  fetchMgmt: h.readLive,
}));
vi.mock("@repo/platform/engine/modules/system/analytics-scraper", () => ({ scrapeServerIfStale: h.scrape }));
vi.mock("@repo/platform/engine/config/env", () => ({ env: h.env }));
vi.mock("@repo/platform/engine/modules/cloud/cloud-analytics.service", () => ({ getNamespaceAnalytics: h.namespaceAnalytics }));
vi.mock("@repo/platform/engine/lib/cloud/server-link", () => ({ requireLinkedCloudServer: h.linked }));
vi.mock("@repo/platform/engine/lib/cloud/client", () => ({ cloudClient: h.cloudClient }));

const { getAnalyticsOverview } = await import("@repo/platform/engine/modules/analytics/analytics.service");
const ctx = { organizationId: "org1" } as never;
const now = Date.parse("2026-09-25T10:35:30Z");
const minute = Math.floor(now / 60_000);
const row = (offset: number, requests: number, domain = "web.example.com") => ({ domain, minute: minute + offset, requests });

beforeEach(() => {
  h.project = { id: "p1", organizationId: "org1", workspaceId: "workspace-one", activeDeploymentId: "d1" };
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  h.sources = [
    { kind: "self-hosted", domain: "web.example.com", serverId: "s1" },
    { kind: "self-hosted", domain: "api.example.com", serverId: "s1" },
  ];
  h.rows = [];
  h.live = [];
  h.scrape.mockClear();
  h.env.CLOUD_MODE = true;
  h.cloud.mockReset();
  h.namespaceAnalytics.mockReset().mockResolvedValue({ timeseries: h.cloud });
  h.linked.mockReset();
  h.cloudClient.mockReset().mockReturnValue({ analytics: { timeseries: h.cloud } });
  h.query
    .mockReset()
    .mockImplementation(async ({ domain, fromMinute, toMinute }) =>
      h.rows
        .filter(
          (row) => row.domain === domain && row.minute >= fromMinute && row.minute <= toMinute,
        )
        .map((row) => ({
          ...row,
          uniqueRequests: row.requests,
          bandwidthIn: 0,
          bandwidthOut: 0,
          responseTime: row.responseTimeSeconds ?? 0,
        })),
    );
  h.readLive.mockReset().mockImplementation(async (_server: string, path: string) => {
    const params = new URL(path, "http://edge.test").searchParams;
    return {
      buckets: h.live
        .filter(
          (row) =>
            row.domain === params.get("domain") &&
            row.minute >= Number(params.get("from")) &&
            row.minute <= Number(params.get("to")),
        )
        .map((row) => ({
          ...row,
          unique_requests: row.requests,
          bandwidth_in: 0,
          bandwidth_out: 0,
          response_time: row.responseTimeSeconds ?? 0,
        })),
    };
  });
});
afterEach(() => vi.useRealTimers());

describe("project traffic snapshot", () => {
  it("uses the live AWS account for traffic and propagates upstream errors", async () => {
    const domain = "example.cloudfront.net";
    h.sources = [{ kind: "cloudfront", deployTarget: "aws", domain, destination: { credentialId: "connection", region: "eu-west-2" } }];
    const hostingTraffic = vi.fn().mockResolvedValue([{ timestamp: 3600, requests: 15, upload: 4, download: 96 }]);
    h.account.mockResolvedValue({ capabilities: { provider: "aws", hostingTraffic } });
    const from = new Date(3600000).toISOString(), to = new Date(7200000).toISOString();
    const result = await getAnalyticsOverview(ctx, "p1", from, to);
    expect(h.account).toHaveBeenCalledWith("org1", "connection", "eu-west-2");
    expect(hostingTraffic).toHaveBeenCalledWith("p1", domain, 3600000, 7200000);
    expect(result.summary).toMatchObject({ totalRequests: 15, bandwidthIn: 4, bandwidthOut: 96, avgResponseTimeMs: null, uniqueVisitors: null });
    expect(result.periods[0]).toMatchObject({ requests: 15, bandwidthOut: 96, avgResponseTimeMs: null });
    hostingTraffic.mockRejectedValueOnce(new Error("GetMetricData access denied"));
    await expect(getAnalyticsOverview(ctx, "p1", from, to)).rejects.toThrow("GetMetricData access denied");
    expect(h.readLive).not.toHaveBeenCalled();
    expect(h.cloud).not.toHaveBeenCalled();
  });
  it("waits for the first published deployment before querying a reserved Cloud domain", async () => {
    h.project.activeDeploymentId = null;
    h.sources = [{ kind: "cloud", domain: "web.example.com" }];
    h.cloud.mockRejectedValue(new Error("404 not_found"));
    const pending = await getAnalyticsOverview(ctx, "p1");
    expect(pending.summary.lastUpdated).toBeNull();
    expect(pending.periods).toEqual([]);
    expect(h.namespaceAnalytics).not.toHaveBeenCalled();
    expect(h.cloud).not.toHaveBeenCalled();
    expect(h.query).not.toHaveBeenCalled();

    h.project.activeDeploymentId = "first-published";
    h.cloud.mockResolvedValue({ data: [] });
    const empty = await getAnalyticsOverview(ctx, "p1");
    expect(empty.summary.uniqueVisitors).toBeNull();
    expect(h.cloud).toHaveBeenCalledOnce();
  });

  it("still checks ownership before returning an undeployed project's empty state", async () => {
    h.project.activeDeploymentId = null;
    h.project.organizationId = "another-org";
    await expect(getAnalyticsOverview(ctx, "p1")).rejects.toMatchObject({ statusCode: 404 });
    expect(h.cloud).not.toHaveBeenCalled();
  });

  it("does not turn a provider failure for an already deployed site into zero traffic", async () => {
    h.sources = [{ kind: "cloud", domain: "web.example.com" }];
    h.cloud.mockRejectedValue(new Error("provider unavailable"));
    await expect(getAnalyticsOverview(ctx, "p1")).rejects.toMatchObject({
      statusCode: 502,
      code: "ANALYTICS_UPSTREAM_UNAVAILABLE",
    });
  });

  it("keeps the response-time average stable when live counters are archived", async () => {
    const traffic = { ...row(-1, 88), responseTimeSeconds: 44 };
    h.live = [traffic];
    const live = await getAnalyticsOverview(ctx, "p1");
    h.rows = [traffic];
    h.live = [];
    const archived = await getAnalyticsOverview(ctx, "p1");
    for (const snapshot of [live, archived]) {
      expect(snapshot.summary.avgResponseTimeMs).toBe(500);
      expect(snapshot.periods.find((period) => period.requests > 0)?.avgResponseTimeMs).toBe(500);
    }
  });

  it("averages all domains and hours from total durations and request counts", async () => {
    h.rows = [{ ...row(-90, 1), responseTimeSeconds: 1 }];
    h.live = [{ ...row(-1, 99, "api.example.com"), responseTimeSeconds: 9.9 }];
    const result = await getAnalyticsOverview(ctx, "p1");
    expect(result.summary.uniqueVisitors).toBeNull();
    expect(result.summary.avgResponseTimeMs).toBeCloseTo(109);
    expect(
      result.periods
        .filter((period) => period.requests > 0)
        .map((period) => period.avgResponseTimeMs),
    ).toEqual([1000, 100]);
  });

  it("converts Cloud duration sums from seconds to milliseconds once", async () => {
    h.sources = h.sources.map((source) => ({ kind: "cloud", domain: source.domain }));
    const currentHour = Math.floor(now / 3_600_000) * 3600;
    h.cloud.mockImplementation(async (domain: string) => ({
      data: [
        {
          timestamp: currentHour,
          requests: domain === "web.example.com" ? 1 : 99,
          response_time_sum: domain === "web.example.com" ? 1 : 9.9,
          bandwidth_in: 0,
          bandwidth_out: 0,
        },
      ],
    }));
    const result = await getAnalyticsOverview(ctx, "p1");
    expect(h.namespaceAnalytics).toHaveBeenCalledExactlyOnceWith("org1", "workspace-one");
    expect(h.cloudClient).not.toHaveBeenCalled();
    expect(result.summary.uniqueVisitors).toBeNull();
    expect(result.summary.avgResponseTimeMs).toBeCloseTo(109);
    expect(result.periods.at(-1)?.avgResponseTimeMs).toBeCloseTo(109);
  });

  it("reads linked Cloud counters using the project's verified remote server identity", async () => {
    h.env.CLOUD_MODE = false;
    h.sources = [{ kind: "cloud", domain: "linked.example.com" }];
    const remote = { organizationId: "remote-org", userId: "owner", apiUrl: "https://cloud.example.com", serverId: "server-two" };
    h.linked.mockResolvedValue({ remote });
    h.cloud.mockResolvedValue({ data: { data: [] } });
    await getAnalyticsOverview(ctx, "p1");
    expect(h.linked).toHaveBeenCalledExactlyOnceWith("org1", "workspace-one");
    expect(h.cloudClient).toHaveBeenCalledExactlyOnceWith({ organizationId: "org1" }, remote);
    expect(h.cloud).toHaveBeenCalledExactlyOnceWith("linked.example.com", expect.objectContaining({ interval: "hour" }), "server-two");
    expect(h.namespaceAnalytics).not.toHaveBeenCalled();

    h.cloud.mockClear();
    h.linked.mockRejectedValue(new Error("Identity changed"));
    await expect(getAnalyticsOverview(ctx, "p1")).rejects.toMatchObject({ statusCode: 502 });
    expect(h.cloud).not.toHaveBeenCalled();
  });

  it("includes retained history before the latest DB row and all project domains", async () => {
    h.rows = [row(-30, 90)];
    h.live = [row(-180, 110), row(-30, 0), row(0, 5), row(0, 1000, "api.example.com")];
    const result = await getAnalyticsOverview(ctx, "p1");
    expect(result.summary.totalRequests).toBe(1205);
    expect(result.periods.reduce((sum, period) => sum + period.requests, 0)).toBe(1205);
    expect(result.periods.find((period) => Date.parse(period.from) <= (minute - 180) * 60_000 &&
      Date.parse(period.to) > (minute - 180) * 60_000)?.requests).toBe(110);
    expect(result.periods[0].from).toBe(new Date(now - 86_400_000).toISOString());
    expect(result.periods.at(-1)?.to).toBe(new Date(now).toISOString());
    expect(h.scrape).toHaveBeenCalledTimes(1); // one server, two domains
  });

  it("deduplicates a live snapshot persisted by a concurrent scrape", async () => {
    h.live = [row(-10, 80), row(0, 7)];
    h.rows = [row(-10, 80)];
    const result = await getAnalyticsOverview(ctx, "p1");
    expect(result.summary.totalRequests).toBe(87);
    expect(result.periods.reduce((sum, period) => sum + period.requests, 0)).toBe(87);
  });

  it("allows an explicit domain scope without losing the project-wide default", async () => {
    h.live = [row(0, 10), row(0, 50, "api.example.com")];
    expect((await getAnalyticsOverview(ctx, "p1", undefined, undefined, "api.example.com")).summary.totalRequests).toBe(50);
    expect((await getAnalyticsOverview(ctx, "p1")).summary.totalRequests).toBe(60);
  });

  it("reads the retained tail of a longer historical window without exceeding the edge cap", async () => {
    h.rows = [row(-3 * 1440, 300)];
    h.live = [row(0, 7)];
    const result = await getAnalyticsOverview(ctx, "p1", new Date(now - 7 * 86_400_000).toISOString());
    expect(result.summary.totalRequests).toBe(307);
    const query = new URL(h.readLive.mock.calls[0][1], "http://edge.test").searchParams;
    expect(Number(query.get("from"))).toBe(minute - 1440);
    expect(Number(query.get("to"))).toBe(minute);
  });

  it("keeps archived traffic available when the live read fails", async () => {
    h.rows = [row(-30, 90)];
    h.readLive.mockRejectedValue(new Error("SSH unreachable"));
    const result = await getAnalyticsOverview(ctx, "p1");
    expect(result.summary.totalRequests).toBe(90);
    expect(result.periods.reduce((sum, period) => sum + period.requests, 0)).toBe(90);
  });

  it("keeps cloud totals and plotted hours on the same window and aggregates domains", async () => {
    h.sources = h.sources.map((source) => ({ kind: "cloud", domain: source.domain }));
    const currentHour = Math.floor(now / 3_600_000) * 3600;
    const bucket = (timestamp: number, requests: number) => ({
      timestamp, requests, bandwidth_in: 0, bandwidth_out: 0, response_time_sum: 0, unique_visitors: 1,
    });
    h.cloud.mockImplementation(async (domain: string) => ({ data: { data: [
      bucket(currentHour - 30 * 3600, 999), // upstream overfetch must not inflate the summary
      bucket(currentHour, domain === "web.example.com" ? 10 : 50),
    ] } }));
    const result = await getAnalyticsOverview(ctx, "p1");
    expect(result.summary.totalRequests).toBe(60);
    expect(result.periods.reduce((sum, period) => sum + period.requests, 0)).toBe(60);
    expect(result.periods.at(-1)?.to).toBe(new Date(now).toISOString());
    expect(h.scrape).not.toHaveBeenCalled();
  });
});
