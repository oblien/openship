import type { CloudWorkspaceSummary } from "@repo/contracts";
import { PLAN_IDS, resolvePlan, toPricingLocale } from "@repo/core";

import { planResourceHref, type PlanDetailTab } from "./billing-links";

export type CloudPlanTab = PlanDetailTab;

/** Checkout can persist a space before it has a paid plan or any workloads. */
export function isCloudSpaceDraft(space: CloudWorkspaceSummary | null | undefined): boolean {
  return !!space && space.state === "needs_plan" && space.planTierId === "free" &&
    !space.connectionIssue && !space.resources && space.projectCount === 0;
}

export function cloudSpaceHref(serverId: string, tab?: CloudPlanTab, params?: URLSearchParams) {
  return planResourceHref({ pool: serverId }, tab, params);
}

/** Use catalog names without silently calling an unknown offer Free. */
export function cloudSpacePlanLabel(planId: string, locale: string, fallback: string) {
  const known = PLAN_IDS.find((id) => id === planId);
  return known ? resolvePlan(known, toPricingLocale(locale)).name : fallback;
}
