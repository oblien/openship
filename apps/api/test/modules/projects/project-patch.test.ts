import "../jobs/_env";
import { Hono } from "hono";
import { expect, it } from "vitest";
import { handleApiError } from "../../../src/middleware/error-handler";
import { projectRoutes } from "../../../src/modules/projects/project.routes";
import { seedProject } from "../../helpers/seed";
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
