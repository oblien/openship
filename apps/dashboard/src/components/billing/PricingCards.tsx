"use client";

import { Icon as UiIcon } from "@repo/ui/icons";

import React from "react";
import type { PlanLimits, PlanTierId, pricingUi } from "@repo/core";
import type { BillingPlans, ReferralPublicOffer } from "@repo/contracts";
import { referralEstimate } from "@/components/referrals/referral-presentation";
import { referralPlans } from "@/components/referrals/referral-plans";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { FeatureIllustration, type FeatureIllustrationName } from "@repo/ui/illustrations";
import { PricingCard, PricingCardGrid, PricingCharge } from "./PricingCard";
import { formatPlanMoney } from "./plan-presentation";
import { PlanResources } from "./PlanResources";
import { PlanUsageNote } from "./PlanUsageNote";

type CatalogPlan = BillingPlans["plans"][number];
type CatalogCopy = ReturnType<typeof pricingUi>;
type OptionalCopy = "campaignBadge" | "campaignEnds" | "wasPrice" | "standardTitle";

// Accept readonly catalog fixtures and saved offers that predate the optional copy.
export type ApiPlan = Omit<CatalogPlan, "limits" | "featureKeys" | "inheritedFrom" | "contactSales"> &
  Partial<Pick<CatalogPlan, "inheritedFrom" | "contactSales">> & {
    limits: PlanLimits;
    featureKeys?: readonly string[];
  };
export type ApiPricingUi = Omit<CatalogCopy, OptionalCopy> & Partial<Pick<CatalogCopy, OptionalCopy>>;

interface PricingCardsProps {
  plans: ApiPlan[];
  ui: ApiPricingUi;
  currentPlan?: PlanTierId | null;
  onSelectPlan?: (planId: PlanTierId) => void;
  subscribingPlan?: string | null;
  purchasesDisabled?: boolean;
  interval?: "monthly" | "annual";
  workspaceScoped?: boolean;
  selectionLabel?: string;
  referralOffer?: ReferralPublicOffer;
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

function formatPrice(
  cents: number | null,
  ui: ApiPricingUi,
  locale: string,
  interval: "monthly" | "annual" = "monthly",
): { label: string; suffix: string | null } {
  if (cents === null) return { label: ui.custom, suffix: null };
  if (cents === 0) return { label: ui.free, suffix: null };
  // Whole dollars stay whole ($39, not $39.00); a cents-precise price keeps them.
  return {
    label: formatPlanMoney(cents, locale),
    suffix: interval === "annual" ? ui.perYear : ui.perMonth,
  };
}

/**
 * The two prices a card shows, and whether they differ.
 *
 * `listPrice`/`effectivePrice` are newer than this component's contract, so both
 * fall back to `price.monthly` — an older API sends only that, and reading it as
 * both list and charged keeps the card correct instead of blank.
 */
function resolveCardPrice(
  plan: ApiPlan,
  interval: "monthly" | "annual",
  referral: ReferralPublicOffer | null,
): {
  listCents: number | null;
  chargedCents: number | null;
  discounted: boolean;
} {
  const listCents = interval === "annual" ? plan.price.annual : plan.listPrice?.monthly ?? plan.price.monthly;
  const chargedCents = referral
    ? referralEstimate(listCents!, 0, referral.discountBps).paid
    : interval === "annual" ? listCents : plan.effectivePrice?.monthly ?? listCents;
  return {
    listCents,
    chargedCents,
    // A campaign whose arithmetic didn't move the number (1% off a $0 tier) gets
    // no strike-through — there is nothing to compare.
    discounted:
      (referral != null || (interval === "monthly" && plan.campaign != null)) &&
      listCents != null &&
      chargedCents != null &&
      chargedCents !== listCents,
  };
}

/* ------------------------------------------------------------------ */
/*  Component                                                          */
/* ------------------------------------------------------------------ */

const planArt = {
  free: "local-folder-deploys",
  hobby: "push-to-deploy",
  starter: "deploy-anywhere",
  pro: "server-management",
  team: "autoscaling-load-balancing",
  enterprise: "edge-routing",
} satisfies Record<PlanTierId, FeatureIllustrationName>;

export const PricingCards: React.FC<PricingCardsProps> = ({
  plans,
  ui,
  currentPlan = "free",
  onSelectPlan,
  subscribingPlan,
  purchasesDisabled = false,
  interval = "monthly",
  workspaceScoped = false,
  selectionLabel,
  referralOffer,
}) => {
  const { t, locale } = useI18n();
  const comparisonId = React.useId();
  // The reader's own calendar for a campaign deadline. Built once per render
  // rather than per card, and from `locale` (the chosen UI language) rather than
  // the browser default, which is what every other localized date here uses.
  const dateFmt = React.useMemo(
    () => new Intl.DateTimeFormat(locale, { year: "numeric", month: "short", day: "numeric" }),
    [locale],
  );
  // A negotiated plan has no list price. Keep it out of the resource comparison;
  // discounted paid plans still belong there, even when the offer costs $0.
  const pricedPlans = plans.filter((plan) => plan.price.monthly !== null && (plan.availableForPurchase !== false || plan.id === currentPlan));
  const customPlans = plans.filter((plan) => plan.price.monthly === null);

  const visiblePlans = [...pricedPlans, ...customPlans];
  const comparison =
    pricedPlans.length > 0 ? (
      <PricingCardGrid count={pricedPlans.length}>
        {pricedPlans.map((plan) => {
          const referral = referralOffer && referralPlans([plan], referralOffer, interval).length
            ? referralOffer : null;
          const { listCents, chargedCents, discounted } = resolveCardPrice(plan, interval, referral);
          const { label, suffix } = formatPrice(
            discounted ? chargedCents : listCents,
            ui,
            locale,
            interval,
          );
          const listLabel = formatPrice(listCents, ui, locale, interval).label;
          const campaign = discounted && !referral ? plan.campaign : null;
          const percentOff = referral ? referral.discountBps / 100 : campaign?.percentOff;
          // A missing `campaignBadge` still shows the magnitude: "-50%" is a number
          // and a glyph, so it reads the same in every language.
          const badgeLabel = discounted
            ? ui.campaignBadge
              ? interpolate(ui.campaignBadge, { percentOff: String(percentOff) })
              : `-${percentOff}%`
            : null;
          // No fallback here on purpose: a bare date with no "offer ends" carrier
          // sentence is unreadable, so the line is dropped rather than guessed.
          const endsLabel =
            campaign && ui.campaignEnds
              ? interpolate(ui.campaignEnds, { date: dateFmt.format(new Date(campaign.endsAt)) })
              : null;
          const isCurrent = currentPlan === plan.id;
          const isPopular = plan.popular;
          // Purchasability reads the LIST price, never the effective one. A 100%-off
          // campaign leaves `effectivePrice.monthly === 0`, and keying off that would
          // render a paid tier with the free tier's "Free forever" plate and no
          // checkout button — the customer could never subscribe.
          const isPaid = plan.price[interval] !== null && plan.price[interval]! > 0;
          const isSubscribing = subscribingPlan === plan.id;
          const note = !isPaid
            ? null
            : interval === "monthly"
              ? ui.billedMonthly
              : chargedCents != null && chargedCents > 0
                ? interpolate(t.billing.pricing.perMonthBilledYearly, {
                    price: formatPlanMoney(Math.round(chargedCents / 12), locale),
                  })
                : t.billing.pricing.billedAnnually;

          return (
            <PricingCard
              key={plan.id}
              id={`${comparisonId}-${plan.id}`}
              name={plan.name}
              description={plan.description}
              illustration={planArt[plan.id]}
              popularLabel={isPopular ? ui.mostPopular : undefined}
              selected={isCurrent}
            >
              <PricingCharge
                amount={label}
                per={suffix}
                promotion={discounted && (
                  <>
                    <s
                      className="text-sm tabular-nums text-muted-foreground"
                      aria-label={ui.wasPrice ? interpolate(ui.wasPrice, { price: listLabel }) : undefined}
                    >
                      {listLabel}
                    </s>
                    <span className="rounded-full bg-success-bg px-2 py-0.5 text-xs font-semibold text-success">
                      {badgeLabel}
                    </span>
                  </>
                )}
                note={
                  <>
                    {note}
                    {referral && discounted && (
                      <span className="mt-0.5 block font-medium text-success">
                        {interpolate(t.referrals.referralDiscount, {
                          percent: String(referral.discountBps / 100),
                          months: String(referral.durationMonths),
                        })}
                      </span>
                    )}
                    {endsLabel && <span className="mt-0.5 block font-medium text-success">{endsLabel}</span>}
                  </>
                }
              />

              {/* CTA */}
              <div className="min-w-0">
                {isCurrent ? (
                  <div className="flex h-10 w-full items-center justify-center rounded-xl bg-muted/40 text-sm font-medium text-muted-foreground">
                    {t.billing.pricing.currentPlan}
                  </div>
                ) : plan.price.monthly === 0 ? (
                  <div className="flex h-10 w-full items-center justify-center rounded-xl bg-muted/40 text-sm font-medium text-muted-foreground">
                    {t.billing.pricing.freeForever}
                  </div>
                ) : isPaid ? (
                  <Button
                    type="button"
                    variant={isPopular ? "default" : "secondary"}
                    onClick={() => onSelectPlan?.(plan.id)}
                    disabled={!!subscribingPlan || purchasesDisabled}
                    className="h-auto min-h-10 w-full whitespace-normal py-2"
                  >
                    {isSubscribing ? (
                      <UiIcon name="spinner" className="size-4 animate-spin" />
                    ) : (
                      <>
                        {selectionLabel ?? interpolate(ui.ctaChoose, { name: plan.name })}
                        <UiIcon name="arrow-right" className="size-3.5 rtl:rotate-180" />
                      </>
                    )}
                  </Button>
                ) : null}
              </div>

              <PlanResources plan={plan} workspaceScoped={workspaceScoped} />
            </PricingCard>
          );
        })}
      </PricingCardGrid>
    ) : null;

  return (
    <div className="@container/pricing min-w-0 space-y-6">
      {visiblePlans.length > 1 && (
        <nav
          aria-label={t.billing.onboarding.choosePlan}
          className="flex flex-wrap gap-2 @min-[34rem]/pricing:hidden"
        >
          {visiblePlans.map((plan) => (
            <a
              key={plan.id}
              href={`#${comparisonId}-${plan.id}`}
              className="rounded-lg bg-muted/60 px-3 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            >
              {plan.name}
            </a>
          ))}
        </nav>
      )}
      {comparison}
      <PlanUsageNote
        plans={plans}
        interval={interval}
        workspaceScoped={workspaceScoped}
        showCapacityNote={!workspaceScoped}
      />
      {customPlans.map((plan) => (
        <div
          key={plan.id}
          id={`${comparisonId}-${plan.id}`}
          className="flex scroll-mt-6 flex-col gap-4 rounded-2xl bg-card p-5 @min-[34rem]/pricing:flex-row @min-[34rem]/pricing:items-center"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <FeatureIllustration name={planArt[plan.id]} className="illustration-color h-auto w-14" aria-hidden="true" />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-xl font-medium tracking-tight text-foreground">
                  {plan.name}
                </h3>
                <span className="rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                  {ui.custom}
                </span>
              </div>
              <p className="mt-1 text-sm text-muted-foreground">{plan.description}</p>
            </div>
          </div>
          {currentPlan === plan.id ? (
            <span className="flex h-10 shrink-0 items-center justify-center rounded-xl bg-muted/40 px-4 text-sm font-medium text-muted-foreground">
              {t.billing.pricing.currentPlan}
            </span>
          ) : plan.contactSales ? (
            <Button asChild variant="secondary" className="shrink-0">
              <a href={plan.contactSales}>
                {ui.ctaContact}
                <UiIcon name="arrow-right" className="size-4 rtl:rotate-180" aria-hidden="true" />
              </a>
            </Button>
          ) : null}
        </div>
      ))}
    </div>
  );
};
