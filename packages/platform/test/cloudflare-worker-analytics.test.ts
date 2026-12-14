import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cloudflareZoneGeo,
  cloudflareZoneTraffic,
  workerInvocations,
} from "@repo/adapters/compute";

const DAY = 86_400_000;
const start = Date.parse("2026-07-20T04:05:00Z");
const token = "mock-token";
const host = "docs.example.org";
const zone = "z1";

function fixture(reply: unknown) {
  const requests: { query: string; variables: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(url).toBe("https://api.cloudflare.com/client/v4/graphql");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer " + token);
    requests.push(JSON.parse(String(init.body)));
    return Response.json(reply);
  });
  return requests;
}

afterEach(() => vi.unstubAllGlobals());

describe("Cloudflare traffic", () => {
  it("reports invocations only for the requested Worker and leaves unavailable counters unset", async () => {
    const series = [
      { dimensions: { datetimeHour: "2026-07-20T07:00:00Z" }, sum: { requests: 2 } },
      { dimensions: { datetimeHour: "2026-07-20T06:00:00Z" }, sum: { requests: 9 } },
    ];
    const requests = fixture({ data: { viewer: { accounts: [{ series }] } } });
    const result = await workerInvocations(token, "account", "project", start, start + DAY);
    expect(requests[0].variables).toMatchObject({
      account: "account",
      filter: { scriptName: "project" },
    });
    expect(result).toEqual(
      series.reverse().map((row) => ({
        timestamp: Date.parse(row.dimensions.datetimeHour) / 1_000,
        requests: row.sum.requests,
      })),
    );
  });

  it("limits traffic to the verified hostname and merges partially overlapping hours at daily query boundaries", async () => {
    const series = [
      {
        dimensions: { datetimeHour: "2026-07-21T04:00:00Z" },
        count: 4,
        sum: { edgeRequestBytes: 5, edgeResponseBytes: 25, visits: 2 },
      },
    ];
    const requests = fixture({ data: { viewer: { zones: [{ series }] } } });
    const result = await cloudflareZoneTraffic(token, zone, host, start, start + DAY + 120_000);
    expect(requests).toHaveLength(2);
    for (const { variables } of requests) {
      expect(variables).toMatchObject({
        zone,
        filter: { clientRequestHTTPHost: host, requestSource: "eyeball" },
      });
    }
    expect(requests[0].variables.filter).toMatchObject({ datetime_lt: "2026-07-21T04:05:00.000Z" });
    expect(requests[1].variables.filter).toMatchObject({
      datetime_geq: "2026-07-21T04:05:00.000Z",
      datetime_lt: "2026-07-21T04:07:00.000Z",
    });
    expect(result).toEqual([
      {
        timestamp: Date.parse("2026-07-21T04:00:00Z") / 1_000,
        requests: 8,
        upload: 10,
        download: 50,
        visits: 4,
      },
    ]);
  });

  it("only fetches paths with consent and drops query strings", async () => {
    const requests = fixture({
      data: {
        viewer: {
          zones: [
            {
              countries: [
                { dimensions: { clientCountryName: "CA" }, count: 5, sum: { visits: 2 } },
              ],
              statuses: [{ dimensions: { edgeResponseStatus: 200 }, count: 5 }],
              paths: [{ dimensions: { clientRequestPath: "/hello?private=secret" }, count: 1 }],
            },
          ],
        },
      },
    });
    const result = await cloudflareZoneGeo(token, zone, host, start, start + DAY, false);
    expect(requests[0].query).not.toContain("clientRequestPath");
    expect(result).toEqual({
      total: 5,
      visits: 2,
      countries: [{ code: "CA", count: 5, pct: 100 }],
      statuses: { 200: 5 },
      topPaths: [],
    });
    const optedIn = await cloudflareZoneGeo(token, zone, host, start, start + DAY, true);
    expect(requests[1].query).toContain("clientRequestPath");
    expect(optedIn.topPaths).toEqual([{ path: "/hello", count: 1 }]);
  });

  it("rejects wildcard hostnames without requesting unscoped zone data", async () => {
    const requests = fixture({});
    await expect(
      cloudflareZoneTraffic(token, zone, "*.example.org", start, start + DAY),
    ).rejects.toThrow();
    expect(requests).toHaveLength(0);
  });

  it.each([
    { data: { viewer: { zones: [{ series: [] }] } }, errors: [{ message: "permission denied" }] },
    { data: { viewer: { zones: [] } } },
    { data: { viewer: { zones: [{ series: null }] } } },
  ])("rejects missing and partial data even on HTTP 200", async (response) => {
    fixture(response);
    await expect(
      cloudflareZoneTraffic(token, zone, host, start, start + DAY),
    ).rejects.toMatchObject({
      code: "ANALYTICS_UPSTREAM_UNAVAILABLE",
    });
  });
});
