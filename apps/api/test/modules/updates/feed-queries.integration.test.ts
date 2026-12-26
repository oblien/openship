/** The Updates feed runs on every dashboard page, and again inside the issue counts. */
import { expect, it, vi } from "vitest";
import { db, repos, seedOwner } from "../jobs/_harness";
import type { RequestContext } from "../../../src/lib/request-context";
import { listOrganizationUpdates } from "@repo/platform/engine/modules/updates/updates.service";

const DIGEST = { old: `sha256:${"a".repeat(64)}`, new: `sha256:${"b".repeat(64)}` };

/** Deployed image apps whose registry digest was polled a moment ago. */
async function seedOrg(projects: number) {
  const owner = await seedOwner();
  for (let i = 0; i < projects; i++) {
    const name = `app-${i}`;
    const slug = `${owner.userId}-${i}`;
    const group = await repos.projectGroup.create({ organizationId: owner.orgId, name, slug });
    const project = await repos.project.create({
      organizationId: owner.orgId,
      groupId: group.id,
      name,
      slug,
      framework: "docker-compose",
      runtimeMode: "docker",
      gitProvider: "upload",
    });
    const service = await repos.service.create({
      projectId: project.id,
      name: "web",
      image: "nginx:1",
      enabled: true,
    });
    const deployed = await repos.deployment.create({
      organizationId: owner.orgId,
      projectId: project.id,
      status: "ready",
      branch: "main",
    });
    await repos.service.upsertServiceDeployment({
      serviceId: service.id,
      deploymentId: deployed!.id,
      status: "success",
      imageRef: service.image,
      // Only app-0 runs an older image than the registry has.
      imageDigest: i === 0 ? DIGEST.old : DIGEST.new,
    });
    await repos.project.update(project.id, { activeDeploymentId: deployed!.id });
    await repos.updateStatus.upsert({
      organizationId: owner.orgId,
      projectId: project.id,
      kind: "image",
      detail: { digestByRef: { "nginx:1": DIGEST.new } },
      checkedAt: new Date(),
    });
  }
  return { organizationId: owner.orgId, userId: owner.userId, role: "owner" } as RequestContext;
}

async function readFeed(ctx: RequestContext) {
  const query = vi.spyOn((db as unknown as { $client: { query: () => unknown } }).$client, "query");
  try {
    const feed = await listOrganizationUpdates(ctx);
    return {
      behind: feed.filter((item) => item.behind).map((item) => item.name),
      size: feed.length,
      queries: query.mock.calls.length,
    };
  } finally {
    query.mockRestore();
  }
}

it("reads the feed with the same number of queries for any number of projects", async () => {
  const [few, many] = [await readFeed(await seedOrg(2)), await readFeed(await seedOrg(12))];
  expect(few).toMatchObject({ behind: ["app-0"], size: 2 });
  expect(many).toMatchObject({ behind: ["app-0"], size: 12 });
  expect(few.queries).toBeGreaterThan(0);
  expect(many.queries).toBe(few.queries);
});
