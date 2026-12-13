import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "hono";
import { mailSendingPath } from "@repo/contracts/managed-mail";
import type { ConfigureRelayInput } from "@repo/platform/engine/modules/mail/admin/outbound-relay.service";
import { connectLinkedSending, linkedApiRelayState, prepareSetupRelay } from "../../../src/modules/managed-mail/connect-sending";

const h = vi.hoisted(() => ({
  cloud: vi.fn(),
  authorize: vi.fn(),
  ownsServer: vi.fn(),
  domain: vi.fn(),
  webmail: vi.fn(),
  state: vi.fn(),
  configure: vi.fn(),
  probe: vi.fn(),
  apiRelay: vi.fn(),
}));
vi.mock("../../../src/modules/mail/account-target", () => ({
  linkedMailRequest: async (_ctx: Context, planId?: string) =>
    Object.assign((path: string, init?: RequestInit) => h.cloud(mailSendingPath(path, planId), init), {
      identity: { apiUrl: "https://cloud.example", organizationId: "org-cloud" },
    }),
}));
vi.mock("../../../src/lib/request-context", () => ({
  getRequestContext: () => ({ organizationId: "org-local" }),
}));
vi.mock("../../../src/modules/mail/webmail/sending-settings", () => ({
  linkedWebmailSending: h.webmail,
}));
vi.mock("@repo/platform/engine/lib/provision-lock", () => ({
  createProvisionLock: () => ({ run: (work: () => unknown) => work() }),
}));
vi.mock("@repo/platform/engine/modules/mail/admin/api-relay", () => ({ mailApiRelay: h.apiRelay }));
vi.mock("@repo/platform/engine/modules/mail/admin/domains.service", () => ({
  getDomain: h.domain,
}));
vi.mock("@repo/platform/engine/lib/resource-access", () => ({ isServerInOrg: h.ownsServer }));
vi.mock("../../../src/lib/permission", () => ({ permission: { assert: h.authorize } }));
vi.mock("@repo/platform/engine/modules/mail/mail-engine", () => ({
  requireMailEngine: async () => ({ flavor: "container" }),
  mailEngineCommand: (_flavor: string, command: string) => command,
}));
vi.mock("@repo/platform/engine/lib/ssh-manager", () => ({
  sshManager: {
    withExecutor: (_id: string, fn: (exec: object) => unknown) => fn({ exec: h.probe }),
  },
}));
vi.mock("@repo/platform/engine/modules/mail/mail-state", () => ({ readState: h.state }));
vi.mock("@repo/platform/engine/lib/encryption", () => ({ decrypt: () => "smtp-secret" }));
vi.mock("@repo/platform/engine/modules/mail/admin/outbound-relay.service", () => ({
  configureOutboundRelay: h.configure,
}));
const ctx = { req: { query: () => undefined } } as unknown as Context;
beforeEach(() => {
  vi.resetAllMocks();
  h.domain.mockResolvedValue({ active: true });
  h.ownsServer.mockResolvedValue(true);
});

it.each([false, true])("reuses the installed Cloud key on retry (lost install response and readback: %s)", async lostResponse => {
  let installed: { keyId: string; apiOrigin: string } | null = null;
  let readbackUnavailable = false;
  h.cloud.mockImplementation(async (path: string) => {
    if (path === "/sending/domains/domain") return { domain: "example.net", state: "ready" };
    if (path === "/sending/keys")
      return { data: installed ? [{ id: "pat_email", domainId: "domain" }] : [] };
    if (path === "/sending/domains/domain/key")
      return { id: "pat_email", key: "opsh_send_fixture" };
    throw new Error("Unexpected request");
  });
  h.webmail.mockImplementation(async (_ctx, _server, _domain, settings) => {
    if (!settings && readbackUnavailable) {
      readbackUnavailable = false;
      throw new Error("Webmail unavailable");
    }
    if (!settings) return { sending: installed };
    expect(settings).toEqual({
      apiOrigin: "https://cloud.example",
      keyId: "pat_email",
      key: "opsh_send_fixture",
    });
    installed = { keyId: settings.keyId, apiOrigin: settings.apiOrigin };
    if (lostResponse) {
      readbackUnavailable = true;
      throw new Error("Install acknowledgement lost");
    }
    return { configured: true };
  });
  if (lostResponse) {
    await expect(connectLinkedSending(ctx, "vps", "domain")).rejects.toThrow("Webmail unavailable");
    expect(h.cloud).not.toHaveBeenCalledWith("/sending/keys/pat_email", { method: "DELETE" });
  }
  for (let i = 0; i < 2; i++)
    expect(await connectLinkedSending(ctx, "vps", "domain")).toEqual({ configured: true });
  expect(h.cloud.mock.calls.filter(([path]) => path.endsWith("/key"))).toHaveLength(1);
  expect(h.configure).not.toHaveBeenCalled();
});

it("enables Postfix without webmail, retains previously enabled domains and reuses the SMTP credential", async () => {
  let saved:
    | (Omit<ConfigureRelayInput, "password"> & { passwordEncrypted: string; enabled: true })
    | undefined;
  h.state.mockImplementation(async () => ({ outboundRelay: saved }));
  h.configure.mockImplementation(async (_exec, { password, ...input }) => {
    expect(password).toBe("smtp-secret");
    saved = { ...input, enabled: true, passwordEncrypted: "cipher" };
  });
  h.cloud.mockImplementation(async (path: string, init: RequestInit) => {
    const domain = path.split("/")[3];
    if (path.endsWith("/smtp-key")) {
      const { installation, installedId } = JSON.parse(String(init.body));
      expect(installation).toMatch(/^[a-f0-9]{64}$/);
      return {
        id: "smtp-id",
        namespace: "tenant",
        ...(installedId ? {} : { secret: "smtp-secret" }),
      };
    }
    return { domain: domain + ".test", state: "ready" };
  });
  for (const domain of ["one", "two", "two"])
    await connectLinkedSending(ctx, "vps", domain, "smtp");
  expect(saved).toMatchObject({
    domains: ["one.test", "two.test"],
    scope: "selected",
    host: "smtp.oblien.com",
    port: 587,
  });
  expect(h.configure).toHaveBeenCalledTimes(2);
  expect(h.webmail).not.toHaveBeenCalled();
});

it("leaves an existing custom relay alone and requires a local verified domain", async () => {
  h.cloud.mockResolvedValue({ domain: "example.net", state: "ready" });
  h.state.mockResolvedValue({ outboundRelay: { enabled: true, provider: "custom" } });
  await expect(connectLinkedSending(ctx, "vps", "domain", "smtp")).rejects.toThrow(
    "current SMTP relay",
  );
  h.domain.mockResolvedValue({ active: false });
  await expect(connectLinkedSending(ctx, "vps", "domain", "smtp")).rejects.toThrow("sender domain");
  expect(h.configure).not.toHaveBeenCalled();
  expect(h.cloud.mock.calls.every(([path]) => path === "/sending/domains/domain")).toBe(true);
});

it("checks authenticated STARTTLS availability from the selected mail server before issuing any SMTP credential", async () => {
  h.cloud.mockResolvedValue({ domain: "example.net", state: "ready" });
  h.state.mockResolvedValue({});
  h.probe.mockRejectedValue(new Error("unreachable"));
  await expect(connectLinkedSending(ctx, "vps", "domain", "smtp")).rejects.toThrow(
    "could not connect securely",
  );
  expect(h.probe).toHaveBeenCalledWith(
    expect.stringContaining("starttls(context=ssl.create_default_context())"),
    expect.any(Object),
  );
  expect(h.cloud).toHaveBeenCalledTimes(1);
  expect(h.configure).not.toHaveBeenCalled();
});

it("manages a linked Postfix API relay independently of webmail and revokes its key on disconnect", async () => {
  let keyId: string | null = null;
  h.cloud.mockImplementation(async (path, options) => {
    if (path === "/sending/domains/domain") return { domain: "example.net", state: "ready" };
    if (path === "/sending/keys") return { data: keyId ? [{ id: keyId, domainId: "domain" }] : [] };
    if (path === "/sending/domains/domain/key") return { id: "pat_relay", key: "opsh_send_test" };
    if (path === "/sending/keys/pat_relay" && options.method === "DELETE") return { revoked: true };
    throw new Error("Unexpected operation");
  });
  h.apiRelay.mockImplementation(async (server, domain, authority, change) => {
    expect([server, domain, authority]).toEqual(["vps", "example.net", {
      apiOrigin: "https://cloud.example", namespace: expect.stringMatching(/^openship-mail-[a-f0-9]{32}$/),
    }]);
    if (change === "remove") keyId = null;
    else if (change) {
      expect(change).toEqual({ keyId: "pat_relay", key: "opsh_send_test" });
      keyId = change.keyId;
    }
    return keyId ? { keyId, binding: "fixture" } : null;
  });
  for (let i = 0; i < 2; i++) await connectLinkedSending(ctx, "vps", "domain", "api-relay");
  expect(h.cloud.mock.calls.filter(([path]) => path.endsWith("/key"))).toHaveLength(1);
  expect(await linkedApiRelayState(ctx, "vps", "domain", false)).toEqual({ keyId: "pat_relay" });
  expect(await linkedApiRelayState(ctx, "vps", "domain", true)).toEqual({ keyId: null });
  expect(h.cloud).toHaveBeenCalledWith("/sending/keys/pat_relay", { method: "DELETE" });
  expect(h.configure).not.toHaveBeenCalled();
  expect(h.webmail).not.toHaveBeenCalled();
});

it("pins a local server's relay installation and revocation to the selected Cloud plan", async () => {
  const plan = "managed-mail-business";
  const scoped = { req: { query: () => plan } } as unknown as Context;
  let installed: { keyId: string } | null = null;
  h.apiRelay.mockImplementation(async (_server, _domain, _authority, change) => {
    if (change === "remove") installed = null;
    else if (change) installed = { keyId: change.keyId };
    return installed;
  });
  h.cloud.mockImplementation(async (path, init) => {
    const url = new URL(path, "https://cloud.test");
    expect(url.searchParams.get("serviceId")).toBe(plan);
    if (url.pathname === "/sending/domains/sender") return { domain: "customer.test", state: "ready" };
    if (url.pathname === "/sending/keys") return { data: [] };
    if (url.pathname === "/sending/domains/sender/key") return { id: "pat_relay", key: "test-only" };
    if (url.pathname === "/sending/keys/pat_relay" && init?.method === "DELETE") return { revoked: true };
    throw new Error("Unexpected linked operation");
  });
  await connectLinkedSending(scoped, "local-vps", "sender", "api-relay");
  expect(await linkedApiRelayState(scoped, "local-vps", "sender", false)).toEqual({ keyId: "pat_relay" });
  expect(await linkedApiRelayState(scoped, "local-vps", "sender", true)).toEqual({ keyId: null });
});

describe("installer-managed API relay", () => {
  const sender = { domain: "example.net", state: "ready" };
  const prepare = () => prepareSetupRelay(ctx, "vps", "example.net", { senderId: "sender", serviceId: "managed-mail-selected" });
  beforeEach(() => {
    h.cloud.mockImplementation(async (path, init) => {
      const url = new URL(path, "https://cloud.test");
      expect(url.searchParams.get("serviceId")).toBe("managed-mail-selected");
      if (url.pathname === "/sending/domains/sender") return sender;
      if (url.pathname === "/sending/keys") return { data: [] };
      if (url.pathname === "/sending/domains/sender/key" && init.method === "POST") return { id: "new", key: "private" };
      if (url.pathname === "/sending/keys/new" && init.method === "DELETE") return { revoked: true };
      throw new Error("Unexpected Cloud call");
    });
  });

  it("checks both administrators and the domain before installation, then issues the key only on completion", async () => {
    const install = await prepare();
    expect(h.authorize).toHaveBeenCalledWith(expect.anything(), { resourceType: "billing", resourceId: "*", action: "admin" });
    expect(h.authorize).toHaveBeenCalledWith(expect.anything(), { resourceType: "mail_server", resourceId: "vps", action: "admin" });
    expect(h.cloud).toHaveBeenCalledOnce();
    expect(h.apiRelay).not.toHaveBeenCalled();
    h.apiRelay.mockResolvedValueOnce(null).mockResolvedValueOnce({ keyId: "new" });
    expect(await install()).toEqual({ configured: true });
    expect(h.apiRelay).toHaveBeenLastCalledWith("vps", "example.net", expect.anything(), { keyId: "new", key: "private" });
  });

  it.each([{ ...sender, domain: "other.net" }, { ...sender, disabled: true }, { ...sender, state: "pending_dns" }])(
    "rejects a mismatched or inactive sender on the final check", async (changed) => {
      const install = await prepare();
      h.cloud.mockResolvedValueOnce(changed);
      await expect(install()).rejects.toThrow("Verify");
      expect(h.cloud).toHaveBeenCalledTimes(2);
      expect(h.apiRelay).not.toHaveBeenCalled();
    });

  it("does not access Cloud if the server administrator check fails", async () => {
    h.authorize.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"));
    await expect(prepare()).rejects.toThrow("denied");
    expect(h.cloud).not.toHaveBeenCalled();
  });

  it("rechecks permissions and server ownership before creating credentials", async () => {
    const install = await prepare();
    h.authorize.mockRejectedValueOnce(new Error("lost billing access"));
    await expect(install()).rejects.toThrow("lost billing access");
    h.ownsServer.mockResolvedValueOnce(false);
    await expect(install()).rejects.toThrow("Mail server not found");
    expect(h.cloud).toHaveBeenCalledOnce();
    expect(h.apiRelay).not.toHaveBeenCalled();
  });

  it("revokes a newly issued key if the server confirms it was not installed", async () => {
    const install = await prepare();
    h.apiRelay.mockResolvedValue(null);
    await expect(install()).rejects.toThrow("Could not confirm");
    expect(h.cloud).toHaveBeenLastCalledWith("/sending/keys/new?serviceId=managed-mail-selected", { method: "DELETE" });
  });
});
