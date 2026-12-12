"use client";

import Link from "next/link";
import { lazy, Suspense, useId, useState } from "react";
import {
  AWS_REGIONS,
  CLOUD_ACCOUNTS,
  CLOUD_BACKUP_PROVIDERS,
  cloudAccountRegion,
  cloudBackupConnectionCandidate,
  cloudBackupProviderForCredential,
  type CloudBackupProvider,
} from "@repo/core";
import type { ManagedBackupBinding } from "@repo/contracts";
import { Icon } from "@repo/ui/icons";
import { accountOption } from "@/components/credentials/AccountIdentity";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";
import { ProviderChoiceCards } from "@/components/shared/ProviderChoiceCards";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/Checkbox";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { Input } from "@/components/ui/input";
import { RegionSelect } from "@/components/ui/RegionSelect";
import { FormSkeleton, SkeletonBlock, SkeletonRegion } from "@/components/ui/Skeleton";
import { useWorkspaceConnections } from "@/hooks/use-workspace-connections";
import type { BackupDestinationSummary, CreateDestinationInput } from "@/lib/api";
import { integrationAccountHref } from "@/lib/integration-navigation";
import { BackupPriceReview } from "./BackupPriceReview";
import { BackupDestinationLoadError, describeDestination, DestinationIcon } from "./destinationDisplay";

const CredentialForm = lazy(() => import("@/components/credentials/CredentialForm").then(
  ({ CredentialForm }) => ({ default: CredentialForm }),
));

// Preserve a user's label when moving between accounts, including a region
// that already has a bucket. Only the untouched suggestion follows selection.
export interface ManagedDraft {
  name?: string;
  isDefault: boolean;
}

function suggestedName(base: string, region: string | undefined, destinations: readonly BackupDestinationSummary[] = []) {
  const names = new Set(destinations.map((item) => item.name));
  const name = (suffix: string) => base.slice(0, 80 - suffix.length).trimEnd() + suffix;
  if (!names.has(name(""))) return name("");
  const suffix = region ? ` · ${region}` : "";
  if (suffix && !names.has(name(suffix))) return name(suffix);
  let index = 2;
  while (names.has(name(`${suffix} (${index})`))) index++;
  return name(`${suffix} (${index})`);
}

interface SaveProps {
  draft: ManagedDraft;
  onDraftChange: (draft: ManagedDraft) => void;
  busy: boolean;
  error: string | null;
  onSubmit: (input: CreateDestinationInput) => void;
}

interface PickerProps extends SaveProps {
  initialManaged?: ManagedBackupBinding;
  destinations?: readonly BackupDestinationSummary[];
  onChange: () => void;
  onConnecting: (busy: boolean) => void;
  onUseExisting?: (destination: BackupDestinationSummary) => void;
}

export function ManagedDestinationPicker({
  initialManaged, destinations, onChange, onConnecting, onUseExisting, ...save
}: PickerProps) {
  const { t } = useI18n();
  const m = t.misc.backups;
  const connections = useWorkspaceConnections();
  const accountId = useId();
  const [chosenProvider, setProvider] = useState<CloudBackupProvider | undefined>(initialManaged?.provider);
  const [chosenId, setId] = useState(initialManaged?.credentialId);
  const [chosenRegion, setRegion] = useState<string>();
  const [connecting, setConnecting] = useState<"new" | "setup">();

  if (connections.loading || connections.refreshing) {
    return (
      <SkeletonRegion label={t.settings.common.loading} className="grid grid-cols-2 gap-3">
        <SkeletonBlock className="h-18 rounded-xl" />
        <SkeletonBlock className="h-18 rounded-xl" />
        <SkeletonBlock className="col-span-2 h-11 rounded-xl" />
      </SkeletonRegion>
    );
  }
  if (connections.error) {
    return <BackupDestinationLoadError error={connections.error} retry={connections.refresh} busy={connections.refreshing} />;
  }

  const { providers = [], credentials = [] } = connections.data ?? {};
  const choices = CLOUD_BACKUP_PROVIDERS.flatMap((id) => {
    const provider = CLOUD_ACCOUNTS[id];
    const schema = providers.find((entry) => entry.id === provider.credential);
    if (!schema) return [];
    const candidates = credentials.filter((account) =>
      account.status === "active" && cloudBackupConnectionCandidate(account.provider, account.publicFields ?? {}) === id,
    );
    const ready = candidates.filter((account) =>
      cloudBackupProviderForCredential(account.provider, account.publicFields ?? {}) === id,
    );
    const incomplete = candidates.filter((account) => !ready.includes(account));
    return [{
      id, schema, ready, incomplete,
      accounts: [...ready, ...incomplete],
      label: provider.backup,
      icon: <InfrastructureProviderLogo providerId={id} large className="size-10" />,
      description: ready.length
        ? t.settings.cloud.connected
        : incomplete.length ? m.r2Setup : t.settings.credentials.notConnected,
    }];
  });
  // A link from the account page must never silently select another account.
  const current = chosenProvider
    ? choices.find((item) => item.id === chosenProvider)
    : choices.find((item) => item.ready.length) ?? choices.find((item) => item.accounts.length) ?? choices[0];
  const provider = current?.id;
  const account = chosenId ? current?.accounts.find((item) => item.id === chosenId) : current?.accounts[0];
  const needsSetup = account && current?.incomplete.includes(account);
  const region = provider === "aws" ? chosenRegion ?? cloudAccountRegion(provider, account?.publicFields) : undefined;
  const existing = account && destinations?.find((item) =>
    item.managed && item.managed.provider === provider && item.managed.credentialId === account.id &&
    (!region || item.region === region),
  );

  function select(providerId: CloudBackupProvider, credentialId?: string) {
    setProvider(providerId);
    setId(credentialId);
    setRegion(undefined);
    onChange();
  }

  if (choices.length === 0) {
    return <p className="text-sm text-muted-foreground">{t.settings.credentials.noProviders}</p>;
  }
  if (current && provider && (connecting === "new" || (connecting === "setup" && needsSetup))) {
    return (
      <Suspense fallback={<FormSkeleton label={t.settings.common.loading} />}>
        <CredentialForm
          provider={current.schema}
          existing={connecting === "setup" ? account : undefined}
          cloudflareService={provider === "cloudflare" ? "backups" : undefined}
          onBusyChange={onConnecting}
          onCancel={() => setConnecting(undefined)}
          onSaved={(account) => {
            setConnecting(undefined);
            select(provider, account.id);
            connections.refresh();
          }}
        />
      </Suspense>
    );
  }
  return (
    <div className="space-y-4">
      <ProviderChoiceCards
        options={choices}
        value={provider}
        label={m.providerLabel}
        onChange={select}
        disabled={save.busy}
      />
      {!current || (chosenId && !account) ? (
        <p role="alert" className="text-sm text-warning">{t.servers.accountInventory.unavailable}</p>
      ) : null}
      {current && provider && (current.accounts.length ? (
        <>
          <div className={region ? "grid min-w-0 gap-4 sm:grid-cols-2" : ""}>
            <div className="min-w-0 space-y-1.5">
              <label htmlFor={accountId} className="block text-sm font-medium">{t.servers.compute.account}</label>
              <CustomSelect
                id={accountId}
                aria-label={t.servers.compute.account}
                variant="filled"
                disabled={save.busy}
                value={account?.id ?? ""}
                placeholder={t.settings.credentials.selectPlaceholder}
                options={current.accounts.map((item) => {
                  const option = accountOption(item);
                  return current.incomplete.includes(item)
                    ? { ...option, description: [option.description, m.r2Setup].filter(Boolean).join(" · ") }
                    : option;
                })}
                footerAction={{
                  label: t.settings.credentials.addAccount,
                  icon: <Icon name="plus" className="size-4" />,
                  onClick: () => setConnecting("new"),
                }}
                onChange={(id) => select(provider, id)}
              />
            </div>
            {region && account && (
              <RegionSelect
                label={m.fieldRegion} value={region} regions={AWS_REGIONS} disabled={save.busy}
                onChange={(value) => { setRegion(value); onChange(); }}
              />
            )}
          </div>
          {needsSetup ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="min-w-48 flex-1 text-sm text-muted-foreground">{m.r2SetupHint}</p>
              <Button type="button" onClick={() => setConnecting("setup")}>
                {m.r2Setup}<Icon name="arrow-right" className="rtl:rotate-180" />
              </Button>
            </div>
          ) : existing ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="min-w-0 break-words text-sm text-muted-foreground">
                {interpolate(m.alreadyConfigured, { name: existing.name })}
              </p>
              {onUseExisting ? (
                <Button type="button" onClick={() => onUseExisting(existing)}>{m.useExisting}</Button>
              ) : (
                <Button asChild variant="secondary">
                  <Link href={`/backups/${existing.id}`}>{m.destinationDetails}<Icon name="arrow-right" className="rtl:rotate-180" /></Link>
                </Button>
              )}
            </div>
          ) : account && (
            <ManagedDestinationSettings
              managed={{ provider, credentialId: account.id }}
              region={region}
              defaultName={suggestedName(`${current.label} · ${account.name}`, region, destinations)}
              {...save}
            />
          )}
        </>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="min-w-48 flex-1 text-sm text-muted-foreground">
            {provider === "cloudflare" ? m.r2Access : interpolate(t.servers.accountInventory.connectAccount, {
              provider: CLOUD_ACCOUNTS[provider].shortName,
            })}
          </p>
          <Button type="button" onClick={() => setConnecting("new")}>
            <Icon name="plus" />{t.settings.credentials.connect}
          </Button>
        </div>
      ))}
    </div>
  );
}

type ManagedSettingsProps = SaveProps & (
  | { destination: BackupDestinationSummary }
  | { managed: ManagedBackupBinding; defaultName: string; region?: string }
);

export function ManagedDestinationSettings(props: ManagedSettingsProps) {
  const { t } = useI18n();
  const m = t.misc.backups;
  const { busy, error, onSubmit, draft, onDraftChange } = props;
  const destination = "destination" in props ? props.destination : undefined;
  const name = draft.name ?? ("destination" in props ? props.destination.name : props.defaultName);
  const defaultId = useId();

  function submit() {
    const input: CreateDestinationInput = { kind: "s3_compatible", name: name.trim(), isDefault: draft.isDefault };
    if ("managed" in props) {
      input.managed = props.managed;
      if (props.region) input.region = props.region;
    }
    onSubmit(input);
  }

  const action = destination ? m.saveChanges : m.createManaged;
  const saving = destination ? m.saving : m.preparingStorage;
  return (
    <div className="space-y-4">
      {destination && (
        <div className="flex items-center gap-3">
          <DestinationIcon destination={destination} className="size-10 rounded-xl" />
          <div className="min-w-0">
            <p className="break-all text-sm font-medium">{describeDestination(destination, m)}</p>
            <p className="mt-1 text-xs text-muted-foreground">{m.managedCredentials}</p>
          </div>
        </div>
      )}
      <label className="block space-y-1.5 text-sm font-medium">
        <span className="block">{m.fieldName}</span>
        <Input
          variant="filled" value={name} disabled={busy} maxLength={80}
          onChange={(event) => onDraftChange({ ...draft, name: event.target.value })}
        />
      </label>
      {"managed" in props && (
        <BackupPriceReview provider={props.managed.provider} region={props.region} disabled={busy} />
      )}
      {error && (
        <div role="alert" className="space-y-2 rounded-xl bg-danger-bg px-4 py-3 text-sm text-danger">
          <p>{error}</p>
          {"managed" in props && (
            <Link href={integrationAccountHref(props.managed.provider, props.managed.credentialId)}
              className="inline-flex items-center gap-1 font-medium underline" target="_blank" rel="noopener noreferrer">
              {t.actions.completion.manageConnection}<Icon name="arrow-up-right" className="size-4" />
            </Link>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Checkbox
            className="aria-[checked=false]:border-muted-foreground/50"
            id={defaultId}
            checked={draft.isDefault}
            disabled={busy}
            onCheckedChange={(isDefault) => onDraftChange({ ...draft, isDefault })}
          />
          <label htmlFor={defaultId} className="cursor-pointer text-sm text-muted-foreground">{m.setDefaultAction}</label>
        </div>
        <Button type="button" disabled={busy || !name.trim()} onClick={submit} className="w-full sm:w-auto">
          {busy && <Icon name="spinner" className="animate-spin" />}
          {busy ? saving : action}
        </Button>
      </div>
    </div>
  );
}
