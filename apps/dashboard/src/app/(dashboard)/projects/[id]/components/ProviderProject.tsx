"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  CLOUD_ACCOUNTS,
  ecsSelection,
  isProviderProjectKind,
  migrationHref,
  providerImportLabel,
  supportsProviderControls,
  type ProviderImport,
} from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { useProjectSettings } from "@/context/ProjectSettingsContext";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/Modal";
import { invalidateProjectCaches } from "@/hooks/useProjectEndpoints";
import { invalidateSidebarNavCounts } from "@/lib/sidebar-nav-counts";
import { getApiErrorMessage } from "@/lib/api/client";
import { ProviderControls } from "@/components/migration/ProviderControls";
import { ImportResourceLogo } from "@/components/migration/ImportResourceLogo";
import { ComposeDraftButton } from "@/components/migration/ComposeDraftButton";
import { providerImportApi } from "@/lib/api/provider-import";

type Props = { link: ProviderImport };

function useProviderProject(link: ProviderImport) {
  const { id, projectData, setProjectData } = useProjectSettings();
  const canManage = !!projectData.canManageProviderImport && projectData.id === id;
  function onRefresh(next: ProviderImport) {
    setProjectData((prev) =>
      prev.id === id && prev.providerImport?.identity === link.identity
        ? { ...prev, providerImport: next }
        : prev,
    );
  }
  return { id, name: projectData.name, canManage, onRefresh };
}

export function ProviderSync({ link }: Props) {
  const { id, canManage, onRefresh } = useProviderProject(link);
  const { t } = useI18n();
  const copy = t.migration.linked;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!canManage || !isProviderProjectKind(link.kind)) return null;
  async function refresh() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      onRefresh(await providerImportApi.refresh({ projectId: id, identity: link.identity }));
      invalidateProjectCaches(id);
    } catch (cause) {
      setError(getApiErrorMessage(cause, copy.failed));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      {error && (
        <span role="alert" className="text-xs text-danger">
          {error}
        </span>
      )}
      <Button variant="secondary" size="sm" disabled={busy} onClick={() => void refresh()}>
        <Icon name={busy ? "spinner" : "refresh"} className={busy ? "animate-spin" : ""} />
        {copy.refresh}
      </Button>
    </div>
  );
}

export function ProviderDeploymentActions({ link }: Props) {
  const { id, canManage, onRefresh } = useProviderProject(link);
  const { t } = useI18n();
  const copy = t.migration.linked;
  if (canManage && supportsProviderControls(link.kind))
    return (
      <ProviderControls
        key={link.identity}
        id={id}
        link={link}
        disabled={false}
        onRefresh={onRefresh}
      />
    );
  return (
    <p className="text-xs leading-relaxed text-muted-foreground">
      {interpolate(copy.readOnly, { name: CLOUD_ACCOUNTS[link.provider].shortName })}
    </p>
  );
}

export function ProviderDeploymentCard({ link }: Props) {
  const { t } = useI18n();
  const copy = t.migration.linked;
  const provider = CLOUD_ACCOUNTS[link.provider].shortName;
  return (
    <section className="min-w-0 space-y-3 rounded-2xl bg-card p-5">
      <div className="flex items-center gap-3">
        <ImportResourceLogo kind={link.kind} />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold">{link.name}</h2>
          <p className="truncate text-xs text-muted-foreground">
            {providerImportLabel(link.kind)} · {link.status}
          </p>
        </div>
        <a
          href={link.consoleUrl}
          rel="noreferrer"
          target="_blank"
          className="shrink-0 rounded-lg p-2 text-muted-foreground hover:bg-muted hover:text-foreground"
          title={interpolate(copy.console, { name: provider })}
          aria-label={interpolate(copy.console, { name: provider })}
        >
          <Icon name="arrow-up-right" className="size-4" />
        </a>
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {interpolate(copy.lastSync, { time: new Date(link.syncedAt).toLocaleString() })}
      </p>
      <ProviderDeploymentActions link={link} />
    </section>
  );
}

export function ProviderReferenceNotice({ link }: Props) {
  const { t } = useI18n();
  const { setActiveTab, projectData } = useProjectSettings();
  const copy = t.migration.accountDiscovery;
  return (
    <section className="space-y-4 rounded-2xl bg-card p-5">
      <div className="flex min-w-0 items-center gap-3">
        <ImportResourceLogo kind={link.kind} />
        <div className="min-w-0">
          <h2 className="truncate text-base font-semibold">{link.name}</h2>
          <p className="text-xs text-muted-foreground">{providerImportLabel(link.kind)}</p>
        </div>
      </div>
      <p className="text-sm leading-relaxed text-muted-foreground">{copy.legacy}</p>
      {projectData.canManageProviderImport && (
        <div className="flex flex-wrap items-center gap-2">
          <Button asChild>
            <Link href={migrationHref(link.provider, link.credentialId)}>
              {copy.importApp}
              <Icon name="arrow-right" className="rtl:rotate-180" />
            </Link>
          </Button>
          <Button variant="secondary" onClick={() => setActiveTab("advanced")}>
            {t.projects.sidebar.tabs.settings}
          </Button>
        </div>
      )}
    </section>
  );
}

export function ProviderSettings({ link }: Props) {
  const router = useRouter();
  const { id, name, canManage } = useProviderProject(link);
  const { t } = useI18n();
  const copy = t.migration.linked;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);
  async function unlink() {
    if (busy || !canManage) return;
    setBusy(true);
    setError("");
    try {
      await providerImportApi.unlink({ projectId: id, identity: link.identity });
      invalidateProjectCaches(id);
      invalidateSidebarNavCounts();
      router.replace("/projects");
    } catch (cause) {
      setError(getApiErrorMessage(cause, copy.unlinkError));
      setBusy(false);
    }
  }
  return (
    <div className="space-y-4">
      <section className="space-y-3 rounded-2xl bg-card p-5">
        <h2 className="font-semibold">{name}</h2>
        <p className="text-sm text-muted-foreground">
          {[providerImportLabel(link.kind), link.region].filter(Boolean).join(" · ")}
        </p>
        <code className="block break-all text-xs">{link.id}</code>
        {!isProviderProjectKind(link.kind) && (
          <p className="text-sm leading-relaxed text-muted-foreground">
            {t.migration.accountDiscovery.legacy}
          </p>
        )}
      </section>
      {canManage && link.kind === "ecs" && link.ecs && (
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
        <section className="flex flex-wrap items-center justify-between gap-4 rounded-2xl bg-card p-5">
          <p className="min-w-48 flex-1 text-sm leading-relaxed text-muted-foreground">
            {copy.unlinkHint}
          </p>
          <Button variant="destructive" disabled={busy} onClick={() => setConfirm(true)}>
            {copy.unlink}
          </Button>
        </section>
      )}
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
            <Button variant="destructive" disabled={!!busy} onClick={() => void unlink()}>
              {copy.unlink}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
