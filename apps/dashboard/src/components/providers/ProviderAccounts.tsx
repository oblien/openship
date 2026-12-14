import { useCallback, useEffect, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  cloudflareInventoryEnabled,
  pendingCloudflareAccount,
  usesVmAuthorization,
  billingProviderForCredential,
  cloudAccountBillingAccess,
  isComputeOperationActive,
} from "@repo/core";
import type { ProviderResource } from "@repo/contracts";
import { Icon } from "@repo/ui/icons";
import { ConnectionStatus } from "@/components/credentials/ConnectionStatus";
import type { Integration } from "@/components/credentials/IntegrationCatalog";
import { SavedAccountPermissions } from "@/components/credentials/compute-setup/AccountPermissions";
import { AccountIdentity, AccountSummary, AccountVerification } from "@/components/credentials/AccountIdentity";
import { useI18n } from "@/components/i18n-provider";
import { sshServerSetupHref } from "@/components/servers/ssh-server-providers";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useComputeInventory } from "@/hooks/use-compute-inventory";
import { useScopedResource } from "@/hooks/use-scoped-resource";
import { listProviderResources } from "@/lib/api/compute-destinations";
import type { Credential } from "@/lib/api/credentials";
import {
  integrationAccountHref,
  addProviderAccountHref,
  integrationSettingsHref,
  providerHref,
  providerAccountsHref,
} from "@/lib/integration-navigation";
import { ProviderLayout, ProviderLoadError, ProviderSection, ProviderRow } from "./ProviderLayout";
import { IllustratedEmptyState } from "@/components/ui/IllustratedEmptyState";
import { SkeletonBlock, SkeletonList } from "@/components/ui/Skeleton";
import { ProviderResourceSkeleton } from "./ProviderSkeletons";
import { CloudflareAccountPicker } from "@/components/credentials/CloudflareAccountPicker";
import { CloudflareResources } from "./CloudflareResources";
import { ConnectedVmControls } from "./ConnectedVmControls";
import { ComputeDestinationSettings } from "./ComputeDestinationSettings";
import { computeServiceIcon, hostingService, providerServiceItems, providerServices } from "./provider-services";

const pollResources = (rows: ProviderResource[]) =>
  rows.some((row) => row.kind === "compute" && isComputeOperationActive(row.state)) ? 4000 : 0;

export function ProviderAccounts({
  integration,
  accounts,
  accountId,
  resourceId,
  deleting,
}: {
  integration: Integration;
  accounts: Credential[];
  accountId: string | null;
  resourceId: string | null;
  deleting: boolean;
}) {
  const { t, locale } = useI18n();
  const router = useRouter();
  const copy = t.servers.accountInventory;
  const { id } = integration;
  const accountDetails = accounts.map((account) => {
    const descriptor = integration.providers.find((type) => type.id === account.provider);
    return { account, descriptor, services: descriptor && providerServices(descriptor, account) };
  });
  const scoped = accountId
    ? accountDetails.filter(({ account }) => account.id === accountId)
    : accountDetails;
  const { account: selected, descriptor, services } = (accountId ? scoped[0] : undefined) ?? {};
  const showCloudflare =
    selected?.status === "active" &&
    selected.provider === "cloudflare" &&
    (cloudflareInventoryEnabled(selected.publicFields) ||
      pendingCloudflareAccount(selected.publicFields));
  const compute = scoped.find(({ services }) => services?.compute)?.services?.compute;
  const provider = scoped.find(({ services }) => services?.compute || services?.attachedServers || services?.hosting.length || services?.backup)?.services?.connection;
  const credentialId = accountId || undefined;
  // VM details follow their operation through its deletion receipt. The account list reads the shared resource inventory.
  const machine = useComputeInventory(resourceId ? compute : undefined, credentialId, resourceId);
  const inventory = useScopedResource(
    useCallback(
      async () =>
        provider && !resourceId ? listProviderResources({ provider, credentialId }) : [],
      [provider, credentialId, resourceId],
    ),
    pollResources,
  );
  const visibleAccounts = new Set(scoped.map(({ account }) => account.id));
  const resources = (inventory.data ?? []).filter(
    (row) => row.provider === id && visibleAccounts.has(row.credentialId),
  );
  const read = resourceId ? machine : inventory;
  const error = read.error;
  const loading = !!provider && read.loading;
  const feedback = error ? <ProviderLoadError message={error} retry={read.refresh} /> : null;
  const resource = machine.data?.find(
    (row) =>
      row.id === resourceId &&
      row.provider === id &&
      row.credentialId === accountId &&
      row.state !== "deleted",
  );
  const authorizedVm =
    usesVmAuthorization(id) && selected?.status === "active" && selected.publicFields?.vmId;

  const accountHref = providerHref(id, accountId ?? undefined);
  const manageHref = selected
    ? integrationAccountHref(id, selected.id, { from: "providers" })
    : integrationSettingsHref(id, undefined, "providers");
  const returnToAccount = !!resourceId && !!selected && !resource && !loading && !error;
  useEffect(() => {
    if (returnToAccount) router.replace(accountHref);
  }, [returnToAccount, router, accountHref]);

  if (resourceId)
    return resource ? (
      <>
        {feedback}
        <ComputeDestinationSettings
          key={resource.id + ":" + resource.revision}
          row={resource}
          confirmDelete={deleting}
          deletionAccepted={machine.deletionAccepted}
          refresh={machine.refresh}
        />
      </>
    ) : (
      (feedback ??
        (loading || returnToAccount ? (
          <ProviderResourceSkeleton />
        ) : (
          <p role="status">{t.servers.compute.provision.missing}</p>
        )))
    );

  if (accountId && !selected) {
    return (
      feedback ?? (loading ? <ProviderResourceSkeleton /> : <p role="status">{copy.unavailable}</p>)
    );
  }

  const counts = new Map<string, number>();
  for (const row of resources) {
    if (row.credentialId) counts.set(row.credentialId, (counts.get(row.credentialId) ?? 0) + 1);
  }
  const summary: { label: string; value: ReactNode }[] = [];
  if (!selected && integration.providers.length) {
    summary.push({ label: t.settings.credentials.cloudAccounts, value: accounts.length });
  }
  if (provider) {
    summary.push({
      label: copy.resources,
      value:
        loading && !error ? <SkeletonBlock className="h-3 w-8" /> : error ? "—" : resources.length,
    });
  }
  if (!integration.providers.length && integration.ssh) {
    summary.push({
      label: t.settings.credentials.connectionType,
      value: t.servers.form.sshConnection,
    });
  }
  const emptyResources = !loading && !error && resources.length === 0;
  const attachedVm = authorizedVm
    ? resources.find((row) => row.kind === "server" && row.credentialId === accountId)
    : undefined;
  const serviceItems = services && selected
    ? providerServiceItems(services, t, selected, attachedVm?.id)
    : [];
  const links: { label: string; href: string }[] = [];
  if (accountId && accounts.length === 1 && selected) {
    links.push({ label: t.settings.credentials.cloudAccounts, href: providerAccountsHref(id) });
  }
  if (integration.providers.length && !selected) {
    links.push({
      label: t.actions.completion.manageConnection,
      href: manageHref,
    });
  }
  const billing = selected && billingProviderForCredential(selected.provider);
  if (accountId && billing && (provider || billing !== "cloudflare" ||
      cloudAccountBillingAccess(billing, selected.publicFields) !== "off")) {
    links.push({
      label: t.billing.providerReports.open,
      href: "/billing/providers?account=" + encodeURIComponent(accountId),
    });
  }
  if (integration.ssh)
    links.push({ label: t.servers.networks.providerGuide, href: integration.ssh.guide });

  return (
    <ProviderLayout summary={summary} links={links} services={serviceItems}>
      {selected && descriptor && (
        <ProviderSection
          title={t.billing.providerReports.account}
          action={
            <Button asChild size="sm" variant="secondary">
              <Link href={manageHref}>{t.actions.completion.manageConnection}</Link>
            </Button>
          }
        >
          <div className="min-w-0 px-5 py-4">
            <AccountIdentity account={selected} />
            <AccountVerification account={selected} fallbackError={copy.checkConnection} />
          </div>
          <div className="px-5 py-4">
            <SavedAccountPermissions descriptor={descriptor} account={selected} />
          </div>
        </ProviderSection>
      )}
      {showCloudflare &&
        (pendingCloudflareAccount(selected.publicFields) ? (
          <ProviderSection title={t.deploy.workerPlan.inventory}>
            <div className="p-5">
              <CloudflareAccountPicker
                key={selected.id}
                credentialId={selected.id}
                onSaved={() => window.location.reload()}
              />
            </div>
          </ProviderSection>
        ) : (
          <CloudflareResources key={selected.id} credentialId={selected.id} />
        )
      )}
      {accountId && selected && (!showCloudflare || provider || !emptyResources) && (
        <ProviderSection title={copy.resources}>
          {authorizedVm &&
            resources.some((row) => row.kind === "server" || row.kind === "authorized-vm") && (
              <ConnectedVmControls
                key={selected.id}
                credentialId={selected.id}
                vmId={authorizedVm}
                name={selected.publicFields.vmName || selected.name}
                showName={resources.some((row) => row.kind === "authorized-vm")}
              />
            )}
          {feedback}
          {emptyResources && (
            <p className="px-5 py-4 text-sm text-muted-foreground">
              {provider ? copy.emptyResources : copy.noInventory}
            </p>
          )}
          {resources.map((row) => {
            if (row.kind === "authorized-vm") return null; // Displayed by ConnectedVmControls above.
            const key = row.kind + ":" + row.id;
            if (row.kind === "compute")
              return (
                <ProviderRow
                  key={key}
                  href={providerHref(id, accountId, row.id)}
                  icon={computeServiceIcon(row.provider)}
                  title={row.name}
                  detail={[row.region, copy.managed].filter(Boolean).join(" · ")}
                  status={row.state === "ready" ? undefined : t.servers.compute.states[row.state]}
                  error={row.error}
                />
              );
            if (row.kind === "backup")
              return (
                <ProviderRow
                  key={key}
                  href={"/backups/" + encodeURIComponent(row.id)}
                  icon="database"
                  title={row.name}
                  detail={[t.dashboard.nav.backups, row.region === "auto" ? null : row.region, row.bucket].filter(Boolean).join(" · ")}
                />
              );
            if (row.kind === "project") {
              const service = hostingService(row.provider, row.hosting);
              return (
                <ProviderRow
                  key={key}
                  href={"/projects/" + encodeURIComponent(row.id)}
                  icon={service?.icon ?? "cloud"}
                  title={row.name}
                  detail={[service?.label, row.region].filter(Boolean).join(" · ")}
                />
              );
            }
            return (
              <ProviderRow
                key={key}
                href={"/servers/" + encodeURIComponent(row.id)}
                icon="server"
                title={row.name}
                detail={copy.attached}
              />
            );
          })}
          {loading && !error && (
            <SkeletonList label={t.settings.common.loading} rowClassName="px-5 py-4" />
          )}
        </ProviderSection>
      )}
      {!accountId && feedback}
      {!accountId &&
        integration.providers.length > 0 &&
        (accounts.length === 0 ? (
          <IllustratedEmptyState
            illustration="secrets-credentials"
            title={copy.noAccounts}
            description={copy.connectAccount.replace("{provider}", integration.label)}
          >
            <Button asChild>
              <Link href={addProviderAccountHref(id)}>
                <Icon name="plus" aria-hidden="true" />
                {usesVmAuthorization(id) ? t.servers.setup.addServer : t.settings.credentials.addAccount}
              </Link>
            </Button>
          </IllustratedEmptyState>
        ) : (
          <ProviderSection title={t.settings.credentials.cloudAccounts}>
            {accountDetails.map(({ account, services }) => (
              <ProviderRow
                key={account.id}
                href={providerHref(id, account.id)}
                icon="key"
                title={account.name}
                detail={
                  <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <AccountSummary account={account} compact />
                    {!error && services?.connection && (loading ? (
                      <SkeletonBlock className="my-1 h-3 w-20" />
                    ) : (
                      <span>{copy.resources} · {(counts.get(account.id) ?? 0).toLocaleString(locale)}</span>
                    ))}
                  </span>
                }
                status={<ConnectionStatus accounts={[account]} />}
              />
            ))}
          </ProviderSection>
        ))}
      {!accountId && integration.ssh && (
        <Card className="overflow-hidden border-0 shadow-none">
          <ProviderRow
            href={sshServerSetupHref(integration.ssh.id, "providers")}
            icon="terminal"
            title={t.servers.form.sshConnection}
            detail={t.servers.form.sshConnectionDesc}
          />
        </Card>
      )}
    </ProviderLayout>
  );
}
