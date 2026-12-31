"use client";

import { getCredentialProvider, ROUTING_DNS_PROVIDERS } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";

export function useDnsProviderOptions(compact = false) {
  const { t } = useI18n();
  const logoSize = compact ? "size-6 rounded-md" : "size-10 rounded-xl";
  const domainIcon = (
    <span className={`grid shrink-0 place-items-center bg-muted text-muted-foreground ${logoSize}`}>
      <Icon name="globe" aria-hidden className={compact ? "size-4" : "size-5"} />
    </span>
  );
  return {
    manual: { id: "manual" as const, label: compact ? t.autoDns.manualLabel : t.autoDns.manualSetup, icon: domainIcon },
    providers: ROUTING_DNS_PROVIDERS.map((provider) => ({
      id: provider,
      label: getCredentialProvider(provider)?.label ?? provider,
      icon: <InfrastructureProviderLogo providerId={provider} large className={logoSize} />,
    })),
  };
}
