import Link from "next/link";
import { useSearchParams } from "next/navigation";
import type { ManagementPlanId } from "@repo/contracts";
import { Icon } from "@repo/ui/icons";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { Button, buttonVariants } from "@/components/ui/button";
import { newServerBillingHref } from "@/lib/billing-links";
import { useOptionalCloudPurchase } from "./CloudPurchaseContext";
import { PricingCharge } from "./PricingCard";
import { formatPlanMoney as money } from "./plan-presentation";

type ManagementPlanCardProps = {
  id: ManagementPlanId;
  name: string;
  selected: boolean;
  disabled: boolean;
  amount: number | null;
  per: string;
  billingNote: string;
  included: number;
  servers: number;
  extraPrice: number | null | undefined;
  onSelect: () => void;
};

export function ManagementPlanIcon({ plan }: { plan: ManagementPlanId }) {
  return (
    <FeatureIllustration
      name={plan === "basic" ? "server-management" : "deployment-health-checks"}
      className="illustration-color h-auto w-14 shrink-0"
      aria-hidden="true"
    />
  );
}

export function ManagementPlanCard({
  id, name, selected, disabled, amount, per, billingNote, included, servers, extraPrice, onSelect,
}: ManagementPlanCardProps) {
  const { t, locale } = useI18n();
  const copy = t.billing.managementPlans;
  const detailsId = `${name}-${id}-details`;
  const basic = id === "basic";
  return (
    <label
      className={`group flex min-w-0 flex-col rounded-2xl bg-card p-5 @min-[44rem]/manage-plans:p-6 text-start text-foreground only:col-span-full has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring ${
        disabled ? "cursor-default" : "cursor-pointer"
      }`}
    >
      <span className="flex items-center gap-3">
        <ManagementPlanIcon plan={id} />
        <span className="text-2xl font-medium tracking-tight">{copy[id]}</span>
        <input
          type="radio"
          name={name}
          value={id}
          checked={selected}
          aria-label={copy[id]}
          aria-describedby={detailsId}
          disabled={disabled}
          onChange={onSelect}
          className="ms-auto size-4 shrink-0 cursor-inherit appearance-none rounded-full border-2 border-foreground/15 checked:border-[5px] checked:border-foreground focus-visible:outline-none group-hover:enabled:not-checked:border-foreground/30 forced-colors:appearance-auto"
        />
      </span>
      <span id={detailsId} className="mt-4 flex flex-1 flex-col justify-between gap-5 text-sm text-muted-foreground">
        <span className="min-h-10 text-pretty leading-relaxed">
          {basic ? copy.basicDescription : copy.priorityDescription}
        </span>
        <PricingCharge
          amount={amount == null ? "—" : money(amount, locale)}
          per={per}
          note={
            <>
              {billingNote}
              {servers > included && <> · {interpolate(copy.serversIncluded, { count: String(servers) })}</>}
            </>
          }
        />
        <span
          aria-hidden="true"
          className={buttonVariants({
            variant: "secondary",
            className: `w-full whitespace-normal ${selected ? "bg-foreground/10" : "group-hover:bg-foreground/10"}`,
          })}
        >
          {selected ? copy.selected : interpolate(copy.select, { name: copy[id] })}
          <Icon name={selected ? "check" : "arrow-right"} className={selected ? "size-4" : "size-4 rtl:rotate-180"} />
        </span>
        <span className="space-y-4">
          <span className="flex flex-wrap items-baseline justify-between gap-x-2">
            {copy.included}
            <span className="font-medium text-foreground">
              {interpolate(copy.serversIncluded, { count: String(included) })}
            </span>
          </span>
          <span className="flex flex-wrap items-baseline justify-between gap-x-2">
            {copy.additionalServer}
            <bdi className="font-medium text-foreground">
              {extraPrice == null ? "—" : money(extraPrice, locale) + per}
            </bdi>
          </span>
          <span className="flex items-center gap-2">
            <Icon name="check" className="size-4 shrink-0 text-foreground" aria-hidden="true" />
            {basic ? copy.email : copy.prioritySupport}
          </span>
        </span>
      </span>
    </label>
  );
}

const benefits = [
  ["deployments", "push-to-deploy"],
  ["monitoring", "logs-monitoring"],
  ["backups", "backups-restore"],
] as const;

export function ManagementBenefits({ multiplePlans }: { multiplePlans: boolean }) {
  const { t } = useI18n();
  const copy = t.billing.managementPlans;
  return (
    <div>
      <h2 className="text-base font-medium text-foreground">
        {multiplePlans ? copy.includedTitle : copy.included}
      </h2>
      <ul className="mt-4 space-y-4">
        {benefits.map(([key, illustration]) => (
          <li key={key} className="flex items-start gap-3">
            <FeatureIllustration name={illustration} className="illustration-color mt-1 h-auto w-10 shrink-0" aria-hidden="true" />
            <div>
              <h3 className="text-sm font-medium text-foreground">{copy.features[key].title}</h3>
              <p className="mt-1 text-pretty text-xs leading-relaxed text-muted-foreground">
                {copy.features[key].description}
              </p>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ComputePlansCard({ interval, contact }: {
  interval: "monthly" | "annual";
  contact: string;
}) {
  const { t } = useI18n();
  const copy = t.billing.managementPlans;
  const purchase = useOptionalCloudPurchase();
  const params = useSearchParams();
  const actionClass = "h-auto max-w-full whitespace-normal py-2.5";
  const action = (
    <>
      {copy.computeAction}
      <Icon name="arrow-right" className="size-4 rtl:rotate-180" aria-hidden="true" />
    </>
  );
  return (
    <section className="mt-5 flex flex-wrap items-center justify-between gap-5 rounded-2xl bg-card p-5">
      <div className="flex min-w-0 flex-1 basis-96 items-center gap-4">
        <FeatureIllustration name="deploy-anywhere" className="illustration-color h-auto w-14 shrink-0" aria-hidden="true" />
        <div className="min-w-0 space-y-1">
          <h2 className="text-base font-medium text-foreground">{copy.computeTitle}</h2>
          <p className="text-pretty text-sm leading-relaxed text-muted-foreground">{copy.computeDescription}</p>
        </div>
      </div>
      <div className="flex max-w-full flex-wrap items-center gap-3">
        {purchase ? (
          <Button
            type="button"
            variant="secondary"
            className={actionClass}
            disabled={purchase.busy}
            onClick={() => purchase.selectMode("monthly")}
          >
            {action}
          </Button>
        ) : (
          <Button asChild variant="secondary" className={actionClass}>
            <Link href={newServerBillingHref(params.get("organizationId"), { interval })}>{action}</Link>
          </Button>
        )}
        <Button asChild variant="ghost" className={actionClass}>
          <a href={`mailto:${contact}?subject=Dedicated%20OpenShip%20hosting`}>
            {copy.dedicatedQuote}
            <Icon name="arrow-up-right" className="size-4 rtl:-rotate-90" aria-hidden="true" />
          </a>
        </Button>
      </div>
    </section>
  );
}
