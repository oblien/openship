import { describe, it, expect, beforeEach, vi } from "vitest";
import { AppError } from "@repo/core";
import { scheduledAccessBlock, scheduledAccessEmailKey } from "@repo/platform/engine/lib/scheduled-access";

// This file isolates subscription/default fan-out; real recipient policy is
// exercised through notification SDK/HTTP parity and queue tests.
vi.mock("@repo/platform/engine/lib/notification-access", () => ({ canReceiveNotification: async (userId: string) => !h.deniedUsers.has(userId) }));

/**
 * Dispatcher tier-1 (explicit subscriptions) + tier-2 (org-default fallback)
 * fan-out. Tier-2 is the consumer that makes default-enabled categories notify
 * members who never opted in — while respecting an explicit opt-out and never
 * double-firing a channel already covered by tier-1.
 */

const h = vi.hoisted(() => ({
  lookupFailure: false,
  deniedUsers: new Set<string>(),
  seededUsers: [] as string[],
  durable: [] as Array<{ key: string; userId: string; organizationId: string; channelId: string; payload?: Record<string, unknown> }>,
  recentFailures: [] as Array<{ createdAt: Date; payload: unknown }>,
  created: [] as Array<{ userId: string; channelId: string; channelKind: string; category: string }>,
  scoped: new Map<string, Array<{ id: string; userId: string; channelId: string }>>(),
  enabledSubs: [] as Array<{ id: string; userId: string; channelId: string }>,
  channelsById: {} as Record<string, { id: string; kind: string; enabled: boolean; verified: boolean; userId: string } | undefined>,
  defaults: [] as Array<{ category: string; defaultEnabled: boolean; defaultChannelKinds: string[] }>,
  touchedUserIds: [] as string[],
  members: [] as Array<{ userId: string }>,
  verifiedByKinds: [] as Array<{ id: string; kind: string; enabled: boolean; verified: boolean; userId: string }>,
  jobTriggers: [] as Array<{ eventType: string; organizationId: string }>,
}));

vi.mock("@repo/db", () => ({
  db: { transaction: async (save: (database: object) => Promise<void>) => save({}) },
  createNotificationDeliveryRepo: () => ({ createOnce: async (key: string, data: { userId: string; organizationId: string; channelId: string }) => { h.durable.push({ key, ...data }); } }),
  repos: {
    notificationSubscription: {
      listEnabledForDispatch: async (_org: string, category: string | string[]) => {
        if (h.lookupFailure) throw new Error("database unavailable");
        if (typeof category === "string") return h.enabledSubs;
        return category.flatMap(key => (h.scoped.get(key) ?? []).map(sub => ({ ...sub, category: key })))
          .filter(sub => {
            const channel = h.channelsById[sub.channelId];
            return channel?.enabled && channel.verified && channel.userId === sub.userId;
          });
      },
      listUserIdsWithSubscription: async (_org: string, keys: string | string[]) =>
        typeof keys === "string" ? h.touchedUserIds : keys.flatMap(key => (h.scoped.get(key) ?? []).map(sub => sub.userId)),
    },
    notificationChannel: {
      ensureAccountChannels: async (userId: string) => { h.seededUsers.push(userId); },
      findById: async (id: string) => h.channelsById[id],
      listVerifiedForUsersByKinds: async (userIds: string[], kinds: string[]) =>
        h.verifiedByKinds.filter((c) => userIds.includes(c.userId) && kinds.includes(c.kind)),
    },
    notificationDefault: {
      listByOrganization: async () => h.defaults,
    },
    member: {
      listByOrganization: async () => h.members,
    },
    notificationDelivery: {
      createOnce: async (key: string, data: { userId: string; organizationId: string; channelId: string; payload?: Record<string, unknown> }) => { h.durable.push({ key, ...data }); },
      listRecentApplicationFailureDeliveries: async () => h.recentFailures,
      create: async (row: { userId: string; channelId: string; channelKind: string; category: string }) => {
        h.created.push({ userId: row.userId, channelId: row.channelId, channelKind: row.channelKind, category: row.category });
        return row;
      },
    },
  },
}));

// Job-trigger side-effect is irrelevant here — stub it so we don't pull the
// job machinery (and its config/env chain) into this unit test.
vi.mock("@repo/platform/engine/modules/jobs/job-events", () => ({
  fireJobTriggers: (eventType: string, organizationId: string) => {
    h.jobTriggers.push({ eventType, organizationId });
  },
}));

import { notification } from "@repo/platform/engine/lib/notification-dispatcher";

const ch = (id: string, userId: string, kind: string, over?: Partial<{ enabled: boolean; verified: boolean }>) => ({
  id,
  userId,
  kind,
  enabled: over?.enabled ?? true,
  verified: over?.verified ?? true,
});

beforeEach(() => {
  h.lookupFailure = false; h.deniedUsers.clear(); h.seededUsers = []; h.durable = [];
  h.created = [];
  h.scoped.clear();
  h.enabledSubs = [];
  h.channelsById = {};
  h.defaults = [];
  h.touchedUserIds = [];
  h.members = [];
  h.verifiedByKinds = [];
  h.jobTriggers = [];
  h.recentFailures = [];
});

import { scanServerGroupApplicationFailures, type ApplicationFailureSuppressionEntry } from "@repo/platform/engine/modules/monitoring/application-failures";
import { applicationFailureCheck, loadRecentApplicationFailureState, notifyApplicationFailure } from "@repo/platform/engine/modules/notifications/application-failure";

describe("notification dispatcher", () => {
  it("keeps application failure monitoring off until a subscription or workspace default enables it", async () => {
    expect(await applicationFailureCheck(["p"])("org", "p")).toBe(false);
    h.defaults.push({ category: "application.failure", defaultEnabled: true, defaultChannelKinds: ["email"] });
    expect(await applicationFailureCheck(["p"])("org", "p")).toBe(true);
  });
  it("leaves an alert eligible until a channel can receive it", async () => {
    h.scoped.set("application.failure:p1", [{ id: "s", userId: "owner", channelId: "hook" }]);
    h.channelsById.hook = ch("hook", "owner", "webhook", { verified: false });
    expect(await applicationFailureCheck(["p1"])("org", "p1")).toBe(false);
    const event = { organizationId: "org", projectId: "p1", deploymentId: "d",
      level: "error" as const, journey: "answer", code: "stream_failed", count: 1, latestEventAtMs: Date.now(), scannedAtMs: Date.now() };
    expect(await notifyApplicationFailure(event)).toBe(false);
    h.channelsById.hook.verified = true;
    expect(await notifyApplicationFailure(event)).toBe(true);
    expect(h.durable).toHaveLength(1);
  });
  it("respects a project choice when the workspace defaults to email", async () => {
    h.defaults.push({ category: "application.failure", defaultEnabled: true, defaultChannelKinds: ["email"] });
    h.members.push({ userId: "owner" });
    h.verifiedByKinds.push(ch("mail", "owner", "email"));
    h.channelsById.hook = ch("hook", "owner", "webhook");
    h.scoped.set("application.failure:p1", [{ id: "s", userId: "owner", channelId: "hook" }]);
    const failure = { organizationId: "org", deploymentId: "d", level: "error" as const,
      journey: "ask", code: "stream_failed", count: 1, latestEventAtMs: Date.now(), scannedAtMs: Date.now() };
    await notifyApplicationFailure({ ...failure, projectId: "p1" });
    await notifyApplicationFailure({ ...failure, projectId: "p2" });
    expect(h.durable.map(row => row.channelId)).toEqual(["hook", "mail"]);
  });
  it("delivers application failures only to subscribed projects and rechecks access", async () => {
    const failure = { organizationId: "org", projectId: "p1", deploymentId: "d1",
      level: "error" as const, journey: "answer", code: "stream_failed", count: 1, latestEventAtMs: Date.now(), scannedAtMs: Date.now() };
    h.channelsById.hook = ch("hook", "owner", "webhook");
    h.scoped.set("application.failure:p1", [{ id: "s", userId: "owner", channelId: "hook" }]);
    const applicationFailureEnabled = applicationFailureCheck(["p1", "p2"]);
    expect(await applicationFailureEnabled("org", "p2")).toBe(false);
    expect(await applicationFailureEnabled("org", "p1")).toBe(true);
    await notifyApplicationFailure({ ...failure, projectId: "p2" });
    await notifyApplicationFailure(failure);
    h.deniedUsers.add("owner");
    expect(await applicationFailureEnabled("org", "p1")).toBe(false);
    await notifyApplicationFailure(failure);
    expect(h.durable).toHaveLength(1);
    expect(h.durable[0]).toMatchObject({ channelId: "hook", category: "application.failure",
      payload: { resourceType: "project", resourceId: "p1", journey: "answer", code: "stream_failed" } });
    expect(h.durable[0].payload?.additionalFailures).toBeUndefined();
  });

  it.each([
    { scenario: "without restarts", restarts: [] },
    { scenario: "with restarts", restarts: [14, 16, 74, 77, 314] },
  ])("keeps the same reminder schedule for a sustained outage $scenario", async ({ restarts }) => {
    h.channelsById.hook = ch("hook", "owner", "webhook");
    h.scoped.set("application.failure:p1", [{ id: "s", userId: "owner", channelId: "hook" }]);
    const start = Date.parse("2026-01-01T00:00:00Z");
    const alerts: number[] = [];
    let state = new Map<string, ApplicationFailureSuppressionEntry>();
    for (let minute = 0; minute <= 555; minute++) {
      if (restarts.includes(minute)) state = new Map();
      const nowMs = start + minute * 60_000;
      const timestamp = new Date(nowMs - 1_000).toISOString();
      const before = h.durable.length;
      const logs = ["checkout", "refund"].map(journey => ({
        timestamp,
        level: "error" as const,
        message: JSON.stringify({ openship: "application.failure", level: "error", journey, code: "quota" }),
      }));
      await scanServerGroupApplicationFailures({
        state,
        nowMs,
        loadRecent: loadRecentApplicationFailureState,
        targets: [{
          organizationId: "org",
          projectId: "p1",
          containerIds: ["web"],
          deploymentId: minute < 10 ? "d1" : "d2",
        }],
        runtime: { getRuntimeLogs: async () => logs },
      });
      if (h.durable.length === before) continue;
      expect(h.durable).toHaveLength(before + 1);
      const payload = h.durable[before]!.payload;
      expect(payload?.scannedAtMs).toBe(nowMs);
      expect(payload?.additionalFailures).toHaveLength(1);
      // Rehydrate the actual batched payload even when dispatch took several seconds.
      h.recentFailures.unshift({ createdAt: new Date(nowMs + 6_000), payload });
      alerts.push(minute);
    }
    expect(alerts).toEqual([0, 15, 75, 315, 555]);
  });

  it("canonicalizes idempotencyKey across deployments and swapped batch order, truncates >3 extras, and unpacks history", async () => {
    h.channelsById.hook = ch("hook", "owner", "webhook");
    h.scoped.set("application.failure:p1", [{ id: "s", userId: "owner", channelId: "hook" }]);
    const now = Date.now();
    await notifyApplicationFailure({
      organizationId: "org",
      projectId: "p1",
      deploymentId: "d1",
      scannedAtMs: now,
      level: "error",
      journey: "answer",
      code: "stream_failed",
      count: 2,
      latestEventAtMs: now,
      additionalFailures: [
        { level: "warn", journey: "import", code: "retry_a", count: 3, latestEventAtMs: now - 1000 },
        { level: "warn", journey: "import", code: "retry_b", count: 3, latestEventAtMs: now - 2000 },
        { level: "warn", journey: "import", code: "retry_c", count: 3, latestEventAtMs: now - 3000 },
        { level: "warn", journey: "import", code: "retry_d", count: 3, latestEventAtMs: now - 4000 },
      ],
    });
    await notifyApplicationFailure({
      organizationId: "org",
      projectId: "p1",
      deploymentId: "d2",
      scannedAtMs: now + 1_000,
      level: "warn",
      journey: "import",
      code: "retry_a",
      count: 5,
      latestEventAtMs: now - 1000,
      additionalFailures: [
        { level: "error", journey: "answer", code: "stream_failed", count: 1, latestEventAtMs: now },
        { level: "warn", journey: "import", code: "retry_b", count: 3, latestEventAtMs: now - 2000 },
        { level: "warn", journey: "import", code: "retry_c", count: 3, latestEventAtMs: now - 3000 },
        { level: "warn", journey: "import", code: "retry_d", count: 3, latestEventAtMs: now - 4000 },
      ],
    });
    expect(h.durable).toHaveLength(2);
    expect(h.durable[0].key).toBe(h.durable[1].key);
    expect(String(h.durable[0].payload?.message)).toContain(
      "(+4 more in same scan: import retry_a (3), import retry_b (3), import retry_c (3), ...)",
    );

    const createdAt = new Date(now + 6_000);
    h.recentFailures = [
      { createdAt, payload: h.durable[0].payload },
      { createdAt, payload: null },
      { createdAt, payload: { resourceId: "p1", level: "info", journey: "bad", code: "bad" } },
      { createdAt: new Date("invalid"), payload: h.durable[0].payload },
      { createdAt, payload: { resourceId: "p1", level: "error", journey: "ok", code: "e1", additionalFailures: [{ level: "bad" }] } },
    ];
    const unpacked = await loadRecentApplicationFailureState("org", now - 60_000);
    // One scan timestamp for the whole batch. Old rows fall back to their creation time.
    expect(unpacked.map(r => r.notifiedAtMs)).toEqual([now, now, now, now, now, createdAt.getTime()]);
    expect(unpacked.map((r) => `${r.projectId}:${r.level}:${r.journey}:${r.code}`)).toEqual([
      "p1:error:answer:stream_failed",
      "p1:warn:import:retry_a",
      "p1:warn:import:retry_b",
      "p1:warn:import:retry_c",
      "p1:warn:import:retry_d",
      "p1:error:ok:e1",
    ]);
  });

  it("keeps incidents distinct and allows a reminder on the next UTC day", () => {
    vi.useFakeTimers();
    try {
      const scope = ["backup", "policy", "project", "service", null, "destination"];
      vi.setSystemTime(new Date("2026-01-01T23:59:59Z"));
      const key = scheduledAccessEmailKey("CLOUD_WORKSPACE_STOPPED", scope);
      expect(scheduledAccessEmailKey("CLOUD_BILLING_BLOCKED", scope)).not.toBe(key);
      expect(scheduledAccessEmailKey("CLOUD_WORKSPACE_STOPPED", [...scope, "other"])).not.toBe(key);
      expect(scheduledAccessBlock(new AppError("Access", 409, "CLOUD_WORKSPACE_STOPPED"))).toBe("CLOUD_WORKSPACE_STOPPED");
      expect(scheduledAccessBlock(new Error("CLOUD_WORKSPACE_STOPPED"))).toBeUndefined();
      expect(scheduledAccessBlock(new AppError("Unavailable", 503, "OBLIEN_BILLING_ERROR"))).toBeUndefined();
      vi.advanceTimersByTime(1000);
      expect(scheduledAccessEmailKey("CLOUD_WORKSPACE_STOPPED", scope)).not.toBe(key);
    } finally {
      vi.useRealTimers();
    }
  });

  it("coalesces scheduled access emails without suppressing other channels or job events", async () => {
    h.channelsById = { mail: ch("mail", "u1", "email"), app: ch("app", "u1", "in_app") };
    const event = {
      organizationId: "org-one", eventType: "backup_run.failed",
      destinations: { channelIds: ["mail", "app"] },
    };
    await notification.emitSync({ ...event, emailIdempotencyKey: "scheduled-failure" });
    expect(h.durable).toMatchObject([{ channelId: "mail", key: "scheduled-failure" }]);
    expect(h.created.map(c => c.channelId)).toEqual(["app"]);
    await notification.emitSync(event);
    expect(h.created.map(c => c.channelId)).toEqual(["app", "mail", "app"]);
    expect(h.jobTriggers).toHaveLength(2);
  });

  it("merges explicit workflow channels with subscriptions without duplicate recipients", async () => {
    h.channelsById = { c_mail: ch("c_mail", "u1", "email"), c_denied: ch("c_denied", "u2", "email"), c_unverified: ch("c_unverified", "u1", "slack", { verified: false }) };
    h.enabledSubs = [{ id: "s1", userId: "u1", channelId: "c_mail" }];
    h.deniedUsers.add("u2");
    const queue = await notification.prepare({ organizationId: "org", eventType: "action_run.failed", idempotencyKey: "action:run1", destinations: { channelIds: ["c_mail", "c_mail", "c_denied", "c_unverified"], includeSubscriptions: true } });
    expect(h.durable).toHaveLength(0);
    await queue({} as never);
    expect(h.durable).toEqual([expect.objectContaining({ key: "action:run1", channelId: "c_mail" })]);
  });

  it("respects explicit empty job destinations without falling back to subscriptions", async () => {
    h.channelsById = { c_mail: ch("c_mail", "u1", "email") };
    h.enabledSubs = [{ id: "s1", userId: "u1", channelId: "c_mail" }];
    const queue = await notification.prepare({ organizationId: "org", eventType: "job_run.failed", idempotencyKey: "action:run1", destinations: { channelIds: [] } });
    await queue({} as never);
    expect(h.durable).toEqual([]);
  });

  it("carries the event organization into command-job dispatch", async () => {
    await notification.emitSync({
      organizationId: "org-source",
      eventType: "deployment.failed",
    });

    expect(h.jobTriggers).toEqual([
      { eventType: "deployment.failed", organizationId: "org-source" },
    ]);
  });

  it("tier-1: delivers to explicitly subscribed verified channels, skips unverified", async () => {
    h.channelsById = {
      c_ok: ch("c_ok", "u1", "email"),
      c_unverified: ch("c_unverified", "u1", "slack", { verified: false }),
    };
    h.enabledSubs = [
      { id: "s1", userId: "u1", channelId: "c_ok" },
      { id: "s2", userId: "u1", channelId: "c_unverified" },
    ];

    await notification.emitSync({ organizationId: "org", eventType: "deployment.failed" });

    expect(h.created.map((d) => d.channelId)).toEqual(["c_ok"]);
    expect(h.created[0].category).toBe("deploy.failed");
  });

  it("tier-2: default-enabled category notifies an untouched member on their default-kind channel", async () => {
    // deploy.failed is default-enabled in the category registry (no org row needed).
    h.members = [{ userId: "u2" }];
    h.touchedUserIds = []; // u2 never touched it
    h.verifiedByKinds = [ch("c_mail", "u2", "email")];

    await notification.emitSync({ organizationId: "org", eventType: "deployment.failed" });

    expect(h.created).toEqual([
      { userId: "u2", channelId: "c_mail", channelKind: "email", category: "deploy.failed" },
    ]);
  });

  it("tier-2 respects an explicit opt-out (a member with any sub row is excluded)", async () => {
    h.members = [{ userId: "u2" }];
    h.touchedUserIds = ["u2"]; // has a (disabled) row → opted out
    h.verifiedByKinds = [ch("c_mail", "u2", "email")];

    await notification.emitSync({ organizationId: "org", eventType: "deployment.failed" });

    expect(h.created).toEqual([]);
  });

  it("does NOT fall back for a default-OFF category with no subscriptions", async () => {
    // deploy.succeeded is default-disabled and has no org override here.
    h.members = [{ userId: "u2" }];
    h.verifiedByKinds = [ch("c_mail", "u2", "email")];

    await notification.emitSync({ organizationId: "org", eventType: "deployment.succeeded" });

    expect(h.created).toEqual([]);
  });

  it("dedupes: a channel covered by tier-1 is not re-delivered by tier-2", async () => {
    h.channelsById = { c_mail: ch("c_mail", "u1", "email") };
    h.enabledSubs = [{ id: "s1", userId: "u1", channelId: "c_mail" }];
    h.members = [{ userId: "u1" }];
    h.touchedUserIds = ["u1"]; // touched → excluded from tier-2 anyway
    h.verifiedByKinds = [ch("c_mail", "u1", "email")];

    await notification.emitSync({ organizationId: "org", eventType: "deployment.failed" });

    expect(h.created).toHaveLength(1);
    expect(h.created[0].channelId).toBe("c_mail");
  });

  it("org default override enables fallback + selects its kinds", async () => {
    // A category that is default-OFF in code, turned ON by an org default with
    // slack as the destination kind.
    h.defaults = [
      { category: "deploy.succeeded", defaultEnabled: true, defaultChannelKinds: ["slack"] },
    ];
    h.members = [{ userId: "u3" }];
    h.verifiedByKinds = [ch("c_slack", "u3", "slack"), ch("c_mail", "u3", "email")];

    await notification.emitSync({ organizationId: "org", eventType: "deployment.succeeded" });

    // Only the slack channel (the org-default kind) is used.
    expect(h.created).toEqual([
      { userId: "u3", channelId: "c_slack", channelKind: "slack", category: "deploy.succeeded" },
    ]);
  });

  it("drops non-notifiable event types", async () => {
    await notification.emitSync({ organizationId: "org", eventType: "some.internal.thing" });
    expect(h.created).toEqual([]);
  });
});


describe("durable billing notification preparation", () => {
  it("resolves access and preferences, then waits for the caller transaction before enqueueing", async () => {
    h.members = [{ userId: "owner" }, { userId: "outsider" }, { userId: "opted-out" }];
    h.deniedUsers.add("outsider");
    h.touchedUserIds = ["opted-out"];
    h.verifiedByKinds = [ch("email", "owner", "email"), ch("app", "owner", "in_app"), ch("foreign", "outsider", "email")];
    const queue = await notification.prepare({ organizationId: "org", eventType: "billing.credit_low", idempotencyKey: "evt1" });
    expect(h.seededUsers).toEqual(["owner"]);
    expect(h.created).toHaveLength(0);
    expect(h.durable).toHaveLength(0);
    await queue({} as never);
    expect(h.durable.map(row => [row.key, row.userId, row.channelId])).toEqual([["evt1", "owner", "email"], ["evt1", "owner", "app"]]);
  });
  it("surfaces lookup failures so the webhook remains retryable instead of acknowledging lost notifications", async () => {
    h.lookupFailure = true;
    await expect(notification.prepare({ organizationId: "org", eventType: "billing.credit_low", idempotencyKey: "evt1" })).rejects.toThrow("database unavailable");
    expect(h.durable).toHaveLength(0);
  });
});
