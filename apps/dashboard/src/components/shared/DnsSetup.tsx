"use client";

import { useCallback, useState, type ReactNode } from "react";
import { cloudAccountProviderForCredential, isRoutingDnsProvider } from "@repo/core";
import { DnsZonePicker } from "@/components/domains/DnsZonePicker";
import { useDnsProviderOptions } from "@/components/domains/dns-provider-options";
import { useI18n } from "@/components/i18n-provider";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { useScopedResource } from "@/hooks/use-scoped-resource";
import { dnsApi, type DnsPlanResult, type DnsProvisionResult } from "@/lib/api/dns";
import { AutoDnsPanel, type AutoDnsPanelProps } from "./AutoDnsPanel";
import { ProviderChoiceCards } from "./ProviderChoiceCards";

export interface ReviewedDnsSource {
  reloadKey: string;
  refreshKey?: number;
  plan(credentialId: string): Promise<DnsPlanResult>;
  apply(planId: string): Promise<DnsProvisionResult>;
}

type RecordSetupProps = ReviewedDnsSource & {
  layout: "methods";
  hostname: string;
  children?: ReactNode;
  providerPicker?: ReactNode;
  onApplyingChange?: AutoDnsPanelProps["onApplyingChange"];
};

type Props = RecordSetupProps | (AutoDnsPanelProps & { layout?: "provider-first"; children?: ReactNode });

/** Deployment previews can start with an existing route. For a fixed record
 * set the operator chooses a connection before making any provider requests. */
export function DnsSetup(props: Props) {
  const { t } = useI18n();
  if (props.layout === "methods") return <RecordSetup key={props.hostname} {...props} />;
  const { children, ...provider } = props;
  return (
    <div className="space-y-3">
      <AutoDnsPanel {...provider} />
      {children && (
        <details className="rounded-xl bg-muted/30" open={!provider.apply}>
          <DisclosureSummary className="cursor-pointer rounded-xl px-4 py-3 text-sm font-medium text-foreground focus-visible:outline-primary">
            {t.autoDns.manualSetup}
          </DisclosureSummary>
          <div className="space-y-2.5 p-4">{children}</div>
        </details>
      )}
    </div>
  );
}

function RecordSetup({ children, providerPicker, hostname, plan, apply, onApplyingChange, reloadKey, refreshKey }: RecordSetupProps) {
  const { t } = useI18n();
  const [method, setMethod] = useState("manual");
  const [applying, setApplying] = useState(false);
  const { manual, providers } = useDnsProviderOptions();
  // Cloud accounts with DNS enabled can also own this domain. Only offer
  // connections the workspace DNS registry can actually use.
  const accounts = useScopedResource(dnsApi.listCredentials);
  const connected = (accounts.data?.data ?? []).flatMap(account => {
    const providerId = cloudAccountProviderForCredential(account.provider);
    if (!providerId || isRoutingDnsProvider(account.provider) || account.status !== "active") return [];
    return [{
      id: account.id,
      label: account.name,
      icon: <InfrastructureProviderLogo providerId={providerId} large className="size-10 rounded-xl" />,
    }];
  });
  const reportApplying = useCallback((name: string, pending: boolean) => {
    setApplying(pending);
    onApplyingChange?.(name, pending);
  }, [onApplyingChange]);

  function preview(credentialId: string, revision: number, reconnect?: () => void) {
    const key = JSON.stringify([reloadKey, credentialId, revision]);
    return (
      <AutoDnsPanel
        key={key}
        hostname={hostname}
        reloadKey={key}
        refreshKey={refreshKey}
        connection={{ reconnect }}
        onApplyingChange={reportApplying}
        plan={async () => {
          const review = await plan(credentialId);
          if (review.status === "matched" && (!review.planId || review.credentialId !== credentialId))
            throw new Error(t.autoDns.recordsFailed);
          return review;
        }}
        apply={async review => {
          if (!review.planId || review.credentialId !== credentialId) throw new Error(t.autoDns.recordsFailed);
          return apply(review.planId);
        }}
      />
    );
  }

  return (
    <div className="min-w-0 space-y-4">
      <ProviderChoiceCards<string>
        label={t.autoDns.connection.provider}
        value={method}
        disabled={applying}
        options={[manual, ...providers, ...connected]}
        onChange={setMethod}
      />
      {method === "manual" ? children : (
        <>
          {providerPicker}
          {isRoutingDnsProvider(method) ? (
            <DnsZonePicker key={method} providerId={method} hostname={hostname} disabled={applying}
              renderRecords={(account, revision, reconnect) => preview(account.id, revision, reconnect)} />
          ) : connected.some(account => account.id === method) && preview(method, 0)}
        </>
      )}
    </div>
  );
}
