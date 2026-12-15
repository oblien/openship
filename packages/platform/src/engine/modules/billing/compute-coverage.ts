import { isDedicatedMailNamespace } from "../managed-mail/dedicated-contract";
import { includedComputeMail } from "@repo/core";
import { assertOblienEntitlementMatchesSubscription, type OblienEntitlement } from "../../lib/oblien-billing-api";
import { subscriptionPlan } from "./billing-catalog";
import { repos } from "@repo/db";
import { getOblienBillingApi } from "../../lib/oblien-client";

// Manage and included mail can check the same compute space concurrently.
// Only share an outstanding read after each caller resolved its own bindings.
// Never cache a grant, a failure, or a read across organizations.
const pendingEntitlements = new Map<string, Promise<OblienEntitlement>>();
function readCoverage(org: string, namespace: string) {
  const key = JSON.stringify([org, namespace]);
  const pending = pendingEntitlements.get(key);
  if (pending) return pending;
  const request = getOblienBillingApi().getEntitlement(namespace)
    .finally(() => pendingEntitlements.delete(key));
  pendingEntitlements.set(key, request);
  return request;
}

/** Provider-backed Cloud coverage, including legacy paid subscriptions. A paid
 * sibling is sufficient; an unavailable provider is never treated as cancellation. */
async function activeComputeBenefits<T>(
  org: string,
  resolve: (namespace: string, entitlement: OblienEntitlement, until: Date) => T | null | Promise<T | null>,
): Promise<T[]> {
  const [organization, workspaces] = await Promise.all([
    repos.organization.findById(org),
    repos.cloudWorkspace.listByOrganization(org),
  ]);
  const namespaces = new Set(
    [
      organization?.oblienNamespace,
      ...workspaces
        .filter((row) => !row.remote && !row.deletionInProgress && !isDedicatedMailNamespace(row.namespace))
        .map((row) => row.namespace),
    ].filter((value): value is string => !!value),
  );
  const results = await Promise.allSettled(
    [...namespaces].map(async namespace => {
      const entitlement = await readCoverage(org, namespace);
      const until = new Date(entitlement.periodEnd ?? "");
      if (!entitlement.tierId || entitlement.tierId === "free" || entitlement.billingMode === "service" ||
          entitlement.status !== "active" || !(until.getTime() > Date.now())) return null;
      return resolve(namespace, entitlement, until);
    }),
  );
  const benefits: T[] = [];
  for (const result of results) {
    if (result.status === "fulfilled" && result.value !== null) benefits.push(result.value);
  }
  if (!benefits.length) {
    const failure = results.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
  }
  return benefits;
}

export async function paidComputeCoverage(org: string): Promise<Date | null> {
  const ends = await activeComputeBenefits(org, (_namespace, _entitlement, until) => until);
  return ends.reduce<Date | null>((latest, end) => !latest || end > latest ? end : latest, null);
}

/** One shared mail benefit per organization, funded through the winning subscription's own period. */
export async function computeMailCoverage(org: string) {
  const benefits = await activeComputeBenefits(org, async (namespace, entitlement, until) => {
    if (entitlement.billingMode === "monthly" && !entitlement.computeCovered) return null;
    const { subscription } = await getOblienBillingApi().getSubscription(namespace);
    assertOblienEntitlementMatchesSubscription(entitlement, subscription);
    const { tier } = subscriptionPlan(subscription, org, namespace);
    const allowance = includedComputeMail(tier);
    return allowance ? { allowance, until } : null;
  });
  return benefits.sort((a, b) => b.allowance.recipients - a.allowance.recipients ||
    b.until.getTime() - a.until.getTime())[0] ?? null;
}
