import { eq } from "drizzle-orm";
import { db, schema, repos, seedOwner } from "../jobs/_harness";
import { mintPatToken } from "@repo/platform/engine/lib/pat";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import { writeCredentialSecrets } from "@repo/platform/engine/modules/credentials/credential.service";
import { migrationRoutes } from "../../../src/modules/migration/migration.routes";
import { projectRoutes } from "../../../src/modules/projects/project.routes";
import { handleApiError } from "../../../src/middleware/error-handler";

const app = new Hono()
  .onError(handleApiError)
  .route("/api/migration", migrationRoutes)
  .route("/api/projects", projectRoutes);
async function post(auth: Record<string, string>, path: string, body: unknown) {
  const response = await app.request("/api/migration/providers/" + path, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}
const accountId = "a".repeat(32);
async function connect(org: string, manageWorkers = "on") {
  return repos.credential.create({
    organizationId: org,
    name: "Account",
    provider: "cloudflare",
    publicFields: { accountId, manageWorkers },
    secretsEnc: writeCredentialSecrets({ apiToken: "fixture-token" }),
  });
}
afterEach(() => vi.restoreAllMocks());
it("reviews, links, syncs and unlinks a Worker via the authenticated API without mutating Cloudflare", async () => {
  const { orgId, auth } = await seedOwner();
  const other = await seedOwner();
  const credential = await connect(orgId);
  const source = { provider: "cloudflare", connectionId: credential.id, kind: "worker" };
  let revision = "v1";
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    expect(init?.method ?? "GET").toBe("GET");
    const path = new URL(String(url)).pathname.split("/workers/")[1];
    const result = {
      scripts: [{ id: "hello", tag: "stable", has_assets: true }],
      "scripts/hello/settings": {
        bindings: [
          { name: "KEY", type: "secret_text", text: "never-echo" },
          { name: "CACHE", type: "kv_namespace", namespace_id: "never-echo" },
        ],
      },
      "scripts/hello/deployments": { deployments: [{ id: revision }] },
      "scripts/hello/subdomain": { enabled: true },
      subdomain: { subdomain: "test" },
      domains: [
        { service: "hello", hostname: "app.example.com" },
        { service: "other", hostname: "private.example.com" },
      ],
    }[path!];
    if (!result) throw new Error("Unexpected provider request");
    return Response.json({ success: true, result });
  });
  expect((await post(other.auth, "inventory", source)).status).toBeGreaterThanOrEqual(400);
  expect((await post(auth, "inventory", { ...source, kind: "ecs" })).status).toBeGreaterThanOrEqual(
    400,
  );
  expect(fetcher).not.toHaveBeenCalled();
  const inventory = await post(auth, "inventory", source);
  expect(inventory).toMatchObject({ status: 200, data: [{ id: "stable", name: "hello" }] });
  const resource = { ...source, resourceId: "stable" };
  const reviewed = await post(auth, "review", resource);
  expect(reviewed).toMatchObject({
    status: 200,
    data: {
      deployment: {
        domains: ["app.example.com", "hello.test.workers.dev"],
        variables: ["KEY"],
        components: [{ name: "CACHE", detail: "kv_namespace" }],
      },
    },
  });
  expect(JSON.stringify(reviewed)).not.toMatch(/never-echo|fixture-token/);
  const input = { ...resource, name: "Hello", proof: reviewed.data.proof };
  revision = "v2";
  expect((await post(auth, "import", input)).status).toBe(409);
  revision = "v1";
  const linked = await post(auth, "import", input);
  expect(linked).toMatchObject({ status: 200, data: { projectId: expect.any(String) } });
  const { projectId } = linked.data;
  const saved = await repos.project.findById(projectId);
  expect(saved).toMatchObject({
    organizationId: orgId,
    autoDeploy: false,
    serverId: null,
    cloudflareRelease: null,
    providerImport: { revision: "v1", kind: "worker", credentialId: credential.id },
  });
  expect(JSON.stringify(saved)).not.toMatch(/never-echo|fixture-token/);
  expect((await post(auth, "inventory", source)).data[0].projectId).toBe(projectId);
  expect((await post(auth, "import", { ...input, name: "Duplicate" })).status).toBe(409);
  expect(await repos.credential.usedByManagedRelease(orgId, credential.id)).toBe(true);
  const link = { projectId, identity: saved!.providerImport!.identity };
  expect((await post(other.auth, "refresh", link)).status).toBe(404);
  expect((await post(other.auth, "unlink", link)).status).toBe(404);
  const target = "/api/projects/" + projectId;
  const detail = await app.request(target, { headers: auth });
  expect(await detail.json()).toMatchObject({
    data: expect.objectContaining({ providerImport: expect.objectContaining({ name: "hello" }) }),
  });
  const info = await app.request(target + "/info", { headers: auth });
  const result = await info.json();
  expect(result.data?.project).toMatchObject({
    canManageProviderImport: true,
    projectType: "app",
    serviceCount: 1,
    deployTarget: "cloudflare",
    options: {
      hasBuild: false,
      hasServer: true,
      workloadType: "web",
      productionPort: "",
      resolvedVolumes: [],
    },
  });
  const topology = await (
    await app.request(target + "/topology/delivery", { headers: auth })
  ).json();
  expect(topology.nodes).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: "hello", service: "worker" })]),
  );
  expect(topology.routes).toEqual([
    { source: "deployment", target: "component/0", label: "kv_namespace", kind: "binding" },
  ]);
  expect(JSON.stringify(topology)).not.toMatch(/never-echo|fixture-token/);
  expect(result.data?.project.providerImport).toMatchObject({ name: "hello" });
  const removed = await app.request(target, { headers: auth, method: "DELETE" });
  expect(removed.ok).toBe(false);
  revision = "v2";
  expect((await post(auth, "refresh", link)).data.revision).toBe("v2");
  expect((await repos.project.findById(projectId))?.providerImport?.revision).toBe("v2");
  expect(await post(auth, "unlink", link)).toEqual({ status: 200, data: { success: true } });
  expect(await repos.project.findById(projectId)).toBeUndefined();
  expect(await repos.credential.usedByManagedRelease(orgId, credential.id)).toBe(false);
  expect(fetcher.mock.calls.every(([, init]) => !init?.method || init.method === "GET")).toBe(true);
});
it("does not expose account inventories to scoped or read-only tokens, even from the owner", async () => {
  const { orgId, userId } = await seedOwner();
  const { id } = await connect(orgId);
  const fetcher = vi.spyOn(globalThis, "fetch");
  for (const scoped of [true, false]) {
    const pat = mintPatToken();
    await repos.personalAccessToken.create({
      userId,
      organizationId: orgId,
      name: "restricted",
      tokenPrefix: pat.tokenPrefix,
      tokenHash: pat.tokenHash,
      scoped,
      readOnly: !scoped,
      expiresAt: null,
    });
    const result = await post({ Authorization: "Bearer " + pat.token }, "inventory", {
      provider: "cloudflare",
      kind: "worker",
      connectionId: id,
    });
    expect([401, 403, 404]).toContain(result.status);
  }
  expect(fetcher).not.toHaveBeenCalled();
});

it("rejects DNS-only credentials, mismatched providers and untrusted selectors before any provider call", async () => {
  const { orgId, auth } = await seedOwner();
  const { id } = await connect(orgId, "off");
  const fetcher = vi.spyOn(globalThis, "fetch");
  for (const input of [
    { provider: "cloudflare", kind: "worker" },
    { provider: "aws", kind: "lambda", region: "us-east-1" },
    { provider: "aws", kind: "ecs", region: "../invalid" },
    { provider: "cloudflare", kind: "constructor" },
  ])
    expect(
      (await post(auth, "inventory", { connectionId: id, ...input })).status,
    ).toBeGreaterThanOrEqual(400);
  expect(fetcher).not.toHaveBeenCalled();
});
it("reserves each Worker update once, rejects changed targets and reconciles a lost provider response", async () => {
  const { auth, orgId } = await seedOwner();
  const credential = await connect(orgId);
  const source = {
    provider: "cloudflare",
    connectionId: credential.id,
    kind: "worker",
    resourceId: "worker-id",
  };
  let active = "current";
  let split = false;
  let fail = false;
  const writes: unknown[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const prefix = "/accounts/" + accountId + "/workers/";
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname.slice(("/client/v4" + prefix).length);
    const ok = (result: unknown) => Response.json({ success: true, result });
    if (init?.method === "POST") {
      writes.push({ path, body: JSON.parse(String(init.body)) });
      await gate;
      if (fail) throw Error("unsafe-fixture");
      return ok({});
    }
    switch (path) {
      case "scripts":
        return ok([{ id: "shop", tag: "worker-id" }]);
      case "scripts/shop/settings":
        return ok({ bindings: [] });
      case "scripts/shop/subdomain":
        return ok({ enabled: false });
      case "domains":
        return ok([]);
      case "scripts/shop/versions":
        return ok({ items: [{ id: "other" }, { id: active }] });
      case "scripts/shop/deployments":
        return ok({
          deployments: [
            {
              id: "deploy-" + active,
              versions: [{ version_id: active, percentage: split ? 50 : 100 }],
            },
          ],
        });
      default:
        throw Error(path);
    }
  });
  const review = await post(auth, "review", source);
  const results = await Promise.all(
    ["Worker 1", "Worker 2"].map((name) =>
      post(auth, "import", { ...source, name, proof: review.data.proof }),
    ),
  );
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  // The unique index rejected the second project insert after the group
  // insert. Its group must roll back with it.
  expect(
    await db
      .select({ id: schema.projectGroup.id })
      .from(schema.projectGroup)
      .where(eq(schema.projectGroup.organizationId, orgId)),
  ).toHaveLength(1);
  const { projectId } = results.find((r) => r.status === 200)!.data;
  const link = {
    projectId,
    identity: (await repos.project.findById(projectId))!.providerImport!.identity,
  };
  const controls = await post(auth, "controls", link);
  const change = {
    ...link,
    kind: "release",
    target: "shop",
    value: "other",
    proof: controls.data.proof,
    confirmed: true,
  };
  expect((await post(auth, "change", { ...change, confirmed: false })).status).toBe(400);
  expect((await post(auth, "change", { ...change, value: "unlisted" })).status).toBe(400);
  active = "replaced";
  expect((await post(auth, "change", change)).status).toBe(409);
  active = "current";
  split = true;
  expect((await post(auth, "controls", link)).data.controls).toEqual([]);
  split = false;
  expect(writes).toHaveLength(0);
  const operation = post(auth, "change", change);
  try {
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    expect((await post(auth, "unlink", link)).status).toBe(409);
    expect((await post(auth, "refresh", link)).status).toBe(409);
    expect((await post(auth, "change", change)).status).toBe(409);
  } finally {
    release();
  }
  expect((await operation).data.change.status).toBe("accepted");
  expect(writes).toEqual([
    {
      path: "scripts/shop/deployments",
      body: { strategy: "percentage", versions: [{ version_id: "other", percentage: 100 }] },
    },
  ]);
  expect((await post(auth, "change", change)).status).toBe(409);
  fail = true;
  const retry = { ...change, proof: (await post(auth, "controls", link)).data.proof };
  const lost = await post(auth, "change", retry);
  expect(lost.status).toBe(502);
  expect(JSON.stringify(lost)).not.toContain("unsafe-fixture");
  expect((await post(auth, "change", retry)).status).toBe(409);
  expect((await post(auth, "refresh", link)).status).toBe(200);
  expect((await post(auth, "change", retry)).status).toBe(409);
  expect(writes).toHaveLength(2);
  expect((await post(auth, "unlink", link)).status).toBe(200);
});
