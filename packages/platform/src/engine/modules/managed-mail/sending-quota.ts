import type { MailQueueCounters, MailQueueSnapshot } from "@repo/contracts/managed-mail";
import { attachmentSendsPerRecipient } from "./attachment-usage";
import { createHash, createHmac } from "node:crypto";
import { OblienError } from "@repo/adapters";
import { AppError } from "@repo/core";
import type { ManagedMailReceipt } from "@repo/contracts/managed-mail";
import { repos } from "@repo/db";
import { diagnostics } from "@repo/core/diagnostics";
import { env } from "../../config/env";
import { cacheStore } from "../../lib/cache-store";
import { encryptWithKey, decryptWithKey } from "../../lib/encryption";
import { assertDomainReady, replayDomain, type SendingAuthority, type SendingDomain } from "./sending-access";
import { getOblienClient } from "../../lib/oblien-client";
import { createProvisionLock } from "../../lib/provision-lock";
import { admitPlanSend } from "./sending-rate";
import { sendingLockKey } from "./sending-policy";
import { mailEntitlement, mailEntitlementLimits, sendingNamespace } from "./billing";
import { dedicatedSendingOwner, sendingEntitlement, sendingOwner, type SendingOwner } from "./sending-owner";

type Mail = ReturnType<typeof getOblienClient>["mail"];
type Message = Parameters<Mail["messages"]["send"]>[1];
type Receipt = Awaited<ReturnType<Mail["messages"]["send"]>>;
type Baseline = NonNullable<NonNullable<Awaited<ReturnType<typeof repos.managedMail.account>>>["sendingBaseline"]>;

/** Shared by periodic reconciliation and sends at the renewal boundary.
 * Caller holds the workspace sending lock. Only the UTC month resets usage. */
export async function workspaceSendingAllowance(org: string, perPlan: boolean) {
  const owners = perPlan ? await repos.managedMail.sendingServices(org) : [];
  const grants = await Promise.all([mailEntitlement(org), ...owners.map(row => sendingEntitlement(dedicatedSendingOwner(org, row)))]);
  const active = grants.filter(grant => grant != null);
  if (!active.length) return null;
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
  return { policy, funded, canResumeBilling: active.some(item => !item.renewalGrace) };
}

function chargeState(receipt: Receipt): "released" | "accepted" | "pending" {
  if (receipt.credits?.state === "released") return "released";
  if (receipt.credits?.state === "charged") return "accepted";
  if (receipt.credits?.state === "unpriced" && ["accepted", "delivered", "delayed", "bounced", "complained"].includes(receipt.state)) return "accepted";
  return "pending";
}

/** Import receipts that can still change or age out of the rolling daily window.
 * Older settled recipients only need a balance for the remainder of this UTC month. */
async function captureSendingBaseline(org: string, namespace: string, hasHistory: boolean): Promise<Baseline> {
  const now = new Date();
  const baseline: Baseline = { at: now.toISOString(), month: 0, pending: 0, day: 0 };
  if (!hasHistory) return baseline;
  const mail = getOblienClient().mail;
  const usage = await mail.usage.get(namespace);
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const dayStart = now.getTime() - 86400000;
  let cursor: string | undefined;
  const seen = new Set<string>();
  let recent = 0;
  let pending = 0;
  while (recent < usage.used24h + usage.reserved24h || pending < usage.reservedPeriod) {
    const page = await mail.messages.list(namespace, { cursor, limit: 100 });
    const rows: Parameters<typeof repos.managedMail.importSubmissions>[0] = [];
    for (const receipt of page.data) {
      const createdAt = new Date(receipt.createdAt);
      const status = chargeState(receipt);
      if (status === "released" || (+createdAt < dayStart && (status !== "pending" || +createdAt < monthStart))) continue;
      rows.push({ organizationId: org, requestId: "historical-" + receipt.id, receiptId: receipt.id,
        payloadHash: "", recipients: receipt.recipients, createdAt, status });
      if (+createdAt >= dayStart) recent += receipt.recipients;
      if (+createdAt >= monthStart && status === "pending") pending += receipt.recipients;
    }
    await repos.managedMail.importSubmissions(rows);
    if (!page.nextCursor) break;
    if (seen.has(page.nextCursor)) throw new AppError("Unexpected mail pagination cursor.", 502);
    cursor = page.nextCursor;
    seen.add(cursor);
  }
  const imported = await repos.managedMail.submissionTotals(org, undefined, new Date(monthStart), new Date(dayStart));
  // A provider may retain an aggregate longer than its itemized delivery records.
  baseline.month = Math.max(0, usage.usedPeriod - imported.accepted);
  baseline.pending = Math.max(0, usage.reservedPeriod - imported.pending);
  baseline.day = Math.max(0, usage.used24h + usage.reserved24h - imported.day);
  baseline.pendingDay = Math.max(0, usage.reserved24h - imported.pendingDay);
  baseline.outstanding = Math.max(0, (usage.reserved ?? usage.reservedPeriod) - await repos.managedMail.outstandingRecipients(org));
  return baseline;
}

async function planUsage(owner: SendingOwner, baseline: Baseline | null | undefined, now: Date) {
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const day = new Date(now.getTime() - 86400000);
  const totals = await repos.managedMail.submissionTotals(owner.org, owner.serviceId, month, day);
  if (!owner.serviceId && baseline) {
    // Old provider usage was workspace-owned. It ages out of its existing windows.
    const at = Date.parse(baseline.at);
    if (at >= +month) {
      totals.accepted += baseline.month;
      totals.pending += baseline.pending;
    }
    if (at >= +day && baseline.day) {
      totals.day += baseline.day;
      totals.pendingDay += baseline.pendingDay ?? 0;
      if (!totals.firstInDay || at < Date.parse(totals.firstInDay)) totals.firstInDay = baseline.at;
    }
  }
  return totals;
}

// Explicit projection keeps any future provider diagnostics out of the dashboard.
function queueCounters({
  pendingRecipients, oldestPendingAgeSeconds, unknownMessages, acceptedRecipients, recipientsPerSecond,
  submissionFailures, deliveryFailures, bounces, complaints, suppressed,
}: MailQueueCounters) {
  return {
    pendingRecipients, oldestPendingAgeSeconds, unknownMessages, acceptedRecipients, recipientsPerSecond,
    submissionFailures, deliveryFailures, bounces, complaints, suppressed,
  };
}

export async function sendingQueue(owner: SendingOwner): Promise<MailQueueSnapshot | null> {
  if (!owner.enabled) return null;
  const stats = await getOblienClient().mail.queue.get(owner.namespace);
  const { enabled, paused, hold, queueSeconds, maxPendingRecipients, availableRecipients, effectivePerSecond } = stats.marketingLimit;
  return {
    asOf: stats.asOf,
    total: queueCounters(stats.total),
    transactional: queueCounters(stats.transactional),
    marketing: queueCounters(stats.marketing),
    marketingLimit: { enabled, paused, hold, queueSeconds, maxPendingRecipients, availableRecipients, effectivePerSecond },
  };
}

export async function sendingUsage(owner: SendingOwner) {
  const baseline = (await repos.managedMail.account(owner.org))?.sendingBaseline;
  if (!baseline && !owner.serviceId) {
    const [usage, grant] = await Promise.all([getOblienClient().mail.usage.get(owner.namespace), sendingEntitlement(owner)]);
    return { ...usage, policy: { ...usage.policy, recipientsPerMinute: grant ? mailEntitlementLimits(grant).recipientsPerMinute : 0 } };
  }
  const now = new Date();
  const [usage, grant, reserved, upstream, extra] = await Promise.all([
    planUsage(owner, baseline, now), sendingEntitlement(owner), repos.managedMail.outstandingRecipients(owner.org, owner.serviceId),
    baseline ? getOblienClient().mail.tenants.getPolicy(owner.namespace) : null,
    repos.managedMail.packAllowance(owner.org, owner.serviceId, now),
  ]);
  const limits = grant && mailEntitlementLimits(grant);
  const month = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const nextMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  const periodEnd = grant ? new Date(Math.min(nextMonth, +grant.until)).toISOString() : null;
  const carry = !owner.serviceId && baseline && Date.parse(baseline.at) >= month ? baseline.outstanding ?? baseline.pending : 0;
  return {
    usedPeriod: usage.accepted, reservedPeriod: usage.pending, reserved: reserved + carry,
    used24h: usage.day - usage.pendingDay, reserved24h: usage.pendingDay,
    nextDailyReset: usage.firstInDay ? new Date(Date.parse(usage.firstInDay) + 86400000).toISOString() : null,
    periodReset: periodEnd,
    policy: { period: limits ? limits.recipients + extra : 0, daily: limits?.dailyRecipients ?? 0, domains: limits?.domains ?? 0,
      recipientsPerMinute: limits?.recipientsPerMinute ?? 0,
      keys: 0, burst: upstream?.burst ?? 0, revision: upstream?.revision ?? 0, periodStart: new Date(month).toISOString(), periodEnd,
      // The provider burst and marketing policy span the workspace.
      ...(upstream?.marketing && { marketing: upstream.marketing }),
    },
  };
}

export async function hasDirectSendingKeys(namespace: string) {
  const keys = await getOblienClient().mail.keys.list(namespace, { limit: 1 });
  if (!keys.success) throw new AppError("Unable to verify mail credentials.", 503);
  return keys.data.length > 0 || !!keys.nextCursor;
}

/** Hold the same sending lock as key creation, the historical snapshot and reservations. */
export async function enablePlanAccounting(org: string, namespace: string) {
  const account = await repos.managedMail.account(org);
  if (account?.sendingBaseline) return account.sendingBaseline;
  if (!account) throw new AppError("Enable sending for this mail plan first.", 409);
  if (account.sendingEnabled && await hasDirectSendingKeys(namespace))
    throw new AppError("Switch to the OpenShip API relay, then revoke existing direct sending keys and mailbox SMTP passwords in Sending before adding a mail plan or sending attachments.", 409, "mail_direct_keys_active");
  const sendingBaseline = await captureSendingBaseline(org, namespace, account.sendingEnabled);
  await repos.managedMail.updateAccount(org, { sendingBaseline });
  return sendingBaseline;
}

export const sendingLock = (org: string) => createProvisionLock(sendingLockKey(org));
const replayWindow = 15 * 60_000;
const clearReplay = { replayEncrypted: null, replayExpiresAt: null };

function replayKey(owner: SendingOwner, requestId: string, payloadHash: string) {
  return createHmac("sha256", env.BETTER_AUTH_SECRET)
    .update(JSON.stringify(["managed-mail:replay:v1", owner.org, owner.serviceId ?? null, requestId, payloadHash]))
    .digest();
}

// Provider-accounted sends have no local submission row. Keep just a receipt
// reference for an exact retry during the same short recovery window.
function recentReceipt(org: string, domainId: string, requestId: string, payloadHash: string) {
  const key = createHash("sha256")
    .update(JSON.stringify([org, domainId, requestId, payloadHash]))
    .digest("hex");
  const store = () => cacheStore<string>("managed-mail:receipt");
  return {
    async read() {
      try {
        return await (await store()).get(key);
      } catch (error) {
        diagnostics.warn("managed-mail", "Could not look up a recent mail receipt.", {}, error);
        return null;
      }
    },
    async remember(id: string) {
      try {
        await (await store()).set(key, id, replayWindow / 1000);
      } catch (error) {
        // A cache fault must never turn a successful send into a failed request.
        diagnostics.warn("managed-mail", "Could not cache a recent mail receipt.", {}, error);
      }
    },
  };
}

function definitelyRejected(error: unknown) {
  if (!(error instanceof OblienError)) return false;
  if (error.status === 402) return error.code === "mail_insufficient_credits" || error.code === "mail_credit_quota_exhausted";
  if (error.status === 409) return error.code === "mail_idempotency_conflict";
  return [400, 401, 403, 404, 413, 422, 429].includes(error.status ?? 0);
}

type Sender = Omit<SendingAuthority, "domainId"> & { domain: SendingDomain };

export function submitForPlan(owner: SendingOwner, message: Message, requestId: string, sender: Sender) {
  const extra = attachmentSendsPerRecipient(message);
  return sendingLock(owner.org).run(() => submitLocked(owner, message, requestId, sender, extra));
}

/** A verified renewal can precede the webhook that extends the provider's
 * sending window. Only repair an expired policy, preserving stricter limits
 * and all operator holds. A failed revision check leaves reconciliation to the worker. */
async function refreshExpiredAllowance(owner: SendingOwner, resetAt: number, perPlan: boolean) {
  const tenants = getOblienClient().mail.tenants;
  const current = await tenants.getPolicy(owner.namespace);
  if (Date.parse(current.periodEnd ?? "") !== resetAt) return false;
  const next = await workspaceSendingAllowance(owner.org, perPlan);
  if (!next?.funded.has(owner.serviceId ?? null) || Date.parse(next.policy.periodEnd) <= Date.now()) return false;
  await tenants.updatePolicy(owner.namespace, {
    ...current,
    period: Math.min(current.period, next.policy.period),
    daily: Math.min(current.daily, next.policy.daily),
    periodStart: next.policy.periodStart,
    periodEnd: next.policy.periodEnd,
  });
  return true;
}

async function sendWithRenewal(
  owner: SendingOwner, perPlan: boolean, submit: () => Promise<Receipt>,
) {
  try {
    return await submit();
  } catch (error) {
    if (!owner.enabled || !(error instanceof OblienError) || error.status !== 429 || error.code !== "mail_quota_exhausted")
      throw error;
    const resetAt = (error.details as { resetAt?: unknown } | undefined)?.resetAt;
    const end = typeof resetAt === "string" ? Date.parse(resetAt) : NaN;
    if (!(end <= Date.now())) throw error;
    const refreshed = await refreshExpiredAllowance(owner, end, perPlan).catch(cause => {
      // Preserve the definitive refusal so the original reservation can be released.
      diagnostics.warn("managed-mail", "Sending window refresh will retry.", { namespace: owner.namespace }, cause);
      return false;
    });
    if (!refreshed) throw error;
    return submit();
  }
}

/** All callers, including recovery, hold the same cross-replica workspace lock. */
async function submitLocked(owner: SendingOwner, message: Message, requestId: string, { domain, ...actor }: Sender, extraPerRecipient: number) {
  const provider = getOblienClient().mail.messages;
  const grant = await sendingEntitlement(owner);
  if (!grant) throw new AppError("This mail plan is inactive.", 403);
  // Operator pauses take effect even when the provider is temporarily unavailable.
  const account = await repos.managedMail.account(owner.org);
  if (account?.newsletterSetup === "paused" && (message.category === "marketing" || message.unsubscribeUrl || message.listId))
    throw new AppError("Newsletters are paused for this workspace.", 403, "mail_marketing_paused");
  const payloadHash = createHash("sha256").update(JSON.stringify(message, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value)).digest("hex");
  // During DNS re-verification, only an exact, already submitted message can
  // return a receipt. Never dispatch a message to discover its outcome.
  const checkingDns = domain.state === "pending_dns" || domain.state === "verifying";
  const previous = (domain.state === "ready" || checkingDns) && account?.sendingBaseline
    ? await repos.managedMail.submission(owner.org, requestId) : null;
  if (previous && (previous.serviceId !== (owner.serviceId ?? null) || previous.payloadHash !== payloadHash))
    throw new AppError("This idempotency key belongs to a different submission.", 409, "mail_idempotency_conflict");
  const receiptId = previous?.receiptId ?? (checkingDns && !previous && !owner.serviceId
    ? await recentReceipt(owner.org, domain.id, requestId, payloadHash).read() : null);
  if (receiptId) return provider.get(owner.namespace, receiptId);
  assertDomainReady(domain.state);

  // A single-plan workspace normally relies on upstream recipient counts.
  // Its first file needs local monthly accounting before any provider call.
  const baseline = extraPerRecipient && !owner.serviceId && !account?.sendingBaseline
    ? await enablePlanAccounting(owner.org, owner.namespace)
    : account?.sendingBaseline;
  const recipients = message.to.length + (message.cc?.length ?? 0) + (message.bcc?.length ?? 0);
  const limits = mailEntitlementLimits(grant);
  const admit = () => admitPlanSend(owner, limits.recipientsPerMinute, recipients, requestId, payloadHash);
  const send = () => sendWithRenewal(owner, !!baseline, () =>
    provider.send(owner.namespace, message, { idempotencyKey: requestId }),
  );
  if (!baseline) {
    if (owner.serviceId) throw new AppError("Enable sending for this mail plan first.", 409);
    await admit();
    const receipt = await send();
    await recentReceipt(owner.org, domain.id, requestId, payloadHash).remember(receipt.id);
    return receipt;
  }
  const authority: SendingAuthority = { ...actor, domainId: domain.id };
  const attachmentSends = recipients * extraPerRecipient;
  const now = new Date();
  const dayStart = +now - 86400000;
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const holding = previous?.status === "pending";
  if (!holding || +previous.createdAt < dayStart || +previous.createdAt < monthStart) {
    const usage = await planUsage(owner, baseline, now);
    const addMonth = holding && +previous.createdAt >= monthStart ? 0 : recipients + attachmentSends;
    const addDay = holding && +previous.createdAt >= dayStart ? 0 : recipients;
    const needed = usage.accepted + usage.pending + addMonth - limits.recipients;
    if (usage.day + addDay > limits.dailyRecipients ||
        (needed > 0 && needed > await repos.managedMail.packAllowance(owner.org, owner.serviceId, now)))
      throw new AppError("This mail plan has reached its sending limit.", 429, "mail_quota_exhausted");
    if (!holding) await admit();
    // Persist the exact authorized request with its reservation before the first network write.
    // Never save a bearer credential. Reusing the same request ID is how Oblien returns a lost receipt.
    const reservation = {
      status: "pending" as const, createdAt: now, checkedAt: now,
      // Rechecking quota at a UTC month boundary must never extend the retention window.
      ...(!holding && {
        replayExpiresAt: new Date(+now + replayWindow),
        replayEncrypted: encryptWithKey(replayKey(owner, requestId, payloadHash), JSON.stringify({ message, authority })),
      }),
    };
    if (previous) await repos.managedMail.updateSubmission(owner.org, requestId, reservation);
    else await repos.managedMail.reserveSubmission({ organizationId: owner.org, serviceId: owner.serviceId,
      requestId, payloadHash, recipients, attachmentSends, ...reservation });
  } else {
    await repos.managedMail.updateSubmission(owner.org, requestId, { checkedAt: now });
  }
  let receipt: Receipt;
  try {
    receipt = await send();
  } catch (error) {
    // A refusal on a later retry cannot disprove acceptance of an earlier timed-out attempt.
    if (!holding && definitelyRejected(error))
      await repos.managedMail.updateSubmission(owner.org, requestId, { status: "released", ...clearReplay });
    throw error;
  }
  const historical = Date.parse(receipt.createdAt) < Date.parse(baseline.at) &&
    (await repos.managedMail.submissionByReceipt(owner.org, receipt.id))?.requestId === "historical-" + receipt.id;
  if (historical) {
    await repos.managedMail.updateSubmission(owner.org, requestId, { status: "released", ...clearReplay });
  } else {
    await repos.managedMail.updateSubmission(owner.org, requestId, {
      ...clearReplay, receiptId: receipt.id, status: chargeState(receipt), createdAt: new Date(receipt.createdAt),
    });
  }
  return receipt;
}

export function publicReceipt({ id, state, reason, category, metadata }: Receipt): ManagedMailReceipt {
  return { id, state, reason, ...(category && { category }), ...(metadata && { metadata }) };
}

export async function sendingReceipt(owner: SendingOwner, id: string) {
  const row = await repos.managedMail.submissionByReceipt(owner.org, id);
  if ((row?.serviceId ?? null) !== (owner.serviceId ?? null)) throw new AppError("Delivery receipt not found.", 404);
  const receipt = await getOblienClient().mail.messages.get(owner.namespace, id);
  if (!row) {
    const baseline = (await repos.managedMail.account(owner.org))?.sendingBaseline;
    if (baseline && !(Date.parse(receipt.createdAt) < Date.parse(baseline.at))) throw new AppError("Delivery receipt not found.", 404);
  } else await repos.managedMail.settleReceipt(owner.org, id, chargeState(receipt));
  return publicReceipt(receipt);
}

async function recoverSubmission(org: string, requestId: string, cutoff: Date) {
  await sendingLock(org).run(async () => {
    // The original request, another replica or a manual retry may have finished while we waited.
    const row = await repos.managedMail.submission(org, requestId);
    if (!row?.replayEncrypted || row.checkedAt >= cutoff) return;
    await repos.managedMail.updateSubmission(org, requestId, { checkedAt: new Date() });
    if (!row.replayExpiresAt || +row.replayExpiresAt <= Date.now()) return;
    const owner = await sendingOwner(org, row.serviceId ?? undefined);
    if ((owner.serviceId ?? null) !== row.serviceId || !owner.enabled) throw new Error("Inactive mail service.");
    const { message, authority }: { message: Message; authority: SendingAuthority } = JSON.parse(
      decryptWithKey(replayKey(owner, requestId, row.payloadHash), row.replayEncrypted),
    );
    const domain = await replayDomain(owner, authority, message.from);
    if (!domain) throw new Error("Mail submission authority changed.");
    if (+row.replayExpiresAt > Date.now())
      await submitLocked(owner, message, requestId, { ...authority, domain }, attachmentSendsPerRecipient(message));
  });
}

export async function reconcileSendingReceipts() {
  const cutoff = new Date(Date.now() - 60000);
  const deadline = Date.now() + 40000;
  // Stop automatic submission after the retry window. Expiry removes content, never evidence of a possible charge.
  const expired = await repos.managedMail.expireReplays(new Date());
  for (const row of expired)
    diagnostics.warn("managed-mail", "Unconfirmed mail submission needs provider review.", row);
  let failed = 0;
  do {
    const replays = await repos.managedMail.dueReplays(2, cutoff);
    const recovered = await Promise.allSettled(replays.map(row => recoverSubmission(row.organizationId, row.requestId, cutoff)));
    failed += recovered.filter(result => result.status === "rejected").length;
    const rows = await repos.managedMail.pendingReceipts(16, cutoff);
    if (!rows.length && !replays.length) break;
    const results = await Promise.allSettled(rows.map(async row => {
      await repos.managedMail.updateSubmission(row.organizationId, row.requestId, { checkedAt: new Date() });
      const receipt = await getOblienClient().mail.messages.get(sendingNamespace(row.organizationId), row.receiptId!);
      await repos.managedMail.settleReceipt(row.organizationId, row.receiptId!, chargeState(receipt));
    }));
    failed += results.filter(result => result.status === "rejected").length;
  } while (Date.now() < deadline);
  if (failed) throw new Error(`Could not reconcile ${failed} mail delivery receipts. The next run will retry.`);
}
