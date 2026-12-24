import { enablePlanAccounting, hasDirectSendingKeys, publicReceipt, sendingLock, submitForPlan } from "./sending-quota";
import { mailMarketingPolicy, type SendingPolicy } from "./sending-policy";
import { ensureMarketingWebhook } from "./marketing-subscription";
import { env } from "../../config/env";
import { createHash } from "node:crypto";
import type { ExecutionContext } from "../../../context";
import { assertOwner, getSendingDomain, mailKeyDomain, readyDomain } from "./sending-access";
import { createMailSendToken } from "../tokens/token.service";
import { dedicatedSendingOwner, sendingEntitlement, sendingOwner, type SendingOwner } from "./sending-owner";
import { repos, withAdvisoryLock } from "@repo/db";
import { ensureReservedMailOrder, orderLock } from "./dedicated";
import { mailEntitlementLimits, ensureMailAccount, mailEntitlement, sendingNamespace } from "./billing";
import { AppError, isValidCustomHostname } from "@repo/core";
import { diagnostics } from "@repo/core/diagnostics";
import { OblienError, type Oblien } from "@repo/adapters";
import { getOblienClient } from "../../lib/oblien-client";
import { OperationError } from "@repo/contracts";
import type { MailSendRequest, ManagedTestEmailRequest, SendingIdentityKind } from "@repo/contracts/managed-mail";

export { getSendingDomain };

export async function reconcileSending(org: string) {
  return sendingLock(org).run(async () => {
    const account = await repos.managedMail.account(org);
    if (account?.sendingEnabled && !account.sendingBaseline && (await repos.managedMail.sendingServices(org)).length) {
      // Existing direct credentials keep the old aggregate until the installation switches to the API relay.
      if (!await hasDirectSendingKeys(account.namespace)) await enablePlanAccounting(org, account.namespace);
    }
    return syncPolicy(org);
  });
}

async function syncPolicy(org: string) {
  const account = await repos.managedMail.account(org);
  const owners = account?.sendingBaseline ? await repos.managedMail.sendingServices(org) : [];
  const grants = await Promise.all([mailEntitlement(org), ...owners.map(row => sendingEntitlement(dedicatedSendingOwner(org, row)))]);
  const active = grants.filter(grant => grant != null);
  if (!active.length) {
    if (account?.sendingEnabled) {
      const tenants = getOblienClient().mail.tenants;
      const tenant = await tenants.get(account.namespace);
      if (!tenant.holds.includes("billing"))
        await tenants.pause(account.namespace, {
          hold: "billing",
          reason: "Openship Mail subscription expired",
        });
    }
    return null;
  }
  const grant = { recipients: 0, dailyRecipients: 0, domains: 0, until: active[0]!.until };
  const funded = new Set<string | null>();
  const now = new Date();
  for (const [index, entitlement] of grants.entries()) {
    if (!entitlement) continue;
    const limits = mailEntitlementLimits(entitlement);
    const serviceId = index ? owners[index - 1]!.id : undefined;
    funded.add(serviceId ?? null);
    grant.recipients += limits.recipients + await repos.managedMail.packAllowance(org, serviceId, now);
    grant.dailyRecipients += limits.dailyRecipients;
    grant.domains += limits.domains;
    // Each plan is checked on submission. The provider tenant remains available through the last funded plan.
    if (entitlement.until > grant.until) grant.until = entitlement.until;
  }
  const namespace = sendingNamespace(org);
  const mailAccount = await ensureMailAccount(org);
  const client = getOblienClient();
  const mail = client.mail;
  const tenant = await mail.tenants.ensure(namespace);
  if (tenant.namespace !== namespace) {
    // The Mail API accepts a slug and can return the namespace's canonical ID.
    const { data } = await client.namespaces.get(namespace);
    if (data.slug !== namespace || !data.id || data.id !== tenant.namespace)
      throw new AppError("Unexpected mail namespace.", 502);
  }
  let current = await mail.tenants.getPolicy(namespace);
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const periodEnd = new Date(Math.min(next.getTime(), grant.until.getTime()));
  const policy = {
    period: grant.recipients,
    daily: grant.dailyRecipients,
    burst: 10,
    domains: grant.domains,
    // Only domain-scoped OpenShip credentials go through plan accounting.
    keys: 0,
    periodStart: start.toISOString(),
    periodEnd: periodEnd.toISOString(),
  };
  if (
    current.period !== policy.period ||
    current.daily !== policy.daily ||
    current.burst !== policy.burst ||
    current.domains !== policy.domains ||
    current.keys !== policy.keys ||
    Date.parse(current.periodStart ?? "") !== start.getTime() ||
    Date.parse(current.periodEnd ?? "") !== periodEnd.getTime()
  )
    current = await mail.tenants.updatePolicy(namespace, {
      ...policy, revision: current.revision,
      ...(current.marketing && { marketing: current.marketing }),
    });
  // Temporary renewal access alone must never remove a hold.
  if (active.some(item => !item.renewalGrace) &&
      tenant.holds.includes("billing") && tenant.reason === "Openship Mail subscription expired")
    await mail.tenants.resume(namespace, {
      hold: "billing",
      reason: "Openship Mail subscription active",
    });
  await repos.managedMail.updateAccount(org, { sendingEnabled: true });
  if (mailAccount.newsletterSetup !== "configured" && current) {
    try {
      await reconcileNewsletters(org, mailAccount.newsletterSetup, tenant, current, funded);
    } catch (error) {
      // The normal renewal sweep retries setup. A webhook outage must not break ordinary mail.
      diagnostics.warn("managed-mail", "Newsletter setup will retry.", { namespace }, error);
    }
  }
  return namespace;
}

type MailTenant = Awaited<ReturnType<Oblien["mail"]["tenants"]["ensure"]>>;

/** Called under sendingLock after namespace ownership and paid allowances have been checked. */
async function reconcileNewsletters(
  org: string, setup: "paused" | "pending", tenant: MailTenant, policy: SendingPolicy,
  funded: ReadonlySet<string | null>,
) {
  const mail = getOblienClient().mail;
  const marketing = policy.marketing;
  if (!marketing) return;
  if (setup === "paused") {
    if (!marketing.paused) await mailMarketingPolicy(mail.tenants, org, { action: "pause" }, policy);
    return;
  }
  // Adopt existing custom rates and explicit pauses without changing them.
  if (marketing.maxPerSecond === 0 && marketing.paused) {
    if (tenant.state !== "active" || !tenant.capabilities.send || tenant.holds.length || tenant.marketingHold !== null)
      return;
    const namespace = sendingNamespace(org);
    if (!await hasReadySender(org, funded) || await hasDirectSendingKeys(namespace)) return;
    await mailMarketingPolicy(mail.tenants, org, {
      action: "enable", rate: 1,
      subscribe: ns => ensureMarketingWebhook(ns, repos.managedMail, withAdvisoryLock, "automatic"),
    }, policy);
  }
  await repos.managedMail.updateAccount(org, { newsletterSetup: "configured" });
}

export async function activateSending(owner: SendingOwner) {
  if (owner.reservation) {
    const org = owner.org;
    const service = await orderLock(org).run(() => ensureReservedMailOrder(org));
    owner = dedicatedSendingOwner(org, service);
  }
  return sendingLock(owner.org).run(async () => {
    if (!await sendingEntitlement(owner)) throw new AppError("An active email plan is required.", 402, "MAIL_PLAN_REQUIRED");
    if (owner.serviceId) {
      await ensureMailAccount(owner.org);
      await enablePlanAccounting(owner.org, owner.namespace);
      if (!await repos.managedMail.setServiceSendingEnabled(owner.org, owner.serviceId)) throw new AppError("Mail service changed during setup.", 409);
    }
    const namespace = await syncPolicy(owner.org);
    if (!namespace) throw new AppError("An active email plan is required.", 402, "MAIL_PLAN_REQUIRED");
    return namespace;
  });
}

async function allMailPages<
  Page extends { data: unknown[]; nextCursor: string | null; monthStart?: string },
>(read: (cursor?: string) => Promise<Page>) {
  const first = await read();
  const data = [...first.data] as Page["data"];
  const seen = new Set<string>();
  let cursor = first.nextCursor;
  while (cursor) {
    if (seen.has(cursor)) throw new AppError("Unexpected mail pagination cursor.", 502);
    seen.add(cursor);
    const page = await read(cursor);
    if (page.monthStart !== first.monthStart)
      throw new AppError("The reporting month changed. Refresh the usage report.", 503);
    data.push(...page.data);
    cursor = page.nextCursor;
  }
  return { ...first, data, nextCursor: null };
}
export async function identitySendingUsage(owner: SendingOwner, kind: SendingIdentityKind) {
  if (!owner.enabled) return null;
  const collection = getOblienClient().mail[kind];
  const [report, bindings] = await Promise.all([
    allMailPages(cursor => collection.listUsage(owner.namespace, { limit: 100, cursor })),
    repos.managedMail.senderBindings(owner.org),
  ]);
  const owned = new Map(bindings.map(row => [row.domain, row.serviceId]));
  return { ...report, data: report.data.filter(item => (owned.get(identityDomain(kind, item.identity)) ?? null) === (owner.serviceId ?? null)),
    ...(owner.serviceId && { unattributed: { accepted: 0, pending: 0 } }) };
}

function identityDomain(kind: SendingIdentityKind, identity: string) {
  return (kind === "domains" ? identity : identity.slice(identity.lastIndexOf("@") + 1)).toLowerCase();
}

export async function updateSendingCap(
  owner: SendingOwner,
  kind: SendingIdentityKind,
  identity: string,
  cap: number | null,
) {
  const binding = await repos.managedMail.senderByDomain(owner.org, identityDomain(kind, identity));
  assertOwner(owner, binding?.serviceId);
  if (cap !== null) {
    const grant = await sendingEntitlement(owner);
    if (!grant) throw new AppError("An active email plan is required.", 402, "MAIL_PLAN_REQUIRED");
    const limits = mailEntitlementLimits(grant);
    const extraNeeded = cap - limits.recipients;
    if (extraNeeded > 0 && extraNeeded > await repos.managedMail.packAllowance(owner.org, owner.serviceId, new Date()))
      throw new AppError("The monthly cap exceeds this plan’s sending allowance.", 400, "MAIL_CAP_EXCEEDS_PLAN");
  }
  const enabled = owner.enabled;
  if (!enabled && cap === null) return { success: true };
  const namespace = enabled ? owner.namespace : await activateSending(owner);
  const collection = getOblienClient().mail[kind];
  const key = identity.toLowerCase();
  try {
    return cap === null
      ? await collection.clearCap(namespace, key)
      : await collection.setCap(namespace, key, cap);
  } catch (error) {
    if (error instanceof OblienError && error.status === 404 && error.code === "mail_not_found")
      throw new AppError("Connect and verify the domain in Sending before changing its limits.", 409, "MAIL_SENDING_IDENTITY_MISSING");
    throw error;
  }
}
export function listSendingDomains(namespace: string) {
  return allMailPages((cursor) =>
    getOblienClient().mail.domains.list(namespace, { limit: 100, cursor }),
  );
}

async function sendingDomainsForServices(org: string, services: ReadonlySet<string | null>) {
  const [page, bindings] = await Promise.all([listSendingDomains(sendingNamespace(org)), repos.managedMail.senderBindings(org)]);
  const byName = new Map(bindings.map(row => [row.domain, row]));
  return { ...page, data: page.data.filter(domain => {
    const binding = byName.get(domain.domain);
    return !binding?.released && (!binding?.providerId || binding.providerId === domain.id) &&
      services.has(binding?.serviceId ?? null);
  }) };
}

export function ownedSendingDomains(owner: SendingOwner) {
  return sendingDomainsForServices(owner.org, new Set([owner.serviceId ?? null]));
}

async function hasReadySender(org: string, funded: ReadonlySet<string | null>) {
  const { data } = await sendingDomainsForServices(org, funded);
  for (const entry of data) {
    if (entry.ownership !== "verified" || entry.disabled) continue;
    // The summary proves ownership only. DKIM and the return path must also be ready.
    const domain = await getOblienClient().mail.domains.get(sendingNamespace(org), entry.id);
    if (domain.id === entry.id && domain.domain === entry.domain && domain.ownership === "verified" && domain.state === "ready")
      return true;
  }
  return false;
}

export async function verifySendingDomain(owner: SendingOwner, id: string) {
  await getSendingDomain(owner, id);
  const result = await getOblienClient().mail.domains.verify(owner.namespace, id);
  if (result.ownership === "verified") await onSenderVerified(owner.org);
  return result;
}

async function onSenderVerified(org: string) {
  try {
    const account = await repos.managedMail.account(org);
    if (account?.sendingEnabled && account.newsletterSetup === "pending") await reconcileSending(org);
  } catch (error) {
    diagnostics.warn("managed-mail", "Newsletter setup after domain verification will retry.", { namespace: sendingNamespace(org) }, error);
  }
}

export function listSendingKeys(namespace: string) {
  return allMailPages((cursor) =>
    getOblienClient().mail.keys.list(namespace, { limit: 100, cursor }),
  );
}

export async function prepareSendingDomain(owner: SendingOwner, domain: string) {
  const namespace = await activateSending(owner);
  return sendingLock(owner.org).run(async () => {
    const mail = getOblienClient().mail;
    const bindings = await repos.managedMail.senderBindings(owner.org);
    const binding = bindings.find(row => row.domain === domain);
    const all = (await listSendingDomains(namespace)).data.filter(item => !item.disabled);
    const existing = all.find(item => item.domain === domain);
    // Previously registered domains without a service binding belong to the account plan.
    if (existing || binding) assertOwner(owner, binding?.serviceId);
    const returnPath = `openship-bounce.${domain}`;
    if (!existing && returnPath.length > 253)
      throw new AppError("Choose a shorter sending domain so its bounce hostname fits the DNS limit.", 400);
    if (!existing && (!binding || binding.released)) {
      const grant = await sendingEntitlement(owner);
      if (!grant) throw new AppError("An active email plan is required.", 402);
      const limit = mailEntitlementLimits(grant).domains;
      const assigned = new Map(bindings.map(row => [row.domain, row.serviceId]));
      const names = new Set(all.filter(item => (assigned.get(item.domain) ?? null) === (owner.serviceId ?? null)).map(item => item.domain));
      for (const row of bindings) if (!row.released && !row.providerId && row.serviceId === (owner.serviceId ?? null)) names.add(row.domain);
      if (names.size >= limit) throw new AppError("This plan has reached its sending domain limit.", 409, "MAIL_SENDING_DOMAIN_LIMIT");
    }
    // Persist ownership before the provider call so even a lost response cannot leak a domain.
    await repos.managedMail.reserveSender({ organizationId: owner.org, serviceId: owner.serviceId, domain });
    let result;
    try {
      result = existing
        ? await mail.domains.get(namespace, existing.id)
        : await mail.domains.add(namespace, { domain, returnPath });
    } catch (error) {
      if (!existing && !binding && error instanceof OblienError && [400, 403, 404, 422, 429].includes(error.status ?? 0))
        await repos.managedMail.discardPendingSender(owner.org, domain);
      throw error;
    }
    if (result.domain !== domain || !result.id) throw new AppError("Unexpected sending domain.", 502);
    await repos.managedMail.bindSender(owner.org, domain, result.id);
    return result;
  });
}
/** The provider tracks ownership independently of DKIM and bounce-domain readiness. */
export async function verifySenderOwnership(owner: SendingOwner, id: string, domain: string) {
  const namespace = owner.namespace;
  async function ownership() {
    const { data } = await ownedSendingDomains(owner);
    const claim = data.find(item => item.id === id && item.domain === domain && !item.disabled);
    if (!claim) throw new AppError("Sender domain not found.", 404);
    return claim.ownership;
  }
  if (await ownership() !== "verified") {
    await getOblienClient().mail.domains.verify(namespace, id);
    if (await ownership() !== "verified")
      throw new AppError("The sending provider has not confirmed domain ownership yet. If you have published the TXT record shown here, leave it in place and try again.", 409, "MAIL_DNS_PROOF_REQUIRED");
  }
  await onSenderVerified(owner.org);
}

export async function verifiedSendingKey(ctx: ExecutionContext, id: string, owner: SendingOwner) {
  await activateSending(owner);
  const domain = await readyDomain(owner, id);
  const key = await createMailSendToken(ctx, domain.id, domain.domain);
  return { id: key.id, key: key.token };
}

// Older dashboard versions issued provider keys with this name. The same
// namespace also contains relay credentials reserved for the mail workers.
async function customerProviderKeys(owner: SendingOwner, assignments: Map<string | null, string | null>) {
  const { data } = await listSendingKeys(owner.namespace);
  return data.filter(key => key.domainId
    ? !key.sender && key.name.startsWith("Openship Mail · ") && (assignments.get(key.domainId) ?? null) === (owner.serviceId ?? null)
    : !owner.serviceId && /^OpenShip SMTP · [a-f0-9]{64}$/.test(key.name));
}

async function senderAssignments(org: string) {
  const bindings = await repos.managedMail.senderBindings(org);
  return new Map(bindings.map(row => [row.providerId, row.serviceId]));
}

export async function listMailApiKeys(owner: SendingOwner, issuerId: string | undefined) {
  const assigned = await senderAssignments(owner.org);
  const [keys, legacy] = await Promise.all([
    repos.personalAccessToken.listMailSendKeys(owner.org, issuerId),
    issuerId === undefined ? customerProviderKeys(owner, assigned) : [],
  ]);
  const scoped = keys.filter(key => (assigned.get(key.domainId) ?? null) === (owner.serviceId ?? null));
  return { data: [...scoped, ...legacy.map(({ id, domainId, name, prefix, createdAt, lastUsedAt }) => ({
    id, domainId, name, prefix, createdAt, lastUsedAt, ...(domainId ? { legacy: true } : { smtp: true }),
  }))] };
}

export async function revokeMailApiKey(owner: SendingOwner, id: string, issuerId: string | undefined) {
  if (id.startsWith("pat_")) {
    const key = (await repos.personalAccessToken.listMailSendKeys(owner.org, issuerId)).find(item => item.id === id);
    if (key) assertOwner(owner, (await repos.managedMail.senderById(owner.org, key.domainId))?.serviceId);
    if (key && await repos.personalAccessToken.revokeMailSendKeys(owner.org, { id }, issuerId))
      return { revoked: true };
  } else if (issuerId === undefined && (await customerProviderKeys(owner, await senderAssignments(owner.org))).some(key => key.id === id)) {
    await getOblienClient().mail.keys.revoke(owner.namespace, id);
    return { revoked: true };
  }
  throw new AppError("Email API key not found.", 404);
}

export async function releaseSendingDomain(owner: SendingOwner, domainId: string) {
  return sendingLock(owner.org).run(async () => {
    let binding = await repos.managedMail.senderById(owner.org, domainId);
    if (!binding) {
      const domain = await getSendingDomain(owner, domainId);
      await repos.managedMail.reserveSender({ organizationId: owner.org, serviceId: owner.serviceId, domain: domain.domain, providerId: domainId });
      await repos.managedMail.bindSender(owner.org, domain.domain, domainId);
      binding = await repos.managedMail.senderById(owner.org, domainId);
    }
    assertOwner(owner, binding?.serviceId);
    if (!binding) throw new AppError("Sender domain not found.", 404);
    if (!binding.released) {
      try {
        await getOblienClient().mail.domains.remove(owner.namespace, domainId);
      } catch (error) {
        if (!(error instanceof OblienError && error.status === 404 && error.code === "mail_not_found")) throw error;
      }
    }
    await repos.personalAccessToken.revokeMailSendKeys(owner.org, { domainId });
    await repos.managedMail.releaseSender(owner.org, domainId);
    return { success: true };
  });
}

// Keep the signed URL byte-for-byte. It goes into a header and must never be fetched here.
function validateListMail({ category, unsubscribeUrl, listId }: MailSendRequest, recipients: number, senderDomain: string) {
  if (category !== "marketing" && !unsubscribeUrl && !listId) return;
  if (category === "transactional" || !unsubscribeUrl || recipients !== 1)
    throw new AppError("Send list mail to one recipient with a personal unsubscribe URL.", 400, "mail_invalid_list");
  if (listId && (!isValidCustomHostname(listId) || !listId.toLowerCase().endsWith("." + senderDomain)))
    throw new AppError("Use a list ID under the From domain, such as news.example.com.", 400, "mail_invalid_list");

  const url = URL.parse(unsubscribeUrl);
  if (
    !url || !/^https:\/\/[a-z0-9.-]+[/?]/i.test(unsubscribeUrl) ||
    /[^\x21-\x7e]|[<>"#\\]|%(?:0[ad]|00)|%(?![a-f0-9]{2})/i.test(unsubscribeUrl) ||
    !isValidCustomHostname(url.hostname) || (url.pathname === "/" && !url.search)
  )
    throw new AppError("Supply a personal HTTPS unsubscribe URL without credentials, a fragment or a custom port.", 400, "mail_invalid_unsubscribe_url");
}

export async function submitMail(ctx: ExecutionContext, input: MailSendRequest) {
  if (!env.CLOUD_MODE) throw new AppError("Submit managed email to the connected OpenShip Cloud API.", 404);
  if (ctx.principalKind !== "pat" || !ctx.tokenScope || ctx.credential?.organizationId !== ctx.organizationId)
    throw new AppError("An email sending key is required.", 401, "MAIL_KEY_REQUIRED");
  const { idempotencyKey, ...message } = input;
  if (!message.text && !message.html)
    throw new AppError("Supply a text or HTML body.", 400, "MAIL_BODY_REQUIRED");
  const recipients = message.to.length + (message.cc?.length ?? 0) + (message.bcc?.length ?? 0);
  if (recipients < 1 || recipients > 50)
    throw new AppError("Supply between 1 and 50 recipients.", 400, "MAIL_RECIPIENT_LIMIT");
  const senderDomain = message.from.slice(message.from.lastIndexOf("@") + 1).toLowerCase();
  validateListMail(input, recipients, senderDomain);

  // Resolve the plan from the stored sender grant for every transport.
  try {
    const tokenId = ctx.tokenScope.tokenId;
    const domainId = await mailKeyDomain(ctx.organizationId, ctx.userId, tokenId);
    const binding = await repos.managedMail.senderById(ctx.organizationId, domainId);
    const owner = await sendingOwner(ctx.organizationId, binding?.serviceId ?? undefined);
    const domain = await readyDomain(owner, domainId);
    if (owner.serviceId && !(await repos.managedMail.account(owner.org))?.sendingBaseline) await activateSending(owner);
    if (senderDomain !== domain.domain.toLowerCase())
      throw new AppError("The From address must belong to this key’s domain.", 403, "MAIL_KEY_SCOPE");
    const requestId = createHash("sha256").update(JSON.stringify([domain.id, idempotencyKey])).digest("hex");
    const receipt = await submitForPlan(owner, message, "openship-api-" + requestId, { domainId, userId: ctx.userId, tokenId });
    return { context: ctx, data: publicReceipt(receipt) };
  } catch (error) {
    if (!(error instanceof OblienError)) throw error;
    if (error.status === 413 || error.code === "mail_attachment_too_large" || error.code === "PAYLOAD_TOO_LARGE")
      throw new AppError("The provider rejected the message size. Reduce the attachments and try again.", 413, "mail_attachment_too_large");
    switch (error.code) {
      case "mail_marketing_disabled":
      case "mail_marketing_paused":
        throw new AppError("Marketing email is disabled or paused for this workspace. Contact OpenShip support to review access.", 403, error.code);
      case "mail_invalid_list":
        throw new AppError("Use a separate unsubscribe URL for each recipient and a list ID under the From domain if supplied.", 400, error.code);
      case "mail_invalid_unsubscribe_url":
        throw new AppError("Use a unique HTTPS unsubscribe link for this subscriber and list.", 400, error.code);
      case "mail_insufficient_credits":
      case "mail_credit_quota_exhausted":
        throw new AppError("The sending provider declined this email. Contact support if this continues.", 503, "MAIL_UNAVAILABLE");
      case "mail_invalid_attachment":
        throw new AppError("The provider declined an attachment. Check its file type, name and encoding.", 400, error.code);
      case "mail_invalid_thread":
        throw new AppError("Invalid In-Reply-To or References header.", 400, error.code);
      case "mail_quota_exhausted":
        throw new AppError("The sending allowance has been used up.", 429, error.code);
      case "mail_marketing_queue_full":
      case "mail_throttled":
      case "rate_limit":
      case "OBLIEN_RATE_LIMITED": {
        const delay = (error.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
        const full = error.code === "mail_marketing_queue_full";
        throw new OperationError(
          full ? "The newsletter queue is full. Retry the same message with its original idempotency key."
            : "Sending is rate limited. Retry with the same idempotency key.",
          429, full ? error.code : "mail_throttled",
          typeof delay === "number" && Number.isInteger(delay) && delay >= 0 && delay <= 86_400
            ? { retryAfterSeconds: delay } : undefined);
      }
      case "mail_idempotency_conflict":
        throw new AppError("This idempotency key was used for a different message.", 409, error.code);
      case "mail_tenant_paused":
      case "mail_domain_unverified":
      case "mail_sender_unauthorized":
      case "mail_not_found":
        throw new AppError("Sending is unavailable for this domain.", 403, error.code);
      default:
        throw new AppError("Email submission is unavailable. Retry with the same idempotency key.", 503, "MAIL_UNAVAILABLE");
    }
  }
}

export async function sendManagedTestEmail(owner: SendingOwner, domainId: string, input: ManagedTestEmailRequest, userId: string) {
  await activateSending(owner);
  const domain = await readyDomain(owner, domainId);
  const from = "openship@" + domain.domain;
  const receipt = await submitForPlan(owner, {
    from, to: [input.to], subject: "OpenShip Mail test",
    text: `This test email was sent from ${from} through the OpenShip Mail dashboard.`,
  }, "openship-test-" + input.idempotencyKey, { domainId, userId });
  return { from, to: input.to, receipt: publicReceipt(receipt) };
}
