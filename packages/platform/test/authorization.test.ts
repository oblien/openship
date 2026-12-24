import { beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { RESOURCE_TYPES, isGrantableResourceType, type ResourceType } from "@repo/core";
import {
  CHECKED_RESOURCE_TYPES,
  createAuthorization,
  isCheckedResourceType,
  permitsAction,
  publishProjectPermission,
  type Authorization,
  type CheckedResourceType,
  type ExecutionContext,
} from "../src";
import { alice, authorizationFixture } from "./fixtures";

const writeProject = (id = "project-a") => ({
  resourceType: "project" as const,
  resourceId: id,
  action: "write" as const,
});
let state: ReturnType<typeof authorizationFixture>;
let auth: Authorization;
let context: ExecutionContext;

beforeEach(async () => {
  state = authorizationFixture();
  state.members.set("org-a:alice", { id: "member-a", role: "owner" });
  state.members.set("org-b:alice", { id: "member-b", role: "member" });
  state.projects.set("project-a", { organizationId: "org-a" });
  state.projects.set("project-b", { organizationId: "org-b" });
  auth = createAuthorization(state);
  context = await auth.resolveScope(alice, "org-a");
});

describe("shared authorization", () => {
  it("preserves only trusted verification through scope changes and fails closed when absent", async () => {
    const user = { ...alice.user, emailVerified: true, extra: "not an identity field" };
    const verified = await auth.resolveScope({ ...alice, user }, "org-a");
    user.emailVerified = false;
    const result = await auth.authorize(verified, writeProject());
    expect(result.user).toEqual({ ...alice.user, emailVerified: true });
    expect(Object.isFrozen(result.user)).toBe(true);
    expect(context.user.emailVerified).toBe(false);
  });

  it("uses one ownership lookup for the grant root per decision and rechecks on the next call", async () => {
    state.members.set("org-a:alice", { id: "member-a", role: "restricted" });
    state.grants.set("org-a:alice:project:project-a", { permissions: ["write"] });
    state.deployments.set("release-a", { projectId: "project-a" });
    const projects = vi.spyOn(state.repos.project, "findById");
    const deployments = vi.spyOn(state.repos.deployment, "findById");
    const release = { resourceType: "deployment", resourceId: "release-a", action: "write" } as const;
    await auth.authorize(context, release);
    expect(projects).toHaveBeenCalledOnce();
    expect(deployments).toHaveBeenCalledOnce();
    state.deployments.set("release-a", { projectId: "project-b" });
    expect(await auth.checkPermissionOnResource(context, release)).toBe(false);
    expect(projects).toHaveBeenCalledTimes(2);
    expect(deployments).toHaveBeenCalledTimes(2);
  });
  const billing = { resourceType: "billing", resourceId: "*", action: "admin" } as const;

  it.each(["admin", "member", "restricted"])("explains missing workspace billing access for a %s", async role => {
    const session = await auth.resolveScope({ ...alice, sessionKind: "cookie" }, "org-a");
    state.members.set("org-a:alice", { id: "member-a", role });
    for (const action of ["read", "admin"] as const) {
      const input = { ...billing, action };
      expect(await auth.checkPermissionOnResource(session, input)).toBe(false);
      await expect(auth.authorize(session, input)).rejects.toMatchObject({
        code: "BILLING_ACCESS_REQUIRED", statusCode: 403, message: expect.stringContaining("workspace owner"),
      });
    }
  });

  it("continues to honor owners and explicit billing grants", async () => {
    await expect(auth.authorize(context, billing)).resolves.toMatchObject({ role: "owner" });
    state.members.set("org-a:alice", { id: "member-a", role: "restricted" });
    state.grants.set("org-a:alice:billing:*", { permissions: ["admin"] });
    expect(await auth.checkPermissionOnResource(context, billing)).toBe(true);
    await expect(auth.authorize(context, billing)).resolves.toMatchObject({ role: "restricted" });
  });

  it("separates Cloud sender management from billing, server grants and credential scopes", async () => {
    const cloud = createAuthorization({ ...state, cloud: { isCanonical: () => true, isLinked: async () => false } });
    const session = await cloud.resolveScope({ ...alice, sessionKind: "cookie" }, "org-a");
    const senders = { resourceType: "mail_sender", resourceId: "*", action: "admin" } as const;
    const usage = { ...senders, action: "read" } as const;
    state.members.set("org-a:alice", { id: "member-a", role: "admin" });
    expect(await cloud.checkPermissionOnResource(session, billing)).toBe(false);
    expect(await cloud.checkPermissionOnResource(session, senders)).toBe(true);
    expect(await cloud.checkPermissionOnResource(session, usage)).toBe(true);
    expect(await cloud.checkPermissionOnResource(session, { ...senders, action: "write" })).toBe(false);
    expect(await auth.checkPermissionOnResource(session, senders)).toBe(false);
    for (const denied of [
      context,
      { ...session, source: "system" as const },
      { ...session, principalKind: "oauth" as const },
      { ...session, credential: { organizationId: "org-a", readOnly: false } },
      { ...session, tokenScope: { tokenId: "scoped" } },
    ]) expect(await cloud.checkPermissionOnResource(denied, senders)).toBe(false);
    await expect(cloud.authorize(session, senders, "org-b")).rejects.toMatchObject({ statusCode: 404 });
    state.members.set("org-a:alice", { id: "member-a", role: "member" });
    expect(await cloud.checkPermissionOnResource(session, usage)).toBe(false);
    state.members.set("org-a:alice", { id: "member-a", role: "restricted" });
    state.grants.set("org-a:alice:mail_server:*", { permissions: ["admin"] });
    expect(await cloud.checkPermissionOnResource(session, senders)).toBe(false);
    state.grants.set("org-a:alice:billing:*", { permissions: ["read"] });
    expect(await cloud.checkPermissionOnResource(session, usage)).toBe(true);
    expect(await cloud.checkPermissionOnResource(session, senders)).toBe(false);
    state.grants.set("org-a:alice:billing:*", { permissions: ["admin"] });
    expect(await cloud.checkPermissionOnResource(session, senders)).toBe(true);
    expect(await cloud.checkPermissionOnResource({ ...session, tokenScope: { tokenId: "scoped" } }, senders)).toBe(false);
  });

  it("explains a verified workspace selection but masks denials outside the session's scope", async () => {
    const hidden = { code: "NOT_FOUND", statusCode: 404 };
    const session = await auth.resolveScope({ ...alice, sessionKind: "cookie" }, "org-a");
    state.members.set("org-a:alice", { id: "member-a", role: "admin" });
    await expect(auth.authorize(session, billing, "org-b")).rejects.toMatchObject(hidden);
    await expect(auth.authorize({ ...session, scopeMode: "resource" }, billing, "org-b"))
      .rejects.toMatchObject({ code: "BILLING_ACCESS_REQUIRED" });
    await expect(auth.authorize({ ...session, scopeMode: "resource" }, billing, "org-other"))
      .rejects.toMatchObject(hidden);
    await expect(auth.authorize(session, { ...billing, resourceId: "org-a" })).rejects.toMatchObject(hidden);
    state.members.delete("org-a:alice");
    await expect(auth.authorize(session, billing)).rejects.toMatchObject(hidden);
  });

  it("keeps native and token billing denials opaque", async () => {
    state.members.set("org-a:alice", { id: "member-a", role: "admin" });
    const hidden = { code: "NOT_FOUND", statusCode: 404 };
    await expect(auth.authorize(context, billing)).rejects.toMatchObject(hidden);
    const bearer = { ...context, sessionKind: "bearer" as const };
    await expect(auth.authorize({ ...bearer, source: "system" }, billing)).rejects.toMatchObject(hidden);
    await expect(auth.authorize({ ...bearer, principalKind: "pat" }, billing)).rejects.toMatchObject(hidden);
    await expect(auth.authorize({ ...bearer, tokenScope: { tokenId: "t" } }, billing)).rejects.toMatchObject(hidden);
  });

  it("does not grant administration to an ordinary member", async () => {
    state.members.set("org-a:alice", { id: "member-a", role: "member" });
    state.servers.set("server-a", { organizationId: "org-a" });
    const input = { resourceType: "server" as const, resourceId: "server-a", action: "admin" as const };
    expect(await auth.checkPermission("alice", "org-a", input)).toBe(false);
    expect(await auth.checkPermissionOnResource(context, input)).toBe(false);
    await expect(auth.authorize(context, input)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("does not let an existing token retain administration after its owner becomes a member", async () => {
    state.servers.set("server-a", { organizationId: "org-a" });
    state.tokenGrants.set("token-a:server:server-a", { permissions: ["admin"] });
    const token = await auth.resolveScope({ ...alice, tokenScope: { tokenId: "token-a" },
      credential: { organizationId: "org-a", readOnly: false } }, "org-a");
    const input = { resourceType: "server" as const, resourceId: "server-a", action: "admin" as const };
    await expect(auth.authorize(token, input)).resolves.toBeDefined();
    state.members.set("org-a:alice", { id: "member-a", role: "member" });
    await expect(auth.authorize(token, input)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it.each(["project", "server", "mail_server", "settings", "job"] as const)(
    "keeps member read/write access separate from %s administration", async resourceType => {
      state.members.set("org-a:alice", { id: "member-a", role: "member" });
      const input = { resourceType, resourceId: "*" };
      for (const action of ["read", "write"] as const)
        expect(await auth.checkPermission("alice", "org-a", { ...input, action })).toBe(true);
      expect(await auth.checkPermission("alice", "org-a", { ...input, action: "admin" })).toBe(false);
    },
  );

  it("preserves explicitly delegated administration for a restricted user on one server", async () => {
    state.members.set("org-a:alice", { id: "member-a", role: "restricted" });
    state.servers.set("server-a", { organizationId: "org-a" });
    state.servers.set("server-other", { organizationId: "org-a" });
    state.grants.set("org-a:alice:server:server-a", { permissions: ["admin"] });
    await expect(auth.authorize(context, { resourceType: "server", resourceId: "server-a", action: "admin" })).resolves.toBeDefined();
    await expect(auth.authorize(context, { resourceType: "server", resourceId: "server-other", action: "admin" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("derives checked resources from core without widening the existing type", () => {
    expectTypeOf<CheckedResourceType>().toEqualTypeOf<ResourceType | "env_var" | "build_session">();
    expect(new Set(CHECKED_RESOURCE_TYPES).size).toBe(CHECKED_RESOURCE_TYPES.length);
    for (const type of RESOURCE_TYPES) expect(isCheckedResourceType(type)).toBe(true);
    for (const type of ["env_var", "build_session"]) {
      expect(isCheckedResourceType(type)).toBe(true);
      expect(isGrantableResourceType(type)).toBe(false);
    }
  });

  it.each(["servcie", "unknown", "constructor", "__proto__", ""])(
    "does not recognize an unknown checked resource: %s",
    (type) => expect(isCheckedResourceType(type)).toBe(false),
  );

  it("fails closed for an unknown action supplied by an untyped integration", () => {
    expect(permitsAction(["admin"], "unknown-action" as never)).toBe(false);
  });

  it.each(["owner", "admin", "member", "restricted"])(
    "rejects unknown actions at the authorization boundary for a %s",
    async (role) => {
      state.members.set("org-a:alice", { id: "member-a", role });
      state.grants.set("org-a:alice:project:project-a", { permissions: ["admin"] });
      const input = { ...writeProject(), action: "unknown-action" as never };
      await expect(auth.authorize(context, input)).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await auth.checkPermissionOnResource(context, input)).toBe(false);
      expect(await auth.checkPermission("alice", "org-a", input)).toBe(false);
    },
  );

  it("confines a fixed scope even when the same user belongs to the other organization", async () => {
    await expect(auth.authorize(context, writeProject())).resolves.toMatchObject({
      organizationId: "org-a",
    });
    await expect(auth.authorize(context, writeProject("project-b"))).rejects.toMatchObject({
      code: "NOT_FOUND",
      statusCode: 404,
    });
    await expect(auth.authorize(context, writeProject("missing"))).rejects.toMatchObject({
      code: "NOT_FOUND",
      statusCode: 404,
    });
    expect(await auth.checkPermissionOnResource(context, writeProject("project-b"))).toBe(false);
  });

  it("preserves resource-derived HTTP scope and refreshes the role without mutating the original context", async () => {
    const legacy = { ...context, scopeMode: "resource" as const };
    const result = await auth.authorize(legacy, writeProject("project-b"));
    expect(result).toMatchObject({
      organizationId: "org-b",
      role: "member",
      membershipId: "member-b",
    });
    expect(legacy).toMatchObject({
      organizationId: "org-a",
      role: "owner",
      membershipId: "member-a",
    });
    expect(Object.isFrozen(result)).toBe(true);
  });

  it("rechecks membership and grants instead of trusting a previously resolved owner role", async () => {
    state.members.set("org-a:alice", { id: "member-a", role: "restricted" });
    await expect(auth.authorize(context, writeProject())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    state.grants.set("org-a:alice:project:project-a", { permissions: ["write"] });
    await expect(auth.authorize(context, writeProject())).resolves.toMatchObject({
      role: "restricted",
    });
    state.members.delete("org-a:alice");
    await expect(auth.authorize(context, writeProject())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("keeps token grants narrower than an owner's membership and inherited by deployment children", async () => {
    state.deployments.set("deployment-a", { projectId: "project-a" });
    const token = await auth.resolveScope(
      {
        ...alice,
        tokenScope: { tokenId: "token-a" },
        credential: { organizationId: "org-a", readOnly: false },
      },
      "org-a",
    );
    await expect(auth.authorize(token, writeProject())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    state.tokenGrants.set("token-a:project:project-a", { permissions: ["write"] });
    await expect(
      auth.authorize(token, {
        resourceType: "deployment",
        resourceId: "deployment-a",
        action: "write",
      }),
    ).resolves.toMatchObject({ role: "restricted" });
    state.tokenGrants.clear();
    await expect(auth.authorize(token, writeProject())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("limits a scoped token to the member's current grants after a team role change", async () => {
    const token = await auth.resolveScope({
      ...alice,
      tokenScope: { tokenId: "token-a" },
      credential: { organizationId: "org-a", readOnly: false },
    }, "org-a");
    state.tokenGrants.set("token-a:project:project-a", { permissions: ["write"] });
    expect(await auth.checkPermissionOnResource(token, writeProject())).toBe(true);
    state.members.set("org-a:alice", { id: "member-a", role: "restricted" });
    expect(await auth.checkPermissionOnResource(token, writeProject())).toBe(false);
    state.grants.set("org-a:alice:project:project-a", { permissions: ["write"] });
    expect(await auth.checkPermissionOnResource(token, writeProject())).toBe(true);
    state.grants.clear();
    await expect(auth.authorize(token, writeProject())).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("requires both the team and the credential to allow a collection action", async () => {
    state.members.set("org-a:alice", { id: "member-a", role: "restricted" });
    const token = await auth.resolveScope({
      ...alice,
      tokenScope: { tokenId: "token-a" },
      credential: { organizationId: "org-a", readOnly: false },
    }, "org-a");
    const create = { ...writeProject("*"), projectCreate: true };
    state.tokenGrants.set("token-a:project:*", { permissions: ["create"] });
    expect(await auth.checkPermissionOnResource(token, create)).toBe(false);
    state.grants.set("org-a:alice:project:*", { permissions: ["create"] });
    expect(await auth.checkPermissionOnResource(token, create)).toBe(true);
    expect(await auth.checkPermissionOnResource(token, publishProjectPermission())).toBe(false);
    state.grants.set("org-a:alice:project:*", { permissions: ["write"] });
    expect(await auth.checkPermissionOnResource(token, create)).toBe(true);
    expect(await auth.checkPermissionOnResource(token, publishProjectPermission())).toBe(true);
    expect(await auth.checkPermissionOnResource(token, writeProject("*"))).toBe(false);
    state.tokenGrants.clear();
    expect(await auth.checkPermissionOnResource(token, create)).toBe(false);
  });

  it("pins a bound token's resource resolution even on the legacy HTTP path", async () => {
    const bound = {
      ...context,
      scopeMode: "resource" as const,
      credential: { organizationId: "org-a", readOnly: false },
    };
    await expect(auth.authorize(bound, writeProject("project-b"))).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      auth.authorize(bound, { resourceType: "settings", resourceId: "*", action: "read" }, "org-b"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("keeps create-only collection access separate from whole-organization reads", async () => {
    state.members.set("org-a:alice", { id: "member-a", role: "restricted" });
    state.grants.set("org-a:alice:project:*", { permissions: ["create"] });
    const read = { resourceType: "project" as const, resourceId: "*", action: "read" as const };
    await expect(auth.authorize(context, { ...read, scope: "list" })).resolves.toBeDefined();
    await expect(auth.authorize(context, { ...read, scope: "all" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await auth.checkPermissionOnResource(context, { ...read, scope: "all" })).toBe(false);
    await expect(auth.authorize(context, { ...read, resourceId: "project-a" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    state.grants.set("org-a:alice:project:*", { permissions: ["read"] });
    await expect(auth.authorize(context, { ...read, scope: "all" })).resolves.toBeDefined();
  });

  it("enforces read-only credentials inside an operation without HTTP middleware", async () => {
    const readonly = { ...context, credential: { organizationId: "org-a", readOnly: true } };
    await expect(auth.authorize(readonly, writeProject())).rejects.toMatchObject({
      code: "TOKEN_READ_ONLY",
      statusCode: 403,
    });
    await expect(
      auth.authorize(readonly, { ...writeProject(), action: "read" }),
    ).resolves.toBeDefined();
    expect(await auth.checkPermissionOnResource(readonly, writeProject())).toBe(false);
  });

  it("rejects expired identities, unbound scoped tokens, and invalid membership roles", async () => {
    await expect(
      auth.resolveScope(
        { ...alice, credential: { organizationId: "org-a", readOnly: false, expiresAt: 0 } },
        "org-a",
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(
      auth.resolveScope({ ...alice, tokenScope: { tokenId: "unbound" } }, "org-a"),
    ).rejects.toMatchObject({ code: "TOKEN_ORG_UNBOUND" });
    state.members.set("org-a:alice", { id: "member-a", role: "invented-role" });
    await expect(auth.authorize(context, writeProject())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("does not let a scoped token bypass an invalid persisted membership role", async () => {
    const token = await auth.resolveScope(
      {
        ...alice,
        tokenScope: { tokenId: "token-a" },
        credential: { organizationId: "org-a", readOnly: false },
      },
      "org-a",
    );
    state.tokenGrants.set("token-a:project:project-a", { permissions: ["write"] });
    state.members.set("org-a:alice", { id: "member-a", role: "invented-role" });
    await expect(auth.authorize(token, writeProject())).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await auth.checkPermissionOnResource(token, writeProject())).toBe(false);
  });

  it("only enables cloud fallback for linked noncanonical instances and directly granted project ids", async () => {
    const cloud = createAuthorization({
      ...state,
      cloud: { isCanonical: () => false, isLinked: async (org) => org === "org-a" },
    });
    state.members.set("org-a:alice", { id: "member-a", role: "restricted" });
    state.grants.set("org-a:alice:project:upstream-project", { permissions: ["write"] });
    await expect(cloud.authorize(context, writeProject("upstream-project"))).resolves.toMatchObject(
      { organizationId: "org-a" },
    );
    await expect(
      cloud.authorize(context, {
        resourceType: "deployment",
        resourceId: "upstream-child",
        action: "write",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(auth.authorize(context, writeProject("upstream-project"))).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const canonical = createAuthorization({
      ...state,
      cloud: { isCanonical: () => true, isLinked: async () => true },
    });
    await expect(
      canonical.authorize(context, writeProject("upstream-project")),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("does not share repositories or grants between constructed policy instances", async () => {
    const other = createAuthorization(authorizationFixture());
    await expect(other.authorize(context, writeProject())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(auth.authorize(context, writeProject())).resolves.toBeDefined();
  });
});
