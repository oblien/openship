import { Hono } from "hono";
import { expect, it } from "vitest";
import { db, eq, repos, schema } from "@repo/db";
import { OpenshipClient } from "@repo/sdk/client";
import { buildSshConfig } from "@repo/platform/engine/lib/ssh-manager";
import { requireBuildServer } from "@repo/platform/engine/modules/system/build-server.operations";
import { handleApiError } from "../../../src/middleware/error-handler";
import { serverResourceRoutes } from "../../../src/modules/system/server-resource.routes";
import { serverManagementRoutes } from "../../../src/modules/system/server-management.routes";
import { healthRoutes } from "../../../src/modules/health/health.routes";
import { projectRoutes } from "../../../src/modules/projects/project.routes";
import { migrationRoutes } from "../../../src/modules/migration/migration.routes";
import { seedOwner, seedServer } from "../jobs/_harness";

const app = new Hono()
  .onError(handleApiError)
  .route("/api/health", healthRoutes)
  .route("/api/system", serverResourceRoutes)
  .route("/api/system", serverManagementRoutes)
  .route("/api/projects", projectRoutes)
  .route("/api/migration", migrationRoutes);

it("isolates build-only records across HTTP, SDK, host execution and organization grants", async () => {
  const owner = await seedOwner();
  const other = await seedOwner();
  const client = (actor: typeof owner) =>
    new OpenshipClient({
      baseUrl: "http://openship.test",
      token: actor.token,
      organizationId: actor.orgId,
      fetch: ((url, init) => app.request(String(url), init)) as typeof fetch,
    }).servers;
  const key = Buffer.from("fixture-host-key");
  const builder = await repos.server.create({
    organizationId: owner.orgId,
    purpose: "build_only",
    sshHost: "10.0.0.4",
    sshHostKey: key.toString("base64"),
    sshAuthMethod: "password",
    sshPassword: "fixture-password",
  });
  const id = builder.id;
  const api = client(owner);
  const inventory = await api.buildServers();
  expect(inventory.servers).toMatchObject([
    {
      server: {
        id,
        purpose: "build_only",
        capabilities: { terminal: false, exec: false, hostConfiguration: false },
      },
      canManage: true,
      canUse: true,
    },
  ]);
  expect(JSON.stringify(inventory)).not.toContain("fixture-password");
  expect((await api.destinations()).servers.map((row) => row.id)).not.toContain(id);
  expect((await client(other).buildServers()).servers).toEqual([]);
  await expect(client(other).buildServerStatus(id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  const config = await buildSshConfig(builder);
  expect(config?.hostVerifier?.(key)).toBe(true);
  expect(config?.hostVerifier?.(Buffer.from("changed"))).toBe(false);
  await expect(
    requireBuildServer({ organizationId: owner.orgId } as never, ""),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(api.exec(id, { command: "true" })).rejects.toThrow();
  await expect(api.update(id, { sshHost: "10.0.0.5" })).rejects.toThrow();
  await expect(api.remove(id, { destroyOnSource: true })).rejects.toThrow();
  await expect(api.update(id, { buildCacheBudgetBytes: 2 ** 30 })).resolves.toMatchObject({
    buildCacheBudgetBytes: 2 ** 30,
  });
  const source = await seedServer(owner.orgId);
  const post = (path: string, body: unknown) =>
    app.request("/api/" + path, {
      method: "POST",
      headers: { ...owner.auth, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const project = await post("projects", {
    name: "Blocked",
    slug: "blocked",
    framework: "static",
    hasBuild: false,
    hasServer: false,
    productionMode: "static",
    serverId: id,
  });
  expect(project.status).toBe(404);
  expect(
    (
      await post("migration/preview", {
        sourceServerId: source,
        targetServerId: id,
        serviceNames: ["web"],
      })
    ).status,
  ).toBe(404);
  const cluster = await post("system/clusters", {
    name: "Isolated",
    requestId: crypto.randomUUID(),
    network: { mode: "native", cidrs: ["10.0.0.0/24"], mtu: 1500, probePort: 5100 },
    members: [id, source].map((serverId, i) => ({
      serverId,
      providerId: "custom",
      privateIp: "10.0.0." + (i + 1),
    })),
  });
  expect(cluster.status).toBe(404);
  const edit = await app.request("/api/system/servers/" + source, {
    method: "PATCH",
    headers: { ...owner.auth, "content-type": "application/json" },
    body: JSON.stringify({ purpose: "build_only" }),
  });
  expect(edit.status).toBe(400);
  await db
    .update(schema.member)
    .set({ role: "member" })
    .where(eq(schema.member.userId, owner.userId));
  expect((await api.buildServers()).servers[0]).toMatchObject({ canManage: false });
  await expect(api.designateBuildServer(source)).rejects.toThrow();
  await expect(api.remove(id)).rejects.toThrow();
  expect((await repos.server.listBuildServers(owner.orgId)).map((row) => row.id)).toEqual([id]);
});
