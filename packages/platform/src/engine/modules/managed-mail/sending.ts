import { captureSendingBaseline, submitForPlan } from "./sending-quota";
import { env } from "../../config/env";
import { createHash } from "node:crypto";
import type { ExecutionContext } from "../../../context";
import { checkPermission } from "../../lib/authorization";
import { createMailSendToken } from "../tokens/token.service";
import { dedicatedSendingOwner, sendingEntitlement, sendingOwner, type SendingOwner } from "./sending-owner";
import { repos } from "@repo/db";
import { ensureReservedMailOrder, orderLock } from "./dedicated";
import { mailEntitlementLimits, ensureMailAccount, mailEntitlement, sendingNamespace } from "./billing";
import { AppError } from "@repo/core";
import { OblienError } from "@repo/adapters";
import { getOblienClient } from "../../lib/oblien-client";
import { createProvisionLock } from "../../lib/provision-lock";
import type { MailSendRequest, ManagedTestEmailRequest, ManagedMailReceipt, SendingIdentityKind } from "@repo/contracts/managed-mail";

export const sendingLock = (org: string) => createProvisionLock("managed-mail:sending:" + org);

export async function reconcileSending(org: string) {
  return sendingLock(org).run(async () => {
    const account = await repos.managedMail.account(org);
    if (account?.sendingEnabled && !account.sendingBaseline && (await repos.managedMail.sendingServices(org)).length) {
      // Existing direct credentials keep the old aggregate until the installation switches to the API relay.
      if (!(await listSendingKeys(account.namespace)).data.length) await enablePlanAccounting(org, account.namespace);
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
  const now = new Date();
  for (const [index, entitlement] of grants.entries()) {
    if (!entitlement) continue;
    const limits = mailEntitlementLimits(entitlement);
    grant.recipients += limits.recipients + await repos.managedMail.packAllowance(org, index ? owners[index - 1]!.id : undefined, now);
    grant.dailyRecipients += limits.dailyRecipients;
    grant.domains += limits.domains;
    // Each plan is checked on submission. The provider tenant remains available through the last funded plan.
    if (entitlement.until > grant.until) grant.until = entitlement.until;
  }
  const namespace = sendingNamespace(org);
  await ensureMailAccount(org);
  const client = getOblienClient();
  const mail = client.mail;
  const tenant = await mail.tenants.ensure(namespace);
  if (tenant.namespace !== namespace) {
    // The Mail API accepts a slug and can return the namespace's canonical ID.
    const { data } = await client.namespaces.get(namespace);
    if (data.slug !== namespace || !data.id || data.id !== tenant.namespace)
      throw new AppError("Unexpected mail namespace.", 502);
  }
  const current = await mail.tenants.getPolicy(namespace);
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const periodEnd = new Date(Math.min(next.getTime(), grant.until.getTime()));
  const policy = {
    period: grant.recipients,
    daily: grant.dailyRecipients,
    burst: 10,
    domains: grant.domains,
    keys: grant.domains * 3,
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
    await mail.tenants.updatePolicy(namespace, { ...policy, revision: current.revision });
  if (tenant.holds.includes("billing") && tenant.reason === "Openship Mail subscription expired")
    await mail.tenants.resume(namespace, {
      hold: "billing",
      reason: "Openship Mail subscription active",
    });
  await repos.managedMail.updateAccount(org, { sendingEnabled: true });
  return namespace;
}

/** Called with the organization's sending lock held throughout the cutover. */
async function enablePlanAccounting(org: string, namespace: string) {
  const account = await repos.managedMail.account(org);
  if (account?.sendingBaseline) return;
  if (account?.sendingEnabled && (await listSendingKeys(namespace)).data.length)
    throw new AppError("Switch to the OpenShip API relay, then revoke existing direct sending keys and mailbox SMTP passwords in Sending before enabling another mail plan.", 409);
  const sendingBaseline = await captureSendingBaseline(org, namespace, !!account?.sendingEnabled);
  await repos.managedMail.updateAccount(org, { sendingBaseline });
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
function assertOwner(owner: SendingOwner, serviceId: string | null | undefined) {
  if ((serviceId ?? null) !== (owner.serviceId ?? null)) throw new AppError("Sender domain not found.", 404);
}

export async function ownedSendingDomains(owner: SendingOwner) {
  const [page, bindings] = await Promise.all([listSendingDomains(owner.namespace), repos.managedMail.senderBindings(owner.org)]);
  const byName = new Map(bindings.map(row => [row.domain, row]));
  return { ...page, data: page.data.filter(domain => {
    const binding = byName.get(domain.domain);
    return !binding?.released && (!binding?.providerId || binding.providerId === domain.id) &&
      (binding?.serviceId ?? null) === (owner.serviceId ?? null);
  }) };
}

export async function getSendingDomain(owner: SendingOwner, id: string) {
  const domain = await getOblienClient().mail.domains.get(owner.namespace, id);
  const binding = await repos.managedMail.senderByDomain(owner.org, domain.domain);
  assertOwner(owner, binding?.serviceId);
  if (domain.id !== id || binding?.released || (binding?.providerId && binding.providerId !== id)) throw new AppError("Sender domain not found.", 404);
  return domain;
}

export async function verifySendingDomain(owner: SendingOwner, id: string) {
  await getSendingDomain(owner, id);
  return getOblienClient().mail.domains.verify(owner.namespace, id);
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
  if (await ownership() === "verified") return;
  await getOblienClient().mail.domains.verify(namespace, id);
  if (await ownership() !== "verified")
    throw new AppError("The sending provider has not confirmed domain ownership yet. If you have published the TXT record shown here, leave it in place and try again.", 409, "MAIL_DNS_PROOF_REQUIRED");
}

async function readyDomain(owner: SendingOwner, id: string) {
  const mail = getOblienClient().mail;
  const domain = await getSendingDomain(owner, id);
  if (domain.state !== "ready")
    throw new AppError("Verify this sending domain first.", 409, "MAIL_DOMAIN_PENDING");
  return { namespace: owner.namespace, mail, domain };
}

export async function verifiedSendingKey(ctx: ExecutionContext, id: string, owner: SendingOwner) {
  await activateSending(owner);
  const { domain } = await readyDomain(owner, id);
  const key = await createMailSendToken(ctx, domain.id, domain.domain);
  return { id: key.id, key: key.token };
}

/** Postfix needs an SMTP credential. Its single SASL map serves the selected
 * domains of this installation. The tenant enforces verified From and quota. */
export async function linkedSmtpKey(owner: SendingOwner, domainId: string, installation: string, installedId?: string) {
  const { org } = owner;
  if (owner.serviceId) throw new AppError("Use the OpenShip API relay to send from this mail plan.", 409);
  await activateSending(owner);
  const { namespace, mail } = await readyDomain(owner, domainId);
  const name = "OpenShip SMTP · " + installation;
  return sendingLock(org).run(async () => {
    if ((await repos.managedMail.account(org))?.sendingBaseline) throw new AppError("Use the OpenShip API relay for a workspace with separate mail plans.", 409);
    const keys = (await listSendingKeys(namespace)).data.filter(key => key.name === name && key.domainId === null);
    // The worker supplies only the ID whose password it still has. This also
    // recovers credentials left behind by an interrupted installation.
    for (const key of keys) {
      if (key.id !== installedId) await mail.keys.revoke(namespace, key.id);
    }
    if (installedId && keys.some(key => key.id === installedId)) return { namespace, id: installedId };
    const key = await mail.keys.create(namespace, { name });
    return { namespace, id: key.id, secret: key.secret };
  });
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

export async function listMailApiKeys(owner: SendingOwner) {
  const assigned = await senderAssignments(owner.org);
  const [keys, legacy] = await Promise.all([
    repos.personalAccessToken.listMailSendKeys(owner.org), customerProviderKeys(owner, assigned),
  ]);
  const scoped = keys.filter(key => (assigned.get(key.domainId) ?? null) === (owner.serviceId ?? null));
  return { data: [...scoped, ...legacy.map(({ id, domainId, name, prefix, createdAt, lastUsedAt }) => ({
    id, domainId, name, prefix, createdAt, lastUsedAt, ...(domainId ? { legacy: true } : { smtp: true }),
  }))] };
}

export async function revokeMailApiKey(owner: SendingOwner, id: string) {
  if (id.startsWith("pat_")) {
    const key = (await repos.personalAccessToken.listMailSendKeys(owner.org)).find(item => item.id === id);
    if (key) assertOwner(owner, (await repos.managedMail.senderById(owner.org, key.domainId))?.serviceId);
    if (key && await repos.personalAccessToken.revokeMailSendKeys(owner.org, { id }))
      return { revoked: true };
  } else if ((await customerProviderKeys(owner, await senderAssignments(owner.org))).some(key => key.id === id)) {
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

export async function submitMail(ctx: ExecutionContext, input: MailSendRequest) {
  if (!env.CLOUD_MODE) throw new AppError("Submit managed email to the connected OpenShip Cloud API.", 404);
  if (ctx.principalKind !== "pat" || !ctx.tokenScope || ctx.credential?.organizationId !== ctx.organizationId)
    throw new AppError("An email sending key is required.", 401, "MAIL_KEY_REQUIRED");
  const grants = await repos.patGrant.listByToken(ctx.tokenScope.tokenId);
  const grant = grants[0];
  if (grants.length !== 1 || grant?.resourceType !== "mail_sender" || grant.resourceId === "*" ||
      grant.permissions.length !== 1 || grant.permissions[0] !== "write" || !await checkPermission(ctx.userId, ctx.organizationId, {
        resourceType: "billing", resourceId: "*", action: "admin",
      })) throw new AppError("This email key cannot send.", 403, "MAIL_KEY_SCOPE");

  const { idempotencyKey, ...message } = input;
  if (!message.text && !message.html)
    throw new AppError("Supply a text or HTML body.", 400, "MAIL_BODY_REQUIRED");
  const recipients = message.to.length + (message.cc?.length ?? 0) + (message.bcc?.length ?? 0);
  if (recipients < 1 || recipients > 50)
    throw new AppError("Supply between 1 and 50 recipients.", 400, "MAIL_RECIPIENT_LIMIT");

  // Resolve the plan from the stored sender grant for every transport.
  try {
    const domainId = grant.resourceId;
    const binding = await repos.managedMail.senderById(ctx.organizationId, domainId);
    const owner = await sendingOwner(ctx.organizationId, binding?.serviceId ?? undefined);
    const { domain } = await readyDomain(owner, domainId);
    if (owner.serviceId && !(await repos.managedMail.account(owner.org))?.sendingBaseline) await activateSending(owner);
    if (message.from.split("@")[1]?.toLowerCase() !== domain.domain.toLowerCase())
      throw new AppError("The From address must belong to this key’s domain.", 403, "MAIL_KEY_SCOPE");
    const requestId = createHash("sha256").update(JSON.stringify([domain.id, idempotencyKey])).digest("hex");
    const receipt = await submitForPlan(owner, message, "openship-api-" + requestId);
    return { context: ctx, data: publicReceipt(receipt) };
  } catch (error) {
    if (!(error instanceof OblienError)) throw error;
    switch (error.code) {
      case "mail_quota_exhausted":
      case "mail_throttled":
        throw new AppError("The sending limit was reached.", 429, error.code);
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

function publicReceipt({ id, state, reason }: ManagedMailReceipt): ManagedMailReceipt {
  return { id, state, reason };
}

export async function sendManagedTestEmail(owner: SendingOwner, domainId: string, input: ManagedTestEmailRequest) {
  await activateSending(owner);
  const { domain } = await readyDomain(owner, domainId);
  const from = "openship@" + domain.domain;
  const receipt = await submitForPlan(owner, {
    from, to: [input.to], subject: "OpenShip Mail test",
    text: `This test email was sent from ${from} through the OpenShip Mail dashboard.`,
  }, "openship-test-" + input.idempotencyKey);
  return { from, to: input.to, receipt: publicReceipt(receipt) };
}
