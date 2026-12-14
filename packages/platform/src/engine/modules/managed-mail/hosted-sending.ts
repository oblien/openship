import { sendingEntitlement, sendingOwner } from "./sending-owner";
import { createHash } from "node:crypto";
import { AppError, cloudRuntimeTarget } from "@repo/core";
import { repos } from "@repo/db";
import type { ExecutionContext } from "../../../context";
import { getOblienClient } from "../../lib/oblien-client";
import { createProvisionLock } from "../../lib/provision-lock";
import { createMailSendToken } from "../tokens/token.service";
import { customerWebmailStatus } from "./customer-webmail";
import { sendingNamespace } from "./billing";
import { engineRequest, type MailTarget } from "./engine-client";
import { activateSending, getSendingDomain, listSendingKeys } from "./sending";

/** Install credentials wholly server-to-server. Query each side before
 * issuing a key so repeating verification resumes a partial handover. */
export async function connectHostedSending(
  ctx: ExecutionContext,
  serviceId: string,
  domainId: string,
  engine: MailTarget,
  action: "status" | "connect",
  requestedTransport?: "smtp" | "webmail",
) {
  return createProvisionLock("managed-mail:delivery:" + serviceId).run(async () => {
    const org = ctx.organizationId;
    const service = engine.providerVmId && engine.placement === "dedicated"
      ? await repos.managedMail.service(org, serviceId) : null;
    const mailOnly = service?.provisioning && service.order?.readyMailHost === engine.hostname &&
      service.order.inboxSenderId === domainId;
    const transport = requestedTransport ?? (mailOnly ? "smtp" : "webmail");
    if (transport === "smtp" && (!engine.providerVmId || engine.placement !== "dedicated" || engine.tenant || engine.hostname !== "mail." + engine.customerDomain))
      throw new AppError("The SMTP relay requires the assigned dedicated mail domain.", 409);
    if (transport === "webmail" && engine.customerProjectId) {
      const app = service?.order?.webmailProjectId === engine.customerProjectId && await customerWebmailStatus(service);
      if (!app || app.projectId !== engine.customerProjectId || !app.installed) {
        if (action === "status") return { configured: false };
        throw new AppError("Deploy the linked Webmail app on its dedicated VM first.", 409);
      }
    }
    const owner = await sendingOwner(org, serviceId);
    if (action === "connect" && !await sendingEntitlement(owner))
      throw new AppError("An active email plan is required.", 402, "MAIL_PLAN_REQUIRED");
    // The worker pins its hosting identity independently of the account that bills a send.
    const namespace = sendingNamespace(org);
    if (engine.tenant && engine.tenant !== namespace)
      throw new AppError("Mail service not found.", 404);
    const mail = getOblienClient().mail;
    const domain = await getSendingDomain(owner, domainId);
    if (domain.id !== domainId || domain.state !== "ready")
      throw new AppError("Verify the sender domain first.", 409);
    const admin = "/admin/" + encodeURIComponent(engine.serverId);
    // A verified sender can be API-only until its mailbox domain is created.
    const local = await engineRequest<{ domain: { domain: string; active: boolean } }>(
      engine,
      admin + "/domains/" + encodeURIComponent(domain.domain),
    ).catch((error) => {
      if (action === "status" && error instanceof AppError && error.statusCode === 404) return null;
      throw error;
    });
    if (!local) return { configured: false };
    if (local.domain.domain !== domain.domain || !local.domain.active)
      throw new AppError("Enable this mailbox domain on the server first.", 409);
    const path = admin + "/" + transport + "/sending/" + encodeURIComponent(domain.domain) +
      (transport === "smtp" ? "?namespace=" + encodeURIComponent(namespace) : "");
    const origin = new URL(cloudRuntimeTarget.api).origin;
    const read = () =>
      engineRequest<{
        apiRelay?: boolean;
        relayOrigin?: string;
        sending: {
          keyId: string;
          namespace?: string;
          apiOrigin?: string;
          relayKeyId?: string;
        } | null;
      }>(engine, path).then((result) => {
        if (!result.apiRelay)
          throw new AppError("Update the OpenShip Mail worker to enable the API relay.", 409);
        if (result.relayOrigin !== origin)
          throw new AppError("This mail server is linked to a different OpenShip Cloud API.", 409);
        return result.sending;
      });
    const grantId = domain.id;
    const current = await read();
    const smtpKey = transport === "webmail" && engine.customerProjectId
      ? service?.order?.bootstrapRelayKeyId : undefined;
    const active = await repos.personalAccessToken.listMailSendKeys(org);
    const installed = (s: Awaited<ReturnType<typeof read>>, keyId: string) =>
      s?.apiOrigin === origin &&
      s.namespace === namespace &&
      s.keyId === keyId &&
      s.relayKeyId === keyId;
    const finishConnection = async (installedKeyId: string) => {
      if (smtpKey && smtpKey !== installedKeyId && active.some(key => key.id === smtpKey && key.domainId === grantId))
        await repos.personalAccessToken.revokeMailSendKeys(org, { id: smtpKey });
      // Both worker transports have confirmed the managed key. Retire only this installation's
      // legacy credentials, including one left behind if a previous rotation was interrupted.
      const legacyName = "Hosted webmail · " + createHash("sha256")
        .update(JSON.stringify([serviceId, domain.id])).digest("hex").slice(0, 32);
      if (!(await repos.managedMail.account(org))?.sendingBaseline) {
        for (const key of (await listSendingKeys(owner.namespace)).data) {
          if (!key.sender && key.name === legacyName && key.domainId === domain.id)
            await mail.keys.revoke(owner.namespace, key.id);
        }
      }
      await activateSending(owner);
    };
    if (current && installed(current, current.keyId) && active.some(key => key.id === current.keyId && key.domainId === grantId)) {
      if (action === "connect") await finishConnection(current.keyId);
      return { configured: true, ...(transport === "smtp" && { keyId: current.keyId }) };
    }
    if (action === "status") return { configured: false };
    const retirePrevious = async (stillInUse?: string) => {
      const previous = new Set([current?.keyId, current?.relayKeyId]);
      for (const old of active) {
        if (old.id !== stillInUse && old.domainId === grantId && previous.has(old.id))
          await repos.personalAccessToken.revokeMailSendKeys(org, { id: old.id });
      }
    };
    const key = await createMailSendToken(ctx, grantId, domain.domain);
    try {
      // Workers that predate PAT relay support reject the explicit API origin
      // before they can install this credential as a provider key.
      await engineRequest(engine, path, "PUT", { namespace, apiOrigin: origin, keyId: key.id, key: key.token });
      if (!installed(await read(), key.id))
        throw new AppError(
          "Update the OpenShip Mail worker and webmail to enable the API relay.",
          409,
        );
    } catch (error) {
      const observed = await read();
      if (!installed(observed, key.id)) {
        // Webmail can already be using the key while Postfix still has its old
        // route. Preserve a confirmed installation until the next successful retry.
        if (
          observed?.apiOrigin !== origin ||
          observed.namespace !== namespace ||
          observed.keyId !== key.id
        )
          await repos.personalAccessToken.revokeMailSendKeys(org, { id: key.id });
        else await retirePrevious(observed.relayKeyId);
        throw error;
      }
    }
    await retirePrevious();
    await finishConnection(key.id);
    return { configured: true, ...(transport === "smtp" && { keyId: key.id }) };
  });
}
