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

const { requirePermission } = await import("../../src/lib/route-permission");
const { internalSourceHeader, internalClientHeader } = await import("../../src/lib/call-source");
const { recordToolCall } = await import("../../src/modules/mcp/mcp-audit");
const { handleApiError } = await import("../../src/middleware/error-handler");
const { ForbiddenError } = await import("@repo/core");
beforeEach(() => {
  recordAsync.mockClear();
  assertPermission.mockReset();
  assertPermission.mockImplementation(async () => {});
});

// Exercise both emitters through a real HTTP request; only auth and storage are stubbed.
it.each([
  ["pat", "rest", "project:read", 200, "project:read"],
  ["pat", "rest", "project:list", 200, "project:list"],
  ["cookie", "rest", "project:read", 200, null],
  ["pat", "rest", "project:write", 200, "project:write"],
  ["pat", "rest", "audit:read", 200, null],
  ["pat", "rest", "project:read", 404, "api.request"],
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
  app.on(method, "/:id", requirePermission({ tag, auditHandledByOperation: handled }), (c) => {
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
  ["pat", "api.request"],
  ["oauth", "api.request"],
  ["cookie", null],
] as const)("%s call refused by the permission check", async (kind, eventType) => {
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
  app.get("/:id", requirePermission({ tag: "project:read" }), (c) => c.json({}));

  const response = await app.request("/project-1", { headers: { "X-Organization-Id": "org-2" } });

  expect(response.status).toBe(403);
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
  app.get("/", requirePermission({ tag: "deployment:list", collectionProject: "query" }), (c) =>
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
