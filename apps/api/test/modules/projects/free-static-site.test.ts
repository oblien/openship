import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { installFakeRunner, seedOwner, type SeededOwner } from "../jobs/_harness";
import { projectRoutes } from "../../../src/modules/projects/project.routes";
import { handleApiError } from "../../../src/middleware/error-handler";
import { env } from "@repo/platform/engine/config/env";
import { presentCloudPlans } from "@repo/platform/engine/modules/billing/billing-catalog";
import { auth } from "@repo/platform/engine/lib/auth";
import { takeAllFolderSessions } from "@repo/platform/engine/modules/projects/folder/session-store";
import {
  assertBuildMinutesAvailable, assertCloudProjectQuota, assertPlanAllowsServices,
  getFreeSubdomainUsage, listFreeSubdomains,
} from "@repo/platform/engine/lib/plan-guard";
import { cancelBuildSession } from "@repo/platform/engine/modules/deployments/build.service";
import { OblienError, type NamespaceResourceLimits } from "@repo/adapters";
import { db, eq, repos, schema } from "@repo/db";
import { SDK_SCOPE_HEADER } from "@repo/contracts";
import { mintPatToken } from "@repo/platform/engine/lib/pat";
import { STATIC_SITE_MAX_BYTES, type StaticUploadTicket, type StaticUploadProject } from "@repo/core";

const h = vi.hoisted(() => ({
  read: vi.fn(), update: vi.fn(), usage: vi.fn(), entitlement: vi.fn(), subscription: vi.fn(), cancel: vi.fn(),
  ensure: vi.fn(), token: vi.fn(), open: vi.fn(), staged: vi.fn(),
  get: vi.fn(), create: vi.fn(), deploy: vi.fn(), remove: vi.fn(),
}));
vi.mock("@repo/platform/engine/lib/oblien-client", () => ({
  getOblienClient: () => ({
    namespaces: { ensure: h.ensure, get: h.read, update: h.update, publishingUsage: h.usage }, tokens: { create: h.token },
  }),
  getOblienBillingApi: () => ({
    getDefaults: async () => ({
      autoApply: true, quotaLimit: 0, overdraft: 0, suspendThreshold: 0, onOverdraftAction: "stop_workspaces",
    }),
    getEntitlement: h.entitlement,
    getSubscription: h.subscription,
  }),
}));
vi.mock("@repo/adapters", async original => ({
  ...(await original<typeof import("@repo/adapters")>()),
  Oblien: class {
    constructor(opts: { token: string }) { expect(opts.token).toBe("publisher-only"); }
    uploads = { create: h.open, get: h.staged, cancel: h.cancel };
    pages = { get: h.get, create: h.create, deploy: h.deploy, delete: h.remove };
  },
}));

installFakeRunner();
const app = new Hono().onError(handleApiError).route("/api/projects", projectRoutes);
let owner: SeededOwner;
const configuration = {
  CLOUD_MODE: true, OBLIEN_CLIENT_ID: "test", OBLIEN_CLIENT_SECRET: "test",
  OPENSHIP_STATIC_UPLOADS_ENABLED: true,
};
const archive = { size: 256, sha256: "a".repeat(64) };
const initial = Object.fromEntries(Object.keys(configuration).map(key => [key, Reflect.get(env, key)]));

beforeEach(async () => {
  vi.resetAllMocks();
  Object.assign(env, configuration);
  owner = await seedOwner();
  const policies = new Map<string, { resource_limits: NamespaceResourceLimits; metadata?: Record<string, unknown> }>();
  const read = (slug: string) => ({ success: true, data: { id: slug, slug, status: "active", ...policies.get(slug) } });
  h.ensure.mockImplementation(({ slug, resource_limits, metadata }) => {
    if (!policies.has(slug)) policies.set(slug, { resource_limits, metadata });
    return read(slug);
  });
  h.read.mockImplementation(read);
  h.update.mockImplementation((slug, { resource_limits, metadata }) => {
    const previous = policies.get(slug);
    policies.set(slug, { resource_limits: { ...previous?.resource_limits, ...resource_limits }, metadata: metadata ?? previous?.metadata });
    return read(slug);
  });
  h.cancel.mockResolvedValue({});
  h.subscription.mockImplementation(namespace => ({ success: true, namespace, subscription: null }));
  h.entitlement.mockImplementation(namespace => ({
    success: true, namespace, tierId: null, status: "credit_exhausted", periodStart: null, periodEnd: null,
    quota: { limit: 0, used: 0, balance: 0 },
  }));
  h.usage.mockImplementation(namespace => ({
    success: true, data: {
      namespace,
      pages: { unmeasured: 0, count: { remaining: 1 }, monthlyDeployments: { remaining: 100 }, maxUploadBytes: 27_097_152,
        storageBytes: { limit: STATIC_SITE_MAX_BYTES, remaining: STATIC_SITE_MAX_BYTES } },
      uploads: { maxFileBytes: 128 * 1024 * 1024, pending: { remaining: 2 }, pendingBytes: { remaining: 256 * 1024 * 1024 },
        monthlyBytes: { remaining: 1_000_000_000 } },
    },
  }));
  h.token.mockResolvedValue({ success: true, scope: "namespace", token: "publisher-only" });
  h.open.mockImplementation(({ purpose, namespace, size }) => ({
    success: true, token: "transfer-only", upload: { id: randomUUID(), purpose, namespace, size, status: "issued" },
  }));
  h.get.mockRejectedValue(new OblienError("Absent", 404));
  function serve(input: object) {
    const page = { ...input, source_vm_id: null, exported_path: null, status: "active" };
    h.get.mockResolvedValue({ page });
    return { success: true, page };
  }
  h.create.mockImplementation(serve);
  h.deploy.mockImplementation(async (slug, { uploadId }) => serve({ ...(await h.get()).page, slug, uploadId }));
  h.remove.mockResolvedValue({ success: true });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(env, initial);
  expect(takeAllFolderSessions()).toHaveLength(0);
});

function request(path = "", body?: object, account = owner) {
  return app.request("/api/projects/folder/static" + path, {
    method: body ? "POST" : "GET", headers: { ...account.auth, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
}

function removeProject(id: string, account = owner) {
  return app.request("/api/projects/" + id, { method: "DELETE", headers: account.auth });
}

const open = (files: Record<string, number>, expected = "new", serverId?: string, account = owner) =>
  request("/session", { name: "dist", serverId, expected, archive, files: Object.entries(files).map(([path, size]) => ({ path, size })) }, account);

async function stage(expected = "new", files = { "index.html": 22 } as Record<string, number>, account = owner) {
  const response = await open(files, expected, undefined, account);
  expect(response.status, await response.clone().text()).toBe(200);
  const ticket = await response.json() as StaticUploadTicket;
  expect(response.headers.get("Cache-Control")).toContain("no-store");
  expect(ticket.permit).toEqual({ upload: { id: expect.any(String) }, token: "transfer-only" });
  const id = ticket.permit.upload.id;
  h.staged.mockResolvedValue({
    ...archive, id, status: "ready", purpose: "pages", namespace: h.open.mock.calls.at(-1)![0].namespace,
    files: Object.keys(files).length, unpackedBytes: Object.values(files).reduce((n, size) => n + size, 0),
  });
  expect(JSON.stringify(ticket)).not.toContain("publisher-only");
  return ticket.sessionId;
}

const publish = (sessionId: string, account = owner) => request("/publish", { sessionId }, account);

async function teammate(role: "admin" | "member" | "restricted") {
  const account = await seedOwner({ bound: false });
  await db.insert(schema.member).values({
    id: randomUUID(), organizationId: owner.orgId, userId: account.userId, role, createdAt: new Date(),
  });
  return { ...account, orgId: owner.orgId,
    auth: { ...account.auth, [SDK_SCOPE_HEADER]: "fixed", "X-Organization-Id": owner.orgId } };
}

async function scopedAccount(
  grants: Parameters<typeof repos.personalAccessToken.createWithGrants>[1], readOnly = false, account = owner,
) {
  const pat = mintPatToken();
  const token = await repos.personalAccessToken.createWithGrants({
    userId: account.userId, organizationId: account.orgId, name: "Site publisher", tokenPrefix: pat.tokenPrefix,
    tokenHash: pat.tokenHash, scoped: true, readOnly, expiresAt: null,
  }, grants);
  return { ...account, token: pat.token, tokenId: token.id, auth: { Authorization: `Bearer ${pat.token}` } };
}

it.each(["admin", "member"] as const)("allows a verified %s to create and replace a site", async role => {
  const user = await teammate(role);
  expect(await (await request("", undefined, user)).json()).toEqual({ available: true, project: null });
  const id = await stage("new", undefined, user);
  expect((await publish(id)).status).toBe(404); // Same organization, different actor.
  const result = await publish(id, user);
  expect(result.status).toBe(200);
  const site = await result.json() as StaticUploadProject;
  const next = await stage(site.activeDeploymentId!, undefined, user);
  expect((await publish(next, user)).status).toBe(200);
  expect(h.deploy).toHaveBeenCalledOnce();
});

it("enforces the route's cookie policy and stops before publication if authentication fails", async () => {
  const session = vi.spyOn(auth.api, "getSession").mockRejectedValue(new Error("Session store unavailable"));
  try {
    for (const [path, method] of [["/static", "GET"], ["/static/session", "POST"], ["/static/publish", "POST"], ["/session", "POST"]] as const) {
      session.mockClear();
      const res = await app.request("/api/projects/folder" + path, { method });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: "AUTH_UNAVAILABLE" });
      expect(session).toHaveBeenCalledOnce();
      expect(session.mock.calls[0]![0]?.query?.disableCookieCache).toBe(path === "/session" ? undefined : true);
    }
    expect(h.token).not.toHaveBeenCalled();
    expect(await repos.cloudWorkspace.listByOrganization(owner.orgId)).toEqual([]);
  } finally {
    session.mockRestore();
  }
});

it("resolves the account once per request and gets verification from the authenticated identity", async () => {
  const lookup = vi.spyOn(repos.user, "findById");
  try {
    await request();
    expect(lookup).toHaveBeenCalledTimes(1);
    const id = await stage();
    expect(lookup).toHaveBeenCalledTimes(2);
    expect((await publish(id)).status).toBe(200);
    expect(lookup).toHaveBeenCalledTimes(3);
  } finally {
    lookup.mockRestore();
  }
});

it("denies an ungranted creation before reserving a project or provisioning a Space", async () => {
  const user = await teammate("restricted");
  expect(await (await request("", undefined, user)).json()).toEqual({ available: false, project: null });
  expect((await open({ "index.html": 1 }, "new", undefined, user)).status).toBe(404);
  expect(await repos.cloudWorkspace.listByOrganization(owner.orgId)).toEqual([]);
  expect(await repos.project.findStaticUpload(owner.orgId)).toBeUndefined();
  expect(h.token).not.toHaveBeenCalled();
});

it("reserves a site only when the issuing member can also deploy it", async () => {
  const member = await teammate("restricted");
  const target = { organizationId: owner.orgId, userId: member.userId, grantedByUserId: owner.userId, resourceId: "*" };
  await repos.resourceGrant.upsert({ ...target, resourceType: "server", permissions: ["write"] });
  await repos.resourceGrant.upsert({ ...target, resourceType: "project", permissions: ["create"] });
  const user = await scopedAccount([
    { resourceType: "server", resourceId: "*", permissions: ["write"] },
    { resourceType: "project", resourceId: "*", permissions: ["create"] },
  ], false, member);
  expect((await open({ "index.html": 1 }, "new", undefined, user)).status).toBe(404);
  expect(await repos.cloudWorkspace.listByOrganization(owner.orgId)).toEqual([]);
  expect(await repos.project.findStaticUpload(owner.orgId)).toBeUndefined();
  expect(h.token).not.toHaveBeenCalled();
  await repos.resourceGrant.upsert({ ...target, resourceType: "project", permissions: ["write"] });
  expect((await publish(await stage("new", undefined, user), user)).status).toBe(200);
});

it("requires server access before provisioning an initial Cloud Space", async () => {
  const user = await scopedAccount([{ resourceType: "project", resourceId: "*", permissions: ["create"] }]);
  expect(await (await request("", undefined, user)).json()).toEqual({ available: false, project: null });
  expect((await open({ "index.html": 1 }, "new", undefined, user)).status).toBe(404);
  expect(await repos.cloudWorkspace.listByOrganization(owner.orgId)).toEqual([]);
  expect(await repos.project.findStaticUpload(owner.orgId)).toBeUndefined();
  expect(h.token).not.toHaveBeenCalled();
});

it("keeps read-only credentials read-only even with project and server grants", async () => {
  const user = await scopedAccount([
    { resourceType: "server", resourceId: "*", permissions: ["write"] },
    { resourceType: "project", resourceId: "*", permissions: ["write"] },
  ], true);
  expect(await (await request("", undefined, user)).json()).toEqual({ available: false, project: null });
  expect((await open({ "index.html": 1 }, "new", undefined, user)).status).toBe(403);
  expect(await repos.cloudWorkspace.listByOrganization(owner.orgId)).toEqual([]);
  expect(h.token).not.toHaveBeenCalled();
});

it("rolls back the reservation if the creator token was revoked before insert", async () => {
  const user = await scopedAccount([
    { resourceType: "server", resourceId: "*", permissions: ["write"] },
    { resourceType: "project", resourceId: "*", permissions: ["create"] },
  ]);
  const save = repos.project.createProjectWithRecords;
  const reservation = vi.spyOn(repos.project, "createProjectWithRecords").mockImplementationOnce(async input => {
    expect(await repos.personalAccessToken.revoke(user.tokenId, user.userId)).toBe(true);
    return save(input);
  });
  try {
    expect((await open({ "index.html": 1 }, "new", undefined, user)).status).toBe(401);
    expect(reservation).toHaveBeenCalledOnce();
    expect(await repos.projectGroup.findBySlugInOrg(owner.orgId, "dist")).toBeUndefined();
    expect(await repos.project.findStaticUpload(owner.orgId)).toBeUndefined();
    expect(h.cancel).toHaveBeenCalledWith(h.open.mock.results[0]!.value.upload.id);
  } finally {
    reservation.mockRestore();
  }
});

it.each([
  ["project", "session"], ["server", "session"], ["project", "token"], ["server", "token"],
] as const)("honors a revoked %s grant at publish time with a %s", async (revoked, credential) => {
  const site = await (await publish(await stage())).json() as StaticUploadProject;
  const member = await teammate("restricted");
  const user = credential === "session" ? member : await scopedAccount([
    { resourceType: "project", resourceId: site.projectId, permissions: ["deployments:trigger"] },
    { resourceType: "server", resourceId: site.serverId, permissions: ["write"] },
  ], false, member);
  const grant = (resourceType: "project" | "server", permission: "read" | "write") =>
    repos.resourceGrant.upsert({
      organizationId: owner.orgId, userId: user.userId, grantedByUserId: owner.userId,
      resourceType, resourceId: resourceType === "project" ? site.projectId : site.serverId, permissions: [permission],
    });
  await grant("project", "read");
  await grant("server", "write");
  expect(await (await request("", undefined, user)).json()).toEqual({ available: false, project: null });
  expect((await open({ "index.html": 2 }, site.activeDeploymentId!, site.serverId, user)).status).toBe(404);
  await grant("project", "write");
  expect(await (await request("", undefined, user)).json()).toEqual({ available: true, project: site });
  const id = await stage(site.activeDeploymentId!, undefined, user);
  await grant(revoked, "read");
  expect((await publish(id, user)).status).toBe(404);
  expect(await (await request("", undefined, user)).json()).toEqual({ available: false, project: null });
  expect(h.deploy).not.toHaveBeenCalled();
  expect((await repos.project.findById(site.projectId))?.activeDeploymentId).toBe(site.activeDeploymentId);
  await grant(revoked, "write");
  expect((await publish(id, user)).status).toBe(200);
});

it("accepts the normal deployment capability on the exact project and binds the receipt to the scoped token", async () => {
  const site = await (await publish(await stage())).json() as StaticUploadProject;
  const server = { resourceType: "server" as const, resourceId: site.serverId, permissions: ["write" as const] };
  const other = await scopedAccount([server, { resourceType: "project", resourceId: "*", permissions: ["create"] }]);
  expect(await (await request("", undefined, other)).json()).toEqual({ available: false, project: null });
  expect((await open({ "index.html": 2 }, site.activeDeploymentId!, undefined, other)).status).toBe(404);
  const grants: Parameters<typeof scopedAccount>[0] = [
    server, { resourceType: "project", resourceId: site.projectId, permissions: ["deployments:trigger"] },
  ];
  const user = await scopedAccount(grants);
  const id = await stage(site.activeDeploymentId!, undefined, user);
  expect((await publish(id)).status).toBe(404);
  expect((await publish(id, await scopedAccount(grants))).status).toBe(404);
  expect(h.deploy).not.toHaveBeenCalled();
  expect((await publish(id, user)).status).toBe(200);
});

it("grants a create-only token its new project atomically, then rechecks its grants", async () => {
  const workspace = await repos.cloudWorkspace.create({ organizationId: owner.orgId, name: "Free" });
  const server = (await repos.server.findByWorkspace(workspace.id, owner.orgId))!;
  const user = await scopedAccount([
    { resourceType: "server", resourceId: server.id, permissions: ["write"] },
    { resourceType: "project", resourceId: "*", permissions: ["create"] },
  ]);
  expect(await (await request("", undefined, user)).json()).toEqual({ available: true, project: null });
  const id = await stage("new", undefined, user);
  const project = (await repos.project.findStaticUpload(owner.orgId))!;
  expect(await repos.patGrant.findForResource(user.tokenId, "project", project.id))
    .toMatchObject({ resourceId: project.id, permissions: ["read", "write", "admin"] });
  expect((await publish(id, user)).status).toBe(200);
  const next = await stage((await repos.project.findById(project.id))!.activeDeploymentId!, undefined, user);
  await repos.patGrant.deleteByToken(user.tokenId);
  expect((await publish(next, user)).status).toBe(404);
  expect(h.deploy).not.toHaveBeenCalled();
});

it("reserves one free project and leaves compute, builds and service stacks closed", async () => {
  const id = await stage();
  const org = owner.orgId;
  const { workspaceId: space, serverId } = (await repos.project.findStaticUpload(org))!;
  await expect(assertCloudProjectQuota(org, space, "compute")).rejects.toMatchObject({ reason: "project-limit" });
  await expect(assertBuildMinutesAvailable(org, space, serverId!)).rejects.toMatchObject({ reason: "build-minutes-exhausted" });
  await expect(assertPlanAllowsServices(org, space, serverId!)).rejects.toMatchObject({ reason: "static-only" });
  const result = await publish(id);
  expect(result.status, await result.clone().text()).toBe(200);
  const project = await result.json() as StaticUploadProject;
  expect(await repos.project.countGroupsForOrganization(org, space)).toBe(1);
  await expect(assertCloudProjectQuota(org, space, "static-upload")).rejects.toMatchObject({ reason: "project-limit" });
  expect((await removeProject(project.projectId)).status).toBe(200);
  await expect(assertCloudProjectQuota(org, space, "static-upload")).resolves.toBeUndefined();
});

it("uses different workspace namespaces for different organizations and never accepts a namespace from a client", async () => {
  const other = await seedOwner();
  const attempted = await request("/session", {
    namespace: "someone-else", archive, expected: "new", files: [{ path: "index.html", size: 1 }],
  });
  expect(attempted.status).toBe(400);
  expect(h.ensure).not.toHaveBeenCalled();
  await stage();
  await stage("new", undefined, other);
  const [one] = await repos.cloudWorkspace.listByOrganization(owner.orgId);
  const [two] = await repos.cloudWorkspace.listByOrganization(other.orgId);
  expect(one!.namespace).not.toBe(two!.namespace);
  for (const mock of [h.open, h.token])
    expect(mock.mock.calls.map(([input]) => input.namespace)).toEqual([one!.namespace, two!.namespace]);
  expect(h.ensure).toHaveBeenCalledTimes(2);
});

it("uses the selected existing namespace and confirms its policy before issuing a permit", async () => {
  await repos.cloudWorkspace.create({ organizationId: owner.orgId, name: "First" });
  const workspace = await repos.cloudWorkspace.create({ organizationId: owner.orgId, name: "Second" });
  await repos.cloudWorkspace.setNamespace(workspace.id, owner.orgId, "existing-team");
  const server = (await repos.server.findByWorkspace(workspace.id, owner.orgId))!;
  const response = await open({ "index.html": 10 }, "new", server.id);
  expect(response.status, await response.clone().text()).toBe(200);
  expect(h.ensure).not.toHaveBeenCalled();
  expect(h.entitlement).toHaveBeenCalledOnce();
  expect(h.subscription).toHaveBeenCalledOnce();
  expect(h.update).toHaveBeenCalledWith("existing-team", expect.objectContaining({ resource_limits: expect.objectContaining({ max_pages: 1 }) }));
  expect(h.update.mock.invocationCallOrder[0]).toBeLessThan(h.token.mock.invocationCallOrder[0]!);
  expect(h.open).toHaveBeenCalledWith(expect.objectContaining({ namespace: "existing-team" }));
});

it.each(["suspended", "refused"])("keeps the project slot available in another workspace after a %s upload", async failure => {
  const first = await repos.cloudWorkspace.create({ organizationId: owner.orgId, name: "First" });
  const second = await repos.cloudWorkspace.create({ organizationId: owner.orgId, name: "Second" });
  const server = (await repos.server.findByWorkspace(first.id, owner.orgId))!;
  const retry = (await repos.server.findByWorkspace(second.id, owner.orgId))!;
  if (failure === "suspended")
    h.read.mockImplementationOnce(slug => ({ success: true, data: { id: slug, slug, status: "suspended" } }));
  else h.open.mockRejectedValueOnce(new OblienError("provider refused", 429));
  expect((await open({ "index.html": 1 }, "new", server.id)).status).toBe(failure === "suspended" ? 403 : 429);
  expect(await repos.project.findStaticUpload(owner.orgId)).toBeUndefined();
  expect(await repos.projectGroup.findBySlugInOrg(owner.orgId, "dist")).toBeUndefined();
  expect((await open({ "index.html": 1 }, "new", retry.id)).status).toBe(200);
  expect(await repos.project.findStaticUpload(owner.orgId)).toMatchObject({ workspaceId: second.id });
});

it("refuses a namespace mismatch or an unconfirmed limit change before minting credentials", async () => {
  h.ensure.mockResolvedValueOnce({ data: { slug: "wrong" } });
  expect((await open({ "index.html": 1 })).status).toBe(502);
  expect(await repos.project.findStaticUpload(owner.orgId)).toBeUndefined();
  h.read.mockImplementationOnce(slug => ({ success: true, data: { id: slug, slug, status: "active", resource_limits: {} } }));
  h.update.mockImplementationOnce(slug => ({ data: { id: slug, slug, resource_limits: {} } }));
  expect((await open({ "index.html": 1 })).status).toBe(502);
  expect(h.token).not.toHaveBeenCalled();
  expect(h.open).not.toHaveBeenCalled();
});

it.each(["inactive", "suspended"])("blocks a %s namespace even with a valid free entitlement", async status => {
  h.read.mockImplementation(slug => ({ success: true, data: { id: slug, slug, status, resource_limits: {} } }));
  expect((await open({ "index.html": 10 })).status).toBe(403);
  expect(h.update).not.toHaveBeenCalled();
  expect(h.token).not.toHaveBeenCalled();
});

it.each([413, 429])("preserves an Oblien %s at publication after the upload was admitted", async status => {
  const session = await stage();
  h.create.mockRejectedValueOnce(new OblienError("upstream detail", status));
  const response = await publish(session);
  expect(response.status).toBe(status);
  expect(await response.text()).not.toContain("upstream detail");
  expect((await repos.project.findStaticUpload(owner.orgId))?.activeDeploymentId).toBeNull();
});

it.each([
  ["pages", "count", 0, 409], ["pages", "storageBytes", 5, 409], ["pages", "monthlyDeployments", 0, 429],
  ["uploads", "pending", 0, 429], ["uploads", "pendingBytes", 255, 429], ["uploads", "monthlyBytes", 255, 429],
] as const)("stops before transfer when %s.%s is exhausted", async (section, limit, remaining, status) => {
  const usage = h.usage.getMockImplementation()!;
  h.usage.mockImplementationOnce(namespace => {
    const result = usage(namespace);
    result.data[section][limit].remaining = remaining;
    return result;
  });
  expect((await open({ "index.html": 10 })).status).toBe(status);
  expect(h.open).not.toHaveBeenCalled();
});

it("does not treat unknown storage usage as free capacity in a capped space", async () => {
  const usage = h.usage.getMockImplementation()!;
  h.usage.mockImplementationOnce(namespace => {
    const result = usage(namespace);
    result.data.pages.unmeasured = 1;
    result.data.pages.storageBytes.remaining = null;
    return result;
  });
  expect((await open({ "index.html": 10 })).status).toBe(503);
  expect(h.open).not.toHaveBeenCalled();
});

it("keeps a replacement eligible when its own Page occupies the last slot and all storage", async () => {
  const site = await (await publish(await stage())).json() as StaticUploadProject;
  const usage = h.usage.getMockImplementation()!;
  h.usage.mockImplementationOnce(namespace => {
    const result = usage(namespace);
    result.data.pages.count.remaining = 0;
    result.data.pages.storageBytes.remaining = 0;
    return result;
  });
  expect((await publish(await stage(site.activeDeploymentId!))).status).toBe(200);
  expect(h.ensure).toHaveBeenCalledOnce();
  expect(h.deploy).toHaveBeenCalledOnce();
});

it("refuses cross-namespace usage and rechecks billing after upload without blocking cleanup", async () => {
  h.usage.mockResolvedValueOnce({ success: true, data: { namespace: "foreign" } });
  expect((await open({ "index.html": 1 })).status).toBe(503);
  expect(h.open).not.toHaveBeenCalled();
  expect(await repos.project.findStaticUpload(owner.orgId)).toBeUndefined();
  const id = await stage();
  const project = (await repos.project.findStaticUpload(owner.orgId))!;
  const original = h.entitlement.getMockImplementation()!;
  h.entitlement.mockImplementation(namespace => ({ ...original(namespace), status: "past_due" }));
  expect((await publish(id)).status).toBe(403);
  expect(h.create).not.toHaveBeenCalled();
  h.entitlement.mockClear();
  env.OPENSHIP_STATIC_UPLOADS_ENABLED = false;
  expect((await removeProject(project.id)).status).toBe(200);
  expect(h.entitlement).not.toHaveBeenCalled();
  expect(h.ensure).toHaveBeenCalledOnce();
});

it("publishes the free upload allowance only when the publisher is available", async () => {
  const catalog = presentCloudPlans();
  expect(catalog.plans.find(plan => plan.id === "free")?.limits.maxProjects).toBe(1);
  expect(catalog.freeStaticHosting).toEqual({
    maxFiles: 1000, maxBytes: 25_000_000, monthlyDeployments: 100,
    monthlyUploadBytes: 1_000_000_000, maxPendingUploads: 2,
  });
  expect(await (await request()).json()).toMatchObject({ available: true });
  env.OPENSHIP_STATIC_UPLOADS_ENABLED = false;
  expect(presentCloudPlans().freeStaticHosting).toBeUndefined();
  expect(await (await request()).json()).toMatchObject({ available: false });
  env.OPENSHIP_STATIC_UPLOADS_ENABLED = true;
  env.OBLIEN_CLIENT_SECRET = undefined;
  expect(presentCloudPlans().freeStaticHosting).toBeUndefined();
  expect(await (await request()).json()).toMatchObject({ available: false });
});

it("accepts a 25 MB manifest and records its exact sizes without receiving a file", async () => {
  const sessionId = await stage("new", { "index.html": 14, "image.jpg": STATIC_SITE_MAX_BYTES - 14 });
  const response = await publish(sessionId);
  expect(response.status, await response.clone().text()).toBe(200);
  const result = await response.json() as StaticUploadProject;
  expect((await repos.deployment.findById(result.activeDeploymentId!))?.meta)
    .toMatchObject({ pagesPublication: { bytes: STATIC_SITE_MAX_BYTES, files: 2 } });
});

it("deploys the upload as a project, keeps version history and releases the domain on normal project deletion", async () => {
  const status = await request();
  expect(await status.json()).toEqual({ available: true, project: null });
  expect(h.ensure).not.toHaveBeenCalled();
  const sessionId = await stage();
  const published = await publish(sessionId);
  expect(published.status, await published.clone().text()).toBe(200);
  const site = await published.json() as StaticUploadProject;
  expect(site).toMatchObject({ hostname: expect.stringMatching(/^site-[a-f0-9]+\.opsh\.io$/), projectId: expect.any(String), activeDeploymentId: expect.any(String) });
  const [workspace] = await repos.cloudWorkspace.listByOrganization(owner.orgId);
  const namespace = workspace!.namespace;
  expect(namespace).toMatch(/^os-w-[0-9a-f]{40}$/);
  expect(h.ensure).toHaveBeenCalledWith(expect.objectContaining({
    slug: namespace, resource_limits: expect.objectContaining({
      max_vms: 0, max_pages: 1, pages_max_storage_bytes: 25_000_000, pages_max_upload_bytes: 27_097_152,
      pages_monthly_deployments: 100, uploads_max_pending: 2, uploads_monthly_bytes: 1_000_000_000,
    }),
  }));
  expect(h.update).not.toHaveBeenCalled();
  expect(h.usage).toHaveBeenCalledWith(namespace);
  expect(h.token).toHaveBeenCalledWith({ scope: "namespace", namespace, ttl: 300 });
  expect(h.open).toHaveBeenCalledWith({
    ...archive, purpose: "pages", namespace, filename: "site.zip", contentType: "application/zip",
    expiresIn: 600, idempotencyKey: expect.any(String),
  });
  expect(h.create).toHaveBeenCalledWith({
    slug: site.hostname.split(".")[0], domain: "opsh.io", name: site.hostname, namespace,
    uploadId: h.staged.mock.calls[0]![0],
  });
  expect(await repos.cloudWorkspace.listByOrganization(owner.orgId)).toMatchObject([{ planTierId: "free", operation: null }]);
  const project = await repos.project.findById(site.projectId);
  expect(project).toMatchObject({
    organizationId: owner.orgId, gitProvider: "upload", framework: "static", cloudStaticHosting: "pages",
    hasBuild: false, hasServer: false, workloadType: "static", activeDeploymentId: site.activeDeploymentId,
    serverId: site.serverId, groupId: expect.any(String),
  });
  expect(await repos.deployment.findById(site.activeDeploymentId!)).toMatchObject({
    projectId: site.projectId, status: "ready", version: 1, url: `https://${site.hostname}`,
    meta: { source: "upload", workload: "static", hasBuild: false, deployTarget: "cloud" },
  });
  expect(await repos.domain.getPrimaryByProject(site.projectId)).toMatchObject({
    hostname: site.hostname, isPrimary: true, verified: true, status: "active",
  });
  expect(await getFreeSubdomainUsage(owner.orgId)).toMatchObject({ used: 1 });
  expect(await listFreeSubdomains(owner.orgId)).toMatchObject([{ hostname: site.hostname, projectId: site.projectId, projectName: project!.name }]);
  expect((await publish(sessionId)).status).toBe(409);
  const home = await app.request("/api/projects/home", { headers: owner.auth });
  expect(home.status, await home.clone().text()).toBe(200);
  expect(await home.json()).toMatchObject({
    projects: [{ id: site.projectId, primaryDomain: site.hostname, latestDeploymentId: site.activeDeploymentId, latestDeploymentStatus: "ready" }],
  });
  const next = await stage(site.activeDeploymentId!, { "index.html": 16 });
  const edit = await publish(next);
  expect(edit.status, await edit.clone().text()).toBe(200);
  const updated = await edit.json() as StaticUploadProject;
  expect(updated.hostname).toBe(site.hostname);
  expect(updated.activeDeploymentId).not.toBe(site.activeDeploymentId);
  expect(h.create).toHaveBeenCalledOnce();
  expect(h.deploy).toHaveBeenCalledWith(site.hostname.split(".")[0], { uploadId: h.staged.mock.calls[1]![0] });
  expect(h.staged.mock.calls[1]![0]).not.toBe(h.staged.mock.calls[0]![0]);
  expect(updated.projectId).toBe(site.projectId);
  expect((await publish(next)).status).toBe(409);
  expect((await repos.deployment.listReadyOrderedDesc(site.projectId)).map(row => row.version)).toEqual([2, 1]);
  const deleted = await removeProject(site.projectId);
  expect(deleted.status, await deleted.clone().text()).toBe(200);
  expect(await repos.project.findById(site.projectId)).toBeUndefined();
  expect(h.remove).toHaveBeenCalledWith(site.hostname.split(".")[0]);
  expect(h.ensure).toHaveBeenCalledOnce();
  expect(await getFreeSubdomainUsage(owner.orgId)).toMatchObject({ used: 0 });
});

it("allows renames but rejects runtime and source changes before overwriting the uploaded project", async () => {
  const site = await (await publish(await stage())).json() as StaticUploadProject;
  const edit = (fields: object, ensure = false) => app.request("/api/projects/" + (ensure ? "ensure" : site.projectId), {
    method: ensure ? "POST" : "PATCH", headers: { ...owner.auth, "Content-Type": "application/json" },
    body: JSON.stringify(fields),
  });
  const rename = await edit({ name: "Portfolio" });
  expect(rename.status, await rename.clone().text()).toBe(200);
  const routes = await edit({ publicEndpoints: [] });
  expect(routes.status, await routes.clone().text()).toBe(409);
  const source = await edit({ projectId: site.projectId, name: "New project", framework: "node" }, true);
  expect(source.status, await source.clone().text()).toBe(409);
  expect(await repos.project.findById(site.projectId)).toMatchObject({ name: "Portfolio", framework: "static" });
  expect(await repos.domain.getPrimaryByProject(site.projectId)).toMatchObject({ hostname: site.hostname });
  expect((await publish(await stage(site.activeDeploymentId!))).status).toBe(200);
  expect((await removeProject(site.projectId)).status).toBe(200);
});

it("rejects cross-account, forged and expired publication receipts", async () => {
  const id = await stage();
  expect((await publish(id, await seedOwner())).status).toBe(404);
  expect((await publish("not-a-receipt")).status).toBe(404);
  expect((await request("/publish", { sessionId: id, uploadId: randomUUID() })).status).toBe(404);
  expect((await publish("forged" + id)).status).toBe(404);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 601_000);
  expect((await publish(id)).status).toBe(404);
  expect(h.create).not.toHaveBeenCalled();
});

it("publishes every Next route payload and public asset, including source-excluded paths", async () => {
  const files = {
    "index.html": "<script src='/data/chart.js'></script>",
    "data/chart.js": "renderChart()",
    "assets/vendor/theme.css": "main { color: navy }",
    "dist/main.js": "boot()",
    "build/app.css": "p { margin: 0 }",
    "index.txt": "navigation payload",
    "__next._tree.txt": "segment tree",
    "guide/start.html": "<h1>Start</h1>",
    "guide/start.txt": "start route",
    "guide/start/__next._full.txt": "start segment",
    "_next/static/demo/_buildManifest.js": "self.__BUILD_MANIFEST = {}",
    "_next/data/demo/index.json": "{}",
  };
  const id = await stage("new", Object.fromEntries(Object.entries(files).map(([path, data]) => [path, data.length])));
  const count = Object.keys(files).length;
  const published = await publish(id);
  expect(published.status, await published.clone().text()).toBe(200);
  expect(h.open.mock.calls[0]![0]).not.toHaveProperty("files");
  const result = await published.json() as StaticUploadProject;
  expect((await repos.deployment.findById(result.activeDeploymentId!))?.meta)
    .toMatchObject({ pagesPublication: { files: count } });
});

it("rejects unrelated text and JSON in a Next export before reserving a project", async () => {
  for (const path of ["data/backup.txt", "settings.json", "_next/data/wrong/index.json", "admin/__next._tree.txt"]) {
    const response = await open({ "index.html": 2, "index.txt": 5, "_next/static/demo/_buildManifest.js": 8, [path]: 7 });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "STATIC_SITE_INVALID", error: expect.stringContaining(path) });
  }
  expect(await repos.project.findStaticUpload(owner.orgId)).toBeUndefined();
  expect(h.open).not.toHaveBeenCalled();
});

it("refuses source trees, hidden files and oversize content before talking to Pages", async () => {
  for (const file of ["package.json", "server.js", "vite.config.js", "server.php", ".env", "src/.secret.js"]) {
    expect((await open({ "index.html": 2, [file]: 7 })).status).toBe(400);
  }
  expect((await open({ "index.html": STATIC_SITE_MAX_BYTES + 1 })).status).toBe(413);
  expect((await open(Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [i + ".js", 1])))).status).toBe(413);
  expect((await request("/session", { archive, files: [{ path: "index.html", size: 1, content: "x" }], expected: "new" })).status).toBe(400);
  expect(await repos.project.findStaticUpload(owner.orgId)).toBeUndefined();
  expect(h.open).not.toHaveBeenCalled();
});

it("requires a valid archive size and digest before reserving a project", async () => {
  for (const invalid of [undefined, { ...archive, size: 0 }, { ...archive, size: 64_000_000 }, { ...archive, sha256: "invalid" }]) {
    const response = await request("/session", { archive: invalid, expected: "new", files: [{ path: "index.html", size: 1 }] });
    expect(response.status).toBe(400);
  }
  expect(h.open).not.toHaveBeenCalled();
  expect(await repos.project.findStaticUpload(owner.orgId)).toBeUndefined();
});

it.each([
  { namespace: "another" }, { purpose: "cdn" }, { size: 42 }, { id: "invalid" }, { status: "published" },
])("withholds the transfer permit for an invalid reservation (%j)", async change => {
  h.open.mockImplementationOnce(({ namespace }) => ({
    success: true, token: "private-token",
    upload: { id: randomUUID(), namespace,
      purpose: "pages", size: archive.size, status: "issued", ...change },
  }));
  const response = await open({ "index.html": 20 });
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain("private-token");
  expect(h.create).not.toHaveBeenCalled();
});

it.each([
  { status: "receiving" }, { status: "published" }, { purpose: "vm" }, { namespace: "os-w-foreign" },
  { id: randomUUID() }, { size: archive.size + 1 }, { sha256: "b".repeat(64) }, { files: 1001 },
  { unpackedBytes: STATIC_SITE_MAX_BYTES + 1 }, { files: undefined }, { unpackedBytes: undefined },
])("refuses an unverified provider upload (%j) without changing the live site", async change => {
  const site = await (await publish(await stage())).json() as StaticUploadProject;
  const next = await stage(site.activeDeploymentId!);
  h.staged.mockResolvedValueOnce({ ...await h.staged(), ...change });
  const response = await publish(next);
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "STATIC_UPLOAD_MISMATCH" });
  expect(h.deploy).not.toHaveBeenCalled();
  expect((await repos.project.findById(site.projectId))?.activeDeploymentId).toBe(site.activeDeploymentId);
});

it("serializes creates, refuses foreign routes and keeps the prior revision on transfer failure", async () => {
  const id = await stage();
  const results = await Promise.all([publish(id), publish(id)]);
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  const site = await repos.project.findStaticUpload(owner.orgId);
  const next = await stage(site!.activeDeploymentId!);
  h.deploy.mockRejectedValueOnce(new Error("incomplete upload"));
  expect((await publish(next)).status).toBe(503);
  expect((await repos.project.findById(site!.id))?.activeDeploymentId).toBe(site!.activeDeploymentId);
  expect(await repos.deployment.findLatestByProject(site!.id)).toMatchObject({ status: "failed" });
  expect(await repos.deployment.findById(site!.activeDeploymentId!)).toMatchObject({ status: "ready" });
  h.get.mockResolvedValue({ page: { namespace: "another" } });
  expect((await removeProject(site!.id)).status).toBe(409);
  expect(h.remove).not.toHaveBeenCalled();
});

it("reconciles a lost reply and retries an interrupted first publish on the same reservation", async () => {
  const id = await stage();
  h.create.mockRejectedValueOnce(new Error("export unavailable"));
  expect((await publish(id)).status).toBe(503);
  const pending = (await request().then(res => res.json()) as { project: StaticUploadProject }).project;
  expect(pending.activeDeploymentId).toBeNull();
  const next = await stage(pending.projectId);
  const send = h.create.getMockImplementation()!;
  h.create.mockImplementationOnce(async input => { await send(input); throw new Error("reply lost"); });
  const res = await publish(next);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ hostname: pending.hostname, projectId: pending.projectId, activeDeploymentId: expect.any(String) });
});

it.each([
  { namespace: "different-publisher" }, { source_vm_id: "foreign" }, { status: "disabled" },
  { custom_domain: "company.example.org" }, { uploadId: randomUUID() }, { uploadId: null },
])("blocks replacement when the Page changes during upload (%j)", async change => {
  const site = await (await publish(await stage())).json() as StaticUploadProject;
  const next = await stage(site.activeDeploymentId!);
  const { page } = await h.get();
  h.get.mockResolvedValue({ page: { ...page, ...change } });
  expect((await publish(next)).status).toBe(409);
  expect(h.deploy).not.toHaveBeenCalled();
  expect((await repos.project.findStaticUpload(owner.orgId))?.activeDeploymentId).toBe(site.activeDeploymentId);
});

it("reconciles a lost replacement reply only when Pages serves the new snapshot", async () => {
  const site = await (await publish(await stage())).json() as StaticUploadProject;
  const replace = async () => publish(await stage(site.activeDeploymentId!));
  h.deploy.mockRejectedValueOnce(new Error("lost before write"));
  expect((await replace()).status).toBe(503);
  expect((await repos.project.findStaticUpload(owner.orgId))?.activeDeploymentId).toBe(site.activeDeploymentId);
  const send = h.deploy.getMockImplementation()!;
  h.deploy.mockImplementationOnce(async (slug, input) => { await send(slug, input); throw new Error("lost after write"); });
  const result = await replace();
  expect(result.status).toBe(200);
  expect((await result.json() as StaticUploadProject).activeDeploymentId).not.toBe(site.activeDeploymentId);
});

it("retains the reservation on a refused removal and releases it when the Page is gone", async () => {
  const id = await stage();
  const site = await (await publish(id)).json() as StaticUploadProject;
  const remove = () => removeProject(site.projectId);
  h.remove.mockResolvedValueOnce({ success: false });
  expect((await remove()).status).toBe(503);
  expect((await repos.project.findStaticUpload(owner.orgId))?.activeDeploymentId).toBe(site.activeDeploymentId);

  h.get.mockRejectedValueOnce(new OblienError("Absent", 404));
  expect((await remove()).status).toBe(200);
  expect(h.remove).toHaveBeenCalledOnce();
  expect(await repos.project.findStaticUpload(owner.orgId)).toBeUndefined();
});

it("protects a publishing deployment against build cancellation during publication", async () => {
  const id = await stage();
  let checked = false;
  const send = h.create.getMockImplementation()!;
  h.create.mockImplementationOnce(async input => {
    const project = await repos.project.findStaticUpload(owner.orgId);
    const [deployment] = await repos.deployment.listInFlightByProject(project!.id);
    await expect(cancelBuildSession(deployment!.id)).rejects.toMatchObject({ code: "MANAGED_RELEASE_PUBLISHING" });
    checked = true;
    return send(input);
  });
  expect((await publish(id)).status).toBe(200);
  expect(checked).toBe(true);
});

it("keeps the project tied to its organization, Space and publisher across replacements", async () => {
  const id = await stage();
  const site = await (await publish(id)).json() as StaticUploadProject;
  const other = await seedOwner();
  expect(await (await request("", undefined, other)).json()).toEqual({ available: true, project: null });
  expect((await removeProject(site.projectId, other)).status).toBeGreaterThanOrEqual(400);
  const second = await repos.cloudWorkspace.create({ organizationId: owner.orgId, name: "Second" });
  const secondServer = (await repos.server.findByWorkspace(second.id, owner.orgId))!;
  expect((await open({ "index.html": 10 }, site.activeDeploymentId!, secondServer.id)).status).toBe(409);
  const { workspaceId } = (await repos.project.findById(site.projectId))!;
  await db.update(schema.cloudWorkspace).set({ namespace: "os-w-another" }).where(eq(schema.cloudWorkspace.id, workspaceId!));
  h.token.mockClear();
  expect((await open({ "index.html": 10 }, site.activeDeploymentId!, site.serverId)).status).toBe(409);
  expect(h.token).not.toHaveBeenCalled();
  expect(h.remove).not.toHaveBeenCalled();
  expect((await repos.project.findById(site.projectId))?.activeDeploymentId).toBe(site.activeDeploymentId);
});

it("requires verified email when issuing a ticket and again at publication", async () => {
  const id = await stage();
  await repos.user.update(owner.userId, { emailVerified: false });
  expect((await publish(id)).status).toBe(403);
  expect((await open({ "index.html": 1 })).status).toBe(403);
  await repos.user.update(owner.userId, { emailVerified: true });
  env.OPENSHIP_STATIC_UPLOADS_ENABLED = false;
  expect((await publish(id)).status).toBe(503);
  expect(h.create).not.toHaveBeenCalled();
});

it("throttles publications per account while keeping site status and removal accessible", async () => {
  const id = await stage();
  const site = await (await publish(id)).json() as StaticUploadProject;
  for (let i = 1; i < 10; i++) expect((await publish(id)).status).toBe(409);
  expect((await publish(id)).status).toBe(429);
  expect((await request()).status).toBe(200);
  expect((await removeProject(site.projectId)).status).toBe(200);
  expect((await publish(id, await seedOwner())).status).toBe(404);
});

it("never offers publication on self-hosted or unconfigured instances", async () => {
  env.OBLIEN_CLIENT_SECRET = undefined;
  expect(await (await request()).json()).toMatchObject({ available: false });
  expect((await open({ "index.html": 2 })).status).toBe(503);
  env.OBLIEN_CLIENT_SECRET = "test";
  env.CLOUD_MODE = false;
  expect((await open({ "index.html": 2 })).status).toBe(403);
  expect(h.token).not.toHaveBeenCalled();
  expect(h.ensure).not.toHaveBeenCalled();
});

it("rejects a changed receipt before contacting the publisher or creating a deployment", async () => {
  const id = await stage();
  const [header, body, signature] = id.split(".");
  const payload = JSON.parse(Buffer.from(body!, "base64url").toString());
  const tampered = Buffer.from(JSON.stringify({ ...payload, uploadId: randomUUID() })).toString("base64url");
  expect((await publish([header, tampered, signature].join("."))).status).toBe(404);
  expect(h.create).not.toHaveBeenCalled();
  expect((await publish(id)).status).toBe(200);
});

it("preserves the live deployment when Pages rejects a replacement", async () => {
  const site = await (await publish(await stage())).json() as StaticUploadProject;
  const next = await stage(site.activeDeploymentId!);
  h.deploy.mockRejectedValueOnce(new OblienError("Page changed", 409));
  expect((await publish(next)).status).toBe(409);
  expect((await repos.project.findById(site.projectId))?.activeDeploymentId).toBe(site.activeDeploymentId);
});
