import type { ReactNode } from "react";
import { managementIncludedServers } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { Link } from "@/i18n/Link";
import { useCopy } from "@/i18n/use-copy";
import { managePlanHref } from "@/lib/cloud-links";
import { formatPlanCount, money, type CloudPricing } from "@/lib/pricing";
import { SELF_HOST_CTA_HREF } from "@/lib/self-host-link";
import { PlanCard, PlanFacts } from "./plan-card";

type ManagementPricing = NonNullable<CloudPricing["management"]>;

function ManagementCards({ management }: { management: ManagementPricing }) {
  const copy = useCopy();
  const plans = [
    {
      id: "basic",
      name: copy("Basic"),
      price: management.monthlyCents,
      support: "Email support",
    },
    {
      id: "priority",
      name: copy("Priority"),
      price: management.priorityMonthlyCents,
      support: "Priority support",
    },
  ] as const;
  const additionalServer = {
    label: "Additional server",
    value: copy("{amount}/month", { amount: money(management.extraServerMonthlyCents) }),
  };

  return (
    <div className="pp-plans pp-manage-cards">
      {plans.map((plan) =>
        plan.price != null ? (
          <PlanCard
            key={plan.id}
            name={plan.name}
            amount={money(plan.price)}
            per="/ month"
            billingNote="Per workspace · Billed monthly"
            href={managePlanHref(plan.id)}
            cta={copy("Choose {name}", { name: plan.name })}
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
  return (
    <section
      id="manage-plans"
      className="site-container pp-manage-offering scroll-mt-28"
      aria-labelledby="management-title"
    >
      <div className="pp-manage-panel" data-section="dark">
        <h2 id="management-title" className="pp-offering-title">
          {copy("Manage your own servers")}
        </h2>
        <p className="pp-manage-intro">
          {copy("We host the dashboard and deploy over SSH. Point your domain at your VPS and visitors connect directly.")}
        </p>
        {management ? (
          <ManagementCards management={management} />
        ) : (
          <div className="pp-unavailable" role="status">
            <h3>{copy("Management pricing is temporarily unavailable.")}</h3>
            <a className="pp-solid-cta" href={managePlanHref()}>
              {copy("View management plans")}
            </a>
          </div>
        )}
        <ManagementBenefits />
        <footer className="pp-manage-footer">
          {management?.includedWithCloud && (
            <p>
              {copy(
                "Basic management for {count} of your own servers is also included with paid Cloud Spaces.",
                { count: management.includedServers },
              )}
            </p>
          )}
          <nav className="pp-infrastructure-links" aria-label={copy("Self-hosted or dedicated")}>
            <Link className="pp-text-link" href={SELF_HOST_CTA_HREF}>
              {copy("Self-host for free")} <Icon name="arrow-right" size={14} aria-hidden="true" />
            </Link>
            <Link className="pp-text-link" href="/contact">
              {copy("Get a dedicated server quote")} <Icon name="arrow-right" size={14} aria-hidden="true" />
            </Link>
          </nav>
        </footer>
        {faq}
      </div>
    </section>
  );
}
