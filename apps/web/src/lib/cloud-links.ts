import { emailPlansHref, type MailProduct } from "@repo/core/managed-mail";
import { CLOUD_DASHBOARD_URL, migrationHref, type MigrationSourceKind } from "@repo/core";

export function cloudMigrationHref(source?: MigrationSourceKind): string {
  return new URL(migrationHref(source), CLOUD_DASHBOARD_URL).toString();
}

/** Cloud owns authentication and checkout; keep the purchase intent in its URL. */
export function cloudPlanHref(planId?: string, interval?: "monthly" | "annual"): string {
  const url = new URL("/billing/plans", CLOUD_DASHBOARD_URL);
  url.searchParams.set("newServer", "1");
  if (planId) {
    url.searchParams.set("plan", planId);
    url.searchParams.set("startCheckout", "1");
    if (interval) url.searchParams.set("interval", interval);
  }
  return url.toString();
}

export function managePlanHref(plan?: "basic" | "priority", interval?: "monthly" | "annual"): string {
  const url = new URL("/billing/manage", CLOUD_DASHBOARD_URL);
  if (plan) url.searchParams.set("plan", plan);
  if (plan && interval === "annual") url.searchParams.set("interval", interval);
  return url.toString();
}

export function cloudEmailPlanHref(plan?: string | null, product?: MailProduct, storageGB?: number) {
  return new URL(emailPlansHref(plan, null, product, storageGB), CLOUD_DASHBOARD_URL).href;
}
