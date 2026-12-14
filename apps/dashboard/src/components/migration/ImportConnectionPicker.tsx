"use client";

import { useRouter } from "next/navigation";
import {
  CLOUD_ACCOUNTS,
  computeProviderForCredential,
  isImportProvider,
  type MigrationSourceKind,
} from "@repo/core";
import { loadWorkspaceConnections } from "@/hooks/use-workspace-connections";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { CustomSelect } from "@/components/ui/CustomSelect";
import type { Credential } from "@/lib/api/credentials";
import { integrationAccountHref, integrationSettingsHref } from "@/lib/integration-navigation";

type Source = Exclude<MigrationSourceKind, "server">;

/** The URL is a selection hint. Resolve it only against saved accounts for
 * this provider in the active workspace before requesting any inventory. */
export async function loadImportConnections(provider: Source, requestedId?: string) {
  const { providers, credentials } = await loadWorkspaceConnections();
  const kind = isImportProvider(provider) ? CLOUD_ACCOUNTS[provider].credential : provider;
  const accounts = credentials.filter((row) => row.provider === kind);
  const available = providers.some((p) => p.id === kind);
  const current =
    accounts.find((row) => row.id === requestedId) ??
    (isImportProvider(provider)
      ? (accounts.find(
          (row) =>
            row.status === "active" &&
            computeProviderForCredential(row.provider, row.publicFields) === provider,
        ) ?? accounts[0])
      : accounts.length === 1
        ? accounts[0]
        : undefined);
  return { accounts, current, available };
}

export function connectionSettings(provider: Source, account?: Credential) {
  return account && (isImportProvider(provider) || account.publicFields?.authorization !== "oauth")
    ? integrationAccountHref(provider, account.id, { from: "migration" })
    : integrationSettingsHref(provider, "add", "migration");
}

export function ImportConnectionPicker({
  id,
  provider,
  connections,
  value,
  disabled,
  onChange,
}: {
  id: string;
  provider: Source;
  connections: Credential[];
  value: string;
  disabled: boolean;
  onChange: (id: string) => void;
}) {
  const { t } = useI18n();
  const copy = t.migration.platform.wizard;
  const router = useRouter();
  const add = () => router.push(connectionSettings(provider));
  if (!connections.length)
    return (
      <div className="flex flex-wrap items-center justify-between gap-4">
        <p className="min-w-0 flex-[1_1_16rem] text-sm text-muted-foreground">
          {copy.saveConnection}
        </p>
        <Button size="sm" disabled={disabled} onClick={add}>
          <Icon name="plus" />
          {copy.addConnection}
        </Button>
      </div>
    );
  return (
    <div className="min-w-0 space-y-1.5">
      <label className="block text-sm font-medium" htmlFor={id}>
        {copy.connection}
      </label>
      <CustomSelect
        id={id}
        variant="filled"
        value={value}
        disabled={disabled}
        placeholder={copy.chooseConnection}
        options={connections.map((row) => ({
          value: row.id,
          label: row.name,
          description:
            row.status !== "active"
              ? copy.needsAttention
              : isImportProvider(provider)
                ? row.publicFields.email || row.publicFields.accountId
                : row.publicFields?.authorization === "oauth"
                  ? copy.connectedAccount
                  : copy.apiToken,
        }))}
        onChange={onChange}
        footerAction={{
          label: copy.addConnection,
          icon: <Icon name="plus" className="size-4" />,
          onClick: add,
        }}
      />
    </div>
  );
}
