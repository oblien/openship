import type { ReactNode } from "react";
import { annualSavingsPercent, managementIncludedServers } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { Link } from "@/i18n/Link";
import { useCopy } from "@/i18n/use-copy";
import { managePlanHref } from "@/lib/cloud-links";
import { formatPlanCount, money, type CloudPricing } from "@/lib/pricing";
import { SELF_HOST_CTA_HREF } from "@/lib/self-host-link";
import { ManageBilling } from "./CloudBilling";
import { PlanCard, PlanFacts } from "./plan-card";

type ManagementPricing = NonNullable<CloudPricing["management"]>;

function ManagementCards({ management, annual }: {
  management: ManagementPricing;
  annual?: ManagementPricing["annual"];
}) {
  const copy = useCopy();
  const plans = [
    {
      id: "basic",
      name: copy("Basic"),
      price: annual?.basicCents ?? management.monthlyCents,
      support: "Email support",
    },
    {
      id: "priority",
      name: copy("Priority"),
      price: annual?.priorityCents ?? management.priorityMonthlyCents,
      support: "Priority support",
    },
  ] as const;
  const additionalServer = {
    label: "Additional server",
    value: annual
      ? money(annual.extraServerCents) + copy("/year")
      : copy("{amount}/month", { amount: money(management.extraServerMonthlyCents) }),
  };

  return (
    <div className="pp-plans pp-manage-cards">
      {plans.map((plan) =>
        plan.price != null ? (
          <PlanCard
            key={plan.id}
            name={plan.name}
            amount={money(plan.price)}
            per={annual ? "/year" : "/ month"}
            billingNote={annual
              ? copy("{price}/mo, billed yearly", { price: money(Math.round(plan.price / 12)) })
              : "Per workspace · Billed monthly"}
            href={managePlanHref(plan.id, annual ? "annual" : "monthly")}
            cta={plan.id === "basic" ? copy("Try Basic free") : copy("Choose {name}", { name: plan.name })}
            description={plan.id === "basic" ? copy("One month free · No card required") : undefined}
            benefits={["VPS, AWS, Azure & Google Cloud"]}
            support={plan.support}
          >
            <PlanFacts
              facts={[
                {
                  label: "Servers included",
                  value: formatPlanCount(managementIncludedServers(management, plan.id)),
                },
                additionalServer,
              ]}
            />
          </PlanCard>
        ) : null,
      )}
    </div>
  );
}

function ManagementBenefits() {
  const copy = useCopy();
  const benefits = [
    {
      illustration: "push-to-deploy",
      title: copy("Deployments and HTTPS"),
      description: copy("Push to Git. OpenShip deploys your app and renews its HTTPS certificate."),
    },
    {
      illustration: "deployment-health-checks",
      title: copy("Monitoring and alerts"),
      description: copy("Track CPU, memory and disk usage. Get alerts when a service goes down."),
    },
    {
      illustration: "team-roles",
      title: copy("Support from our team"),
      description: copy("Get help with deployments and server alerts by email or from your dashboard."),
    },
  ] as const;
  return (
    <ul className="pp-manage-benefits">
      {benefits.map(({ illustration, title, description }) => (
        <li key={illustration}>
          <FeatureIllustration name={illustration} aria-hidden="true" />
          <div>
            <h3>{title}</h3>
            <p>{description}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}

export function ManagementPlans({
  management,
  faq,
}: {
  management: CloudPricing["management"];
  faq: ReactNode;
}) {
  const copy = useCopy();
  const discount = annualSavingsPercent(management?.monthlyCents, management?.annual?.basicCents);
  return (
    <section
      id="manage-plans"
      className="site-container pp-manage-offering scroll-mt-28"
      aria-labelledby="management-title"
    >
      <div className="pp-manage-panel" data-section="dark">
        <ManageBilling
          heading={
            <div>
              <h2 id="management-title" className="pp-offering-title">
                {copy("Manage your own servers")}
              </h2>
              <p>
                {copy("Connect your VPS over SSH or add a VM from your cloud account. We host the dashboard. Your apps run on your servers.")}
              </p>
            </div>
          }
          monthly={management ? (
            <ManagementCards management={management} />
          ) : (
            <div className="pp-unavailable" role="status">
              <h3>{copy("Management pricing is temporarily unavailable.")}</h3>
              <a className="pp-solid-cta" href={managePlanHref()}>
                {copy("View management plans")}
              </a>
            </div>
          )}
          annual={management?.annual && <ManagementCards management={management} annual={management.annual} />}
          annualBadge={discount ? copy("Save {percent}%", { percent: discount }) : null}
        />
        <div className="pp-manage-support">
          <ManagementBenefits />
          <nav className="pp-infrastructure-links" aria-label={copy("Self-hosted or dedicated")}>
            <Link className="pp-text-link" href={SELF_HOST_CTA_HREF}>
              {copy("Self-host for free")} <Icon name="arrow-right" size={14} aria-hidden="true" />
            </Link>
            <Link className="pp-text-link" href="/contact">
              {copy("Get a dedicated server quote")} <Icon name="arrow-right" size={14} aria-hidden="true" />
            </Link>
          </nav>
        </div>
        <footer className="pp-plan-tools pp-manage-footer">
          {management?.includedWithCloud ? (
            <p>
              {copy(
                "Basic management for {count} of your own servers is also included with paid Cloud Spaces.",
                { count: management.includedServers },
              )}
            </p>
          ) : (
            <>
              <Link className="pp-text-link" href="/docs/guides/custom-servers">
                {copy("Connect your VPS")} <Icon name="arrow-right" size={14} aria-hidden="true" />
              </Link>
              <Link className="pp-text-link" href="/docs/guides/cloud-account-destinations">
                {copy("Connect a cloud account")} <Icon name="arrow-right" size={14} aria-hidden="true" />
              </Link>
            </>
          )}
          {faq}
        </footer>
      </div>
    </section>
  );
}
