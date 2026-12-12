import { AppError } from "@repo/core";
import type { MailboxSmtpPasswords, MailboxSmtpSettings } from "@repo/contracts/managed-mail";
import { repos } from "@repo/db";
import { getOblienClient } from "../../lib/oblien-client";
import { createProvisionLock } from "../../lib/provision-lock";
import { engineRequest, hostedMailboxScope, type MailTarget } from "./engine-client";
import { requireMailEntitlement } from "./service";
import { getSendingDomain, listSendingKeys, sendingLock } from "./sending";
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
      host: "smtp.oblien.com", port: 587, security: "STARTTLS required", username: owner.namespace, from: mailbox.username,
    };
    if (action.kind === "revoke") {
      if (!domainId || !(await scopedKeys(owner.namespace, domainId, mailbox.username)).some(key => key.id === action.id))
        throw new AppError("SMTP password not found.", 404);
      await getOblienClient().mail.keys.revoke(owner.namespace, action.id);
      return { revoked: true };
    }
    const account = await repos.managedMail.account(org);
    const { domain: inbox } = await engineRequest<{ domain: { domain: string; active: boolean } }>(
      engine, root + "/domains/" + encodeURIComponent(mailbox.domain),
    );
    if (inbox.domain !== mailbox.domain) throw new AppError("Mailbox not found.", 404);
    let unavailable: MailboxSmtpPasswords["unavailable"] = null;
    if (!mailbox.active || !inbox.active || !owner.enabled || !await sendingEntitlement(owner)) unavailable = "inactive";
    else if (owner.serviceId || account?.sendingBaseline) unavailable = "mail-server";
    else if (!domainId) unavailable = "verify-domain";
    else {
      const identity = await getSendingDomain(owner, domainId);
      if (identity.domain !== mailbox.domain || identity.state !== "ready" || identity.ownership !== "verified") unavailable = "verify-domain";
    }

    if (action.kind === "list") {
      const keys = domainId ? await scopedKeys(owner.namespace, domainId, mailbox.username) : [];
      const mailboxLogin = unavailable === "mail-server"
        ? { ...settings, host: engine.publicHostname ?? engine.hostname, username: mailbox.username }
        : undefined;
      return { settings, mailboxLogin, unavailable, passwords: keys.map(({ id, name }) => ({ id, label: name })) } satisfies MailboxSmtpPasswords;
    }
    if (unavailable || !domainId) throw new AppError(unavailable === "mail-server"
      ? "Use the outgoing server and mailbox login shown in SMTP settings."
      : "Activate the mailbox and verify its sending domain first.", 409);
    await requireMailEntitlement(org, serviceId);
    const name = action.label.trim();
    if (!name || name.length > 100 || /[\u0000-\u001f\u007f]/.test(name)) throw new AppError("Enter a label of up to 100 characters.", 400);
    const keys = getOblienClient().mail.keys;
    const key = await keys.create(owner.namespace, { name, domainId, sender: mailbox.username });
    if (key.sender !== mailbox.username || key.domainId !== domainId) {
      await keys.revoke(owner.namespace, key.id);
      throw new AppError("The provider returned an incorrectly scoped password.", 502);
    }
    return { settings, secret: key.secret };
  };
  const accountLock = createProvisionLock("managed-mail:account:" + serviceId);
  // Only mutations need to serialize against a sending-plan cutover. Reviewing
  // device labels should not hold up other API sends in the workspace.
  return accountLock.run(() => action.kind === "list" ? manage() : sendingLock(org).run(manage));
}
