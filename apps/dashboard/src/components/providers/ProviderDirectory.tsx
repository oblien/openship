import Link from "next/link";
import { useId } from "react";
import { ProviderGallery, ProviderLayout } from "./ProviderLayout";
import {
  providerServiceItems,
  providerServices,
  type ProviderServiceItem,
} from "./provider-services";
import { Icon } from "@repo/ui/icons";
import { HintGroup, HintPopover } from "@/components/ui/HintPopover";
import {
  IntegrationLogo,
  IntegrationStatus,
  integrationAccounts,
  type Integration,
} from "@/components/credentials/IntegrationCatalog";
import { interpolate, useI18n } from "@/components/i18n-provider";
import type { Dictionary } from "@/i18n";
import type { Credential } from "@/lib/api/credentials";
import { CLOUD_ACCOUNTS_HREF, providerHref } from "@/lib/integration-navigation";

function directoryServices(integration: Integration, t: Dictionary) {
  const items = integration.providers.flatMap((type) =>
    providerServiceItems(providerServices(type), t),
  );
  if (integration.ssh) items.push({ label: t.dashboard.nav.servers, icon: "server" });
  return [...new Map(items.map((item) => [item.label, item])).values()];
}

function ServiceCount({ name, services }: { name: string; services: ProviderServiceItem[] }) {
  const { t, locale } = useI18n();
  const counts = t.importProject.counts;
  const label = interpolate(services.length === 1 ? counts.serviceOne : counts.serviceOther, {
    count: services.length.toLocaleString(locale),
  });
  return (
    <HintPopover label={label} ariaLabel={name + " · " + label}>
      {new Intl.ListFormat(locale, { type: "unit" }).format(
        services.map((service) => service.label),
      )}
    </HintPopover>
  );
}

export function ProviderDirectory({
  integrations,
  byProvider,
}: {
  integrations: Integration[];
  byProvider: ReadonlyMap<string, Credential[]>;
}) {
  const { t, locale } = useI18n();
  const directoryId = useId();
  const catalog = integrations
    .map((integration) => ({ integration, accounts: integrationAccounts(integration, byProvider) }))
    .sort((a, b) => a.integration.label.localeCompare(b.integration.label, locale));
  const accounts = catalog.flatMap((entry) => entry.accounts);
  const summary = [
    { label: t.dashboard.nav.providers, value: catalog.length },
    { label: t.settings.credentials.cloudAccounts, value: accounts.length },
    {
      label: t.settings.credentials.badgeInvalid,
      value: accounts.filter((account) => account.status === "invalid").length,
    },
  ];
  return (
    <ProviderLayout
      summary={summary}
      links={[
        { label: t.settings.sidebar.tabs.credentials, href: CLOUD_ACCOUNTS_HREF },
        { label: t.billing.providerReports.open, href: "/billing/providers" },
      ]}
    >
      <HintGroup>
        <ProviderGallery label={t.dashboard.nav.providers}>
          {catalog.map(({ integration, accounts }) => {
            const services = directoryServices(integration, t);
            const statusId = directoryId + "-" + integration.id;
            return (
              <li
                key={integration.id}
                className="group relative flex min-w-0 flex-col justify-between gap-3 rounded-2xl bg-card p-4 transition-colors hover:bg-muted"
              >
                <div className="flex items-center gap-3">
                  <IntegrationLogo integration={integration} className="size-9 rounded-xl" />
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <h2 className="break-words text-sm font-semibold leading-snug text-foreground">
                      <Link
                        href={providerHref(integration.id)}
                        aria-describedby={statusId}
                        className="after:absolute after:inset-0 after:rounded-2xl focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:outline-ring"
                      >
                        {integration.label}
                      </Link>
                    </h2>
                    {services.length > 0 && (
                      <ServiceCount name={integration.label} services={services} />
                    )}
                  </div>
                  <Icon
                    name="chevron-right"
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-muted-foreground group-hover:text-foreground rtl:rotate-180"
                  />
                </div>
                <div
                  id={statusId}
                  className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-border/50 pt-2.5 text-xs text-muted-foreground"
                >
                  <IntegrationStatus
                    integration={integration}
                    accounts={accounts}
                    showAccountCount
                  />
                </div>
              </li>
            );
          })}
        </ProviderGallery>
      </HintGroup>
    </ProviderLayout>
  );
}
