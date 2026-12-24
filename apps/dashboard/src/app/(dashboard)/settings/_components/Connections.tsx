"use client";

import { FormSkeleton, SkeletonRegion, SkeletonRow } from "@/components/ui/Skeleton";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Icon as UiIcon } from "@repo/ui/icons";

import { useEffect, useMemo, useState } from "react";
import { CredentialForm } from "@/components/credentials/CredentialForm";
import { sshServerSetupHref } from "@/components/servers/ssh-server-providers";
import { Button } from "@/components/ui/button";

import type { Credential } from "@/lib/api/credentials";
import { gitSourcesChangedEvent } from "@/lib/api/git";
import {
  gitProviderDefinition,
  migrationHref,
  parseMigrationSource,
  type CredentialProvider,
  type MigrationSourceKind,
} from "@repo/core";
import { GitConnectionPrompt } from "@/components/git/GitConnectionStatusRow";
import { integrationAccountHref, integrationSettingsHref, providerHref } from "@/lib/integration-navigation";
import { useWorkspaceConnections } from "@/hooks/use-workspace-connections";
import { useResourceScope } from "@/hooks/use-scoped-resource";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { ConnectionAccountRow } from "./ConnectionAccountRow";
import { SettingsSection } from "./SettingsSection";
import {
  IntegrationCatalog,
  IntegrationLogo,
  integrationCatalog,
  providerCopy,
  type Integration,
} from "@/components/credentials/IntegrationCatalog";

type ConnectionsProps = { gitProvider?: string };

export function Connections({ gitProvider }: ConnectionsProps) {
  const workspace = useResourceScope();
  return <ProviderConnections key={workspace} gitProvider={gitProvider} />;
}

function ProviderConnections({ gitProvider }: ConnectionsProps) {
  const { t } = useI18n();
  const copy = t.settings.credentials;
  const router = useRouter();
  const params = useSearchParams();
  const selected = params.get("provider");
  const { data, loading, error, refresh, byProvider } = useWorkspaceConnections();
  const providers = useMemo(
    () =>
      data?.providers.filter((p) =>
        gitProvider ? p.capability === "git" && p.id === gitProvider : p.capability !== "git",
      ) ?? [],
    [data, gitProvider],
  );
  const integrations = useMemo(
    () => (gitProvider ? [] : integrationCatalog(providers, copy)),
    [providers, copy, gitProvider],
  );

  useEffect(() => {
    if (gitProvider || loading || selected) return;
    function followBookmark() {
      const hash = window.location.hash.slice(1);
      const match = integrations.find((item) => item.providers.some((p) => p.id === hash));
      if (match) router.replace(integrationSettingsHref(match.id), { scroll: false });
      else if (hash === "cloud-accounts" || hash === "other-connections")
        document.getElementById(hash)?.scrollIntoView({ block: "start" });
    }
    followBookmark();
    window.addEventListener("hashchange", followBookmark);
    return () => window.removeEventListener("hashchange", followBookmark);
  }, [gitProvider, integrations, loading, router, selected]);

  if (loading) {
    if (selected && params.get("view") === "add")
      return <FormSkeleton label={t.settings.common.loading} className="rounded-2xl bg-card p-5" />;
    return (
      <SkeletonRegion label={t.settings.common.loading} className="@container">
        <div
          className={selected || gitProvider ? "space-y-2" : "grid gap-3 @min-[20rem]:grid-cols-2"}
        >
          {Array.from({ length: selected || gitProvider ? 2 : 6 }, (_, index) => (
            <div key={index} className="rounded-2xl bg-card p-4">
              <SkeletonRow />
            </div>
          ))}
        </div>
      </SkeletonRegion>
    );
  }
  if (error)
    return (
      <div className="flex items-center justify-between gap-3">
        <p role="alert" className="text-sm text-muted-foreground">
          {error}
        </p>
        <Button type="button" variant="secondary" size="sm" onClick={refresh}>
          {t.onboarding.loading.retry}
        </Button>
      </div>
    );
  if (!gitProvider && selected) {
    const integration = integrations.find((item) => item.id === selected);
    const addingAccount = !!integration?.providers.length && params.get("view") === "add";
    const fromProvider = params.get("from") === "providers" && integration?.section === "cloud";
    const source = params.get("from") === "migration" ? parseMigrationSource(selected) : null;
    const importSource = source && source !== "server" ? source : undefined;
    const accountId = params.get("account") ?? undefined;
    const listHref = importSource
      ? migrationHref(importSource, accountId)
      : fromProvider
        ? providerHref(selected, accountId)
        : integrationSettingsHref(selected);
    function closeAdd() {
      if (window.history.state?.integrationParent === listHref) router.back();
      else router.replace(listHref, { scroll: false });
    }
    return (
      <div className="space-y-4">
        <Link
          href={addingAccount || fromProvider || importSource ? listHref : integrationSettingsHref()}
          replace={addingAccount || !!importSource}
          onNavigate={
            addingAccount
              ? (event) => {
                  event.preventDefault();
                  closeAdd();
                }
              : undefined
          }
          className="inline-flex items-center gap-2 rounded-md text-sm text-muted-foreground hover:text-foreground focus-visible:outline-ring"
        >
          <UiIcon name="arrow-left" className="size-4 rtl:rotate-180" />
          {importSource
            ? t.migration.platform.source.heading
            : addingAccount || fromProvider ? integration?.label : t.settings.sidebar.tabs.credentials}
        </Link>
        {integration ? (
          <>
            {integration.providers.length > 0 && (
              <ProviderAccounts
                key={JSON.stringify([integration.id, addingAccount, accountId, importSource])}
                initialAccount={accountId}
                onRepairVerified={
                  selected === "aws" && params.get("view") === "repair"
                    ? (account) => router.replace(
                        integrationAccountHref(selected, account, {
                          from: fromProvider ? "providers" : undefined,
                        }),
                        { scroll: false },
                      )
                    : undefined
                }
                addView={addingAccount}
                importSource={importSource}
                onConnectionSaved={importSource
                  ? (id) => router.replace(migrationHref(importSource, id))
                  : addingAccount && selected === "cloudflare"
                    ? (id) => { refresh(); router.replace(providerHref(selected, id)); }
                    : undefined}
                onStartAdd={() => {
                  window.history.pushState(
                    { integrationParent: listHref },
                    "",
                    integrationSettingsHref(
                      selected,
                      "add",
                      importSource ? "migration" : fromProvider ? "providers" : undefined,
                    ),
                  );
                }}
                onCloseAdd={closeAdd}
                integration={integration}
                providers={integration.providers}
                byProvider={byProvider}
                refresh={refresh}
              />
            )}
            {integration.ssh && !addingAccount && (
              <SettingsSection
                icon="terminal"
                logo={
                  integration.providers.length ? undefined : (
                    <IntegrationLogo integration={integration} />
                  )
                }
                title={
                  integration.providers.length ? t.servers.form.sshConnection : integration.label
                }
                description={t.servers.form.sshConnectionDesc}
              >
                <div className="flex flex-wrap gap-2">
                  <Button asChild size="sm">
                    <Link href={sshServerSetupHref(integration.ssh.id, "integrations")}>
                      <UiIcon name="plus" className="size-4" />
                      {t.servers.setup.addServer}
                    </Link>
                  </Button>
                  <Button asChild variant="ghost" size="sm">
                    <a href={integration.ssh.guide} target="_blank" rel="noopener noreferrer">
                      {t.servers.networks.providerGuide}
                      <UiIcon name="arrow-up-right" className="size-4" />
                    </a>
                  </Button>
                </div>
              </SettingsSection>
            )}
          </>
        ) : (
          <p role="status" className="rounded-2xl bg-card p-5 text-sm text-muted-foreground">
            {copy.integrationUnavailable}
          </p>
        )}
      </div>
    );
  }
  if (gitProvider && !providers.length)
    return <p className="py-2 text-sm text-muted-foreground">{copy.noProviders}</p>;
  if (gitProvider)
    return (
      <ProviderAccounts
        key={gitProvider}
        gitProvider={gitProvider}
        providers={providers}
        byProvider={byProvider}
        refresh={refresh}
      />
    );
  return <IntegrationCatalog integrations={integrations} byProvider={byProvider} />;
}

function ProviderAccounts({
  gitProvider,
  initialAccount,
  onRepairVerified,
  integration,
  addView = false,
  importSource,
  onConnectionSaved,
  onStartAdd,
  onCloseAdd,
  providers,
  byProvider,
  refresh,
}: {
  gitProvider?: string;
  initialAccount?: string | null;
  onRepairVerified?: (id: string) => void;
  integration?: Integration;
  addView?: boolean;
  importSource?: Exclude<MigrationSourceKind, "server">;
  onConnectionSaved?: (id: string) => void;
  onStartAdd?: () => void;
  onCloseAdd?: () => void;
  providers: CredentialProvider[];
  byProvider: ReadonlyMap<string, Credential[]>;
  refresh: () => void;
}) {
  const { t } = useI18n();
  const copy = t.settings.credentials;
  const [adding, setAdding] = useState<string | null>(
    addView && providers.length === 1 ? providers[0].id : null,
  );
  const choosing = addView && !adding;
  const closeForm = onCloseAdd ?? (() => setAdding(null));
  const [managedId, setManagedId] = useState<string | null>(initialAccount ?? null);
  const [editing, setEditing] = useState<string | null>(
    importSource && !addView ? initialAccount ?? null : null,
  );

  const refreshConnection = (provider: string) => {
    if (gitProviderDefinition(provider))
      window.dispatchEvent(new Event(gitSourcesChangedEvent(provider)));
    refresh();
  };
  function accessLabel(provider: CredentialProvider) {
    return provider.capability === "dns"
      ? "DNS"
      : (providerCopy(copy, provider.id)?.label ?? provider.label);
  }

  const accounts = (
    <div className="divide-y divide-border/40">
      {providers.map((provider) => {
        const held = byProvider.get(provider.id) ?? [];
        if (!gitProvider && (choosing || (adding ? adding !== provider.id : !held.length)))
          return null;
        const pLoc = providerCopy(copy, provider.id);
        const pLabel = pLoc?.label ?? provider.label;
        const git = gitProvider ? gitProviderDefinition(provider.id) : undefined;
        const toggleAdd = () => {
          setAdding(adding === provider.id ? null : provider.id);
          setEditing(null);
          setManagedId(null);
        };
        const addButton = (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            aria-label={copy.connect}
            aria-expanded={adding === provider.id}
            onClick={toggleAdd}
          >
            <UiIcon name="plus" className="size-3.5" />
            {copy.connect}
          </Button>
        );
        const content = (
          <div className={git ? "space-y-4" : undefined}>
            {git && held.length === 0 && (
              <GitConnectionPrompt
                provider={git}
                expanded={adding === provider.id}
                onConnect={toggleAdd}
              />
            )}
            {!git && providers.length > 1 && (
              <h3 className="text-sm font-semibold text-foreground">{accessLabel(provider)}</h3>
            )}

            {adding === provider.id && (
              <div className={git ? "rounded-xl bg-muted/30 p-4" : "pt-2"}>
                <CredentialForm
                  provider={provider}
                  cloudflareService={importSource === "cloudflare" ? "workers" : undefined}
                  initialName={
                    importSource && integration?.section !== "cloud"
                      ? interpolate(t.migration.platform.wizard.connectionName, { name: provider.label })
                      : undefined
                  }
                  onCancel={closeForm}
                  onSaved={(row) => {
                    if (onConnectionSaved) return onConnectionSaved(row.id);
                    closeForm();
                    refreshConnection(provider.id);
                  }}
                />
              </div>
            )}

            {held.length > 0 && (git || !adding) && (
              <div className={git ? "divide-y divide-border/40" : "space-y-2"}>
                {held.map((row) => (
                  <ConnectionAccountRow
                    key={row.id}
                    row={row}
                    provider={provider}
                    git={git}
                    managing={managedId === row.id}
                    onRepairVerified={initialAccount === row.id ? onRepairVerified : undefined}
                    editing={editing === row.id}
                    onSaved={initialAccount === row.id ? onConnectionSaved : undefined}
                    onManage={() => {
                      setManagedId(managedId === row.id ? null : row.id);
                      setEditing(null);
                      setAdding(null);
                    }}
                    onEdit={(open) => {
                      setEditing(open ? row.id : null);
                      if (open) setManagedId(row.id);
                      setAdding(null);
                    }}
                    onChanged={() => refreshConnection(provider.id)}
                  />
                ))}
              </div>
            )}
          </div>
        );
        return (
          <section
            key={provider.id}
            id={provider.id}
            aria-label={pLabel}
            className="scroll-mt-24 py-4 first:pt-0 last:pb-0"
          >
            {git ? (
              <SettingsSection icon="plug" title={copy.title} action={held.length > 0 && addButton}>
                {content}
              </SettingsSection>
            ) : (
              content
            )}
          </section>
        );
      })}
    </div>
  );

  if (!integration) return accounts;
  const hasAccounts = providers.some((p) => byProvider.get(p.id)?.length);
  const addLabel = integration.section === "cloud" ? copy.addAccount : copy.connect;
  const summary =
    providers.length > 1
      ? providers.map(accessLabel).join(" · ")
      : (providerCopy(copy, providers[0].id)?.summary ?? providers[0].summary);
  return (
    <SettingsSection
      icon="plug"
      logo={<IntegrationLogo integration={integration} />}
      title={integration.label}
      description={summary}
      action={
        !addView && (
          <Button
            type="button"
            size="sm"
            variant={hasAccounts ? "secondary" : "default"}
            onClick={onStartAdd}
          >
            <UiIcon name="plus" className="size-4" />
            {addLabel}
          </Button>
        )
      }
    >
      {choosing ? (
        <fieldset>
          <legend className="mb-3 text-sm font-medium">{copy.connectionType}</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {providers.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => setAdding(p.id)}
                className="flex items-center gap-3 rounded-xl bg-muted/50 p-4 text-start hover:bg-muted focus-visible:outline-ring"
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium">{accessLabel(p)}</span>
                  <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">
                    {providerCopy(copy, p.id)?.summary ?? p.summary}
                  </span>
                </span>
                <UiIcon
                  name="chevron-right"
                  className="size-4 shrink-0 text-muted-foreground rtl:rotate-180"
                />
              </button>
            ))}
          </div>
          <Button type="button" variant="ghost" size="sm" className="mt-3" onClick={onCloseAdd}>
            {t.settings.common.cancel}
          </Button>
        </fieldset>
      ) : hasAccounts || adding ? (
        accounts
      ) : (
        <p className="text-sm text-muted-foreground">{copy.noneForProvider}</p>
      )}
    </SettingsSection>
  );
}
