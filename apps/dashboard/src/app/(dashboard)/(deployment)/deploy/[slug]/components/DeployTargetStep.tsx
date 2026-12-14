"use client";

import { SetupColumns, SetupSidebar } from "./SetupLayout";

import type { PricingState } from "./ReleaseEstimate";
import { ManagedReleaseFields } from "./ManagedReleaseFields";
import {
  DeploymentDestinationPicker,
  deploymentDestinationReady,
  workerDestinationIssue,
} from "./DeploymentDestinationPicker";
import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { Icon as UiIcon } from "@repo/ui/icons";

import React, { useEffect, useId, useState } from "react";
import {
  resolveTierResources, isProviderManagedRelease, type AwsReleaseDestination, type CloudflareReleaseDestination,
} from "@repo/core";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/Checkbox";
import { useDeployment } from "@/context/DeploymentContext";
import { usesServiceDeployment, workloadOf } from "@/context/deployment/types";
import { ServerSelectorView, type ServerSelection } from "@/components/shared/ServerSelector";
import { OptionCard } from "@/components/shared/OptionCard";
import { ResourceTierPicker, useResourceTierLabels } from "@/components/deploy/ResourceTierPicker";
import { usePlatform } from "@/context/PlatformContext";
import { settingsApi, type DefaultDeployTarget } from "@/lib/api/settings";
import { useToast } from "@/context/ToastContext";
import type { DeployTarget, BuildStrategy, CloneStrategy, RuntimeMode, CloudResourceTier } from "@/context/deployment/types";
import { CloudStaticHosting } from "@/components/project-settings/CloudStaticHosting";
import ServerRuntimePicker, { type ServerRuntimeSelection } from "./ServerRuntimePicker";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";
import { describeBuildTarget, describeBuildStrategy, resolveBuildLocation } from "@/components/import-project/deploy-target-label";

// ─── Compact summary (shown when editing from step 2) ────────────────────────

interface CompactSummaryProps {
  deployTarget: DeployTarget;
  deployMode: string;
  buildStrategy: BuildStrategy;
  awsRelease?: AwsReleaseDestination;
  cloudflareRelease?: CloudflareReleaseDestination;
  serverName?: string | null;
  showBuildStrategy?: boolean;
  /** When deployTarget is "cloud", the chosen resource tier — rendered
   *  as a small chip on the right of the summary so the operator sees
   *  their power pick at a glance without re-opening the picker. */
  cloudResourceTier?: CloudResourceTier;
  /** False when the project deploys as static files (no Start command,
   *  no long-running process). For cloud deploys this swaps the power
   *  tier chip for a "Static" chip — there's no machine to size when
   *  the workload is just files served from the edge. */
  hasServer?: boolean;
  cloudStaticHosting?: "pages" | "server";
  /** Runtime isolation shown in the configuration summary and settings preview. */
  runtimeMode?: RuntimeMode;
  /** True when the project deploys as a multi-service stack (compose). A stack
   *  runs sandboxed containers — never static edge-served files — so it must
   *  never show the Static chip even when the project-level hasServer/framework
   *  is unset (those live per-service). */
  isServices?: boolean;
  /** Null/undefined retention inherits the instance default. */
  rollbackWindow?: number | null;
  rollbackStrategy?: "git" | "snapshot";
  onEdit?: () => void;
  editLabel?: string;
  variant?: "inline" | "review" | "preview";
}

export const DeployTargetSummary: React.FC<CompactSummaryProps> = ({
  deployTarget,
  deployMode,
  buildStrategy,
  awsRelease,
  cloudflareRelease,
  serverName,
  showBuildStrategy = true,
  cloudResourceTier,
  hasServer = true,
  cloudStaticHosting,
  runtimeMode,
  isServices = false,
  rollbackWindow,
  rollbackStrategy,
  onEdit,
  editLabel,
  variant = "inline",
}) => {
  const { t } = useI18n();
  const targetLabels: Record<DeployTarget, { label: string; icon: React.ReactNode }> = {
    cloudflare: { label: describeBuildTarget({ deployTarget: "cloudflare", cloudflareRelease }, t), icon: <InfrastructureProviderLogo providerId="cloudflare" className="size-8 rounded-lg" /> },
    aws: { label: describeBuildTarget({ deployTarget: "aws", awsRelease }, t), icon: <InfrastructureProviderLogo providerId="aws" className="size-8 rounded-lg" /> },
    local: { label: t.deploy.summary.targetLocal, icon: <UiIcon name="cpu" className="size-4" /> },
    server: { label: t.deploy.summary.targetServer, icon: <UiIcon name="server" className="size-4" /> },
    cloud: { label: t.deploy.summary.targetCloud, icon: <UiIcon name="cloud" className="size-4" /> },
    cluster: { label: "Server cluster", icon: <UiIcon name="cluster" className="size-4" /> },
  };
  const buildLabels: Record<BuildStrategy, { label: string; icon: React.ReactNode }> = {
    local: { label: t.deploy.summary.buildLocal, icon: <UiIcon name="cpu" className="size-4" /> },
    server: { label: t.deploy.summary.buildRemote, icon: <UiIcon name="cloud" className="size-4" /> },
  };
  const tierLabels = useResourceTierLabels();
  const managed = isProviderManagedRelease({ deployTarget });
  const target = targetLabels[deployTarget];
  // Remote builds run on the selected destination.
  const buildsHere = resolveBuildLocation({
    deployMode,
    deployTarget,
    buildStrategy,
    runtimeMode,
    projectType: isServices ? "services" : "app",
    options: { hasServer },
  }) === "local";
  const build = managed ? { label: describeBuildStrategy({ deployTarget, buildStrategy }, t), icon: null } :
    buildsHere
      ? buildLabels.local
      : deployTarget === "cloud"
        ? { label: t.deploy.summary.targetCloud, icon: <UiIcon name="cloud" className="size-4" /> }
        : buildLabels.server;
  const deployLabel = (deployTarget === "server" || deployTarget === "cloud") && serverName
    ? serverName
    : target.label;

  // Same destination → collapse Build + Deploy into a single chip with
  // the two icons stacked + a `+` between them, instead of two
  // sections separated by an arrow. Most users have matching targets
  // (cloud-on-cloud, server-on-server), so this is the common case.
  const buildDest = buildsHere ? "local" : deployTarget;
  const sameDestination = showBuildStrategy && !managed && buildDest === deployTarget;

  // Right-hand chip on the summary — one at a time, by workload shape:
  //   - Static (files served from the edge, any target): neutral info chip.
  //     No machine to size, no process to sandbox.
  //   - Cloud + server: the picked resource tier (Zap).
  //   - Self-hosted server: the runtime — "bare" carries a persistent WARNING
  //     (runs directly on the host, unsandboxed) so it's visible even when the
  //     user reads only the summary; "docker" a neutral Sandboxed chip.
  const runtimeChip = managed ? null : isServices ? (
    // A service stack (compose) always runs sandboxed containers — never static
    // edge-served files — regardless of the project-level hasServer/framework
    // (which are unset for compose). Show the tier on cloud, else Sandboxed.
    deployTarget === "cloud" && cloudResourceTier ? (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground shrink-0">
        <UiIcon name="bolt" className="size-4" />
        <span>{tierLabels.name(cloudResourceTier)}</span>
      </span>
    ) : (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground shrink-0">
        <UiIcon name="shield-check" className="size-4" />
        {t.deploy.summary.runtimeSandboxed}
      </span>
    )
  ) : !hasServer ? (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground shrink-0">
      <UiIcon name="globe" className="size-4" />
      {deployTarget === "cloud" && cloudStaticHosting
        ? t.projectSettings.cloudStaticHosting[cloudStaticHosting]
        : t.deploy.summary.runtimeStatic}
    </span>
  ) : deployTarget === "cloud" && runtimeMode !== "bare" ? (
    cloudResourceTier ? (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground shrink-0">
        <UiIcon name="bolt" className="size-4" />
        <span>{tierLabels.name(cloudResourceTier)}</span>
      </span>
    ) : null
  ) : (deployTarget === "server" || deployTarget === "cloud") && runtimeMode === "bare" ? (
    <span
      className="inline-flex items-center gap-1.5 text-xs font-medium text-warning shrink-0"
      title={t.deploy.summary.runtimeDirectHint}
    >
      <UiIcon name="shield-alert" className="size-4" />
      {t.deploy.summary.runtimeDirectWarning}
    </span>
  ) : (deployTarget === "server" || deployTarget === "cloud") && runtimeMode === "docker" ? (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground shrink-0">
      <UiIcon name="shield-check" className="size-4" />
      {t.deploy.summary.runtimeSandboxed}
    </span>
  ) : null;

  const rollbackChip = (
    <span
      className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground shrink-0"
      title={
        rollbackStrategy === "snapshot"
          ? t.deploy.summary.rollbackSnapshotHint
          : t.deploy.summary.rollbackGitHint
      }
    >
      <UiIcon name="rotate-left" className="size-4" />
      {rollbackWindow == null
        ? t.deploy.summary.rollbackAuto
        : interpolate(
            rollbackWindow === 1
              ? t.deploy.summary.rollbackOne
              : t.deploy.summary.rollbackOther,
            { count: String(rollbackWindow) },
          )}
    </span>
  );

  if (variant === "preview") {
    const containerLimits = deployTarget === "cloud" && (isServices || runtimeMode !== "bare" || (!hasServer && cloudStaticHosting === "server"));
    const showRuntime = !managed && (hasServer || isServices);
    const resourceTier = containerLimits ? cloudResourceTier : undefined;
    return (
      <div className="space-y-4">
        <dl className="space-y-3">
          <div className="flex items-baseline justify-between gap-3">
            <dt className="max-w-[55%] shrink-0 text-sm text-muted-foreground">{sameDestination ? t.deploy.summary.buildAndDeploy : t.billing.workspaces.destination}</dt>
            <dd className="min-w-0 text-end text-sm font-medium text-foreground [overflow-wrap:anywhere]">{managed ? <span className="inline-flex items-center gap-2">{target.icon}{deployLabel}</span> : deployLabel}</dd>
          </div>
          {showBuildStrategy && !sameDestination && (
            <div className="flex items-baseline justify-between gap-3">
              <dt className="max-w-[55%] shrink-0 text-sm text-muted-foreground">{t.deploy.summary.build}</dt>
              <dd className="min-w-0 text-end text-sm font-medium text-foreground [overflow-wrap:anywhere]">{build.label}</dd>
            </div>
          )}
        </dl>
        {(showRuntime || resourceTier) && (
          <dl className="space-y-3 rounded-xl bg-muted/40 p-3.5 text-sm">
            {showRuntime && (
              <div className="flex flex-wrap justify-between gap-2">
                <dt className="text-muted-foreground">{t.deploy.runtime.heading}</dt>
                <dd className="font-medium text-foreground">{isServices || runtimeMode !== "bare" ? t.deploy.runtime.sandboxedLabel : t.deploy.runtime.directLabel}</dd>
              </div>
            )}
            {resourceTier && (
              <div className="flex flex-wrap justify-between gap-2">
                <dt className="text-muted-foreground">{t.projectSettings.resources.title}</dt>
                <dd className="font-medium text-foreground">{tierLabels.name(resourceTier)}</dd>
              </div>
            )}
          </dl>
        )}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={onEdit}
      className={`group flex w-full items-center gap-3 px-4 py-3 text-start transition-colors ${variant === "review" ? "rounded-t-2xl hover:bg-muted/50" : "rounded-xl border border-border/50 bg-card hover:border-primary/30"}`}
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 flex-1 min-w-0">
        <div className="flex flex-wrap items-center gap-3 grow basis-64 min-w-0">
          {managed ? (
            <span className="inline-flex flex-wrap items-center gap-2 text-sm font-medium">
              {target.icon}
              {showBuildStrategy && <><span><span className="sr-only">{t.deploy.summary.build} </span>{build.label}</span><UiIcon name="arrow-right" className="size-3.5 text-muted-foreground rtl:rotate-180" /></>}
              <span><span className="sr-only">{t.deploy.summary.deploy} </span>{deployLabel}</span>
            </span>
          ) : sameDestination ? (
            // Merged view — single line, two icons with a + between to
            // signal "both build and deploy go here", followed by one
            // label. Saves horizontal space vs the two-section layout.
            <div className="flex items-center gap-2 text-xs min-w-0">
              <div className="flex items-center gap-1 text-muted-foreground shrink-0">
                {build.icon}
                <UiIcon name="plus" className="size-3" />
                {target.icon}
              </div>
              <span className="text-muted-foreground shrink-0">{t.deploy.summary.buildAndDeploy}</span>
              <span className="font-medium text-foreground truncate" title={deployLabel}>{deployLabel}</span>
            </div>
          ) : (
            <>
              {showBuildStrategy && (
                <>
                  <div className="flex items-center gap-2 text-xs shrink-0">
                    {build.icon}
                    <span className="text-muted-foreground">{t.deploy.summary.build}</span>
                    <span className="font-medium text-foreground">{build.label}</span>
                  </div>
                  <UiIcon name="arrow-right" className="size-3.5 text-muted-foreground/50 shrink-0 rtl:rotate-180" />
                </>
              )}
              <div className="flex items-center gap-2 text-xs min-w-0">
                {target.icon}
                <span className="text-muted-foreground shrink-0">{t.deploy.summary.deploy}</span>
                <span className="font-medium text-foreground truncate" title={deployLabel}>{deployLabel}</span>
              </div>
            </>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {runtimeChip}
          {!managed && rollbackChip}
        </div>
      </div>
      <span className="inline-flex max-w-[45%] shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground group-hover:text-foreground">
        <UiIcon name="edit" className="size-4 shrink-0" />
        {editLabel}
      </span>
    </button>
  );
};

// ─── Hook: resolve available targets ─────────────────────────────────────────

// ─── Main step ───────────────────────────────────────────────────────────────

interface DeployTargetStepProps {
  pricing?: PricingState;
  children?: React.ReactNode;
  serverSelection: ServerSelection;
  runtimeSelection: ServerRuntimeSelection;
  onContinue: () => void;
  onBack?: () => void;
  guided?: boolean;
  sidebarHeader?: React.ReactNode;
  onPendingChange?: (pending: boolean) => void;
}

const DeployTargetStep: React.FC<DeployTargetStepProps> = ({ children, pricing, serverSelection, runtimeSelection, onContinue, onBack, guided = false, sidebarHeader, onPendingChange }) => {
  const { config, updateConfig } = useDeployment();
  const { selfHosted, deployMode } = usePlatform();
  const managed = isProviderManagedRelease(config);
  const native = config.framework === "cloudflare-worker";
  const workerIssue = workerDestinationIssue(config, selfHosted);
  const destinationReady = deploymentDestinationReady(config, serverSelection.ready, selfHosted);
  // Git credential forwarding is desktop-only — the relay forwards the
  // operator's machine-local `gh`, which only exists on a desktop host.
  const isDesktop = deployMode === "desktop";
  const { showToast } = useToast();
  const { t } = useI18n();
  const ts = t.deploy.targetStep;
  const [saveAsDefault, setSaveAsDefault] = useState(false);
  const saveDefaultId = useId();
  const [savingDefault, setSavingDefault] = useState(false);
  const [resourceSelectionPending, setResourceSelectionPending] = useState(false);
  const isServiceDeployment = usesServiceDeployment(config);
  const showBuildStrategy =
    config.projectType === "app" || (config.projectType === "services" && !isServiceDeployment);

  const buildOptions: Array<{
    value: BuildStrategy;
    icon: React.ReactNode;
    label: string;
    description: string;
  }> = [
    {
      value: "local",
      icon: <UiIcon name="cpu" className="size-5" />,
      label: ts.build.localLabel,
      description: ts.build.localDesc,
    },
    {
      value: "server",
      icon: <UiIcon name="cloud" className="size-5" />,
      label: ts.build.remoteLabel,
      description: ts.build.remoteDesc,
    },
  ];
  // Managed builds always execute on the selected server's adapter, and a server
  // Docker build only runs on the server's daemon, so "This Machine" is not offered.
  const bareBuild = resolveBuildLocation({ ...config, buildStrategy: "local" }) === "local";
  const localBuildAvailable = !isDesktop && bareBuild;
  const visibleBuildOptions =
    !selfHosted || config.deployTarget === "cloud"
      ? []
      : buildOptions.filter((opt) => opt.value !== "local" || localBuildAvailable);

  // Clone-location picker (DOCKER server deploys, incl. services). Bare always
  // clones on the target, so it keeps the credential-forwarding checkbox below
  // instead — there's no "clone on the API host" alternative for it. Cloud
  // clones inside the workspace and local has no remote, so both are excluded.
  // Services always deploy as docker (build on the server), so the clone picker
  // applies to them regardless of the config.runtimeMode field (which may not be
  // hydrated to "docker" on a config-edit).
  // Docker builds on the target even when a legacy buildStrategy says "local".
  // Keep source acquisition editable without promising local image builds.
  const showCloneStrategy = selfHosted &&
    config.deployTarget === "server" &&
    !bareBuild;
  // Clone-on-server is the default (primary card); cloning on the api host and
  // uploading is the advanced/manual alternative.
  const cloneStrategy: CloneStrategy = config.cloneStrategy ??
    (config.buildStrategy === "local" ? "api-host" : "server");
  const cloneOptions: Array<{
    value: CloneStrategy;
    icon: React.ReactNode;
    label: string;
    description: string;
  }> = [
    {
      value: "server",
      icon: <UiIcon name="git-branch" className="size-5" />,
      label: ts.clone.serverLabel,
      description: ts.clone.serverDesc,
    },
    {
      value: "api-host",
      // The "api host" is the machine running Openship: the user's own device in
      // desktop mode, the Openship orchestrator when self-hosted. Not the cloud —
      // so no cloud icon, and a label that says which machine it actually is.
      icon: <UiIcon name="cpu" className="size-5" />,
      label: isDesktop ? ts.clone.apiHostDesktopLabel : ts.clone.apiHostServerLabel,
      description: isDesktop
        ? ts.clone.apiHostDesktopDesc
        : ts.clone.apiHostServerDesc,
    },
  ];

  // Seed an unset clone choice without changing a legacy local-source request.
  // Git-identity forwarding is no longer a per-deploy
  // choice — it's the operator-wide "Forward my git identity to build servers"
  // setting (Settings → Clone credentials), resolved server-side at build time.
  useEffect(() => {
    if (config.projectId) return;
    if (!showCloneStrategy) return;
    if (config.cloneStrategy == null) updateConfig({ cloneStrategy });
  }, [config.projectId, showCloneStrategy, config.cloneStrategy, cloneStrategy, updateConfig]);


  const selectionPending = !managed && (resourceSelectionPending || savingDefault);
  useEffect(() => {
    onPendingChange?.(selectionPending);
    return () => onPendingChange?.(false);
  }, [selectionPending, onPendingChange]);
  const canContinue = destinationReady && !selectionPending && (managed || !serverSelection.disabled);
  const showLoading = !managed && serverSelection.loading;
  const showFullPicker = !showLoading;
  const summaryServerName = serverSelection.selected?.name || config.serverName;

  // What this step actually PICKED, in the vocabulary both memories below use: a
  // binding, or nothing. `config.deployTarget` can also be "local", which is not a
  // pick — it's what an unbound project derives — so neither the cross-device
  // default nor the soft last-pick may store it. Null therefore means "nothing to
  // remember": the default is cleared and the last-pick is left alone.
  const pickedTarget: DefaultDeployTarget | null =
    config.deployTarget === "server" || config.deployTarget === "cloud"
      ? config.deployTarget
      : null;

  // Persist the current pick as the user's default - fire-and-forget so it
  // never blocks the deploy flow. Failures are surfaced as a toast; the
  // deploy itself continues either way.
  const persistDefault = async () => {
    if (!saveAsDefault) return;
    setSavingDefault(true);
    try {
      await settingsApi.updateDeployDefaults({
        defaultDeployTarget: pickedTarget,
        defaultServerId: pickedTarget ? (config.serverId ?? null) : null,
      });
      showToast(ts.savedToast, "success", ts.savedToastTitle);
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/(deployment)/deploy/[slug]/components/DeployTargetStep");
      showToast(ts.saveFailedToast, "error", ts.savedToastTitle);
    } finally {
      setSavingDefault(false);
    }
  };

  const handleContinue = async () => {
    if (!canContinue) return;
    if (!managed) {
      serverSelection.remember();
      void persistDefault();
    }
    onContinue();
  };

  const showSettings =
    !native &&
    showFullPicker &&
    (serverSelection.ready || !!config.serverId) &&
    (config.deployTarget === "server" || config.deployTarget === "cloud");
  const cloudStatic =
    config.deployTarget === "cloud" &&
    workloadOf(config.options) === "static" &&
    config.projectType !== "docker" &&
    !isServiceDeployment;
  const showRuntimeIsolation =
    !cloudStatic &&
    (config.deployTarget === "cloud" || workloadOf(config.options) !== "static") &&
    config.projectType !== "docker" &&
    !isServiceDeployment;
  const showResourceLimits =
    (!cloudStatic || config.cloudStaticHosting === "server") &&
    config.deployTarget === "cloud" &&
    ((cloudStatic && config.cloudStaticHosting === "server") ||
      config.runtimeMode !== "bare" ||
      isServiceDeployment ||
      config.projectType === "docker");
  const resourceValues = resolveTierResources(config.cloudResourceTier ?? "unlimited", config.cloudResourceCustom);

  // Saved connection defaults stay with the destination controls.
  const saveDefaultCheckbox =
    selfHosted && showFullPicker && canContinue && config.serverId ? (
      <div className="flex items-start gap-2.5">
        <Checkbox
          id={saveDefaultId}
          checked={saveAsDefault}
          onCheckedChange={setSaveAsDefault}
          disabled={savingDefault}
          aria-describedby={`${saveDefaultId}-hint`}
          className="mt-0.5"
        />
        <div className="min-w-0">
          <label htmlFor={saveDefaultId} className="cursor-pointer text-sm leading-snug text-foreground">{ts.saveDefault}</label>
          <p id={`${saveDefaultId}-hint`} className="mt-0.5 text-xs text-muted-foreground">{ts.saveDefaultHint}</p>
        </div>
      </div>
    ) : null;

  const headerSubtitle = showLoading || serverSelection.readOnly ? null : ts.chooseSubtitle;

  const backButton = onBack && (
    <Button type="button" variant="secondary" size="sm" className="shrink-0" onClick={onBack}>
      <UiIcon name="arrow-left" className="size-4 rtl:rotate-180" />
      {ts.back}
    </Button>
  );

  if (!native && config.deployTarget === "cluster")
    return (
      <SetupColumns>
        <div className="min-w-0 space-y-5">
          {children}
          <section className="space-y-3 rounded-2xl bg-card p-5">
            <div className="flex items-center justify-between gap-4">
              <h2 className="text-base font-semibold">{t.servers.clusters.listTitle}</h2>
              {backButton}
            </div>
            <p className="text-sm leading-relaxed text-muted-foreground">
              This project uses the cluster and instance count saved in its Scale controls. OpenShip
              builds or reuses the application image, starts the instances, and checks their health
              before switching traffic.
            </p>
          </section>
        </div>
        <SetupSidebar>
          {sidebarHeader}
          <Button
            type="button"
            onClick={onContinue}
            disabled={!config.projectId || serverSelection.disabled}
            className="w-full"
          >
            {guided ? t.settings.common.next : ts.continue}
            <UiIcon name="arrow-right" className="size-4 rtl:rotate-180" />
          </Button>
        </SetupSidebar>
      </SetupColumns>
    );

  return (
    <div className="@container/target space-y-6">
      <SetupColumns>
        <div className="min-w-0 space-y-5">
          {children}
          <section className="space-y-4 rounded-2xl bg-card p-5" aria-label={t.billing.workspaces.destination}>
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-foreground">{t.billing.workspaces.destination}</h2>
                {!guided && headerSubtitle && <p className="mt-1 text-sm text-muted-foreground">{headerSubtitle}</p>}
              </div>
              {backButton}
            </div>
            <DeploymentDestinationPicker
              config={config}
              selfHosted={selfHosted}
              onChange={updateConfig}
            />
            {managed && !workerIssue && (!native || config.deployTarget === "cloudflare") && (
              <ManagedReleaseFields key={config.deployTarget} pricing={pricing} />
            )}
            {!managed && !native && (
              <>
                <ServerSelectorView
                  selection={serverSelection}
                  label={t.billing.workspaces.destination}
                  compact
                  deploymentReview={guided}
                />
                {saveDefaultCheckbox}
              </>
            )}
          </section>

          {showSettings && (
            <>
              {cloudStatic && (
                <section className="rounded-2xl bg-card p-5">
                  <CloudStaticHosting
                    value={config.cloudStaticHosting ?? "pages"}
                    onChange={(cloudStaticHosting) => updateConfig({ cloudStaticHosting })}
                  />
                </section>
              )}
              {showRuntimeIsolation && (
                <section className="rounded-2xl bg-card p-5" aria-label={t.deploy.runtime.heading}>
                  <ServerRuntimePicker selection={runtimeSelection} />
                </section>
              )}
              {showResourceLimits && (
                <section className="space-y-4 rounded-2xl bg-card p-5" aria-label={t.projectSettings.resources.title}>
                  <h2 className="text-sm font-semibold text-foreground">{t.projectSettings.resources.title}</h2>
                  <ResourceTierPicker
                    key={config.serverId}
                    showModeSelector
                    onPendingChange={setResourceSelectionPending}
                    value={config.cloudResourceTier ?? "unlimited"}
                    values={resourceValues}
                    capacity={serverSelection.selected?.managed?.resources ?? undefined}
                    disabled={serverSelection.disabled}
                    onSelect={(tier, values) => updateConfig({
                      cloudResourceTier: tier,
                      cloudResourceCustom: tier === "custom" && values ? { ...resourceValues, ...values } : undefined,
                    })}
                  />
                </section>
              )}
              {showBuildStrategy && visibleBuildOptions.length > 1 && (
                <section className="space-y-4 rounded-2xl bg-card p-5">
                  <div>
                    <h2 className="text-sm font-semibold text-foreground">{config.options.hasBuild ? ts.build.heading : ts.build.prepareHeading}</h2>
                    <p className="mt-1 text-xs text-muted-foreground">{config.options.hasBuild ? ts.build.subtitle : ts.build.prepareSubtitle}</p>
                  </div>
                  <div className="grid grid-cols-1 items-stretch gap-3 @min-[36rem]/target:grid-cols-2">
                    {visibleBuildOptions.map((opt) => (
                      <OptionCard key={opt.value} value={opt.value} selected={config.buildStrategy === opt.value}
                        onSelect={() => updateConfig({ buildStrategy: opt.value })}
                        icon={opt.icon} label={opt.label} description={opt.description} className="h-full" />
                    ))}
                  </div>
                </section>
              )}
              {showCloneStrategy && (
                <section className="space-y-4 rounded-2xl bg-card p-5">
                  <div>
                    <h2 className="text-sm font-semibold text-foreground">{ts.clone.heading}</h2>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {ts.clone.descLead}{isDesktop ? ts.clone.descDesktop : ts.clone.descServer}
                    </p>
                  </div>
                  <div className="grid grid-cols-1 items-stretch gap-3 @min-[36rem]/target:grid-cols-2">
                    {cloneOptions.map((opt) => (
                      <OptionCard key={opt.value} value={opt.value} selected={cloneStrategy === opt.value}
                        onSelect={() => updateConfig({ cloneStrategy: opt.value })}
                        icon={opt.icon} label={opt.label} description={opt.description} className="h-full" />
                    ))}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
        <SetupSidebar>
          {sidebarHeader}
          <Button type="button" onClick={handleContinue} disabled={!canContinue} className="w-full">
            {guided ? t.settings.common.next : ts.continue}
            <UiIcon name="arrow-right" className="size-4 rtl:rotate-180" />
          </Button>
          {!guided && (
            <section aria-label={ts.previewTitle} className="space-y-4 rounded-2xl bg-card p-5">
              <h2 className="text-base font-semibold text-foreground">{ts.previewTitle}</h2>
              <DeployTargetSummary
                variant="preview"
                deployMode={deployMode}
                deployTarget={config.deployTarget}
                buildStrategy={config.buildStrategy}
                awsRelease={config.awsRelease}
                cloudflareRelease={config.cloudflareRelease}
                serverName={summaryServerName}
                showBuildStrategy={showBuildStrategy}
                cloudResourceTier={config.cloudResourceTier}
                cloudStaticHosting={config.cloudStaticHosting ?? "pages"}
                hasServer={workloadOf(config.options) !== "static"}
                runtimeMode={config.runtimeMode}
                isServices={isServiceDeployment}
              />
              <p className="text-xs leading-relaxed text-muted-foreground">{ts.previewHint}</p>
            </section>
          )}
        </SetupSidebar>
      </SetupColumns>
    </div>
  );
};

export default DeployTargetStep;
