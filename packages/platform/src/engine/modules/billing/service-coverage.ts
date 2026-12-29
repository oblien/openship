import { AppError } from "@repo/core";
import type { ServiceRenewalGrace } from "@repo/contracts";
import type { OblienEntitlement, OblienSubscription } from "../../lib/oblien-billing-api";

/** Call after validating ownership and the product's saved subscription terms.
 * Stripe can advance the invoice dates either before or after the paid boundary. */
export function serviceCoverage(
  namespace: string,
  subscription: NonNullable<OblienSubscription>,
  entitlement: OblienEntitlement,
  now = Date.now(),
): { until: string; renewalGrace?: ServiceRenewalGrace } | null {
  const start = Date.parse(subscription.periodStart ?? "");
  const end = Date.parse(subscription.periodEnd ?? "");
  if (
    entitlement.namespace !== namespace ||
    entitlement.billingMode !== "service" ||
    entitlement.computeCovered !== false ||
    Date.parse(entitlement.periodStart ?? "") !== start ||
    Date.parse(entitlement.periodEnd ?? "") !== end ||
    start >= end
  ) throw new AppError("The service billing cycle could not be verified.", 502, "SERVICE_BILLING_MISMATCH");

  const { servicePaidThrough: paidThrough, renewalGrace: grace } = entitlement;
  if (
    !entitlement.serviceCovered || entitlement.status !== "active" || !paidThrough ||
    !["active", "trialing", "past_due", "unpaid"].includes(subscription.status)
  ) return null;

  // A renewal invoice may already name the next cycle. In that case the
  // previous payment covers up to the new start.
  const paidEnd = Date.parse(paidThrough);
  if (paidEnd !== start && paidEnd !== end) return null;
  if (now < start && paidEnd !== start) return null;
  if (now < paidEnd) return { until: paidThrough };

  if (
    grace?.version !== 1 || grace.namespace !== namespace || grace.state !== "grace" ||
    !grace.eligible || !grace.phase || !grace.deadline ||
    Date.parse(grace.startsAt ?? "") !== paidEnd || !(now < Date.parse(grace.deadline)) ||
    subscription.cancelAtPeriodEnd || subscription.canceledAt || subscription.status === "trialing"
  ) return null;
  return {
    until: grace.deadline,
    renewalGrace: { phase: grace.phase, paidThrough, deadline: grace.deadline },
  };
}
