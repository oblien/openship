"use client";
import { useGit } from "@/context/GitContext";

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { Icon as UiIcon } from "@repo/ui/icons";

import React, { useCallback } from "react";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { RepositoryBranchSelect } from "@/components/github/RepositoryBranchSelect";
import DropdownMenu from "@/components/ui/DropdownMenu";
import { Button } from "@/components/ui/button";
import DomainSettings from "./DomainSettings";
import { MonorepoDomains } from "@/components/import-project/MonorepoDomains";
import BuildSummary from "./BuildSummary";
import type { ServerSelection } from "@/components/shared/ServerSelector";
import { DeployButton } from "./DeployButton";
import { LocalDeployComingSoonModal } from "@/components/LocalDeployComingSoonModal";
import { useLocalDeployGate } from "@/hooks/useLocalDeployGate";
import DnsRecordsModal from "@/components/domains/DnsRecordsModal";
import { useCloneStrategyGate } from "./CloneStrategyNudge";
import { serviceDisplayHost } from "@/utils/route-display";
import { useDeployment } from "@/context/DeploymentContext";
import {
  publicEndpointsNeedCloud,
  servicesNeedCloud,
  usesServiceDeployment,
  type BuildStrategy,
} from "@/context/deployment/types";
import { useCloud } from "@/context/CloudContext";
import { canUseCloudConnection, usePlatform } from "@/context/PlatformContext";
import { useModal } from "@/context/ModalContext";
import { useRouter, useSearchParams } from "next/navigation";
import { invalidateProjectCaches } from "@/hooks/useProjectEndpoints";
import { projectsApi, getApiErrorMessage } from "@/lib/api";
import { useToast } from "@/context/ToastContext";
import { attachDeploymentDomainIds, deploymentDnsTargets } from "@/lib/deployment-dns";

// ─── Deploy checklist for compose ────────────────────────────────────────────

const ComposeChecklist: React.FC = () => {
  const { config } = useDeployment();
  const { t } = useI18n();
  const { baseDomain } = usePlatform();
  const services = config.services || [];
  if (services.length === 0) return null;

  const exposedServices = services.filter((s) => s.exposed);
  // Only services that HAVE a route belong in a list of domains. This used to
  // print `<service-name>.<baseDomain>` for a service with no chosen subdomain —
  // a host the deploy never creates. Port-only services are still counted in the
  // "exposed" checklist row above; they just aren't domains.
  const routedServices = exposedServices
    .map((svc) => ({
      svc,
      host: serviceDisplayHost(svc, { projectLabel: config.projectName ?? "", baseDomain }),
    }))
    .filter((entry): entry is { svc: typeof entry.svc; host: string } => !!entry.host);
  const exposableServices = services.filter((s) => s.ports.length > 0);
  const envConfigured = services.filter(
    (s) => Object.keys(s.environment).length > 0,
  ).length;
  const totalEnvVars = services.reduce(
    (acc, s) => acc + Object.keys(s.environment).length,
    0,
  );
  const buildServices = services.filter((s) => s.build);

  const checks = [
    {
      label: t.deploy.checklist.servicesDetected,
      value: interpolate(t.deploy.checklist.servicesCount, { count: String(services.length) }),
      ok: services.length > 0,
      icon: "layers" as const,
    },
    {
      label: t.deploy.checklist.publicDomains,
      value: exposedServices.length > 0
        ? interpolate(t.deploy.checklist.exposedOf, { exposed: String(exposedServices.length), exposable: String(exposableServices.length) })
        : interpolate(t.deploy.checklist.canBeExposed, { count: String(exposableServices.length) }),
      ok: exposedServices.length > 0,
      warn: exposedServices.length === 0 && exposableServices.length > 0,
      icon: "globe" as const,
    },
    ...(buildServices.length > 0
      ? [{
          label: t.deploy.checklist.buildServices,
          value: interpolate(t.deploy.checklist.toBuild, { count: String(buildServices.length) }),
          ok: true,
          icon: "layers" as const,
        }]
      : []),
    {
      label: t.deploy.checklist.environment,
      value: totalEnvVars > 0
        ? interpolate(t.deploy.checklist.varsAcross, { vars: String(totalEnvVars), services: String(envConfigured) })
        : t.deploy.checklist.noEnvVars,
      ok: totalEnvVars > 0,
      icon: "key" as const,
    },
  ];

  return (
    <div className="bg-card rounded-xl border border-border/50 p-4 space-y-3">
      <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
        {t.deploy.checklist.title}
      </p>
      <div className="space-y-2">
        {checks.map((check) => {
          const Icon = check.icon;
          return (
            <div key={check.label} className="flex items-start gap-2.5">
              <div className={`mt-0.5 p-1 rounded-md ${
                check.ok
                  ? "bg-success-bg text-success"
                  : (check as any).warn
                    ? "bg-warning-bg text-warning"
                    : "bg-muted/50 text-muted-foreground/50"
              }`}>
                {check.ok ? (
                  <UiIcon name="check" className="size-3" />
                ) : (check as any).warn ? (
                  <UiIcon name="alert-circle" className="size-3" />
                ) : (
                  <UiIcon name={Icon} className="size-3" />
                )}
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium text-foreground leading-tight">
                  {check.label}
                </p>
                <p className="text-xs text-muted-foreground leading-snug">
                  {check.value}
                </p>
              </div>
            </div>
          );
        })}
      </div>

      {/* Exposed domains quick list */}
      {routedServices.length > 0 && (
        <div className="pt-2 border-t border-border/30 space-y-1.5">
          <p className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">
            {t.deploy.checklist.domains}
          </p>
          {routedServices.map(({ svc, host }) => (
            <div key={svc.name} className="flex items-center gap-2">
              <UiIcon name="globe" className="size-3 text-primary" />
              <span className="text-sm text-primary font-medium truncate">{host}</span>
              <span className="text-xs text-muted-foreground ms-auto">{svc.name}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

// ─── Sidebar ─────────────────────────────────────────────────────────────────

const Sidebar: React.FC<{ destinationReady: boolean; reviewDestination?: ServerSelection }> = ({ destinationReady, reviewDestination }) => {
  const { config, state, updateConfig, startDeployment, rescanWithBranch, isRescanning } =
    useDeployment();
  const { t } = useI18n();
  const { requireCloud } = useCloud();
  const { baseDomain, selfHosted, deployMode } = usePlatform();
  // Desktop mode: the workload can't run on this machine yet (builds still can).
  const localDeployGate = useLocalDeployGate();
  const { showModal, hideModal } = useModal();
  const { showToast } = useToast();
  const router = useRouter();
  const isServices = usesServiceDeployment(config);
  const [branchError, setBranchError] = React.useState<string | null>(null);
  const handleBranchChange = useCallback(
    async (branch: string) => {
      setBranchError(null);
      const result = await rescanWithBranch(branch);
      if (!result.success && result.error) setBranchError(result.error);
    },
    [rescanWithBranch],
  );

  // Copy a ready-to-run `git clone` command with a short-lived GitHub App
  // installation token. Cloud / GitHub-App mode only — surfaces a clear
  // message otherwise (the backend 409s in gh-CLI / PAT mode).
  const { cloneCommand, icon, definition } = useGit(config.owner && config.owner !== "local" && config.repo && !config.isApp && !config.localPath && !config.uploadSessionId ? config.gitProvider : undefined);
  const handleCopyCloneToken = useCallback(async () => {
    if (!cloneCommand || !config.owner || !config.repo || config.owner === "local") {
      showToast(t.deploy.sidebar.cloneTokenNoRepo, "error", t.deploy.sidebar.cloneTokenTitle);
      return;
    }
    try {
      const command = await cloneCommand(config.owner, config.repo);
      await navigator.clipboard.writeText(command);
      showToast(
        t.deploy.sidebar.cloneTokenCopied,
        "success",
        t.deploy.sidebar.cloneTokenCopiedTitle,
      );
    } catch (err) {
      showToast(getApiErrorMessage(err, t.deploy.sidebar.cloneTokenFailed), "error", t.deploy.sidebar.cloneTokenTitle);
    }
  }, [cloneCommand, config.owner, config.repo, showToast, t]);
  const canConnectCloud = canUseCloudConnection({ selfHosted, deployMode });
  // Clone-strategy gate - only meaningful for self-hosted server deploys
  // where we need to pick how the repo gets cloned on the remote (local
  // build vs PAT vs existing GitHub credential). Opshcloud has its own
  // connect-account flow, local builds don't need a remote credential.
  const cloneGate = useCloneStrategyGate();

  const handleOpenEnvironmentCreator = useCallback(() => {
    if (!config.projectId) return;

    const params = new URLSearchParams({ createEnvironment: "1" });
    if (config.branch) {
      params.set("branch", config.branch);
    }

    router.push(`/projects/${config.projectId}?${params.toString()}`);
  }, [config.branch, config.projectId, router]);

  // Runtime isolation (Direct/Sandbox) for self-hosted server apps is now an
  // inline setting in the target step (ServerRuntimePicker) — config.runtimeMode
  // already carries the choice, so deploy proceeds with no interruption.
  const doDeploy = useCallback(async (overrides?: { buildStrategy?: BuildStrategy }) => {
    const deploymentId = await startDeployment(overrides);
    if (deploymentId) {
      router.push(`/build/${deploymentId}`);
    }
  }, [startDeployment, router]);

  const continueDeploy = useCallback(async (overrides?: { buildStrategy?: BuildStrategy }) => {
    // Pre-deploy DNS gate: new hostnames and changed destinations need setup;
    // unchanged routes on an existing deployment do not.
    // A failed attempt just marks the domain Action Required — never blocks the
    // deploy. Informational-blocking: Deploy proceeds, Cancel aborts.
    let dnsTargets = deploymentDnsTargets(config);
    if (dnsTargets.length > 0 && config.projectId) {
      const projectInfo = await projectsApi.getInfo(config.projectId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/(deployment)/deploy/[slug]/components/Sidebar"); return null; });
      const domainRows = Array.isArray(projectInfo?.data?.project?.domains)
        ? projectInfo.data.project.domains
        : [];
      dnsTargets = attachDeploymentDomainIds(
        deploymentDnsTargets(config, projectInfo?.data?.project), domainRows,
      );
    }
    if (dnsTargets.length > 0) {
      let modalId = "";
      modalId = showModal({
        customContent: (
          <DnsRecordsModal
            targets={dnsTargets}
            serverId={config.deployTarget === "server" ? config.serverId : undefined}
            onConfirm={() => {
              hideModal(modalId);
              void doDeploy(overrides);
            }}
            onCancel={() => hideModal(modalId)}
          />
        ),
        width: "100%",
        maxWidth: "560px",
        showCloseButton: false,
      });
      return;
    }
    await doDeploy(overrides);
  }, [doDeploy, config, showModal, hideModal]);

  const handleDeploy = useCallback(async () => {
    if (!destinationReady) return;
    // TODO: temporary desktop gate (useLocalDeployGate). Desktop mode controls
    // remote servers; the workload can't run on this machine yet. Scoped to NEW
    // projects on purpose — a project that already lives locally stays fully
    // redeployable, so nobody is stranded mid-work. Building locally is
    // untouched; only the deploy destination is gated.
    if (
      !config.projectId &&
      localDeployGate.blocks({ deployTarget: config.deployTarget, serverId: config.serverId })
    ) {
      let modalId = "";
      modalId = showModal({
        customContent: (
          <LocalDeployComingSoonModal
            onClose={() => hideModal(modalId)}
            onServerAdded={(server) =>
              updateConfig({ deployTarget: "server", serverId: server.id })
            }
          />
        ),
        maxWidth: "460px",
      });
      return;
    }

    if (config.deployTarget === "cloud") {
      if (!(await requireCloud("cloud-deploy-target"))) return;
    }

    // ── Clone-strategy resolution (self-hosted server deploys) ──────────
    // Deterministic — never ask when the answer is knowable. Server-side clone
    // is the DEFAULT: any resolvable credential (local gh forwarded over the
    // relay, Openship App / custom PAT, or a per-server credential) lets the
    // clone run on the remote worker. We no longer flip to a local build just
    // because gh is logged in — the gh token is now forwarded for the clone,
    // which the user opted into as the default. Only an EXPLICIT "build local"
    // preference builds on this host; a genuine no-credential case surfaces the
    // modal (and even that degrades to an api-host clone server-side).
    // buildStrategy="local" already clones on the API host; cloud targets go
    // through requireCloud; local targets don't clone.
    // Server-side clone is the default. We do NOT guess client-side whether a
    // GitHub credential exists — that duplicated the server's tokenFor("remote")
    // priority and drifted from it (the "client says OK, server rejects at
    // preflight" dead-end). The server preflight is the single authority now: a
    // genuinely-missing credential fails preflight and the deploy catch opens
    // the DeployCredentialModal (useDeploymentBuild.maybeOpenCredentialModal),
    // identical for the wizard and redeploy. The only client decision kept here
    // is the explicit "build on this machine" preference.
    let buildStrategyOverride: BuildStrategy | undefined;
    if (
      config.deployTarget === "server" &&
      config.buildStrategy === "server" &&
      cloneGate.preference === "local"
    ) {
      buildStrategyOverride = "local";
    }

    if (
      !isServices &&
      (!config.noPublicRoute ||
        (config.projectType === "monorepo" && config.serviceDeploymentMode !== "single")) &&
      canConnectCloud &&
      config.deployTarget !== "cloud" &&
      publicEndpointsNeedCloud(
        config.projectType === "monorepo" && config.serviceDeploymentMode !== "single"
          ? (config.monorepoApps ?? [])
              .filter((app) => app.enabled && app.exposed !== false)
              .flatMap((app) => app.publicEndpoints)
          : config.publicEndpoints,
      )
    ) {
      if (!(await requireCloud("managed-project-domain", { domain: baseDomain }))) return;
    }

    // Compose services with free managed domains require cloud
    if (isServices && servicesNeedCloud(config.services)) {
      if (!(await requireCloud("managed-compose-domains", { domain: baseDomain }))) return;
    }

    if (isServices && shouldWarnAboutUnreachableServices(config.services)) {
      let modalId = "";
      modalId = showModal({
        customContent: (
          <div className="p-6 space-y-5">
            <div className="space-y-2">
              <h3 className="text-xl font-bold text-foreground">{t.deploy.sidebar.unreachableTitle}</h3>
              <p className="text-sm leading-relaxed text-muted-foreground">
                {t.deploy.sidebar.unreachableBody}
              </p>
            </div>

            <div className="rounded-xl border border-border bg-muted/40 p-4 space-y-2">
              <p className="text-xs uppercase tracking-wide text-muted-foreground">{t.deploy.sidebar.beforeDeploying}</p>
              <ul className="space-y-1.5 text-sm text-muted-foreground">
                <li>{t.deploy.sidebar.unreachableStep1}</li>
                <li>{t.deploy.sidebar.unreachableStep2}</li>
                <li>{t.deploy.sidebar.unreachableStep3}</li>
              </ul>
            </div>

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                className="rounded-lg border border-border bg-muted px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted/80"
                onClick={() => hideModal(modalId)}
              >
                {t.deploy.sidebar.reviewServices}
              </button>
              <button
                type="button"
                className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
                onClick={async () => {
                  hideModal(modalId);
                  await continueDeploy();
                }}
              >
                {t.deploy.sidebar.deployAnyway}
              </button>
            </div>
          </div>
        ),
        maxWidth: "560px",
      });
      return;
    }

    await continueDeploy(
      buildStrategyOverride ? { buildStrategy: buildStrategyOverride } : undefined,
    );
  }, [
    baseDomain,
    canConnectCloud,
    cloneGate.preference,
    config.buildStrategy,
    config.deployTarget,
    config.owner,
    config.projectId,
    config.serverId,
    config.publicEndpoints,
    config.services,
    config.monorepoApps,
    config.projectType,
    config.serviceDeploymentMode,
    config.noPublicRoute,
    continueDeploy,
    destinationReady,
    hideModal,
    isServices,
    localDeployGate,
    requireCloud,
    selfHosted,
    showModal,
    showToast,
    updateConfig,
    t,
  ]);

  // Edit mode (?mode=config from Compose project Settings or a deployment result): the
  // finish button SAVES the config to the project and returns — no deploy, no
  // deploy gates (cloud/clone/domain checks are deploy concerns). Deploying is
  // the separate "Redeploy" action on the project page.
  const searchParams = useSearchParams();
  const isConfigMode = searchParams.get("mode") === "config" && Boolean(config.projectId);
  const [isSaving, setIsSaving] = React.useState(false);
  const saveInFlight = React.useRef(false);
  const handleSave = useCallback(async () => {
    if (!destinationReady || isRescanning || saveInFlight.current) return;
    saveInFlight.current = true;
    setIsSaving(true);
    try {
      const projectId = await startDeployment({ saveConfigOnly: true });
      if (projectId) {
        // Refresh the cached project info before returning to Settings so it
        // shows the saved configuration.
        invalidateProjectCaches(projectId);
        router.push(`/projects/${projectId}/advanced`);
      }
    } finally {
      saveInFlight.current = false;
      setIsSaving(false);
    }
  }, [startDeployment, router, destinationReady, isRescanning]);

  const handleCancel = () => {
    if (saveInFlight.current || isRescanning || !config.projectId) return;
    // Leaving the wizard unmounts its draft provider; no save or deploy is sent.
    router.push(`/projects/${config.projectId}/advanced`);
  };

  return (
    <div className="lg:sticky lg:top-6 h-fit space-y-4">
      {/* Repository Info */}
      <div className="border border-border/50 rounded-xl bg-card overflow-hidden">
        <div className="flex items-center gap-1.5 px-4 pt-3 pb-0">
          <span className="w-2.5 h-2.5 rounded-full bg-foreground/15" />
          <span className="w-2.5 h-2.5 rounded-full bg-foreground/10" />
          <span className="w-2.5 h-2.5 rounded-full bg-foreground/[0.07]" />
        </div>
        <div className="p-4 pt-3">
          <div className="flex items-center gap-3">
            <UiIcon name={icon} className="size-4 text-muted-foreground shrink-0" />
            <div className="flex-1 min-w-0">
              {config.owner && config.owner !== "local" && config.repo ? (
                <a
                  href={`${definition.webBaseUrl}/${config.owner.split("/").map(encodeURIComponent).join("/")}/${encodeURIComponent(config.repo)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={`${config.owner}/${config.repo}`}
                  className="group inline-flex max-w-full items-center gap-1.5 text-sm font-medium text-foreground transition-colors hover:text-primary"
                >
                  <span className="truncate">{config.owner}/{config.repo}</span>
                  <UiIcon name="external-link" className="size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-hover:text-primary" />
                </a>
              ) : (
                <p className="text-sm font-medium text-foreground truncate">
                  {config.owner}/{config.repo}
                </p>
              )}
            </div>
            {cloneCommand && config.owner && config.owner !== "local" && config.repo && (
              <DropdownMenu
                align="right"
                triggerClassName="p-1.5 -me-1 rounded-lg text-muted-foreground hover:bg-muted transition-colors"
                actions={[
                  {
                    id: "clone-token",
                    label: t.deploy.sidebar.copyCloneToken,
                    icon: <UiIcon name="copy" className="size-4" />,
                    onClick: handleCopyCloneToken,
                  },
                ]}
              />
            )}
          </div>
          {config.branches.length > 0 && (
            <div className="mt-3">
              <RepositoryBranchSelect
                provider={config.gitProvider}
                owner={config.owner}
                repo={config.repo}
                serverId={config.serverId}
                projectId={config.projectId}
                value={config.branch}
                onChange={(val) => void handleBranchChange(val)}
                disabled={isRescanning || isSaving || state.isDeploying}
                initialBranches={config.branches}
                initialPage={config.branchPage}
                initialHasMore={config.branchesHasMore}
                footerAction={config.projectId
                  ? {
                      label: t.deploy.sidebar.newEnvironment,
                      icon: <UiIcon name="plus" className="w-3.5 h-3.5 text-muted-foreground" />,
                      onClick: handleOpenEnvironmentCreator,
                    }
                  : undefined}
              />
              {isRescanning && (
                <p
                  role="status"
                  className="flex items-center gap-2 mt-2 text-sm text-muted-foreground"
                >
                  <UiIcon name="spinner" className="size-3.5 animate-spin" aria-hidden="true" />
                  {t.importProject.buildSettings.composePath.scanning}
                </p>
              )}
              {branchError && (
                <p role="alert" className="mt-2 text-sm text-danger break-words">
                  {branchError}
                </p>
              )}
            </div>
          )}
          {config.branches.length === 0 && config.branch && (
            <div className="flex items-center gap-1 mt-2 text-xs text-muted-foreground">
              <UiIcon name="git-branch" className="size-3" />
              {config.branch}
            </div>
          )}
        </div>
      </div>

      {config.projectType === "monorepo" && config.serviceDeploymentMode !== "single" ? (
        <MonorepoDomains />
      ) : isServices ? (
        <ComposeChecklist />
      ) : (
        <DomainSettings
          serverId={config.serverId}
          projectId={config.projectId}
          projectName={config.projectName}
          endpoints={config.publicEndpoints}
          hasServer={config.options.hasServer}
          runtimePort={config.options.productionPort}
          setEndpoints={(publicEndpoints, nextRuntimePort) => updateConfig({
            publicEndpoints,
            ...(nextRuntimePort !== undefined
              ? {
                  options: {
                    ...config.options,
                    productionPort: nextRuntimePort,
                  },
                }
              : {}),
          })}
          noPublicRoute={config.noPublicRoute ?? false}
          setNoPublicRoute={(noPublicRoute) => updateConfig({ noPublicRoute })}
        />
      )}

      {/* Finish: Save (edit mode) or Deploy (create/first-deploy). Editing
          config from the project Runtime page SAVES without deploying — deploy
          is the separate "Redeploy" action. */}
      {isConfigMode ? (
        <div className="flex gap-2">
          <Button
            type="button"
            variant="secondary"
            className="min-w-0 flex-1 whitespace-normal"
            onClick={handleCancel}
            disabled={isSaving || isRescanning || !config.projectId}
          >
            {t.projectSettings.settingSection.cancel}
          </Button>
          <Button
            type="button"
            onClick={handleSave}
            disabled={isSaving || isRescanning || !destinationReady}
            className="min-w-0 flex-1 whitespace-normal"
          >
            {isSaving ? (
              <>
                <UiIcon name="spinner" className="size-4 animate-spin" />
                {t.deploy.sidebar.saving}
              </>
            ) : (
              <>
                <UiIcon name="check" className="size-4" />
                {t.deploy.sidebar.saveChanges}
              </>
            )}
          </Button>
        </div>
      ) : (
        <DeployButton
          key={reviewDestination?.resourceKey}
          review={reviewDestination}
          destinationReady={destinationReady}
          projectName={config.projectName || config.repo}
          branch={!config.isApp && !config.localPath && !config.uploadSessionId ? config.branch : undefined}
          onDeploy={handleDeploy}
          deploying={state.isDeploying}
          disabled={
            state.isDeploying ||
            isRescanning ||
            (config.projectType === "monorepo" &&
              config.serviceDeploymentMode !== "single" &&
              !config.monorepoApps?.some((app) => app.enabled))
          }
        />
      )}

      {/* Build Summary */}
      <BuildSummary />
    </div>
  );
};

export default React.memo(Sidebar);

function hasConnectedDomain(service: {
  exposed?: boolean;
  domainType?: "free" | "custom";
  customDomain?: string;
  domain?: string;
  name?: string;
  publicEndpoints?: Array<{
    domainType?: "free" | "custom";
    customDomain?: string;
    domain?: string;
  }>;
}) {
  if (!service.exposed) return false;
  if (service.publicEndpoints && service.publicEndpoints.length > 0) {
    const hasEndpointDomain = service.publicEndpoints.some((ep) =>
      ep.domainType === "custom"
        ? Boolean(ep.customDomain?.trim())
        : Boolean(ep.domain?.trim()),
    );
    if (hasEndpointDomain) return true;
  }
  if (service.domainType === "custom") return Boolean(service.customDomain?.trim());
  return Boolean(service.domain?.trim() || service.name?.trim());
}

function shouldWarnAboutUnreachableServices(services: Array<{
  image?: string;
  name: string;
  ports: string[];
  exposed?: boolean;
  domainType?: "free" | "custom";
  customDomain?: string;
  domain?: string;
}>) {
  const candidates = services.filter((service) => service.ports.length > 0);
  if (candidates.length === 0) return false;
  return candidates.every((service) => !hasConnectedDomain(service));
}
