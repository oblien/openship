"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  CLOUD_ACCOUNTS,
  supportsProviderControls,
  providerImportLabel,
  ecsSelection,
  type ProviderInspection,
  type ProviderImport,
} from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/Modal";
import { invalidateProjectCaches } from "@/hooks/useProjectEndpoints";
import { invalidateSidebarNavCounts } from "@/lib/sidebar-nav-counts";
import { getApiErrorMessage } from "@/lib/api/client";
import { ProviderControls } from "./ProviderControls";
import { EcsReview } from "./EcsReview";
import { ComposeDraftButton } from "./ComposeDraftButton";
import { providerImportApi } from "@/lib/api/provider-import";

export function DeploymentDetails({
  deployment: d,
  projectName,
}: {
  deployment: ProviderInspection;
  projectName?: string;
}) {
  const { t } = useI18n();
  const copy = t.migration.linked;
  const [only] = d.components;
  const inline =
    d.components.length === 1 &&
    only?.name === d.name &&
    d.detail &&
    only.detail.startsWith(d.detail + " · ");
  const subtitle = inline ? only.detail : d.detail;
  const identifiers = [
    [copy.resourceId, d.id === d.name ? undefined : d.id],
    [copy.revision, d.revision],
  ].filter((row) => row[1]);
  return (
    <div className="min-w-0 space-y-4">
      <section className="rounded-2xl bg-card">
        <div className="flex flex-wrap items-center justify-between gap-3 p-5">
          <div className="min-w-0">
            <h2 className="break-all font-semibold">
              {d.name === projectName ? copy.details : d.name}
            </h2>
            {subtitle && subtitle !== d.name && (
              <p className="mt-1 break-words text-sm text-muted-foreground">{subtitle}</p>
            )}
          </div>
          <span className="rounded-full bg-muted px-3 py-1 text-xs">{d.status}</span>
        </div>
        {(d.domains.length > 0 || identifiers.length > 0) && (
          <dl className="space-y-4 border-t border-border/60 p-5 text-sm">
            {d.domains.length > 0 && (
              <div className="grid gap-1 sm:grid-cols-[9rem_minmax(0,1fr)]">
                <dt className="text-muted-foreground">{copy.domains}</dt>
                <dd className="space-y-2">
                  {d.domains.map((domain) => (
                    <a
                      key={domain}
                      href={`https://${domain}`}
                      target="_blank"
                      rel="noreferrer"
                      className="flex w-fit items-center gap-1 break-all hover:underline"
                    >
                      {domain}
                      <Icon
                        name="arrow-up-right"
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                    </a>
                  ))}
                </dd>
              </div>
            )}
            {identifiers.map(([label, value]) => (
              <div key={label} className="grid gap-1 sm:grid-cols-[9rem_minmax(0,1fr)]">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="break-all font-mono text-xs leading-5">{value}</dd>
              </div>
            ))}
          </dl>
        )}
      </section>
      {d.warnings.map((w) => (
        <p key={w} className="rounded-xl bg-warning-bg p-4 text-sm text-warning">
          {w}
        </p>
      ))}
      {d.ecs && <EcsReview ecs={d.ecs} />}
      {!d.ecs && !inline && d.components.length > 0 && (
        <section className="rounded-2xl bg-card px-5 py-4">
          <h2 className="mb-2 font-semibold">{copy.resources}</h2>
          <div className="divide-y divide-border/50">
            {d.components.map((c, i) => (
              <div key={i} className="flex flex-wrap justify-between gap-2 py-3 text-sm">
                <span className="break-all">{c.name}</span>
                <span className="break-all text-muted-foreground">{c.detail}</span>
              </div>
            ))}
          </div>
        </section>
      )}
      {!d.ecs && d.variables.length > 0 && (
        <section className="space-y-3 rounded-2xl bg-card p-5">
          <h2 className="font-semibold">{copy.variables}</h2>
          <div className="flex flex-wrap gap-2">
            {d.variables.map((name) => (
              <code key={name} className="break-all rounded-lg bg-muted px-2.5 py-1.5 text-xs">
                {name}
              </code>
            ))}
          </div>
        </section>
      )}
      {d.releases.length > 0 && (
        <section className="rounded-2xl bg-card px-5 py-4">
          <h2 className="mb-2 font-semibold">{copy.releases}</h2>
          <ol className="max-h-72 divide-y divide-border/50 overflow-auto">
            {d.releases.map((r) => (
              <li
                key={r.id}
                className="flex flex-wrap items-baseline justify-between gap-2 py-3 text-sm"
              >
                <div className="min-w-0">
                  <p className="break-all font-mono text-xs">{r.id}</p>
                  {r.detail && <p className="mt-1 text-xs text-muted-foreground">{r.detail}</p>}
                </div>
                {r.createdAt && (
                  <time className="text-xs text-muted-foreground" dateTime={r.createdAt}>
                    {new Date(r.createdAt).toLocaleString()}
                  </time>
                )}
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}

export function LinkedProject({
  id,
  name,
  link,
  onRefresh,
  canManage,
}: {
  canManage: boolean;
  id: string;
  name: string;
  link: ProviderImport;
  onRefresh: (next: ProviderImport) => void;
}) {
  const router = useRouter();
  const { t } = useI18n();
  const copy = t.migration.linked;
  const provider = CLOUD_ACCOUNTS[link.provider].shortName;
  const controls = canManage && supportsProviderControls(link.kind);
  const [busy, setBusy] = useState<"refresh" | "unlink">();
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);
  async function run(action: "refresh" | "unlink") {
    if (busy) return;
    setBusy(action);
    setError("");
    try {
      const input = { projectId: id, identity: link.identity };
      if (action === "unlink") {
        await providerImportApi.unlink(input);
        invalidateProjectCaches(id);
        invalidateSidebarNavCounts();
        router.replace("/projects");
      } else {
        const fresh = await providerImportApi.refresh(input);
        onRefresh(fresh);
        invalidateProjectCaches(id);
      }
    } catch (cause) {
      setError(getApiErrorMessage(cause, action === "unlink" ? copy.unlinkError : copy.failed));
    } finally {
      setBusy(undefined);
    }
  }
  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <Link
          href="/projects"
          className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
        >
          <Icon name="arrow-left" className="size-4 rtl:rotate-180" />
          {t.migration.platform.wizard.back}
        </Link>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="break-all text-2xl font-semibold">{name}</h1>
          {canManage && (
            <Button variant="secondary" disabled={!!busy} onClick={() => void run("refresh")}>
              <Icon
                name={busy === "refresh" ? "spinner" : "refresh"}
                className={busy === "refresh" ? "animate-spin" : ""}
              />
              {busy === "refresh" ? copy.syncing : copy.refresh}
            </Button>
          )}
        </div>
      </div>
      {error && !confirm && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
        <DeploymentDetails deployment={link} projectName={name} />
        <aside className="space-y-4 self-start">
          <div className="space-y-4 rounded-2xl bg-card p-5">
            <div className="flex items-center gap-3">
              <InfrastructureProviderLogo
                providerId={link.provider}
                className="size-10 rounded-xl"
              />
              <div>
                <p className="font-medium">{providerImportLabel(link.kind)}</p>
                <p className="text-xs text-muted-foreground">
                  {provider}
                  {link.region && ` · ${link.region}`}
                </p>
              </div>
            </div>
            <p className="text-sm leading-relaxed text-muted-foreground">
              {interpolate(controls ? copy.managedHint : copy.readOnly, { name: provider })}
            </p>
            {controls && (
              <ProviderControls id={id} link={link} disabled={!!busy} onRefresh={onRefresh} />
            )}
            <Button asChild variant={controls ? "secondary" : "default"} className="w-full">
              <a href={link.consoleUrl} rel="noreferrer" target="_blank">
                {interpolate(copy.console, { name: provider })}
                <Icon name="arrow-up-right" />
              </a>
            </Button>
            <p className="text-xs text-muted-foreground">
              {interpolate(copy.lastSync, { time: new Date(link.syncedAt).toLocaleString() })}
            </p>
          </div>
          {canManage && link.ecs && (
            <ComposeDraftButton
              disabled={!!busy}
              name={name + "-draft"}
              source={{
                connectionId: link.credentialId,
                provider: link.provider,
                kind: link.kind,
                region: link.region,
                resourceId: link.id,
                ecs: ecsSelection(link.ecs),
              }}
            />
          )}
          {canManage && (
            <Button
              className="w-full"
              variant="ghost"
              disabled={!!busy}
              onClick={() => {
                setError("");
                setConfirm(true);
              }}
            >
              {copy.unlink}
            </Button>
          )}
        </aside>
      </div>
      <Modal
        isOpen={canManage && confirm}
        onClose={() => {
          setError("");
          setConfirm(false);
        }}
        closable={!busy}
        width="440px"
        maxWidth="94vw"
      >
        <div className="space-y-4 p-6">
          <h2 className="break-words pe-6 text-lg font-semibold">
            {interpolate(copy.unlinkHeading, { name })}
          </h2>
          <p className="text-sm leading-relaxed text-muted-foreground">{copy.unlinkHint}</p>
          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button
              variant="ghost"
              disabled={!!busy}
              onClick={() => {
                setError("");
                setConfirm(false);
              }}
            >
              {t.migration.wizard.cancel}
            </Button>
            <Button variant="destructive" disabled={!!busy} onClick={() => void run("unlink")}>
              {copy.unlink}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
