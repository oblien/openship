import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db, repos, schema } from "@repo/db";
import {
  alertSlowRoutes,
  type EdgeSlowRoutes,
} from "@repo/platform/engine/modules/monitoring/slow-routes";
import { pruneApplicationFailureReminders } from "@repo/platform/engine/modules/monitoring/application-failures";

const NOW = Date.parse("2026-12-24T14:43:00.000Z");
const DAY_MS = 86_400_000;
const KEEP = "POST /api/todos/:id/keep";

async function seedProject(id: string, hostnames: string[], environment = "production") {
  const owner = { id, name: id, slug: id, organizationId: "org" };
  await db.insert(schema.projectGroup).values(owner);
  await db.insert(schema.project).values({ ...owner, groupId: id, collectPaths: id !== "disabled", activeDeploymentId: `dep-${id}` });
  await db.insert(schema.deployment).values({
    id: `dep-${id}`,
    projectId: id,
    organizationId: "org",
    branch: "main",
    environment,
    status: "ready",
    meta: { deployTarget: "server", serverId: "s1" },
  });
  for (const hostname of hostnames) {
    await db
      .insert(schema.domain)
      .values({ id: `dom-${hostname}`, projectId: id, hostname, verificationToken: hostname, verified: hostname !== "pending.test" });
  }
}

const alerts = async () =>
  (await db.select().from(schema.notificationDelivery)).map(
    ({ payload }) => payload as Record<string, unknown>,
  );
const run = (routes: EdgeSlowRoutes["routes"], nowMs = NOW, domain = "app.test", serverId = "s1", projectId = "app") =>
  alertSlowRoutes(serverId, [[domain, { project_id: projectId, routes }]], nowMs);

describe("alertSlowRoutes", () => {
  beforeAll(async () => {
    await db.insert(schema.organization).values({ id: "org", name: "org" });
    await db
      .insert(schema.user)
      .values({ id: "owner", name: "Owner", email: "owner@example.test", emailVerified: true });
    await db
      .insert(schema.member)
      .values({ id: "member", role: "owner", userId: "owner", organizationId: "org" });
    const channel = await repos.notificationChannel.create({
      userId: "owner",
      kind: "webhook",
      label: "hook",
      verified: true,
    });
    await db.insert(schema.servers).values({ id: "s1", organizationId: "org", sshHost: "192.0.2.10" });
    for (const project of ["app", "preview", "stopped", "disabled"]) {
      await repos.notificationSubscription.upsert({
        userId: "owner",
        organizationId: "org",
        channelId: channel.id,
        category: `application.slow:${project}`,
        enabled: true,
      });
    }
    await seedProject("app", ["app.test", "www.shop.test", "ambiguous.test", "pending.test"]);
    await seedProject("disabled", ["disabled.test"]);
    await seedProject("different", ["www.ambiguous.test"]);
    await seedProject("preview", ["preview.test"], "preview");
    await seedProject("unwatched", ["unwatched.test"]);
    await seedProject("stopped", ["stopped.test"]);
    await db.update(schema.project).set({ disabledAt: new Date(NOW) }).where(eq(schema.project.id, "stopped"));
  });

  beforeEach(async () => {
    await db.delete(schema.notificationDelivery);
    await db.delete(schema.applicationFailureReminder);
  });

  it("sends one alert for a single 13 s request, however often the day is read again", async () => {
    const day = { [KEEP]: { count: 1, max_ms: 13_020 }, "GET /": { count: 9, max_ms: 9_999 } };
    for (const minutes of [0, 30, 60]) await run(day, NOW + minutes * 60_000);
    expect(await alerts()).toEqual([
      expect.objectContaining({
        eventType: "application.slow",
        resourceId: "app",
        deploymentId: "dep-app",
        route: KEEP,
        count: 1,
        maxMs: 13_020,
        message: `${KEEP} took 13.0 s to start answering`,
      }),
    ]);
  });

  it("puts routes that are due together in one alert, slowest first", async () => {
    await run({
      "GET /a": { count: 2, max_ms: 11_000 },
      "GET /b": { count: 1, max_ms: 30_000 },
    });
    expect(await alerts()).toEqual([
      expect.objectContaining({
        route: "GET /b",
        additionalRoutes: [{ route: "GET /a", count: 2, maxMs: 11_000 }],
        message: "GET /b took 30.0 s to start answering (+1 more: GET /a 11.0 s)",
      }),
    ]);
  });

  it("still alerts for a new route, and repeats a known one after a week", async () => {
    const slow = { count: 1, max_ms: 12_000 };
    await run({ "GET /a": slow });
    await run({ "GET /a": slow, "GET /b": slow }, NOW + DAY_MS);
    await pruneApplicationFailureReminders(NOW + 6 * DAY_MS);
    await run({ "GET /a": slow }, NOW + 6 * DAY_MS);
    expect((await alerts()).map(({ route }) => route)).toEqual(["GET /a", "GET /b"]);
    await run({ "GET /a": slow }, NOW + 7 * DAY_MS);
    expect((await alerts()).map(({ route }) => route)).toEqual(["GET /a", "GET /b", "GET /a"]);
  });

  it("finds a project by its www hostname", async () => {
    await run({ [KEEP]: { count: 1, max_ms: 13_000 } }, NOW, "shop.test");
    expect(await alerts()).toHaveLength(1);
  });

  it("stays quiet for previews, stopped and unwatched projects, other servers and unknown hosts", async () => {
    const slow = { [KEEP]: { count: 1, max_ms: 13_000 } };
    await run(slow, NOW, "preview.test", "s1", "preview");
    await run(slow, NOW, "stopped.test", "s1", "stopped");
    await run(slow, NOW, "unwatched.test", "s1", "unwatched");
    await run(slow, NOW, "app.test", "s2");
    await run(slow, NOW, "unknown.test");
    await run(slow, NOW, "pending.test");
    await run(slow, NOW, "ambiguous.test");
    await run(slow, NOW, "disabled.test", "s1", "disabled");
    await run(slow, NOW, "app.test", "s1", "different");
    expect(await alerts()).toEqual([]);
  });

  it("does not pass markup or links from a visitor's path into the alert", async () => {
    await run({ "GET /<!here>|*x*[a](https://b.test)": { count: 1, max_ms: 13_000 } });
    await run({ "GET /token?secret=never": { count: 1, max_ms: 13_000 } });
    expect(await alerts()).toEqual([]);
  });

  it("resolves the active release once for all hostnames on a project", async () => {
    const project = vi.spyOn(repos.project, "findById");
    const deployment = vi.spyOn(repos.deployment, "findById");
    const owners = vi.spyOn(repos.domain, "listHostnameOwners");
    const report = { project_id: "app", routes: { [KEEP]: { count: 1, max_ms: 12_000 } } };
    try {
      // Neither hostname can be attributed, so notification authorization is out of scope.
      await alertSlowRoutes("s1", [["pending.test", report], ["ambiguous.test", report]], NOW);
      expect(project).toHaveBeenCalledTimes(1);
      expect(deployment).toHaveBeenCalledTimes(1);
      expect(owners).toHaveBeenCalledTimes(1);
      expect(await alerts()).toEqual([]);
    } finally {
      project.mockRestore();
      deployment.mockRestore();
      owners.mockRestore();
    }
  });

  it("sends one batch across days and aliases without losing the worst wait", async () => {
    const sample = (max_ms: number) => ({ project_id: "app", routes: { [KEEP]: { count: 1, max_ms } } });
    await alertSlowRoutes("s1", [
      ["app.test", sample(12_000)], ["app.test", sample(18_000)], ["shop.test", sample(11_000)],
    ], NOW);
    expect(await alerts()).toEqual([expect.objectContaining({ route: KEEP, count: 3, maxMs: 18_000 })]);
  });

  it("cannot notify from a server owned by another organization even with matching deployment metadata", async () => {
    await db.insert(schema.organization).values({ id: "other", name: "other" });
    await db.update(schema.servers).set({ organizationId: "other" }).where(eq(schema.servers.id, "s1"));
    try {
      await run({ [KEEP]: { count: 1, max_ms: 13_000 } });
      expect(await alerts()).toEqual([]);
    } finally {
      await db.update(schema.servers).set({ organizationId: "org" }).where(eq(schema.servers.id, "s1"));
    }
  });
});
