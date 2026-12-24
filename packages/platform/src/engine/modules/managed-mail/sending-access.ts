import { AppError } from "@repo/core";
import { repos } from "@repo/db";
import { checkPermission } from "../../lib/authorization";
import { getOblienClient } from "../../lib/oblien-client";
import type { SendingOwner } from "./sending-owner";

export function assertOwner(owner: SendingOwner, serviceId: string | null | undefined) {
  if ((serviceId ?? null) !== (owner.serviceId ?? null)) throw new AppError("Sender domain not found.", 404);
}

export async function getSendingDomain(owner: SendingOwner, id: string) {
  const domain = await getOblienClient().mail.domains.get(owner.namespace, id);
  const binding = await repos.managedMail.senderByDomain(owner.org, domain.domain);
  assertOwner(owner, binding?.serviceId);
  if (domain.id !== id || binding?.released || (binding?.providerId && binding.providerId !== id)) throw new AppError("Sender domain not found.", 404);
  return domain;
}

export type SendingDomain = Awaited<ReturnType<typeof getSendingDomain>>;

export function assertDomainReady(state: SendingDomain["state"]) {
  if (state === "ready") return;
  const reason = {
    pending_dns: "The sending domain is waiting for DNS records.",
    verifying: "The mail provider is still verifying the sending domain.",
    verification_failed: "Sending domain verification failed.",
    disabled: "The sending domain is disabled.",
  }[state];
  throw new AppError((reason ?? "The sending domain is not ready.") + " Check the domain in Emails → Sending.", 409, "MAIL_DOMAIN_PENDING");
}

export async function readyDomain(owner: SendingOwner, id: string) {
  const domain = await getSendingDomain(owner, id);
  assertDomainReady(domain.state);
  return domain;
}

export type SendingAuthority = { domainId: string; userId: string; tokenId?: string };

function senderAdmin(userId: string, org: string) {
  return checkPermission(userId, org, { resourceType: "mail_sender", resourceId: "*", action: "admin" });
}

export async function mailKeyDomain(org: string, userId: string, tokenId: string) {
  const grants = await repos.patGrant.listByToken(tokenId);
  const grant = grants[0];
  if (grants.length !== 1 || grant?.resourceType !== "mail_sender" || grant.resourceId === "*" ||
      grant.permissions.length !== 1 || grant.permissions[0] !== "write" || !await senderAdmin(userId, org))
    throw new AppError("This email key cannot send.", 403, "MAIL_KEY_SCOPE");
  return grant.resourceId;
}

/** A queued retry gets no bearer secret. Revalidate its original authority before calling the provider. */
export async function replayDomain(owner: SendingOwner, { domainId, userId, tokenId }: SendingAuthority, from: string) {
  if (tokenId) {
    const key = await repos.personalAccessToken.findById(tokenId);
    if (!key || key.organizationId !== owner.org || key.userId !== userId || key.revokedAt || key.readOnly ||
        !key.scoped || (key.expiresAt && +key.expiresAt <= Date.now())) return null;
    if (await mailKeyDomain(owner.org, userId, tokenId) !== domainId) return null;
  } else if (!await checkPermission(userId, owner.org, { resourceType: "billing", resourceId: "*", action: "admin" })) return null;
  const domain = await readyDomain(owner, domainId);
  return from.split("@")[1]?.toLowerCase() === domain.domain.toLowerCase() ? domain : null;
}
