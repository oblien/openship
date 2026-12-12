import type { MailPlan, MailProduct, ManagedMailSummary } from "@repo/contracts/managed-mail";
import Link from "next/link";
import type { Dictionary } from "@/i18n";
import { Icon } from "@repo/ui/icons";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { PlanCard } from "@/components/billing/PlanCard";
import { mailPlanLabel } from "@/components/billing/plan-presentation";
import { useI18n } from "@/components/i18n-provider";
import { MailboxCardUsage, MailboxPlanSetup, SendingCardUsage } from "./cloud-mail-plan-usage";

export type MailPlanChoice = {
  product: MailProduct;
  tier?: MailPlan;
  serviceId?: string;
  hostname?: string;
  storageGB?: number;
  limits?: ManagedMailSummary["limits"];
  state: "dashboard" | "setup" | "provisioning" | "payment";
};

export function mailPlanChoices(data: ManagedMailSummary): MailPlanChoice[] {
  const services: NonNullable<ManagedMailSummary["services"]> = data.services ?? (data.service ? [{
    id: data.service.id, placement: data.service.placement, hostname: data.service.provisioning ? undefined : data.service.hostname,
    provisioning: !!data.service.provisioning, pendingCheckout: data.service.provisioning === "payment",
  }] : []);
  const sharedId = services.find(item => item.placement === "standard")?.id;
  const legacyHost = data.service?.placement === "dedicated" && data.service.cloudServerId && data.product !== "dedicated" ? data.service : undefined;
  const account = data.accountPlans ?? {
    sending: data.product === "sending" || (!data.product && data.mailboxPlan === null) ? data.plan : undefined,
    mailboxes: data.product === "dedicated" ? undefined : data.mailboxPlan ??
      (data.mailboxPlan !== null && data.product !== "sending" ? data.plan : undefined),
    mailboxServiceId: sharedId ?? legacyHost?.id,
  };
  const choices: MailPlanChoice[] = services.map(item => ({
    product: item.placement === "dedicated" ? "dedicated" : "mailboxes",
    tier: item.plan ?? (data.reservedGrant?.serviceId === item.id ? data.reservedGrant.plan :
      item.id === account.mailboxServiceId ? account.mailboxes ?? undefined : undefined),
    serviceId: item.id,
    hostname: item.hostname,
    storageGB: item.storageGB,
    // The plans response carries the account's limits. Private orders have their own capacity.
    limits: item.placement === "standard" && item.id === account.mailboxServiceId &&
      (!data.service || data.service.id === item.id) ? data.limits : undefined,
    state: item.pendingCheckout ? "payment" : item.needsSetup ? "setup" : item.provisioning ? "provisioning" : "dashboard",
  }));
  if (account.mailboxes && !account.mailboxServiceId)
    choices.unshift({ product: "mailboxes", tier: account.mailboxes, state: "setup" });
  if (account.sending)
    choices.push({ product: "sending", tier: account.sending, state: "dashboard", limits: data.limits });
  if (data.reservedGrant && !data.reservedGrant.serviceId)
    choices.push({ product: "dedicated", tier: data.reservedGrant.plan, state: "setup" });
  const pendingProduct = data.pendingProduct ?? "mailboxes";
  if (data.pendingPlan && !choices.some(choice => choice.product === pendingProduct))
    choices.push({ product: pendingProduct, tier: data.pendingPlan, state: "payment" });
  return choices;
}

export function sendingPlanOptions(data: ManagedMailSummary, copy: Dictionary["emails"]["cloudClient"]) {
  const allowance = data.sendingAllowance ?? data.limits?.recipients;
  const plans = mailPlanChoices(data);
  const accountId = data.accountPlans?.mailboxServiceId;
  const options = plans.filter(plan => plan.product === "dedicated" && plan.state !== "payment" && (!plan.serviceId || plan.serviceId !== accountId)).map(plan => ({
    value: plan.serviceId ?? "reservation",
    label: [copy.dedicatedTitle, mailPlanLabel(plan.tier, copy.included), plan.hostname ||
      (plans.filter(other => other.product === "dedicated" && other.tier === plan.tier).length > 1 ? plan.serviceId : undefined)].filter(Boolean).join(" · "),
  }));
  if (data.plan || allowance) {
    const title = data.defaultProduct === "sending" ? copy.apiTitle : copy.sharedTitle;
    options.unshift({ value: "account", label: title + " · " + mailPlanLabel(data.plan, copy.included) });
  }
  return options;
}

export function CloudMailPlans({ choices, href, browseHref, instanceHref, billingUnavailable, sendingConfigured }: {
  choices: MailPlanChoice[];
  browseHref: string;
  instanceHref?: string;
  billingUnavailable?: boolean;
  sendingConfigured?: boolean;
  href: (choice: MailPlanChoice) => string;
}) {
  const { t } = useI18n();
  const copy = t.emails.cloudClient;
  return (
    <PageContainer>
      {instanceHref && (
        <Link href={instanceHref} className="mb-3 inline-flex items-center gap-1.5 text-sm text-muted-foreground">
          <Icon name="arrow-left" className="size-4 rtl:rotate-180" />{t.emails.page.backToAdmin}
        </Link>
      )}
      <header className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-medium tracking-tight">{copy.title}</h1>
        <Button asChild variant="secondary" size="sm">
          <Link href={browseHref}>{copy.browsePlans}</Link>
        </Button>
      </header>
      {billingUnavailable && <p role="status" className="mb-4 text-sm">{t.billing.plansRoute.loadError}</p>}
      <section aria-label={copy.plans} className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {choices.map(choice => {
          const link = href(choice);
          const duplicate = choice.serviceId && choices.some(other =>
            other !== choice && other.product === choice.product && other.tier === choice.tier);
          const title = choice.product === "dedicated" ? copy.dedicatedTitle : choice.product === "sending" ? copy.apiTitle : copy.sharedTitle;
          const tier = mailPlanLabel(choice.tier, copy.included);
          const order = duplicate ? choice.serviceId : undefined;
          const active = choice.state === "dashboard";
          return (
            <PlanCard key={link} href={link}
              illustration={choice.product === "dedicated" ? "server-management" : "mail"}
              kind={order ? tier + " · " + order : tier} ariaLabel={[title, tier, order].filter(Boolean).join(" · ")}
              title={title}
              status={choice.state === "payment" ? t.billing.hub.paymentPending :
                choice.state === "provisioning" ? t.billing.workspaces.states.provisioning : undefined}
              footer={choice.state === "payment" ? copy.resumeCheckout :
                choice.state === "setup" || choice.state === "provisioning" ? t.dashboard.nav.mailSetup : copy.openDashboard}
            >
              {choice.state === "setup" && <MailboxPlanSetup />}
              {(choice.state === "provisioning" || choice.state === "payment") && choice.storageGB != null && <p className="text-xs text-muted-foreground">{copy.storageLabel} · {choice.storageGB} GB</p>}
              {active && choice.serviceId && <MailboxCardUsage serviceId={choice.serviceId} limits={choice.limits} storageGB={choice.storageGB} />}
              {active && choice.product === "sending" && <SendingCardUsage configured={sendingConfigured} allowance={choice.limits?.recipients} />}
            </PlanCard>
          );
        })}
      </section>
    </PageContainer>
  );
}
