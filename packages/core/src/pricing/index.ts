/**
 * Pricing — the resolved, localized view of `pricing.json`.
 *
 * ONE editable file (`pricing.json`) owns every number we charge or allow; one
 * file per language (`locales/<lang>.json`) owns every word. Nothing about a
 * price, an allowance, or a plan's copy lives in TypeScript, so publishing a
 * price change is a JSON edit plus a test run — no code reading required.
 *
 * Three surfaces consume this and MUST agree, which is why the copy travels with
 * the catalog instead of living in one app's dictionary: the API
 * (`GET /api/billing/plans`), the dashboard's billing pages, and the marketing
 * site's `/pricing` (which has no i18n framework of its own). UI CHROME — button
 * labels, tab names — stays in each app's own dictionary; only plan-specific copy
 * is here.
 *
 * Enforcement reads `planLimits()`, never the localized view: limits are numbers
 * and must not depend on which language a request arrived in.
 */

import { pricingCatalogSchema, type PricingCatalogRaw, type PricingCreditPackRaw } from "./schema";
import { PAID_MAIL_PLANS, type PaidMailPlan, type MailProduct } from "../mail-server/managed-mail";
import type { WorkloadType } from "../deployment-class";
import { RESOURCE_TIER_SPECS, type FixedResourceTier } from "../resources";

import rawCatalog from "./pricing.json";
import copyEn from "./locales/en.json";
import copyAr from "./locales/ar.json";
import copyDe from "./locales/de.json";
import copyEs from "./locales/es.json";
import copyFr from "./locales/fr.json";
import copyJa from "./locales/ja.json";
import copyPt from "./locales/pt.json";
import copyTr from "./locales/tr.json";
import copyZh from "./locales/zh.json";
import copyRu from "./locales/ru.json";

/* ─── Catalog ─────────────────────────────────────────────────────────────── */

/**
 * Parsed at module load and THROWS on a malformed edit. The catalog is a
 * committed file, so a bad edit is a build-breaking bug that must surface in CI
 * (and locally) rather than degrade a price to `undefined` inside a checkout.
 */
export const PRICING: PricingCatalogRaw = pricingCatalogSchema.parse(rawCatalog);
export { planLimitsSchema } from "./schema";

/** Start the in-app notice and the first email at the same point in the trial. */
export const MANAGEMENT_TRIAL_NOTICE_DAYS = 7;

/** Manage uses the same prepaid discount as Compute, including extra servers. */
export function managementAnnualPrices() {
  const months = 12 - PRICING.annual.monthsFree;
  const { monthlyCents, priorityMonthlyCents, extraServerMonthlyCents } = PRICING.management;
  return {
    basicCents: monthlyCents * months,
    priorityCents: priorityMonthlyCents * months,
    extraServerCents: extraServerMonthlyCents * months,
  };
}

export function managementPricing(yearlyAvailable: boolean) {
  return {
    ...PRICING.management,
    ...(PRICING.annual.enabled && yearlyAvailable && { annual: managementAnnualPrices() }),
  };
}

/** Older billing APIs advertise a single allowance for both Manage plans. */
export function managementIncludedServers(
  pricing: { includedServers: number; priorityIncludedServers?: number },
  plan: "basic" | "priority",
) {
  return plan === "priority"
    ? (pricing.priorityIncludedServers ?? pricing.includedServers)
    : pricing.includedServers;
}

/** Plan tier identifier. Mirrors `pricing.json#plans[].id`; the pricing test
 *  asserts the two never drift (a new tier is a compile error, by design). */
export type PlanTierId = "free" | "hobby" | "starter" | "pro" | "team" | "enterprise";

/** Ordered plan ids, display order = catalog order. */
export const PLAN_IDS: readonly PlanTierId[] = PRICING.plans.map((p) => p.id as PlanTierId);

/** The lowest tier — what an org without a subscription is on. */
export const DEFAULT_PLAN_TIER: PlanTierId = "free";

/* ─── Locales ─────────────────────────────────────────────────────────────── */

export const PRICING_LOCALES = ["en", "ar", "de", "es", "fr", "ja", "pt", "tr", "zh", "ru"] as const;
export type PricingLocale = (typeof PRICING_LOCALES)[number];

/** English copy — the source of truth and the fallback for every other locale. */
type PricingCopy = typeof copyEn;
/** A translation may omit any key; the omission falls back to English. */
type PartialCopy = {
  mailProducts?: PricingCopy["mailProducts"];
  mailPlans?: Partial<PricingCopy["mailPlans"]>;
  plans?: Record<string, { name?: string; tagline?: string }>;
  features?: Record<string, string>;
  selfHosted?: Partial<PricingCopy["selfHosted"]>;
  creditPacks?: Record<string, string>;
  ui?: Partial<PricingCopy["ui"]>;
};

const COPY: Record<PricingLocale, PartialCopy> = {
  en: copyEn,
  ar: copyAr,
  de: copyDe,
  es: copyEs,
  fr: copyFr,
  ja: copyJa,
  pt: copyPt,
  tr: copyTr,
  zh: copyZh,
  ru: copyRu,
};

/** Only for subscriptions sold with Mail. Eligibility comes from the saved Compute contract. */
export function includedComputeMail(tier: PlanTierId) {
  if (tier === "free") return null;
  return tier === "enterprise" ? PRICING.mail.plans.included : PRICING.mail.legacyCompute[tier];
}

export function sendingAllowanceCents(recipients: number, centsPerThousand: number) {
  return Math.round(recipients * centsPerThousand / 1000);
}

/** Checkout and the public catalog use the same retail price. */
export function mailMonthlyCents(tier: PaidMailPlan, product: Exclude<MailProduct, "dedicated">) {
  const plan = PRICING.mail.plans[tier];
  return product === "sending"
    ? sendingAllowanceCents(plan.recipients, PRICING.mail.sendingCentsPerThousand)
    : plan.monthlyCents;
}

export function resolveMailPricing(locale: PricingLocale = "en") {
  const { plans, popularTier, features } = PRICING.mail;
  return {
    sendingCentsPerThousand: PRICING.mail.sendingCentsPerThousand,
    recipientPacks: PRICING.mail.recipientPacks,
    features,
    products: COPY[locale].mailProducts ?? copyEn.mailProducts,
    dedicatedStorage: PRICING.mail.dedicated.storage,
    tiers: PAID_MAIL_PLANS.map(id => {
      const plan = plans[id];
      const copy = COPY[locale].mailPlans?.[id] ?? copyEn.mailPlans[id];
      return {
        id, name: copy.name, description: copy.tagline, popular: id === popularTier,
        checkoutPlan: plan.checkoutAvailable ? id : null,
        monthlyCents: mailMonthlyCents(id, "mailboxes"), domains: plan.domains, mailboxes: plan.mailboxes,
        storageMB: plan.storageMB, recipients: plan.recipients, mailboxRecipients: plan.mailboxRecipients,
        recipientsPerMinute: plan.recipientsPerMinute,
        sendingMonthlyCents: mailMonthlyCents(id, "sending"),
      };
    }),
  };
}

/**
 * Narrow any locale-ish string to a supported pricing locale: an exact match,
 * else its base language (`pt-BR` → `pt`), else English. Accepts a raw
 * `Accept-Language` header value — the first tag wins.
 */
export function toPricingLocale(value: string | null | undefined): PricingLocale {
  if (!value) return "en";
  const first = value.split(",")[0]?.trim().toLowerCase() ?? "";
  const exact = PRICING_LOCALES.find((l) => l === first);
  if (exact) return exact;
  const base = first.split("-")[0];
  return PRICING_LOCALES.find((l) => l === base) ?? "en";
}

/**
 * Arabic renders Arabic-Indic digits by default (`٦٠٬٠٠٠`). Every other number
 * in the product is Latin (the dashboard localizes words, not numerals), so
 * pin the numbering system to keep a price legible next to its own currency.
 */
const NUMBER_LOCALE: Partial<Record<PricingLocale, string>> = { ar: "ar-u-nu-latn" };

function formatCount(value: number, locale: PricingLocale): string {
  return new Intl.NumberFormat(NUMBER_LOCALE[locale] ?? locale).format(value);
}

/** Machine sizes are fractional (0.25 vCPU, 0.5 GB) — keep one decimal when it
 *  carries meaning and drop it when it doesn't, so "0.5 vCPU" and "2 vCPU" both
 *  read naturally. */
function formatDecimal(value: number, locale: PricingLocale): string {
  return new Intl.NumberFormat(NUMBER_LOCALE[locale] ?? locale, {
    maximumFractionDigits: Number.isInteger(value) ? 0 : 2,
  }).format(value);
}

/** `{key}` → value. Unknown placeholders are left verbatim so a translation
 *  typo shows up as `{buildMinutes}` in review instead of silently blanking. */
function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key) ? values[key]! : match,
  );
}

function copyFor(locale: PricingLocale): PartialCopy {
  return COPY[locale] ?? COPY.en;
}

function uiString(locale: PricingLocale, key: keyof PricingCopy["ui"]): string {
  return copyFor(locale).ui?.[key] ?? copyEn.ui[key];
}

function planName(planId: string, locale: PricingLocale): string {
  return copyFor(locale).plans?.[planId]?.name ?? copyEn.plans[planId as PlanTierId]?.name ?? planId;
}

function planTagline(planId: string, locale: PricingLocale): string {
  return copyFor(locale).plans?.[planId]?.tagline ?? copyEn.plans[planId as PlanTierId]?.tagline ?? "";
}

function featureTemplate(key: string, locale: PricingLocale): string | null {
  return copyFor(locale).features?.[key] ?? (copyEn.features as Record<string, string>)[key] ?? null;
}

/* ─── Public types ────────────────────────────────────────────────────────── */

/** Declared namespace caps. null inherits Oblien's effective capacity. */
export interface OblienLimits {
  max_workspaces: number | null;
  max_vcpus: number | null;
  max_ram_mb: number | null;
  max_disk_gb: number | null;
  max_total_vcpus: number | null;
  max_total_ram_mb: number | null;
  max_total_disk_gb: number | null;
}

/** Numeric application limits. null removes that separate limit; paid usage
 * still draws from the namespace's credit allowance and shared capacity. */
export interface PlanLimits {
  workloads: readonly WorkloadType[];
  services: boolean;
  /** Concurrent services; several Compose services may share a workspace. */
  runningServices: number | null;
  concurrentBuilds?: number | null;
  maxProjects: number | null;
  /** Preset ceiling for saved offers without explicit service resources. */
  maxResourceTier: FixedResourceTier | null;
  /** Explicit per-service ceiling; null is uncapped, absent retains the saved preset. */
  maxServiceResources?: { cpuCores: number; memoryMb: number } | null;
  /** Legacy display field; paid offers use credits rather than fixed runtime minutes. */
  computeMinutesPerMonth: number | null;
  buildMinutesPerMonth: number | null;
  freeSubdomains: number | null;
  customDomains: number | null;
  seats: number | null;
}

/**
 * A plan resolved for one language. `features` are finished strings (numbers
 * already interpolated and locale-formatted) — the UI renders them verbatim.
 */
export interface PlanDefinition {
  availableForPurchase: boolean;
  id: PlanTierId;
  name: string;
  /**
   * The resolved "Everything in X, plus:" line, or undefined on a tier that
   * inherits nothing.
   *
   * Kept OUT of `features` deliberately. It is a transition, not a feature, and
   * while it sat in the list every surface rendered it with a checkmark beside it —
   * so a sentence ending in a colon read as one of the things you get. Callers
   * render it as a lead-in above the ticked list.
   */
  inheritedFrom?: string;
  /** The tier's one-line pitch. (Named `description` for the pre-catalog API
   *  payload shape, which clients already read.) */
  description: string;
  price: { monthly: number | null; annual: number | null };
  billingMode: "metered" | "monthly";
  /** Milli-credits per period; null when compute is covered by a monthly pool or custom contract. */
  monthlyCredits: number | null;
  oblienLimits: OblienLimits;
  limits: PlanLimits;
  features: readonly string[];
  /** Stable keys aligned with `features`, so clients can group facts without parsing copy. */
  featureKeys: readonly string[];
  popular: boolean;
  support: string;
  contactSales?: string;
}

export interface CreditPackDefinition {
  id: string;
  name: string;
  credits_milli: number;
  price_cents: number;
  sortOrder: number;
  /** Describes how metered credits are used, without promising runtime hours. */
  explains: string;
}

/* ─── Resolution ──────────────────────────────────────────────────────────── */

const PLAN_BY_ID = new Map(PRICING.plans.map((p) => [p.id, p]));

/**
 * Current catalog limits for a tier. Paid reseller subscriptions instead use
 * the immutable limits saved with their offer. An unknown tier string (a stale `plan_tier_id` in the DB, a hand-edited
 * row) falls back to the free tier's limits: the safe direction is the most
 * restrictive one, and it can never be `undefined` at a gate.
 */
export function planLimits(planId: string | null | undefined): PlanLimits {
  const plan = PLAN_BY_ID.get(planId ?? "") ?? PLAN_BY_ID.get(DEFAULT_PLAN_TIER)!;
  return plan.limits;
}

/** Resolve the supplied contract, never substitute current catalog limits for a saved offer. */
export function planServiceResources(limits: Pick<PlanLimits, "maxResourceTier" | "maxServiceResources">): {
  cpuCores: number; memoryMb: number;
} | null {
  if (limits.maxServiceResources !== undefined) return limits.maxServiceResources;
  if (limits.maxResourceTier === null) return null;
  const { cpuCores, memoryMb } = RESOURCE_TIER_SPECS[limits.maxResourceTier];
  return { cpuCores, memoryMb };
}

/** @deprecated Historical display conversion. Not an Oblien metering rate. */
export const MILLI_PER_COMPUTE_MINUTE = 1000;

/**
 * Relative CPU size compared with `low`. This is not a credit metering rate;
 * Oblien bills actual resource usage independently of this display helper.
 */
export function computeUnitsPerMinute(tier: FixedResourceTier): number {
  return RESOURCE_TIER_SPECS[tier].cpuCores / RESOURCE_TIER_SPECS.low.cpuCores;
}

/** Metered namespace credits, in milli-credits. Monthly pools have no credit allowance. */
export function planMonthlyCredits(planId: string | null | undefined): number | null {
  const plan = PLAN_BY_ID.get(planId ?? "") ?? PLAN_BY_ID.get(DEFAULT_PLAN_TIER)!;
  return plan.billing.mode === "monthly" || plan.billing.creditsPerCycle === null ? null : plan.billing.creditsPerCycle * 1000;
}

/** May this tier run that workload? Free ships static-only. */
export function planAllowsWorkload(planId: string | null | undefined, workload: WorkloadType): boolean {
  return planLimits(planId).workloads.includes(workload);
}

/** May this tier run multi-service stacks — Compose, catalog apps, managed DBs? */
export function planAllowsServices(planId: string | null | undefined): boolean {
  return planLimits(planId).services;
}

/**
 * Placeholder values a feature string may interpolate for a given plan.
 *
 * Every per-service machine figure comes from `RESOURCE_TIER_SPECS` — the same
 * table the deploy wizard's picker renders — so the size quoted on the pricing
 * page is a size the customer can actually choose. Publishing raw numbers here
 * is what left the page advertising 64 vCPU while the picker topped out at 2.
 */
function placeholders(plan: PricingCatalogRaw["plans"][number], locale: PricingLocale): Record<string, string> {
  const unlimited = uiString(locale, "unlimited");
  const n = (v: number | null) => (v === null ? unlimited : formatCount(v, locale));
  const { limits } = plan;
  const svc = planServiceResources(limits);
  return {
    credits: n(plan.billing.creditsPerCycle),
    namespaceCpu: n(plan.billing.resourceLimits.max_total_vcpus),
    namespaceRamGb: n(plan.billing.resourceLimits.max_total_ram_mb == null ? null : plan.billing.resourceLimits.max_total_ram_mb / 1024),
    namespaceDiskGb: n(plan.billing.resourceLimits.max_total_disk_gb),
    buildMinutes: n(limits.buildMinutesPerMonth),
    freeSubdomains: n(limits.freeSubdomains),
    customDomains: n(limits.customDomains),
    seats: n(limits.seats),
    runningServices: n(limits.runningServices),
    concurrentBuilds: n(limits.concurrentBuilds ?? null),
    maxProjects: n(limits.maxProjects),
    // Per-SERVICE machine size, not a pool — the copy must say so.
    powerCpu: svc ? formatDecimal(svc.cpuCores, locale) : unlimited,
    powerRamGb: svc ? formatDecimal(svc.memoryMb / 1024, locale) : unlimited,
    computeMinutes: n(limits.computeMinutesPerMonth),
    inherited: plan.inherits ? planName(plan.inherits, locale) : "",
    freeDomainSuffix: PRICING.freeDomainSuffix,
  };
}

/** The one feature key that resolves to a lead-in rather than a bullet. The
 *  schema already refuses it on a tier with no `inherits`. */
const EVERYTHING_IN_KEY = "everythingIn";

/** Resolve one tier's card for a language. */
export function resolvePlan(planId: PlanTierId, locale: PricingLocale = "en"): PlanDefinition {
  const plan = PLAN_BY_ID.get(planId) ?? PLAN_BY_ID.get(DEFAULT_PLAN_TIER)!;
  const values = placeholders(plan, locale);
  const features = plan.features
    .filter((key) => key !== EVERYTHING_IN_KEY)
    .flatMap((key) => {
      const template = featureTemplate(key, locale);
      return template === null ? [] : [{ key, label: fill(template, values) }];
    });
  return {
    id: plan.id as PlanTierId,
    availableForPurchase: plan.availableForPurchase,
    name: planName(plan.id, locale),
    description: planTagline(plan.id, locale),
    price: plan.price,
    billingMode: plan.billing.mode,
    monthlyCredits: planMonthlyCredits(plan.id),
    oblienLimits: { ...plan.billing.resourceLimits },
    limits: plan.limits,
    ...(() => {
      // `everythingIn` is authored inside `features` so the catalog keeps ONE
      // ordered list per tier, but it resolves to its own field — see
      // `inheritedFrom`. Anything else stays a bullet.
      const lead = plan.features.includes(EVERYTHING_IN_KEY)
        ? featureTemplate(EVERYTHING_IN_KEY, locale)
        : null;
      return lead === null ? {} : { inheritedFrom: fill(lead, values) };
    })(),
    features: features.map(({ label }) => label),
    featureKeys: features.map(({ key }) => key),
    popular: plan.popular,
    support: plan.support,
    ...(plan.contactSales ? { contactSales: plan.contactSales } : {}),
  };
}

/** Every tier, in display order, resolved for a language. */
export function resolvePlans(locale: PricingLocale = "en"): PlanDefinition[] {
  return PLAN_IDS.map((id) => resolvePlan(id, locale));
}

/* ─── Campaigns (time-bounded automatic discounts) ────────────────────────── */

export interface ActiveCampaign {
  id: string;
  percentOff: number;
  /** Months the discount lasts per customer; null = subscription lifetime. */
  durationMonths: number | null;
  /** ISO instant the offer closes — for a countdown or a "ends <date>" line. */
  endsAt: string;
  /** Env var naming the Stripe coupon. Resolve server-side only. */
  stripeCouponEnv: string;
}

/**
 * The campaign in effect for a plan at a given instant, or null.
 *
 * `now` is a REQUIRED argument and is never read from the module. Two concrete
 * reasons, both of which would ship a wrong price:
 *
 *   1. This module is imported into browser bundles and into the statically
 *      prerendered marketing site. Anything evaluated at module scope is frozen
 *      at BUILD time — a campaign baked in that way could never expire, and
 *      `export const revalidate` would not help, because re-running a component
 *      re-reads the same frozen constant.
 *   2. A pure function of `now` is testable at a boundary, which is where
 *      discount bugs live.
 *
 * Callers on a request path pass `new Date()`; prerendered pages must render
 * dynamically (or revalidate) for an expiry to ever take effect.
 */
export function activeCampaign(planId: PlanTierId, now: Date): ActiveCampaign | null {
  const plan = PLAN_BY_ID.get(planId);
  // Nothing to discount on a tier with no self-serve price.
  if (!plan || plan.price.monthly === null || plan.price.monthly === 0) return null;

  const t = now.getTime();
  const match = PRICING.campaigns.find((c) => {
    if (Date.parse(c.startsAt) > t || Date.parse(c.endsAt) <= t) return false;
    return c.appliesTo === "all" || c.appliesTo.includes(planId);
  });
  if (!match) return null;

  return {
    id: match.id,
    percentOff: match.percentOff,
    durationMonths: match.durationMonths,
    endsAt: match.endsAt,
    stripeCouponEnv: match.stripeCouponEnv,
  };
}

/** Any campaign live at `now`, for a site-wide banner. */
export function activeCampaigns(now: Date): ActiveCampaign[] {
  const seen = new Set<string>();
  const out: ActiveCampaign[] = [];
  for (const id of PLAN_IDS) {
    const c = activeCampaign(id, now);
    if (c && !seen.has(c.id)) {
      seen.add(c.id);
      out.push(c);
    }
  }
  return out;
}

export interface EffectivePrice {
  /** The catalog price in cents — what gets struck through when discounted. */
  listCents: number | null;
  /** What the customer actually pays now, in cents. Equals `listCents` when
   *  there's no campaign. */
  effectiveCents: number | null;
  campaign: ActiveCampaign | null;
}

/**
 * What a tier costs at `now`, list and effective.
 *
 * Rounds to whole cents the way Stripe does for a percentage coupon (its own
 * rounding is half-up on the minor unit), so the number shown matches the number
 * charged. A tier with no self-serve price passes through untouched.
 */
export function effectiveMonthlyPrice(planId: PlanTierId, now: Date): EffectivePrice {
  const listCents = PLAN_BY_ID.get(planId)?.price.monthly ?? null;
  const campaign = activeCampaign(planId, now);
  if (listCents === null || campaign === null) {
    return { listCents, effectiveCents: listCents, campaign: null };
  }
  const effectiveCents = Math.round(listCents * (1 - campaign.percentOff / 100));
  return { listCents, effectiveCents, campaign };
}

/**
 * Resolve the Stripe coupon id for a live campaign, from the env var the catalog
 * names. Server only, read at call time — same indirection as price ids, so no
 * live coupon id is committed or shipped to a browser.
 *
 * Null means "configured badly": the campaign is live in the catalog but its
 * coupon isn't set. Callers must fall back to charging LIST price rather than
 * guessing, because the alternative is advertising a discount Stripe won't apply.
 */
export function resolveCampaignCouponId(campaign: ActiveCampaign): string | null {
  const value = process.env[campaign.stripeCouponEnv];
  return value && value.trim().length > 0 ? value.trim() : null;
}

/**
 * English-resolved tiers, keyed by id — the back-compatible view server code
 * reads for limits and quota pushes. User-facing surfaces should call
 * `resolvePlans(locale)` so copy arrives in the reader's language.
 */
export const PLANS: Record<PlanTierId, PlanDefinition> = Object.fromEntries(
  PLAN_IDS.map((id) => [id, resolvePlan(id, "en")]),
) as Record<PlanTierId, PlanDefinition>;

/**
 * What every cloud tier includes, resolved once for a language.
 *
 * Rendered as a single block beside the tier grid instead of repeated into each
 * column. Placeholders resolve against the FREE plan — the same choice
 * `resolveSelfHosted` makes — because a line in here is true on every tier, so the
 * lowest one is the honest source for any number it quotes.
 */
export function resolveStandard(locale: PricingLocale = "en"): {
  title: string;
  features: string[];
} {
  const free = PLAN_BY_ID.get(DEFAULT_PLAN_TIER)!;
  const values = placeholders(free, locale);
  return {
    title: uiString(locale, "standardTitle"),
    features: PRICING.standard.features
      .map((key) => {
        const template = featureTemplate(key, locale);
        return template === null ? null : fill(template, values);
      })
      .filter((s): s is string => s !== null),
  };
}

/** The self-hosted card — free forever, not a billable tier. Its numbers come
 *  from the FREE plan, so "10 free subdomains" is stated once in the catalog. */
export function resolveSelfHosted(locale: PricingLocale = "en") {
  const free = PLAN_BY_ID.get(DEFAULT_PLAN_TIER)!;
  const values = placeholders(free, locale);
  const sh = copyFor(locale).selfHosted ?? {};
  return {
    name: sh.name ?? copyEn.selfHosted.name,
    tagline: sh.tagline ?? copyEn.selfHosted.tagline,
    priceLabel: sh.priceLabel ?? copyEn.selfHosted.priceLabel,
    priceNote: sh.priceNote ?? copyEn.selfHosted.priceNote,
    cta: sh.cta ?? copyEn.selfHosted.cta,
    features: PRICING.selfHosted.features
      .map((key) => {
        const template = featureTemplate(key, locale);
        return template === null ? null : fill(template, values);
      })
      .filter((s): s is string => s !== null),
  };
}

/** Top-up packs, resolved for a language and sorted for display. */
export function resolveCreditPacks(locale: PricingLocale = "en"): CreditPackDefinition[] {
  return [...PRICING.creditPacks]
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((pack) => {
      const template =
        copyFor(locale).creditPacks?.[pack.id] ??
        copyEn.creditPacks[pack.id as keyof PricingCopy["creditPacks"]] ??
        "{credits}";
      const amount = formatCount(pack.creditsMilli / 1000, locale);
      const noteTemplate =
        copyFor(locale).ui?.creditPackNote ?? copyEn.ui.creditPackNote;
      return {
        id: pack.id,
        name: fill(template, { credits: amount }),
        explains: noteTemplate,
        credits_milli: pack.creditsMilli,
        price_cents: pack.priceCents,
        sortOrder: pack.sortOrder,
      };
    });
}

/** English-resolved packs — the catalog server code syncs to `credit_pack`. */
export const CREDIT_PACKS: readonly CreditPackDefinition[] = resolveCreditPacks("en");

/** Strings the marketing site and the plan cards need but can't get from an
 *  app dictionary (the marketing site has none). */
export function pricingUi(locale: PricingLocale = "en") {
  return {
    perMonth: uiString(locale, "perMonth"),
    perYear: uiString(locale, "perYear"),
    custom: uiString(locale, "custom"),
    free: uiString(locale, "free"),
    unlimited: uiString(locale, "unlimited"),
    mostPopular: uiString(locale, "mostPopular"),
    monthsFree: fill(uiString(locale, "monthsFree"), { months: formatCount(PRICING.annual.monthsFree, locale) }),
    ctaStart: uiString(locale, "ctaStart"),
    ctaChoose: uiString(locale, "ctaChoose"),
    ctaContact: uiString(locale, "ctaContact"),
    billedMonthly: uiString(locale, "billedMonthly"),
    standardTitle: uiString(locale, "standardTitle"),
    // Campaign strings are returned as TEMPLATES with their placeholders intact,
    // like `ctaChoose`: `{percentOff}`, `{date}` and `{price}` are per-plan and
    // per-render values (the discount differs by tier, the date needs the
    // reader's own date formatting), so the client fills them. Omitting them here
    // is what kept a live campaign's badge and end-date from ever reaching the
    // dashboard even though the copy existed in all nine locales.
    campaignBadge: uiString(locale, "campaignBadge"),
    campaignEnds: uiString(locale, "campaignEnds"),
    wasPrice: uiString(locale, "wasPrice"),
  };
}

/** Is annual billing published? False keeps every annual affordance hidden. */
export const ANNUAL_ENABLED = PRICING.annual.enabled;
/** Months waived on an annual term, for the "N months free" badge. */
export const ANNUAL_MONTHS_FREE = PRICING.annual.monthsFree;
/**
 * Whole-percent saving of an annual term against twelve monthly payments, for
 * the "Save N%" badge. Null when either price is missing or the year is not
 * cheaper, so callers show no badge instead of "Save 0%".
 */
export function annualSavingsPercent(
  monthlyCents: number | null | undefined,
  annualCents: number | null | undefined,
): number | null {
  if (!monthlyCents || !annualCents || monthlyCents <= 0 || annualCents <= 0) return null;
  const percent = Math.round((1 - annualCents / (monthlyCents * 12)) * 100);
  return percent > 0 ? percent : null;
}
/** Suffix of the managed free domain, e.g. `.opsh.io`. */
export const FREE_DOMAIN_SUFFIX = PRICING.freeDomainSuffix;

/* ─── Stripe price ids (server only) ─────────────────────────────────────── */

/**
 * Resolve a tier's Stripe price id from the env var the catalog NAMES, read at
 * call time. Returns null when the tier isn't purchasable (free, enterprise) or
 * when the operator hasn't set the env var — callers must treat null as
 * "not configured" and refuse, never as "free".
 */
export function resolveStripePriceId(
  planId: PlanTierId,
  interval: "monthly" | "annual",
): string | null {
  const envName = PLAN_BY_ID.get(planId)?.stripePriceEnv[interval];
  if (!envName) return null;
  const value = process.env[envName];
  return value && value.trim().length > 0 ? value.trim() : null;
}

/** Same, for a top-up pack. */
export function resolveCreditPackPriceId(packId: string): string | null {
  const envName = PRICING.creditPacks.find((p) => p.id === packId)?.stripePriceEnv;
  if (!envName) return null;
  const value = process.env[envName];
  return value && value.trim().length > 0 ? value.trim() : null;
}

/** The raw pack row (price/credits), for server code that needs the numbers. */
export function creditPack(packId: string): PricingCreditPackRaw | undefined {
  return PRICING.creditPacks.find((p) => p.id === packId);
}

export interface PlanPriceIdValidation {
  /** Labels of purchasable prices with no configured env value, e.g.
   *  "pro.monthly" / "pack_5k" — plus the env var name to set. */
  missing: string[];
}

/**
 * Legacy direct-Stripe configuration helper. Cloud reseller checkout uses
 * dynamic Oblien offers and does not require these historical price IDs.
 */
export function validatePlanPriceIds(): PlanPriceIdValidation {
  const missing: string[] = [];

  for (const plan of PRICING.plans) {
    for (const interval of ["monthly", "annual"] as const) {
      const envName = plan.stripePriceEnv[interval];
      const price = plan.price[interval];
      // Only a published, non-zero price needs a Stripe id. Annual stays unset
      // while `annual.enabled` is false.
      if (!envName || price === null || price === 0) continue;
      if (!resolveStripePriceId(plan.id as PlanTierId, interval)) {
        missing.push(`${plan.id}.${interval} (${envName})`);
      }
    }
  }

  for (const pack of PRICING.creditPacks) {
    if (!resolveCreditPackPriceId(pack.id)) {
      missing.push(`${pack.id} (${pack.stripePriceEnv})`);
    }
  }

  return { missing };
}
