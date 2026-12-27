import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { eq } from "@repo/db";
import { db, repos, schema, seedOwner, type SeededOwner } from "../jobs/_harness";
import { seedDeployment, seedProject } from "../../helpers/seed";
import { handleApiError } from "../../../src/middleware/error-handler";
import { projectRoutes } from "../../../src/modules/projects/project.routes";

const app = new Hono().onError(handleApiError).route("/api/projects", projectRoutes);

let seq = 0;
const uid = (p: string) => `${p}_${Date.now().toString(36)}_${seq++}`;

async function join(actor: SeededOwner, orgId: string, role: "owner" | "admin" | "member" | "restricted") {
  await db.insert(schema.member).values({ id: uid("mem"), userId: actor.userId, organizationId: orgId, role });
}

async function seedServer(organizationId: string, sshHost: string, over: Partial<typeof schema.servers.$inferInsert> = {}) {
  const [row] = await db.insert(schema.servers).values({ id: uid("srv"), organizationId, name: sshHost, sshHost, ...over }).returning();
  return row!;
}

function call(actor: SeededOwner, orgId: string, path: string, body: unknown) {
  return app.request(path, {
    method: "POST",
    headers: { ...actor.auth, "X-Organization-Id": orgId, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** One user who administers two workspaces: the usual shape of a move. */
async function twoWorkspaces() {
  const actor = await seedOwner({ bound: false });
  const other = await seedOwner();
  await join(actor, other.orgId, "admin");
  return { actor, source: actor.orgId, target: other.orgId };
}

describe("moving a project to another workspace", () => {
  it("moves every environment, its history and its server binding to the destination", async () => {
    const { actor, source, target } = await twoWorkspaces();
    const sourceServer = await seedServer(source, "203.0.113.20");
    const targetServer = await seedServer(target, "203.0.113.20");
    const production = await seedProject(source, { serverId: sourceServer.id });
    const staging = await seedProject(source, {
      groupId: production.groupId, serverId: sourceServer.id,
      environmentName: "Staging", environmentSlug: "staging", environmentType: "preview",
    });
    const deployment = await seedDeployment(production, { status: "ready", meta: { serverId: sourceServer.id } });
    await db.insert(schema.applicationFailureReminder).values({
      organizationId: source, projectId: production.id, failureKey: "transient",
      lastEventAt: new Date(), lastNotifiedAt: new Date(), streak: 1,
    });
    const sourceMember = await seedOwner({ bound: false });
    await join(sourceMember, source, "member");
    expect((await app.request(`/api/projects/${production.id}`, { headers: { ...sourceMember.auth, "X-Organization-Id": source } })).status).toBe(200);
    const restricted = await seedOwner();
    await join(restricted, source, "restricted");
    await repos.resourceGrant.upsert({
      organizationId: source, userId: restricted.userId, resourceType: "project",
      resourceId: production.id, permissions: ["write"], grantedByUserId: actor.userId,
    });

    const preview = await call(actor, source, `/api/projects/${production.id}/transfer/workspace/preview`, { targetOrganizationId: target });
    expect(preview.status).toBe(200);
    const plan = await preview.json();
    expect(plan).toMatchObject({ ok: true, groupId: production.groupId, blockers: [] });
    expect(plan.servers).toEqual([expect.objectContaining({ sourceId: sourceServer.id, targetId: targetServer.id })]);
    expect(plan.environments.map((row: { id: string }) => row.id).sort()).toEqual([production.id, staging.id].sort());

    const response = await call(actor, source, `/api/projects/${staging.id}/transfer/workspace`, { targetOrganizationId: target });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, organizationId: target, moved: { project_app: 1, project: 2, deployment: 1, resource_grant_removed: 1 } });

    const [group] = await db.select().from(schema.projectGroup).where(eq(schema.projectGroup.id, production.groupId));
    expect(group!.organizationId).toBe(target);
    for (const id of [production.id, staging.id]) {
      const [row] = await db.select().from(schema.project).where(eq(schema.project.id, id));
      expect(row).toMatchObject({ organizationId: target, serverId: targetServer.id });
    }
    const [deployed] = await db.select().from(schema.deployment).where(eq(schema.deployment.id, deployment.id));
    expect(deployed!.organizationId).toBe(target);
    expect((deployed!.meta as { serverId: string }).serverId).toBe(targetServer.id);
    expect(await db.select().from(schema.resourceGrant).where(eq(schema.resourceGrant.resourceId, production.id))).toEqual([]);

    expect(await db.select().from(schema.applicationFailureReminder)
      .where(eq(schema.applicationFailureReminder.projectId, production.id))).toEqual([]);

    // Members of only the source workspace lose access; the destination gains it.
    const read = (who: SeededOwner, orgId: string) =>
      app.request(`/api/projects/${production.id}`, { headers: { ...who.auth, "X-Organization-Id": orgId } });
    expect((await read(sourceMember, source)).status).toBe(404);
    expect((await read(actor, target)).status).toBe(200);
  });

  it("preserves the original backup owner after policy deletion and blocks old webhook authority", async () => {
    const { actor, source, target } = await twoWorkspaces();
    const project = await seedProject(source);
    const runId = uid("backup");
    await db.insert(schema.backupRun).values({
      id: runId, organizationId: source, projectId: project.id, triggeredBy: "manual",
      status: "succeeded", finishedAt: new Date(), manifestKey: "history/manifest.json",
    });
    await db.insert(schema.incomingWebhook).values({
      id: uid("hook"), organizationId: source, projectId: project.id, name: "deploy", actionType: "deploy",
    });
    const path = `/api/projects/${project.id}/transfer/workspace`;
    const input = { targetOrganizationId: target };
    const plan = await (await call(actor, source, path + "/preview", input)).json();
    expect(plan.blockers.map((item: { code: string }) => item.code))
      .toEqual(expect.arrayContaining(["BACKUP_HISTORY", "INCOMING_WEBHOOK"]));
    expect((await call(actor, source, path, input)).status).toBe(409);
    expect(await repos.project.findById(project.id)).toMatchObject({ organizationId: source });
    const [run] = await db.select().from(schema.backupRun).where(eq(schema.backupRun.id, runId));
    expect(run?.organizationId).toBe(source);
  });

  it("refuses with blockers when the destination has no server for the same host", async () => {
    const { actor, source, target } = await twoWorkspaces();
    const sourceServer = await seedServer(source, "203.0.113.21");
    await seedServer(target, "198.51.100.9");
    const project = await seedProject(source, { serverId: sourceServer.id });

    const response = await call(actor, source, `/api/projects/${project.id}/transfer/workspace`, { targetOrganizationId: target });
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(JSON.stringify(body)).toContain("SERVER_MISSING");
    const [row] = await db.select().from(schema.project).where(eq(schema.project.id, project.id));
    expect(row!.organizationId).toBe(source);
  });

  it("asks for a server choice when the host is registered twice, and only accepts the same host", async () => {
    const { actor, source, target } = await twoWorkspaces();
    const sourceServer = await seedServer(source, "203.0.113.22");
    await seedServer(target, "203.0.113.22", { name: "first" });
    const second = await seedServer(target, "203.0.113.22", { name: "second" });
    const elsewhere = await seedServer(target, "198.51.100.10");
    const project = await seedProject(source, { serverId: sourceServer.id });
    const path = `/api/projects/${project.id}/transfer/workspace/preview`;

    const ambiguous = await (await call(actor, source, path, { targetOrganizationId: target })).json();
    expect(ambiguous.blockers.map((row: { code: string }) => row.code)).toEqual(["SERVER_MAPPING_REQUIRED"]);
    expect(ambiguous.servers[0].candidates).toHaveLength(2);

    const wrongHost = await (await call(actor, source, path, { targetOrganizationId: target, serverMappings: { [sourceServer.id]: elsewhere.id } })).json();
    expect(wrongHost.blockers.map((row: { code: string }) => row.code)).toEqual(["SERVER_MAPPING_INVALID"]);

    const chosen = await (await call(actor, source, path, { targetOrganizationId: target, serverMappings: { [sourceServer.id]: second.id } })).json();
    expect(chosen).toMatchObject({ ok: true, servers: [{ targetId: second.id }] });
  });

  it("requires owner or admin membership in the destination workspace", async () => {
    const actor = await seedOwner({ bound: false });
    const stranger = await seedOwner();
    const teammate = await seedOwner();
    await join(actor, teammate.orgId, "member");
    const project = await seedProject(actor.orgId);
    const path = `/api/projects/${project.id}/transfer/workspace/preview`;

    expect((await call(actor, actor.orgId, path, { targetOrganizationId: stranger.orgId })).status).toBe(404);
    expect((await call(actor, actor.orgId, path, { targetOrganizationId: teammate.orgId })).status).toBe(403);
    expect((await call(actor, actor.orgId, path, { targetOrganizationId: actor.orgId })).status).toBe(409);
  });

  it("rejects a changed SSH identity even after a successful preview", async () => {
    const { actor, source, target } = await twoWorkspaces();
    const server = await seedServer(source, "203.0.113.23", { sshHostKey: "test-key-a" });
    const other = await seedServer(target, "203.0.113.23", { sshHostKey: "test-key-a" });
    const project = await seedProject(source, { serverId: server.id });
    const path = `/api/projects/${project.id}/transfer/workspace`;
    const input = { targetOrganizationId: target };
    expect(await (await call(actor, source, path + "/preview", input)).json()).toMatchObject({ ok: true });
    await db.update(schema.servers).set({ sshHostKey: "test-key-b" }).where(eq(schema.servers.id, other.id));
    const response = await call(actor, source, path, input);
    expect(response.status).toBe(409);
    expect(JSON.stringify(await response.json())).toContain("SERVER_MISSING");
    expect(await repos.project.findById(project.id)).toMatchObject({ organizationId: source, serverId: server.id });
  });

  it("keeps archived environments with scoped clone credentials in their workspace", async () => {
    const { actor, source, target } = await twoWorkspaces();
    const project = await seedProject(source);
    const archived = await seedProject(source, {
      groupId: project.groupId, environmentSlug: "old", environmentName: "Old", environmentType: "preview",
    });
    await db.update(schema.project).set({ deletedAt: new Date(), cloneTokenEncrypted: "test-private-value" })
      .where(eq(schema.project.id, archived.id));
    const response = await call(actor, source, `/api/projects/${project.id}/transfer/workspace`, { targetOrganizationId: target });
    expect(response.status).toBe(409);
    const body = JSON.stringify(await response.json());
    expect(body).toContain("WORKSPACE_BINDING");
    expect(body).not.toContain("test-private-value");
    expect(await repos.project.findById(project.id)).toMatchObject({ organizationId: source });
  });

  it("keeps rollback history on the source when a previous server has no mapping", async () => {
    const { actor, source, target } = await twoWorkspaces();
    const project = await seedProject(source);
    await seedDeployment(project, { status: "ready", meta: { serverId: "old-server" } });
    const response = await call(actor, source, `/api/projects/${project.id}/transfer/workspace`, { targetOrganizationId: target });
    expect(response.status).toBe(409);
    expect(JSON.stringify(await response.json())).toContain("DEPLOYMENT_TARGET");
    expect(await repos.project.findById(project.id)).toMatchObject({ organizationId: source });
  });

  it("refuses a running deployment before changing the owner", async () => {
    const { actor, source, target } = await twoWorkspaces();
    const project = await seedProject(source);
    await seedDeployment(project, { status: "building" });
    const response = await call(actor, source, `/api/projects/${project.id}/transfer/workspace`, { targetOrganizationId: target });
    expect(response.status).toBe(409);
    expect(JSON.stringify(await response.json())).toContain("ACTIVE_WORK");
    expect(await repos.project.findById(project.id)).toMatchObject({ organizationId: source });
  });

  it("rejects a token bound to the source workspace even if its owner administers both", async () => {
    const actor = await seedOwner({ bound: true });
    const { orgId: target } = await seedOwner();
    await join(actor, target, "admin");
    const project = await seedProject(actor.orgId);
    const response = await call(actor, actor.orgId, `/api/projects/${project.id}/transfer/workspace`, { targetOrganizationId: target });
    expect(response.status).toBe(409);
    expect(JSON.stringify(await response.json())).toContain("CLOUD_SCOPE_UNAVAILABLE");
    expect(await repos.project.findById(project.id)).toMatchObject({ organizationId: actor.orgId });
  });

  it("reports links that would point back into the source workspace", async () => {
    const { actor, source, target } = await twoWorkspaces();
    const project = await seedProject(source, { slug: "shared-name" });
    await seedProject(target, { slug: "shared-name" });
    const database = await seedProject(source);
    await db.insert(schema.projectConnection).values({
      id: uid("conn"), organizationId: source, sourceProjectId: database.id, targetProjectId: project.id, outputId: "url", envKey: "DATABASE_URL",
    } as typeof schema.projectConnection.$inferInsert);

    const plan = await (await call(actor, source, `/api/projects/${project.id}/transfer/workspace/preview`, { targetOrganizationId: target })).json();
    expect(plan.ok).toBe(false);
    expect(plan.blockers.map((row: { code: string }) => row.code).sort()).toEqual(["PROJECT_CONNECTION", "SLUG_CONFLICT"]);
  });
});
