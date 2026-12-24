"use client";

import { useEffect } from "react";
import Link from "next/link";
import { usesVmAuthorization } from "@repo/core";
import { useRouter, useSearchParams } from "next/navigation";
import { Icon } from "@repo/ui/icons";
import {
  integrationAccounts,
  IntegrationLogo,
  integrationCatalog,
} from "@/components/credentials/IntegrationCatalog";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { useScopedResource, useResourceScope } from "@/hooks/use-scoped-resource";
import { useWorkspaceConnections } from "@/hooks/use-workspace-connections";
import {
  listComputeDestinations,
  listProviderAttachments as attachedServers,
} from "@/lib/api/compute-destinations";
import {
  addProviderAccountHref,
  providerHref,
  providerAccountsHref,
} from "@/lib/integration-navigation";
import { ProviderPageSkeleton, ProviderResourceSkeleton } from "./ProviderSkeletons";
import { ProviderDirectory } from "./ProviderDirectory";
import { ProviderAccounts } from "./ProviderAccounts";
import { ProviderLoadError } from "./ProviderLayout";

const activeDestinations = () => listComputeDestinations();
const noServers = async (): ReturnType<typeof attachedServers> => [];
const noDestinations = async (): ReturnType<typeof activeDestinations> => [];

export function ProviderWorkspace({ provider }: { provider?: string }) {
  const { t } = useI18n();
  const scope = useResourceScope();
  const params = useSearchParams();
  const requestedAccount = params.get("account");
  const resourceId = params.get("resource");
  const deleting = params.get("action") === "delete";
  const connections = useWorkspaceConnections();
  const catalog = integrationCatalog(
    connections.data?.providers ?? [],
    t.settings.credentials,
  ).filter((item) => item.section === "cloud");
  const selected = catalog.find((item) => item.id === provider);
  const accounts = selected ? integrationAccounts(selected, connections.byProvider) : [];

  const accountId =
    requestedAccount ||
    (!resourceId && params.get("view") !== "accounts" && accounts.length === 1
      ? accounts[0].id
      : null);
  let back: { href: string; label: string } | undefined;
  if (provider && requestedAccount) {
    if (resourceId)
      back = {
        href: providerHref(provider, requestedAccount),
        label: t.billing.providerReports.account,
      };
    else if (accounts.length !== 1 || accounts[0].id !== requestedAccount)
      back = { href: providerAccountsHref(provider), label: t.settings.credentials.cloudAccounts };
  }
  if (!connections.data && !connections.error) {
    return (
      <ProviderPageSkeleton
        view={resourceId ? "resource" : provider || requestedAccount ? "accounts" : "directory"}
      />
    );
  }
  return (
    <PageContainer className="space-y-5">
      <header className="flex flex-wrap items-center gap-3">
        {back && (
          <Button asChild size="icon" variant="ghost">
            <Link href={back.href} aria-label={back.label} title={back.label}>
              <Icon name="arrow-left" aria-hidden="true" className="rtl:rotate-180" />
            </Link>
          </Button>
        )}
        {selected && <IntegrationLogo integration={selected} />}
        <h1 className="flex-1 text-2xl font-medium tracking-tight">
          {selected?.label ?? t.dashboard.nav.providers}
        </h1>
        {selected && accounts.length > 0 && !resourceId && (
          <Button asChild size="sm" variant="secondary">
            <Link href={addProviderAccountHref(selected.id, "create")}>
              <Icon name="plus" />
              {usesVmAuthorization(selected.id) ? t.servers.compute.inventory.create : t.settings.credentials.addAccount}
            </Link>
          </Button>
        )}
      </header>
      {connections.error ? (
        <ProviderLoadError message={connections.error} retry={connections.refresh} />
      ) : !provider && (accountId || resourceId) ? (
        <LegacyAccountLocation
          knownProvider={
            catalog.find((item) =>
              integrationAccounts(item, connections.byProvider).some(
                (account) => account.id === requestedAccount,
              ),
            )?.id
          }
          account={requestedAccount}
          resource={resourceId}
          deleting={deleting}
        />
      ) : !provider ? (
        <ProviderDirectory integrations={catalog} byProvider={connections.byProvider} />
      ) : resourceId && !requestedAccount ? (
        <p role="status">{t.servers.compute.provision.missing}</p>
      ) : selected ? (
        <ProviderAccounts
          key={JSON.stringify([scope, provider, accountId])}
          integration={selected}
          accounts={accounts}
          accountId={accountId}
          resourceId={resourceId}
          deleting={deleting}
        />
      ) : (
        <p role="status">{t.settings.credentials.integrationUnavailable}</p>
      )}
    </PageContainer>
  );
}

// Resolve legacy links against the current workspace inventory.
function LegacyAccountLocation({
  knownProvider,
  account,
  resource,
  deleting,
}: {
  knownProvider?: string;
  account: string | null;
  resource: string | null;
  deleting: boolean;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const destinations = useScopedResource(knownProvider ? noDestinations : activeDestinations);
  const servers = useScopedResource(knownProvider || !account ? noServers : attachedServers);
  const row = destinations.data?.find(
    (row) => (!account || row.credentialId === account) && (!resource || row.id === resource),
  );
  const provider =
    knownProvider ??
    row?.provider ??
    servers.data?.find((row) => row.credentialId === account)?.provider;
  const target =
    provider &&
    providerHref(
      provider,
      account ?? row?.credentialId ?? undefined,
      resource ?? undefined,
      deleting,
    );
  useEffect(() => {
    if (target) router.replace(target);
  }, [router, target]);
  if (!target && (destinations.error || servers.error))
    return (
      <ProviderLoadError
        message={destinations.error || servers.error!}
        retry={() => {
          destinations.refresh();
          servers.refresh();
        }}
      />
    );
  if (target || destinations.loading || servers.loading) return <ProviderResourceSkeleton />;
  return <p role="status">{t.servers.accountInventory.unavailable}</p>;
}
