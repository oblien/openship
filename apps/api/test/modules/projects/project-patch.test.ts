import "../jobs/_env";
import { Hono } from "hono";
import { expect, it } from "vitest";
import { handleApiError } from "../../../src/middleware/error-handler";
import { projectRoutes } from "../../../src/modules/projects/project.routes";
import { seedDeployment, seedProject, setActive } from "../../helpers/seed";
import { repos, seedOwner } from "../jobs/_harness";

const app = new Hono().onError(handleApiError).route("/api/projects", projectRoutes);

it("rejects identity changes before applying any part of a project PATCH", async () => {
  const owner = await seedOwner();
  const project = await seedProject(owner.orgId, { name: "Shop", slug: "shop", gitOwner: "acme" });
  const patch = (body: object) =>
    app.request(`/api/projects/${project.id}`, {
      method: "PATCH",
      headers: { ...owner.auth, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  for (const [key, value] of Object.entries({
    gitOwner: "other-org",
    gitRepo: "new-shop",
    gitProvider: "gitlab",
    installationId: 91,
    releaseSource: { mode: "github", repo: "acme/shop" },
    slug: "new-shop",
  })) {
    const response = await patch({ name: "Shop EU", [key]: value });
    expect(response.status, key).toBe(400);
    expect(await response.json()).toMatchObject({ errors: [{ path: `/${key}` }] });
  }
  expect(await repos.project.findById(project.id)).toMatchObject({
    name: "Shop",
    slug: "shop",
    gitOwner: "acme",
  });

  const editable = { name: "Shop EU", gitBranch: "develop", port: 3001 };
  expect((await patch(editable)).status).toBe(200);
  expect(await repos.project.findById(project.id)).toMatchObject({ ...editable, slug: "shop" });
});

function ensure(auth: Record<string, string>, body: object) {
  return app.request("/api/projects/ensure", {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

it("accepts a custom slug when ensure creates a project", async () => {
  const owner = await seedOwner();
  const response = await ensure(owner.auth, { name: "Shop", slug: "shop-eu" });
  expect(response.status).toBe(200);
  expect(await repos.project.findBySlugInOrg(owner.orgId, "shop-eu")).toMatchObject({ name: "Shop" });
});

it.each(["id", "name"])("keeps the deployment slug when ensure matches a project by %s", async (match) => {
  const owner = await seedOwner();
  const project = await seedProject(owner.orgId, {
    name: "Shop", slug: "shop", runtimeMode: "docker", volumes: ["uploads:/data"], port: 3000,
  });
  const deployment = await seedDeployment(project);
  await setActive(project.id, deployment.id);
  const input = { name: project.name, projectId: match === "id" ? project.id : undefined };

  const response = await ensure(owner.auth, { ...input, slug: "new-shop", port: 3001 });
  expect(response.status).toBe(409);
  expect(await repos.project.findById(project.id)).toMatchObject({
    slug: "shop", port: 3000, volumes: ["uploads:/data"],
  });
  expect(await repos.projectGroup.findById(project.groupId!)).toMatchObject({ slug: "shop" });

  expect((await ensure(owner.auth, { ...input, slug: "shop" })).status).toBe(200);
  expect((await ensure(owner.auth, { ...input, port: 3002 })).status).toBe(200);
  expect(await repos.project.findById(project.id)).toMatchObject({ slug: "shop", port: 3002 });
});
