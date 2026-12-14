"use client";

import { ProviderResourceSkeleton } from "./ProviderSkeletons";
import { FormSkeleton, SkeletonBlock } from "@/components/ui/Skeleton";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createPortal } from "react-dom";
import { useEffect, useId, useState } from "react";
import {
  CLOUD_ACCOUNTS,
  COMPUTE_PROVIDERS,
  cloudAccountRegion,
  computeProviderForCredential,
  type CloudAccountProvider,
  providesVirtualMachines,
  isVmProvider,
  usesVmAuthorization,
  type ComputeProvider,
} from "@repo/core";
import type { ComputeDestinationSummary } from "@repo/contracts";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { PageContainer } from "@/components/ui/PageContainer";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { getApiErrorCode } from "@/lib/api/client";
import { CredentialForm } from "@/components/credentials/CredentialForm";
import { accountOption } from "@/components/credentials/AccountIdentity";
import { useManagementPlanPrompt } from "@/components/billing/useManagementPlanPrompt";
import { useComputeInventory } from "@/hooks/use-compute-inventory";
import { useWorkspaceConnections } from "@/hooks/use-workspace-connections";
import { serverSetupHref } from "@/components/servers/server-setup-href";
import {
  providerComputeHref,
  providerHref,
  integrationAccountHref,
  integrationSettingsHref,
} from "@/lib/integration-navigation";
import { changeComputeDestination } from "@/lib/api/compute-destinations";
import { useResourceScope, useScopedMutation } from "@/hooks/use-scoped-resource";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";
import type { ServerAcquisition } from "@/components/servers/ServerAcquisitionPanel";
import { submitComputeRequest } from "@/components/servers/submit-compute-request";
import { ComputeMachinePicker } from "@/components/servers/ComputeMachinePicker";
import {
  ComputeVmWizard,
  type DestinationConfiguration,
} from "@/components/servers/ComputeVmWizard";
import { ProviderSetupHeader } from "@/components/servers/ProviderSetupHeader";
import { ServerSetupColumns } from "@/components/servers/ServerSetupColumns";
import { ServerProviderPicker } from "@/components/servers/ServerProviderPicker";
import { ComputeDestinationSettings } from "./ComputeDestinationSettings";

type EntryProps<P extends CloudAccountProvider = ComputeProvider> = {
  initialProvider: P;
  initialCredential?: string;
  initialRegion?: string;
  initialResource?: string;
  fromAccount?: boolean;
  fromServers?: boolean;
  initialIntent?: ServerAcquisition;
};

export function ComputeDestinations(props: EntryProps<CloudAccountProvider>) {
  const scope = useResourceScope();
  const router = useRouter();
  const { t } = useI18n();
  const provider = props.initialProvider;
  const backHref = props.fromServers
    ? "/servers/new"
    : providerHref(provider, props.fromAccount ? props.initialCredential : undefined);
  return (
    <PageContainer>
      <header className="mb-6 flex items-center gap-3">
        <Button asChild size="icon" variant="ghost" className="size-8 rounded-lg">
          <Link
            href={backHref}
            aria-label={
              props.fromServers ? t.servers.setup.addServer : CLOUD_ACCOUNTS[provider].label
            }
          >
            <Icon name="arrow-left" className="rtl:rotate-180" />
          </Link>
        </Button>
        <h1 className="flex-1 text-2xl font-medium tracking-tight text-foreground/80">
          {isVmProvider(provider)
            ? t.servers.setup.addServer
            : CLOUD_ACCOUNTS[provider].label}
        </h1>
      </header>
      {usesVmAuthorization(provider) ? (
        <ServerProviderPicker
          key={JSON.stringify([scope, props])}
          provider={provider}
          initialIntent={props.initialIntent}
          selectedCredentialId={props.initialCredential}
          onConnected={(server) => router.push(`/servers/${server.id}`)}
        />
      ) : (
        <ProviderCompute
          key={JSON.stringify([scope, props])}
          {...props}
          initialProvider={provider}
          scope={scope}
          backHref={backHref}
        />
      )}
    </PageContainer>
  );
}

function ProviderCompute({
  scope,
  initialProvider: provider,
  initialCredential,
  initialResource,
  initialIntent,
  initialRegion,
  fromAccount,
  fromServers,
  backHref,
}: EntryProps & { scope: string; backHref: string }) {
  const router = useRouter();
  const [created, setCreated] = useState<ComputeDestinationSummary>();
  const [rail, setRail] = useState<HTMLDivElement | null>(null);
  const resourceId = initialResource ?? created?.id;
  const close = () => router.push(backHref);
  const setup = !resourceId && (
    <CreateDestination
      scope={scope}
      provider={provider}
      rail={rail}
      initialCredential={initialCredential}
      initialIntent={initialIntent}
      initialRegion={initialRegion}
      fromAccount={fromAccount}
      onCancel={close}
      onCreated={(row) => {
        const query = new URLSearchParams({ resource: row.id });
        if (row.credentialId) query.set("credentialId", row.credentialId);
        if (fromAccount || fromServers) query.set("from", fromAccount ? "account" : "servers");
        setCreated(row);
        router.replace(providerComputeHref(provider, query));
      }}
    />
  );
  return (
    <>
      {resourceId ? (
        <ProvisioningResource
          provider={provider}
          account={initialCredential}
          id={resourceId}
          created={created}
        />
      ) : providesVirtualMachines(provider) ? (
        <ServerSetupColumns sidebar={<div ref={setRail} className="empty:hidden" />}>
          {setup}
        </ServerSetupColumns>
      ) : (
        setup
      )}
    </>
  );
}

function ProvisioningResource({
  provider,
  account,
  id,
  created,
}: {
  provider: ComputeProvider;
  account?: string;
  id: string;
  created?: ComputeDestinationSummary;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const inventory = useComputeInventory(provider, account, id);
  const rows = inventory.data ?? (created ? [created] : []);
  const row = rows.find(
    (item) =>
      item.state !== "deleted" && item.id === id && item.provider === provider && (!account || item.credentialId === account),
  );
  const serverId = row?.state === "ready" ? row.serverId : null;
  useEffect(() => {
    if (serverId) router.replace(serverSetupHref(serverId));
  }, [serverId, router]);
  const gone = !!inventory.data && !row && !inventory.error;
  useEffect(() => {
    if (gone) router.replace(providerHref(provider, account));
  }, [gone, provider, account, router]);
  if (inventory.error)
    return (
      <div role="alert">
        {inventory.error}{" "}
        <Button variant="secondary" onClick={inventory.refresh}>
          {t.servers.networks.retry}
        </Button>
      </div>
    );
  if (!row)
    return inventory.loading || gone ? (
      <ProviderResourceSkeleton />
    ) : (
      <p role="status">{t.servers.compute.provision.missing}</p>
    );
  return (
    <ComputeDestinationSettings
      key={row.id + ":" + row.revision}
      row={row}
      refresh={inventory.refresh}
      deletionAccepted={inventory.deletionAccepted}
    />
  );
}

type SetupActions = {
  scope: string;
  onCancel: () => void;
  onCreated: (row: ComputeDestinationSummary) => void;
};

function CreateDestination({
  scope,
  provider,
  rail,
  fromAccount,
  initialCredential,
  initialRegion,
  initialIntent,
  onCancel,
  onCreated,
}: SetupActions &
  Pick<EntryProps, "initialCredential" | "initialRegion" | "initialIntent" | "fromAccount"> & {
    provider: ComputeProvider;
    rail: HTMLDivElement | null;
  }) {
  const { t } = useI18n();
  const copy = t.servers.compute;
  const connections = useWorkspaceConnections();
  const plan = useManagementPlanPrompt();
  const [accountRecovery, setAccountRecovery] = useState<{ id: string; repair: boolean }>();
  const mutation = useScopedMutation((error) => {
    const code = getApiErrorCode(error);
    const repair =
      provider === "aws" && (code === "COMPUTE_ZONE_ACCESS" || code === "COMPUTE_INVENTORY_ACCESS");
    setAccountRecovery(
      credentialId && (repair || code === "COMPUTE_AUTH" || code === "COMPUTE_CONNECTION_REQUIRED")
        ? { id: credentialId, repair }
        : undefined,
    );
    return plan.onRefusal(error);
  });
  const descriptor = COMPUTE_PROVIDERS[provider];
  const headingId = useId();
  const [name, setName] = useState("");
  const [regionOverride, setRegion] = useState(initialRegion);
  const [selected, setSelected] = useState(initialCredential ?? "");
  const [adding, setAdding] = useState(false);
  const [methodTabsContainer, setMethodTabsContainer] = useState<HTMLDivElement | null>(null);
  const available =
    connections.data?.credentials.filter(
      (c) => c.status === "active" && c.provider === descriptor.credential &&
        (provider !== "cloudflare" || c.publicFields?.authorization !== "oauth" || computeProviderForCredential(c.provider, c.publicFields)),
    ) ?? [];
  const connection = selected ? available.find((c) => c.id === selected) : available[0];
  const needsWorkers = connection && !computeProviderForCredential(connection.provider, connection.publicFields ?? {});
  const credential = needsWorkers ? undefined : connection;
  const credentialId = credential?.id;
  const region = regionOverride ?? cloudAccountRegion(provider, credential?.publicFields);
  const permissionRecovery =
    credentialId && accountRecovery?.id === credentialId ? (
      <Button asChild variant="secondary" size="sm">
        <Link
          href={integrationAccountHref(provider, credentialId, {
            view: accountRecovery.repair ? "repair" : undefined,
          })}
          target="_blank"
          rel="noopener noreferrer"
        >
          {accountRecovery.repair
            ? copy.setup.repairPermissions
            : t.actions.completion.manageConnection}
          <Icon name="arrow-up-right" aria-hidden />
        </Link>
      </Button>
    ) : null;
  const schema = connections.data?.providers.find((p) => p.id === descriptor.credential);
  const choosingVm = credential && !adding && providesVirtualMachines(provider);
  const accountRail =
    rail &&
    createPortal(
      <Card className="space-y-4 border-border/50 p-5 shadow-none">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <Icon name="key" className="size-4 text-muted-foreground" />
          {copy.account}
        </h3>
        <div className="flex items-center gap-3">
          <InfrastructureProviderLogo providerId={provider} />
          {connections.loading ? (
            <SkeletonBlock className="h-4 w-32" />
          ) : (
            <span className="min-w-0 break-words text-sm font-medium">
              {connection?.name ?? descriptor.label}
            </span>
          )}
        </div>
        <Link
          href={
            credentialId
              ? integrationAccountHref(provider, credentialId)
              : integrationSettingsHref(provider)
          }
          className="flex items-center justify-between border-t border-border/50 pt-3 text-sm text-muted-foreground hover:text-foreground"
        >
          {t.actions.completion.manageConnection}
          <Icon name="arrow-right" className="size-4 rtl:rotate-180" />
        </Link>
      </Card>,
      rail,
    );
  async function create(config: DestinationConfiguration) {
    if (!credentialId) return;
    const result = await mutation.execute(async () => {
      const input = { credentialId, ...config };
      // A reload or lost HTTP response must not authorize a second billable VM.
      return submitComputeRequest(scope, input, (requestId) =>
        changeComputeDestination("createComputeDestination", { ...input, requestId }),
      );
    });
    if (result) onCreated(result);
  }
  const workerForm = (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        void create({
          name: name.trim(),
          region: descriptor.region,
          size: descriptor.size,
          diskGiB: 30,
        });
      }}
    >
      <label className="grid gap-1.5 text-sm">
        {copy.name}
        <Input
          variant="filled"
          required
          value={name}
          maxLength={80}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <p className="text-sm text-muted-foreground">{copy.workerHint}</p>
      {mutation.error && (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-danger">{mutation.error}</p>
          {permissionRecovery}
        </div>
      )}
      <Button type="submit" disabled={mutation.busy || !name.trim()}>
        {copy.create}
      </Button>
    </form>
  );
  return (
    <Card
      role="region"
      aria-labelledby={headingId}
      className="min-w-0 border-border/50 shadow-none"
    >
      {plan.dialog}
      {!choosingVm && accountRail}
      <ProviderSetupHeader
        id={headingId}
        provider={provider}
        label={descriptor.label}
        subtitle={credentialId && !adding && descriptor.kind === "vm"
          ? t.servers.providerPicker.method
          : copy.account}
      >
        {available.length > 0 && !adding && (
          <CustomSelect
            aria-label={copy.account}
            className="min-w-0 max-w-full"
            triggerClassName="max-w-full rounded-lg px-3 py-2 text-xs"
            value={connection?.id ?? ""}
            placeholder={copy.account}
            onChange={(id) => {
              mutation.setError(null);
              setRegion(initialRegion);
              setSelected(id);
            }}
            disabled={mutation.busy}
            options={available.map((c) => ({
              ...accountOption(c),
              icon: <Icon name="key" className="size-4" />,
            }))}
            footerAction={
              schema
                ? {
                    label: copy.connect,
                    icon: <Icon name="plus" className="size-4" />,
                    onClick: () => setAdding(true),
                  }
                : undefined
            }
          />
        )}
        <div ref={setMethodTabsContainer} className="min-w-0 max-w-full empty:hidden" />
      </ProviderSetupHeader>
      <div className="min-w-0 space-y-4 p-5">
        {(connections.loading || (connections.refreshing && !credential && !adding)) && (
          <FormSkeleton label={t.settings.common.loading} />
        )}
        {connections.error && (
          <p role="alert" className="text-danger">
            {connections.error}
          </p>
        )}
        {schema && (adding || (!connections.refreshing && (!available.length || needsWorkers))) && (
          <CredentialForm
            methodTabsContainer={methodTabsContainer}
            key={adding ? schema.id : connection?.id ?? schema.id}
            provider={schema}
            existing={!adding && needsWorkers ? connection : undefined}
            cloudflareService={provider === "cloudflare" ? "workers" : undefined}
            onCancel={() => (adding && available.length ? setAdding(false) : onCancel())}
            onSaved={(c) => {
              setRegion(initialRegion);
              setSelected(c.id);
              setAdding(false);
              connections.refresh();
            }}
          />
        )}
        {credential &&
          !adding &&
          (!providesVirtualMachines(provider) ? (
            workerForm
          ) : (
            <ComputeMachinePicker
              fromAccount={fromAccount}
              initialIntent={initialIntent}
              key={credential.id}
              credentialId={credential.id}
              region={region}
              onRegionChange={setRegion}
              provider={provider}
              busy={mutation.busy}
            >
              {(creating) => (
                <>
                  {!creating && accountRail}
                  <ComputeVmWizard
                    rail={creating ? rail : null}
                    key={region}
                    provider={provider}
                    credentialId={credential.id}
                    accountName={credential.name}
                    initialRegion={region}
                    busy={mutation.busy}
                    error={mutation.error}
                    recovery={permissionRecovery}
                    onCreate={create}
                  />
                </>
              )}
            </ComputeMachinePicker>
          ))}
      </div>
    </Card>
  );
}
