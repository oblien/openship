import type { BillingPendingCheckout, ManagementState } from "@repo/contracts";
import type { BillingState } from "./api/billing";

/** Keep unreadable receipts in recovery without presenting a charge. */
export function hasCheckoutStatus(item: BillingPendingCheckout): boolean {
  return item.state !== "unavailable";
}

/** Provider subscription states that require payment recovery, including renewals. */
export function subscriptionNeedsPayment(status?: string | null): boolean {
  return status === "past_due" || status === "unpaid" || status === "incomplete";
}

/** The renewal phase can change before the subscription status catches up. */
export function managementNeedsPayment(
  state?: Pick<ManagementState, "pendingCheckout" | "change" | "subscription"> | null,
): boolean {
  if (state?.pendingCheckout || state?.change?.paymentUrl) return true;
  const subscription = state?.subscription;
  if (subscription?.renewalGrace) return subscription.renewalGrace.phase === "retrying";
  return subscriptionNeedsPayment(subscription?.status);
}

/** Complimentary grants provide a plan without a paid provider subscription. */
export function needsCloudPlan(state: Pick<BillingState, "tier" | "subscription" | "complimentary">): boolean {
  if (state.complimentary) return false;
  if (state.subscription) return state.subscription.status === "canceled";
  return state.tier === "free" || state.subscription === null;
}

export function hasUnlimitedCloudCredits(state: BillingState): boolean {
  return state.tier === "enterprise" && !needsCloudPlan(state) && state.status === "active" && state.balance.unlimited === true;
}

/** A saved monthly plan remains monthly while live coverage is unavailable. */
export function isMonthlyCloudPlan(state: Pick<BillingState, "compute" | "plan">): boolean {
  return (state.compute?.billingMode ?? state.plan?.billingMode) === "monthly";
}

export function monthlyCoverageStatus(compute: NonNullable<BillingState["compute"]>) {
  if (compute.covered) return "covered";
  if (compute.renewalGraceUntil && Date.parse(compute.renewalGraceUntil) > Date.now()) return "renewalPending";
  return "needsAttention";
}

/** Usage has a percentage only when the provider supplies a finite allowance. */
export function cloudUsagePercent(state: BillingState): number | null {
  if (state.compute || isMonthlyCloudPlan(state)) return null;
  const { quotaLimit, quotaUsed } = state.balance;
  if (quotaLimit === null || quotaLimit <= 0 || !Number.isFinite(quotaLimit) || !Number.isFinite(quotaUsed)) return null;
  return Math.min(100, Math.max(0, quotaUsed / quotaLimit * 100));
}

/** Do not hide invoices or purchased credits from an earlier billing customer. */
export function isNewCloudCustomer(state: BillingState): boolean {
  return state.tier === "free" && state.subscription == null && !state.complimentary
    && !state.workspace?.provisioned
    && (state.capacity?.workspaces?.used ?? 0) === 0
    && state.balance.quotaUsed === 0 && (state.balance.quotaRemaining ?? 0) === 0
    && (state.balance.quotaLimit ?? 0) === 0;
}
