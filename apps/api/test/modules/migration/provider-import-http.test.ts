import type { WorkerPublicationProgress } from "@repo/core";
import { buildBackgroundContext } from "@repo/platform/engine/lib/background-context";
import { ensureProject } from "@repo/platform/engine/modules/projects/project-crud.service";
import { resolveCloudAccount } from "@repo/platform/engine/modules/credentials/cloud-account";
import { eq } from "drizzle-orm";
import { db, schema, repos, seedOwner } from "../jobs/_harness";
import { mintPatToken } from "@repo/platform/engine/lib/pat";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import {
  updateCredential,
  writeCredentialSecrets,
} from "@repo/platform/engine/modules/credentials/credential.service";
import { credentialRoutes } from "../../../src/modules/credentials/credential.routes";
import { migrationRoutes } from "../../../src/modules/migration/migration.routes";
import { projectRoutes } from "../../../src/modules/projects/project.routes";
import { handleApiError } from "../../../src/middleware/error-handler";

const app = new Hono()
  .onError(handleApiError)
  .route("/api/credentials", credentialRoutes)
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
async function connect(org: string, manageWorkers = "on", name = "Account", account = accountId) {
  return repos.credential.create({
    organizationId: org,
    name,
    provider: "cloudflare",
    publicFields: { accountId: account, manageWorkers },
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
  let history: "available" | "offline" | "empty" = "available";
  let domainsOffline = false;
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
        return ok([{ id: "shop", tag: "worker-id", etag: "script-etag" }]);
      case "scripts/shop/settings":
        return ok({ bindings: [] });
      case "scripts/shop/subdomain":
        return ok({ enabled: false });
      case "domains":
        if (domainsOffline) throw Error("Domains unavailable");
        return ok([]);
      case "scripts/shop/versions":
        return ok({ items: [{ id: "other" }, { id: active }] });
      case "scripts/shop/deployments":
        if (history === "offline") throw Error("History unavailable");
        if (history === "empty") return ok({ deployments: [] });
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
  // A rejected claim must leave no second group behind.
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

  const pending = (await repos.project.findById(projectId))!.providerImport!.change;
  expect(pending).toMatchObject({ status: "unknown", target: "shop", value: "other" });
  for (history of ["offline", "empty"] as const) {
    const partial = await post(auth, "refresh", link);
    expect(partial.status).toBe(200);
    expect(partial.data).toMatchObject({ revision: "script-etag", releases: [], change: pending });
    expect((await repos.project.findById(projectId))!.providerImport!.change).toEqual(pending);
    expect((await post(auth, "controls", link)).status).toBe(409);
  }

  // A domain lookup failure does not prevent verifying the live deployment.
  history = "available";
  domainsOffline = true;
  const refreshed = await post(auth, "refresh", link);
  expect(refreshed.status).toBe(200);
  expect(refreshed.data.warnings).toContain("Custom domains could not be read.");
  expect(refreshed.data.change).toBeUndefined();
  expect((await post(auth, "controls", link)).status).toBe(200);
  expect((await post(auth, "change", retry)).status).toBe(409);
  expect(writes).toHaveLength(2);
  expect((await post(auth, "unlink", link)).status).toBe(200);
});

async function workerFixture() {
  const { auth, orgId, userId } = await seedOwner();
  const connection = await connect(orgId);
  const second = await connect(orgId, "on", "Second token");
  const ctx = buildBackgroundContext({ userId, organizationId: orgId, role: "owner" });
  const { capabilities } = await resolveCloudAccount(orgId, second.id);
  if (capabilities.provider !== "cloudflare") throw Error("Expected Cloudflare");
  const source = { provider: "cloudflare", connectionId: connection.id, kind: "worker" };
  const resource = { ...source, resourceId: "stable" };
  const tags: string[] = [];
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const { pathname } = new URL(String(url));
    const path = pathname.split("/workers/")[1] ?? pathname.split("/").pop();
    const result = {
      scripts: [{ id: "shop", tag: "stable", tags }],
      "scripts/shop/settings": { tags, bindings: [] },
      "scripts/shop/deployments": {
        deployments: [{ id: "current", versions: [{ version_id: "live", percentage: 100 }] }],
      },
      "scripts/shop/subdomain": { enabled: false, previews_enabled: false },
      "scripts/shop/schedules": { schedules: [] },
      queues: [],
      workflows: [],
      zones: [],
      "durable_objects/namespaces": [],
      "scripts/shop/versions": { items: [{ id: "old" }] },
      domains: [],
    }[path!];
    if (!result || init?.method === "POST") throw new Error("Unexpected Worker request");
    return Response.json({ success: true, result });
  });
  // Capture the approval before either writer claims the script. The
  // fingerprint includes the account, even for identically named Workers.
  const initial = await capabilities.workerReview("shop");
  const git = async (name = "git-shop", credentialId = second.id) => {
    let approval = initial;
    if (credentialId !== second.id) {
      const { capabilities: account } = await resolveCloudAccount(orgId, credentialId);
      if (account.provider !== "cloudflare") throw Error("Expected Cloudflare");
      approval = await account.workerReview("shop");
    }
    const { version, fingerprint } = approval;
    return ensureProject(
      {
        name,
        framework: "cloudflare-worker",
        gitOwner: "acme",
        gitRepo: "shop",
        gitBranch: "main",
        gitProvider: "github",
        projectType: "app",
        hasServer: true,
        hasBuild: true,
        publicEndpoints: [],
        cloudflareRelease: {
          credentialId,
          kind: "node",
          linkedWorker: { name: "shop", version, fingerprint },
        },
      },
      orgId,
      ctx,
    );
  };
  const review = await post(auth, "review", resource);
  expect(review.status).toBe(200);
  const importWorker = () =>
    post(auth, "import", { ...resource, name: "import-shop", proof: review.data.proof });
  async function workerInventory() {
    const response = await app.request(`/api/credentials/${second.id}/cloudflare-inventory`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "Worker" }),
    });
    expect(response.status).toBe(200);
    return (await response.json()).data.items[0];
  }
  return { git, auth, orgId, source, resource, importWorker, capabilities, fetcher, tags, workerInventory };
}

it("routes an import to the Git owner and rejects a previously reviewed import across credentials", async () => {
  const { git, auth, orgId, source, resource, importWorker, workerInventory } = await workerFixture();
  const { project_id } = await git();
  expect((await post(auth, "inventory", source)).data[0].projectId).toBe(project_id);
  expect((await post(auth, "review", resource)).status).toBe(409);
  expect((await importWorker()).status).toBe(409);
  expect(await workerInventory()).toMatchObject({
    managed: true,
    ownership: "git",
  });
  await expect(git("duplicate")).rejects.toMatchObject({ statusCode: 409 });
  const other = await connect(orgId, "on", "Other account", "b".repeat(32));
  expect((await git("other-shop", other.id)).created).toBe(true);
});

it("prevents direct Git adoption until the imported Worker is unlinked", async () => {
  const { git, auth, importWorker, capabilities, workerInventory } = await workerFixture();
  const linked = await importWorker();
  expect(linked.status).toBe(200);
  const projectId = linked.data.projectId;
  const identity = (await repos.project.findById(projectId))!.providerImport!.identity;
  expect(await workerInventory()).toMatchObject({
    managed: true,
    ownership: "import",
  });
  await expect(capabilities.workerReview("shop")).rejects.toMatchObject({ statusCode: 409 });
  await expect(git()).rejects.toMatchObject({ statusCode: 409 });
  expect((await post(auth, "unlink", { projectId, identity })).status).toBe(200);
  expect((await git("released-shop")).created).toBe(true);
});

it("refuses an external ownership tag on review and when applying a signed version switch", async () => {
  const { auth, resource, importWorker, tags, fetcher } = await workerFixture();
  const { projectId } = (await importWorker()).data;
  const identity = (await repos.project.findById(projectId))!.providerImport!.identity;
  const link = { projectId, identity };
  const controls = await post(auth, "controls", link);
  expect(controls.data.controls).toHaveLength(1);
  tags.push("openship-site-" + "a".repeat(32));
  expect(
    (
      await post(auth, "change", {
        ...link,
        kind: "release",
        target: "shop",
        value: "old",
        confirmed: true,
        proof: controls.data.proof,
      })
    ).status,
  ).toBe(409);
  expect((await post(auth, "unlink", link)).status).toBe(200);
  expect((await post(auth, "review", resource)).status).toBe(409);
  expect(fetcher.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
});

it("blocks both writers on a legacy duplicate and leaves unlink available", async () => {
  const { auth, orgId, git, importWorker, workerInventory, source, fetcher } = await workerFixture();
  const { project_id: gitId } = await git();
  const original = (await repos.project.findById(gitId))!.cloudflareRelease!;
  // Simulate two projects saved before cross-flow ownership was enforced.
  await db
    .update(schema.project)
    .set({ cloudflareRelease: { ...original, linkedWorker: undefined } })
    .where(eq(schema.project.id, gitId));
  const { projectId } = (await importWorker()).data;
  const identity = (await repos.project.findById(projectId))!.providerImport!.identity;
  const link = { projectId, identity };
  const controls = await post(auth, "controls", link);
  expect(controls.status).toBe(200);
  await db
    .update(schema.project)
    .set({ cloudflareRelease: original })
    .where(eq(schema.project.id, gitId));
  expect((await post(auth, "inventory", source)).data[0]).toMatchObject({
    projectId,
    ownership: "conflict",
  });
  expect(
    (
      await post(auth, "change", {
        ...link,
        kind: "release",
        target: "shop",
        value: "old",
        confirmed: true,
        proof: controls.data.proof,
      })
    ).status,
  ).toBe(409);
  const { capabilities: account } = await resolveCloudAccount(
    orgId,
    original.credentialId,
    undefined,
    "compute",
    original.linkedWorker,
  );
  if (account.provider !== "cloudflare") throw Error("Expected Cloudflare");
  fetcher.mockClear();
  await expect(
    account.compute.managed.delivery.setEnabled(
      {
        project: gitId,
        kind: "node",
        url: "https://shop.test.workers.dev",
      },
      false,
    ),
  ).rejects.toMatchObject({ statusCode: 409 });
  await expect(account.compute.managed.recover(gitId, "attempt")).rejects.toMatchObject({
    statusCode: 409,
  });
  expect(fetcher).not.toHaveBeenCalled();
  expect((await post(auth, "unlink", link)).status).toBe(200);
  expect((await workerInventory()).ownership).toBe("git");
  // A delayed request for a project that no longer owns this name cannot mutate an unclaimed script.
  await db
    .update(schema.project)
    .set({ cloudflareRelease: { ...original, linkedWorker: undefined } })
    .where(eq(schema.project.id, gitId));
  await expect(
    repos.project.assertWorkerAvailable(orgId, accountId, "shop", { id: gitId, kind: "git" }),
  ).rejects.toMatchObject({ statusCode: 409 });
});

it("does not let a provider refresh move a stable script ID onto a claimed name", async () => {
  const { git, orgId, auth, source, capabilities, importWorker, workerInventory } = await workerFixture();
  const { projectId } = (await importWorker()).data;
  const previous = (await repos.project.findById(projectId))!.providerImport!;
  await db
    .update(schema.project)
    .set({ providerImport: { ...previous, name: "before-rename" } })
    .where(eq(schema.project.id, projectId));
  expect((await post(auth, "inventory", source)).data[0]).toMatchObject({
    projectId,
    ownership: "import",
  });
  expect(await workerInventory()).toMatchObject({
    managed: true,
    ownership: "import",
  });
  await expect(capabilities.workerReview("shop")).rejects.toMatchObject({ statusCode: 409 });
  await expect(git()).rejects.toMatchObject({ statusCode: 409 });
  // Simulate a legacy Git target that already held the new name.
  await db
    .update(schema.project)
    .set({ providerImport: { ...previous, id: "other", name: "before-rename" } })
    .where(eq(schema.project.id, projectId));
  const { project_id: gitId } = await git();
  await db
    .update(schema.project)
    .set({ providerImport: { ...previous, name: "before-rename" } })
    .where(eq(schema.project.id, projectId));
  const target = (await repos.project.findById(gitId))!.cloudflareRelease!;
  const { capabilities: account } = await resolveCloudAccount(
    orgId,
    target.credentialId,
    undefined,
    "compute",
    target.linkedWorker,
  );
  if (account.provider !== "cloudflare") throw Error("Expected Cloudflare");
  await expect(account.compute.managed.recover(gitId, "attempt")).rejects.toMatchObject({
    statusCode: 409,
  });
  expect((await post(auth, "inventory", source)).data[0]).toMatchObject({
    projectId,
    ownership: "conflict",
  });
  expect((await workerInventory()).ownership).toBe("conflict");
  const refresh = await post(auth, "refresh", { projectId, identity: previous.identity });
  expect(refresh.status).toBe(409);
  expect((await repos.project.findById(projectId))!.providerImport!.name).toBe("before-rename");
});

it("allows a single winner when Git and provider import claim the same Worker together", async () => {
  const { git, importWorker, orgId } = await workerFixture();
  const results = await Promise.all([
    git().then(
      () => 200,
      (error) => error.statusCode,
    ),
    importWorker().then((result) => result.status),
  ]);
  expect(results.sort()).toEqual([200, 409]);
  expect((await repos.project.workerOwners(orgId, accountId)).get("shop")).toHaveLength(1);
});

it("cancels a reserved version switch if Git ownership appears before send", async () => {
  const { auth, importWorker, tags, fetcher } = await workerFixture();
  const { projectId } = (await importWorker()).data;
  const before = (await repos.project.findById(projectId))!.providerImport!;
  const link = { projectId, identity: before.identity };
  const controls = await post(auth, "controls", link);
  const save = repos.project.refreshProviderImport;
  vi.spyOn(repos.project, "refreshProviderImport").mockImplementationOnce(async (...args) => {
    await save(...args);
    tags.push("openship-site-" + "a".repeat(32));
  });
  const result = await post(auth, "change", {
    ...link,
    kind: "release",
    target: "shop",
    value: "old",
    confirmed: true,
    proof: controls.data.proof,
  });
  expect(result.status).toBe(409);
  expect(fetcher.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
  expect((await repos.project.findById(projectId))!.providerImport).toEqual(before);
});

it("rejects a new Git Worker if the credential moved after placement authorization", async () => {
  const { orgId, userId } = await seedOwner();
  const ctx = buildBackgroundContext({ userId, organizationId: orgId, role: "owner" });
  const connection = await connect(orgId);
  const otherAccount = "b".repeat(32);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
    Response.json({
      success: true,
      result: new URL(String(url)).pathname.endsWith("/workers/subdomain")
        ? { subdomain: "tester" }
        : [],
    }),
  );
  const create = repos.project.create;
  vi.spyOn(repos.project, "create").mockImplementationOnce(async (...args) => {
    await updateCredential(orgId, connection.id, { values: { accountId: otherAccount } });
    return create(...args);
  });
  await expect(
    ensureProject(
      {
        name: "git-new",
        framework: "cloudflare-worker",
        gitOwner: "acme",
        gitRepo: "shop",
        gitBranch: "main",
        gitProvider: "github",
        projectType: "app",
        hasServer: true,
        hasBuild: true,
        publicEndpoints: [],
        cloudflareRelease: { credentialId: connection.id, kind: "node" },
      },
      orgId,
      ctx,
    ),
  ).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining("account changed") });
  expect((await repos.project.workerOwners(orgId, accountId)).size).toBe(0);
  expect((await repos.project.workerOwners(orgId, otherAccount)).size).toBe(0);
});

it("refuses an account move when a Worker is claimed during credential verification", async () => {
  const { git, orgId, fetcher } = await workerFixture();
  const moving = await connect(orgId, "on", "Moving connection");
  const otherAccount = "b".repeat(32);
  const other = await connect(orgId, "on", "Other account", otherAccount);
  await git("already-owned", other.id);
  let claimed: string | undefined;
  fetcher.mockImplementationOnce(async (url) => {
    expect(new URL(String(url)).pathname).toMatch(/\/workers\/subdomain$/);
    claimed = (await git("claimed-during-verification", moving.id)).project_id;
    return Response.json({ success: true, result: { subdomain: "tester" } });
  });
  await expect(
    updateCredential(orgId, moving.id, { values: { accountId: otherAccount } }),
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(claimed).toBeTruthy();
  expect((await repos.credential.findById(orgId, moving.id))?.publicFields.accountId).toBe(
    accountId,
  );
  expect((await repos.project.workerOwners(orgId, accountId)).get("shop")).toEqual([
    { id: claimed, kind: "git" },
  ]);
  expect((await repos.project.workerOwners(orgId, otherAccount)).get("shop")).toHaveLength(1);
  await expect(updateCredential(orgId, moving.id, { name: "Renamed" })).resolves.toMatchObject({
    name: "Renamed",
  });
});

async function linkedDraftFixture() {
  const { auth, orgId, userId } = await seedOwner();
  const connection = await connect(orgId);
  const ctx = buildBackgroundContext({ userId, organizationId: orgId, role: "owner" });
  const { capabilities } = await resolveCloudAccount(orgId, connection.id);
  if (capabilities.provider !== "cloudflare") throw Error("Expected Cloudflare");
  let version = "first";
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname.split("/workers/")[1];
    if (path === "scripts/shop" && init?.method === "PUT")
      return Response.json(
        { success: false, errors: [{ message: "Upload denied" }] },
        { status: 403 },
      );
    const result =
      {
        subdomain: { subdomain: "tester" },
        "scripts/shop/settings": { tags: [], bindings: [{ type: "secret_text", name: "TOKEN" }] },
        "scripts/shop/deployments": {
          deployments: [{ id: version, versions: [{ version_id: version, percentage: 100 }] }],
        },
        "scripts/shop/subdomain": { enabled: true, previews_enabled: false },
        "scripts/shop/schedules": { schedules: [] },
      }[path!] ?? [];
    return Response.json({ success: true, result });
  });
  async function review(projectId?: string) {
    const { version, fingerprint } = await capabilities.workerReview(
      "shop",
      projectId ? { projectId, credentialId: connection.id } : undefined,
    );
    return {
      credentialId: connection.id,
      kind: "node" as const,
      linkedWorker: { name: "shop", version, fingerprint, secrets: ["TOKEN"] },
    };
  }
  const original = await review();
  const source = {
    name: "git-shop",
    framework: "cloudflare-worker",
    gitOwner: "acme",
    gitRepo: "shop",
    gitBranch: "main",
    gitProvider: "github",
    projectType: "app" as const,
    hasServer: true,
    hasBuild: true,
    publicEndpoints: [],
  };
  const ensure = (data: Partial<Parameters<typeof ensureProject>[0]>) =>
    ensureProject({ ...source, ...data }, orgId, ctx);
  const { project_id: projectId } = await ensure({ cloudflareRelease: original });
  return {
    auth,
    orgId,
    connection,
    projectId,
    original,
    ensure,
    review,
    fetcher,
    setVersion: (next: string) => {
      version = next;
    },
  };
}

it("allows a fresh review after a denied PUT without recording an upload", async () => {
  const { orgId, connection, projectId, original, ensure, review, setVersion } =
    await linkedDraftFixture();
  const { capabilities } = await resolveCloudAccount(
    orgId,
    connection.id,
    undefined,
    "compute",
    original.linkedWorker,
  );
  if (capabilities.provider !== "cloudflare") throw Error("Expected Cloudflare");
  const id = "attempt-" + projectId;
  await db
    .insert(schema.deployment)
    .values({
      id,
      organizationId: orgId,
      projectId,
      status: "deploying",
      branch: "main",
      meta: { deployTarget: "cloudflare" },
    });
  let progress: WorkerPublicationProgress | undefined;
  const compatibility = { compatibilityDate: "2026-07-01", compatibilityFlags: [] };
  await expect(
    capabilities.compute.managed.publish(
      projectId,
      id,
      {
        ...compatibility,
        next: false,
        mainModule: "app.js",
        assets: [],
        native: { ...compatibility, vars: {} },
        modules: [
          {
            name: "app.js",
            contentType: "application/javascript+module",
            bytes: new TextEncoder().encode("export default {}"),
          },
        ],
      },
      {},
      undefined,
      undefined,
      {
        checkpoint: {
          async save(next) {
            expect(await repos.deployment.recordWorkerProgress(id, orgId, progress, next)).toBe(
              true,
            );
            progress = next;
          },
        },
      },
    ),
  ).rejects.toMatchObject({ providerStatus: 403 });
  await db.update(schema.deployment).set({ status: "failed" }).where(eq(schema.deployment.id, id));
  const meta = (await repos.deployment.findById(id))?.meta;
  expect(meta).toMatchObject({ cloudflareProgress: { stage: "rejected" } });
  expect(meta).not.toHaveProperty("cloudflareUpload");
  setVersion("new");
  const renewed = await review(projectId);
  await ensure({ projectId, expectedWorkerDraft: original, cloudflareRelease: renewed });
  expect((await repos.project.findById(projectId))?.cloudflareRelease).toEqual(renewed);
});

it("renews only the owning project's pre-upload Worker approval and checks it again at save", async () => {
  const { auth, orgId, connection, projectId, original, ensure, review, fetcher, setVersion } =
    await linkedDraftFixture();
  setVersion("second");
  await expect(review()).rejects.toMatchObject({ statusCode: 409 });
  await expect(review("wrong-project")).rejects.toMatchObject({ statusCode: 409 });
  const requestReview = (credentialId: string) =>
    app.request("/api/credentials/" + credentialId + "/worker-review", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ projectId, name: "shop" }),
    });
  const other = await connect(orgId, "on", "Same account, different credential");
  expect((await requestReview(other.id)).status).toBe(409);
  const result = await requestReview(connection.id);
  expect(result.status).toBe(200);
  const second = await review(projectId);
  expect(await result.json()).toMatchObject({
    data: { version: "second", fingerprint: second.linkedWorker.fingerprint },
  });
  const correction = { projectId, expectedWorkerDraft: original, cloudflareRelease: second };
  await expect(
    ensure({ ...correction, cloudflareRelease: { ...second, wranglerEnv: "other" } }),
  ).rejects.toMatchObject({ statusCode: 409 });
  await expect(
    ensure({
      ...correction,
      cloudflareRelease: { ...second, linkedWorker: { ...second.linkedWorker, name: "other" } },
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
  await expect(
    ensure({
      ...correction,
      cloudflareRelease: { ...second, linkedWorker: { ...second.linkedWorker, secrets: [] } },
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
  setVersion("third");
  await expect(ensure(correction)).rejects.toMatchObject({ statusCode: 409 });
  const third = await review(projectId);
  await ensure({ ...correction, cloudflareRelease: third });
  await expect(ensure(correction)).rejects.toMatchObject({ statusCode: 409 });
  const id = "attempt-" + projectId;
  await db
    .insert(schema.deployment)
    .values({ id, organizationId: orgId, projectId, status: "failed", branch: "main" });
  setVersion("fourth");
  const fourth = await review(projectId);
  await ensure({ projectId, expectedWorkerDraft: third, cloudflareRelease: fourth });
  expect((await repos.project.findById(projectId))?.cloudflareRelease).toEqual(fourth);
  setVersion("fifth");
  const fifth = await review(projectId);
  // A deployment can start between the live read and saving the approval.
  const update = repos.project.update;
  vi.spyOn(repos.project, "update").mockImplementationOnce(async (...args) => {
    await db
      .update(schema.deployment)
      .set({ status: "deploying" })
      .where(eq(schema.deployment.id, id));
    return update(...args);
  });
  await expect(
    ensure({ projectId, expectedWorkerDraft: fourth, cloudflareRelease: fifth }),
  ).rejects.toMatchObject({ statusCode: 409 });
  expect((await repos.project.findById(projectId))?.cloudflareRelease).toEqual(fourth);
  for (const patch of [
    { status: "deploying" },
    { status: "failed", meta: { cloudflareProgress: { stage: "uploading" } } },
    { status: "failed", meta: { cloudflareProgress: { stage: "unconfirmed" } } },
    { status: "failed", meta: { cloudflareProgress: { stage: "rejected" }, cloudflareUpload: {} } },
  ]) {
    await db.update(schema.deployment).set(patch).where(eq(schema.deployment.id, id));
    await expect(review(projectId)).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      ensure({ projectId, expectedWorkerDraft: fourth, cloudflareRelease: fifth }),
    ).rejects.toMatchObject({ statusCode: 409 });
  }
  expect(fetcher.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
});
