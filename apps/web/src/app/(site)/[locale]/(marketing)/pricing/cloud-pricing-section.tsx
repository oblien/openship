import { useCopy } from "@/i18n/use-copy";
import { getLocale } from "next-intl/server";
import { getCopy } from "@/i18n/copy-server";
import { Icon } from "@repo/ui/icons";
import { formatMemoryMb, PRICING, resolveStandard, sendingAllowanceCents } from "@repo/core";
import { Link } from "@/i18n/Link";
import { IllustratedLink } from "@/components/marketing/illustrated-link";
import { CLOUD_SLA, cloudSlaPlanSummary, cloudSlaUptimePercent } from "@/lib/cloud-service";
import {
  UI,
  startingCloudPlan,
  priceParts,
  getCloudPricing,
  money,
  cloudPlanSummary,
  annualSavingsBadge,
  type PricedPlan,
  type CloudPricing,
} from "@/lib/pricing";
import { CLOUD_CTA_HREF } from "./_data";
import { CloudBilling } from "./CloudBilling";
import { cloudPlanHref } from "@/lib/cloud-links";

import { PlanCard, PlanFacts, formatPlanCount } from "./plan-card";
import { SavingsTooltip } from "./SavingsTooltip";

const supportLabels: Record<string, string> = {
  community: "Community support",
  email: "Email support",
  priority: "Priority support",
  dedicated: "Dedicated support",
};
function PriceComparison({ plan, pricing, interval }: {
  plan: PricedPlan;
  pricing: CloudPricing;
  interval: "monthly" | "annual";
}) {
  const copy = useCopy();
  const { management, mail } = pricing;
  const rate = mail?.sendingCentsPerThousand;
  const price = plan.price[interval];
  if (price == null || !plan.includedMail || !management?.includedWithCloud || rate === undefined) return null;

  const months = interval === "annual" ? 12 : 1;
  const sendingValue = sendingAllowanceCents(plan.includedMail.recipients, rate) * months;
  const managementValue = management.monthlyCents * months;
  const savings = sendingValue + managementValue;
  if (savings === 0) return null;
  return (
    <SavingsTooltip label={copy("Separately")} amount={money(price + savings)}>
      <strong>{copy("Included savings")} <bdi>{money(savings)}</bdi></strong>
      <PlanFacts facts={[
        { label: copy(plan.name), value: money(price) },
        { label: copy("Sending at {rate} per 1,000 sends", { rate: money(rate) }), value: money(sendingValue) },
        { label: copy("Management for {count} servers", { count: management.includedServers }), value: money(managementValue) },
      ]} />
      <p>{copy("Based on standalone prices at full usage. Both are included in your plan.")}</p>
    </SavingsTooltip>
  );
}

function PlanResources({ plan }: { plan: PricedPlan }) {
  const copy = useCopy();

  const pool = plan.resourceLimits;
  const capacity = [
    { label: "vCPU", value: pool?.max_total_vcpus != null ? formatPlanCount(pool.max_total_vcpus) : "—" },
    {
      label: "RAM",
      value: pool?.max_total_ram_mb != null ? formatMemoryMb(pool.max_total_ram_mb) : "—",
    },
    {
      label: copy("Storage"),
      value: pool?.max_total_disk_gb != null ? `${formatPlanCount(pool.max_total_disk_gb)} GB` : "—",
    },
  ];
  const facts = [
    {
      label: copy("Free {suffix} subdomains", { suffix: PRICING.freeDomainSuffix }),
      value: formatPlanCount(plan.limits.freeSubdomains),
    },
    { label: copy("Projects"), value: formatPlanCount(plan.limits.maxProjects) },
    { label: copy("Running services"), value: formatPlanCount(plan.limits.runningServices) },
    { label: copy("Concurrent builds"), value: formatPlanCount(plan.limits.concurrentBuilds) },
    ...(plan.limits.buildMinutesPerMonth !== null
      ? [
          {
            label: copy("Build time"),
            value: copy("{minutes} min/month", {
              minutes: formatPlanCount(plan.limits.buildMinutesPerMonth),
            }),
          },
        ]
      : plan.billingMode !== "monthly"
        ? [{ label: copy("Build time"), value: "Metered" }]
        : []),
    {
      label: copy("Monthly uptime SLA"),
      value: `${cloudSlaUptimePercent(plan.id)}%`,
      href: CLOUD_SLA.termsHref,
    },
  ];
  return (
    <>
      <dl className="pp-plan-capacity" aria-label={copy("Shared resource pool")}>
        {capacity.map(({ label, value }) => (
          <div key={label}>
            <dt>{copy(label)}</dt>
            <dd><bdi>{copy(value)}</bdi></dd>
          </div>
        ))}
      </dl>
      {plan.includedMail && (
        <Link className="pp-compute-mail" href="/docs/api/mail#sending-limits">
          <span className="pp-compute-mail-heading">
            <strong className="pp-compute-mail-title"><Icon name="mail" size={15} aria-hidden="true" />{copy("Free email")}</strong>
            <span aria-hidden="true">·</span>
            <span className="pp-compute-mail-quota">{copy("{count, number} sends/mo", { count: plan.includedMail.recipients })}</span>
          </span>
          <span>{copy("{count, number} mailboxes", { count: plan.includedMail.mailboxes })} · {copy("{count, plural, one {# mail domain} other {# mail domains}}", { count: plan.includedMail.domains })}</span>
        </Link>
      )}
      <PlanFacts facts={facts} />
    </>
  );
}

async function CloudPlans({
  pricing,
  plans,
  interval,
}: {
  pricing: CloudPricing;
  plans: PricedPlan[];
  interval: "monthly" | "annual";
}) {
  const copy = await getCopy();

  if (!pricing.available)
    return (
      <div className="pp-unavailable" role="status">
        <h3>{copy("Current plans are temporarily unavailable.")}</h3>
        <p>{copy("View the latest prices in OpenShip Cloud.")}</p>
        <a href={CLOUD_CTA_HREF} className="pp-solid-cta">
          {copy("Open Cloud ")}
          <Icon name="arrow-right" className="size-4" aria-hidden="true" />
        </a>
      </div>
    );
  return (
    <div className="pp-plans">
      {plans.map((plan) => {
        const price = priceParts(plan, interval);
        const annualPrice = plan.price.annual;
        const billing =
          interval === "annual"
            ? annualPrice != null
              ? copy("{price}/mo, billed yearly", { price: money(Math.round(annualPrice / 12)) })
              : copy("Billed yearly")
            : copy("Billed monthly");
        return (
          <PlanCard
            key={plan.id}
            name={plan.name}
            description={plan.description || cloudPlanSummary(plan, copy)}
            amount={price.amount}
            per={copy(price.per)}
            comparison={<PriceComparison plan={plan} pricing={pricing} interval={interval} />}
            billingNote={
              <>
                {billing}
                {plan.billingMode !== "monthly" && (
                  <>
                    <br />
                    {plan.monthlyCredits === null
                      ? copy("See included usage in Cloud")
                      : copy("{credits} usage credits / month", {
                          credits: formatPlanCount(plan.monthlyCredits / 1000),
                        })}
                  </>
                )}
              </>
            }
            href={cloudPlanHref(plan.id, interval)}
            cta={copy("Choose {name}", { name: plan.name })}
            popular={plan.popular}
            support={supportLabels[plan.support] ?? "See support options"}
            benefits={
              pricing.management?.includedWithCloud
                ? [
                    copy("Free management for {count} servers", {
                      count: pricing.management.includedServers,
                    }),
                  ]
                : []
            }
          >
            <PlanResources plan={plan} />
          </PlanCard>
        );
      })}
    </div>
  );
}

async function CloudPlanDetails({ pricing, plans }: { pricing: CloudPricing; plans: PricedPlan[] }) {
  const copy = await getCopy();
  const standard = resolveStandard(await getLocale());

  return (
    <details id="cloud-plan-details" className="pp-included scroll-mt-24">
      <summary>
        {copy("Cloud plan details")}
        <Icon name="chevron-down" className="size-4" aria-hidden="true" />
      </summary>
      <p className="pp-compute-mail-note">
        {plans.some(plan => plan.includedMail) && <>{copy("Your mailboxes share one sending allowance. Connect a domain you own.")} {copy("Each recipient uses 1 send plus 10 extra sends per MB of attachments, rounded up.")}</>}
        {typeof pricing.freeTier?.limits.freeSubdomains === "number" && (
          <> {copy("Free compute includes {count, number} {suffix} subdomains and no hosted mailbox.", {
            count: pricing.freeTier.limits.freeSubdomains,
            suffix: PRICING.freeDomainSuffix,
          })}</>
        )}
      </p>
      <div className="pp-billing-note">
        <p>
          {plans.every((plan) => plan.billingMode === "monthly")
            ? copy(
                "CPU, RAM and storage included. Apps and builds share capacity. Managed proxy transfer and backups are billed separately.",
              )
            : copy(
                "Apps and builds share capacity. Review each plan’s billing mode and usage allowance before checkout.",
              )}
        </p>
        <a href="/docs/guides/billing">
          {copy("Billing details ")}
          <Icon name="arrow-right" className="size-3.5" aria-hidden="true" />
        </a>
      </div>
      <h3>{standard.title}</h3>
      <ul>
        {standard.features.map((feature) => (
          <li key={feature}>
            <Icon name="check" className="size-4" aria-hidden="true" />
            {copy(feature)}
          </li>
        ))}
      </ul>
      {pricing.customTiers.map((plan) => (
        <div className="pp-enterprise" key={plan.id}>
          <p>
            <strong>{copy(plan.name)}</strong>
            <span>{copy(plan.description)}</span>
          </p>
          <a href={plan.contactSales ?? CLOUD_CTA_HREF} className="pp-text-link">
            {copy(UI.ctaContact)} <Icon name="arrow-right" className="size-4" aria-hidden="true" />
          </a>
        </div>
      ))}
    </details>
  );
}

export async function CloudPricingSection({ showHeadline = false }: { showHeadline?: boolean }) {
  const copy = await getCopy();

  const pricing = await getCloudPricing(await getLocale());
  const annualBadge = annualSavingsBadge(pricing, copy);
  const billingView = (interval: "monthly" | "annual") => {
    const startingPlan = startingCloudPlan(pricing, interval);
    const plans = pricing.tiers.filter((plan) => plan.price[interval] != null);
    const yearly = interval === "annual";
    return {
      plans: <CloudPlans pricing={pricing} plans={plans} interval={interval} />,
      details: pricing.available ? <CloudPlanDetails pricing={pricing} plans={plans} /> : null,
      headline: startingPlan
        ? copy.rich(
            yearly ? "From <price>{amount}</price>/year" : "From <price>{amount}</price>/month",
            {
              amount: priceParts(startingPlan, interval).amount,
              price: (amount) => <bdi dir="ltr">{amount}</bdi>,
            },
          )
        : copy("Choose your capacity."),
      note: !startingPlan
        ? null
        : yearly
          ? (annualBadge ?? copy("Billed yearly"))
          : copy("Billed monthly"),
    };
  };
  return (
    <CloudBilling
      showHeadline={showHeadline}
      monthly={billingView("monthly")}
      annual={
        pricing.annual.enabled && startingCloudPlan(pricing, "annual")
          ? billingView("annual")
          : undefined
      }
      annualBadge={annualBadge}
    >
      <div
        className="pp-cloud-benefits"
        role="group"
        aria-label={copy("Included with every Cloud plan")}
      >
        <IllustratedLink
          href={CLOUD_SLA.termsHref}
          illustration="deployment-health-checks"
          heading="h2"
          title={copy("Cloud uptime SLA")}
          description={cloudSlaPlanSummary(copy)}
        />
        <IllustratedLink
          href="/support"
          illustration="notifications"
          heading="h2"
          title={copy("Support included")}
          description={copy("Email us or open Support in your app’s sidebar.")}
        />
      </div>
    </CloudBilling>
  );
}
