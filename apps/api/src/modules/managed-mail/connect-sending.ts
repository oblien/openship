import type { Context } from "hono";
import type { ManagedSetupRelay } from "@repo/contracts/managed-mail";
import { permission } from "../../lib/permission";
import { linkedMailRequest } from "../mail/account-target";
import { sshManager } from "@repo/platform/engine/lib/ssh-manager";
import { readState } from "@repo/platform/engine/modules/mail/mail-state";
import { isServerInOrg } from "@repo/platform/engine/lib/resource-access";
import { mailApiRelay } from "@repo/platform/engine/modules/mail/admin/api-relay";
import { sendingNamespace } from "@repo/platform/engine/modules/managed-mail/billing";
import { getRequestContext } from "../../lib/request-context";
import { getDomain } from "@repo/platform/engine/modules/mail/admin/domains.service";
import { linkedWebmailSending } from "../mail/webmail/sending-settings";
import { AppError } from "@repo/core";
import { createProvisionLock } from "@repo/platform/engine/lib/provision-lock";

type CloudRequest = Awaited<ReturnType<typeof linkedMailRequest>>;
type Transport = "webmail" | "smtp" | "api-relay";

async function verifiedDomain(request: CloudRequest, id: string, expected?: string) {
  const sender = await request<{ domain: string; state: string; disabled?: boolean }>("/sending/domains/" + id);
  if (sender.disabled || sender.state !== "ready" || (expected && sender.domain !== expected))
    throw new AppError("Verify this server’s sender domain first.", 409);
  return sender;
}

/** Pin the linked workspace for the duration of the install. No key is issued
 * until the installation succeeds and the sender is checked again. */
export async function prepareSetupRelay(c: Context, serverId: string, domain: string, relay: ManagedSetupRelay) {
  const org = getRequestContext(c).organizationId;
  const authorize = async () => {
    await permission.assert(getRequestContext(c), { resourceType: "billing", resourceId: "*", action: "admin" });
    await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "admin" });
    if (getRequestContext(c).organizationId !== org) throw new AppError("Mail server not found.", 404);
  };
  await authorize();
  const request = await linkedMailRequest(getRequestContext(c), relay.serviceId);
  const expected = domain.trim().toLowerCase();
  await verifiedDomain(request, relay.senderId, expected);
  return async () => {
    await authorize();
    return installLinkedSending(c, serverId, relay.senderId, "api-relay", { request, expected });
  };
}

export async function connectLinkedSending(
  c: Context,
  serviceId: string,
  domainId: string,
  transport: Transport = "webmail",
) {
  return installLinkedSending(c, serviceId, domainId, transport);
}

function installLinkedSending(
  c: Context,
  serviceId: string,
  domainId: string,
  transport: Transport,
  setup?: { request: CloudRequest; expected: string },
) {
  return createProvisionLock("managed-mail:delivery:" + serviceId).run(async () => {
    const ctx = getRequestContext(c);
    if (!(await isServerInOrg(ctx, serviceId))) throw new AppError("Mail server not found.", 404);
    const request = setup?.request ?? await linkedMailRequest(ctx, c.req.query("serviceId"));
    const remote = <T>(suffix: string, method = "GET") =>
      request<T>("/sending/" + suffix, { method });
    const domain = await verifiedDomain(request, domainId, setup?.expected);
    if (!(await getDomain(serviceId, domain.domain))?.active)
      throw new AppError("Verify this server’s sender domain first.", 409);
    if (transport === "smtp") {
      // Older consoles still request SMTP. Keep Postfix as the client-facing transport.
      const state = await sshManager.withExecutor(serviceId, exec => readState(exec));
      if (!state) throw new AppError("Complete mail server setup first.", 409);
      if (state.outboundRelay?.enabled)
        throw new AppError("Disable the current SMTP relay in Sending before switching to OpenShip Cloud.", 409);
      transport = "api-relay";
    }
    const apiOrigin = new URL(request.identity.apiUrl).origin;
    const authority = { apiOrigin, namespace: sendingNamespace(request.identity.organizationId) };
    const read = async () => {
      if (transport === "api-relay") {
        const status = await mailApiRelay(serviceId, domain.domain, authority);
        return status && { ...status, apiOrigin };
      }
      const state = await linkedWebmailSending(c, serviceId, domain.domain);
      return "sending" in state ? state.sending : null;
    };
    const current = await read();
    const { data: keys } = await remote<{ data: Array<{ id: string; domainId: string | null }> }>(
      "keys",
    );
    if (
      current?.apiOrigin === apiOrigin &&
      keys.some((key) => key.id === current.keyId && key.domainId === domainId)
    )
      return { configured: true };
    const key = await remote<{ id: string; key: string }>("domains/" + domainId + "/key", "POST");
    try {
      const credential = { keyId: key.id, key: key.key };
      if (transport === "api-relay") {
        const installed = await mailApiRelay(serviceId, domain.domain, authority, credential);
        if (installed?.keyId !== key.id) throw new AppError("Could not confirm the installed relay key.", 502);
      } else await linkedWebmailSending(c, serviceId, domain.domain, { apiOrigin, ...credential });
    } catch (error) {
      // A timeout may follow a committed install. Read back before revoking.
      if ((await read())?.keyId !== key.id) {
        await remote("keys/" + encodeURIComponent(key.id), "DELETE");
        throw error;
      }
    }
    return { configured: true };
  });
}

export async function linkedApiRelayState(
  c: Context,
  serverId: string,
  domainId: string,
  remove: boolean,
) {
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) throw new AppError("Mail server not found.", 404);
  const request = await linkedMailRequest(ctx, c.req.query("serviceId"));
  const { domain } = await request<{ domain: string }>(
    "/sending/domains/" + encodeURIComponent(domainId),
  );
  if (!(await getDomain(serverId, domain))) return { keyId: null };
  const authority = {
    apiOrigin: new URL(request.identity.apiUrl).origin,
    namespace: sendingNamespace(request.identity.organizationId),
  };
  return createProvisionLock("managed-mail:delivery:" + serverId).run(async () => {
    const current = await mailApiRelay(serverId, domain, authority);
    if (!remove || !current) return { keyId: current?.keyId ?? null };
    // Revoke before removing the local reference, so a failed disconnect can be retried.
    try {
      await request("/sending/keys/" + encodeURIComponent(current.keyId), { method: "DELETE" });
    } catch (error) {
      if (!(error instanceof AppError && error.statusCode === 404)) throw error;
    }
    await mailApiRelay(serverId, domain, authority, "remove");
    return { keyId: null };
  });
}
