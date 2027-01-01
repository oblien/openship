import { expect, it } from "vitest";
import {
  createProject,
  ensureProject,
  updateProject,
} from "@repo/platform/engine/modules/projects/project-crud.service";
import { seedOrg, seedProject } from "../../helpers/seed";

it("tells non-ASCII names apart without losing a project that has an old slug", async () => {
  const { organizationId } = await seedOrg();
  const cafe = await seedProject(organizationId, { name: "Café", slug: "caf" });
  const deploy = (name: string) => ensureProject({ name }, organizationId);

  // These used to become `caf` as well: deployed over "Café", and refused on create.
  expect(await deploy("Cafê")).toMatchObject({ created: true });
  const other = await createProject({ name: "Cafè" }, organizationId);

  expect(await deploy("Café")).toMatchObject({ project_id: cafe.id, created: false });
  await expect(createProject({ name: "CAFÉ" }, organizationId)).rejects.toThrow(
    'Project slug "caf" already exists',
  );
  await expect(updateProject(other.id, { name: "Café" }, organizationId)).rejects.toThrow(
    'Project slug "caf" already exists',
  );
  expect(await updateProject(cafe.id, { name: "CAFÉ 🚀" }, organizationId)).toMatchObject({
    name: "CAFÉ 🚀",
    slug: "caf",
  });
});
