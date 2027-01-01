import { Hono } from "hono";
import { beforeEach, expect, it, vi } from "vitest";

const recordAsync = vi.hoisted(() => vi.fn());
const assertPermission = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../src/lib/permission", async () => ({
  permission: { assert: assertPermission },
  ORG_SINGLETON_RESOURCES: new Set<string>(),
  isCheckedResourceType: (await import("@repo/platform")).isCheckedResourceType,
}));
vi.mock("@repo/db", () => ({ repos: {} }));
vi.mock("@repo/platform/engine/lib/audit-emitter", () => ({ audit: { recordAsync } }));
vi.mock("@repo/platform/engine/modules/github/github-access", () => ({
  canUseGitHubRepo: async () => false,
  checkSourceTier: async () => ({ ok: false, readPaths: [] }),
}));

vi.mock("../../src/lib/cloud/resource-router", () => ({ cloudResourceRouter: () => null }));
vi.mock("../../src/middleware/auth", () => ({
  authMiddleware: (_c: unknown, next: () => Promise<void>) => next(),
}));
vi.mock("../../src/lib/rate-limit", () => ({
  rateLimit: async () => ({ allowed: true, remaining: 99, resetMs: 60_000 }),
}));
vi.mock("../../src/lib/instance-authorization", () => ({
  instanceAuthorization: { allows: async () => false },
}));

const { secureRouter } = await import("../../src/lib/secure-router");
const router = (app: Hono) => secureRouter(app, { module: "test" });
const { internalSourceHeader, internalClientHeader } = await import("../../src/lib/call-source");
const { recordToolCall } = await import("../../src/modules/mcp/mcp-audit");
const { handleApiError } = await import("../../src/middleware/error-handler");
const { ForbiddenError } = await import("@repo/core");
beforeEach(() => {
  recordAsync.mockClear();
  assertPermission.mockReset();
  assertPermission.mockImplementation(async () => {});
});

// Exercise the same middleware order that secureRouter uses in production.
it.each([
  ["pat", "rest", "project:read", 200, "project:read"],
  ["pat", "rest", "project:list", 200, "project:list"],
  ["cookie", "rest", "project:read", 200, null],
  ["pat", "rest", "project:write", 200, "project:write"],
  ["pat", "rest", "audit:read", 200, null],
  ["pat", "rest", "project:read", 404, "api.request"],
  ["oauth", "rest", "project:write", 500, "api.request"],
  ["pat", "operation", "project:read", 500, "api.request"],
  ["pat", "operation", "project:read", 200, null],
  ["oauth", "rest", "project:read", 200, "project:read"],
  ["pat", "forged", "project:read", 200, "project:read"],
  ["pat", "mcp", "project:read", 200, "mcp.tool_called"],
  ["pat", "mcp", "project:list", 200, "mcp.tool_called"],
  ["oauth", "mcp", "project:read", 200, "mcp.tool_called"],
  ["oauth", "mcp", "project:list", 200, "mcp.tool_called"],
  ["pat", "mcp", "audit:read", 200, "mcp.tool_called"],
  ["pat", "mcp", "project:read", 403, "mcp.tool_called"],
  ["pat", "mcp", "project:write", 200, "project:write"],
  ["pat", "mcp", "project:write", 403, "mcp.tool_called"],
] as const)("%s %s %s (HTTP %i)", async (kind, channel, tag, status, eventType) => {
  const [root, action] = tag.split(":");
  const sessionId = kind === "cookie" ? "session-1" : `${kind}:client-1`;
  const handled = channel === "operation";
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set(
      "ctx" as never,
      {
        userId: "user-1",
        organizationId: "org-1",
        sessionId,
        sessionKind: kind === "cookie" ? "cookie" : "bearer",
        principalKind: kind === "cookie" ? null : kind,
      } as never,
    );
    c.set("scopedOrganizationId" as never, "org-1" as never);
    await next();
  });
  const method = action === "write" ? "POST" : "GET";
  router(app)[action === "write" ? "post" : "get"]("/:id", { tag, auditHandledByOperation: handled }, (c) => {
    if (handled) c.set("operationAuditRecorded" as never, true as never);
    return c.json({}, status);
  });
  const headers =
    channel === "mcp"
      ? { ...internalSourceHeader("mcp"), ...internalClientHeader(sessionId) }
      : channel === "forged"
        ? { "x-openship-call-source": "mcp.forged" }
        : {};
  const response = await app.request("/project-1", { method, headers });
  expect(response.status).toBe(status);
  if (channel === "mcp")
    recordToolCall(
      {
        organizationId: "org-1",
        userId: "user-1",
        clientId: sessionId,
        tokenId: "token-1",
        ipAddress: null,
        userAgent: null,
      },
      { tool: "test_tool", method, path: "/api/projects/:id", action, status, ok: response.ok },
    );

  expect(recordAsync).toHaveBeenCalledTimes(eventType ? 1 : 0);
  if (eventType)
    expect(recordAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceClientId: sessionId,
        source: channel === "mcp" || kind === "oauth" ? "mcp" : "api",
      }),
      expect.objectContaining({
        eventType,
        resourceType: eventType === "mcp.tool_called" ? "mcp_client" : root,
        resourceId:
          eventType === "mcp.tool_called" ? "token-1" : action === "list" ? "*" : "project-1",
      }),
    );
});

// A refusal by the permission check throws before the handler runs. The row
// goes to the token's own organization, not to the one the request names.
it.each([
  ["pat", false, "api.request"],
  ["oauth", false, "api.request"],
  ["cookie", false, null],
  ["pat", true, "api.request"],
] as const)("%s refusal (instance guard %s)", async (kind, instanceAdmin, eventType) => {
  assertPermission.mockRejectedValue(new ForbiddenError("Not allowed"));
  const sessionId = kind === "cookie" ? "session-1" : `${kind}:client-1`;
  const app = new Hono();
  app.onError(handleApiError);
  app.use("*", async (c, next) => {
    c.set(
      "ctx" as never,
      {
        userId: "user-1",
        organizationId: "org-1",
        sessionId,
        sessionKind: kind === "cookie" ? "cookie" : "bearer",
        principalKind: kind === "cookie" ? null : kind,
      } as never,
    );
    await next();
  });
  router(app).get("/:id", { tag: "project:read", instanceAdmin }, (c) => c.json({}));

  const response = await app.request("/project-1", { headers: { "X-Organization-Id": "org-2" } });

  expect(response.status).toBe(403);
  expect(assertPermission).toHaveBeenCalledTimes(instanceAdmin ? 0 : 1);
  expect(recordAsync).toHaveBeenCalledTimes(eventType ? 1 : 0);
  if (eventType)
    expect(recordAsync).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: "org-1", sourceClientId: sessionId }),
      expect.objectContaining({
        eventType,
        resourceType: "project",
        after: { route: "/:id", method: "GET", status: 403 },
      }),
    );
});

// The permission middleware answers a request it can't scope itself.
it("PAT call the permission middleware answers itself", async () => {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set(
      "ctx" as never,
      {
        userId: "user-1",
        organizationId: "org-1",
        sessionId: "pat:client-1",
        sessionKind: "bearer",
        principalKind: "pat",
      } as never,
    );
    await next();
  });
  router(app).get("/", { tag: "deployment:list", collectionProject: "query" }, (c) =>
    c.json([]),
  );

  const response = await app.request("/");

  expect(response.status).toBe(400);
  expect(recordAsync).toHaveBeenCalledWith(
    expect.objectContaining({ organizationId: "org-1" }),
    expect.objectContaining({
      eventType: "api.request",
      after: { route: "/", method: "GET", status: 400 },
    }),
  );
});
