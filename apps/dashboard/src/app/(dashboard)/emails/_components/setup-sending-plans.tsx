"use client";

import { useEffect, useState } from "react";
import type { ManagedMailSummary, PaidMailPlan } from "@repo/contracts/managed-mail";
import { useCheckoutNavigation } from "@/components/billing/useCheckoutNavigation";
import { Icon } from "@repo/ui/icons";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { MailTierCard } from "@/components/billing/EmailPlans";
import { BillingPlansSkeleton } from "../../billing/_components/BillingTabSkeleton";
import { PricingCardRow } from "@/components/billing/PricingCard";
import { useCloudPlans } from "@/components/billing/useCloudBilling";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { useCloud } from "@/context/CloudContext";
import { useScopedMutation, useScopedResource } from "@/hooks/use-scoped-resource";
import { managedMailApi } from "@/lib/api/managed-mail";
import { preservedCheckoutMode } from "@/lib/checkout-navigation";
import { sendingPlanOptions } from "./cloud-mail-plans";
import { MailPricingDialog } from "./mail-pricing-dialog";

export type SendingPlanOption = ReturnType<typeof sendingPlanOptions>[number];

const readPlans = () => managedMailApi.summary(undefined, "plans");
const disconnected = async () => null;
const hasAccountPlan = (data: ManagedMailSummary | null) => !!data?.plan && data.plan !== "included";
const pollCheckout = (data: ManagedMailSummary | null) => hasAccountPlan(data) ? 0 : 5000;

export function SetupSendingPlans({ atLimit, onSelect, onClose }: {
  atLimit: boolean;
  onSelect(plan: SendingPlanOption, summary: ManagedMailSummary): void;
  onClose(): void;
}) {
  const { t } = useI18n();
  const c = t.emails.cloudClient;
  const relay = t.emails.setup.relay;
  const cloud = useCloud();
  const catalog = useCloudPlans();
  const mail = catalog.payload?.mail;
  const [checkout, setCheckout] = useState<{ url: string; plan: PaidMailPlan }>();
  const checkoutUrl = checkout?.url;
  const { busy, error, execute, setError } = useScopedMutation();
  const navigate = useCheckoutNavigation(setError);
  const account = useScopedResource(cloud.connected ? readPlans : disconnected, checkoutUrl ? pollCheckout : 0);
  const data = account.data;
  const paid = hasAccountPlan(data);
  const pending = data?.pendingPlan;
  const unavailable = account.error || (data?.billingUnavailable && c.billingUnavailable);
  const disabled = busy || cloud.loading || cloud.connecting || (cloud.connected && !data) || data?.checkoutEnabled === false;
  const limit = atLimit && !paid ? data?.sendingDomainLimit ?? data?.limits?.domains : undefined;
  const tiers = mail?.tiers.flatMap(tier =>
    tier.checkoutPlan && (limit == null || tier.domains > limit) ? [{ tier, plan: tier.checkoutPlan }] : [],
  ) ?? [];

  const refresh = account.refresh;
  useEffect(() => {
    if (!checkoutUrl || paid) return;
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [checkoutUrl, paid, refresh]);

  // Only the linked workspace's confirmed subscription can advance this form.
  // A checkout return page has no authority over the local setup.
  useEffect(() => {
    if (!checkout || !data || unavailable || data.pendingPlan || data.plan !== checkout.plan ||
        data.subscriptionPlan?.product !== "sending" || data.subscriptionPlan.plan !== checkout.plan) return;
    const option = sendingPlanOptions(data, c).find(item => item.value === "account");
    if (option) onSelect(option, data);
  }, [checkout, data, unavailable, c, onSelect]);

  async function choose(plan: PaidMailPlan) {
    if (!cloud.connected) {
      cloud.startConnect();
      return;
    }
    const result = await execute(() => managedMailApi.checkout(plan, "sending", {
      returnMode: preservedCheckoutMode(),
    }));
    if (result) {
      const url = navigate(result.url, true);
      if (url) setCheckout({ url, plan });
    }
    account.refresh();
  }

  async function cancelCheckout() {
    const canceled = await execute(() => managedMailApi.cancelCheckout());
    if (canceled) setCheckout(undefined);
    refresh();
  }

  function renderPlans() {
    if (paid) return null;
    if (checkoutUrl || pending) {
      return (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          {checkoutUrl ? (
            <>
              <p role="status" className="text-muted-foreground">{t.billing.deployGate.checkoutOpened}</p>
              <Button asChild><a href={checkoutUrl} target="_blank" rel="noopener noreferrer">{c.continueCheckout}</a></Button>
            </>
          ) : pending && (
            <>
              <p>{interpolate(c.pendingCheckout, { plan: pending })}</p>
              {data?.pendingProduct === "sending" && (
                <Button disabled={disabled} onClick={() => choose(pending)}>{c.resumeCheckout}</Button>
              )}
            </>
          )}
          <Button variant="secondary" disabled={busy || account.refreshing} onClick={account.refresh}>
            {t.billing.deployGate.checkPlan}
          </Button>
          {pending && data?.pendingProduct === "sending" && (
            <Button variant="ghost" disabled={busy || account.refreshing} onClick={cancelCheckout}>{c.cancelCheckout}</Button>
          )}
          {!pending && checkout && (
            <Button variant="ghost" disabled={busy || account.refreshing} onClick={() => setCheckout(undefined)}>{c.browsePlans}</Button>
          )}
        </div>
      );
    }
    if (catalog.loading && !mail) return <BillingPlansSkeleton label={c.loadingPlans} />;
    if (catalog.error || !tiers.length) {
      return <p role="alert">{t.billing.plansRoute.loadError} <Button variant="link" onClick={catalog.retry}>{t.actions.retry}</Button></p>;
    }
    return (
      <>
        {!cloud.connected && !cloud.loading && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-muted-foreground">{c.linkSendingHint}</p>
            <Button variant="secondary" size="sm" disabled={cloud.connecting} onClick={cloud.startConnect}>
              <Icon name="cloud" />{t.settings.cloud.connectButton}
            </Button>
          </div>
        )}
        {data?.checkoutEnabled === false && <p role="status">{t.billing.checkoutUnavailable.checkoutTitle}</p>}
        <PricingCardRow count={tiers.length}>
          {tiers.map(({ tier, plan }) => (
            <MailTierCard key={tier.id} tier={tier} mode="sending" catalog={mail}>
              <Button className="w-full" variant={tier.popular ? "default" : "secondary"}
                disabled={disabled} onClick={() => choose(plan)}>
                {interpolate(c.choosePlan, { plan: tier.name })}
                <Icon name="arrow-right" className="size-3.5 rtl:rotate-180" />
              </Button>
            </MailTierCard>
          ))}
        </PricingCardRow>
        <div className="grid gap-4 pt-2 text-sm @3xl/pricing:grid-cols-2 @3xl/pricing:gap-8">
          {([
            { art: "mail", title: relay.whyManaged, description: relay.reputation },
            { art: "domains-ssl", title: relay.afterCheckout, description: relay.automaticKey },
          ] as const).map(({ art, title, description }) => (
            <div key={art} className="flex items-start gap-3">
              <FeatureIllustration name={art} className="illustration-color h-auto w-10 shrink-0 @3xl/pricing:w-12" />
              <div className="min-w-0">
                <h3 className="font-medium">{title}</h3>
                <p className="mt-1 leading-relaxed text-muted-foreground">{description}</p>
              </div>
            </div>
          ))}
        </div>
      </>
    );
  }

  return (
    <MailPricingDialog
      title={mail?.products.sending.name ?? c.apiTitle}
      description={atLimit && !paid ? c.sendingDomainsFull : undefined}
      busy={busy}
      width={paid || checkoutUrl || pending || unavailable ? "32rem" : "80rem"}
      onClose={onClose}
    >
      {unavailable ? (
        <p role="alert">{unavailable} <Button variant="link" onClick={account.refresh}>{t.actions.retry}</Button></p>
      ) : (
        <>
          {data && sendingPlanOptions(data, c).map(option => {
            if (option.value === "account" && !paid && (atLimit || checkoutUrl || pending)) return null;
            return (
              <div key={option.value} className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-card p-4">
                <span className="min-w-0 break-words text-sm font-medium">{option.label}</span>
                <Button size="sm" disabled={busy} onClick={() => onSelect(option, data)}>{t.emails.setup.relay.usePlan}</Button>
              </div>
            );
          })}
          {renderPlans()}
          {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        </>
      )}
    </MailPricingDialog>
  );
}
