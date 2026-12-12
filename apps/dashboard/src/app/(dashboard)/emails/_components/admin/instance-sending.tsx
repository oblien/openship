"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { ManagedMailSummary } from "@repo/contracts/managed-mail";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { mailPlanLabel } from "@/components/billing/plan-presentation";
import { MailPlanScope } from "../mail-sending-context";
import { mailPlanChoices } from "../cloud-mail-plans";
import { useCallback, useState } from "react";
import { emailPlansHref } from "@repo/core/managed-mail";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { useCloud } from "@/context/CloudContext";
import { useScopedResource } from "@/hooks/use-scoped-resource";
import { managedMailApi } from "@/lib/api/managed-mail";
import { ManagedSending } from "./managed-sending";
import { Skeleton } from "./_shared/skeleton";
import { SendingTab } from "./sending-tab";
import { mailAdminApi } from "@/lib/api";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";

type ServerProps = { serverId: string; primaryDomain: string; webmailReady: boolean };

export function InstanceSending(props: ServerProps) {
  const { t } = useI18n();
  const [smtpOpen, setSmtpOpen] = useState(false);
  const relay = useScopedResource(
    useCallback(() => mailAdminApi.relay.get(props.serverId), [props.serverId]),
  );
  return (
    <div className="space-y-4">
      <CloudSending {...props} />
      <details
        className="rounded-2xl bg-card p-5"
        onToggle={(event) => setSmtpOpen(event.currentTarget.open)}
      >
        <DisclosureSummary>{t.emails.cloudClient.smtpSettings}</DisclosureSummary>
        {smtpOpen && (
          <div className="mt-4">
            {relay.error ? (
              <p role="alert">
                {relay.error}{" "}
                <Button size="sm" variant="ghost" onClick={relay.refresh}>
                  {t.actions.retry}
                </Button>
              </p>
            ) : relay.data ? (
              <SendingTab
                serverId={props.serverId}
                primaryDomain={props.primaryDomain}
                relay={relay.data.relay}
                onChanged={relay.refresh}
              />
            ) : (
              <ConnectionSkeleton />
            )}
          </div>
        )}
      </details>
    </div>
  );
}

function CloudSending(props: ServerProps) {
  const { t } = useI18n();
  const cloud = useCloud();
  const copy = t.emails.cloudClient;
  if (cloud.loading) return <ConnectionSkeleton />;
  if (cloud.connected)
    return <LinkedSending {...props} organizationId={cloud.cloudUser?.organizationId} />;
  return (
    <section className="flex flex-wrap items-center justify-between gap-4 rounded-2xl bg-card p-5">
      <div>
        <h2 className="text-base font-medium">{copy.cloudSending}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{copy.linkSendingHint}</p>
      </div>
      <Button variant="secondary" disabled={cloud.connecting} onClick={cloud.startConnect}>
        <Icon name="cloud" />
        {t.settings.cloud.connectButton}
      </Button>
    </section>
  );
}

function ConnectionSkeleton() {
  return (
    <div aria-busy="true" className="space-y-3 rounded-2xl bg-card p-5">
      <Skeleton className="h-4 w-40" />
      <Skeleton className="h-3 w-64 max-w-full" />
    </div>
  );
}

function LinkedSending({
  serverId,
  primaryDomain,
  organizationId,
  webmailReady,
}: ServerProps & { organizationId?: string }) {
  const { t } = useI18n();
  const copy = t.emails.cloudClient;
  const router = useRouter();
  const path = usePathname();
  const params = useSearchParams();
  const account = useScopedResource(useCallback(() => managedMailApi.summary(undefined, "plans"), []));
  if (account.error || account.data?.billingUnavailable)
    return (
      <div role="alert" className="flex items-center gap-3 rounded-2xl bg-card p-5 text-sm">
        {account.error || copy.billingUnavailable}
        <Button size="sm" variant="secondary" onClick={account.refresh}>
          {t.actions.retry}
        </Button>
      </div>
    );
  if (!account.data) return <ConnectionSkeleton />;
  const allowance = account.data.sendingAllowance ?? account.data.limits?.recipients;
  const plans = mailPlanChoices(account.data);
  const accountId = account.data.accountPlans?.mailboxServiceId;
  const options = plans.filter(plan => plan.product === "dedicated" && plan.state !== "payment" && (!plan.serviceId || plan.serviceId !== accountId)).map(plan => ({
    value: plan.serviceId ?? "reservation",
    label: [copy.dedicatedTitle, mailPlanLabel(plan.tier, copy.included), plan.hostname ||
      (plans.filter(other => other.product === "dedicated" && other.tier === plan.tier).length > 1 ? plan.serviceId : undefined)].filter(Boolean).join(" · "),
  }));
  if (account.data.plan || allowance) {
    const title = account.data.defaultProduct === "sending" ? copy.apiTitle : copy.sharedTitle;
    options.unshift({ value: "account", label: title + " · " + mailPlanLabel(account.data.plan, copy.included) });
  }
  if (!options.length)
    return (
      <section className="flex flex-wrap items-center justify-between gap-4 rounded-2xl bg-card p-5">
        <div>
          <h2 className="text-base font-medium">{copy.cloudSending}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{copy.sendingPlanHint}</p>
        </div>
        <Button asChild>
          <Link href={emailPlansHref(null, organizationId, "sending")}>
            {copy.browsePlans}
            <Icon name="arrow-right" />
          </Link>
        </Button>
      </section>
    );
  const requested = params.get("sendingServiceId");
  const resolved = requested === "reservation" ? account.data.reservedGrant?.serviceId ?? requested : requested;
  const selected = requested ? options.find(option => option.value === resolved) : options[0];
  const planId = selected?.value === "account" ? undefined : selected?.value;

  return (
    <div className="space-y-4">
      {(options.length > 1 || !selected) && <CustomSelect aria-label={copy.plans} className="max-w-sm"
        options={options} value={selected?.value ?? ""} placeholder={copy.plans} onChange={value => {
          const query = new URLSearchParams(params.toString());
          query.set("sendingServiceId", value);
          query.delete("senderId");
          query.delete("senderView");
          router.push(path + "?" + query, { scroll: false });
        }} />}
      {selected && <LinkedPlanSending key={selected.value} serverId={serverId} primaryDomain={primaryDomain} webmailReady={webmailReady}
        planId={planId} inventory={account.data} refresh={account.refresh} />}
    </div>
  );
}

function LinkedPlanSending({ planId, inventory, refresh, ...server }: ServerProps & {
  planId?: string; inventory: ManagedMailSummary; refresh(): void;
}) {
  const { t } = useI18n();
  const service = useScopedResource(useCallback(
    () => planId && planId !== "reservation" ? managedMailApi.summary(planId) : Promise.resolve(null), [planId]));
  const dedicated = planId && planId !== "reservation";
  if (dedicated && (service.error || service.data?.billingUnavailable)) return (
    <div role="alert" className="flex items-center gap-3 rounded-2xl bg-card p-5 text-sm">
      {service.error || t.emails.cloudClient.billingUnavailable}
      <Button size="sm" variant="secondary" onClick={service.refresh}>{t.actions.retry}</Button>
    </div>
  );
  if (dedicated && !service.data) return <ConnectionSkeleton />;
  const summary = service.data ?? inventory;
  const reservation = planId === "reservation";
  return <MailPlanScope serviceId={planId} summary={summary}>
    <ManagedSending serviceId={server.serverId} initialDomain={server.primaryDomain} webmailReady={server.webmailReady}
      allowance={reservation ? inventory.reservedGrant?.limits?.recipients : summary.sendingAllowance ?? summary.limits?.recipients}
      configured={reservation ? false : summary.sendingConfigured} onConfigured={dedicated ? service.refresh : refresh} />
  </MailPlanScope>;
}
