import "../mail/_setup-env";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { engineResponse, type MailTarget } from "@repo/platform/engine/modules/managed-mail/engine-client";

const transport = vi.fn<typeof fetch>();
const access = vi.fn<NonNullable<MailTarget["ensureInstallerAccess"]>>();
const engine: MailTarget = {
  origin: "https://installer.test", token: "operator", serverId: "server", hostname: "mail.example.test",
  placement: "dedicated", prepare: true, webmailUrl: null, dedicatedServiceId: "service", providerVmId: "vm",
  ensureInstallerAccess: access,
};
const path = "/admin/server/stats";
const disconnected = () => Response.json({ code: "MAIL_SSH_DISCONNECTED" }, { status: 500 });
const unavailable = { statusCode: 502, message: "Your mail engine could not complete this operation." };

beforeEach(() => {
  access.mockReset().mockResolvedValue("current");
  vi.stubGlobal("fetch", transport.mockReset());
});
afterEach(() => vi.unstubAllGlobals());

it.each(["SSH connection lost", "SSH connection lost: read ECONNRESET",
  "Server is unreachable — cooling down after repeated failures, retry in ~13s."])(
  "supports older installers reporting %s", async error => {
    transport.mockResolvedValueOnce(Response.json({ error }, { status: 500 })).mockResolvedValueOnce(Response.json({}));
    access.mockResolvedValueOnce("first").mockResolvedValueOnce("replacement");
    expect((await engineResponse(engine, path)).ok).toBe(true);
    const signal = transport.mock.calls[0]![1]!.signal;
    expect(access).toHaveBeenLastCalledWith(signal, "first");
    expect(transport.mock.calls[1]![1]!.signal).toBe(signal);
  },
);

it.each([
  { error: "A database error" },
  { code: "UNRELATED", error: "SSH connection lost" },
  { error: "SSH connection lost: " + "x".repeat(20_000) },
  "SSH connection lost",
])("keeps unrelated or unreadable errors private without renewing", async body => {
  transport.mockResolvedValueOnce(typeof body === "string" ? new Response(body, { status: 500 }) : Response.json(body, { status: 500 }));
  await expect(engineResponse(engine, path)).rejects.toMatchObject(unavailable);
  expect(access).toHaveBeenCalledOnce();
  expect(transport).toHaveBeenCalledOnce();
});

it("never uses dedicated installer credentials for a tenant or a shared worker", async () => {
  transport.mockImplementation(async () => disconnected());
  const tenant = { ...engine, tenant: "tenant", serviceId: "shared", createVerifiedDomain: vi.fn() };
  await expect(engineResponse(tenant, path)).rejects.toMatchObject(unavailable);
  await expect(engineResponse({ ...engine, placement: "standard", shared: true }, path)).rejects.toMatchObject(unavailable);
  expect(access).not.toHaveBeenCalled();
  expect(transport).toHaveBeenCalledTimes(2);
});

it.each(["POST", "PUT", "PATCH", "DELETE"])("repairs access without replaying %s", async method => {
  transport.mockResolvedValueOnce(disconnected());
  await expect(engineResponse(engine, path, method, {})).rejects.toMatchObject(unavailable);
  expect(access).toHaveBeenCalledTimes(2);
  expect(transport).toHaveBeenCalledOnce();
});

it("retries a disconnected read only once when the gateway returns the current ticket", async () => {
  transport.mockImplementation(async () => disconnected());
  await expect(engineResponse(engine, path)).rejects.toMatchObject(unavailable);
  expect(access).toHaveBeenCalledTimes(2);
  expect(transport).toHaveBeenCalledTimes(2);
});

it("respects an active cooldown when the gateway returns the same ticket", async () => {
  transport.mockResolvedValueOnce(Response.json({ code: "MAIL_SSH_COOLDOWN" }, { status: 500 }));
  await expect(engineResponse(engine, path)).rejects.toMatchObject(unavailable);
  expect(access).toHaveBeenCalledTimes(2);
  expect(transport).toHaveBeenCalledOnce();
});

it.each(["preflight", "error response", "reconnect"])("bounds %s by the original deadline", async phase => {
  if (phase === "error response") {
    transport.mockResolvedValueOnce(new Response(new ReadableStream(), { status: 500 }));
  } else {
    if (phase === "reconnect") access.mockResolvedValueOnce("first");
    access.mockImplementationOnce(() => new Promise<never>(() => {}));
    transport.mockResolvedValueOnce(disconnected());
  }
  await expect(engineResponse(engine, path, "GET", undefined, 25)).rejects.toMatchObject({
    statusCode: 503, code: "MAIL_ENGINE_UNAVAILABLE",
  });
  expect(transport).toHaveBeenCalledTimes(phase === "preflight" ? 0 : 1);
}, 2_000);
