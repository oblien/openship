import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What the edge measures must arrive in Postgres unchanged.
 *
 * The read side (geo.service) already has tests. This covers the WRITE side, which had
 * none: `scrapeServer` → `repos.analytics.upsertGeo` / `upsertBuckets`. That is the seam
 * where a per-code status map could quietly get bucketed into classes, or a country map
 * dropped, and nothing downstream would be able to tell — the dashboard would just show
 * less than the edge knew.
 *
 * ── The fixture is REAL ─────────────────────────────────────────────────────
 *
 * COLLECTED below is the verbatim response of `POST /analytics/collect` from a running
 * `openship-edge` container, after driving it with a known spread of requests:
 *
 *   US 8.8.8.8      5 × 200, 1 × 201, 2 × 404      → 8
 *   DE 78.46.0.1    1 × 200, 2 × 301, 1 × 304      → 4
 *   JP 133.11.0.1   1 × 500, 1 × 502               → 2
 *   BR 200.160.0.1  2 × 429, 1 × 200               → 3
 *
 * (Sent through a trusted `CF-Connecting-IP`, so the countries are the real-ip block's
 * work too — see packages/adapters/src/infra/edge-real-ip.ts.)
 *
 * Copied rather than invented because an invented fixture only proves the code agrees
 * with my idea of the edge's output. The whole class of bug this guards against is the
 * two disagreeing — a renamed field, a nested wrapper, a stringified count.
 */

const COLLECTED = {
  day: "20260803",
  domains: {
    "shop.example.com": {
      buckets: [
        {
          minute: 29763331,
          requests: 17,
          unique_requests: 17,
          bandwidth_in: 2120,
          bandwidth_out: 3131,
          response_time: 0,
          countries: { JP: 2, BR: 3, DE: 4, US: 8 },
        },
      ],
      flushed: 1,
      rollup: {
        day: "20260803",
        countries: { JP: 2, BR: 3, US: 8, DE: 4 },
        visitors: 4,
        paths: {
          "/moved": 2,
          "/boom": 1,
          "/missing": 2,
          "/gateway": 1,
          "/notmodified": 1,
          "/throttled": 2,
          "/": 7,
          "/created": 1,
        },
        statuses: { "201": 1, "200": 7, "304": 1, "301": 2, "502": 1, "404": 2, "429": 2, "500": 1 },
      },
    },
  },
};

const h = vi.hoisted(() => ({
  geoUpserts: [] as Array<Record<string, unknown>>,
  bucketUpserts: [] as Array<Record<string, unknown>>,
  lastMinute: null as number | null,
  finalized: new Map<string, number>(),
  totals: { domains: [{ domain: "shop.example.com" }] } as unknown,
  collected: null as unknown,
  collectedByDay: {} as Record<string, unknown>,
  servers: [] as unknown[],
  alerts: [] as unknown[],
}));

vi.mock("@repo/db", () => ({
  repos: {
    analytics: {
      getLastScrapedMinute: vi.fn(async () => h.lastMinute),
      upsertGeo: vi.fn(async (rows: Array<Record<string, unknown>>) => {
        h.geoUpserts.push(...rows);
      }),
      upsertBuckets: vi.fn(async (rows: Array<Record<string, unknown>>) => {
        h.bucketUpserts.push(...rows);
      }),
    },
    server: { listForScan: vi.fn(async () => h.servers) },
  },
}));

vi.mock("@repo/platform/engine/lib/edge-management", () => ({
  fetchMgmt: vi.fn(async (_serverId: string, path: string) =>
    path.startsWith("/analytics/totals") ? h.totals : null,
  ),
  postMgmtJson: vi.fn(async (_serverId: string, _path: string, body: { day: string }) =>
    body.day === new Date().toISOString().slice(0, 10).replace(/-/g, "")
      ? h.collected
      : (h.collectedByDay[body.day] ?? null),
  ),
  probeMgmt: vi.fn(async () => true),
}));

vi.mock("@repo/platform/engine/modules/monitoring/slow-routes", () => ({
  alertSlowRoutes: vi.fn(async (serverId: string, routes: Map<string, unknown>) => {
    h.alerts.push({ serverId, routes: [...routes.values()], storedDays: h.geoUpserts.length });
  }),
}));

/**
 * Driven through the EXPORTED entry point, with only its staleness cache stubbed.
 *
 * `scrapeServer` itself is deliberately private — `scrapeServerIfStale` wraps it with the
 * throttle and the in-flight dedup, and exporting the raw function to make it testable
 * would offer every caller a way around both. Stubbing the cache to always report "not
 * scraped recently" exercises the real path instead.
 */
vi.mock("@repo/platform/engine/lib/cache-store/index", () => ({
  cacheStore: vi.fn(async () => ({
    get: async (key: string) => h.finalized.get(key),
    set: async (key: string, value: number) => {
      if (key.startsWith("finalized:")) h.finalized.set(key, value);
    },
  })),
}));

const { scrapeServerIfStale } = await import("@repo/platform/engine/modules/system/analytics-scraper");
const scrapeServer = scrapeServerIfStale;

afterEach(() => { vi.useRealTimers(); });

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-08-03T15:00:00Z"), toFake: ["Date"] });
  h.finalized.clear();
  h.geoUpserts = [];
  h.bucketUpserts = [];
  h.lastMinute = null;
  h.totals = { domains: [{ domain: "shop.example.com" }] };
  h.collected = structuredClone(COLLECTED);
  h.collectedByDay = {};
});

/** The single geo row the scrape should have written. */
async function scrapeAndGetRollup() {
  await scrapeServer("s1");
  expect(h.geoUpserts).toHaveLength(1);
  return h.geoUpserts[0] as {
    serverId: string;
    domain: string;
    day: string;
    countries: Record<string, number>;
    statuses: Record<string, number>;
    paths: Record<string, number>;
    visitors: number;
  };
}

describe("status codes reach the DB per EXACT code", () => {
  it("persists every individual code, not 2xx/3xx/4xx/5xx classes", async () => {
    const row = await scrapeAndGetRollup();
    // The exact map the edge reported, key for key.
    expect(row.statuses).toEqual({
      "200": 7,
      "201": 1,
      "301": 2,
      "304": 1,
      "404": 2,
      "429": 2,
      "500": 1,
      "502": 1,
    });
    // And explicitly NOT collapsed on the way in. Bucketing belongs in the UI, where it
    // can be undone; bucketing here would destroy the data permanently.
    for (const cls of ["2xx", "3xx", "4xx", "5xx"]) {
      expect(row.statuses).not.toHaveProperty(cls);
    }
  });

  it("distinguishes codes that share a class", async () => {
    const row = await scrapeAndGetRollup();
    // The point of per-code: 4xx is 4, but "which 4xx" is the actionable half — 2 × 404
    // (a broken link) reads completely differently from 2 × 429 (a client being limited).
    expect(row.statuses["404"]).toBe(2);
    expect(row.statuses["429"]).toBe(2);
    expect(row.statuses["500"]).toBe(1);
    expect(row.statuses["502"]).toBe(1);
  });

  it("keeps counts as numbers, so a sum is not string concatenation", async () => {
    const row = await scrapeAndGetRollup();
    for (const v of Object.values(row.statuses)) expect(typeof v).toBe("number");
    const total = Object.values(row.statuses).reduce((a, b) => a + b, 0);
    // 17 requests were made, and every one of them produced a status.
    expect(total).toBe(17);
  });
});

describe("countries reach the DB", () => {
  it("persists the per-country map from the rollup", async () => {
    const row = await scrapeAndGetRollup();
    expect(row.countries).toEqual({ US: 8, DE: 4, BR: 3, JP: 2 });
  });

  it("also persists the per-minute country breakdown on the bucket row", async () => {
    await scrapeServer("s1");
    expect(h.bucketUpserts).toHaveLength(1);
    const b = h.bucketUpserts[0] as Record<string, unknown>;
    expect(b.countries).toEqual({ US: 8, DE: 4, BR: 3, JP: 2 });
    // Field RENAMES are the failure this catches: the edge says `unique_requests` and
    // `bandwidth_in`, the column is uniqueRequests / bandwidthIn.
    expect(b.requests).toBe(17);
    expect(b.uniqueRequests).toBe(17);
    expect(b.bandwidthIn).toBe(2120);
    expect(b.bandwidthOut).toBe(3131);
    expect(b.minute).toBe(29763331);
  });

  it("agrees with the status total — same requests counted two ways", async () => {
    const row = await scrapeAndGetRollup();
    const byCountry = Object.values(row.countries).reduce((a, b) => a + b, 0);
    const byStatus = Object.values(row.statuses).reduce((a, b) => a + b, 0);
    expect(byCountry).toBe(byStatus);
  });
});

describe("retained minute history", () => {
  it.each([null, -30, -3 * 1440])("recovers retained buckets with latest persisted minute %s", async (lastOffset) => {
    const now = Math.floor(Date.now() / 60_000);
    h.lastMinute = lastOffset === null ? null : now + lastOffset;
    const edge = new Map([[now - 300, 40], [now - 2, 8], [now, 3]]);
    const { postMgmtJson } = await import("@repo/platform/engine/lib/edge-management");
    const collect = async (_server: string, _path: string, body: unknown) => {
      const request = body as { domains: Array<{ domain: string; from: number; to: number }> };
      const { from, to } = request.domains[0];
      expect(to - from).toBeLessThan(1440);
      const buckets = [];
      for (const [minute, requests] of edge) {
        if (minute < from || minute > Math.min(to, from + 1440)) continue;
        buckets.push({ minute, requests, unique_requests: requests, bandwidth_in: 0, bandwidth_out: 0, response_time: 0 });
        edge.delete(minute);
      }
      return { domains: { "shop.example.com": { buckets } } };
    };
    const original = vi.mocked(postMgmtJson).getMockImplementation()!;
    vi.mocked(postMgmtJson).mockImplementation(collect);
    await scrapeServer("s1");
    await scrapeServer("s1");
    vi.mocked(postMgmtJson).mockImplementation(original);
    expect(h.bucketUpserts.map((row) => [row.minute, row.requests])).toEqual([[now - 300, 40], [now - 2, 8]]);
    expect([...edge]).toEqual([[now, 3]]); // current minute must keep accumulating
  });
});

describe("a day that ended since the last scrape", () => {
  it("retries incomplete reads across New Year and closes each server once", async () => {
    vi.setSystemTime(new Date("2027-01-01T00:13:00Z"));
    const domain = "shop.example.com";
    const yesterday = "20261231";
    const today = { day: "20270101", visitors: 3 };
    h.collected = { domains: { [domain]: { rollup: today } } };
    await scrapeServer("s1");
    h.collectedByDay[yesterday] = h.collected; // stale response from the wrong day
    await scrapeServer("s1");
    h.collectedByDay[yesterday] = {
      domains: {
        [domain]: { buckets: COLLECTED.domains[domain].buckets, rollup: { day: yesterday, visitors: 7 } },
      },
    };
    await scrapeServer("s1");
    await scrapeServer("s1");
    await scrapeServer("s2");
    expect(h.geoUpserts.filter(row => row.day === yesterday).map(row => row.serverId)).toEqual(["s1", "s2"]);
    expect(h.geoUpserts.filter(row => row.day === today.day)).toHaveLength(5);
    expect(h.bucketUpserts).toHaveLength(0);
  });

  it("replaces its stored totals with the final ones", async () => {
    const { postMgmtJson } = await import("@repo/platform/engine/lib/edge-management");
    vi.setSystemTime(new Date("2026-12-24T00:13:00Z"));
    // Read at 23:43. The edge kept counting that day for 17 more minutes.
    const rollup = (day: string, requests: number) => ({
      domains: {
        "shop.example.com": {
          rollup: { day, countries: { DE: requests }, visitors: 1, statuses: { "200": requests } },
        },
      },
    });
    h.collectedByDay["20261223"] = rollup("20261223", 27_979);
    h.collected = rollup("20261224", 310);

    await scrapeServer("s1");

    const stored = Object.fromEntries(h.geoUpserts.map((row) => [row.day, row.statuses]));
    expect(stored).toEqual({ "20261223": { "200": 27_979 }, "20261224": { "200": 310 } });
    // The minutes were flushed with today, so yesterday must not walk them again.
    const [window] = (vi.mocked(postMgmtJson).mock.lastCall![2] as {
      domains: { from: number; to: number }[];
    }).domains;
    expect(window!.to).toBeLessThan(window!.from);
  });
});

describe("paths and visitors", () => {
  it("persists normalized paths and the distinct-visitor count", async () => {
    const row = await scrapeAndGetRollup();
    expect(row.paths["/"]).toBe(7);
    expect(row.paths["/missing"]).toBe(2);
    // Four distinct client addresses → four visitors. Before the real-ip block this would
    // have been 1, because every request's peer was the same proxy.
    expect(row.visitors).toBe(4);
  });

  it("writes under the edge's own day key, not the control plane's date", async () => {
    const row = await scrapeAndGetRollup();
    // The edge stamps `os.date("!%Y%m%d")`. Using the API host's local date instead would
    // split one edge-day across two rows for any control plane not on UTC.
    expect(row.day).toBe("20260803");
    expect(row.serverId).toBe("s1");
    expect(row.domain).toBe("shop.example.com");
  });
});

describe("slow routes", () => {
  it("hands both days' slow routes to the alert after the counters are stored", async () => {
    const collected = (route: string) => {
      const c = structuredClone(COLLECTED);
      Object.assign(c.domains["shop.example.com"].rollup, {
        slow_routes: { [route]: { count: 1, max_ms: 13_020 } },
      });
      return c;
    };
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10).replace(/-/g, "");
    h.collected = collected("GET /today");
    h.collectedByDay[yesterday] = collected("GET /just-before-midnight");
    h.alerts = [];
    await scrapeServer("s1");
    // Both days are stored first, so a failing alert cannot cost any counters.
    expect(h.alerts).toEqual([
      { serverId: "s1", storedDays: 2, routes: [{ "GET /today": { count: 1, max_ms: 13_020 } }] },
      { serverId: "s1", storedDays: 2, routes: [{ "GET /just-before-midnight": { count: 1, max_ms: 13_020 } }] },
    ]);
  });
});

describe("partial and degenerate payloads", () => {
  it("still writes when geo is unavailable but statuses exist", async () => {
    // Every containerized edge was in this state until the GeoIP DB was baked into the
    // image. Gating the write on countries discarded the status, path and visitor counts
    // it did have.
    const c = structuredClone(COLLECTED);
    c.domains["shop.example.com"].rollup.countries = {};
    h.collected = c;
    const row = await scrapeAndGetRollup();
    expect(row.countries).toEqual({});
    expect(row.statuses["200"]).toBe(7);
  });

  it("writes nothing when every dimension is empty", async () => {
    const c = structuredClone(COLLECTED);
    c.domains["shop.example.com"].rollup = {
      day: "20260803",
      countries: {},
      visitors: 0,
      paths: {},
      statuses: {},
    };
    c.domains["shop.example.com"].buckets = [];
    h.collected = c;
    await scrapeServer("s1");
    // An empty row would overwrite a populated one for the same (server, domain, day),
    // since the upsert is last-write-wins by design.
    expect(h.geoUpserts).toHaveLength(0);
  });

  it("does not throw when the edge answers nothing", async () => {
    h.collected = null;
    await expect(scrapeServer("s1")).resolves.toBeUndefined();
    expect(h.geoUpserts).toHaveLength(0);
  });

  it("skips a domain missing from the collect response", async () => {
    h.totals = { domains: [{ domain: "shop.example.com" }, { domain: "other.example.com" }] };
    await scrapeServer("s1");
    // One requested domain answered; the other must be skipped, not written as zeros.
    expect(h.geoUpserts.map((r) => r.domain)).toEqual(["shop.example.com"]);
  });
});
