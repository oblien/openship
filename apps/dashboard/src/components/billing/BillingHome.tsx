"use client";

import { useState } from "react";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { BillingSections } from "./BillingSections";
import Link from "next/link";
import { PlanCard } from "./PlanCard";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { emailPlansHref } from "@repo/core/managed-mail";
import type { ManagedMailSummary } from "@repo/contracts/managed-mail";
import { managedMailApi } from "@/lib/api/managed-mail";
import { useScopedResource } from "@/hooks/use-scoped-resource";
import { mailAccountProduct, mailPlanLabel, mailServiceLabel, managementTrialTitle } from "./plan-presentation";
import type { BillingPendingCheckout, CloudWorkspaceSummary, ManagementState, ServerDetail } from "@repo/contracts";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { PageContainer } from "@/components/ui/PageContainer";
import { Button } from "@/components/ui/button";
import { CapacitySummary } from "@/components/shared/CapacitySummary";
import { ManagedServerStatus } from "@/components/servers/managed/ManagedServerStatus";
import { ManagedServerActionFeedback } from "@/components/servers/managed/ManagedServerActionFeedback";
import { useManagedServerActions } from "@/components/servers/managed/useManagedServerActions";
import { useServerDestinations } from "@/hooks/useServerDestinations";
import { cloudSpacePlanLabel, isCloudSpaceDraft } from "@/lib/cloud-spaces";
import { mailDashboardHref, planResourceHref, newServerBillingHref, scopedBillingHref } from "@/lib/billing-links";
import { hasCheckoutStatus, managementNeedsPayment, subscriptionNeedsPayment } from "@/lib/billing-presentation";
import { BillingHeader } from "@/app/(dashboard)/billing/_components/BillingHeader";
import { UnavailablePanel } from "@/app/(dashboard)/billing/_components/BillingUnavailable";
import { useManagementPlan } from "./useManagementPlan";
import { ManagementTrialReminder } from "./ManagementTrialReminder";
import { PendingCheckoutsProvider, usePendingCheckouts } from "./PendingCheckoutsContext";

/** One account-scoped overview, using the same inventory and saved Manage contract as details. */
export function BillingHome() {
  return (
    <PendingCheckoutsProvider>
      <BillingHomeContent />
    </PendingCheckoutsProvider>
  );
}

type ManageSummary = Pick<
  ManagementState,
  "active" | "subscription" | "pendingCheckout" | "change" | "trial" | "purchasesAvailable"
>;

function hasManagePlan(plan?: ManageSummary | null) {
  return Boolean(plan?.subscription || plan?.pendingCheckout ||
    (plan?.trial && plan.trial.status !== "eligible"));
}

function BillingHomeContent() {
  const { t } = useI18n();
  const inventory = useServerDestinations();
  const management = useManagementPlan({ refreshIdle: false });
  const pending = usePendingCheckouts()!;
  const mail = useScopedResource(managedMailApi.summary);
  if (management.errorCode === "BILLING_ACCESS_REQUIRED") {
    return (
      <PageContainer className="space-y-6">
        <BillingHeader />
        <UnavailablePanel {...t.billing.unavailable.forbidden} />
      </PageContainer>
    );
  }
  const savedMail =
    mail.data?.services?.length || mail.data?.reservedGrant || mail.data?.plan || mail.data?.pendingPlan || mail.data?.hasBillingAccount || mail.data?.service
      ? mail.data
      : null;
  const spaces =
    inventory.data?.servers.filter(
      ({ managed }) => managed && (managed.planTierId !== "free" || managed.resources),
    ) ?? [];
  const drafts = pending.loading || pending.error
    ? []
    : (inventory.data?.servers ?? []).flatMap(({ managed, cloudReference, source }) =>
        source !== "cloud" && managed && isCloudSpaceDraft(managed) &&
        !pending.items.some(item => item.server.id === (cloudReference?.workspaceId ?? managed.id))
          ? [managed]
          : [],
      );
  const hasPlans =
    spaces.length > 0 || hasManagePlan(management.data) || Boolean(savedMail) || pending.count > 0;
  const loading = inventory.loading || management.loading || pending.loading || mail.loading;
  const error = inventory.error || management.error || pending.error;
  const paymentPending = pending.count > 0 || pending.attentionCount > 0 ||
    mail.data?.pendingPlan || mail.data?.services?.some(service => service.pendingCheckout);
  const refresh = () => {
    inventory.refresh();
    management.refresh();
    void pending.refresh();
    mail.refresh();
  };

  return (
    <PageContainer className="@container/billing-home space-y-6">
      <BillingHeader />
      <BillingSections view="plans" />
      {!loading && !error && !mail.error && !paymentPending && inventory.organizationId && management.data && (
        <ManagementTrialReminder
          management={management.data}
          organizationId={inventory.organizationId}
          contextKey={inventory.contextKey}
        />
      )}
      {(error || mail.error) && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-card p-5 text-sm"
        >
          <p className="text-danger">{error || mail.error}</p>
          <Button variant="secondary" size="sm" onClick={refresh}>
            {t.billing.plansRoute.tryAgain}
          </Button>
        </div>
      )}
      {loading && !hasPlans ? (
        <div
          role="status"
          aria-label={t.billing.workspaces.loading}
          className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3"
        >
          {[0, 1, 2].map((key) => (
            <div key={key} className="h-72 animate-pulse rounded-2xl bg-card" />
          ))}
        </div>
      ) : (
        <BillingPlanCards
          spaces={spaces}
          management={management.data}
          mail={savedMail}
          pending={pending.items}
          organizationId={inventory.organizationId}
          showAddPlan={!error}
        />
      )}
      {drafts.length > 0 && (
        <details key={inventory.resourceKey} className="rounded-2xl bg-card px-4 py-3">
          <DisclosureSummary className="text-sm font-medium">
            {interpolate(t.billing.hub.unusedSpaces, { count: String(drafts.length) })}
          </DisclosureSummary>
          <ul className="mt-3 space-y-2">
            {drafts.map(space => (
              <UnusedCloudSpace key={space.id} server={space} onUpdated={inventory.refresh} />
            ))}
          </ul>
        </details>
      )}
    </PageContainer>
  );
}

function UnusedCloudSpace({ server, onUpdated }: { server: CloudWorkspaceSummary; onUpdated: () => void }) {
  const { t, locale } = useI18n();
  const [deleting, setDeleting] = useState(false);
  const actions = useManagedServerActions(server.serverId, () => {
    setDeleting(false);
    onUpdated();
  });
  return (
    <li className="rounded-xl bg-muted/30 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{server.name}</p>
          <time dateTime={server.createdAt} className="text-xs text-muted-foreground">
            {new Date(server.createdAt).toLocaleString(locale)}
          </time>
        </div>
        {!deleting && (
          <Button variant="secondary" size="sm" onClick={() => setDeleting(true)}>
            {t.billing.workspaces.delete}
          </Button>
        )}
      </div>
      {deleting && (
        <div className="mt-3">
          <ManagedServerActionFeedback
            server={server}
            actions={actions}
            deleting
            onCancelDelete={() => setDeleting(false)}
          />
        </div>
      )}
    </li>
  );
}

/** Cards for the account’s saved Cloud and management plans. */
export function BillingPlanCards({
  spaces,
  management,
  mail,
  pending = [],
  organizationId,
  showAddPlan = true,
}: {
  spaces: Array<Pick<ServerDetail, "id" | "name" | "managed" | "cloudReference">>;
  management: ManageSummary | null;
  pending?: BillingPendingCheckout[];
  mail?: ManagedMailSummary | null;
  organizationId?: string;
  showAddPlan?: boolean;
}) {
  const { t, locale } = useI18n();
  const subscription = management?.subscription;
  const trial = management?.trial;
  const managementPending = managementNeedsPayment(management);
  const chooseManage = trial && !managementPending && management?.purchasesAvailable;
  const plansHref = newServerBillingHref(organizationId);
  const pendingMailPurchase = mail?.pendingPlan && !mail.plan && !mail.service;
  const cards = new Map(
    spaces.map((server) => [server.cloudReference?.workspaceId ?? server.managed!.id, server]),
  );
  const receipts = new Map<string, BillingPendingCheckout>();
  for (const item of pending) {
    const previous = receipts.get(item.server.id);
    if (!previous || (!hasCheckoutStatus(previous) && hasCheckoutStatus(item)))
      receipts.set(item.server.id, item);
    if (!cards.has(item.server.id))
      cards.set(item.server.id, {
        id: item.server.serverId,
        name: item.server.name,
        managed: item.server,
      });
  }
  return (
    <div className="grid items-stretch gap-5 @min-[36rem]/billing-home:grid-cols-2 @min-[66rem]/billing-home:grid-cols-3">
      {[...cards].map(([workspaceId, server]) => {
        const space = server.managed!;
        const receipt = receipts.get(workspaceId);
        const payment = receipt && hasCheckoutStatus(receipt) ? receipt : undefined;
        const paymentRequired = Boolean(payment || subscriptionNeedsPayment(space.subscriptionStatus));
        const showPayments = paymentRequired || Boolean(receipt);
        return (
          <PlanCard
            key={server.id}
            href={planResourceHref({ pool: server.id }, showPayments ? "payment" : undefined)}
            illustration="deploy-anywhere"
            kind={t.servers.resources.space}
            title={
              space.planTierId === "free"
                ? (receipt?.name ?? t.servers.resources.space)
                : cloudSpacePlanLabel(space.planTierId, locale, t.servers.resources.customPlan)
            }
            status={
              paymentRequired ? (
                <span className="rounded-full bg-danger/10 px-2 py-1 text-xs text-danger">
                  {t.billing.hub.paymentPending}
                </span>
              ) : receipt ? (
                <span className="text-xs text-muted-foreground">
                  {t.billing.pendingPayments.states.unavailable}
                </span>
              ) : (
                <ManagedServerStatus workspace={space} />
              )
            }
            footer={
              showPayments
                ? t.billing.hub.reviewPayment
                : interpolate(t.billing.workspaces.projectCount, {
                    count: String(space.projectCount),
                  })
            }
          >
            {paymentRequired && (
              <div className="space-y-1 rounded-xl bg-danger/10 p-3 text-sm text-danger">
                <p className="font-medium">{t.billing.hub.paymentRequired}</p>
                {payment && (
                  <>
                    <p>
                      {payment.name} ·{" "}
                      {new Intl.NumberFormat(locale, {
                        style: "currency",
                        currency: payment.currency,
                      }).format(payment.amountCents / 100)}
                    </p>
                    <p className="text-xs">{t.billing.pendingPayments.states[payment.state]}</p>
                  </>
                )}
              </div>
            )}
            <p className="text-sm leading-6 text-muted-foreground">
              {t.servers.resources.description}
            </p>
            {space.resources && <CapacitySummary resources={space.resources} />}
          </PlanCard>
        );
      })}
      {hasManagePlan(management) && (
        <PlanCard
          href={scopedBillingHref(
            managementPending ? "/billing/manage?tab=payment" : "/billing/manage",
            {
              organizationId,
            },
          )}
          ariaLabel={chooseManage ? `OpenShip Manage · ${t.billing.onboarding.choosePlan}` : undefined}
          illustration="server-management"
          kind={t.billing.hub.management}
          title={
            subscription || trial
              ? `OpenShip Manage · ${t.billing.managementPlans[subscription?.plan ?? "basic"]}`
              : "OpenShip Manage"
          }
          status={
            <span className="text-xs text-muted-foreground">
              {subscription?.renewalGrace
                ? t.billing.serviceRenewal[subscription.renewalGrace.phase]
                : managementPending
                  ? t.billing.hub.paymentPending
                  : management?.active
                    ? t.billing.hub.active
                    : t.billing.hub.inactive}
            </span>
          }
          footer={
            managementPending
              ? t.billing.hub.reviewPayment
              : chooseManage
                ? t.billing.onboarding.choosePlan
                : subscription
                  ? interpolate(t.billing.managementPlans.serversIncluded, {
                      count: String(subscription.servers),
                    })
                  : t.billing.hub.viewPlan
          }
        >
          {managementPending && !subscription?.renewalGrace && (
            <p className="rounded-xl bg-danger/10 p-3 text-sm text-danger">
              {t.billing.hub.paymentRequired}
            </p>
          )}
          {trial && !managementPending && (
            <p className="text-sm font-medium">{managementTrialTitle(trial, t.billing.managementPlans, locale)}</p>
          )}
          <p className="text-sm leading-6 text-muted-foreground">
            {t.billing.purchase.manageDescription}
          </p>
          <div className="rounded-xl bg-muted/40 p-3 text-sm">
            {subscription?.plan === "priority"
              ? t.billing.managementPlans.prioritySupport
              : t.billing.managementPlans.email}
          </div>
        </PlanCard>
      )}
      {mail && (mail.plan || mail.pendingPlan || mail.hasBillingAccount || mail.service) && (
        <PlanCard
          href={pendingMailPurchase
            ? emailPlansHref(mail.pendingPlan, organizationId, mail.pendingProduct ?? mail.product)
            : planResourceHref({ product: "email", organizationId })}
          illustration="mail"
          kind="OpenShip Mail"
          title={mailPlanLabel(mail.plan ?? mail.pendingPlan, t.emails.cloudClient.included)}
          status={
            <span className="text-xs text-muted-foreground">
              {mail.subscriptionPlan?.renewalGrace
                ? t.billing.serviceRenewal[mail.subscriptionPlan.renewalGrace.phase]
                : pendingMailPurchase
                  ? t.billing.hub.paymentPending
                  : mail.plan
                    ? t.billing.hub.active
                    : t.billing.hub.inactive}
            </span>
          }
          footer={pendingMailPurchase ? t.emails.cloudClient.resumeCheckout : t.billing.hub.viewPlan}
        >
          <p className="text-sm leading-6 text-muted-foreground">
            {mailServiceLabel(
              pendingMailPurchase ? mail.pendingProduct : mailAccountProduct(mail),
              pendingMailPurchase ? undefined : mail.service?.placement,
              t.emails.cloudClient,
            )}
          </p>
          {mail.limits && (
            <p className="text-sm">
              {t.emails.cloudClient.recipientsLabel} ·{" "}
              {mail.limits.recipients.toLocaleString(locale)}
            </p>
          )}
        </PlanCard>
      )}
      {mail?.reservedGrant && (
        <PlanCard
          href={mailDashboardHref(mail.reservedGrant.serviceId, organizationId, "dedicated")}
          illustration="mail" kind={t.emails.cloudClient.dedicatedTitle}
          title={mailPlanLabel(mail.reservedGrant.plan, t.emails.cloudClient.included)}
          footer={mail.reservedGrant.serviceId ? t.emails.cloudClient.openDashboard
            : t.dashboard.nav.mailSetup}
          status={t.billing.hub.active}
        >
          <p className="text-sm">{mail.reservedGrant.serviceId
            ? t.emails.cloudClient.reservedDescription : t.emails.cloudClient.inboxSetupDescription}</p>
        </PlanCard>
      )}
      {mail?.services?.filter(item => item.plan && item.id !== mail.reservedGrant?.serviceId).map(item => (
        <PlanCard key={item.id} href={item.pendingCheckout ? emailPlansHref(item.plan, organizationId, "dedicated", item.storageGB) :
          planResourceHref({ product: "email", serviceId: item.id, organizationId })}
          illustration="mail" kind={t.emails.cloudClient.dedicatedTitle} title={mailPlanLabel(item.plan, t.emails.cloudClient.included)}
          footer={item.pendingCheckout ? t.emails.cloudClient.resumeCheckout : t.billing.hub.viewPlan}
          status={item.pendingCheckout ? t.billing.hub.paymentPending : undefined}>
          <p className="text-sm">{item.storageGB} GB · {t.emails.cloudClient.relayIncluded}</p>
        </PlanCard>
      ))}
      {showAddPlan && (
        <Link
          href={plansHref}
          className="group flex min-h-72 flex-col items-center justify-center gap-4 rounded-2xl border border-dashed border-border bg-card/40 p-6 text-center transition-colors hover:bg-card focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"
        >
          <FeatureIllustration name="app-catalog" className="illustration-color h-auto w-20" />
          <div className="space-y-2">
            <h2 className="text-base font-medium">{t.billing.hub.addPlan}</h2>
            <p className="max-w-60 text-sm leading-6 text-muted-foreground">
              {t.billing.hub.addHint}
            </p>
          </div>
        </Link>
      )}
    </div>
  );
}
