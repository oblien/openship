import { afterAll, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as schema from "./schema";
import { createServerRepo } from "./repos/server.repo";
import { createDockerMigrationRunRepo } from "./repos/docker-migration.repo";

const client = new PGlite("memory://");
const db = drizzle(client, { schema });
const directory = fileURLToPath(new URL("../drizzle/", import.meta.url));
afterAll(() => client.close());

it("upgrades existing SSH/managed projects and migration history without changing their destinations", async () => {
  const journal = JSON.parse(readFileSync(`${directory}/meta/_journal.json`, "utf8")) as {
    entries: Array<{ idx: number; tag: string }>;
  };
  for (const entry of journal.entries.filter(entry => entry.idx < 161))
    await client.exec(readFileSync(`${directory}/${entry.tag}.sql`, "utf8"));

  // Seed the historical columns explicitly. Today's ORM also writes columns
  // from later migrations, which this pre-upgrade database must not have yet.
  await client.query("INSERT INTO organization (id, name) VALUES ($1, $2), ($3, $4)", ["org", "Owner", "other", "Other"]);
  await client.query("INSERT INTO project_app (id, organization_id, name, slug) VALUES ($1, $2, $3, $4)", ["group", "org", "Apps", "apps"]);
  await client.query("INSERT INTO cloud_workspace (id, organization_id, name) VALUES ($1, $2, $3)", ["workspace", "org", "Managed"]);
  await client.query("INSERT INTO servers (id, organization_id, ssh_host) VALUES ($1, $2, $3)", ["ssh", "org", "203.0.113.1"]);
  await client.query("INSERT INTO servers (id, organization_id, workspace_id) VALUES ($1, $2, $3)", ["managed", "org", "workspace"]);
  for (const serverId of ["ssh", "managed"])
    await client.query(
      "INSERT INTO project (id, organization_id, app_id, name, slug, environment_slug, server_id) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [`project-${serverId}`, "org", "group", serverId, serverId, serverId, serverId],
    );
  await client.query(
    "INSERT INTO docker_migration_run (id, organization_id, source_server_id, target_server_id, project_id, project_name, status, finished_at) VALUES ($1, $2, $3, $4, $5, $6, $7, now())",
    ["historic-run", "org", "ssh", "managed", "project-managed", "Existing import", "succeeded"],
  );

  for (const entry of journal.entries.filter(entry => entry.idx >= 161 && entry.idx < 276))
    await client.exec(readFileSync(`${directory}/${entry.tag}.sql`, "utf8"));
  await client.exec(`INSERT INTO servers (id, organization_id, purpose, ssh_host, ssh_host_key, ssh_auth_method, ssh_private_key)
    VALUES ('source', 'org', 'migration_source', '203.0.113.2', 'key', 'key', 'fixture')`);
  for (const entry of journal.entries.filter(entry => entry.idx >= 276))
    await client.exec(readFileSync(`${directory}/${entry.tag}.sql`, "utf8"));

  const inventory = createServerRepo(db);
  expect(await inventory.getInOrganization("ssh", "org")).toMatchObject({ purpose: "deployment", sshHost: "203.0.113.1", workspaceId: null });
  expect(await inventory.getInOrganization("managed", "org")).toMatchObject({ purpose: "deployment", workspaceId: "workspace" });
  expect(await client.query("SELECT id, server_id, workspace_id FROM project ORDER BY id")).toMatchObject({ rows: [
    { id: "project-managed", server_id: "managed", workspace_id: "workspace" },
    { id: "project-ssh", server_id: "ssh", workspace_id: null },
  ] });
  expect(await createDockerMigrationRunRepo(db).findById("historic-run")).toMatchObject({
    status: "succeeded", projectId: "project-managed", recovery: {},
  });
  expect((await inventory.listMigrationSources("org")).map(row => row.id)).toEqual(["source"]);

  const data = { purpose: "build_only" as const, organizationId: "org", sshHost: "192.168.1.2",
    sshHostKey: "key", sshAuthMethod: "password", sshPassword: "fixture" };
  for (const invalid of [{ organizationId: null }, { sshHost: "127.0.0.1" }, { isLocal: true },
    { sshHostKey: null }, { sshAuthMethod: null }, { sshJumpHost: "bastion" }, { mailInstallerBinding: "mail" }])
    await expect(inventory.create({ ...data, ...invalid })).rejects.toThrow();
  const builder = await inventory.create(data);
  expect((await inventory.listBuildServers("org")).map(row => row.id)).toEqual([builder.id]);
  expect(await inventory.listBuildServers("other")).toEqual([]);
  expect(await inventory.getInOrganization(builder.id, "other", true)).toBeUndefined();
  expect(await inventory.getInOrganization(builder.id, "org")).toBeUndefined();
  expect((await inventory.listByOrganization("org", true)).map(row => row.id).sort()).toEqual(["managed", "ssh"]);
  await expect(client.query("UPDATE project SET server_id = $1 WHERE id = 'project-ssh'", [builder.id])).rejects.toThrow("build-only");
  await expect(client.query("UPDATE servers SET purpose = 'build_only' WHERE id = 'source'")).rejects.toThrow("role transition");
  await expect(client.query("UPDATE servers SET purpose = 'deployment' WHERE id = $1", [builder.id])).rejects.toThrow("role transition");
  await client.exec(`INSERT INTO "user" (id,name,email) VALUES ('admin','Owner','test@example.org');
    INSERT INTO member (id,organization_id,user_id,role) VALUES ('m','org','admin','owner');`);
  const host = await inventory.create({ ...data, purpose: "deployment", sshPort: null, sshUser: null,
    sshHost: " 192.168.1.2 ", sshPrivateKey: "" });
  const verified = { sshHost: data.sshHost, sshPort: 22, sshUser: "root" };
  await client.query("UPDATE project SET server_id = $1 WHERE id = 'project-ssh'", [host.id]);
  await expect(inventory.designateBuildServer(host, "admin", "key", verified)).rejects.toMatchObject({ code: "BUILD_SERVER_BUSY" });
  await client.exec("UPDATE project SET server_id = 'ssh' WHERE id = 'project-ssh'");
  const converted = await inventory.designateBuildServer(host, "admin", "key", verified);
  expect(converted).toMatchObject({ ...verified, sshPrivateKey: null, sshPassword: data.sshPassword });
  await expect(inventory.update(host.id, { sshHost: "elsewhere" })).rejects.toMatchObject({ code: "SERVER_CHANGED" });
  await expect(inventory.delete(host.id)).rejects.toMatchObject({ code: "SERVER_CHANGED" });
  await inventory.updateBuildBudget(host.id, "org", "admin", 2 ** 30);
  await expect(inventory.removeBuildServer(converted, "admin")).rejects.toMatchObject({ code: "SERVER_CHANGED" });
  await inventory.removeBuildServer((await inventory.getInOrganization(host.id, "org", true))!, "admin");
  expect(await inventory.getInOrganization(host.id, "org", true)).toBeUndefined();

  // The upgraded database enforces the same source/tenant boundary as a fresh install.
  const source = await inventory.create({ organizationId: "org", purpose: "migration_source",
    sshHost: "203.0.113.2", sshHostKey: "fixture-host-key", sshAuthMethod: "key", sshPrivateKey: "fixture-encrypted-key" });
  expect((await inventory.listMigrationSources("org")).map(row => row.id)).toEqual(["source", source.id]);
  expect(await inventory.listMigrationSources("other")).toEqual([]);
  await expect(db.insert(schema.project).values({ id: "forbidden", organizationId: "org", groupId: "group",
    name: "Forbidden destination", slug: "forbidden", environmentSlug: "forbidden", serverId: source.id })).rejects.toThrow();
  await expect(client.query("UPDATE project SET server_id = $1, workspace_id = NULL WHERE id = $2", ["ssh", "project-managed"])).rejects.toThrow("explicit migration");
  await expect(client.query("UPDATE servers SET purpose = $1 WHERE id = $2", ["migration_source", "managed"])).rejects.toThrow();
  expect(await client.query("SELECT server_id, workspace_id FROM project WHERE id = $1", ["project-managed"]))
    .toMatchObject({ rows: [{ server_id: "managed", workspace_id: "workspace" }] });
}, 30_000);
