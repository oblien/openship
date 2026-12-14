import { AppError } from "@repo/core";
import type { MailboxSmtpPasswords, MailboxSmtpSettings } from "@repo/contracts/managed-mail";
import { repos } from "@repo/db";
import { getOblienClient } from "../../lib/oblien-client";
import { createProvisionLock } from "../../lib/provision-lock";
import { engineRequest, hostedMailboxScope, type MailTarget } from "./engine-client";
import { listSendingKeys } from "./sending";
import { getSendingDomain } from "./sending-access";
import { sendingEntitlement, sendingOwner, type SendingOwner } from "./sending-owner";

export type MailboxSmtpAction = { kind: "list" } | { kind: "create"; label: string } | { kind: "revoke"; id: string };

async function senderBinding(owner: SendingOwner, domain: string) {
  const binding = await repos.managedMail.senderByDomain(owner.org, domain);
  return binding && !binding.released && binding.serviceId === (owner.serviceId ?? null) ? binding.providerId : null;
}

async function scopedKeys(namespace: string, domainId: string, sender?: string) {
  const { data } = await listSendingKeys(namespace);
  return data.filter(key => key.domainId === domainId && !!key.sender && (!sender || key.sender === sender));
}

/** Called under the same mailbox account lock as issuance. A password survives in
 * the provider independently of the inbox, including when its address is reused. */
export async function guardMailboxSmtpRemoval(org: string, serviceId: string, domain: string, address?: string) {
  const owner = await sendingOwner(org, serviceId);
  const domainId = await senderBinding(owner, domain);
  if (domainId && (await scopedKeys(owner.namespace, domainId, address)).length)
    throw new AppError("Revoke the mailbox SMTP passwords in Sending before disabling or deleting this address or domain.", 409);
}

export async function mailboxSmtpPasswords(org: string, serviceId: string, engine: MailTarget, email: string, action: MailboxSmtpAction) {
  const address = email.toLowerCase();
  if (address.length > 254 || !/^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(address))
    throw new AppError("Mailbox not found.", 404);
  const manage = async () => {
    const owner = await sendingOwner(org, serviceId);
    const { primary, ownsPrimary, reservedAddresses } = hostedMailboxScope(engine);
    const domain = address.split("@")[1]!;
    if ((engine.tenant && engine.tenant !== owner.namespace) || (domain === primary && !ownsPrimary) || reservedAddresses.includes(address))
      throw new AppError("Mailbox not found.", 404);
    const root = "/admin/" + encodeURIComponent(engine.serverId);
    const { mailbox } = await engineRequest<{ mailbox: { username: string; domain: string; active: boolean; isPlatform: boolean } }>(
      engine, root + "/mailboxes/" + encodeURIComponent(address),
    );
    if (mailbox.username !== address || mailbox.domain !== domain || mailbox.isPlatform !== false)
      throw new AppError("Mailbox not found.", 404);
    const domainId = await senderBinding(owner, mailbox.domain);
    const settings: MailboxSmtpSettings = {
      host: engine.publicHostname ?? engine.hostname, port: 587, security: "STARTTLS required", username: mailbox.username, from: mailbox.username,
    };
    if (action.kind === "revoke") {
      if (!domainId || !(await scopedKeys(owner.namespace, domainId, mailbox.username)).some(key => key.id === action.id))
        throw new AppError("SMTP password not found.", 404);
      await getOblienClient().mail.keys.revoke(owner.namespace, action.id);
      return { revoked: true };
    }
    // Keep listing and revocation for old devices. A direct provider key would skip Cloud accounting.
    if (action.kind === "create") {
      if (!action.label.trim() || /[\u0000-\u001f\u007f]/.test(action.label))
        throw new AppError("Enter a valid device label.", 400);
      throw new AppError("Use the outgoing server and mailbox login shown in SMTP settings.", 409, "mail_api_relay_required");
    }
    const { domain: inbox } = await engineRequest<{ domain: { domain: string; active: boolean } }>(
      engine, root + "/domains/" + encodeURIComponent(mailbox.domain),
    );
    if (inbox.domain !== mailbox.domain) throw new AppError("Mailbox not found.", 404);
    let unavailable: MailboxSmtpPasswords["unavailable"] = "mail-server";
    if (!mailbox.active || !inbox.active || !owner.enabled || !await sendingEntitlement(owner)) unavailable = "inactive";
    else if (!domainId) unavailable = "verify-domain";
    else {
      const identity = await getSendingDomain(owner, domainId);
      if (identity.domain !== mailbox.domain || identity.state !== "ready" || identity.ownership !== "verified") unavailable = "verify-domain";
    }
    const keys = domainId ? await scopedKeys(owner.namespace, domainId, mailbox.username) : [];
    return {
      settings, unavailable, mailboxLogin: unavailable === "mail-server" ? settings : undefined,
      passwords: keys.map(({ id, name }) => ({ id, label: name })),
    } satisfies MailboxSmtpPasswords;
  };
  return createProvisionLock("managed-mail:account:" + serviceId).run(manage);
}
