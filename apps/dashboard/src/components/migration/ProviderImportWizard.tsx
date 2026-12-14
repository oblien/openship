"use client";

import { useEffect, useState } from "react";
import { workerOwnerLabel } from "@/components/providers/worker-ownership";
import { useRouter } from "next/navigation";
import {
  providerImportOptions,
  providerImportRegions,
  type EcsSelection,
  type ProviderInspection,
  CLOUD_ACCOUNTS,
  computeProviderForCredential,
  providerImportKinds,
  isProviderProjectKind,
  providerProjectKind,
  type ImportProvider,
  type ProviderImportKind,
} from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { AccountDiscovery } from "./AccountDiscovery";
import { useAccountDiscovery } from "./useAccountDiscovery";
import type { DiscoveryChoice } from "./provider-discovery-model";
import { selectedEcs } from "./ecs-import-model";
import { ImportResourceLogo } from "./ImportResourceLogo";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";
import {
  ImportConnectionPicker,
  connectionSettings,
  loadImportConnections,
} from "./ImportConnectionPicker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { RegionSelect } from "@/components/ui/RegionSelect";
import type { Credential } from "@/lib/api/credentials";
import { providerImportApi, type InventoryItem } from "@/lib/api/provider-import";
import { invalidateSidebarNavCounts } from "@/lib/sidebar-nav-counts";
import { getApiErrorMessage } from "@/lib/api/client";
import { EcsServicePicker } from "./EcsServicePicker";
import { ComposeDraftButton } from "./ComposeDraftButton";
import { DeploymentDetails } from "./ProviderDeployment";

type Review = Awaited<ReturnType<typeof providerImportApi.review>>;
export function ProviderImportWizard({
  provider,
  initialConnectionId,
  onBack,
}: {
  provider: ImportProvider;
  initialConnectionId?: string;
  onBack: () => void;
}) {
  const router = useRouter();
  const { t } = useI18n();
  const copy = t.migration.linked;
  const common = t.migration.platform.wizard;
  const account = CLOUD_ACCOUNTS[provider];
  const kinds = Object.entries(providerImportKinds[provider])
    .filter(([value]) => isProviderProjectKind(value))
    .map(([value, label]) => ({ value, label }));
  const [kind, setKind] = useState<ProviderImportKind>(providerImportOptions[provider].defaultKind);
  const [choice, setChoice] = useState<DiscoveryChoice>();
  const [accounts, setAccounts] = useState<Credential[]>();
  const [selected, setSelected] = useState("");
  const [preferredRegion, setRegion] = useState("");
  const [deployments, setDeployments] = useState<InventoryItem[]>();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [review, setReview] = useState<Review>();
  const [cluster, setCluster] = useState<ProviderInspection>();
  const [scope, setScope] = useState<EcsSelection>();
  const [name, setName] = useState("");
  const [retry, setRetry] = useState(0);
  const [reload, setReload] = useState(0);
  const active = accounts?.find((a) => a.id === selected);
  const enabled =
    active?.status === "active" &&
    computeProviderForCredential(active.provider, active.publicFields) === provider;
  const regions = providerImportRegions(kind);
  const regional = regions.length > 0;
  const region = regions.find((r) => r.id === preferredRegion)?.id ?? regions[0]?.id;
  const discovery = useAccountDiscovery(provider, selected);
  const scanning = !!discovery.scan;
  const sourceFor = (group?: DiscoveryChoice) =>
    group
      ? {
          connectionId: selected,
          provider,
          kind: group.primary.kind,
          region: group.primary.region,
          ...(group.related.length ? { related: group.related } : {}),
        }
      : { connectionId: selected, provider, kind, ...(regional && { region }) };
  const source = sourceFor(choice);
  const category = providerProjectKind(source.kind);
  const disabled = !!busy;
  const open = (id: string) => router.push(`/projects/${encodeURIComponent(id)}/overview`);
  const reset = () => {
    discovery.clear();
    setChoice(undefined);
    setDeployments(undefined);
    setError("");
    setQuery("");
  };
  useEffect(() => {
    let cancelled = false;
    setError("");
    void loadImportConnections(provider, initialConnectionId)
      .then(({ accounts: saved, current, available }) => {
        if (cancelled) return;
        if (!available && !current) throw new Error(common.connectionsError);
        setAccounts(saved);
        setSelected(current?.id ?? "");
        setRegion(current?.publicFields.defaultRegion || "");
      })
      .catch((cause) => {
        if (!cancelled) setError(getApiErrorMessage(cause, common.connectionsError));
      });
    return () => {
      cancelled = true;
    };
  }, [provider, initialConnectionId, retry, common.connectionsError]);
  useEffect(() => {
    if (!enabled || scanning) return;
    let cancelled = false;
    setError("");
    setDeployments(undefined);
    void providerImportApi
      .inventory({ provider, kind, connectionId: selected, ...(regional && { region }) })
      .then((items) => {
        if (!cancelled) setDeployments(items);
      })
      .catch((cause) => {
        if (!cancelled) setError(getApiErrorMessage(cause, copy.failed));
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, scanning, selected, kind, region, regional, provider, reload, copy.failed]);

  async function inspect(
    item: InventoryItem,
    keepName = false,
    selection?: EcsSelection,
    group = choice,
  ) {
    if (disabled) return;
    if (item.projectId) {
      open(item.projectId);
      return;
    }
    if (item.managed) return;
    const current = sourceFor(group);
    if (!isProviderProjectKind(current.kind)) return;
    setBusy(item.id);
    setError("");
    try {
      const result = await providerImportApi.review({
        ...current,
        kind: current.kind,
        resourceId: item.id,
        ...(selection && { ecs: selection }),
      });
      if (result.deployment.ecs && !selection) {
        setCluster(result.deployment);
        setScope(
          group
            ? selectedEcs(result.deployment.ecs, new Set(group.services), new Map())
            : undefined,
        );
        return;
      }
      setScope(selection);
      setReview(result);
      if (!keepName) {
        const names = selection?.services;
        const prefix = names?.[0]?.split(/[-_]/)[0];
        const suggested =
          names?.length === 1
            ? names[0]
            : prefix &&
                names?.every((n) => n.startsWith(prefix + "-") || n.startsWith(prefix + "_"))
              ? prefix
              : result.deployment.name;
        setName((group?.name || suggested).slice(0, 100));
      }
    } catch (cause) {
      setError(getApiErrorMessage(cause, copy.failed));
    } finally {
      setBusy("");
    }
  }
  async function save() {
    if (!review?.proof || disabled || !name.trim() || !isProviderProjectKind(source.kind)) return;
    setBusy("import");
    setError("");
    try {
      const result = await providerImportApi.import({
        ...source,
        kind: source.kind,
        resourceId: review.deployment.id,
        ...(scope && { ecs: scope }),
        name: name.trim(),
        proof: review.proof,
      });
      invalidateSidebarNavCounts();
      open(result.projectId);
    } catch (cause) {
      setBusy("");
      setError(getApiErrorMessage(cause, copy.saveFailed));
    }
  }
  function back() {
    if (review) {
      setReview(undefined);
      setError("");
      return;
    }
    if (cluster) {
      setCluster(undefined);
      setScope(undefined);
      setError("");
      setReload((n) => n + 1);
      return;
    }
    if (scanning) {
      reset();
      return;
    }
    onBack();
  }
  const filter = query.trim().toLowerCase();
  const filtered = deployments?.filter((item) =>
    [item.name, item.detail, item.id].some((value) => value?.toLowerCase().includes(filter)),
  );
  const errorPanel = error && (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-danger-bg p-4 text-sm text-danger"
    >
      {error}
      {review ? (
        <Button
          variant="secondary"
          size="sm"
          disabled={disabled}
          onClick={() => void inspect(review.deployment, true, scope)}
        >
          <Icon name="refresh" />
          {copy.refresh}
        </Button>
      ) : cluster ? (
        <Button
          variant="secondary"
          size="sm"
          disabled={disabled}
          onClick={() => void inspect(cluster)}
        >
          <Icon name="refresh" />
          {copy.refresh}
        </Button>
      ) : scanning ? null : (
        <Button
          variant="secondary"
          size="sm"
          disabled={disabled}
          onClick={() => (accounts ? setReload((r) => r + 1) : setRetry((r) => r + 1))}
        >
          {t.migration.platform.source.retry}
        </Button>
      )}
    </div>
  );
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <InfrastructureProviderLogo
            providerId={provider}
            className="size-11 shrink-0 rounded-xl"
          />
          <div>
            <h2 className="text-lg font-semibold">
              {review
                ? copy.review
                : cluster
                  ? t.migration.discover.chooseProject
                  : scanning
                    ? interpolate(t.migration.accountDiscovery.title, { name: account.shortName })
                    : interpolate(common.importFrom, { name: account.shortName })}
            </h2>
            <p className="mt-0.5 text-sm text-muted-foreground">
              {review || cluster
                ? [active?.name, source.region].filter(Boolean).join(" · ")
                : scanning
                  ? t.migration.accountDiscovery.guide
                  : copy.lead}
            </p>
          </div>
        </div>
        <Button variant="ghost" size="sm" onClick={back} disabled={disabled}>
          <Icon name="arrow-left" className="rtl:rotate-180" />
          {common.back}
        </Button>
      </div>
      {discovery.scan && (
        <div hidden={!!review || !!cluster} className="space-y-4">
          {!review && !cluster && errorPanel}
          <AccountDiscovery
            scan={discovery.scan}
            account={active?.name ?? ""}
            disabled={disabled}
            stop={discovery.stop}
            retryScope={discovery.retryScope}
            restart={() => {
              setError("");
              void discovery.start();
            }}
            review={(group) => {
              setChoice(group);
              void inspect(group.primary, false, undefined, group);
            }}
          />
        </div>
      )}
      {review ? (
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
          <DeploymentDetails deployment={review.deployment} />
          <aside className="space-y-4 lg:sticky lg:top-5">
            <div className="space-y-4 rounded-2xl bg-card p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-semibold">{copy.summary}</h3>
                {category && (
                  <span className="text-xs text-muted-foreground">
                    {t.migration.accountDiscovery[category]}
                  </span>
                )}
              </div>
              <div className="space-y-2">
                <label htmlFor="linked-name" className="text-sm font-medium">
                  {t.migration.wizard.projectName}
                </label>
                <Input
                  id="linked-name"
                  variant="filled"
                  value={name}
                  maxLength={100}
                  disabled={disabled}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <p className="text-sm leading-relaxed text-muted-foreground">{copy.scope}</p>
              <div className="flex items-center gap-2 text-xs">
                <Icon name="shield" className="size-4 text-success" />
                {copy.noChange}
              </div>
            </div>
            {errorPanel}
            <Button
              className="w-full"
              disabled={disabled || !category || !review.proof || !name.trim()}
              onClick={() => void save()}
            >
              {busy ? <Icon name="spinner" className="animate-spin" /> : <Icon name="plus" />}
              {copy.action}
            </Button>
            {scope && source.kind === "ecs" && review.deployment.ecs && (
              <ComposeDraftButton
                source={{
                  ...source,
                  kind: source.kind,
                  resourceId: review.deployment.id,
                  ecs: scope,
                }}
                review={review}
                name={name}
                disabled={disabled}
                administrator={active?.publicFields.administratorAccess === "on"}
              />
            )}
          </aside>
        </div>
      ) : cluster?.ecs ? (
        <div className="space-y-4">
          {cluster.warnings.map((w) => (
            <p key={w} className="rounded-xl bg-warning-bg px-4 py-3 text-sm text-warning">
              {w}
            </p>
          ))}
          <EcsServicePicker
            key={cluster.id}
            cluster={cluster.name}
            ecs={cluster.ecs}
            initial={scope}
            disabled={disabled}
            error={errorPanel}
            open={open}
            onReview={(selection) => void inspect(cluster, false, selection)}
          />
        </div>
      ) : scanning ? null : (
        <>
          {!accounts && !error && (
            <div
              role="status"
              className="animate-pulse rounded-2xl bg-card p-6 text-sm text-muted-foreground"
            >
              {common.loadingConnections}
            </div>
          )}
          {accounts && (
            <div className="space-y-4 rounded-2xl bg-card p-5">
              <div
                className={
                  enabled
                    ? `grid items-end gap-4 ${regional ? "md:grid-cols-3" : "sm:grid-cols-2"}`
                    : undefined
                }
              >
                <ImportConnectionPicker
                  id="linked-account"
                  provider={provider}
                  connections={accounts}
                  value={selected}
                  disabled={disabled}
                  onChange={(value) => {
                    if (value === selected) return;
                    reset();
                    setSelected(value);
                    setRegion(
                      accounts.find((row) => row.id === value)?.publicFields.defaultRegion || "",
                    );
                  }}
                />
                {enabled && (
                  <div className="min-w-0 space-y-1.5">
                    <label className="block text-sm font-medium" htmlFor="linked-kind">
                      {copy.resourceType}
                    </label>
                    <CustomSelect
                      id="linked-kind"
                      variant="filled"
                      value={kind}
                      disabled={disabled}
                      options={kinds}
                      onChange={(value) => {
                        if (value === kind) return;
                        reset();
                        setKind(value as ProviderImportKind);
                      }}
                    />
                  </div>
                )}
                {enabled && regional && (
                  <RegionSelect
                    regions={regions}
                    value={region ?? ""}
                    disabled={disabled}
                    onChange={(value) => {
                      if (value === region) return;
                      reset();
                      setRegion(value);
                    }}
                  />
                )}
              </div>
              {enabled && providerImportOptions[provider].discovery && (
                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-4">
                  <p className="min-w-0 flex-1 text-sm text-muted-foreground">
                    {t.migration.accountDiscovery.lead}
                  </p>
                  <Button
                    size="sm"
                    disabled={disabled}
                    onClick={() => {
                      setError("");
                      setChoice(undefined);
                      void discovery.start();
                    }}
                  >
                    <Icon name="topology" />
                    {interpolate(t.migration.accountDiscovery.title, { name: account.shortName })}
                  </Button>
                </div>
              )}
              {active && !enabled && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-muted/50 p-4 text-sm">
                  <span>
                    {active.status === "active" && provider === "cloudflare"
                      ? copy.access
                      : copy.disconnected}
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => router.push(connectionSettings(provider, active))}
                  >
                    {copy.edit}
                  </Button>
                </div>
              )}
            </div>
          )}
          {errorPanel}
          {enabled && (!error || deployments) && (
            <section className="rounded-2xl bg-card">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/60 p-5">
                <h3 className="font-semibold">
                  {copy.deployments}
                  {deployments && (
                    <span className="ms-2 text-sm font-normal text-muted-foreground">
                      {deployments.length}
                    </span>
                  )}
                </h3>
                <div className="flex w-full items-center gap-2 sm:w-auto">
                  <Input
                    type="search"
                    className="h-9 min-w-0 sm:w-64"
                    placeholder={copy.search}
                    aria-label={copy.search}
                    variant="filled"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={copy.refresh}
                    disabled={disabled || (!deployments && !error)}
                    onClick={() => setReload((n) => n + 1)}
                  >
                    <Icon name="refresh" />
                  </Button>
                </div>
              </div>
              {!filtered && !error ? (
                <div
                  role="status"
                  className="flex items-center justify-center gap-2 p-10 text-sm text-muted-foreground"
                >
                  <Icon name="spinner" className="size-4 animate-spin" />
                  {copy.loading}
                </div>
              ) : filtered?.length === 0 ? (
                <p className="p-10 text-center text-sm text-muted-foreground">
                  {filter ? copy.noMatch : copy.empty}
                </p>
              ) : (
                <div className="divide-y divide-border/50 px-3 py-1">
                  {filtered?.map((item) => {
                    const unavailable = item.managed && !item.projectId;
                    const subtitle = [item.detail, item.id].find((v) => v && v !== item.name);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        disabled={disabled || unavailable}
                        onClick={() => void inspect(item)}
                        className="group flex w-full items-center gap-4 rounded-xl px-2 py-4 text-start hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <ImportResourceLogo kind={kind} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium">{item.name}</span>
                          {subtitle && (
                            <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                              {subtitle}
                            </span>
                          )}
                        </span>
                        <span className="max-w-[40%] text-xs text-muted-foreground [overflow-wrap:anywhere]">
                          {workerOwnerLabel(item, t.deploy.workerPlan) ??
                            (item.projectId ? copy.linked : item.status)}
                        </span>
                        {unavailable ? null : busy === item.id ? (
                          <Icon name="spinner" className="size-4 animate-spin" />
                        ) : (
                          <Icon
                            name="arrow-right"
                            className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground rtl:rotate-180"
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}
