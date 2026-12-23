import { describe, expect, it, vi } from "vitest";
import {
  collectApplicationFailures,
  isProductionApplicationTarget,
  parseApplicationFailureLine,
  parseLogTimestampMs,
  pruneApplicationFailureState,
  scanServerGroupApplicationFailures,
  type ApplicationFailureProjectTarget,
  type ApplicationFailureSuppressionEntry,
} from "@repo/platform/engine/modules/monitoring/application-failures";
import type { RecentApplicationFailureRecord } from "@repo/platform/engine/modules/notifications/application-failure";

const BASE_MS = Date.parse("2026-12-21T01:30:00.000Z");
const WINDOW_MS = 5 * 60_000;
const QUIET_MS = 15 * 60_000;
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

  it("caps returned groups prioritizing errors over warns", () => {
    const entries = [
      { timestamp: isoAt(-10_000), message: failureLine({ level: "warn", code: "w_one" }) },
      { timestamp: isoAt(-9_000), message: failureLine({ level: "warn", code: "w_one" }) },
      { timestamp: isoAt(-8_000), message: failureLine({ level: "warn", code: "w_one" }) },
      { timestamp: isoAt(-7_000), message: failureLine({ level: "error", code: "e_one" }) },
      { timestamp: isoAt(-6_000), message: failureLine({ level: "error", code: "e_two" }) },
    ];
    expect(collectApplicationFailures(entries, BASE_MS, 2).map((g) => g.code)).toEqual([
      "e_two",
      "e_one",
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

describe("scanServerGroupApplicationFailures", () => {
  it("skips non-production and non-opted-in projects without reading logs", async () => {
    const isEnabled = vi.fn(async (_org: string, projectId: string) => projectId === "prod-on");
    const getRuntimeLogs = vi.fn(async () => [
      { timestamp: isoAt(-1_000), level: "error" as const, message: failureLine() },
    ]);
    const notify = vi.fn(async () => {});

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
      state: new Map(),
      isEnabled,
      notify,
    });

    expect(isEnabled.mock.calls.map(([, pid]) => pid).sort()).toEqual(["prod-off", "prod-on"]);
    expect(getRuntimeLogs).toHaveBeenCalledTimes(1);
    expect(getRuntimeLogs).toHaveBeenCalledWith("c-on", 500);
    expect(notify).toHaveBeenCalledWith({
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
    const notify = vi.fn(async () => {});

    await scanServerGroupApplicationFailures({
      runtime: { getRuntimeLogs },
      targets: [
        target({ projectId: "multi", containerIds: ["c1", "c2", "c3"] }),
        target({ projectId: "extra", containerIds: ["c4"] }),
      ],
      nowMs: BASE_MS,
      state: new Map(),
      isEnabled: async () => true,
      notify,
      maxContainers: 2,
      logTail: 2,
    });

    expect(getRuntimeLogs).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({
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

  it("suppresses repeats without stretching on old lines, extends on new lines, and keeps suppression across deployments", async () => {
    const state = new Map<string, ApplicationFailureSuppressionEntry>();
    const notify = vi.fn(async () => {});
    const oldLog = [{ timestamp: isoAt(0), level: "error" as const, message: failureLine() }];
    const runtime = { getRuntimeLogs: vi.fn(async () => oldLog) };

    await scanServerGroupApplicationFailures({
      runtime,
      targets: [target()],
      nowMs: BASE_MS,
      state,
      isEnabled: async () => true,
      notify,
    });
    await scanServerGroupApplicationFailures({
      runtime,
      targets: [target()],
      nowMs: BASE_MS + 60_000,
      state,
      isEnabled: async () => true,
      notify,
    });
    expect(notify).toHaveBeenCalledTimes(1);

    // Genuinely newer event inside quiet period extends the anchor without paging.
    const newerRuntime = {
      getRuntimeLogs: vi.fn(async () => [
        { timestamp: isoAt(5 * 60_000), level: "error" as const, message: failureLine() },
      ]),
    };
    await scanServerGroupApplicationFailures({
      runtime: newerRuntime,
      targets: [target()],
      nowMs: BASE_MS + 5 * 60_000,
      state,
      isEnabled: async () => true,
      notify,
    });
    // Fresh event inside the 5m log window at +16m stays suppressed because the +5m event extended the anchor.
    await scanServerGroupApplicationFailures({
      runtime: {
        getRuntimeLogs: async () => [
          { timestamp: isoAt(12 * 60_000), level: "error" as const, message: failureLine() },
        ],
      },
      targets: [target()],
      nowMs: BASE_MS + 16 * 60_000,
      state,
      isEnabled: async () => true,
      notify,
    });
    expect(notify).toHaveBeenCalledTimes(1);

    // New deploymentId stays suppressed for an already active failure.
    await scanServerGroupApplicationFailures({
      runtime: newerRuntime,
      targets: [target({ deploymentId: "dep2" })],
      nowMs: BASE_MS + 5 * 60_000,
      state,
      isEnabled: async () => true,
      notify,
    });
    expect(notify).toHaveBeenCalledTimes(1);

    // After quiet period from the extended anchor elapses, a fresh error pages again.
    const afterQuiet = [
      { timestamp: isoAt(QUIET_MS + 12 * 60_000), level: "error" as const, message: failureLine() },
    ];
    await scanServerGroupApplicationFailures({
      runtime: { getRuntimeLogs: async () => afterQuiet },
      targets: [target()],
      nowMs: BASE_MS + QUIET_MS + 12 * 60_000,
      state,
      isEnabled: async () => true,
      notify,
    });
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("backs off repeating alerts 15m -> 1h -> 4h, stays capped at 4h, and resets after 8h of quiet", async () => {
    const state = new Map<string, ApplicationFailureSuppressionEntry>();
    const notify = vi.fn(async () => {});
    const scanAt = (offsetMs: number) =>
      scanServerGroupApplicationFailures({
        runtime: {
          getRuntimeLogs: async () => [
            { timestamp: isoAt(offsetMs), level: "error" as const, message: failureLine() },
          ],
        },
        targets: [target()],
        nowMs: BASE_MS + offsetMs,
        state,
        isEnabled: async () => true,
        notify,
      });

    await scanAt(0);
    expect(notify).toHaveBeenCalledTimes(1);

    await scanAt(QUIET_MS);
    expect(notify).toHaveBeenCalledTimes(2);

    // Streak 2 uses a 1h quiet period.
    await scanAt(QUIET_MS + 59 * 60_000);
    expect(notify).toHaveBeenCalledTimes(2);
    const streak3At = QUIET_MS + 59 * 60_000 + HOUR_MS;
    await scanAt(streak3At);
    expect(notify).toHaveBeenCalledTimes(3);

    // Streak 3 uses a 4h quiet period and stays capped at 4h on subsequent alerts.
    await scanAt(streak3At + 3 * HOUR_MS);
    expect(notify).toHaveBeenCalledTimes(3);
    const after4h = streak3At + 3 * HOUR_MS + 4 * HOUR_MS;
    await scanAt(after4h);
    expect(notify).toHaveBeenCalledTimes(4);
    await scanAt(after4h + 3 * HOUR_MS);
    expect(notify).toHaveBeenCalledTimes(4);
    const afterSecond4h = after4h + 3 * HOUR_MS + 4 * HOUR_MS;
    await scanAt(afterSecond4h);
    expect(notify).toHaveBeenCalledTimes(5);

    // After 8h of silence, streak resets to 1 (15m quiet period).
    const afterReset = afterSecond4h + STREAK_RESET_MS;
    await scanAt(afterReset);
    expect(notify).toHaveBeenCalledTimes(6);
    await scanAt(afterReset + QUIET_MS);
    expect(notify).toHaveBeenCalledTimes(7);
  });

  it("batches due groups, skips already-suppressed groups, and leaves state clean when notify returns false", async () => {
    const state = new Map<string, ApplicationFailureSuppressionEntry>();
    let allowNotify = false;
    const notify = vi.fn(async () => allowNotify);
    const runtime = {
      getRuntimeLogs: async () => [
        {
          timestamp: isoAt(-2_000),
          level: "error" as const,
          message: failureLine({ journey: "alpha", code: "err_a" }),
        },
        {
          timestamp: isoAt(-1_000),
          level: "error" as const,
          message: failureLine({ journey: "beta", code: "err_b" }),
        },
        {
          timestamp: isoAt(-500),
          level: "error" as const,
          message: failureLine({ journey: "beta", code: "err_b" }),
        },
      ],
    };

    // Returning false leaves all due groups unsuppressed.
    await scanServerGroupApplicationFailures({
      runtime,
      targets: [target()],
      nowMs: BASE_MS,
      state,
      isEnabled: async () => true,
      notify,
    });
    expect(state.size).toBe(0);

    allowNotify = true;
    await scanServerGroupApplicationFailures({
      runtime,
      targets: [target()],
      nowMs: BASE_MS,
      state,
      isEnabled: async () => true,
      notify,
    });
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith({
      organizationId: "org1",
      projectId: "proj1",
      deploymentId: "dep1",
      level: "error",
      journey: "beta",
      code: "err_b",
      count: 2,
      latestEventAtMs: BASE_MS - 500,
      additionalFailures: [
        {
          level: "error",
          journey: "alpha",
          code: "err_a",
          count: 1,
          latestEventAtMs: BASE_MS - 2_000,
        },
      ],
    });
    expect(state.size).toBe(2);
    // Primary group sits at MRU tail.
    expect([...state.keys()].at(-1)?.endsWith("\0beta\0err_b")).toBe(true);

    // Repeating alpha alongside a fresh gamma notifies only gamma without additionalFailures.
    await scanServerGroupApplicationFailures({
      runtime: {
        getRuntimeLogs: async () => [
          {
            timestamp: isoAt(60_000),
            level: "error" as const,
            message: failureLine({ journey: "alpha", code: "err_a" }),
          },
          {
            timestamp: isoAt(60_000),
            level: "error" as const,
            message: failureLine({ journey: "gamma", code: "err_c" }),
          },
        ],
      },
      targets: [target()],
      nowMs: BASE_MS + 60_000,
      state,
      isEnabled: async () => true,
      notify,
    });
    expect(notify).toHaveBeenCalledTimes(3);
    expect(notify).toHaveBeenLastCalledWith({
      organizationId: "org1",
      projectId: "proj1",
      deploymentId: "dep1",
      level: "error",
      journey: "gamma",
      code: "err_c",
      count: 1,
      latestEventAtMs: BASE_MS + 60_000,
    });
    expect(state.get("org1\0proj1\0error\0alpha\0err_a")?.lastEventAtMs).toBe(BASE_MS + 60_000);
  });

  it("hydrates DESC history once per org across concurrent projects and ignores fan-out siblings", async () => {
    const state = new Map<string, ApplicationFailureSuppressionEntry>();
    const notify = vi.fn(async () => {});
    const loadRecent = vi.fn(async () => [
      // DB returns newest first. Include a NaN entry to ensure filtering precedes sorting.
      {
        projectId: "proj1",
        level: "error" as const,
        journey: "answer",
        code: "upstream_failed",
        notifiedAtMs: Number.NaN,
      },
      {
        projectId: "proj1",
        level: "error" as const,
        journey: "answer",
        code: "upstream_failed",
        notifiedAtMs: BASE_MS - 30 * 60_000,
      },
      {
        projectId: "proj1",
        level: "error" as const,
        journey: "answer",
        code: "upstream_failed",
        notifiedAtMs: BASE_MS - 90 * 60_000 + 1_000,
      },
      {
        projectId: "proj1",
        level: "error" as const,
        journey: "answer",
        code: "upstream_failed",
        notifiedAtMs: BASE_MS - 90 * 60_000,
      },
    ]);

    // Healthy tick skips history lookup completely.
    await scanServerGroupApplicationFailures({
      runtime: { getRuntimeLogs: async () => [] },
      targets: [target()],
      nowMs: BASE_MS,
      state,
      loadRecent,
      isEnabled: async () => true,
      notify,
    });
    expect(loadRecent).not.toHaveBeenCalled();

    // Two concurrent projects in the same org share one in-flight history load.
    await scanServerGroupApplicationFailures({
      runtime: {
        getRuntimeLogs: async () => [
          { timestamp: isoAt(-1_000), level: "error" as const, message: failureLine() },
        ],
      },
      targets: [target({ projectId: "proj1", containerIds: ["c1"] }), target({ projectId: "proj2", containerIds: ["c2"] })],
      nowMs: BASE_MS,
      state,
      loadRecent,
      isEnabled: async () => true,
      notify,
    });
    expect(loadRecent).toHaveBeenCalledTimes(1);
    expect(state.get("org1\0proj1\0error\0answer\0upstream_failed")?.streak).toBe(2);
    // proj1 is suppressed under streak-2 (1h), so only proj2 fires.
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ projectId: "proj2" }));

    // 60 minutes later (past streak-2's 1h quiet from the extended -1s anchor, still under 4h), proj1 fires.
    await scanServerGroupApplicationFailures({
      runtime: {
        getRuntimeLogs: async () => [
          { timestamp: isoAt(60 * 60_000), level: "error" as const, message: failureLine() },
        ],
      },
      targets: [target({ projectId: "proj1", containerIds: ["c1"] })],
      nowMs: BASE_MS + 60 * 60_000,
      state,
      loadRecent,
      isEnabled: async () => true,
      notify,
    });
    expect(loadRecent).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  const historyRecord = (
    notifiedAtMs: number,
    projectId = "proj1",
  ): RecentApplicationFailureRecord => ({
    projectId,
    level: "error",
    journey: "answer",
    code: "upstream_failed",
    notifiedAtMs,
  });

  const scanFailureAt = (
    state: Map<string, ApplicationFailureSuppressionEntry>,
    offsetMs: number,
    eventOffsetMs: number,
    loadRecent: (
      orgId: string,
      sinceMs: number,
    ) => Promise<readonly RecentApplicationFailureRecord[]>,
    notify: (failure: Omit<RecentApplicationFailureRecord, "notifiedAtMs">) => Promise<void>,
    targets: readonly ApplicationFailureProjectTarget[] = [target()],
  ) =>
    scanServerGroupApplicationFailures({
      runtime: {
        getRuntimeLogs: async () => [
          { timestamp: isoAt(eventOffsetMs), level: "error" as const, message: failureLine() },
        ],
      },
      targets,
      nowMs: BASE_MS + offsetMs,
      state,
      loadRecent,
      isEnabled: async () => true,
      notify,
    });

  it("hydrates steady-state streak-3 alerts from 24h lookback and resets after an 8h gap", async () => {
    const state = new Map<string, ApplicationFailureSuppressionEntry>();
    const notify = vi.fn(async () => {});
    const loadRecent = vi.fn(async (_orgId: string, sinceMs: number) => {
      expect(sinceMs).toBe(BASE_MS - 24 * HOUR_MS);
      return [
        historyRecord(BASE_MS - 2 * HOUR_MS, "proj1"),
        historyRecord(BASE_MS - 6 * HOUR_MS, "proj1"),
        historyRecord(BASE_MS - 10 * HOUR_MS, "proj1"),
        historyRecord(BASE_MS - 30 * 60_000, "proj2"),
        historyRecord(BASE_MS - 10 * HOUR_MS, "proj2"),
      ];
    });
    const targets = [
      target({ projectId: "proj1", containerIds: ["c1"] }),
      target({ projectId: "proj2", containerIds: ["c2"] }),
    ];
    await scanFailureAt(state, 0, -1_000, loadRecent, notify, targets);
    expect(state.get("org1\0proj1\0error\0answer\0upstream_failed")?.streak).toBe(3);
    // proj2 reset to streak 1 after its 9.5h gap, so 30m later it fires and advances to streak 2.
    expect(state.get("org1\0proj2\0error\0answer\0upstream_failed")?.streak).toBe(2);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ projectId: "proj2" }));

    // At +4h from the extended -1s anchor, proj1 fires again.
    await scanFailureAt(state, 4 * HOUR_MS, 4 * HOUR_MS, loadRecent, notify, [
      target({ projectId: "proj1", containerIds: ["c1"] }),
    ]);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("does not double-count a single fail-open alert with >5s DB timestamp skew on recovery", async () => {
    const state = new Map<string, ApplicationFailureSuppressionEntry>();
    const history: RecentApplicationFailureRecord[] = [];
    let fail = true;
    const loadRecent = vi.fn(async () => {
      if (fail) throw new Error("db timeout");
      return history;
    });
    const notify = vi.fn(async (failure: Omit<RecentApplicationFailureRecord, "notifiedAtMs">) => {
      history.push({ ...failure, notifiedAtMs: BASE_MS + 6_000 });
    });

    await scanFailureAt(state, 0, -1_000, loadRecent, notify);
    expect(state.get("org1\0proj1\0error\0answer\0upstream_failed")?.streak).toBe(1);

    fail = false;
    await scanFailureAt(state, 60_000, 60_000, loadRecent, notify);
    expect(state.get("org1\0proj1\0error\0answer\0upstream_failed")?.streak).toBe(1);
  });

  it("merges pre-restart history and fail-open anchor extension without double-counting streak", async () => {
    const state = new Map<string, ApplicationFailureSuppressionEntry>();
    const history: RecentApplicationFailureRecord[] = [historyRecord(BASE_MS - 30 * 60_000)];
    let fail = true;
    const loadRecent = vi.fn(async () => {
      if (fail) throw new Error("db unavailable");
      return history;
    });
    const notify = vi.fn(async (failure: Omit<RecentApplicationFailureRecord, "notifiedAtMs">) => {
      history.push({ ...failure, notifiedAtMs: BASE_MS });
    });

    await scanFailureAt(state, 0, -1_000, loadRecent, notify);
    expect(loadRecent).toHaveBeenCalledTimes(1);
    expect(state.get("org1\0proj1\0error\0answer\0upstream_failed")?.streak).toBe(1);

    // Second scan during DB blip suppresses and extends in-memory anchor to +60s.
    await scanFailureAt(state, 60_000, 60_000, loadRecent, notify);
    expect(notify).toHaveBeenCalledTimes(1);

    fail = false;
    await scanFailureAt(state, 120_000, 120_000, loadRecent, notify);
    expect(loadRecent).toHaveBeenCalledTimes(3);
    expect(state.get("org1\0proj1\0error\0answer\0upstream_failed")?.streak).toBe(2);
    expect(state.get("org1\0proj1\0error\0answer\0upstream_failed")?.lastEventAtMs).toBe(
      BASE_MS + 120_000,
    );
  });

  it("bounds state via LRU eviction, prunes retired projects, and retries when notify throws", async () => {
    const state = new Map<string, ApplicationFailureSuppressionEntry>();
    let failNotify = true;
    const notify = vi.fn(async () => {
      if (failNotify) throw new Error("queue unavailable");
    });
    const isEnabled = vi.fn(async (_org: string, projectId: string) => {
      if (projectId === "bad-optin") throw new Error("db timeout");
      return true;
    });
    const getRuntimeLogs = vi.fn(async (containerId: string) => {
      if (containerId === "c-bad") throw new Error("docker error");
      return [
        {
          timestamp: isoAt(-1_000),
          level: "error" as const,
          message: failureLine({ code: containerId.replace("-", "_") }),
        },
      ];
    });

    await scanServerGroupApplicationFailures({
      runtime: { getRuntimeLogs },
      targets: [
        target({ projectId: "bad-optin", containerIds: ["c-skip"] }),
        target({ projectId: "mixed", containerIds: ["c-bad", "c-good"] }),
      ],
      nowMs: BASE_MS,
      state,
      isEnabled,
      notify,
    });
    expect(state.size).toBe(0);

    failNotify = false;
    await scanServerGroupApplicationFailures({
      runtime: { getRuntimeLogs },
      targets: [
        target({ projectId: "p1", containerIds: ["c-one"] }),
        target({ projectId: "p2", containerIds: ["c-two"] }),
        target({ projectId: "p3", containerIds: ["c-three"] }),
      ],
      nowMs: BASE_MS,
      state,
      maxEntries: 2,
      isEnabled: async () => true,
      notify,
    });
    expect(state.size).toBe(2);
    expect([...state.keys()].map((k) => k.split("\0")[1])).toEqual(["p2", "p3"]);

    pruneApplicationFailureState(BASE_MS + 1_000, (projectId) => projectId === "p2", state);
    expect([...state.keys()].map((k) => k.split("\0")[1])).toEqual(["p3"]);
  });
});
