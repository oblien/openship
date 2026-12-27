import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, repos, schema } from "@repo/db";
import * as alerts from "@repo/platform/engine/modules/notifications/application-failure";
import {
  collectApplicationFailures,
  isProductionApplicationTarget,
  parseApplicationFailureLine,
  parseLogTimestampMs,
  pruneApplicationFailureReminders,
  scanServerGroupApplicationFailures,
  type ApplicationFailureProjectTarget,
} from "@repo/platform/engine/modules/monitoring/application-failures";

const BASE_MS = Date.parse("2026-12-21T01:30:00.000Z");
const WINDOW_MS = 5 * 60_000;
const HOUR_MS = 60 * 60_000;
const STREAK_RESET_MS = 8 * HOUR_MS;
const isoAt = (offsetMs: number) => new Date(BASE_MS + offsetMs).toISOString();

function failureLine(
  overrides: Partial<{ openship: unknown; level: unknown; journey: unknown; code: unknown }> = {},
): string {
  return JSON.stringify({
    openship: "application.failure",
    level: "error",
    journey: "answer",
    code: "upstream_failed",
    ...overrides,
  });
}

function target(
  overrides: Partial<ApplicationFailureProjectTarget> = {},
): ApplicationFailureProjectTarget {
  return {
    organizationId: "org1",
    projectId: "proj1",
    projectSlug: "app-1",
    deploymentId: "dep1",
    environmentType: "production",
    deploymentEnvironment: "production",
    containerIds: ["container-1"],
    ...overrides,
  };
}

describe("parseApplicationFailureLine", () => {
  it("accepts exact 4-field error and warn lines with static identifiers and route patterns", () => {
    for (const level of ["error", "warn"] as const) {
      for (const journey of [
        "answer",
        "auth.login",
        "/api/answer",
        "GET /",
        "POST /api/chat",
        "GET /projects/:id/logs",
        "DELETE /v1/users/{id}",
        "PATCH /items/[itemId]",
      ]) {
        expect(
          parseApplicationFailureLine(failureLine({ level, journey, code: "upstream_failed" })),
        ).toEqual({
          level,
          journey,
          code: "upstream_failed",
        });
      }
    }
  });

  it("strips one trailing carriage return from CRLF/TTY logs", () => {
    expect(parseApplicationFailureLine(`${failureLine()}\r`)).toEqual({
      level: "error",
      journey: "answer",
      code: "upstream_failed",
    });
    expect(parseApplicationFailureLine(`${failureLine()}\r\r`)).toBeNull();
  });

  it("rejects invalid markers, levels, shapes, extra keys, proto keys, and unsafe identifiers", () => {
    const invalidLines = [
      failureLine({ openship: "other" }),
      failureLine({ openship: 1 }),
      failureLine({ level: "info" }),
      failureLine({ level: "fatal" }),
      JSON.stringify({ openship: "application.failure", level: "error", journey: "answer" }),
      JSON.stringify({
        openship: "application.failure",
        level: "error",
        journey: "answer",
        code: "upstream_failed",
        extra: "drop-me",
      }),
      '{"__proto__":{},"openship":"application.failure","level":"error","journey":"answer","code":"upstream_failed"}',
      "[]",
      "null",
      `prefix ${failureLine()}`,
      `${failureLine()} trailing`,
      "",
      failureLine({ journey: "a".repeat(513) }),
      failureLine({ journey: "POST /api/chat?token=123" }),
      failureLine({ journey: "POST /api/chat#frag" }),
      failureLine({ journey: "user@example.com" }),
      failureLine({ journey: "https://example.com/path" }),
      failureLine({ journey: "ERROR something bad" }),
      failureLine({ journey: "get /api/chat" }),
      failureLine({ journey: "POST not-a-path" }),
      failureLine({ journey: "A /api/chat" }),
      failureLine({ journey: "a".repeat(161) }),
      failureLine({ code: "Upstream_failed" }),
      failureLine({ code: "bad-code" }),
      failureLine({ code: "1err" }),
      failureLine({ code: "a".repeat(49) }),
    ];
    for (const line of invalidLines) {
      expect(parseApplicationFailureLine(line)).toBeNull();
    }
    expect(parseApplicationFailureLine(null)).toBeNull();
  });
});

describe("parseLogTimestampMs", () => {
  it("accepts Docker RFC3339Nano, ISO ms, whole seconds, and explicit offsets", () => {
    expect(parseLogTimestampMs("2026-12-21T01:30:00.123456789Z")).toBe(BASE_MS + 123);
    expect(parseLogTimestampMs("2026-12-21T01:30:00.456Z")).toBe(BASE_MS + 456);
    expect(parseLogTimestampMs("2026-12-21T01:30:00Z")).toBe(BASE_MS);
    expect(parseLogTimestampMs("2026-12-21T04:30:00.123456789+03:00")).toBe(BASE_MS + 123);
    expect(parseLogTimestampMs("2026-12-21T01:30:00+0000")).toBe(BASE_MS);
  });

  it("rejects missing, empty, unparseable, and timezone-less timestamps", () => {
    for (const ts of ["", "2026-12-21T01:30:00", "2026-12-21 01:30:00Z", "bad", 123, null]) {
      expect(parseLogTimestampMs(ts)).toBeNull();
    }
  });
});

describe("collectApplicationFailures", () => {
  it("drops old lines, missing timestamps, and large future skew while capping small NTP drift", () => {
    const entries = [
      { timestamp: isoAt(-WINDOW_MS - 1_000), message: failureLine({ code: "too_old" }) },
      { timestamp: isoAt(61_000), message: failureLine({ code: "too_future" }) },
      { timestamp: isoAt(30_000), message: failureLine({ code: "minor_skew" }) },
      { timestamp: "", message: failureLine({ code: "missing_ts" }) },
      { timestamp: "2026-12-21T01:30:00", message: failureLine({ code: "no_tz" }) },
    ];
    expect(collectApplicationFailures(entries, BASE_MS)).toEqual([
      { level: "error", journey: "answer", code: "minor_skew", count: 1, latestEventAtMs: BASE_MS },
    ]);
  });

  it("groups 1 error or 3 identical warns in 5 minutes and keeps levels separate", () => {
    const warn = failureLine({ level: "warn", journey: "POST /api/chat", code: "slow_upstream" });
    const otherJourney = failureLine({
      level: "warn",
      journey: "POST /api/other",
      code: "slow_upstream",
    });
    const otherCode = failureLine({ level: "warn", journey: "POST /api/chat", code: "timeout" });
    const error = failureLine({ level: "error", journey: "POST /api/chat", code: "slow_upstream" });

    const belowThreshold = [
      { timestamp: isoAt(-60_000), message: warn },
      { timestamp: isoAt(-30_000), message: warn },
      { timestamp: isoAt(-20_000), message: otherJourney },
      { timestamp: isoAt(-10_000), message: otherCode },
      { timestamp: isoAt(-WINDOW_MS - 1), message: warn },
      { timestamp: isoAt(-WINDOW_MS - 2), message: warn },
    ];
    expect(collectApplicationFailures(belowThreshold, BASE_MS)).toEqual([]);

    const mixed = [
      ...belowThreshold,
      { timestamp: isoAt(-5_000), message: warn },
      { timestamp: isoAt(-1_000), message: error },
    ];
    expect(collectApplicationFailures(mixed, BASE_MS)).toEqual([
      {
        level: "error",
        journey: "POST /api/chat",
        code: "slow_upstream",
        count: 1,
        latestEventAtMs: BASE_MS - 1_000,
      },
      {
        level: "warn",
        journey: "POST /api/chat",
        code: "slow_upstream",
        count: 3,
        latestEventAtMs: BASE_MS - 5_000,
      },
    ]);
  });

  it("prioritizes errors and keeps lower-ranked groups for suppression checks", () => {
    const entries = [
      { timestamp: isoAt(-10_000), message: failureLine({ level: "warn", code: "w_one" }) },
      { timestamp: isoAt(-9_000), message: failureLine({ level: "warn", code: "w_one" }) },
      { timestamp: isoAt(-8_000), message: failureLine({ level: "warn", code: "w_one" }) },
      { timestamp: isoAt(-7_000), message: failureLine({ level: "error", code: "e_one" }) },
      { timestamp: isoAt(-6_000), message: failureLine({ level: "error", code: "e_two" }) },
    ];
    expect(collectApplicationFailures(entries, BASE_MS).map((g) => g.code)).toEqual([
      "e_two",
      "e_one",
      "w_one",
    ]);
  });
});

describe("isProductionApplicationTarget", () => {
  it("allows production targets only and defaults omitted fields to production", () => {
    expect(
      isProductionApplicationTarget({
        environmentType: "production",
        deploymentEnvironment: "production",
      }),
    ).toBe(true);
    expect(isProductionApplicationTarget({})).toBe(true);
    expect(
      isProductionApplicationTarget({
        environmentType: "preview",
        deploymentEnvironment: "production",
      }),
    ).toBe(false);
    expect(
      isProductionApplicationTarget({
        environmentType: "development",
        deploymentEnvironment: "production",
      }),
    ).toBe(false);
    expect(
      isProductionApplicationTarget({
        environmentType: "production",
        deploymentEnvironment: "preview",
      }),
    ).toBe(false);
  });
});

const prepare = alerts.prepareApplicationFailure;
const notify = vi.spyOn(alerts, "prepareApplicationFailure");
const save = (count = 1) => Object.assign(async () => {}, { count });

async function seedProjects(organizationId: string, ids: string[]) {
  await db.insert(schema.organization).values({ id: organizationId, name: organizationId });
  const apps = ids.map(id => ({ id, name: id, slug: id, organizationId }));
  await db.insert(schema.projectGroup).values(apps);
  await db.insert(schema.project).values(apps.map(app => ({ ...app, groupId: app.id })));
}

describe("scanServerGroupApplicationFailures", () => {
  beforeAll(async () => {
    await seedProjects("org1", ["proj1", "prod-on", "multi"]);
    await seedProjects("org2", Array.from({ length: 32 }, (_, i) => "other-" + i));
  });

  beforeEach(async () => {
    await db.delete(schema.applicationFailureReminder);
    notify.mockReset().mockResolvedValue(save());
  });

  it("skips non-production and non-opted-in projects without reading logs", async () => {
    const isEnabled = vi.fn(async (_org: string, projectId: string) => projectId === "prod-on");
    const getRuntimeLogs = vi.fn(async () => [
      { timestamp: isoAt(-1_000), level: "error" as const, message: failureLine() },
    ]);

    await scanServerGroupApplicationFailures({
      runtime: { getRuntimeLogs },
      targets: [
        target({ projectId: "preview-proj", environmentType: "preview", containerIds: ["c-prev"] }),
        target({ projectId: "dev-proj", environmentType: "development", containerIds: ["c-dev"] }),
        target({
          projectId: "preview-dep",
          deploymentEnvironment: "preview",
          containerIds: ["c-pdep"],
        }),
        target({ projectId: "prod-off", containerIds: ["c-off"] }),
        target({ projectId: "prod-on", containerIds: ["c-on"] }),
      ],
      nowMs: BASE_MS,
      isEnabled,
    });

    expect(isEnabled.mock.calls.map(([, pid]) => pid).sort()).toEqual(["prod-off", "prod-on"]);
    expect(getRuntimeLogs).toHaveBeenCalledTimes(1);
    expect(getRuntimeLogs).toHaveBeenCalledWith("c-on", 500);
    expect(notify).toHaveBeenCalledWith({
      scannedAtMs: BASE_MS,
      organizationId: "org1",
      projectId: "prod-on",
      deploymentId: "dep1",
      level: "error",
      journey: "answer",
      code: "upstream_failed",
      count: 1,
      latestEventAtMs: BASE_MS - 1_000,
    });
  });

  it("does no work after the server deadline", async () => {
    const isEnabled = vi.fn(async () => true);
    const getRuntimeLogs = vi.fn(async () => []);
    await scanServerGroupApplicationFailures({
      runtime: { getRuntimeLogs },
      targets: [target()],
      remainingMs: 0,
      isEnabled,
    });
    expect(isEnabled).not.toHaveBeenCalled();
    expect(getRuntimeLogs).not.toHaveBeenCalled();
  });

  it.each([60, 61, 120])("rotates the 60 reads over %i eligible containers per server", async total => {
    const ids = Array.from({ length: total - 1 }, (_, i) => String(i).padStart(3, "0"));
    const seen: string[] = [];
    const scan = (cursor: { after?: string }) => scanServerGroupApplicationFailures({
      cursor,
      targets: [
        target({ projectId: "a", containerIds: [...ids, ids[0]!] }),
        target({ projectId: "b", containerIds: ["disabled"] }),
        target({ projectId: "z", containerIds: ["last"] }),
      ],
      isEnabled: async (_, project) => project !== "b",
      runtime: { getRuntimeLogs: async id => { seen.push(id); return []; } },
    });
    const one = {};
    await scan(one);
    expect(seen).toHaveLength(60);
    ids.reverse();
    await scan(one);
    expect(seen).toHaveLength(120);
    expect(new Set(seen)).toEqual(new Set([...ids, "last"]));
    await scan({});
    expect(seen[120]).toBe("000");
  });

  it("advances past a failed read even when its container disappears", async () => {
    const cursor = {};
    const read = vi.fn().mockRejectedValueOnce(new Error("gone")).mockResolvedValue([]);
    for (const containerIds of [["a", "b", "c"], ["c", "a", "b"], ["a", "c"]]) {
      await scanServerGroupApplicationFailures({
        cursor, targets: [target({ containerIds })], maxContainers: 1,
        isEnabled: async () => true, runtime: { getRuntimeLogs: read },
      });
    }
    expect(read.mock.calls.map(call => call[0])).toEqual(["a", "b", "c"]);
  });

  it("shares the log read limit across single-container projects", async () => {
    let active = 0;
    let peak = 0;
    const getRuntimeLogs = vi.fn(async () => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return [];
    });
    await scanServerGroupApplicationFailures({
      runtime: { getRuntimeLogs },
      targets: Array.from({ length: 6 }, (_, i) =>
        target({ projectId: "p" + i, containerIds: ["c" + i] }),
      ),
      isEnabled: async () => true,
    });
    expect(peak).toBe(4);
    expect(getRuntimeLogs).toHaveBeenCalledTimes(6);
  });

  it("aggregates warns across containers and enforces container budget and logTail", async () => {
    const warn = failureLine({ level: "warn", journey: "GET /api/stream", code: "empty_chunk" });
    const getRuntimeLogs = vi.fn(async (containerId: string) => {
      if (containerId === "c1") {
        return [
          {
            timestamp: isoAt(-10_000),
            level: "error" as const,
            message: failureLine({ code: "dropped_head" }),
          },
          { timestamp: isoAt(-5_000), level: "warn" as const, message: warn },
          { timestamp: isoAt(-4_000), level: "warn" as const, message: warn },
        ];
      }
      if (containerId === "c2")
        return [{ timestamp: isoAt(-3_000), level: "warn" as const, message: warn }];
      return [
        {
          timestamp: isoAt(-1_000),
          level: "error" as const,
          message: failureLine({ code: "over_budget" }),
        },
      ];
    });

    await scanServerGroupApplicationFailures({
      runtime: { getRuntimeLogs },
      targets: [
        target({ projectId: "multi", containerIds: ["c1", "c2", "c3"] }),
        target({ projectId: "extra", containerIds: ["c4"] }),
      ],
      nowMs: BASE_MS,
      isEnabled: async () => true,
      maxContainers: 2,
      logTail: 2,
    });

    expect(getRuntimeLogs).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({
      scannedAtMs: BASE_MS,
      organizationId: "org1",
      projectId: "multi",
      deploymentId: "dep1",
      level: "warn",
      journey: "GET /api/stream",
      code: "empty_chunk",
      count: 3,
      latestEventAtMs: BASE_MS - 3_000,
    });
  });

  const scan = (
    minute: number,
    journeys = ["checkout"],
    targets = [target()],
    eventMinute = minute,
  ) => scanServerGroupApplicationFailures({
    nowMs: BASE_MS + minute * 60_000,
    targets,
    isEnabled: async () => true,
    runtime: {
      getRuntimeLogs: async () => journeys.map(journey => ({
        timestamp: isoAt(eventMinute * 60_000),
        level: "error" as const,
        message: failureLine({ journey }),
      })),
    },
  });

  it("does not look up reminder state on a healthy tick", async () => {
    const lookup = vi.spyOn(repos.notificationDelivery, "listFailureReminders");
    try {
      await scan(0, []);
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
    }
  });

  it("keeps the queue cadence through deploys, restarts and late logs", async () => {
    // Every scan reads the committed state, including activity between notifications.
    for (const minute of [0, 1, 12, 14, 15, 16, 74, 75, 77, 314, 315, 554, 555]) {
      await scan(minute, ["pay", "search"], [target({ deploymentId: minute < 10 ? "a" : "b" })],
        minute === 0 ? -4 : minute);
    }
    expect(notify.mock.calls.map(([input]) => (input.scannedAtMs - BASE_MS) / 60_000))
      .toEqual([0, 15, 75, 315, 555]);
    expect(notify.mock.calls.every(([input]) => input.additionalFailures?.length === 1)).toBe(true);
  });

  it("prioritizes errors in a burst and only batches reminders that are due after redeploy", async () => {
    const burst = (minute: number, deploymentId: string, includeNew: boolean) => {
      const codes = ["slow", "slow", "slow", "quota", "quota", "timeout"];
      if (includeNew) codes.push("offline");
      return scanServerGroupApplicationFailures({
        nowMs: BASE_MS + minute * 60_000,
        targets: [target({ deploymentId })],
        isEnabled: async () => true,
        runtime: { getRuntimeLogs: async () => codes.map(code => ({
          timestamp: isoAt(minute * 60_000),
          level: "error" as const,
          message: failureLine({ code, level: code === "slow" ? "warn" : "error" }),
        })) },
      });
    };
    await burst(0, "original", false);
    await burst(5, "replacement", true);
    await burst(15, "replacement", true);

    const batches = notify.mock.calls.map(([batch]) => batch);
    expect(batches).toHaveLength(3);
    for (const index of [0, 2]) {
      expect(batches[index]).toMatchObject({
        level: "error", code: "quota", count: 2,
        additionalFailures: [
          { level: "error", code: "timeout", count: 1 },
          { level: "warn", code: "slow", count: 3 },
        ],
      });
    }
    expect(batches[1]).toMatchObject({ deploymentId: "replacement", code: "offline", count: 1 });
    expect(batches[1]?.additionalFailures).toBeUndefined();
    expect(batches[2]?.deploymentId).toBe("replacement");
  });

  it("measures eight quiet hours from the last matching log, including suppressed repeats", async () => {
    await scan(0);
    await scan(10);
    const [stored] = await db.select().from(schema.applicationFailureReminder);
    expect(stored).toMatchObject({
      lastNotifiedAt: new Date(BASE_MS),
      lastEventAt: new Date(isoAt(10 * 60_000)),
      streak: 1,
    });
    await scan(480);
    await scan(495);
    expect(notify).toHaveBeenCalledTimes(2);
    await scan(975);
    await scan(990);
    expect(notify).toHaveBeenCalledTimes(4);
    await pruneApplicationFailureReminders(BASE_MS + 990 * 60_000 + STREAK_RESET_MS);
    expect(await db.select().from(schema.applicationFailureReminder)).toHaveLength(0);
  });

  it("leaves a rejected, failed or rolled-back batch eligible for retry", async () => {
    const failingSave = Object.assign(async () => { throw new Error("enqueue failed"); }, { count: 1 });
    notify.mockResolvedValueOnce(save(0))
      .mockRejectedValueOnce(new Error("recipient lookup failed"))
      .mockResolvedValueOnce(failingSave);
    for (const minute of [0, 1, 2]) {
      await scan(minute, ["pay", "search"]);
      expect(await db.select().from(schema.applicationFailureReminder)).toHaveLength(0);
    }
    await scan(3, ["pay", "search"]);
    await scan(4, ["pay", "search"]);
    expect(notify).toHaveBeenCalledTimes(4);
    expect(await db.select().from(schema.applicationFailureReminder)).toHaveLength(2);
    notify.mockResolvedValueOnce(save(0));
    await scan(18, ["pay"]);
    await scan(19, ["pay"]);
    expect(notify).toHaveBeenCalledTimes(6);
  });

  it("serializes overlapping scans of the same project", async () => {
    await Promise.all([scan(0), scan(1), scan(2)]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(await db.select().from(schema.applicationFailureReminder)).toHaveLength(1);
  });

  it("commits one real delivery per channel and a separate timer for each batched failure", async () => {
    notify.mockImplementation(prepare);
    const userId = "owner";
    const organizationId = "org1";
    await db.insert(schema.user).values({ id: userId, name: "Owner", email: "owner@example.test", emailVerified: true });
    await db.insert(schema.member).values({ id: "member", role: "owner", userId, organizationId });
    for (const kind of ["in_app", "webhook"]) {
      const channel = await repos.notificationChannel.create({ userId, kind, label: kind, verified: true });
      await repos.notificationSubscription.upsert({
        userId, organizationId, channelId: channel.id, category: "application.failure", enabled: true,
      });
    }
    for (const minute of [0, 1, 15]) await scan(minute, ["pay", "search", "profile"]);
    const queued = await db.select().from(schema.notificationDelivery);
    expect(queued).toHaveLength(4);
    for (const row of queued) {
      expect(row.payload).toMatchObject({ resourceId: "proj1", journey: "pay", additionalFailures: [
        { journey: "profile" }, { journey: "search" },
      ] });
    }
    const timers = await db.select().from(schema.applicationFailureReminder);
    expect(timers).toHaveLength(3);
    expect(timers.every(row => row.streak === 2)).toBe(true);
  });

  const burst = Array.from({ length: 64 }, (_, i) => "busy" + i);

  it("applies the 64-group cap after suppression and leaves overflow eligible", async () => {
    await scan(0, [...burst, ...burst, "checkout"]);
    expect(notify.mock.calls[0]![0].additionalFailures).toHaveLength(63);
    await scan(1, [...burst, ...burst, "checkout"]);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1]![0].journey).toBe("checkout");
    expect(notify.mock.calls[1]![0].additionalFailures).toBeUndefined();
    await scan(2, [...burst, ...burst, "new_failure"]);
    expect(notify.mock.calls[2]![0].journey).toBe("new_failure");
  });

  it("keeps independent timers across workspaces and more than 2,000 active groups", async () => {
    await scan(0);
    await scan(15);
    const otherProjects = Array.from({ length: 32 }, (_, i) =>
      target({ organizationId: "org2", projectId: "other-" + i }));
    await scan(16, burst, otherProjects);
    await scan(17, burst, otherProjects);
    await scan(18);
    expect(notify.mock.calls.filter(([input]) => input.organizationId === "org1")).toHaveLength(2);
    expect(notify.mock.calls.filter(([input]) => input.organizationId === "org2")).toHaveLength(32);
    await scan(75);
    expect(notify.mock.calls.at(-1)![0].projectId).toBe("proj1");
  });
});
