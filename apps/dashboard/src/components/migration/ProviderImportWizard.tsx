"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  providerImportRegions,
  type EcsSelection,
  type ProviderInspection,
  CLOUD_ACCOUNTS,
  computeProviderForCredential,
  providerImportKinds,
  type CredentialProvider,
  type ImportProvider,
  type ProviderImportKind,
} from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { AppLogo } from "@/components/AppLogo";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";
import { CredentialForm } from "@/components/credentials/CredentialForm";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { RegionSelect } from "@/components/ui/RegionSelect";
import { credentialsApi, type Credential } from "@/lib/api/credentials";
import { providerImportApi, type InventoryItem } from "@/lib/api/provider-import";
import { invalidateSidebarNavCounts } from "@/lib/sidebar-nav-counts";
import { getApiErrorMessage } from "@/lib/api/client";
import { EcsServicePicker } from "./EcsServicePicker";
import { ComposeDraftButton } from "./ComposeDraftButton";
import { DeploymentDetails } from "./ProviderDeployment";

type Review = Awaited<ReturnType<typeof providerImportApi.review>>;
export function ProviderImportWizard({
  provider,
  onBack,
}: {
  provider: ImportProvider;
  onBack: () => void;
}) {
  const router = useRouter();
  const { t } = useI18n();
  const copy = t.migration.linked;
  const common = t.migration.platform.wizard;
  const account = CLOUD_ACCOUNTS[provider];
  const kinds = providerImportKinds[provider];
  const [kind, setKind] = useState<ProviderImportKind>(
    provider === "aws" ? "cloudfront" : "worker",
  );
  const mark = kind === "lambda-web" ? "lambda" : kind === "ec2" ? "ec2-instance" : kind;
  const [catalog, setCatalog] = useState<CredentialProvider>();
  const [accounts, setAccounts] = useState<Credential[]>();
  const [selected, setSelected] = useState("");
  const [preferredRegion, setRegion] = useState("");
  const [form, setForm] = useState<"add" | Credential>();
  const [saving, setSaving] = useState(false);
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
  const source = { connectionId: selected, provider, kind, ...(regional && { region }) };
  const disabled = !!busy || saving;
  const open = (id: string) => router.push(`/projects/${encodeURIComponent(id)}/overview`);
  const reset = () => {
    setDeployments(undefined);
    setError("");
    setQuery("");
  };
  useEffect(() => {
    let cancelled = false;
    setError("");
    void Promise.all([credentialsApi.providers(), credentialsApi.list()])
      .then(([providers, rows]) => {
        if (cancelled) return;
        const definition = providers.data.find((p) => p.id === account.credential);
        const saved = rows.data.filter((r) => r.provider === account.credential);
        const current =
          saved.find(
            (r) =>
              r.status === "active" &&
              computeProviderForCredential(r.provider, r.publicFields) === provider,
          ) ?? saved[0];
        if (!definition && !current) throw new Error(common.connectionsError);
        setCatalog(definition);
        setAccounts(saved);
        setSelected(current?.id ?? "");
        setRegion(current?.publicFields.defaultRegion || "");
        if (!current) setForm("add");
      })
      .catch((cause) => {
        if (!cancelled) setError(getApiErrorMessage(cause, common.connectionsError));
      });
    return () => {
      cancelled = true;
    };
  }, [account.credential, provider, retry, common.connectionsError]);
  useEffect(() => {
    if (!enabled || form) return;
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
  }, [enabled, form, selected, kind, region, regional, provider, reload, copy.failed]);

  async function inspect(item: InventoryItem, keepName = false, selection?: EcsSelection) {
    if (disabled) return;
    if (item.projectId) {
      open(item.projectId);
      return;
    }
    setBusy(item.id);
    setError("");
    try {
      const result = await providerImportApi.review({
        ...source,
        resourceId: item.id,
        ...(selection && { ecs: selection }),
      });
      if (result.deployment.ecs && !selection) {
        setCluster(result.deployment);
        setScope(undefined);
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
        setName(suggested.slice(0, 100));
      }
    } catch (cause) {
      setError(getApiErrorMessage(cause, copy.failed));
    } finally {
      setBusy("");
    }
  }
  async function save() {
    if (!review?.proof || disabled || !name.trim()) return;
    setBusy("import");
    setError("");
    try {
      const result = await providerImportApi.import({
        ...source,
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
    if (form && accounts?.length) {
      setForm(undefined);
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
      ) : (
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
                  : interpolate(common.importFrom, { name: account.shortName })}
            </h2>
            <p className="mt-0.5 text-sm text-muted-foreground">
              {review || cluster
                ? [active?.name, regional ? region : null].filter(Boolean).join(" · ")
                : copy.lead}
            </p>
          </div>
        </div>
        <Button variant="ghost" size="sm" onClick={back} disabled={disabled}>
          <Icon name="arrow-left" className="rtl:rotate-180" />
          {common.back}
        </Button>
      </div>
      {review ? (
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
          <DeploymentDetails deployment={review.deployment} />
          <aside className="space-y-4 lg:sticky lg:top-5">
            <div className="space-y-4 rounded-2xl bg-card p-5">
              <h3 className="font-semibold">{copy.summary}</h3>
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
              disabled={disabled || !review.proof || !name.trim()}
              onClick={() => void save()}
            >
              {busy ? <Icon name="spinner" className="animate-spin" /> : <Icon name="plus" />}
              {copy.action}
            </Button>
            {scope && review.deployment.ecs && (
              <ComposeDraftButton
                source={{ ...source, resourceId: review.deployment.id, ecs: scope }}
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
      ) : form && catalog ? (
        <div className="mx-auto max-w-2xl rounded-2xl bg-card p-5">
          <CredentialForm
            key={form === "add" ? "new" : form.id}
            provider={catalog}
            existing={form === "add" ? undefined : form}
            cloudflareService={provider === "cloudflare" ? "workers" : undefined}
            onBusyChange={setSaving}
            onCancel={back}
            onSaved={(row) => {
              reset();
              setAccounts((current) => [...(current ?? []).filter((r) => r.id !== row.id), row]);
              setSelected(row.id);
              setRegion(row.publicFields.defaultRegion || "");
              setForm(undefined);
            }}
          />
        </div>
      ) : (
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
                className={`grid items-end gap-4 ${regional ? "md:grid-cols-3" : "sm:grid-cols-2"}`}
              >
                <div className="min-w-0 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-sm font-medium" htmlFor="linked-account">
                      {common.connection}
                    </label>
                    {catalog && (
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={() => setForm("add")}
                        className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                      >
                        <Icon name="plus" className="size-3.5" />
                        {common.addConnection}
                      </button>
                    )}
                  </div>
                  <CustomSelect
                    id="linked-account"
                    variant="filled"
                    value={selected}
                    disabled={disabled}
                    options={accounts.map((row) => ({
                      value: row.id,
                      label: row.name,
                      description: row.publicFields.email || row.publicFields.accountId,
                    }))}
                    onChange={(value) => {
                      if (value === selected) return;
                      reset();
                      setSelected(value);
                      const next = accounts.find((r) => r.id === value)?.publicFields.defaultRegion;
                      setRegion(next || "");
                    }}
                  />
                </div>
                <div className="min-w-0 space-y-1.5">
                  <label className="block text-sm font-medium" htmlFor="linked-kind">
                    {copy.resourceType}
                  </label>
                  <CustomSelect
                    id="linked-kind"
                    variant="filled"
                    value={kind}
                    disabled={disabled}
                    options={Object.entries(kinds).map(([value, label]) => ({ value, label }))}
                    onChange={(value) => {
                      if (value === kind) return;
                      reset();
                      setKind(value as ProviderImportKind);
                    }}
                  />
                </div>
                {regional && (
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
              {active && !enabled && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-muted/50 p-4 text-sm">
                  <span>
                    {active.status === "active" && provider === "cloudflare"
                      ? copy.access
                      : copy.disconnected}
                  </span>
                  {catalog && (
                    <Button variant="secondary" size="sm" onClick={() => setForm(active)}>
                      {copy.edit}
                    </Button>
                  )}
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
                    const subtitle = [item.detail, item.id].find((v) => v && v !== item.name);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        disabled={disabled}
                        onClick={() => void inspect(item)}
                        className="group flex w-full items-center gap-4 rounded-xl px-2 py-4 text-start hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {provider === "aws" ? (
                          <AppLogo
                            src={`/provider-logos/aws-${mark}.svg`}
                            className="size-8 shrink-0 rounded-lg"
                          />
                        ) : (
                          <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted/60 text-muted-foreground">
                            <Icon name={kind === "pages" ? "globe" : "cloud"} className="size-5" />
                          </span>
                        )}
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium">{item.name}</span>
                          {subtitle && (
                            <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                              {subtitle}
                            </span>
                          )}
                        </span>
                        <span className="max-w-[30%] truncate text-xs text-muted-foreground">
                          {item.projectId ? copy.linked : item.status}
                        </span>
                        {busy === item.id ? (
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
