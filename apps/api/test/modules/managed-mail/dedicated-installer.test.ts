import "../jobs/_env";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import { repos } from "@repo/db";
import { SshCooldownError, SshDisconnectedError } from "@repo/adapters";
import { sshManager } from "@repo/platform/engine/lib/ssh-manager";
import { env } from "@repo/platform/engine/config/env";
import { hashPatToken } from "@repo/platform/engine/lib/pat";
import { MAIL_DEDICATED_VM_HEADER, MAIL_SERVICE_HEADER } from "@repo/contracts/managed-mail";
import { serverManagementRoutes } from "../../../src/modules/system/server-management.routes";
import { serverResourceRoutes } from "../../../src/modules/system/server-resource.routes";
import { mailRoutes } from "../../../src/modules/mail/mail.routes";
import { mailAccountRoutes } from "../../../src/modules/mail/accounts.routes";
import { handleApiError } from "../../../src/middleware/error-handler";
import { seedScopedToken } from "../audit/_harness";
import { seedOwner, seedServer } from "../jobs/_harness";

const io = vi.hoisted(() => ({ login: vi.fn(), relay: vi.fn() }));
vi.mock("@repo/platform/engine/lib/customer-ssh", () => ({ verifyCustomerSshConnection: io.login }));
vi.mock("@repo/platform/engine/modules/mail/admin/api-relay", () => ({ mailApiRelay: io.relay, mailApiRelayAvailable: async () => true }));
const previous = env.OPENSHIP_MAIL_DEDICATED_PROVISIONER_TOKEN_ID;
afterEach(() => { env.OPENSHIP_MAIL_DEDICATED_PROVISIONER_TOKEN_ID = previous; vi.clearAllMocks(); });

it("reports typed SSH failures to the dedicated client without exposing command or transport details", async () => {
  const owner = await seedOwner({ instanceAdmin: true });
  const server = await seedServer(owner.orgId);
  const operator = await seedScopedToken(owner, [{ resourceType: "mail_server", resourceId: server, permissions: ["read"] }]);
  const app = new Hono().onError(handleApiError).route("/api/mail", mailRoutes).route("/api/mail", mailAccountRoutes);
  const headers = { ...operator.auth, [MAIL_DEDICATED_VM_HEADER]: "vm", [MAIL_SERVICE_HEADER]: "managed-mail-test" };
  const stats = "/api/mail/admin/" + server + "/stats";
  const executor = vi.spyOn(sshManager, "withExecutor");
  try {
    executor.mockRejectedValueOnce(new SshDisconnectedError("private transport detail"));
    const lost = await app.request(stats, { headers });
    expect(lost.status).toBe(500);
    expect(await lost.json()).toEqual({ code: "MAIL_SSH_DISCONNECTED", error: "The mail server could not complete this operation." });
    executor.mockRejectedValueOnce(new SshCooldownError(13_000));
    const status = await app.request("/api/mail/status?serverId=" + server, { headers });
    expect(status.status).toBe(503);
    expect(await status.json()).toMatchObject({ code: "MAIL_SSH_COOLDOWN" });
    executor.mockRejectedValueOnce(new Error("SSH connection lost"));
    expect(await (await app.request(stats, { headers })).json()).toMatchObject({ code: "MAIL_INSTALLER_ERROR" });
  } finally {
    executor.mockRestore();
  }
});

it("enrolls verified VM leases and confines installer access to the matching org, plan, VM and fleet credential", async () => {
  const owner = await seedOwner({ instanceAdmin: true });
  const grants = [{ resourceType: "server", resourceId: "*", permissions: ["write"] },
    { resourceType: "mail_server", resourceId: "*", permissions: ["admin"] }];
  const operator = await seedScopedToken(owner, grants);
  const unrelated = await seedScopedToken(owner, grants);
  const foreign = await seedScopedToken(await seedOwner(), grants);
  const issuer = (await repos.personalAccessToken.findActiveByHash(hashPatToken(operator.token)))!;
  env.OPENSHIP_MAIL_DEDICATED_PROVISIONER_TOKEN_ID = issuer.id;
  const app = new Hono().onError(handleApiError).route("/api/system", serverManagementRoutes)
    .route("/api/system", serverResourceRoutes).route("/api/mail", mailRoutes);
  const fingerprint = "SHA256:" + "a".repeat(43);
  io.login.mockResolvedValue({ hostKey: fingerprint });
  const registration = (suffix: string) => ({ name: "managed-mail-" + suffix, sshHost: "gateway.example.test",
    sshUser: "vm-" + suffix, sshPort: 22, sshAuthMethod: "password", sshPassword: "provider-test-ticket", sshHostFingerprint: fingerprint });
  async function enroll(suffix: string, auth = operator.auth, id?: string) {
    const response = await app.request("/api/system/servers" + (id ? "/" + id : ""), { method: id ? "PATCH" : "POST",
      headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(registration(suffix)) });
    expect(response.status, await response.clone().text()).toBe(id ? 200 : 201);
    const server = await response.json();
    expect(server).not.toHaveProperty("mailInstallerBinding");
    return server.id as string;
  }
  const domain = "inbox.example.test";
  const readRelay = (id: string, suffix: string, auth = operator.auth, vm = "vm-" + suffix) =>
    app.request("/api/mail/admin/" + id + "/smtp/sending/" + domain + "?namespace=openship-mail-" + "4".repeat(32), {
      headers: { ...auth, [MAIL_SERVICE_HEADER]: "managed-mail-" + suffix, [MAIL_DEDICATED_VM_HEADER]: vm },
    });
  const first = await enroll("first"), second = await enroll("second"), legacy = await enroll("legacy", unrelated.auth);
  for (const serverId of [first, second, legacy]) await repos.mailServer.upsert({ serverId, domain });
  expect((await repos.server.get(first))?.mailInstallerBinding).toMatch(/^[a-f0-9]{64}$/);
  expect((await repos.server.get(legacy))?.mailInstallerBinding).toBeNull();
  expect((await readRelay(first, "first")).status).toBe(200);
  for (const response of [await readRelay(second, "first"), await readRelay(first, "first", operator.auth, "vm-second"),
    await readRelay(first, "first", unrelated.auth), await readRelay(first, "first", foreign.auth), await readRelay(legacy, "legacy")])
    expect([403, 404]).toContain(response.status);
  expect(io.relay).toHaveBeenCalledTimes(1);
  expect(io.login).toHaveBeenCalledWith(expect.anything(), "deployment", fingerprint);
  io.login.mockRejectedValueOnce(new Error("Lease authentication failed"));
  expect((await app.request("/api/system/servers/" + legacy, { method: "PATCH", headers: { ...operator.auth, "content-type": "application/json" },
    body: JSON.stringify(registration("legacy")) })).status).toBeGreaterThanOrEqual(400);
  expect((await repos.server.get(legacy))?.mailInstallerBinding).toBeNull();
  await enroll("legacy", operator.auth, legacy);
  expect((await readRelay(legacy, "legacy")).status).toBe(200);
  await repos.server.update(first, { sshHostKey: "SHA256:" + "b".repeat(43) });
  expect([403,404]).toContain((await readRelay(first, "first")).status);
  expect(io.relay).toHaveBeenCalledTimes(2);
  expect((await repos.patGrant.listByToken(issuer.id)).map(g => [g.resourceType, g.permissions]).sort()).toEqual([
    ["mail_server", ["admin"]], ["server", ["write"]],
  ]);
}, 60_000);
