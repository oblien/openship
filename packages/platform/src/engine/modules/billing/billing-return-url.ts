import type { CheckoutReturnMode, PlanTierId } from "@repo/core";
import { runtimeTarget } from "../../config/env";

/** A hosted payment must return to the organization that initiated it. */
export function billingReturnUrl(
  tab: "overview" | "plans" | "manage",
  organizationId: string,
  workspaceId?: string,
): string {
  const url = new URL(`/billing/${tab}`, runtimeTarget.dashboard);
  url.searchParams.set("organizationId", organizationId);
  if (workspaceId) url.searchParams.set("workspaceId", workspaceId);
  return url.toString();
}

export function mailReturnUrl(organizationId: string, serviceId?: string) {
  const url = new URL("/emails", runtimeTarget.dashboard);
  url.searchParams.set("organizationId", organizationId);
  if (serviceId) url.searchParams.set("serviceId", serviceId);
  return url.href;
}

type SubscriptionReturn =
  | { service: "compute"; workspaceId?: string; tier: PlanTierId; interval: "monthly" | "annual"; offer: string }
  | { service: "manage" }
  | { service: "mailboxes" | "sending" }
  | { service: "dedicated"; serviceId: string };

/** Only server-resolved purchase data may select a service page. A separate
 * checkout tab gets no account details and cannot attest to the payment. */
export function subscriptionReturnUrls(
  organizationId: string,
  target: SubscriptionReturn,
  mode?: CheckoutReturnMode,
) {
  if (mode === "tab" || mode === "desktop") {
    const back = new URL("/cloud-billing/return", runtimeTarget.dashboard);
    if (mode === "desktop") back.searchParams.set("desktop", "1");
    return { successUrl: back.href, cancelUrl: back.href };
  }
  switch (target.service) {
    case "compute": {
      const { workspaceId, tier, interval, offer } = target;
      const overview = billingReturnUrl("overview", organizationId, workspaceId);
      const plans = billingReturnUrl("plans", organizationId, workspaceId);
      // The provider substitutes the literal, unescaped session placeholder.
      return {
        successUrl: `${overview}&checkout=success&tier=${tier}&interval=${interval}&offer=${encodeURIComponent(offer)}&session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${plans}&checkout=cancelled`,
      };
    }
    case "manage": {
      const back = billingReturnUrl("manage", organizationId);
      return { successUrl: back + "&checkout=success", cancelUrl: back + "&checkout=cancelled" };
    }
    case "dedicated": {
      const back = mailReturnUrl(organizationId, target.serviceId);
      return { successUrl: back, cancelUrl: back };
    }
    case "mailboxes":
    case "sending": {
      const mail = mailReturnUrl(organizationId);
      // Pending intents from before return modes must replay the original URLs.
      const back = mode ? mail + "&mailProduct=" + target.service : mail;
      const sending = target.service === "sending";
      return { successUrl: sending ? back + "&mailView=sending&tab=sending" : back, cancelUrl: back };
    }
  }
}

/** Reuse pre-upgrade URLs verbatim under their original provider idempotency key.
 * Only adding this owner's organization scope is compatible; all other request
 * fields are still checked by the checkout owner's strict comparison. */
export function preserveCheckoutReturnUrls<T extends { successUrl?: string; cancelUrl?: string }>(
  requested: T,
  saved: { successUrl?: string; cancelUrl?: string } | undefined,
  organizationId: string,
): T {
  if (!saved) return requested;
  const compatible = (next: string | undefined, previous: string | undefined) => {
    if (next === previous) return true;
    if (!next || !previous) return false;
    const current = new URL(next);
    const original = new URL(previous);
    if (
      original.searchParams.has("organizationId") ||
      current.searchParams.getAll("organizationId").length !== 1 ||
      current.searchParams.get("organizationId") !== organizationId
    )
      return false;
    current.searchParams.delete("organizationId");
    current.searchParams.sort();
    original.searchParams.sort();
    return current.toString() === original.toString();
  };
  return compatible(requested.successUrl, saved.successUrl) &&
    compatible(requested.cancelUrl, saved.cancelUrl)
    ? { ...requested, successUrl: saved.successUrl, cancelUrl: saved.cancelUrl }
    : requested;
}
