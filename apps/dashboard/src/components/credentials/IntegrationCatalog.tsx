import Link from "next/link";
import { getCredentialProvider, type CredentialProvider } from "@repo/core";
import { Icon, isIconName } from "@repo/ui/icons";
import { ConnectionStatus } from "@/components/credentials/ConnectionStatus";
import { AppLogo } from "@/components/AppLogo";
import { cn } from "@/lib/utils";
import { useI18n } from "@/components/i18n-provider";
import {
  hasInfrastructureLogo,
  InfrastructureProviderLogo,
} from "@/components/servers/InfrastructureProviderLogo";
import { sshServerProviders } from "@/components/servers/ssh-server-providers";
import type { Dictionary } from "@/i18n";
import type { Credential } from "@/lib/api/credentials";
import { integrationSettingsHref } from "@/lib/integration-navigation";

type ProviderCopy = {
  label?: string;
  summary?: string;
  fields?: Record<string, { label?: string }>;
};

export function providerCopy(
  copy: Dictionary["settings"]["credentials"],
  id: string,
): ProviderCopy | undefined {
  const translations: Record<string, ProviderCopy> = copy.providers;
  return translations[id];
}

export type Integration = {
  id: string;
  label: string;
  section: "cloud" | "other";
  providers: CredentialProvider[];
  ssh?: (typeof sshServerProviders)[number];
};

export function integrationCatalog(
  providers: CredentialProvider[],
  copy: Dictionary["settings"]["credentials"],
) {
  const groups = new Map<string, Integration>();
  for (const provider of providers) {
    // Older controllers advertise the same credentials without the catalog metadata.
    const descriptor = provider.integration ?? getCredentialProvider(provider.id)?.integration;
    const id = descriptor?.id ?? provider.id;
    const group = groups.get(id);
    if (group) {
      group.providers.push(provider);
    } else {
      groups.set(id, {
        id,
        label: descriptor?.label ?? providerCopy(copy, provider.id)?.label ?? provider.label,
        section: descriptor?.section ?? "other",
        providers: [provider],
      });
    }
  }
  for (const ssh of sshServerProviders) {
    const group = groups.get(ssh.id);
    if (group) group.ssh = ssh;
    else groups.set(ssh.id, { id: ssh.id, label: ssh.name, section: "cloud", providers: [], ssh });
  }
  return [...groups.values()];
}

export function IntegrationLogo({
  integration,
  className,
}: {
  integration: Integration;
  className?: string;
}) {
  if (hasInfrastructureLogo(integration.id))
    return <InfrastructureProviderLogo providerId={integration.id} large className={className} />;
  const slug = integration.providers[0]?.icon ?? "server";
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-11 shrink-0 items-center justify-center rounded-xl bg-muted",
        className,
      )}
    >
      <AppLogo slug={slug} icon={isIconName(slug) ? slug : "plug"} className="size-[64%]" />
    </span>
  );
}

export function integrationAccounts(
  integration: Integration,
  byProvider: ReadonlyMap<string, Credential[]>,
) {
  return integration.providers.flatMap((provider) => byProvider.get(provider.id) ?? []);
}

export function IntegrationStatus({
  integration,
  accounts,
  showAccountCount = false,
}: {
  integration: Integration;
  accounts: Credential[];
  showAccountCount?: boolean;
}) {
  const { t, locale } = useI18n();
  if (!integration.providers.length)
    return (
      <span className="inline-flex items-center gap-1.5">
        <Icon name="terminal" className="size-3.5 shrink-0" aria-hidden="true" />
        {t.servers.form.sshConnection}
      </span>
    );
  const countLabel = showAccountCount
    ? t.settings.credentials.cloudAccounts
    : t.settings.credentials.title;
  return (
    <>
      <ConnectionStatus accounts={accounts} />
      {accounts.length > (showAccountCount ? 0 : 1) && (
        <span className="inline-flex items-center gap-1 tabular-nums" title={countLabel}>
          {showAccountCount ? (
            <Icon name="key" className="size-3.5" aria-hidden="true" />
          ) : (
            <span aria-hidden="true">·</span>
          )}
          <span className="sr-only">{countLabel} </span>
          {accounts.length.toLocaleString(locale)}
        </span>
      )}
    </>
  );
}

export function IntegrationCatalog({
  integrations,
  byProvider,
}: {
  integrations: Integration[];
  byProvider: ReadonlyMap<string, Credential[]>;
}) {
  const { t, locale } = useI18n();
  const copy = t.settings.credentials;
  return (
    <div className="@container space-y-6">
      {(["cloud", "other"] as const).map((section) => {
        const entries = integrations
          .filter((item) => item.section === section)
          .sort((a, b) => a.label.localeCompare(b.label, locale));
        if (!entries.length) return null;
        const cloud = section === "cloud";
        const title = cloud ? copy.cloudSection : copy.otherConnections;
        return (
          <section
            key={section}
            id={cloud ? "cloud-accounts" : "other-connections"}
            aria-label={title}
            tabIndex={-1}
            className="min-w-0 scroll-mt-6"
          >
            <div className="mb-3 flex items-baseline justify-between gap-3">
              <h2 className="text-base font-semibold text-foreground">{title}</h2>
              {cloud && integrations.some((item) => item.section === "other") && (
                <a
                  href="#other-connections"
                  className="inline-flex items-center gap-1 rounded-md text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring @min-[36rem]:hidden"
                >
                  {copy.otherConnections}
                  <Icon name="arrow-down" className="size-3.5" aria-hidden="true" />
                </a>
              )}
            </div>
            <ul className="grid gap-2 @min-[20rem]:grid-cols-2 @min-[36rem]:gap-3">
              {entries.map((item) => {
                const accounts = integrationAccounts(item, byProvider);
                return (
                  <li key={item.id}>
                    <Link
                      href={integrationSettingsHref(item.id)}
                      className="group flex h-full min-w-0 items-center gap-2 rounded-2xl bg-card px-2.5 py-3 transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring @min-[36rem]:gap-3 @min-[36rem]:px-4"
                    >
                      <IntegrationLogo
                        integration={item}
                        className="size-8 rounded-lg @min-[36rem]:size-11 @min-[36rem]:rounded-xl"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block break-words text-sm font-semibold leading-tight text-foreground">
                          {item.label}
                        </span>
                        <span className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
                          <IntegrationStatus integration={item} accounts={accounts} />
                        </span>
                      </span>
                      <Icon
                        name="chevron-right"
                        aria-hidden="true"
                        className="hidden size-4 shrink-0 text-muted-foreground group-hover:text-foreground @min-[36rem]:block rtl:rotate-180"
                      />
                    </Link>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
