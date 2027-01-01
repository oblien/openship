"use client";
import type { RemoveProjectInput } from "@repo/contracts";
import { managedReleaseTarget } from "@repo/core";

import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { Icon as UiIcon } from "@repo/ui/icons";

import { DedicatedMailAppStatus } from "../../../emails/_components/dedicated-mail-installation";
import { OverviewTab } from "../components/OverviewTab";
import { GitSettingsSkeleton } from "../components/GitSettingsSkeleton";
import { ProjectTopologyPage } from "@/components/topology/ProjectTopologyPage";
import { ProjectSidebar, ProjectMobileTabs } from "../components/ProjectSidebar";
import { ProjectTabSections } from "../components/ProjectTabSections";
import { DraftProjectView } from "../components/DraftProjectView";
import { DeletionModal } from "../components/DeletionModal";
import { environmentErrorMessage, environmentWizardHref } from "../components/environment-next";
import { getProjectStatus } from "@/utils/project-status";
import { useProjectSettings } from "@/context/ProjectSettingsContext";
import {
  firstProjectEnvironment,
  projectEnvironmentHref,
  removeProjectEnvironment,
} from "@/context/project-environments";
import {
  useProjectInfo,
  PROJECT_INFO_NOT_FOUND,
  retryProjectRequests,
} from "@/hooks/useProjectEndpoints";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useToast } from "@/context/ToastContext";
import { useModal } from "@/context/ModalContext";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { ApiError, getApiErrorMessage, projectsApi } from "@/lib/api";
import { invalidateSidebarNavCounts } from "@/lib/sidebar-nav-counts";
import ErrorState from "@/components/shared/ErrorState";
import { ProviderSync } from "../components/ProviderProject";
import { PageContainer } from "@/components/ui/PageContainer";
import { SkeletonBlock, SkeletonList } from "@/components/ui/Skeleton";
import { Button } from "@/components/ui/button";
import { HelpMenu } from "@/components/HelpMenu";
import { DismissiblePopover } from "@/components/ui/Popover";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/**
 * The project tabs other than Overview. The page shows one at a time, so each is a
 * separate chunk that downloads when its tab first opens.
 */
const ServicesTab = dynamic(
  () => import("../components/ServicesTab").then((module) => module.ServicesTab),
  { loading: TabSkeleton },
);
const DomainSection = dynamic(
  () => import("../components/DomainSection").then((module) => module.DomainSection),
  { loading: TabSkeleton },
);
const DomainSettings = dynamic(
  () => import("../components/DomainSettings").then((module) => module.DomainSettings),
  { loading: TabSkeleton },
);
const ProjectActions = dynamic(
  () => import("@/components/actions/ProjectActions").then((module) => module.ProjectActions),
  { loading: TabSkeleton },
);
const Deployments = dynamic(
  () => import("../components/Deployments").then((module) => module.Deployments),
  { loading: TabSkeleton },
);
const HealthTab = dynamic(
  () => import("../components/HealthTab").then((module) => module.HealthTab),
  { loading: TabSkeleton },
);
const MonitoringTab = dynamic(
  () => import("../components/MonitoringTab").then((module) => module.MonitoringTab),
  { loading: TabSkeleton },
);
const GitSettings = dynamic(
  () => import("../components/GitSettings").then((module) => module.GitSettings),
  { loading: GitSettingsSkeleton },
);
const IncomingWebhooks = dynamic(
  () => import("../components/IncomingWebhooks").then((module) => module.IncomingWebhooks),
  { loading: TabSkeleton },
);
const LogsSettings = dynamic(
  () => import("../components/LogsSettings").then((module) => module.LogsSettings),
  { loading: TabSkeleton },
);
const BackupSettings = dynamic(
  () => import("../components/BackupSettings").then((module) => module.BackupSettings),
  { loading: TabSkeleton },
);
const AdvancedSettings = dynamic(
  () => import("../components/AdvancedSettings").then((module) => module.AdvancedSettings),
  { loading: TabSkeleton },
);

function TabSkeleton() {
  const { t } = useI18n();
  return (
    <div className="space-y-3 rounded-2xl border border-border/50 bg-card p-5">
      <SkeletonBlock className="h-4 w-40 max-w-full" />
      <SkeletonList label={t.projects.stats.loading} count={4} />
    </div>
  );
}

const branchToEnvironmentName = (branch: string) =>
  branch
    .split(/[/-]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ") || branch;

const EnvironmentSwitcher = ({ disabled = false }: { disabled?: boolean }) => {
  const { projectData, environments, createEnvironment, activeTab } = useProjectSettings();
  const { t } = useI18n();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { showToast } = useToast();
  const [isOpen, setIsOpen] = useState(false);
  const [isAdding, setIsAdding] = useState(false);
  const [branches, setBranches] = useState<Array<{ name: string; sha?: string; protected?: boolean }>>([]);
  const [branchQuery, setBranchQuery] = useState("");
  const [loadingBranches, setLoadingBranches] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const [creatingBranch, setCreatingBranch] = useState<string | null>(null);
  const [manualMode, setManualMode] = useState(false);
  const [manualEnvironmentName, setManualEnvironmentName] = useState("");
  const [manualBranch, setManualBranch] = useState("");
  const [branchesLoadedForProject, setBranchesLoadedForProject] = useState<string | null>(null);
  const branchRequestId = useRef(0);

  const options =
    environments.length > 0
      ? environments
      : [
          {
            id: projectData.id,
            name: projectData.environmentName || t.projects.env.productionFallback,
            slug: projectData.environmentSlug || "production",
            type: projectData.environmentType || "production",
            gitBranch: projectData.gitBranch || "main",
            isApp: !!projectData.isApp,
            version: null,
          },
      ];

  const currentEnvironment =
    options.find((env) => env.id === projectData.id) ?? options[0];

  const existingBranches = useMemo(
    () => new Set(options.map((env) => env.gitBranch).filter(Boolean)),
    [options],
  );

  const visibleBranches = useMemo<Array<{ name: string; sha?: string; protected?: boolean }>>(() => {
    const query = branchQuery.trim().toLowerCase();

    return branches.filter((branchOption) =>
      query ? branchOption.name.toLowerCase().includes(query) : true,
    );
  }, [branchQuery, branches]);

  const closeMenus = useCallback(() => {
    branchRequestId.current += 1;
    setIsOpen(false);
    setIsAdding(false);
    setManualMode(false);
    setBranchQuery("");
    setManualEnvironmentName("");
    setManualBranch("");
    setCreatingBranch(null);
    setLoadingBranches(false);
  }, []);

  // ONE panel, two views. `isAdding` is a view of the open menu, not a second
  // menu — see the render below for why the two-popover version was wrong.
  const activateBranchCreator = useCallback((branchSeed?: string) => {
    setIsOpen(true);
    setIsAdding(true);
    setManualMode(false);
    setBranchQuery(branchSeed ?? "");
    setManualEnvironmentName("");
    setManualBranch("");
    setCreatingBranch(null);
  }, []);

  const openSwitcher = useCallback(() => {
    if (isOpen) {
      closeMenus();
      return;
    }

    setIsOpen(true);
    setIsAdding(false);
    setManualMode(false);
    setBranchQuery("");
    setManualEnvironmentName("");
    setManualBranch("");
    setCreatingBranch(null);
    setLoadingBranches(false);
  }, [closeMenus, isOpen]);

  // Clears the loaded-for marker instead of fetching here: the effect below owns
  // the one branch load, so refresh and first-open can never drift apart.
  //
  // It also FORCES `loadingBranches` back to false rather than refusing while it
  // is true. Refusing made this button a no-op in exactly the state the user
  // reaches for it: if a request was ever superseded, the spinner stayed true
  // forever, so the button was both disabled and early-returning, and a full page
  // reload was the only way out. Bumping the request id retires whatever is in
  // flight, so forcing the flag can't be overwritten by a stale response.
  const refreshBranches = useCallback(() => {
    branchRequestId.current += 1;
    setLoadingBranches(false);
    setBranchesLoadedForProject(null);
  }, []);

  /** Back out of the creator view to the environment list, same panel. */
  const closeBranchCreator = useCallback(() => {
    setIsAdding(false);
    setManualMode(false);
    setBranchQuery("");
    setManualEnvironmentName("");
    setManualBranch("");
    setCreatingBranch(null);
  }, []);

  useEffect(() => {
    const shouldCreateEnvironment = searchParams.get("createEnvironment") === "1";
    if (!projectData.id || !shouldCreateEnvironment) return;

    activateBranchCreator(searchParams.get("branch")?.trim() || undefined);
    router.replace(projectEnvironmentHref(projectData.id, activeTab));
  }, [activeTab, activateBranchCreator, projectData.id, router, searchParams]);

  useEffect(() => {
    setBranches([]);
    setBranchesLoadedForProject(null);
  }, [projectData.id]);

  useEffect(() => {
    if (!projectData.id || !isAdding || branchesLoadedForProject === projectData.id) return;

    const requestId = branchRequestId.current + 1;
    branchRequestId.current = requestId;
    setLoadingBranches(true);

    projectsApi
      .getBranches(projectData.id)
      .then((response) => {
        if (branchRequestId.current !== requestId) return;
        const data = Array.isArray(response.data)
          ? response.data
          : Array.isArray(response.data?.data)
            ? response.data.data
          : Array.isArray(response.branches)
            ? response.branches
            : [];
        setBranches(
          data.map((branchOption: any) =>
            typeof branchOption === "string"
              ? { name: branchOption }
              : {
                  name: branchOption.name,
                  sha: branchOption.sha,
                  protected: branchOption.protected,
                },
          ).filter((branchOption: { name?: string }) => branchOption.name),
        );
      })
      .catch((error) => {
        if (branchRequestId.current !== requestId) return;
        // The SERVER's reason, not `error.message`. For an `ApiError` that field is
        // `` `API ${status}: ${statusText}` ``, so a project with no repo connected
        // reported "API 400: Bad Request" while the body said exactly what to do.
        // Same extractor the create path next to this one already uses.
        const message = getApiErrorMessage(error, t.projects.env.failedLoadBranches);
        showToast(message, "error", t.projects.env.toastBranchesTitle);
      })
      .finally(() => {
        if (branchRequestId.current !== requestId) return;
        setBranchesLoadedForProject(projectData.id);
        setLoadingBranches(false);
      });

    // NO cleanup that retires this request. It used to bump `branchRequestId` on
    // every dep change, which made all three guards above fail — including the
    // `finally`, so `loadingBranches` was never set back to false. The panel then
    // showed a permanent spinner and `refreshBranches` (disabled while loading)
    // could not clear it, which is why only a page reload fixed it. The guards on
    // the response already prevent a stale write; retiring the request as well
    // only guaranteed nobody would ever settle the flag.
  }, [branchesLoadedForProject, isAdding, projectData.id, showToast, t]);

  if (!projectData.id) return null;

  const handleSwitch = (projectId: string) => {
    if (!projectId || projectId === projectData.id) return;
    closeMenus();
    router.push(projectEnvironmentHref(projectId, activeTab));
  };

  const handleAddBranch = async (selectedBranch: string) => {
    if (!selectedBranch || isCreating) return;

    const existing = options.find((env) => env.gitBranch === selectedBranch);
    if (existing) {
      handleSwitch(existing.id);
      return;
    }

    setCreatingBranch(selectedBranch);
    setIsCreating(true);

    try {
      const created = await createEnvironment({
        environmentName: branchToEnvironmentName(selectedBranch),
        environmentType: selectedBranch === "main" || selectedBranch === "master" ? "production" : "preview",
        gitBranch: selectedBranch,
        sourceMode: "branch",
      });
      if (created?.id) {
        closeMenus();
        // Straight into the wizard: a brand-new environment has nothing deployed,
        // so the project page would only offer to finish what this click started.
        router.push(environmentWizardHref(created));
      }
    } catch (error) {
      observeCaughtError(error, "dashboard/app/(dashboard)/projects/[id]/[[...slug]]/page");
      const message = environmentErrorMessage(error, t.projects.env.failedCreateEnvironment);
      showToast(message, "error", t.projects.env.toastEnvironmentTitle);
    } finally {
      setIsCreating(false);
      setCreatingBranch(null);
    }
  };

  const handleAddManual = async () => {
    const environmentName = manualEnvironmentName.trim();
    const customBranch = manualBranch.trim();

    if (!environmentName || isCreating) return;

    setIsCreating(true);

    try {
      const created = await createEnvironment({
        environmentName,
        environmentType: "development",
        gitBranch: customBranch || undefined,
        sourceMode: "manual",
      });
      if (created?.id) {
        closeMenus();
        router.push(environmentWizardHref(created));
      }
    } catch (error) {
      observeCaughtError(error, "dashboard/app/(dashboard)/projects/[id]/[[...slug]]/page");
      const message = environmentErrorMessage(error, t.projects.env.failedCreateEnvironment);
      showToast(message, "error", t.projects.env.toastEnvironmentTitle);
    } finally {
      setIsCreating(false);
    }
  };

  return (
    // ONE trigger, ONE panel. This used to be two buttons owning two separately
    // positioned panels — a pill that listed environments and a `+` that opened a
    // different dropdown to create one. They were mutually exclusive anyway, so
    // the split bought nothing and cost the obvious thing: "add an environment"
    // was a control you had to already know about, sitting outside the menu that
    // lists environments. Now the list IS the menu, and creating is a view of it.
    <DismissiblePopover
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) closeMenus();
      }}
      className="relative flex min-w-0 items-center"
    >
      <button
        type="button"
        onClick={openSwitcher}
        disabled={disabled}
        title={disabled ? "Apply or discard pending topology changes before switching environments." : undefined}
        className="inline-flex h-9 min-w-0 max-w-[260px] items-center gap-2 rounded-full border border-border/50 bg-card px-3 text-sm font-medium text-foreground transition-colors hover:bg-muted/40"
        aria-label={t.projects.env.switchAria}
        aria-expanded={isOpen}
        aria-haspopup="menu"
      >
        <span className="truncate">{currentEnvironment.name}</span>
        {currentEnvironment.isApp ? (
          currentEnvironment.version ? (
            <span className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
              <UiIcon name="tag" className="size-3" />
              <span className="truncate">{currentEnvironment.version}</span>
            </span>
          ) : null
        ) : (
          <span className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
            <UiIcon name="git-branch" className="size-3" />
            <span className="truncate">{currentEnvironment.gitBranch}</span>
          </span>
        )}
        <UiIcon name="chevron-down" className="size-4 shrink-0 text-muted-foreground" />
      </button>

      {isOpen && !isAdding && (
        <div
          className="absolute end-0 top-full z-40 mt-2 w-[340px] overflow-hidden rounded-lg border border-border/50 shadow-xl"
          style={{ backgroundColor: "var(--th-card-bg-solid, var(--card))" }}
        >
          <div className="max-h-[320px] overflow-y-auto p-1">
            {options.map((env) => {
              const active = env.id === projectData.id;
              // An environment that has never deployed. Derived with the app's ONE
              // status function rather than a local `!activeDeploymentId` check, so
              // "draft" means the same thing here as everywhere else — the
              // environment summary already carries the two fields it reads.
              const isDraft = getProjectStatus(env) === "draft";

              return (
                <button
                  key={env.id}
                  type="button"
                  onClick={() => handleSwitch(env.id)}
                  className="flex w-full items-center justify-between gap-3 rounded-md px-3 py-2 text-start transition-colors hover:bg-muted/50"
                >
                  <span className="min-w-0">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-foreground">{env.name}</span>
                      {isDraft && (
                        <span className="shrink-0 rounded-full border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                          {t.projects.status.draft}
                        </span>
                      )}
                    </span>
                    {env.isApp ? (
                      env.version ? (
                        <span className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
                          <UiIcon name="tag" className="size-3" />
                          <span className="truncate">{env.version}</span>
                        </span>
                      ) : null
                    ) : (
                      <span className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
                        <UiIcon name="git-branch" className="size-3" />
                        <span className="truncate">{env.gitBranch}</span>
                      </span>
                    )}
                  </span>
                  {active && <UiIcon name="check" className="size-4 shrink-0 text-primary" />}
                </button>
              );
            })}
          </div>
          <div className="border-t border-border/50 p-1">
            <button
              type="button"
              onClick={() => activateBranchCreator()}
              className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-start text-sm font-medium text-foreground transition-colors hover:bg-muted/50"
            >
              <UiIcon name="plus" className="size-4 text-muted-foreground" />
              {t.projects.env.newEnvironment}
            </button>
          </div>
        </div>
      )}

      {isOpen && isAdding && (
        <div
          className="absolute end-0 top-full z-40 mt-2 w-[340px] rounded-lg border border-border/50 p-2 shadow-xl"
          style={{ backgroundColor: "var(--th-card-bg-solid, var(--card))" }}
        >
          <div className="space-y-2">
            <div className="flex items-center gap-1 px-1">
              <button
                type="button"
                onClick={closeBranchCreator}
                className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
                aria-label={t.projects.env.backToEnvironments}
              >
                <UiIcon name="chevron-left" className="size-4" />
              </button>
              <span className="truncate text-sm font-medium text-foreground">
                {t.projects.env.newEnvironment}
              </span>
            </div>
            <div className="flex items-stretch gap-2">
              <input
                value={branchQuery}
                onChange={(event) => setBranchQuery(event.target.value)}
                placeholder={t.projects.env.searchBranches}
                className="min-w-0 flex-1 rounded-lg border border-border/50 bg-background px-3 py-2 text-sm outline-none transition-colors focus:border-primary/40"
              />
              <button
                type="button"
                onClick={refreshBranches}
                disabled={loadingBranches}
                className="inline-flex w-9 shrink-0 items-center justify-center rounded-lg border border-border/50 bg-background text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
                aria-label={t.projects.env.refreshBranches}
                title={t.projects.env.refreshBranches}
              >
                <UiIcon name="refresh" className={`size-4 ${loadingBranches ? "animate-spin" : ""}`} />
              </button>
            </div>
            <div className="max-h-[280px] overflow-y-auto">
              {loadingBranches && branches.length === 0 ? (
                <div className="flex h-24 items-center justify-center text-muted-foreground">
                  <UiIcon name="spinner" className="size-4 animate-spin" />
                </div>
              ) : visibleBranches.length > 0 ? (
                visibleBranches.map((branchOption) => {
                  const exists = existingBranches.has(branchOption.name);
                  const creating = creatingBranch === branchOption.name;

                  return (
                    <button
                      key={branchOption.name}
                      type="button"
                      onClick={() => handleAddBranch(branchOption.name)}
                      disabled={isCreating && !creating}
                      className="flex w-full items-center justify-between gap-3 rounded-md px-3 py-2 text-start transition-colors hover:bg-muted/50 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <UiIcon name="git-branch" className="size-4 shrink-0 text-muted-foreground" />
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-medium text-foreground">
                            {branchOption.name}
                          </span>
                          {branchOption.sha && (
                            <span className="text-xs text-muted-foreground">
                              {branchOption.sha.slice(0, 7)}
                            </span>
                          )}
                        </span>
                      </span>
                      {creating ? (
                        <UiIcon name="spinner" className="size-4 shrink-0 animate-spin text-primary" />
                      ) : exists ? (
                        <UiIcon name="check" className="size-4 shrink-0 text-primary" />
                      ) : (
                        <UiIcon name="plus" className="size-4 shrink-0 text-muted-foreground" />
                      )}
                    </button>
                  );
                })
              ) : (
                <div className="px-3 py-8 text-center text-sm text-muted-foreground">
                  {t.projects.env.noBranches}
                </div>
              )}
            </div>
            <div className="border-t border-border/50 pt-2">
              {manualMode ? (
                <div className="space-y-2">
                  <input
                    value={manualEnvironmentName}
                    onChange={(event) => setManualEnvironmentName(event.target.value)}
                    placeholder={t.projects.env.environmentName}
                    className="w-full rounded-lg border border-border/50 bg-background px-3 py-2 text-sm outline-none transition-colors focus:border-primary/40"
                  />
                  <input
                    value={manualBranch}
                    onChange={(event) => setManualBranch(event.target.value)}
                    placeholder={t.projects.env.branchLabel}
                    className="w-full rounded-lg border border-border/50 bg-background px-3 py-2 text-sm outline-none transition-colors focus:border-primary/40"
                  />
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setManualMode(false)}
                      className="rounded-md px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
                    >
                      {t.projects.env.cancel}
                    </button>
                    <button
                      type="button"
                      onClick={handleAddManual}
                      disabled={!manualEnvironmentName.trim() || isCreating}
                      className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {isCreating ? <UiIcon name="spinner" className="size-4 animate-spin" /> : <UiIcon name="plus" className="size-4" />}
                      {t.projects.env.create}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setManualMode(true)}
                  className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-start text-sm font-medium text-foreground transition-colors hover:bg-muted/50"
                >
                  <UiIcon name="file-plus" className="size-4 text-muted-foreground" />
                  {t.projects.env.manualEnvironment}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </DismissiblePopover>
  );
};

const ProjectSettingsContent = () => {
  const {
    projectData,
    setProjectData,
    projectNotFound,
    errorType,
    activeTab,
    activeTabGroup,
    tabs,
    id,
    // Read to tell the delete toast the truth: teardown drops THIS environment and
    // only retires the app row when it was the last one.
    environments,
    removeEnvironment,
  } = useProjectSettings();
  // Project shell waits for project info specifically (not analytics).
  // Analytics is per-card now; the page-level gate is about whether we
  // know enough about the project to even render its tabs.
  const {
    isLoading: isLoadingProjectInfo,
    isRefreshing: isRetryingProjectInfo,
    error: projectInfoError,
  } = useProjectInfo(id);
  const [topologyHasPending, setTopologyHasPending] = useState(false);
  const [retryDeletionFor, setRetryDeletionFor] = useState<string | null>(null);
  const [unconfirmedDeletionFor, setUnconfirmedDeletionFor] = useState<string | null>(null);

  const { t } = useI18n();
  const { showToast } = useToast();
  const { showModal, hideModal } = useModal();
  const router = useRouter();
  const viewedProjectId = useRef<string | null>(null);
  const finishedDeletions = useRef(new Set<string>());

  useEffect(() => {
    viewedProjectId.current = id;
    setUnconfirmedDeletionFor(null);
    setRetryDeletionFor(null);
    return () => {
      viewedProjectId.current = null;
    };
  }, [id]);

  const finishEnvironmentDeletion = useCallback(
    (deletedId: string) => {
      // The DELETE response and the completion poll can settle together.
      if (finishedDeletions.current.has(deletedId)) return;
      finishedDeletions.current.add(deletedId);
      const projectPath = projectEnvironmentHref(deletedId);
      const pathname = window.location.pathname;
      // A background deletion still invalidates its caches, but only owns
      // navigation while its resource is being viewed. Check the URL too:
      // navigation can begin before Next unmounts or replaces this page.
      if (
        viewedProjectId.current === deletedId &&
        (pathname === projectPath || pathname.startsWith(`${projectPath}/`))
      ) {
        const nextEnvironment = firstProjectEnvironment(
          removeProjectEnvironment(environments, deletedId),
        );
        // Navigate before invalidation so the deleted id's expected 404 does
        // not compete with the surviving environment's route.
        router.replace(
          nextEnvironment ? projectEnvironmentHref(nextEnvironment.id, activeTab) : "/",
        );
      }
      removeEnvironment(deletedId);
      invalidateSidebarNavCounts();
    },
    [activeTab, environments, removeEnvironment, router],
  );

  // Keep the delete state honest: while this project reads as "deleting"
  // (server flag or optimistic), poll for completion so a finished teardown
  // (row gone) navigates away instead of leaving a stale "Deleting" page open.
  // Read-only — never overwrites the in-flight optimistic state.
  const isDeleting = projectData.id === id && getProjectStatus(projectData) === "deleting";
  useEffect(() => {
    if (!id || !isDeleting || finishedDeletions.current.has(id)) return;
    let active = true;
    let inFlight = false;
    const iv = setInterval(async () => {
      if (!active || inFlight || finishedDeletions.current.has(id)) return;
      inFlight = true;
      try {
        const response = await projectsApi.getInfo(id);
        if (active && response.project && (response.project.deletionInProgress || unconfirmedDeletionFor === id)) {
          setProjectData((prev) =>
            prev.id === id
              ? {
                  ...prev,
                  deletedAt: response.project.deletedAt ?? null,
                  deletionInProgress: response.project.deletionInProgress ?? false,
                  lifecycleOperation: response.project.lifecycleOperation ?? null,
                }
              : prev,
          );
          setUnconfirmedDeletionFor(prev => prev === id ? null : prev);
        }
      } catch (err) {
        observeCaughtError(err, "dashboard/app/(dashboard)/projects/[id]/[[...slug]]/page");
        if (!active || finishedDeletions.current.has(id)) return;
        if (err instanceof ApiError && err.status === 404) {
          active = false;
          clearInterval(iv);
          showToast(t.projects.delete.alreadyDeleted, "success");
          finishEnvironmentDeletion(id);
        }
      } finally {
        inFlight = false;
      }
    }, 3000);
    return () => {
      active = false;
      clearInterval(iv);
    };
  }, [
    finishEnvironmentDeletion,
    id,
    isDeleting,
    setProjectData,
    showToast,
    t.projects.delete.alreadyDeleted,
    unconfirmedDeletionFor,
  ]);

  const handleDeleteProject = async (options: RemoveProjectInput = {}) => {
    const deletedId = projectData.id;
    setUnconfirmedDeletionFor(prev => prev === deletedId ? null : prev);
    const setDeletionState = (deletedAt: string | null) => {
      setProjectData((prev) =>
        prev.id === deletedId
          ? {
              ...prev,
              deletedAt,
              ...(deletedAt ? { lifecycleOperation: null } : {}),
            }
          : prev,
      );
    };
    const refreshDeletionState = async () => {
      try {
        const response = await projectsApi.getInfo(deletedId);
        const current = response.project;
        if (current)
          setProjectData((prev) =>
            prev.id === deletedId
              ? {
                  ...prev,
                  deletedAt: current.deletedAt ?? null,
                  deletionInProgress: current.deletionInProgress ?? false,
                  lifecycleOperation: current.lifecycleOperation ?? null,
                }
              : prev,
          );
        if (current?.deletionInProgress && current.lifecycleOperation?.status === "running") return "running";
        if (current) return "found";
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          finishEnvironmentDeletion(deletedId);
          return "deleted";
        }
        observeCaughtError(error, "dashboard/project-deletion-refresh");
      }
      if (viewedProjectId.current === deletedId) setUnconfirmedDeletionFor(deletedId);
      return "unknown";
    };
    // Optimistic - immediately show "Deleting" status
    setDeletionState(new Date().toISOString());

    try {
      const response = await projectsApi.delete(deletedId, options);
      // 200: full success. 207 (partial success — row deleted but some
      // external cleanup failed) lands here too because ApiClient only
      // throws on >=400. Surface it as a warning toast and STILL leave
      // the project page so the user doesn't dwell on a half-deleted
      // resource.
      if (response.ok) {
        // Enforced delete: the server was unreachable, so its resources were
        // recorded for GC and will be reclaimed once it's back.
        const orphanCount = Array.isArray(response.orphaned) ? response.orphaned.length : 0;
        if (orphanCount > 0) {
          showToast(
            interpolate(t.projects.delete.orphanCleanup, { count: String(orphanCount) }),
            "success",
            t.projects.delete.orphanCleanupTitle,
          );
        } else {
          // Which sentence is true depends on what the server actually does:
          // teardown drops THIS environment and soft-deletes the app row only once
          // its last environment is gone. Reading it off the environment list is
          // therefore accurate, where the old `deleteApp` flag was a promise nothing
          // implemented.
          const wasLastEnvironment = (environments?.length ?? 1) <= 1;
          showToast(
            wasLastEnvironment
              ? t.projects.delete.successProject
              : t.projects.delete.successEnvironment,
            "success",
          );
        }
        // Projects this app was linked into: they keep running, but their live
        // container still holds the connection value until they redeploy.
        const unlinkedNames = [
          ...new Set(
            (Array.isArray(response.unlinked) ? response.unlinked : []).map(
              (u: { projectName?: string; projectId?: string }) => u.projectName ?? u.projectId,
            ),
          ),
        ].filter(Boolean);
        if (unlinkedNames.length > 0) {
          showToast(
            interpolate(t.projects.delete.unlinked, { projects: unlinkedNames.join(", ") }),
            "success",
            t.projects.delete.unlinkedTitle,
          );
        }
        finishEnvironmentDeletion(deletedId);
        return;
      }
      // 207: rowDeleted=true but unrecoverable steps surfaced. Toast as
      // "success" because the row IS gone — the warning content lives in
      // the title + body. router.push so the user doesn't see a ghost.
      if (Array.isArray(response.unrecoverable) && response.unrecoverable.length > 0) {
        errorDiagnostics.warn("dashboard/app/(dashboard)/projects/[id]/[[...slug]]/page", "[delete-project] partial cleanup", response.unrecoverable);
        showToast(
          interpolate(t.projects.delete.partialCleanup, {
            count: String(response.unrecoverable.length),
          }),
          "success",
          t.projects.delete.partialCleanupTitle,
        );
        finishEnvironmentDeletion(deletedId);
        return;
      }
      // Defensive: 2xx with ok=false but no unrecoverable list. Treat as failure.
      const deletionState = await refreshDeletionState();
      if (deletionState === "deleted") return;
      if (deletionState === "found") setDeletionState(null);
      showToast(
        response.message || response.error || t.projects.delete.failed,
        "error",
        t.projects.delete.failed,
      );
    } catch (err) {
      // A 404 means another request/tab completed the deletion successfully.
      // Run the same state/cache/navigation transition as every other success.
      if (err instanceof ApiError && err.status === 404) {
        showToast(t.projects.delete.alreadyDeleted, "success");
        finishEnvironmentDeletion(deletedId);
        return;
      }

      // Actual failure: the project still exists, so undo the optimistic status.
      const deletionState = await refreshDeletionState();
      if (deletionState === "deleted") return;
      if (deletionState === "found") setDeletionState(null);

      // A client/proxy timeout can precede a long provider operation's acknowledgement.
      // The confirmed running operation is already visible and polled for completion.
      if (deletionState === "running") return;
      if (err instanceof ApiError && err.status === 409) {
        const body = (err.body ?? {}) as {
          code?: string;
          error?: string;
          message?: string;
          active?: Record<string, unknown>;
          canForceOrphan?: boolean;
          unrecoverable?: Array<{ step: string; error?: string }>;
        };
        // Graceful gate hit — there's active work (an in-flight deployment,
        // backup, or restore). The user already confirmed by typing the project
        // name, so escalate to a force teardown: the backend cancels the
        // in-flight work, waits for it to quiesce, then tears down and deletes.
        // Guard on `!force` so a forced call that somehow still reports active
        // work can't loop.
        if (body.code === "PROJECT_HAS_ACTIVE_WORK") {
          if (!options.force) {
            showToast(t.projects.delete.cancellingActiveWork, "success", t.projects.delete.cleaningUpTitle);
            void handleDeleteProject({ ...options, force: true });
            return;
          }
          showToast(
            body.error ?? t.projects.delete.hasActiveWork,
            "error",
            t.projects.delete.cannotDeleteTitle,
          );
          return;
        }
        if (body.code === "PROJECT_DELETION_IN_PROGRESS") {
          showToast(
            t.projects.delete.deletionInProgress,
            "error",
            t.projects.delete.deletionInProgressTitle,
          );
          return;
        }
        // Teardown ran but couldn't complete (row not deleted). Only happens
        // now when the server is REACHABLE but a destroy kept failing —
        // `canForceOrphan` lets the user drop the row anyway and let GC reclaim
        // the leaked resources later.
        const reasons = [
          ...new Set((body.unrecoverable ?? []).map((u) => u.error?.trim() || u.step)),
        ].join(" · ");
        errorDiagnostics.error("dashboard/app/(dashboard)/projects/[id]/[[...slug]]/page", "[delete-project] teardown failed", body.unrecoverable, err);
        // The source teardown couldn't complete. Rather than a jarring
        // window.confirm (or silently reverting to a plain "Draft"), surface a
        // themed module offering the storage-only delete (forceOrphan) — atomic
        // delete stays the default; this is the explicit bypass.
        if (body.canForceOrphan) {
          let modalId = "";
          modalId = showModal({
            maxWidth: "480px",
            customContent: (
              <div className="p-6 space-y-5">
                <div className="flex items-start gap-3">
                  <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-danger-bg text-danger">
                    <UiIcon name="trash" className="size-4" />
                  </div>
                  <div className="min-w-0">
                    <h3 className="text-base font-semibold text-foreground">
                      {t.projects.delete.forceModalTitle}
                    </h3>
                    <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
                      {t.projects.delete.forceModalBody}
                    </p>
                    {reasons && (
                      <p className="mt-2 text-xs text-muted-foreground/70">{reasons}</p>
                    )}
                  </div>
                </div>
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => hideModal(modalId)}
                    className="inline-flex h-9 items-center rounded-xl px-4 text-sm font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
                  >
                    {t.projects.delete.forceModalCancel}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      hideModal(modalId);
                      void handleDeleteProject({ ...options, forceOrphan: true });
                    }}
                    className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-danger-solid px-4 text-sm font-medium text-white transition-colors hover:bg-danger-solid/90"
                  >
                    <UiIcon name="trash" className="size-3.5" />
                    {t.projects.delete.forceModalConfirm}
                  </button>
                </div>
              </div>
            ),
          });
          return;
        }
        showToast(
          reasons
            ? interpolate(t.projects.delete.teardownFailedAt, { reasons })
            : body.message || body.error || t.projects.delete.teardownFailed,
          "error",
          t.projects.delete.cleanupFailedTitle,
        );
        return;
      }

      showToast(getApiErrorMessage(err, t.projects.delete.failed), "error", t.projects.delete.failed);
    }
  };


  const renderTabContent = () => {
    switch (activeTab) {
      case "topology":
        return (
          <ProjectTopologyPage
            key={id}
            environmentControl={projectData.providerImport ? null : <EnvironmentSwitcher disabled={topologyHasPending} />}
            onPendingChange={setTopologyHasPending}
          />
        );
      case "services":
        return <ServicesTab />;
      case "routing":
      case "access":
      case "edge-pages":
      case "proxy":
        return <DomainSection section={activeTab} />;
      case "domains":
        return <DomainSettings />;
      case "actions":
        return <ProjectActions projectId={id} />;
      case "deployments":
        return <Deployments />;
      case "health":
        return <HealthTab />;
      case "monitoring":
        return <MonitoringTab />;
      case "source":
      case "git":
        return <GitSettings />;
      case "webhooks":
        return <IncomingWebhooks />;
      case "logs":
        return <LogsSettings />;
      case "backup":
        return <BackupSettings />;
      case "advanced":
        return <AdvancedSettings onDeleteProject={handleDeleteProject} />;
      case "overview":
      default:
        return <>
          {projectData?.managedMailServiceId && !projectData.deletedAt && !projectData.deletionInProgress &&
            <DedicatedMailAppStatus projectId={id} serviceId={projectData.managedMailServiceId} />}
          <OverviewTab />
        </>;
    }
  };

  if (projectNotFound) {
    return <ErrorState type={errorType || "project-not-found"} />;
  }

  // `projectData` (context state) is re-seeded from the fetch one tick AFTER
  // isLoadingProjectInfo flips false (via an effect in the provider). During
  // that lag it's still the empty seed (id: "") whose derived status is
  // "draft" — rendering it would flash the DraftProjectView for a frame before
  // the real project lands. Treat "data hasn't caught up to this id yet" as
  // still-loading. The `!projectInfoError` guard avoids an infinite skeleton
  // when the fetch genuinely failed (non-404) and the seed will never arrive.
  const projectDataReady = projectData.id === id;
  // Keep the error and its actions visible during a retry. The shared reader
  // retains the failure until a new response arrives, then seeds the project.
  if (projectInfoError && projectInfoError !== PROJECT_INFO_NOT_FOUND && !projectDataReady) {
    return (
      <ErrorState
        type="load-failed"
        error={{ details: projectInfoError }}
        retrying={isRetryingProjectInfo}
        onRetry={() => retryProjectRequests(id)}
      />
    );
  }
  if (isLoadingProjectInfo || (!projectDataReady && !projectInfoError)) {
    // Mirror the post-load shell (header + two-column grid) so the
    // page doesn't jump when data lands. The right column gets its
    // own placeholder card to reserve the 340px track.
    return (
      <PageContainer>
        <div className="mb-6">
          <div className="flex items-center space-x-2 rtl:space-x-reverse text-sm text-muted-foreground mb-2">
            <div className="h-3 w-20 bg-muted/60 rounded animate-pulse" />
            <span>/</span>
            <div className="h-3 w-32 bg-muted/60 rounded animate-pulse" />
          </div>
          <div className="flex items-center justify-between gap-4">
            <div className="h-7 w-40 bg-muted rounded animate-pulse" />
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-[1fr_340px] gap-6">
          {/* ── LEFT COLUMN skeleton ── */}
          <div className="space-y-5 min-w-0">
            <div className="bg-card rounded-2xl border border-border/50 p-6 animate-pulse">
              <div className="h-5 w-48 bg-muted rounded-lg mb-2" />
              <div className="h-4 w-32 bg-muted/60 rounded-lg" />
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {[1, 2, 3].map((i) => (
                <div
                  key={i}
                  className="bg-card rounded-2xl border border-border/50 p-5 animate-pulse"
                >
                  <div className="h-3 w-20 bg-muted rounded mb-4" />
                  <div className="space-y-3">
                    {[1, 2, 3, 4].map((j) => (
                      <div key={j} className="flex justify-between">
                        <div className="h-3 w-16 bg-muted/60 rounded" />
                        <div className="h-3 w-24 bg-muted/60 rounded" />
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* ── RIGHT COLUMN skeleton ── */}
          <div className="hidden lg:block">
            <div className="space-y-4 lg:sticky lg:top-6 lg:self-start">
              <div className="bg-card rounded-2xl border border-border/50 p-5 animate-pulse">
                <div className="h-3 w-16 bg-muted/60 rounded mb-3" />
                <div className="h-5 w-40 bg-muted rounded" />
              </div>
              <div className="bg-card rounded-2xl border border-border/50 p-3 space-y-1 animate-pulse">
                {[1, 2, 3, 4, 5, 6, 7, 8].map((i) => (
                  <div key={i} className="h-9 w-full bg-muted/40 rounded-lg" />
                ))}
              </div>
            </div>
          </div>
        </div>
      </PageContainer>
    );
  }
  // Draft / never-successfully-deployed projects (no active deployment)
  // get a focused screen instead of the analytics dashboard, which would
  // otherwise render empty. In-flight first builds (queued/building/
  // deploying) and live projects fall through to the normal layout.
  const status = getProjectStatus(projectData);
  const cleanupFailure =
    projectData.lifecycleOperation?.kind === "delete" && projectData.lifecycleOperation.status === "failed" ? projectData.lifecycleOperation : null;
  const runningCleanup = projectData.lifecycleOperation?.kind === "delete" && projectData.lifecycleOperation.status === "running" ? projectData.lifecycleOperation : null;
  const recentlyChecked = runningCleanup?.checkedAt && Date.now() - Date.parse(runningCleanup.checkedAt) < 120_000;
  const canRetryCleanup = !!cleanupFailure || unconfirmedDeletionFor === id ||
    (!projectData.deletedAt && !recentlyChecked);
  const deletionNotice = projectData.deletionInProgress || unconfirmedDeletionFor === id ? (
    <>
      <div
        role={cleanupFailure ? "alert" : "status"}
        className={`mb-6 flex flex-wrap items-center justify-between gap-4 rounded-2xl p-5 text-sm ${cleanupFailure ? "bg-danger-bg" : "bg-card"}`}
      >
        <div className="min-w-0 flex-1 space-y-1">
          <p className={`flex items-center gap-2 font-medium ${cleanupFailure ? "text-danger" : "text-foreground"}`}>
            {runningCleanup && recentlyChecked && <UiIcon name="spinner" aria-hidden="true" className="size-4 motion-safe:animate-spin" />}
            {cleanupFailure
              ? t.projects.delete.cleanupFailedTitle
              : t.projects.delete.deletionInProgressTitle}
          </p>
          <p className="text-muted-foreground">{runningCleanup?.progress ?? t.projects.delete.cleanupPending}</p>
          {cleanupFailure?.error && (
            <p className="break-words text-danger">{cleanupFailure.error}</p>
          )}
        </div>
        {canRetryCleanup && <Button
          variant="secondary"
          onClick={() => setRetryDeletionFor(id)}
        >
          {t.projects.delete.retryCleanup}
        </Button>}
      </div>
      <DeletionModal
        isOpen={retryDeletionFor === id}
        onClose={() => setRetryDeletionFor(null)}
        projectId={id}
        projectName={projectData.name}
        managedProvider={managedReleaseTarget(projectData)}
        awsCompose={projectData.awsRelease?.compose}
        selfHosted={projectData.deployTarget !== "cloud"}
        onConfirm={(options) => {
          setRetryDeletionFor(null);
          void handleDeleteProject(options);
        }}
      />
    </>
  ) : null;
  const isNeverDeployed =
    ["draft", "failed", "cancelled"].includes(status) ||
    // A draft mid-delete: the optimistic `deletedAt` masks the draft status
    // as "deleting". Keep the focused draft screen (its own delete spinner
    // handles the pending state) instead of flipping to the analytics
    // dashboard for the duration of the teardown. A never-deployed project
    // has no activeDeploymentId — that's the discriminator vs. a live delete.
    (projectData.deletionInProgress && !projectData.activeDeploymentId) ||
    (status === "deleting" && !projectData.activeDeploymentId);
  // A Webmail App owns its login route as soon as its catalog draft exists.
  const webmailDomains = projectData.isApp && projectData.appTemplateId === "webmail" && activeTab === "domains" && !projectData.deletionInProgress && !projectData.deletedAt;
  const managedMailApp = projectData.managedMailServiceId && !projectData.deletedAt && !projectData.deletionInProgress && !deletionNotice;
  if (isNeverDeployed && !managedMailApp && !webmailDomains && activeTab !== "topology" && activeTab !== "actions") {
    return (
      <PageContainer className="@container/project-draft">
        {deletionNotice}
        <DraftProjectView onDeleteProject={handleDeleteProject} />
      </PageContainer>
    );
  }

  return (
    <PageContainer
      outerClassName={activeTab === "topology" ? "flex min-h-full flex-col" : undefined}
      className={activeTab === "topology" ? "flex w-full flex-1 flex-col" : undefined}
    >
      {/* Compact Header */}
      <div className="mb-6">
        <div className="flex items-center space-x-2 rtl:space-x-reverse text-sm text-muted-foreground mb-2">
          <Link href="/" className="hover:text-foreground transition-colors font-medium">
            {t.projects.detail.breadcrumbDashboard}
          </Link>
          <span>/</span>
          <Link
            href={projectEnvironmentHref(projectData.id || "projectId", "overview")}
            className="hover:text-foreground transition-colors font-medium"
          >
            {projectData.name || t.projects.detail.projectFallback}
          </Link>
          {activeTab !== "overview" && (
            <>
              <span>/</span>
              <span className="text-foreground font-medium">
                {tabs.find((tab) => tab.id === activeTabGroup)?.label}
              </span>
            </>
          )}
        </div>

        {/* Keep environment controls from squeezing the heading on phones. */}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          <div className="min-w-0">
            <h1 className="text-2xl font-semibold text-foreground truncate">
              {tabs.find((tab) => tab.id === activeTabGroup)?.label || t.projects.detail.overviewFallback}
            </h1>
          </div>

          <div className="flex items-center gap-2">
            {projectData.providerImport
              ? <ProviderSync key={id} link={projectData.providerImport} />
              : <EnvironmentSwitcher disabled={topologyHasPending} />}
            {/* Shared definition — the same ⋮ the Apps page header carries. */}
            <HelpMenu />
          </div>
        </div>
      </div>

      {/* Content */}
      {deletionNotice}
      <div className={`grid grid-cols-1 lg:grid-cols-[1fr_340px] gap-6 ${activeTab === "topology" ? "flex-1 lg:flex-none" : ""}`}>
        {/* ── LEFT COLUMN ── */}
        <div className={`min-w-0 ${activeTab === "topology" ? "flex flex-col gap-6" : "space-y-6"}`}>
          <ProjectMobileTabs />
          <ProjectTabSections />
          {renderTabContent()}
        </div>

        {/* ── RIGHT COLUMN ── */}
        <div className="hidden lg:block">
          <ProjectSidebar />
        </div>
      </div>
    </PageContainer>
  );
};

export default ProjectSettingsContent;
