import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { db, repos, schema, seedOwner, type SeededOwner } from "../jobs/_harness";
import { seedProject } from "../../helpers/seed";
import { handleApiError } from "../../../src/middleware/error-handler";
import { projectRoutes } from "../../../src/modules/projects/project.routes";

const app = new Hono().onError(handleApiError).route("/api/projects", projectRoutes);

async function addMembership(actor: SeededOwner, orgId: string, role: "member" | "restricted") {
  await db.insert(schema.member).values({
    id: `member_${actor.userId}_${orgId}`, userId: actor.userId, organizationId: orgId, role,
  });
}

describe("project home through the authenticated project routes", () => {
  it("shows only individually granted projects and counts in the selected organization", async () => {
    const actor = await seedOwner({ bound: false });
    const team = await seedOwner();
    await addMembership(actor, team.orgId, "restricted");
    const visible = await seedProject(team.orgId);
    const hidden = await seedProject(team.orgId);
    const headers = { ...actor.auth, "X-Organization-Id": team.orgId };
    const home = () => app.request("/api/projects/home", { headers });

    expect((await home()).status).toBe(404);
    await repos.resourceGrant.upsert({
      organizationId: team.orgId, userId: actor.userId, resourceType: "project",
      resourceId: visible.id, permissions: ["write"], grantedByUserId: team.userId,
    });

    const response = await home();
    expect(response.status).toBe(200);
    const overview = await response.json();
    expect(overview.projects.map((project: { id: string }) => project.id)).toEqual([visible.id]);
    expect(overview.numbers.total_projects).toBe(1);
    expect(overview.otherOrgs).toEqual([]);

    const list = await app.request("/api/projects", { headers });
    expect(list.status).toBe(200);
    const page = await list.json();
    expect(page.data.map((project: { id: string }) => project.id)).toEqual([visible.id]);
    expect(page.total).toBe(1);
    expect((await app.request(`/api/projects/${hidden.id}`, { headers })).status).toBe(404);
  });

  it("keeps accessible workspace hints when another membership cannot list projects", async () => {
    const actor = await seedOwner({ bound: false });
    const allowed = await seedOwner();
    const denied = await seedOwner();
    await addMembership(actor, denied.orgId, "restricted");
    await addMembership(actor, allowed.orgId, "member");
    await seedProject(allowed.orgId);
    await seedProject(denied.orgId);
    const response = await app.request("/api/projects/home", {
      headers: { ...actor.auth, "X-Organization-Id": actor.orgId },
    });
    expect(response.status).toBe(200);
    expect((await response.json()).otherOrgs).toEqual([
      { organizationId: allowed.orgId, name: "Test Org", projectCount: 1 },
    ]);
  });
});
