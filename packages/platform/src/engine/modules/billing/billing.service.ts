/** Customer billing delegates to Oblien Mode B; no Stripe SDK or credit writes. */
import { repos } from "@repo/db";
import { referralCheckoutBinding } from "../referrals/referral-checkout";
import { createHash } from "node:crypto";
import type { CustomSubscriptionSelection } from "@repo/contracts";
import { AppError, PRICING, type CheckoutReturnMode, type PlanTierId } from "@repo/core";
import { env } from "../../config/env";
import type { ExecutionContext as RequestContext } from "../../../context";
import { getOblienBillingApi } from "../../lib/oblien-client";
import { ensureNamespace } from "../../lib/openship-cloud";
import {
  resolveSubscriptionSelection,
  subscriptionMetadata,
  topupOffer,
  subscriptionPlan,
} from "./billing-catalog";
import { syncOblienEntitlement, withCloudBillingLock } from "./billing-oblien-quota";
import { assertComputeBillingOwner } from "../managed-mail/dedicated-contract";
import { listLiveSubscriptions } from "./billing.repository";
import { canStartCloudSubscription, canTopUpCloudSubscription, hasPendingSubscriptionChange, presentCloudSubscription } from "./billing-subscription";
import { fromOblienCredits } from "./billing-credit-units";
import { cloudBillingOwner, ensureDefaultCloudWorkspace, type CloudWorkspaceScope } from "../../lib/cloud-workspace-scope";
import { readCloudWorkspaceHost } from "../../lib/cloud-workspace-host";
import { createProvisionLock } from "../../lib/provision-lock";
import { assertNoOtherSubscriptionCheckout, createTrackedWorkspaceCheckout } from "./workspace-checkout";
import { billingReturnUrl, subscriptionReturnUrls } from "./billing-return-url";

export function assertBillingEnabled(): void {
  if (!env.BILLING_ENABLED) {
    throw new AppError("Billing is not enabled yet. It's coming soon to Openship Cloud.", 403, "BILLING_NOT_ENABLED");
  }
}

export function assertTopupsEnabled(): void {
  assertBillingEnabled();
  if (!env.BILLING_TOPUPS_ENABLED) {
    throw new AppError("One-time credit top-ups are not available yet.", 403, "BILLING_TOPUPS_NOT_ENABLED");
  }
}

function checkoutKey(orgId: string, resource: string, requestKey?: string): string {
  // Scope a caller's key to its authenticated organization and selected purchase.
  // Older clients get a retry window; new clients supply a UUID per purchase.
  const nonce = requestKey ?? String(Math.floor(Date.now() / (15 * 60_000)));
  return "openship:" + createHash("sha256").update(JSON.stringify([orgId, resource, nonce])).digest("hex");
}

/** Serialize purchases across spaces, then recheck the selected workspace
 * under the same lock used by entitlement updates and complimentary grants. */
async function withSubscriptionCheckout<T>(
  organizationId: string,
  start: (owner: Awaited<ReturnType<typeof cloudBillingOwner>>, namespace: string) => Promise<T>,
  workspaceId: string | null,
): Promise<T> {
  return createProvisionLock(`billing:subscription-checkout:${organizationId}`).run(async () => {
    await assertNoOtherSubscriptionCheckout(organizationId, workspaceId);
    const namespace = await ensureNamespace(organizationId, workspaceId);
    return withCloudBillingLock(organizationId, async (sync) => {
      const owner = await assertBillingOwnerAvailable(organizationId, workspaceId);
      if (hasPendingSubscriptionChange(owner.workspace?.subscriptionChange))
        throw new AppError("Finish or cancel this server's pending plan change first.", 409, "BILLING_PLAN_CHANGE_PENDING");
      const { grant, subscription } = await sync({ syncResourceLimits: false });
      if (grant) {
        throw new AppError("This workspace has a complimentary plan. Contact support to change it.", 409, "BILLING_COMPLIMENTARY_PLAN");
      }
      if (!canStartCloudSubscription(subscription)) {
        throw new AppError("Use Change plan to review the prorated price for this subscription. No new charge was created.", 409, "BILLING_PLAN_CHANGE_UNAVAILABLE");
      }
      return start(owner, namespace);
    }, workspaceId);
  });
}

async function assertBillingOwnerAvailable(orgId: string, workspaceId?: CloudWorkspaceScope) {
  const owner = await cloudBillingOwner(orgId, workspaceId);
  assertComputeBillingOwner(owner.namespace);
  if (owner.workspace?.deletionInProgress) throw new AppError("This workspace is being deleted", 409, "CLOUD_WORKSPACE_DELETING");
  return owner;
}

export async function createCheckoutSession(
  ctx: Pick<RequestContext, "userId" | "organizationId">,
  planTierId: PlanTierId,
  interval: "monthly" | "annual",
  requestKey?: string,
  workspaceId?: CloudWorkspaceScope,
  custom?: CustomSubscriptionSelection,
  referralCode?: string,
  returnMode?: CheckoutReturnMode,
  surface?: "oblien-portal",
): Promise<{ checkoutUrl: string; checkoutId: string }> {
  assertBillingEnabled();
  const { offer, customLimits } = await resolveSubscriptionSelection(planTierId, interval, custom);
  const selected = workspaceId ?? (await ensureDefaultCloudWorkspace(ctx.organizationId)).id;
  const owner = await assertBillingOwnerAvailable(ctx.organizationId, selected);
  return withSubscriptionCheckout(ctx.organizationId, async (currentOwner, namespace) => {
    if (currentOwner.workspace) {
      const { provider } = await readCloudWorkspaceHost(ctx.organizationId, currentOwner.workspace.id);
      const diskGb = offer.resourceLimits?.max_total_disk_gb;
      if (provider && diskGb != null && diskGb * 1024 < provider.allocation.diskMb) {
        throw new AppError("A workspace disk cannot be shrunk in place. Move its data to a smaller workspace before purchasing this plan.", 409, "CLOUD_WORKSPACE_DISK_SHRINK");
      }
    }
    await getOblienBillingApi().assertResellerSupport();
    const referral = referralCheckoutBinding({ enabled: env.REFERRALS_ENABLED, namespace: env.REFERRAL_NAMESPACE,
      userId: ctx.userId, memberIds: env.REFERRALS_ENABLED ? (await repos.member.listByOrganization(ctx.organizationId)).map(member => member.userId) : [],
      offer, interval, referralCode });
    const result = await createTrackedWorkspaceCheckout(currentOwner.workspace, {
      ...referral,
      namespace,
      kind: "subscription",
      offer,
      metadata: { ...subscriptionMetadata(planTierId, ctx.organizationId, namespace, customLimits), ...(owner.workspaceId ? { openship_workspace: owner.workspaceId } : {}) },
      billingInterval: interval === "annual" ? "yearly" : "monthly",
      ...subscriptionReturnUrls(ctx.organizationId, {
        service: "compute", workspaceId: owner.workspaceId, tier: planTierId, interval, offer: offer.reference!,
      }, returnMode),
      ...(surface === "oblien-portal" && { cancelUrl: "https://oblien.com/apps/namespace" }),
      idempotencyKey: checkoutKey(
        ctx.organizationId,
        `subscription:${owner.workspaceId ? `${namespace}:` : ""}${offer.reference}:${interval}`,
        requestKey,
      ),
    }, surface === "oblien-portal");
    return { checkoutUrl: result.url, checkoutId: result.checkoutId };
  }, owner.workspaceId);
}

export async function createTopupCheckoutSession(ctx: RequestContext, packId: string, requestKey?: string, workspaceId?: CloudWorkspaceScope): Promise<{ checkoutUrl: string }> {
  assertTopupsEnabled();
  await assertBillingOwnerAvailable(ctx.organizationId, workspaceId);
  const offer = topupOffer(packId);
  const namespace = await ensureNamespace(ctx.organizationId, workspaceId);
  const owner = await cloudBillingOwner(ctx.organizationId, workspaceId);
  return withCloudBillingLock(ctx.organizationId, async sync => {
  await assertBillingOwnerAvailable(ctx.organizationId, owner.workspaceId);
  const currentOwner = await cloudBillingOwner(ctx.organizationId, owner.workspaceId);
  const { subscription, entitlement } = await sync({ syncResourceLimits: false });
  if (!canTopUpCloudSubscription(subscription, entitlement)) {
    if (entitlement.billingMode === "monthly" || subscription?.offer?.billingMode === "monthly")
      throw new AppError("Monthly servers do not use compute-credit top-ups. Review this server's coverage in Billing.", 409, "BILLING_TOPUPS_NOT_APPLICABLE");
    throw new AppError("An active Cloud subscription is required before adding credits", 402, "CLOUD_PLAN_REQUIRED");
  }
  await getOblienBillingApi().assertResellerSupport();
  const result = await createTrackedWorkspaceCheckout(currentOwner.workspace, {
    namespace,
    kind: "topup",
    offer,
    metadata: {
      openship_organization: ctx.organizationId,
      openship_namespace: namespace,
      ...(owner.workspaceId ? { openship_workspace: owner.workspaceId } : {}),
      openship_pack: packId,
    },
    successUrl: `${billingReturnUrl("overview", ctx.organizationId, owner.workspaceId)}&topup=success&session_id={CHECKOUT_SESSION_ID}`,
    cancelUrl: `${billingReturnUrl("overview", ctx.organizationId, owner.workspaceId)}&topup=cancelled`,
    idempotencyKey: checkoutKey(ctx.organizationId, `topup:${owner.workspaceId ? `${namespace}:` : ""}${offer.reference}`, requestKey),
  });
  return { checkoutUrl: result.url };
  }, owner.workspaceId);
}

export async function listActiveCreditPacks() {
  return PRICING.creditPacks.map((pack) => ({
    id: pack.id,
    name: topupOffer(pack.id).name,
    credits_milli: pack.creditsMilli,
    price_cents: pack.priceCents,
    sortOrder: pack.sortOrder,
    explains: topupOffer(pack.id).description ?? null,
  }));
}

export async function getCheckoutStatus(orgId: string, checkoutId: string, workspaceId?: CloudWorkspaceScope) {
  const namespace = await ensureNamespace(orgId, workspaceId);
  const { checkout } = await getOblienBillingApi().getCheckout(namespace, checkoutId);
  if (checkout.fulfilled) {
    const owner = await cloudBillingOwner(orgId, workspaceId);
    if (owner.workspaceId) {
      await syncOblienEntitlement(orgId, { workspaceId: owner.workspaceId });
      const { requestPaidWorkspaceProvisioning } = await import("../cloud-workspaces/cloud-workspace.service");
      await requestPaidWorkspaceProvisioning(orgId, owner.workspaceId);
    }
  }
  const { namespaceCreditsGranted, ...state } = checkout;
  return { ...state, creditsGranted: fromOblienCredits(namespaceCreditsGranted) };
}

// Disabling new purchases must not prevent existing customers from stopping
// renewal or managing their invoices/payment details.
export async function createPortalSession(orgId: string, workspaceId?: CloudWorkspaceScope): Promise<{ portalUrl: string }> {
  const owner = await assertBillingOwnerAvailable(orgId, workspaceId);
  const namespace = await ensureNamespace(orgId, owner.workspaceId);
  const result = await getOblienBillingApi().createPortal({
    namespace, returnUrl: billingReturnUrl("overview", orgId, owner.workspaceId),
  });
  return { portalUrl: result.url };
}

export async function cancelSubscription(orgId: string, workspaceId?: CloudWorkspaceScope) {
  await assertBillingOwnerAvailable(orgId, workspaceId);
  const namespace = await ensureNamespace(orgId, workspaceId);
  return withCloudBillingLock(orgId, async () => {
  await assertBillingOwnerAvailable(orgId, workspaceId);
  await assertRenewalChangeAvailable(orgId, workspaceId);
  const result = await getOblienBillingApi().cancelSubscription(namespace);
  subscriptionPlan(result.subscription, orgId, namespace);
  const subscription = presentCloudSubscription(result.subscription);
  if (!subscription || (!subscription.cancelAtPeriodEnd && subscription.status !== "canceled")) {
    throw new AppError("Cloud billing did not confirm cancellation. Please retry.", 502, "OBLIEN_BILLING_INVALID_RESPONSE");
  }
  return { cancelAt: subscription.cancelAtPeriodEnd ? subscription.currentPeriod.end : subscription.canceledAt, subscription };
  }, workspaceId);
}

export async function resumeSubscription(orgId: string, workspaceId?: CloudWorkspaceScope) {
  await assertBillingOwnerAvailable(orgId, workspaceId);
  const namespace = await ensureNamespace(orgId, workspaceId);
  return withCloudBillingLock(orgId, async () => {
  await assertBillingOwnerAvailable(orgId, workspaceId);
  await assertRenewalChangeAvailable(orgId, workspaceId);
  const result = await getOblienBillingApi().resumeSubscription(namespace);
  subscriptionPlan(result.subscription, orgId, namespace);
  const subscription = presentCloudSubscription(result.subscription);
  if (!subscription || subscription.cancelAtPeriodEnd || subscription.status === "canceled") {
    throw new AppError("Cloud billing did not confirm renewal. Please retry.", 502, "OBLIEN_BILLING_INVALID_RESPONSE");
  }
  return { subscription };
  }, workspaceId);
}

async function assertRenewalChangeAvailable(orgId: string, workspaceId?: CloudWorkspaceScope) {
  const { workspace } = await cloudBillingOwner(orgId, workspaceId);
  if (hasPendingSubscriptionChange(workspace?.subscriptionChange))
    throw new AppError("Finish or cancel the pending plan change before changing renewal.", 409, "BILLING_PLAN_CHANGE_PENDING");
}
