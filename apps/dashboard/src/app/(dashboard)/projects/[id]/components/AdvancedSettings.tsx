import type { RemoveProjectInput } from "@repo/contracts";
import { managedReleaseTarget } from "@repo/core";
import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { Icon as UiIcon, type IconName } from "@repo/ui/icons";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { ProviderSettings } from "./ProviderProject";
import { useProjectSettings } from "@/context/ProjectSettingsContext";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/button";
import { useDialogFocus } from "@/hooks/useDialogFocus";
import { projectEnvironmentSlug } from "@/context/project-environments";
import { DeletionModal } from "./DeletionModal";
import { ProjectRenameModal } from "./ProjectRenameModal";
import { WorkspaceMoveModal } from "./WorkspaceMoveModal";
import DropdownMenu, { type MenuAction } from "@/components/ui/DropdownMenu";
import { useToast } from "@/context/ToastContext";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { projectsApi } from "@/lib/api";
import { getApiErrorMessage } from "@/lib/api/client";
import { invalidateProjectCaches } from "@/hooks/useProjectEndpoints";
import { getProjectStatus, migrationNeedsOperator } from "@/utils/project-status";
import { formatBytes } from "@/lib/formatBytes";
import type { RouteStrategy } from "@/lib/api/settings";
import { CLOUD_ACCOUNTS, projectLifecycleCapabilities, isServicesFramework, type OpenshipReadiness } from "@repo/core";
import { workloadOf } from "@/context/deployment/types";
import ReadinessSection from "@/components/project-settings/ReadinessSection";
import { ProjectMigrationCard } from "@/components/migration/ProjectMigrationCard";
import { ProjectMigrationHistory } from "@/components/migration/ProjectMigrationHistory";
import { MigrationWizard } from "@/components/migration/MigrationWizard";
import { useAuth } from "@/context/AuthContext";
import { ExportPanel } from "@/components/data-transfer/ExportPanel";
import { usePlatform } from "@/context/PlatformContext";
import { ProjectRollbackSettings } from "@/components/rollback/ProjectRollbackSettings";
import { isSchemaAppTemplate } from "@/components/app-settings/AppSettingsForm";
import { AppConfiguration } from "./AppConfiguration";
import { BuildSettings } from "./BuildSettings";
import { CloudStaticHosting } from "@/components/project-settings/CloudStaticHosting";
import { ProjectIconSetting } from "@/components/project-settings/ProjectIconSetting";
import { RuntimeSourceUpdateDialog } from "@/components/updates/RuntimeSourceUpdate";

interface Props {
  onDeleteProject: (options: RemoveProjectInput) => void;
}

const ICON_TONES = {
  primary: "bg-primary/10 text-primary",
  amber: "bg-warning-bg text-warning",
  red: "bg-danger-bg text-danger",
} as const;

// Transfer & Clone remains mock UI. Build-cache management below is real.
const SHOW_MOCK_TRANSFER = false;

function SectionCard({
  title,
  description,
  icon: Icon,
  iconTone,
  children,
  collapsible = false,
  defaultOpen = false,
  allowOverflow = false,
}: {
  title: string;
  description: string;
  icon: IconName;
  iconTone: keyof typeof ICON_TONES;
  children: React.ReactNode;
  /** Render collapsed behind an expand toggle (header stays visible), matching
   *  the collapsible settings sections. */
  collapsible?: boolean;
  defaultOpen?: boolean;
  /**
   * Drop the corner clip, for a card whose content opens something that has to ESCAPE it —
   * a dropdown, a popover, a menu. `overflow-hidden` is what keeps ordinary children inside
   * the 2xl radius, but it also cuts an absolutely-positioned menu off at the card's edge,
   * so a server picker near the bottom of a card renders half a list.
   *
   * The Project Info card above has always omitted the class for exactly this reason (its
   * ⋮ menu), and there is a test pinning that. This makes the same escape hatch available
   * to the cards that go through here instead of forcing them to be hand-rolled.
   */
  allowOverflow?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const expanded = collapsible ? open : true;

  const header = (
    <>
      <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${ICON_TONES[iconTone]}`}>
        <UiIcon name={Icon} className="size-4" />
      </div>
      <div className="min-w-0 flex-1">
        <h3 className="text-[14px] font-semibold text-foreground">{title}</h3>
        <p className="mt-0.5 text-[12px] text-muted-foreground">{description}</p>
      </div>
      {collapsible && (
        <UiIcon name="chevron-down"
          className={`mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`}
        />
      )}
    </>
  );

  return (
    <div
      className={`flex h-full flex-col rounded-2xl border border-border/50 bg-card ${
        allowOverflow ? "" : "overflow-hidden"
      }`}
    >
      {collapsible ? (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className={`flex w-full items-start gap-3 px-5 py-4 text-start ${expanded ? "border-b border-border/40" : ""}`}
        >
          {header}
        </button>
      ) : (
        <div className="flex items-start gap-3 border-b border-border/40 px-5 py-4">{header}</div>
      )}
      {expanded && <div className="flex-1 space-y-4 px-5 py-4">{children}</div>}
    </div>
  );
}

export const AdvancedSettings = (props: Props) => {
  const { projectData } = useProjectSettings();
  if (projectData.providerImport) return <ProviderSettings key={projectData.id} link={projectData.providerImport} />;
  return <RuntimeSettings {...props} />;
};

const RuntimeSettings = ({ onDeleteProject }: Props) => {
  const { showToast } = useToast();
  const { user } = useAuth();
  const { selfHosted } = usePlatform();
  const { t } = useI18n();
  const { projectData, servicesData } = useProjectSettings();
  const isDeleting = getProjectStatus(projectData) === "deleting";
  const { managedDelivery: managedRelease, toggle: supportsToggle } = projectLifecycleCapabilities(projectData);
  const managedStatus = projectData.lifecycleOperation?.status === "failed" ? projectData.lifecycleOperation.error
    : projectData.awsRelease?.kind === "compose"
      ? "Pausing stops ECS services and disables schedules and public routes. AWS may still charge for databases, storage and networking."
      : "Public access is controlled by your hosting provider. Edge changes can take a few minutes.";
  // `enabled` is the server's answer (derived from disabled_at in enrichProject).
  // This local copy exists only so the button flips the instant the call returns;
  // the effect below re-seeds it from the payload, so a refresh — or a toggle that
  // failed on the host — always converges on what the API says. Reading a field
  // the API never sent (`active`) is what made a disabled project render "Active".
  const [isProjectActive, setIsProjectActive] = useState(projectData?.enabled ?? true);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [showRenameModal, setShowRenameModal] = useState(false);
  const [showMoveModal, setShowMoveModal] = useState(false);
  const [projectDialog, setProjectDialog] = useState<"icon" | "source" | null>(null);
  const projectInfoHeader = useRef<HTMLDivElement>(null);
  const openProjectDialog = (dialog: "icon" | "source") => {
    // The clicked menu item unmounts; retain the trigger as the dialog's return focus.
    projectInfoHeader.current?.querySelector<HTMLButtonElement>("button[aria-expanded]")?.focus();
    setProjectDialog(dialog);
  };
  const canProposeImageUpdate = Boolean(projectData.gitOwner && projectData.gitRepo) &&
    (Boolean(projectData.composePath) || isServicesFramework(projectData.framework));

  useEffect(() => {
    if (typeof projectData?.enabled === "boolean") setIsProjectActive(projectData.enabled);
  }, [projectData?.enabled]);

  const projectId = projectData?.id ? String(projectData.id) : "";

  /**
   * The live migration — read from the PROJECT, not fetched from the migration API.
   *
   * `activeMigration` is part of the project payload (API `readActiveMigration`), which is the
   * same field the status pill on every card, the sidebar and the page header now read. So a
   * run is not something this tab discovers by asking on mount: it is part of what the project
   * IS, and every surface learns it from the payload it already loads. The tab-local fetch this
   * replaced knew about a run only while mounted — a reload restarted that clock, and no other
   * surface knew anything at all.
   */
  const activeRun = projectData?.activeMigration ?? null;

  // Server inspection links can request a review only. Consume the link once
  // and discard the review if the operator switches environment or release.
  const [review, setReview] = useState<{ action: "stop" | "delete"; deployment: string; projectId: string } | null>(null);
  useEffect(() => {
    const url = new URL(window.location.href);
    const action = url.searchParams.get("review");
    if (action !== "stop" && action !== "delete") return;
    if (projectEnvironmentSlug(projectId, url.pathname)?.[0] !== "advanced") return;
    const deployment = url.searchParams.get("deployment");
    url.searchParams.delete("review");
    url.searchParams.delete("deployment");
    window.history.replaceState(window.history.state, "", url);
    if (deployment && deployment === projectData.activeDeploymentId) {
      setReview({ action, deployment, projectId });
    } else {
      showToast(t.servers.consumers.stale, "error");
    }
  }, [projectId, projectData.activeDeploymentId, showToast, t.servers.consumers.stale]);
  const pendingReview = !isDeleting && !activeRun && review?.projectId === projectId &&
    review.deployment === projectData.activeDeploymentId ? review : null;
  const reviewStop = pendingReview?.action === "stop" && supportsToggle && isProjectActive;
  const closeReview = () => setReview(null);
  const stopFocus = useDialogFocus(closeReview, reviewStop);
  // Parked (awaiting cutover / partial) vs advancing. Asked through the shared predicate so
  // this panel and the status pills can't disagree about which phases mean "your move".
  const runNeedsOperator = migrationNeedsOperator(activeRun);

  // The run whose SESSION this tab is showing, and the two things that can override the
  // payload — in both directions.
  //
  // `startedRunId` opens the session the instant a run starts, without waiting for the payload
  // refetch that will also report it, and keeps it open once the run goes terminal: having just
  // confirmed a move, you should land on its result, not be dropped back into settings.
  //
  // `dismissedRunId` is the other direction: Back means "let me at the settings", and without
  // it the payload would immediately reopen the session it just closed. By run ID, not a
  // boolean, so dismissing one run does not suppress the next.
  const [startedRunId, setStartedRunId] = useState<string | null>(null);
  const [dismissedRunId, setDismissedRunId] = useState<string | null>(null);
  const openRunId = startedRunId ?? activeRun?.id ?? null;
  const sessionRunId = openRunId && openRunId !== dismissedRunId ? openRunId : null;

  const leaveSession = useCallback(() => {
    setDismissedRunId(openRunId);
    setStartedRunId(null);
    // The run may have finished (or been cut over / rolled back) while the panel was open, and
    // the payload is what every surface reads for that. Re-read it on the way out.
    if (projectId) invalidateProjectCaches(projectId);
  }, [openRunId, projectId]);

  const [loading, setLoading] = useState({
    disableProject: false,
    clearBuildCache: false,
  });

  /**
   * Run one of this panel's async actions: hold the button, always release it,
   * and report a failure with the API's own reason.
   *
   * These actions used to hand-roll this and got it wrong the same
   * way — they read `response.success` on a client that THROWS for any non-2xx
   * (see `api.post`). So the failure branch was unreachable, the throw escaped
   * the handler, and `setLoading(false)` never ran: the button sat spinning
   * forever with no message. One runner means a fourth action can't repeat it.
   */
  const runAction = async (
    key: keyof typeof loading,
    action: () => Promise<unknown>,
    failTitle: string,
  ) => {
    if (loading[key]) return false;
    setLoading((s) => ({ ...s, [key]: true }));
    try {
      await action();
      return true;
    } catch (err) {
      showToast(getApiErrorMessage(err, failTitle), "error", failTitle);
      return false;
    } finally {
      setLoading((s) => ({ ...s, [key]: false }));
    }
  };

  const handleDisableProject = async (expectedDeploymentId?: string) => {
    const next = expectedDeploymentId ? false : !isProjectActive;
    const ok = await runAction(
      "disableProject",
      async () => {
        const result = await projectsApi.toggle(projectData.id, next, expectedDeploymentId);
        if (managedRelease && result?.message) showToast(result.message, "info");
      },
      t.projectSettings.advanced.toast.toggleFailed,
    );
    if (!ok) { invalidateProjectCaches(String(projectData.id)); return; }
    setIsProjectActive(next);
    // The action stops/starts containers, so the whole project payload (status
    // pill, access URL, health) is stale — invalidate rather than patch one field,
    // and the provider re-seeds every consumer from the server.
    invalidateProjectCaches(String(projectData.id));
  };

  const handleClearBuildCache = async () => {
    if (!window.confirm(t.projectSettings.advanced.cache.clearBuildConfirm)) return;
    let reclaimed = 0;
    const ok = await runAction(
      "clearBuildCache",
      async () => {
        const result = await projectsApi.clearBuild(projectData.id);
        reclaimed = result.bytesReclaimed;
      },
      t.projectSettings.advanced.toast.clearBuildFailed,
    );
    if (!ok) return;
    showToast(
      reclaimed > 0
        ? interpolate(t.projectSettings.advanced.cache.clearBuildSuccess, {
            size: formatBytes(reclaimed),
          })
        : t.projectSettings.advanced.cache.clearBuildEmpty,
      "success",
      t.projectSettings.advanced.cache.clearBuild,
    );
  };

  const menu = t.projectSettings.advanced.projectMenu;

  const handleCopyProjectId = async () => {
    const id = String(projectData?.id ?? "");
    if (!id) return;
    try {
      await navigator.clipboard.writeText(id);
      showToast(id, "success", menu.idCopied);
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/projects/[id]/components/AdvancedSettings");
      // Insecure context or a denied clipboard permission — say so rather than
      // reporting a copy that never happened.
      showToast(menu.copyFailed, "error", menu.copyId);
    }
  };

  // Project actions reuse the same editors and handlers as the existing settings.
  const menuActions: MenuAction[] = [
    {
      id: "rename",
      label: menu.rename,
      icon: <UiIcon name="edit" className="size-4" />,
      onClick: () => setShowRenameModal(true),
    },
    {
      id: "change-icon",
      label: t.projectSettings.icon.change,
      icon: <UiIcon name="file-image" className="size-4" />,
      onClick: () => openProjectDialog("icon"),
    },
    {
      id: "copy-id",
      label: menu.copyId,
      icon: <UiIcon name="copy" className="size-4" />,
      onClick: () => void handleCopyProjectId(),
      divider: true,
    },
    ...(canProposeImageUpdate ? [{
      id: "image-update",
      label: t.projectSettings.sourceImageUpdate.open,
      icon: <UiIcon name="file-code" className="size-4" />,
      onClick: () => openProjectDialog("source"),
      divider: true,
    }] : []),
    ...(supportsToggle ? [{
      id: "toggle",
      label: isProjectActive ? menu.pause : menu.resume,
      icon: isProjectActive ? <UiIcon name="pause" className="size-4" /> : <UiIcon name="play" className="size-4" />,
      onClick: () => void handleDisableProject(),
      disabled: loading.disableProject,
      variant: isProjectActive ? "warning" as const : "success" as const,
      divider: true,
    }] : []),
    ...(selfHosted ? [{
      id: "move-workspace",
      label: t.projectSettings.advanced.moveWorkspace.open,
      icon: <UiIcon name="arrows-left-right" className="size-4" />,
      onClick: () => setShowMoveModal(true),
      divider: true,
    }] : []),
    {
      id: "delete",
      label: isDeleting ? t.projects.status.deleting : menu.delete,
      icon: <UiIcon name={isDeleting ? "spinner" : "trash"} className={`size-4 ${isDeleting ? "animate-spin" : ""}`} />,
      onClick: () => setShowDeleteModal(true),
      disabled: isDeleting,
      variant: "danger",
    },
  ];

  // A started move takes over the whole tab: the run panel is a full flow (phases, logs,
  // cutover confirmation, rollback), not something to nest inside a third-width card. The
  // panel below is the SAME component the server's Migrations tab opens a row into, reached
  // by run id — so there is no second progress implementation to keep in step.
  if (sessionRunId) {
    return (
      <MigrationWizard
        variant="tab"
        // A PROJECT entry point: the workload is this project's own containers, so the panel
        // must never fall through to the server scan/select flow — which is what a failed
        // run's retry used to do, offering to adopt containers from the whole box.
        origin="project"
        serverId={projectData?.serverId ?? undefined}
        initialRunId={sessionRunId}
        onClose={leaveSession}
        onBack={leaveSession}
      />
    );
  }

  const canMoveProject =
    projectData?.deployTarget === "server" && Boolean(projectData?.serverId) && !projectData?.isApp;

  return (
    <div className="space-y-5">
      {/* Top row — Info · Status, two up. Three across was the mistake: each card then got
          a third of the width, which is narrower than their own content wants, and the
          Migration card needs the most room of the three (a picker, a mode switch and a
          button). It moved below as a collapsed row instead. */}
      <div className={!supportsToggle ? "" : "grid grid-cols-1 gap-5 lg:grid-cols-2"}>
      {/* Project Info — no `overflow-hidden` (unlike the SectionCards below): the
          header's ⋮ opens an absolutely-positioned menu, which a clipping ancestor
          would cut off. Nothing here needs the clip — the header's rule sits well
          below the corner radius. */}
      <div className="flex h-full flex-col rounded-2xl border border-border/50 bg-card">
        <div ref={projectInfoHeader} className="flex items-start gap-3 rounded-t-2xl border-b border-border/40 px-5 py-4">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10">
            <UiIcon name="sliders" className="size-4 text-primary" />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-[14px] font-semibold text-foreground">{t.projectSettings.advanced.projectInfo.title}</h3>
            <p className="mt-0.5 text-[12px] text-muted-foreground">{t.projectSettings.advanced.projectInfo.description}</p>
          </div>
          {/* Project-level actions live on the heading, where the name is shown. */}
          <DropdownMenu
            actions={menuActions}
            triggerLabel={t.projects.card.more}
            trigger={<UiIcon name="more-vertical" className="size-4 text-muted-foreground" />}
            triggerClassName="-me-1.5 shrink-0 rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            className="shrink-0"
          />
        </div>
        {/* STACKED, not a horizontal row. `MetricRow` is a full-width label↔value pair
            (`justify-between`), so three of them side by side each tried to span the card
            and collided — and since this card has no `overflow-hidden` (the ⋮ menu needs
            to escape it), the collision spilled into the neighbouring card. */}
        <div className="space-y-2.5 px-5 py-4">
          <MetricRow label={t.projectSettings.advanced.metric.status} value={isProjectActive ? t.projectSettings.advanced.statusActive : t.projectSettings.advanced.statusDisabled} />
          <MetricRow
            label={t.projectSettings.advanced.metric.project}
            value={projectData?.name || "-"}
            action={
              <button
                type="button"
                onClick={() => setShowRenameModal(true)}
                aria-label={menu.rename}
                title={menu.rename}
                className="shrink-0 rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <UiIcon name="edit" className="size-3" />
              </button>
            }
          />
          {projectData?.deployTarget && (
            <MetricRow
              label={t.projectSettings.advanced.metric.hostedOn}
              value={
                managedRelease ? CLOUD_ACCOUNTS[managedReleaseTarget(projectData)!].label : projectData.deployTarget === "cloud"
                  ? t.projectSettings.advanced.hostedCloud
                  : projectData.deployTarget === "server"
                    ? projectData.serverName || t.projectSettings.advanced.hostedServer
                    : t.projectSettings.advanced.hostedLocal
              }
            />
          )}
        </div>
      </div>

      {/* Project Status */}
      {supportsToggle && <SectionCard
        title={t.projectSettings.advanced.projectStatus.title}
        description={t.projectSettings.advanced.projectStatus.description}
        icon={"sliders"}
        iconTone="primary"
      >
          {/* Wraps rather than squeezing: in a third-width card the label pair and the
              button can't share a line, and `justify-between` with no wrap is what forced
              "Live and accessible" onto three lines beside a crushed button. */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/50 bg-muted/20 px-4 py-3">
            <div className="flex min-w-0 items-center gap-3">
              <div
                className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                  activeRun ? "bg-warning-bg" : isProjectActive ? "bg-success-bg" : "bg-warning-bg"
                }`}
              >
                {activeRun ? (
                  <UiIcon name="arrows-left-right" className="size-4 animate-pulse text-warning" />
                ) : isProjectActive ? (
                  <UiIcon name="pause" className="size-4 text-success" />
                ) : (
                  <UiIcon name="play" className="size-4 text-warning" />
                )}
              </div>
              <div className="min-w-0">
                <p className="text-[13px] font-medium text-foreground">
                  {activeRun
                    ? t.projectSettings.advanced.projectStatus.migrating
                    : isProjectActive
                      ? t.projectSettings.advanced.projectStatus.active
                      : t.projectSettings.advanced.projectStatus.disabled}
                </p>
                <p className="text-[12px] leading-snug text-muted-foreground">
                  {/* A migrating project is neither "live and accessible" nor "paused": its
                      containers are being quiesced and streamed to another host, so saying
                      either would be wrong. */}
                  {activeRun
                    ? t.projectSettings.advanced.projectStatus.migratingHint
                    : managedRelease
                      ? managedStatus
                    : isProjectActive
                      ? t.projectSettings.advanced.projectStatus.liveAccessible
                      : t.projectSettings.advanced.projectStatus.pausedInaccessible}
                </p>
              </div>
            </div>
            <button
              onClick={() => void handleDisableProject()}
              // Disabled during a migration: pause stops containers, which is exactly what the
              // run is orchestrating — the two would fight over the same containers.
              disabled={loading.disableProject || Boolean(activeRun)}
              className={`inline-flex h-9 items-center gap-1.5 rounded-xl px-4 text-[13px] font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                isProjectActive
                  ? "bg-warning-bg text-warning hover:bg-warning-solid/20"
                  : "bg-primary/10 text-primary hover:bg-primary/20"
              }`}
            >
              {loading.disableProject ? (
                <UiIcon name="spinner" className="size-3.5 animate-spin" />
              ) : isProjectActive ? (
                t.projectSettings.advanced.projectStatus.disable
              ) : (
                t.projectSettings.advanced.projectStatus.enable
              )}
            </button>
          </div>
        </SectionCard>}

      </div>

      {projectData.isApp && isSchemaAppTemplate(projectData.appTemplateId) ? (
        <AppConfiguration />
      ) : (
        <BuildSettings />
      )}

      {!managedRelease && <SectionCard
        title={t.projectSettings.git.rollbackHistory.title}
        collapsible
        description={t.projectSettings.git.rollbackHistory.retentionHint}
        icon={"rotate-left"}
        iconTone="primary"
      >
        <ProjectRollbackSettings
          key={projectId}
          projectId={projectId}
          artifactKind={workloadOf({
            workloadType: projectData.workloadType ?? projectData.options?.workloadType,
            hasServer: projectData.hasServer ?? projectData.options?.hasServer,
          }) === "static" && (servicesData?.services?.length ?? 0) === 0 ? "files" : "image"}
        />
      </SectionCard>}

        {/* Migration — a COLLAPSED full-width row, like Routing and Health checks below.
            Collapsed because you migrate a project rarely and read this tab often, and
            full-width because expanded it needs to lay a server picker, a move/duplicate
            switch and a service scope out side by side without wrapping. Self-hosted,
            server-bound projects only: Cloud (either direction) is later work, and a
            catalog app has no source host to move from. */}
        {canMoveProject && projectData && (
          <SectionCard
            title={t.projectSettings.advanced.migration.title}
            // A live run takes over the description: collapsed-and-silent is right when
            // nothing is happening and wrong when something is, and this row is the only
            // place on the tab that can say so.
            description={
              runNeedsOperator
                ? // NOT "In progress — Awaiting cutover", which is what phrasing every live run
                  // the same way produced: a parked run is the opposite of in progress. Same
                  // sentence the status pill's own hint uses, so the row and the pill agree.
                  t.projects.migrationAwaitingHint
                : activeRun
                  ? interpolate(t.projectSettings.advanced.migration.runningStatus, {
                      status:
                        t.migration.tab.status[
                          activeRun.status as keyof typeof t.migration.tab.status
                        ] ?? activeRun.status,
                    })
                  : t.projectSettings.advanced.migration.description
            }
            icon={"arrows-left-right"}
            // Amber only when the run has STOPPED and wants something: an advancing transfer
            // needs nothing from the operator, and amber that means "in progress" here would
            // clash with amber meaning "act now" everywhere else in the app.
            iconTone={runNeedsOperator ? "amber" : "primary"}
            collapsible
            // Open on arrival when a run is in flight — a migration in progress is not
            // something to hide behind a chevron.
            defaultOpen={Boolean(activeRun)}
            // The server picker's menu opens downward from near the card's lower edge, so a
            // clipped card shows a truncated list you can't select from.
            allowOverflow
          >
            <ProjectMigrationCard
              projectId={projectData.id}
              projectName={projectData.name}
              sourceServerId={projectData.serverId as string}
              sourceServerName={projectData.serverName}
              onStarted={(runId) => {
                setDismissedRunId(null);
                setStartedRunId(runId);
                // Every OTHER surface reads the run off the project payload, so the pill on
                // the cards list and in the page header only says "Migrating" once that
                // payload is re-read. This is the one moment the client knows a run began
                // before the server has been asked again.
                if (projectId) invalidateProjectCaches(projectId);
              }}
            />
            {/* Past migrations of THIS project, including a duplicate taken from it. Same rows
                the server's Migrations tab shows, and clicking one reopens its session through
                the same state a fresh run uses — so a parked run is reachable from the project
                it belongs to, not only from whichever server it happened to touch. Renders
                nothing until there is history. */}
            <ProjectMigrationHistory
              projectId={projectData.id}
              onOpenRun={(runId) => {
                setDismissedRunId(null);
                setStartedRunId(runId);
              }}
            />
          </SectionCard>
        )}

        {projectData?.deployTarget === "cloud" &&
          projectData.releaseSource?.artifactKind !== "image" &&
          (projectData.serviceCount ?? 0) === 0 &&
          workloadOf({
            workloadType: projectData.workloadType ?? projectData.options?.workloadType,
            hasServer: projectData.options?.hasServer,
          }) === "static" && (
            <SectionCard
              title={t.projectSettings.cloudStaticHosting.title}
              description={t.projectSettings.cloudStaticHosting.nextDeploy}
              icon="cloud"
              iconTone="primary"
              collapsible
            >
              <CloudStaticHostingSetting
                projectId={projectData.id}
                initial={projectData.cloudStaticHosting ?? "pages"}
              />
            </SectionCard>
          )}

        {/* Routing (edge → app upstream) — self-hosted only; cloud handles its
            own ingress. Advanced opt-in; loopback-port is the safe default. */}
        {!managedRelease && projectData?.deployTarget !== "cloud" && (
          <SectionCard
            title={t.projectSettings.advanced.routing.title}
            description={t.projectSettings.advanced.routing.description}
            icon={"network"}
            iconTone="primary"
            collapsible
          >
            <RoutingStrategyCard
              projectId={projectData.id}
              initial={(projectData?.routeStrategy as RouteStrategy) ?? "auto"}
            />
          </SectionCard>
        )}

        {/* Internal hostname (east-west alias) — single-app, self-hosted, with a
            running container only. Compose projects set this per service in the
            service form; static/cloud apps have no private container to name. */}
        {!managedRelease && projectData?.deployTarget !== "cloud" &&
          (projectData?.serviceCount ?? 0) === 0 &&
          workloadOf({
            workloadType: projectData?.workloadType ?? projectData?.options?.workloadType,
            hasServer: projectData?.hasServer ?? projectData?.options?.hasServer,
          }) !== "static" && (
            <SectionCard
              title={t.projectSettings.advanced.internalAlias.title}
              description={t.projectSettings.advanced.internalAlias.description}
              icon={"network"}
              iconTone="primary"
              collapsible
            >
              <InternalAliasCard
                projectId={projectData.id}
                initial={(projectData?.internalAlias as string | null) ?? ""}
                slug={(projectData?.slug as string | undefined) ?? ""}
              />
            </SectionCard>
          )}

        {/* Health checks — collapsed, and off unless opted into. Reuses the
            wizard's section so the form and its copy exist once. */}
        {!managedRelease && <SectionCard
          title={t.importProject.buildSettings.healthCheck.title}
          description={t.importProject.buildSettings.healthCheck.subtitle}
          icon={"activity"}
          iconTone="primary"
          collapsible
        >
          <ReadinessCard
            projectId={projectData.id}
            initial={(projectData?.readiness as OpenshipReadiness | null) ?? null}
          />
        </SectionCard>}

        {/* BuildKit cache is daemon-wide, so this is hidden for cloud projects
            and its copy/confirmation explicitly name the host-wide scope. */}
        {user?.role === "admin" && !managedRelease && projectData?.deployTarget !== "cloud" && (
        <SectionCard
          title={t.projectSettings.advanced.cache.title}
          description={t.projectSettings.advanced.cache.description}
          icon={"archive"}
          iconTone="amber"
        >
          <div>
            <button
              type="button"
              onClick={() => void handleClearBuildCache()}
              disabled={loading.clearBuildCache}
              className="flex w-full items-center gap-3 rounded-xl border border-border/50 bg-muted/20 px-4 py-3 text-start transition-colors hover:bg-muted/40 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10">
                <UiIcon name="wrench" className="size-4 text-primary" />
              </div>
              <div className="min-w-0">
                <p className="text-[13px] font-medium text-foreground">{t.projectSettings.advanced.cache.clearBuild}</p>
                <p className="text-[12px] text-muted-foreground">{t.projectSettings.advanced.cache.clearBuildDesc}</p>
              </div>
              {loading.clearBuildCache && <UiIcon name="spinner" className="ms-auto size-4 animate-spin text-muted-foreground" />}
            </button>
          </div>
        </SectionCard>
        )}

        {selfHosted && user?.role === "admin" && projectId && (
          <SectionCard
            title={t.projectSettings.advanced.export.title}
            description={t.projectSettings.advanced.export.description}
            icon={"download"}
            iconTone="primary"
            collapsible
          >
            <ExportPanel key={projectId} projectId={projectId} projectName={projectData.name} />
          </SectionCard>
        )}

        {/* Transfer & Clone (mock — hidden until wired) */}
        {SHOW_MOCK_TRANSFER && (
        <SectionCard
          title={t.projectSettings.advanced.transfer.title}
          description={t.projectSettings.advanced.transfer.description}
          icon={"arrows-left-right"}
          iconTone="primary"
        >
          <TransferOptions
            currentTarget={projectData?.deployTarget}
            currentServer={projectData?.serverName}
          />
        </SectionCard>
        )}

        {/* Danger Zone */}
        <div className="overflow-hidden rounded-2xl border border-danger-border bg-card">
          <div className="flex items-start gap-3 border-b border-danger-border px-5 py-4">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-danger-bg">
              <UiIcon name="warning" className="size-4 text-danger" />
            </div>
            <div className="min-w-0 flex-1">
              <h3 className="text-[14px] font-semibold text-danger">{t.projectSettings.advanced.danger.title}</h3>
              <p className="mt-0.5 text-[12px] text-muted-foreground">{t.projectSettings.advanced.danger.description}</p>
            </div>
          </div>
          <div className="px-5 py-4">
            <p className="text-[13px] text-muted-foreground leading-relaxed">
              {t.projectSettings.advanced.danger.body}
            </p>
            {selfHosted && (
              <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/50 p-3">
                <div className="min-w-0">
                  <p className="text-[13px] font-medium text-foreground">{t.projectSettings.advanced.moveWorkspace.title}</p>
                  <p className="mt-0.5 text-[12px] text-muted-foreground">{t.projectSettings.advanced.moveWorkspace.summary}</p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowMoveModal(true)}
                  className="inline-flex h-9 items-center gap-2 rounded-xl border border-border/60 px-4 text-[13px] font-medium text-foreground transition-colors hover:bg-muted/50"
                >
                  <UiIcon name="arrows-left-right" className="size-3.5" />
                  {t.projectSettings.advanced.moveWorkspace.open}
                </button>
              </div>
            )}
            <button
              type="button"
              onClick={() => setShowDeleteModal(true)}
              disabled={isDeleting}
              aria-busy={isDeleting}
              className="mt-4 inline-flex h-9 items-center gap-2 rounded-xl bg-danger-solid px-4 text-[13px] font-medium text-white transition-colors hover:bg-danger-solid/90 disabled:cursor-wait disabled:opacity-70"
            >
              <UiIcon name={isDeleting ? "spinner" : "trash"} className={`size-3.5 ${isDeleting ? "animate-spin" : ""}`} />
              {isDeleting ? t.projects.status.deleting : t.projectSettings.advanced.danger.delete}
            </button>
          </div>
        </div>

      {projectDialog === "icon" && (
        <ProjectIconSetting key={projectId} onClose={() => setProjectDialog(null)} />
      )}
      {projectDialog === "source" && canProposeImageUpdate && (
        <RuntimeSourceUpdateDialog
          projectId={projectId}
          onClose={() => setProjectDialog(null)}
        />
      )}

      <ProjectRenameModal
        isOpen={showRenameModal}
        onClose={() => setShowRenameModal(false)}
      />

      {selfHosted && (
        <WorkspaceMoveModal isOpen={showMoveModal} onClose={() => setShowMoveModal(false)} />
      )}

      {reviewStop && (
        <Modal isOpen onClose={closeReview} showCloseButton={false} width="440px" maxWidth="100%">
          <div role="alertdialog" aria-modal="true" aria-labelledby="review-stop-title" aria-describedby="review-stop-body"
            ref={stopFocus.dialog} onKeyDown={stopFocus.onKeyDown} tabIndex={-1} className="space-y-4 p-6">
            <h2 id="review-stop-title" className="break-words text-lg font-semibold">
              {t.servers.consumers.stop} · {projectData.name}
            </h2>
            <p id="review-stop-body" className="text-sm leading-relaxed text-muted-foreground">{t.servers.consumers.stopHint}</p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="ghost" onClick={closeReview}>{t.servers.detail.cancel}</Button>
              <Button variant="destructive" disabled={loading.disableProject}
                onClick={() => { closeReview(); void handleDisableProject(pendingReview.deployment); }}>
                {t.servers.consumers.stop}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      <DeletionModal
        isOpen={(showDeleteModal || pendingReview?.action === "delete") && !isDeleting}
        onClose={() => { setShowDeleteModal(false); closeReview(); }}
        onConfirm={options => onDeleteProject(pendingReview?.action === "delete"
          ? { ...options, expectedDeploymentId: pendingReview.deployment }
          : options)}
        projectName={projectData?.name || projectData?.domain}
        projectId={projectData?.id}
        managedProvider={managedReleaseTarget(projectData)}
        awsCompose={projectData.awsRelease?.compose}
          selfHosted={projectData?.deployTarget !== "cloud"}
      />
    </div>
  );
};

/* ── Routing strategy (edge → app upstream) ───────────────────────── */

const ROUTE_MODES: {
  value: RouteStrategy;
  key: "auto" | "loopbackPort" | "containerIp";
  icon: IconName;
}[] = [
  { value: "auto", key: "auto", icon: "bolt" },
  { value: "loopback-port", key: "loopbackPort", icon: "shield-check" },
  { value: "container-ip", key: "containerIp", icon: "network" },
];

function RoutingStrategyCard({
  projectId,
  initial,
}: {
  projectId: string;
  initial: RouteStrategy;
}) {
  const { t } = useI18n();
  const { showToast } = useToast();
  const [strategy, setStrategy] = useState<RouteStrategy>(initial);
  const [saving, setSaving] = useState(false);

  async function handleChange(mode: RouteStrategy) {
    if (mode === strategy || saving) return;
    const prev = strategy;
    setStrategy(mode);
    setSaving(true);
    try {
      const res = await projectsApi.update(projectId, { routeStrategy: mode });
      if ((res as { success?: boolean })?.success === false) throw new Error("update failed");
      const label = t.projectSettings.advanced.routing.modes[ROUTE_MODES.find((m) => m.value === mode)!.key].label;
      showToast(
        interpolate(t.projectSettings.advanced.routing.toast.saved, { mode: label }),
        "success",
        t.projectSettings.advanced.routing.title,
      );
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/projects/[id]/components/AdvancedSettings");
      setStrategy(prev);
      showToast(
        t.projectSettings.advanced.routing.toast.failed,
        "error",
        t.projectSettings.advanced.routing.title,
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <p className="text-[12px] text-muted-foreground">{t.projectSettings.advanced.routing.intro}</p>
      <div className="grid gap-3 sm:grid-cols-3">
        {ROUTE_MODES.map(({ value, key, icon: ModeIcon }) => {
          const active = strategy === value;
          return (
            <button
              key={value}
              onClick={() => handleChange(value)}
              disabled={saving}
              className={`relative text-start rounded-xl border p-4 transition-all ${
                active
                  ? "border-primary/50 bg-primary/5 ring-1 ring-primary/20"
                  : "border-border/50 bg-card hover:bg-muted/40 hover:border-border"
              } disabled:opacity-50`}
            >
              <div className="mb-3 flex h-8 w-8 items-center justify-center rounded-lg bg-muted">
                <UiIcon name={ModeIcon} className="size-4 text-muted-foreground" />
              </div>
              <p className="text-[13px] font-medium text-foreground">
                {t.projectSettings.advanced.routing.modes[key].label}
              </p>
              <p className="mt-0.5 text-[12px] text-muted-foreground">
                {t.projectSettings.advanced.routing.modes[key].desc}
              </p>
              {active && (
                <div className="absolute top-3 end-3">
                  <UiIcon name="check" className="size-4 text-primary" />
                </div>
              )}
            </button>
          );
        })}
      </div>
      <p className="text-[12px] text-muted-foreground">{t.projectSettings.advanced.routing.note}</p>
    </>
  );
}

/**
 * Single-app custom east-west hostname. Persists `project.internalAlias`, which
 * the deploy adds as an EXTRA docker alias alongside the default `<slug>` (both
 * resolve). Explicit Save (free-text) with optimistic toast + rollback, matching
 * RoutingStrategyCard. Server normalizes + rejects an empty-after-normalize value;
 * we mirror the "needs a usable char" check client-side for a fast inline error.
 */
function InternalAliasCard({
  projectId,
  initial,
  slug,
}: {
  projectId: string;
  initial: string;
  slug: string;
}) {
  const { t } = useI18n();
  const { showToast } = useToast();
  const c = t.projectSettings.advanced.internalAlias;
  const [value, setValue] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const [saving, setSaving] = useState(false);

  const trimmed = value.trim();
  const dirty = trimmed !== saved.trim();

  async function handleSave() {
    if (!dirty || saving) return;
    // Empty clears it (server falls back to the slug). A non-empty value must
    // carry at least one letter/digit or it normalizes to nothing.
    if (trimmed && !/[a-z0-9]/i.test(trimmed)) {
      showToast(c.toast.invalid, "error", c.title);
      return;
    }
    setSaving(true);
    try {
      const res = await projectsApi.update(projectId, { internalAlias: trimmed || null });
      if ((res as { success?: boolean })?.success === false) throw new Error("update failed");
      setSaved(trimmed);
      showToast(c.toast.saved, "success", c.title);
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/projects/[id]/components/AdvancedSettings");
      showToast(c.toast.failed, "error", c.title);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <p className="text-[12px] text-muted-foreground">{c.intro}</p>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
        <label className="flex-1">
          <span className="mb-1 block text-[12px] font-medium text-foreground">{c.label}</span>
          <input
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") { e.preventDefault(); void handleSave(); }
            }}
            placeholder={slug || "app"}
            spellCheck={false}
            autoCapitalize="none"
            className="h-11 w-full rounded-xl border border-border/50 bg-muted/20 px-3 text-sm text-foreground outline-none transition-colors focus:border-primary/40 font-mono"
          />
        </label>
        <button
          type="button"
          onClick={handleSave}
          disabled={!dirty || saving}
          className="h-11 rounded-xl bg-primary px-4 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40"
        >
          {c.save}
        </button>
      </div>
      <p className="text-[12px] text-muted-foreground">{c.hint}</p>
    </>
  );
}

function MetricRow({
  label,
  value,
  action,
}: {
  label: string;
  value: string;
  /** Optional trailing control (e.g. the name row's rename pencil). */
  action?: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="text-[13px] text-muted-foreground">{label}</span>
      <span className="flex min-w-0 items-center gap-1">
        <span className="max-w-[180px] truncate text-end text-[13px] font-medium text-foreground">{value}</span>
        {action}
      </span>
    </div>
  );
}

/* ── Health checks ────────────────────────────────────────────────── */

/**
 * Persisting wrapper around the shared ReadinessSection.
 *
 * Debounced because the section has free-text/number inputs — RoutingStrategyCard
 * can PATCH per click since it's a 3-way pick, but a timeout field would otherwise
 * fire a request per keystroke. Optimistic with a rollback on failure, matching
 * RoutingStrategyCard.
 */
function ReadinessCard({
  projectId,
  initial,
}: {
  projectId: string;
  initial: OpenshipReadiness | null;
}) {
  const { t } = useI18n();
  const { showToast } = useToast();
  const [value, setValue] = useState<OpenshipReadiness | null>(initial);
  const savedRef = React.useRef<OpenshipReadiness | null>(initial);
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const title = t.importProject.buildSettings.healthCheck.title;

  React.useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  function handleChange(next: OpenshipReadiness | undefined) {
    const resolved = next ?? null;
    setValue(resolved);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(async () => {
      const previous = savedRef.current;
      try {
        const res = await projectsApi.update(projectId, { readiness: resolved });
        if ((res as { success?: boolean })?.success === false) throw new Error("update failed");
        savedRef.current = resolved;
      } catch (diagnosticFailure) {
        observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/projects/[id]/components/AdvancedSettings");
        setValue(previous);
        showToast(t.projectSettings.advanced.routing.toast.failed, "error", title);
      }
    }, 700);
  }

  return <ReadinessSection value={value} onChange={handleChange} embedded />;
}

/* ── Transfer & Clone ─────────────────────────────────────────────── */

const TARGET_META: Record<string, { icon: React.ReactNode }> = {
  local: { icon: <UiIcon name="hard-drive" className="size-4" /> },
  server: { icon: <UiIcon name="server" className="size-4" /> },
  cloud: { icon: <UiIcon name="cloud" className="size-4" /> },
};

function TransferOptions({
  currentTarget,
  currentServer,
}: {
  currentTarget?: string | null;
  currentServer?: string | null;
}) {
  const { t } = useI18n();
  const targetLabels: Record<string, string> = {
    local: t.projectSettings.advanced.transfer.targetLocal,
    server: t.projectSettings.advanced.transfer.targetServer,
    cloud: t.projectSettings.advanced.transfer.targetCloud,
  };
  const current = TARGET_META[currentTarget ?? ""];

  // Build transfer options - everything except the current target
  const transferTargets = Object.entries(TARGET_META).filter(
    ([key]) => key !== currentTarget,
  );

  return (
    <div className="space-y-3">
      {/* Current location */}
      {current && (
        <div className="flex items-center gap-3 rounded-xl bg-muted px-4 py-3">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            {current.icon}
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-[13px] font-medium text-foreground">{targetLabels[currentTarget ?? ""]}</p>
            {currentTarget === "server" && currentServer && (
              <p className="text-[12px] text-muted-foreground">{currentServer}</p>
            )}
          </div>
          <span className="inline-flex items-center gap-1 shrink-0 text-[12px] text-muted-foreground">
            <span className="h-1.5 w-1.5 rounded-full bg-success-solid" />
            {t.projectSettings.advanced.transfer.current}
          </span>
        </div>
      )}

      {/* Transfer + Clone options */}
      <div className="grid gap-2 sm:grid-cols-3">
        {transferTargets.map(([key, meta]) => (
          <button
            key={key}
            className="flex items-center gap-3 rounded-xl border border-border/50 bg-muted/20 px-4 py-3 text-start transition-colors hover:border-border hover:bg-muted/40"
          >
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
              {meta.icon}
            </div>
            <div className="min-w-0">
              <p className="text-[13px] font-medium text-foreground">{t.projectSettings.advanced.transfer.transfer}</p>
              <p className="text-[12px] text-muted-foreground">{targetLabels[key]}</p>
            </div>
          </button>
        ))}

        <button
          className="flex items-center gap-3 rounded-xl border border-dashed border-border/50 bg-muted/10 px-4 py-3 text-start transition-colors hover:border-border hover:bg-muted/30"
        >
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            <UiIcon name="copy" className="size-4" />
          </div>
          <div className="min-w-0">
            <p className="text-[13px] font-medium text-foreground">{t.projectSettings.advanced.transfer.clone}</p>
            <p className="text-[12px] text-muted-foreground">{t.projectSettings.advanced.transfer.anotherServer}</p>
          </div>
        </button>
      </div>
    </div>
  );
}

function CloudStaticHostingSetting({
  projectId,
  initial,
}: {
  projectId: string;
  initial: "pages" | "server";
}) {
  const [value, setValue] = useState(initial);
  const [saving, setSaving] = useState(false);
  const { showToast } = useToast();
  const { t } = useI18n();
  const { updateProjectData } = useProjectSettings();
  useEffect(() => setValue(initial), [initial]);
  const save = async (next: "pages" | "server") => {
    if (saving || next === value) return;
    setSaving(true);
    try {
      const result = await projectsApi.update(projectId, { cloudStaticHosting: next });
      if ((result as { success?: boolean }).success === false)
        throw new Error("Could not save hosting settings");
      setValue(next);
      updateProjectData({ cloudStaticHosting: next });
      showToast(t.projectSettings.cloudStaticHosting.nextDeploy, "success");
    } catch (error) {
      showToast(getApiErrorMessage(error), "error");
    } finally {
      setSaving(false);
    }
  };
  return <CloudStaticHosting value={value} disabled={saving} onChange={save} />;
}
