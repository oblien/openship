import { reportCaughtError } from "@repo/core/diagnostics";
import { cache } from "react";
import {
  CLOUD_API_URL,
  STATIC_SITE_MAX_BYTES,
  STATIC_SITE_MAX_FILES,
  formatMemoryMb,
  annualSavingsPercent,
  pricingUi,
  resolveStandard,
  type AppLocale,
} from "@repo/core";
import { mailTierPrice } from "@repo/core/managed-mail";
import { BillingPlansSchema, parseInput, type BillingPlans } from "@repo/contracts";
import type { Copy } from "@/i18n/copy";

export const UI = pricingUi("en");
export const STANDARD = resolveStandard("en");
export const CURRENCY_LD = "USD";
export type CloudPlan = BillingPlans["plans"][number];
export type PricedPlan = CloudPlan & { price: { monthly: number; annual: number | null } };

export type MailPricing = NonNullable<BillingPlans["mail"]>;

export interface CloudPricing {
  available: boolean;
  annual: BillingPlans["annual"];
  tiers: PricedPlan[];
  freeTier?: CloudPlan;
  customTiers: CloudPlan[];
  management?: BillingPlans["management"];
  mail?: MailPricing;
}

/** Only advertise the translated offer when the publisher and its limits match.
 * A Free account can exist without access to static uploads. */
export function freeStaticPlan(catalog: BillingPlans): CloudPlan | undefined {
  const limits = catalog.freeStaticHosting;
  if (limits?.maxBytes !== STATIC_SITE_MAX_BYTES || limits.maxFiles !== STATIC_SITE_MAX_FILES) return;
  return catalog.plans.find(plan =>
    plan.id === "free" && plan.availableForPurchase !== false && plan.price.monthly === 0 &&
    plan.limits.maxProjects === 1 && plan.limits.workloads.includes("static"),
  );
}

/** A single public catalog feeds checkout, the dashboard, and marketing.
 * React cache shares a snapshot between page and JSON-LD in each render.
 * A failed or older API never falls back to unrelated, hardcoded Cloud prices. */
export const getCloudPricing = cache(async (locale: AppLocale = "en"): Promise<CloudPricing> => {
  try {
    const response = await fetch(
      `${CLOUD_API_URL.replace(/\/$/, "")}/api/billing/plans?locale=${locale}`,
      {
        next: { revalidate: 60 },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json();
    const data = parseInput(BillingPlansSchema, body.data);
    const tiers = data.plans.filter(
      (plan): plan is PricedPlan =>
        plan.price.monthly !== null &&
        plan.price.monthly > 0 &&
        plan.availableForPurchase !== false,
    );
    if (data.provider !== "oblien") throw new Error("Cloud plans unavailable");
    return {
      available: tiers.length > 0,
      annual: data.annual,
      management: data.management,
      mail: data.mail,
      freeTier: freeStaticPlan(data),
      tiers,
      customTiers: data.plans.filter((plan) => plan.price.monthly === null),
    };
  } catch (error) {
    reportCaughtError(error, "web/lib/pricing");
    return {
      available: false,
      annual: { enabled: false, monthsFree: 0 },
      tiers: [],
      customTiers: [],
    };
  }
});

export function money(value: number): string {
  const digits = value % 100 === 0 ? 0 : 2;
  return new Intl.NumberFormat("en", {
    style: "currency",
    currency: CURRENCY_LD,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value / 100);
}
export function priceLd(value: number): string {
  return (value / 100).toFixed(2);
}
export function chooseLabel(name: string): string {
  return UI.ctaChoose.replace(/\{name\}/g, name);
}

export const formatPlanCount = (value: number | null | undefined) =>
  value === undefined ? "Not listed" : value === null ? "No set limit" : value.toLocaleString("en");

export function cloudPlanCapacity(plan: PricedPlan) {
  const pool = plan.resourceLimits;
  return {
    vcpu: pool?.max_total_vcpus != null ? formatPlanCount(pool.max_total_vcpus) : "—",
    ram: pool?.max_total_ram_mb != null ? formatMemoryMb(pool.max_total_ram_mb) : "—",
    disk: pool?.max_total_disk_gb != null ? `${formatPlanCount(pool.max_total_disk_gb)} GB` : "—",
    projects: formatPlanCount(plan.limits.maxProjects),
  };
}

export function cloudPlanSummary(plan: CloudPlan, copy: Copy): string {
  const projects = plan.limits.maxProjects;
  return projects == null
    ? copy("Managed cloud hosting for your projects.")
    : projects === 1
      ? copy("Managed cloud hosting for one project.")
      : copy("Managed cloud hosting for up to {count} projects.", { count: projects });
}

export function priceParts(plan: CloudPlan, interval: "monthly" | "annual" = "monthly") {
  const price = plan.price[interval];
  return {
    amount: price === null ? UI.custom : price === 0 ? UI.free : money(price),
    per: price !== null && price > 0 ? (interval === "annual" ? UI.perYear : UI.perMonth) : null,
  };
}

export function mailFrom(
  mail: MailPricing | undefined,
  product: "sending" | "mailboxes",
): string | null {
  const prices = mail?.tiers
    .filter((tier) => tier.checkoutPlan)
    .map((tier) => mailTierPrice(tier, product));
  return prices?.length ? money(Math.min(...prices)) : null;
}

export function cloudFrom(pricing: CloudPricing): string | null {
  const plan = startingCloudPlan(pricing);
  return plan ? money(plan.price.monthly) : null;
}
export function startingCloudPlan(
  pricing: CloudPricing,
  interval: "monthly" | "annual" = "monthly",
): PricedPlan | null {
  if (!pricing.available) return null;
  return pricing.tiers.reduce<PricedPlan | null>(
    (lowest, plan) =>
      plan.price[interval] != null && (!lowest || plan.price[interval]! < lowest.price[interval]!)
        ? plan
        : lowest,
    null,
  );
}
/** "Save N%" for the Yearly toggle, from the live plan prices. "Save up to N%"
 * when plans save different amounts; null when no plan is cheaper yearly. */
export function annualSavingsBadge(pricing: CloudPricing, copy: Copy): string | null {
  if (!pricing.annual.enabled) return null;
  const percents = pricing.tiers
    .map((plan) => annualSavingsPercent(plan.price.monthly, plan.price.annual))
    .filter((percent): percent is number => percent !== null);
  if (percents.length === 0) return null;
  const best = Math.max(...percents);
  return percents.every((percent) => percent === best)
    ? copy("Save {percent}%", { percent: best })
    : copy("Save up to {percent}%", { percent: best });
}
