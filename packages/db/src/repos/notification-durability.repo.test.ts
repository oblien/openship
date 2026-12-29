import { beforeAll, beforeEach, afterAll, describe, it, expect } from "vitest";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as schema from "../schema";
import { createNotificationChannelRepo, createNotificationDeliveryRepo } from "./notification.repo";
import { createAuditEventRepo } from "./audit-event.repo";
import { createAuditSettingsRepo } from "./audit-settings.repo";
import type { Database } from "../client";

const client = new PGlite("memory://");
const db = drizzle(client, { schema });
const delivery = createNotificationDeliveryRepo(db);
const channels = createNotificationChannelRepo(db);
const data = {
  userId: "u1",
  organizationId: "org1",
  channelId: "ch1",
  channelKind: "email",
  category: "quota.warning",
  payload: { durable: true },
};
beforeAll(async () => {
  await migrate(db, { migrationsFolder: resolve(import.meta.dirname, "../../drizzle") });
  await client.exec("SET session_replication_role = replica");
});
beforeEach(async () => {
  await client.exec(
    'TRUNCATE application_failure_reminder, notification_delivery, notification_channel, oblien_webhook_event, audit_event, "user" CASCADE',
  );
});
afterAll(async () => {
  await client.close();
});

describe("durable credit notifications with real Postgres semantics", () => {
  it("rolls back recipient fan-out, exhaustion activity, and the checkpoint, and deduplicates retries", async () => {
    await expect(
      db.transaction(async (tx) => {
        await createNotificationDeliveryRepo(tx as unknown as Database).createOnce("evt1", data);
        await createAuditEventRepo(tx as unknown as Database, createAuditSettingsRepo(tx as unknown as Database)).create({
          organizationId: data.organizationId, eventType: "billing.credit_exhausted", source: "webhook",
        });
        await tx
          .insert(schema.oblienWebhookEvent)
          .values({
            oblienEventId: "evt1",
            eventType: "credits.depleted",
            processedAt: new Date(),
          });
        throw new Error("crash before commit");
      }),
    ).rejects.toThrow("crash before commit");
    expect(await db.select().from(schema.notificationDelivery)).toHaveLength(0);
    expect(await db.select().from(schema.oblienWebhookEvent)).toHaveLength(0);
    expect(await db.select().from(schema.auditEvent)).toHaveLength(0);
    await Promise.all(Array.from({ length: 10 }, () => delivery.createOnce("evt1", data)));
    await delivery.createOnce("evt1", { ...data, organizationId: "org2" });
    await delivery.createOnce("evt1", { ...data, userId: "u2" });
    expect(await db.select().from(schema.notificationDelivery)).toHaveLength(3);
  });
  it("keeps the first access warning immediate and freezes each later summary before delivery", async () => {
    await db.insert(schema.notificationChannel).values({ id: "ch1", userId: data.userId, kind: "email", label: "Ops", config: {}, verified: true });
    const add = (target: string, reason = "plan", org = "org1") => delivery.queueBackupAccessEmail(
      JSON.stringify([reason, target]), reason, { ...data, organizationId: org, category: "backup.failed",
        payload: { resourceType: "backup_run", resourceId: target, errorMessage: reason } },
    );
    await add("first");
    await Promise.all(Array.from({ length: 10 }, (_, i) => add("next" + (i % 5))));
    await add("first");
    await add("next0", "workspace");
    await add("next0", "plan", "org2");
    const immediate = await delivery.claimQueued();
    expect(immediate).toHaveLength(3);
    expect(immediate.map(row => (row.payload as { resourceId: string }).resourceId).sort()).toEqual(["first", "next0", "next0"]);
    const scheduled = (await delivery.listForUser("u1", "org1")).filter(row => row.status === "queued");
    expect(scheduled).toHaveLength(1);
    const summary = scheduled[0]!;
    expect(summary.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    expect(summary.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now() + 3600000);
    const items = (summary.payload as { scheduledBackupDigest: Record<string, { resourceId: string }> }).scheduledBackupDigest;
    expect(Object.values(items).map(item => item.resourceId).sort()).toEqual(["next0", "next1", "next2", "next3", "next4"]);
    await client.exec("UPDATE notification_delivery SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE status = 'queued'");
    expect((await delivery.claimQueued()).map(row => row.id)).toEqual([summary.id]);
    await delivery.markFailed(summary.id, "Temporary", true, 1);
    await add("later");
    await add("next0");
    const [retry] = await delivery.claimQueued();
    expect(retry).toMatchObject({ id: summary.id, attempts: 1, payload: summary.payload });
    expect((await delivery.findById(summary.id))?.payload).toEqual(summary.payload);
    expect((await delivery.listForUser("u1", "org1")).filter(row => row.status === "queued")).toHaveLength(1);
  });

  it("caps scheduled summaries, deduplicates older individual notices and leaves due batches alone", async () => {
    await db.insert(schema.notificationChannel).values({ id: "ch1", userId: data.userId, kind: "email", label: "Ops", config: {}, verified: true });
    const warning = (id: string) => ({ ...data, category: "backup.failed", payload: { resourceType: "backup_run", resourceId: id } });
    const add = (id: string) => delivery.queueBackupAccessEmail(id, "incident", warning(id));
    await delivery.createOnce("legacy", warning("legacy"));
    await add("first");
    for (let i = 1; i <= 27; i++) await add(String(i));
    await add("2");
    await add("legacy");
    const sizes = async () => (await delivery.listForUser("u1", "org1")).map(row =>
      Object.keys((row.payload as { scheduledBackupDigest?: object }).scheduledBackupDigest ?? {}).length).sort((a, b) => a - b);
    expect(await sizes()).toEqual([0, 0, 2, 25]);
    await client.exec("UPDATE notification_delivery SET next_attempt_at = NOW() - INTERVAL '1 second'");
    await add("28");
    expect(await sizes()).toEqual([0, 0, 1, 2, 25]);
    expect(await delivery.claimQueued()).toHaveLength(4);
  });

  it("uses the next UTC hour even if a self-hosted database uses a different time zone", async () => {
    await client.exec("SET TIME ZONE 'Asia/Kathmandu'");
    try {
      await db.insert(schema.notificationChannel).values({ id: "ch1", userId: data.userId, kind: "email", label: "Ops", config: {}, verified: true });
      for (const id of ["first", "second", "third"]) {
        await delivery.queueBackupAccessEmail(id, "incident", { ...data, category: "backup.failed",
          payload: { resourceType: "backup_run", resourceId: id } });
      }
      expect(await delivery.claimQueued()).toHaveLength(1);
      const result = await client.query(`
        SELECT EXTRACT(MINUTE FROM next_attempt_at AT TIME ZONE 'Asia/Kathmandu' AT TIME ZONE 'UTC')::int AS minute,
               next_attempt_at <= NOW() + INTERVAL '1 hour' AS due
        FROM notification_delivery WHERE status = 'queued'`);
      expect(result.rows).toEqual([{ minute: 0, due: true }]);
    } finally {
      await client.exec("RESET TIME ZONE");
    }
  });

  it("keeps stable IDs after process interruption and persists backoff beyond a worker restart", async () => {
    await delivery.createOnce("evt1", data);
    const [claimed] = await delivery.claimQueued();
    expect(claimed).toBeDefined();
    expect(await delivery.claimQueued()).toHaveLength(0);
    await delivery.failInterrupted("process restarted");
    const [reclaimed] = await delivery.claimQueued();
    expect(reclaimed.id).toBe(claimed.id);
    await delivery.markFailed(reclaimed.id, "SMTP unavailable", true);
    expect(await delivery.claimQueued()).toHaveLength(0);
    const [queued] = await db.select().from(schema.notificationDelivery);
    expect(queued.status).toBe("queued");
    expect(queued.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    await client.exec(
      "UPDATE notification_delivery SET next_attempt_at = NOW() - INTERVAL '1 second'",
    );
    expect((await delivery.claimQueued())[0].id).toBe(claimed.id);
  });
  it("seeds only verified account email and preserves a disabled default channel", async () => {
    await db
      .insert(schema.user)
      .values({ id: "u1", email: "one@example.test", name: "One", emailVerified: false });
    await channels.ensureAccountChannels("u1");
    expect((await channels.listByUser("u1")).map((row) => row.kind)).toEqual(["in_app"]);
    await client.exec("UPDATE \"user\" SET email_verified = true WHERE id = 'u1'");
    await channels.ensureAccountChannels("u1");
    const email = (await channels.listByUser("u1")).find((row) => row.kind === "email")!;
    expect(email.config).toEqual({ address: "one@example.test", accountEmail: true });
    await channels.update(email.id, { enabled: false });
    await channels.ensureAccountChannels("u1");
    expect((await channels.findById(email.id))?.enabled).toBe(false);
    expect(await channels.listByUser("u1")).toHaveLength(2);
  });

  it.each([true, false])("keeps existing account destinations and their enabled=%s preference", async (enabled) => {
    await db.insert(schema.user).values({
      id: "u1", email: "one@example.test", name: "One", emailVerified: true,
    });
    const email = await channels.create({
      userId: "u1", kind: "email", label: "My email", config: { address: "one@example.test" },
      verified: true, enabled,
    });
    const inbox = await channels.create({
      userId: "u1", kind: "in_app", label: "My inbox", config: {}, verified: true, enabled,
    });
    await Promise.all(Array.from({ length: 6 }, () => channels.ensureAccountChannels("u1")));
    const held = await channels.listByUser("u1");
    expect(held.map(row => row.id).sort()).toEqual([email.id, inbox.id].sort());
    expect(held.every(row => row.enabled === enabled)).toBe(true);
    expect(await channels.listVerifiedForUsersByKinds(["u1"], ["email", "in_app"]))
      .toHaveLength(enabled ? 2 : 0);
  });

  it("reports interrupted ordinary deliveries without replaying them or disturbing live claims", async () => {
    const ordinary = await delivery.create({ ...data, payload: {} });
    const live = await delivery.create({ ...data, payload: { durable: false } });
    const durable = await delivery.create(data);
    expect(await delivery.claimQueued()).toHaveLength(3);
    await client.query("UPDATE notification_delivery SET lease_until = NOW() - INTERVAL '1 second' WHERE id IN ($1, $2)", [ordinary.id, durable.id]);
    const fresh = await delivery.create({ ...data, payload: {} });
    expect((await delivery.claimQueued()).map(row => row.id).sort()).toEqual([durable.id, fresh.id].sort());
    expect(await delivery.renewLease(live.id, 1)).toBe(true);
    await delivery.markSent(ordinary.id, 1);
    await delivery.markFailed(ordinary.id, "late failure", true, 1);
    expect(await delivery.findById(ordinary.id)).toMatchObject({
      status: "failed", attempts: 1, leaseUntil: null, lastError: expect.stringContaining("interrupted"),
    });
    expect(await delivery.claimQueued()).toHaveLength(0);
  });

  it("recovers an expired claim without restarting and fences acknowledgments from the former worker", async () => {
    await delivery.createOnce("evt1", data);
    const [first] = await delivery.claimQueued();
    expect(await delivery.renewLease(first.id, first.attempts + 1)).toBe(true);
    expect(await delivery.claimQueued()).toHaveLength(0);
    await client.exec("UPDATE notification_delivery SET lease_until = NOW() - INTERVAL '1 second'");
    expect(await delivery.renewLease(first.id, first.attempts + 1)).toBe(false);
    const [second] = await delivery.claimQueued();
    expect(second.id).toBe(first.id);
    expect(second.attempts).toBe(first.attempts + 1);
    await delivery.markSent(first.id, first.attempts + 1);
    await delivery.markFailed(first.id, "late failure from old worker", false, first.attempts + 1);
    expect((await delivery.findById(first.id))?.status).toBe("sending");
    await delivery.markSent(second.id, second.attempts + 1);
    expect((await delivery.findById(second.id))?.status).toBe("sent");
  });
});


describe("inbox acknowledgement preserves delivery progress", () => {
  it.each(["email", "in_app"])("keeps viewed queued %s notifications claimable", async channelKind => {
    const row = await delivery.create({ ...data, channelKind });
    await delivery.markSeen(row.id, data.userId, data.organizationId);
    expect(await delivery.findById(row.id)).toMatchObject({ status: "queued", seenAt: expect.any(Date), attempts: 0 });
    expect(await delivery.unseenCount(data.userId, data.organizationId)).toBe(0);
    expect(await delivery.listForUser(data.userId, data.organizationId, { unseenOnly: true })).toEqual([]);
    expect((await delivery.claimQueued()).map(item => item.id)).toEqual([row.id]);
    expect((await delivery.findById(row.id))?.status).toBe("sending");
  });

  it("preserves a sending worker's lease and successful acknowledgement after inbox viewing", async () => {
    const row = await delivery.create(data);
    const [claimed] = await delivery.claimQueued();
    const before = (await delivery.findById(row.id))!;
    await delivery.markSeen(row.id, data.userId, data.organizationId);
    const viewed = (await delivery.findById(row.id))!;
    expect(viewed).toMatchObject({ status: "sending", attempts: before.attempts, leaseUntil: before.leaseUntil, seenAt: expect.any(Date) });
    expect(await delivery.renewLease(row.id, claimed.attempts + 1)).toBe(true);
    await delivery.markSent(row.id, claimed.attempts + 1);
    expect(await delivery.findById(row.id)).toMatchObject({ status: "sent", sentAt: expect.any(Date), leaseUntil: null, seenAt: viewed.seenAt });
    expect(await delivery.unseenCount(data.userId, data.organizationId)).toBe(0);
  });

  it("allows a sending worker to record failure after inbox viewing", async () => {
    const row = await delivery.create(data);
    const [claimed] = await delivery.claimQueued();
    await delivery.markSeen(row.id, data.userId, data.organizationId);
    await delivery.markFailed(row.id, "SMTP rejected delivery", false, claimed.attempts + 1);
    expect(await delivery.findById(row.id)).toMatchObject({ status: "failed", lastError: "SMTP rejected delivery", leaseUntil: null, seenAt: expect.any(Date) });
  });

  it("retains a failed delivery's outcome and error when viewed", async () => {
    const row = await delivery.create({ ...data, status: "failed", lastError: "Destination unavailable", attempts: 3 });
    await delivery.markSeen(row.id, data.userId, data.organizationId);
    expect(await delivery.findById(row.id)).toMatchObject({ status: "failed", lastError: "Destination unavailable", attempts: 3, seenAt: expect.any(Date) });
    expect(await delivery.claimQueued()).toEqual([]);
    expect(await delivery.listForUser(data.userId, data.organizationId, { excludeFailed: true })).toEqual([]);
  });

  it.each(["email", "in_app"])("retains sent-to-seen compatibility for %s and is idempotent", async channelKind => {
    const sentAt = new Date("2026-01-01T00:00:00Z");
    const row = await delivery.create({ ...data, channelKind, status: "sent", sentAt });
    await delivery.markSeen(row.id, data.userId, data.organizationId);
    const seen = (await delivery.findById(row.id))!;
    expect(seen).toMatchObject({ status: "seen", sentAt, seenAt: expect.any(Date) });
    // Fix the first-view clock well in the past so resetting it cannot pass by
    // coincidence when two calls happen during the same millisecond.
    const historical = await delivery.create({ ...data, status: "seen", seenAt: sentAt });
    await delivery.markSeen(historical.id, data.userId, data.organizationId);
    expect(await delivery.findById(historical.id)).toEqual(historical);
    await delivery.markSeen(row.id, data.userId, data.organizationId);
    expect(await delivery.findById(row.id)).toEqual(seen);
  });

  it("retains both recipient and organization boundaries", async () => {
    const own = await delivery.create(data);
    const otherUser = await delivery.create({ ...data, userId: "u2" });
    const otherOrg = await delivery.create({ ...data, organizationId: "org2" });
    await delivery.markSeen(otherUser.id, data.userId, data.organizationId);
    await delivery.markSeen(otherOrg.id, data.userId, data.organizationId);
    await delivery.markSeen(own.id, "u2", data.organizationId);
    await delivery.markSeen(own.id, data.userId, "org2");
    await delivery.markSeen("missing", data.userId, data.organizationId);
    expect(await delivery.findById(own.id)).toEqual(own);
    expect(await delivery.findById(otherUser.id)).toEqual(otherUser);
    expect(await delivery.findById(otherOrg.id)).toEqual(otherOrg);
    await delivery.markSeen(own.id, data.userId, data.organizationId);
    expect(await delivery.unseenCount(data.userId, data.organizationId)).toBe(0);
    expect(await delivery.unseenCount("u2", data.organizationId)).toBe(1);
    expect(await delivery.unseenCount(data.userId, "org2")).toBe(1);
  });
});

describe("application failure reminders", () => {
  const at = new Date("2026-12-23T12:00:00Z");
  const row = {
    organizationId: "org1", projectId: "p1", failureKey: "error|checkout|timeout",
    lastNotifiedAt: at, lastEventAt: at, streak: 1,
  };

  it("reads only the matching project, organization and failure keys inside the active window", async () => {
    await delivery.saveFailureReminders([
      row, { ...row, projectId: "p2" }, { ...row, organizationId: "org2", projectId: "p3" },
      { ...row, failureKey: "warn|checkout|timeout" },
    ]);
    const earlier = new Date(at.getTime() - 1);
    expect(await delivery.listFailureReminders("org1", "p1", [row.failureKey], earlier)).toEqual([row]);
    expect(await delivery.listFailureReminders("org2", "p1", [row.failureKey], earlier)).toEqual([]);
    expect(await delivery.listFailureReminders("org1", "p1", [row.failureKey], at)).toEqual([]);
    await delivery.saveFailureReminders([{ ...row, lastEventAt: new Date(at.getTime() + 1) }]);
    await delivery.deleteExpiredFailureReminders(at);
    expect(await db.select().from(schema.applicationFailureReminder)).toEqual([
      { ...row, lastEventAt: new Date(at.getTime() + 1) },
    ]);
  });

  it("rechecks retirement before clearing alerts and leaves other projects alone", async () => {
    const apps = ["p1", "p2", "p3", "p4"].map(id => ({
      id, name: id, slug: id, groupId: id, organizationId: row.organizationId,
    }));
    await db.insert(schema.project).values([
      { ...apps[0]!, activeDeploymentId: "dep1", disabledAt: at },
      { ...apps[1]!, activeDeploymentId: "dep2" },
      apps[2]!,
      apps[3]!,
    ]);
    await delivery.saveFailureReminders(apps.map(app => ({ ...row, projectId: app.id })));
    await delivery.deleteRetiredFailureReminders(["p1", "p2", "p3"]);
    const remaining = await db.select().from(schema.applicationFailureReminder);
    expect(remaining.map(item => item.projectId).sort()).toEqual(["p2", "p4"]);
  });

  it("rolls back deliveries and reminders together, then allows the same key to retry", async () => {
    const queue = () => db.transaction(async tx => {
      const repo = createNotificationDeliveryRepo(tx);
      await repo.createOnce("batch", { ...data, category: "application.failure" });
      await repo.saveFailureReminders([row]);
    });
    await client.exec(`ALTER TABLE application_failure_reminder ADD CONSTRAINT test_rollback CHECK (false)`);
    try {
      await expect(queue()).rejects.toThrow();
      expect(await db.select().from(schema.notificationDelivery)).toHaveLength(0);
      expect(await db.select().from(schema.applicationFailureReminder)).toHaveLength(0);
    } finally {
      await client.exec("ALTER TABLE application_failure_reminder DROP CONSTRAINT test_rollback");
    }
    await queue();
    expect(await db.select().from(schema.notificationDelivery)).toHaveLength(1);
    expect(await db.select().from(schema.applicationFailureReminder)).toEqual([row]);
  });
});
