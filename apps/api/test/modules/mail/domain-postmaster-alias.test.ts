import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

/** Issue #818: postmaster@ can be a forwarding alias instead of its own mailbox. */
const h = vi.hoisted(() => ({ createDomain: vi.fn(), createAlias: vi.fn() }));
vi.mock("../../../src/lib/permission", () => ({
  permission: { assert: async () => undefined },
  checkPermissionOnResource: async () => true,
}));
vi.mock("../../../src/lib/request-context", () => ({
  getRequestContext: () => ({ organizationId: "org-mail", userId: "mail-admin" }),
}));
vi.mock("../../../src/lib/controller-helpers", () => ({
  assertNotCloud: () => undefined,
  isServerInOrg: async () => true,
  param: (c: any, name: string) => c.req.param(name),
}));
vi.mock("@repo/platform/engine/modules/mail/admin/domains.service", async (actual) => ({
  ...(await actual<object>()),
  createDomain: h.createDomain,
}));
vi.mock("../../../src/modules/mail/admin/aliases.service", async (actual) => ({
  ...(await actual<object>()),
  createAlias: h.createAlias,
}));
import { createDomainHandler } from "../../../src/modules/mail/admin/admin.controller";

const app = new Hono().post("/:serverId/domains", createDomainHandler);
const add = (body: unknown) =>
  app.request("/srv-mail/domains", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
  h.createDomain.mockImplementation(async (_server, input) => ({ row: { domain: input.domain } }));
  h.createAlias.mockResolvedValue({});
});

describe("postmaster alias on domain create", () => {
  it("keeps managed tenant postmaster creation separate from self-hosted forwarding", async () => {
    const tenant = `openship-mail-${"a".repeat(32)}`;
    const worker = new Hono().post("/:serverId/:mailTenant/domains", createDomainHandler);
    const res = await worker.request(`/srv-mail/${tenant}/domains`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ domain: "acme.test", postmasterAlias: "admin@example.com" }),
    });
    expect(res.status).toBe(201);
    expect(h.createDomain).toHaveBeenCalledWith("srv-mail", expect.objectContaining({ createPostmaster: true }), tenant);
    expect(h.createAlias).not.toHaveBeenCalled();
  });

  it("creates the postmaster mailbox by default", async () => {
    expect((await add({ domain: "acme.test" })).status).toBe(201);
    expect(h.createDomain.mock.calls[0][1].createPostmaster).toBe(true);
    expect(h.createAlias).not.toHaveBeenCalled();
  });

  it("forwards postmaster@ and skips the mailbox when an alias target is given", async () => {
    const res = await add({ domain: "acme.test", postmasterAlias: " Admin@Example.com " });
    expect(res.status).toBe(201);
    expect(h.createDomain.mock.calls[0][1].createPostmaster).toBe(false);
    expect(h.createAlias).toHaveBeenCalledWith("srv-mail", {
      domain: "acme.test",
      localPart: "postmaster",
      isCatchAll: false,
      destination: "admin@example.com",
    });
  });

  it.each(["not-an-email", "postmaster@acme.test"])(
    "rejects %s before the domain is created",
    async (postmasterAlias) => {
      expect((await add({ domain: "Acme.test", postmasterAlias })).status).toBe(400);
      expect(h.createDomain).not.toHaveBeenCalled();
    },
  );

  it("keeps the domain and warns when the alias cannot be created", async () => {
    h.createAlias.mockRejectedValue(new Error("db down"));
    const res = await add({ domain: "acme.test", postmasterAlias: "admin@example.com" });
    expect(res.status).toBe(201);
    expect((await res.json()).dnsWarning).toContain("postmaster@acme.test could not be forwarded");
  });
});
