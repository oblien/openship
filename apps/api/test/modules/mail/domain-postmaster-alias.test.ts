import "./_setup-env";
import { Hono } from "hono";
import { beforeEach, expect, it, vi } from "vitest";
import { seedOwner, seedServer } from "../jobs/_harness";
import { seedScopedToken } from "../audit/_harness";
import { handleApiError } from "../../../src/middleware/error-handler";
import { mailAccountRoutes } from "../../../src/modules/mail/accounts.routes";
import { runVmailSql, vmail } from "./_vmail";

const { createMailbox, recordDomainDns, provisionDomainDkim } = vi.hoisted(() => ({
  createMailbox: vi.fn(), recordDomainDns: vi.fn(), provisionDomainDkim: vi.fn(),
}));
vi.mock("@repo/platform/engine/modules/mail/mail-engine", async original => ({
  ...(await original<object>()),
  runMailSql: (_server: string, sql: string) => runVmailSql(sql),
}));
vi.mock("@repo/platform/engine/lib/ssh-manager", () => ({
  sshManager: { withExecutor: (_server: string, run: (exec: object) => unknown) => run({}) },
}));
vi.mock("@repo/platform/engine/modules/mail/mail-state", async original => ({
  ...(await original<object>()), readState: async () => ({ domain: "host.test" }),
}));
vi.mock("@repo/platform/engine/modules/mail/mail.service", async original => ({
  ...(await original<object>()), provisionDomainDkim,
}));
vi.mock("@repo/platform/engine/modules/mail/admin/domain-dns.service", async original => ({
  ...(await original<object>()), recordDomainDns,
}));
vi.mock("@repo/platform/engine/modules/mail/admin/mailboxes.service", async original => ({
  ...(await original<object>()), createMailbox,
}));

const app = new Hono().onError(handleApiError).route("/api/mail", mailAccountRoutes);
async function add(body: object) {
  const owner = await seedOwner({ instanceAdmin: true });
  const server = await seedServer(owner.orgId);
  const token = await seedScopedToken(owner, [{ resourceType: "mail_server", resourceId: server, permissions: ["write"] }]);
  return app.request(`/api/mail/admin/${server}/domains`, {
    method: "POST",
    headers: { ...token.auth, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
beforeEach(() => { vi.clearAllMocks(); });

it("creates a mailbox and records its password by default", async () => {
  expect((await add({ domain: "default.test" })).status).toBe(201);
  expect(createMailbox).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    localPart: "postmaster", domain: "default.test",
  }), undefined);
  const { password } = createMailbox.mock.calls[0]![1];
  expect(password).toBeTruthy();
  expect(recordDomainDns).toHaveBeenCalledWith(expect.anything(), "default.test", expect.anything(), password);
});

it("creates a forwarding address with the domain, without provisioning a mailbox", async () => {
  const res = await add({ domain: "Example.Test", postmasterAlias: " Admin@Other.test " });
  expect(res.status).toBe(201);
  expect(await res.json()).toMatchObject({ domain: { domain: "example.test", aliases: 1, mailboxes: 0 } });
  expect((await vmail.query("SELECT address, forwarding, dest_domain, is_alias FROM forwardings WHERE domain='example.test'")).rows).toEqual([
    { address: "postmaster@example.test", forwarding: "admin@other.test", dest_domain: "other.test", is_alias: 1 },
  ]);
  expect(createMailbox).not.toHaveBeenCalled();
  expect(recordDomainDns).toHaveBeenCalledWith(expect.anything(), "example.test", expect.anything(), undefined);
});

it("respects disabled postmaster provisioning on a private engine", async () => {
  const res = await add({ domain: "managed.test", createPostmaster: false, postmasterAlias: "admin@other.test" });
  expect(res.status).toBe(201);
  expect(createMailbox).not.toHaveBeenCalled();
  expect((await vmail.query("SELECT address FROM forwardings WHERE domain='managed.test'")).rows).toEqual([]);
});

it.each(["invalid", "admin@bad..test", " Postmaster@BAD.test "])("rejects %s before provisioning", async postmasterAlias => {
  expect((await add({ domain: "Bad.Test", postmasterAlias })).status).toBe(400);
  expect((await vmail.query("SELECT domain FROM domain WHERE domain='bad.test'")).rows).toEqual([]);
  expect(provisionDomainDkim).not.toHaveBeenCalled();
});

it("rolls back a new domain if forwarding fails, so the same request can be retried", async () => {
  const input = { domain: "retry.test", postmasterAlias: "admin@other.test" };
  await vmail.exec("ALTER TABLE forwardings ADD CONSTRAINT fixture CHECK (domain <> 'retry.test')");
  try {
    expect((await add(input)).status).toBe(500);
    expect((await vmail.query("SELECT domain FROM domain WHERE domain='retry.test'")).rows).toEqual([]);
    expect(provisionDomainDkim).not.toHaveBeenCalled();
  } finally {
    await vmail.exec("ALTER TABLE forwardings DROP CONSTRAINT fixture");
  }
  expect((await add(input)).status).toBe(201);
});
