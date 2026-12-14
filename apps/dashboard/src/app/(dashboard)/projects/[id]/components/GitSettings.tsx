import { projectEnvironmentHref } from "@/context/project-environments";
import Link from "next/link";
import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { Icon as UiIcon, type IconName } from "@repo/ui/icons";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { PullRequestPreviews } from "@/components/project-settings/DeploymentAutomation";
import { useProjectSettings } from "@/context/ProjectSettingsContext";
import { useGit } from "@/context/GitContext";
import { DEFAULT_GIT_PROVIDER, gitProviderDefinition, hasProjectRepository } from "@repo/core";
import type { RepositorySummary } from "@/lib/git-types";
import { useToast } from "@/context/ToastContext";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { formatDate } from "@/utils/date";
import { projectsApi } from "@/lib/api";
import { invalidateProjectCaches } from "@/hooks/useProjectEndpoints";
import { getApiErrorMessage } from "@/lib/api/client";
import { Modal } from "@/components/ui/Modal";
import { Toggle } from "@/components/project-settings/ServerSideSwitch";
import { GitHubChecksSettings } from "@/components/project-settings/GitHubChecksSettings";
import { InstanceMoveLink } from "@/components/instance/InstanceMoveLink";
import { usePlatform } from "@/context/PlatformContext";
import { GitProviderSelect } from "@/components/git/GitProviderSelect";
import { RepositoryList } from "../../../library/components/RepositoryList";
import { AppSource } from "./AppSource";
import { GitSettingsSkeleton } from "./GitSettingsSkeleton";
import { DeploymentBranchSettings } from "./DeploymentBranchSettings";
import { ReleaseImageSourceSettings } from "./ReleaseImageSourceSettings";
import {
  canConfigureReleaseImageSource,
  usesReleaseImageSourceSettings,
} from "@/lib/release-image-source";

export const GitSettings = () => {
  const { id, projectData } = useProjectSettings();
  const { t } = useI18n();
  const [sourceOverride, setSourceOverride] = useState<"image" | "git" | null>(null);

  useEffect(() => {
    setSourceOverride(null);
  }, [projectData.id]);

  // Catalog apps retain their purpose-built update surface even when their
  // catalog source happens to be a release image. Non-app image projects have
  // no Git clone/branch at all, so route them to the source editor before the
  // Git component mounts and starts any disconnected Git requests.
  if (projectData.isApp) {
    if (projectData.appTemplateId === "openship") {
      return (
        <div className="rounded-2xl border border-border/50 bg-card p-5">
          <p className="text-sm leading-relaxed text-muted-foreground">
            {t.projectSettings.appSource.cliManaged}
          </p>
        </div>
      );
    }
    return <AppSource />;
  }

  const usesImage = usesReleaseImageSourceSettings(projectData);
  const canUseReleaseImage = canConfigureReleaseImageSource(projectData);

  if (sourceOverride === "image" || (usesImage && sourceOverride !== "git")) {
    return (
      <ReleaseImageSourceSettings
        onCancel={!usesImage ? () => setSourceOverride(null) : undefined}
        onSwitchToGit={usesImage ? () => setSourceOverride("git") : undefined}
      />
    );
  }

  return (
    <GitProjectSettings
      key={id}
      onUseReleaseImage={
        canUseReleaseImage && !usesImage ? () => setSourceOverride("image") : undefined
      }
      replacingReleaseImage={usesImage && sourceOverride === "git"}
      onCancelSourceSwitch={() => setSourceOverride(null)}
    />
  );
};

function GitProjectSettings({
  onUseReleaseImage,
  replacingReleaseImage,
  onCancelSourceSwitch,
}: {
  onUseReleaseImage?: () => void;
  replacingReleaseImage?: boolean;
  onCancelSourceSwitch: () => void;
}) {
  const { t } = useI18n();
  const copy = t.projectSettings.releaseImageSource;

  return (
    <div className="space-y-5">
      {replacingReleaseImage && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-warning-border bg-warning-bg px-5 py-4">
          <div>
            <p className="text-sm font-semibold text-foreground">{copy.switchToGit.title}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">{copy.switchToGit.description}</p>
          </div>
          <button
            type="button"
            onClick={onCancelSourceSwitch}
            className="rounded-lg border border-border/60 bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted/50"
          >
            {copy.switchToGit.back}
          </button>
        </div>
      )}
      <GitProjectSettingsBody onUseReleaseImage={onUseReleaseImage} />
      <ProjectPreviewSettings />
    </div>
  );
}

const GitProjectSettingsBody = ({ onUseReleaseImage }: { onUseReleaseImage?: () => void }) => {
  const { gitData, refreshGit, id, projectData, updateProjectData, servicesData } = useProjectSettings();
  const git = useGit(hasProjectRepository(projectData) ? projectData.gitProvider ?? DEFAULT_GIT_PROVIDER : undefined);
  const { showToast } = useToast();
  const { t } = useI18n();
  const { selfHosted } = usePlatform();
  const [isLinking, setIsLinking] = useState(false);
  const [showPicker, setShowPicker] = useState(false);
  const [togglingAuto, setTogglingAuto] = useState(false);
  const [savingChecks, setSavingChecks] = useState(false);
  const [savingBuildPolicy, setSavingBuildPolicy] = useState(false);
  const saveBuildPolicy = async () => {
    const autoDeployCancelBuilds = !projectData.autoDeployCancelBuilds;
    setSavingBuildPolicy(true);
    try {
      await projectsApi.setOptions(id, { autoDeployCancelBuilds });
      updateProjectData({ autoDeployCancelBuilds });
      invalidateProjectCaches(id);
    } catch (error) {
      showToast(getApiErrorMessage(error, t.projectSettings.git.buildQueue.saveFailed), "error");
    } finally {
      setSavingBuildPolicy(false);
    }
  };
  const saveChecks = async (githubChecks: import("@repo/core").GitHubDeploymentChecks) => {
    setSavingChecks(true);
    try {
      await projectsApi.setOptions(id, { githubChecks });
      updateProjectData({ githubChecks });
      invalidateProjectCaches(id);
      await refreshGit();
    } catch (error) {
      showToast(getApiErrorMessage(error, t.projectSettings.deploymentChecks.saveFailed), "error");
    } finally {
      setSavingChecks(false);
    }
  };
  const hasRefreshed = useRef(false);

  // Auto-deploy on push: one toggle → the API registers/removes the GitHub repo
  // webhook at this instance's public URL (repo strategy), or just flips the flag
  // for the GitHub App (cloud). No domain choice — the webhook gate is the
  // endpoint. Disabled when there's no public endpoint to receive pushes.
  const toggleAutoDeploy = async () => {
    setTogglingAuto(true);
    try {
      const res = await projectsApi.setAutoDeploy(id, !gitData.autoDeployEnabled);
      if (res.success) {
        await refreshGit();
        // The Overview renders this state from /info, so refreshing only the
        // Source tab's slice would leave it showing the pre-toggle value.
        invalidateProjectCaches(id);
      } else {
        showToast(res.error || t.projectSettings.git.toast.autoDeployFailed, "error");
      }
    } catch (err) {
      showToast(getApiErrorMessage(err, t.projectSettings.git.toast.autoDeployFailed), "error");
    } finally {
      setTogglingAuto(false);
    }
  };

  /* ── Per-project clone-token override ─────────────────────────── */
  const [cloneToken, setCloneToken] = useState<{ hasToken: boolean; setAt: string | null } | null>(
    null,
  );
  const [cloneTokenLoading, setCloneTokenLoading] = useState(false);
  const [cloneTokenInput, setCloneTokenInput] = useState("");
  const [showCloneToken, setShowCloneToken] = useState(false);
  const [editingCloneToken, setEditingCloneToken] = useState(false);
  const [savingCloneToken, setSavingCloneToken] = useState(false);

  const refreshCloneToken = useCallback(async () => {
    if (!id || !git.cloneCommand) return;
    setCloneTokenLoading(true);
    try {
      const res = await projectsApi.getCloneToken(id);
      setCloneToken(res);
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/projects/[id]/components/GitSettings");
      setCloneToken({ hasToken: false, setAt: null });
    } finally {
      setCloneTokenLoading(false);
    }
  }, [id, !!git.cloneCommand]);

  useEffect(() => {
    void refreshCloneToken();
  }, [refreshCloneToken]);

  const saveCloneToken = async () => {
    const trimmed = cloneTokenInput.trim();
    if (!trimmed) {
      showToast(
        t.projectSettings.git.toast.pasteToken,
        "error",
        t.projectSettings.git.toast.cloneTokenTitle,
      );
      return;
    }
    setSavingCloneToken(true);
    try {
      const res = await projectsApi.updateCloneToken(id, { token: trimmed });
      setCloneToken(res);
      setCloneTokenInput("");
      setEditingCloneToken(false);
      showToast(
        t.projectSettings.git.toast.tokenSaved,
        "success",
        t.projectSettings.git.toast.cloneTokenTitle,
      );
    } catch (error) {
      showToast(
        getApiErrorMessage(error, t.projectSettings.git.toast.tokenSaveFailed),
        "error",
        t.projectSettings.git.toast.cloneTokenTitle,
      );
    } finally {
      setSavingCloneToken(false);
    }
  };

  const clearCloneToken = async () => {
    setSavingCloneToken(true);
    try {
      const res = await projectsApi.updateCloneToken(id, { token: null });
      setCloneToken(res);
      setCloneTokenInput("");
      setEditingCloneToken(false);
      showToast(
        t.projectSettings.git.toast.tokenCleared,
        "success",
        t.projectSettings.git.toast.cloneTokenTitle,
      );
    } catch (error) {
      showToast(
        getApiErrorMessage(error, t.projectSettings.git.toast.tokenClearFailed),
        "error",
        t.projectSettings.git.toast.cloneTokenTitle,
      );
    } finally {
      setSavingCloneToken(false);
    }
  };

  useEffect(() => {
    if (!hasRefreshed.current) {
      hasRefreshed.current = true;
      refreshGit();
    }
  }, [refreshGit]);

  if (gitData.isLoading) {
    // Mirror the real SectionCard layout below (header → repository sub-card with
    // its inline auto-deploy toggle → rollback grid → recent commits) so the page
    // doesn't reflow when data lands.
    return <GitSettingsSkeleton />;
  }

  if (!gitData.repository) {
    const handleLinkRepo = async (ownerLogin: string, repo: RepositorySummary) => {
      setIsLinking(true);
      try {
        const result = await projectsApi.linkRepo(id, { provider: git.definition.id, owner: ownerLogin, repo: repo.name });
        if (result.success) {
          showToast(
            interpolate(t.projectSettings.git.toast.linked, { repo: `${ownerLogin}/${repo.name}` }),
            "success",
          );
          setShowPicker(false);
          await refreshGit();
          // Linking also sets the repo + autoDeploy on the project row itself,
          // which the Overview reads from /info — same reason as the toggle above.
          invalidateProjectCaches(id);
        } else if (result.install_url) {
          showToast(result.error || t.projectSettings.git.toast.appNotInstalled, "error");
          setShowPicker(false);
          window.open(result.install_url, "_blank", "noopener,noreferrer");
        } else {
          showToast(result.error || t.projectSettings.git.toast.linkFailed, "error");
        }
      } catch (error) {
        showToast(getApiErrorMessage(error, t.projectSettings.git.toast.linkFailed), "error");
      } finally {
        setIsLinking(false);
      }
    };

    // Connect the selected provider before linking a repository.
    if (!git.connected && !git.loading) {
      return (
        <div className="rounded-2xl border border-border/50 bg-card p-8 text-center">
          <GitProviderSelect />
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-muted/40">
            <UiIcon name={git.icon} className="size-6 text-muted-foreground/50" />
          </div>
          <h3 className="mt-4 text-base font-semibold text-foreground">
            {interpolate(t.projectSettings.git.connectFirst.title, { provider: git.definition.name })}
          </h3>
          <p className="mt-1 text-sm text-muted-foreground">
            {interpolate(t.projectSettings.git.connectFirst.description, { provider: git.definition.name })}
          </p>
          <button
            onClick={() => void git.connect()}
            disabled={git.connecting}
            className="mt-4 inline-flex items-center gap-2 rounded-xl bg-foreground px-4 py-2.5 text-sm font-medium text-background transition-colors hover:bg-foreground/90 disabled:opacity-50"
          >
            {git.connecting ? (
              <UiIcon name="spinner" className="size-4 animate-spin" />
            ) : (
              <UiIcon name={git.icon} className="size-4" />
            )}
            {git.connecting
              ? t.projectSettings.git.connectFirst.connecting
              : interpolate(t.projectSettings.git.connectFirst.connect, { provider: git.definition.name })}
          </button>
          {onUseReleaseImage && <ReleaseImageEntryButton onClick={onUseReleaseImage} />}
        </div>
      );
    }

    // Connected - show CTA + modal picker
    return (
      <>
        <div className="rounded-2xl border border-border/50 bg-card p-8 text-center">
          <GitProviderSelect />
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-primary/10">
            <UiIcon name={git.icon} className="size-6 text-primary" />
          </div>
          <h3 className="mt-4 text-base font-semibold text-foreground">
            {t.projectSettings.git.link.title}
          </h3>
          <p className="mt-1 text-sm text-muted-foreground">
            {interpolate(t.projectSettings.git.link.description, { provider: git.definition.name })}
          </p>
          <button
            onClick={() => setShowPicker(true)}
            className="mt-4 inline-flex items-center gap-2 rounded-xl bg-foreground px-4 py-2.5 text-sm font-medium text-background transition-colors hover:bg-foreground/90"
          >
            <UiIcon name={git.icon} className="size-4" />
            {t.projectSettings.git.link.select}
          </button>
          {onUseReleaseImage && <ReleaseImageEntryButton onClick={onUseReleaseImage} />}
        </div>

        <Modal
          isOpen={showPicker}
          onClose={() => setShowPicker(false)}
          maxWidth="640px"
          width="640px"
          maxHeight="80vh"
          showCloseButton
          overflow="hidden"
        >
          <div className="px-5 py-4 border-b border-border/50">
            <h2 className="text-base font-semibold text-foreground">
              {t.projectSettings.git.picker.title}
            </h2>
            <p className="mt-0.5 text-sm text-muted-foreground">
              {t.projectSettings.git.picker.description}
            </p>
          </div>
          {isLinking && (
            <div className="flex items-center gap-2 px-5 py-2.5 bg-primary/5 border-b border-border/50 text-sm text-primary">
              <UiIcon name="spinner" className="size-4 animate-spin" />
              {t.projectSettings.git.picker.linking}
            </div>
          )}
          <div className="overflow-y-auto" style={{ maxHeight: "calc(80vh - 120px)" }}>
            <RepositoryList
              provider={git.definition.id}
              repos={git.repos}
              accounts={git.accounts}
              selectedOwner={git.selectedOwner}
              setSelectedOwner={git.setSelectedOwner}
              loading={false}
              loadingRepos={git.loadingRepos}
              onSelect={handleLinkRepo}
              installUrl={git.installUrl}
              onInstall={git.connectMore}
              installing={git.connecting}
            />
          </div>
        </Modal>
      </>
    );
  }

  return (
    <div className="space-y-5">
      {/* Install GitHub App banner - cloud-deployed projects that lack the app */}
      {gitData.webhookStrategy === "app" && gitData.installUrl && !gitData.installationInstalled && (
        <div className="flex items-start gap-3 rounded-2xl border border-warning-border bg-warning-bg px-5 py-4">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-warning-bg">
            <UiIcon name="warning" className="size-4 text-warning" />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-foreground">
              {t.projectSettings.git.appBanner.title}
            </h3>
            <p className="mt-0.5 text-sm text-muted-foreground">
              {t.projectSettings.git.appBanner.description}
            </p>
            <a
              href={gitData.installUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-3 inline-flex items-center gap-2 rounded-xl bg-foreground px-4 py-2 text-sm font-medium text-background transition-colors hover:bg-foreground/90"
            >
              <UiIcon name="download" className="size-4" />
              {t.projectSettings.git.appBanner.install}
            </a>
          </div>
        </div>
      )}

      <div className="space-y-5">
        <SectionCard
          title={t.projectSettings.git.source.title}
          description={t.projectSettings.git.source.description}
          icon={git.icon}
          iconTone="primary"
          actions={
            onUseReleaseImage ? (
              <button
                type="button"
                onClick={onUseReleaseImage}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted/50"
              >
                <UiIcon name="docker" className="size-3.5" />
                {t.projectSettings.releaseImageSource.entry.shortButton}
              </button>
            ) : undefined
          }
        >
          <div className="rounded-xl border border-border/50 bg-muted/20 px-4 py-3.5">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="min-w-0 grow basis-64">
                <div className="text-xs font-medium text-muted-foreground">
                  {t.projectSettings.git.source.repository}
                </div>
                {/* owner/repo as the prominent, clickable identity (opens on GitHub). */}
                <a
                  href={gitData.repository.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="group mt-1.5 inline-flex max-w-full items-center gap-2 underline-offset-4"
                >
                  <span className="truncate text-base font-medium text-foreground transition-colors group-hover:text-primary group-hover:underline">
                    {gitData.repository.full_name || gitData.repository.name}
                  </span>
                  <UiIcon name="arrow-up-right" className="size-3 shrink-0 text-muted-foreground transition-colors group-hover:text-primary" />
                </a>
                {/* Latest commit on the configured branch. */}
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  {gitData.recentCommits?.[0] && (
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <UiIcon name="git-commit" className="size-3.5 shrink-0" />
                      <code className="shrink-0 rounded bg-muted/50 px-1 py-px text-xs font-medium">
                        {gitData.recentCommits[0].id?.slice(0, 7)}
                      </code>
                      <span className="truncate">
                        {gitData.recentCommits[0].message?.split("\n")[0]}
                      </span>
                    </span>
                  )}
                </div>
              </div>

              {/* Auto-deploy on push — inline with the repo identity. Enabling
                  registers the GitHub repo webhook at this instance's public URL
                  (or uses the GitHub App on cloud); no domain picker. The endpoint
                  requirement stays visible, with setup details available on demand. */}
              {gitData.repository?.full_name &&
                (() => {
                  const cannotReceive = gitData.webhookStrategy === "none";
                  const disabled = togglingAuto || (cannotReceive && !gitData.autoDeployEnabled);
                  return (
                    <div className="flex max-w-full shrink-0 flex-col items-end gap-1.5 pt-0.5">
                      <div className="flex items-center gap-2" aria-busy={togglingAuto || undefined}>
                        <span className="inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
                          {t.actions.integration.autoMode}
                          {togglingAuto && <UiIcon name="spinner" className="size-3.5 animate-spin" />}
                        </span>
                        <Toggle
                          checked={!!gitData.autoDeployEnabled}
                          aria-label={t.actions.integration.autoMode}
                          onChange={() => void toggleAutoDeploy()}
                          disabled={disabled}
                        />
                      </div>
                      <Link href={projectEnvironmentHref(id, "actions")} className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">{t.actions.integration.configureRules}</Link>
                      {cannotReceive && (
                        <div className="max-w-72 space-y-2 text-end">
                          <details className="text-xs text-muted-foreground">
                            <summary className="flex cursor-pointer list-none items-center justify-end gap-1.5 rounded-md hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 [&::-webkit-details-marker]:hidden">
                              {t.projectSettings.git.webhookBanner.summary}
                              <UiIcon name="info" className="size-3.5 shrink-0" />
                            </summary>
                            <p className="mt-2 text-start leading-relaxed">
                              {selfHosted
                                ? t.settings.instance.location.webhookAccessHint
                                : t.projectSettings.git.webhookBanner.description}
                            </p>
                          </details>
                          {selfHosted && <InstanceMoveLink />}
                        </div>
                      )}
                    </div>
                  );
                })()}
            </div>
          </div>

          <DeploymentBranchSettings />

          <div className="mt-4 flex items-center justify-between gap-4 rounded-xl bg-card p-4">
            <div className="min-w-0 space-y-1">
              <p className="text-sm font-medium text-foreground">{t.projectSettings.git.buildQueue.label}</p>
              <p className="text-xs leading-relaxed text-muted-foreground">{t.projectSettings.git.buildQueue.description}</p>
            </div>
            <Toggle
              checked={!!projectData.autoDeployCancelBuilds}
              aria-label={t.projectSettings.git.buildQueue.label}
              disabled={savingBuildPolicy}
              onChange={() => void saveBuildPolicy()}
            />
          </div>
        </SectionCard>

        {git.definition.capabilities.checks && <GitHubChecksSettings
          value={projectData.githubChecks ?? gitData.githubChecks}
          onChange={value => void saveChecks(value)}
          disabled={savingChecks}
          services={servicesData.services.map(service => service.name)}
          deliveryError={gitData.githubChecksDelivery?.error}
        />}

        <SectionCard
          title={t.projectSettings.git.commits.title}
          description={interpolate(t.projectSettings.git.commits.subtitle, {
            branch: gitData.branch || "main",
          })}
          icon={"git-commit"}
          iconTone="warning"
        >
          {gitData.recentCommits.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border/60 bg-muted/15 px-4 py-5 text-center">
              <p className="text-sm font-medium text-foreground">
                {t.projectSettings.git.commits.empty}
              </p>
              <p className="mt-1 text-sm text-muted-foreground">
                {t.projectSettings.git.commits.emptyDesc}
              </p>
            </div>
          ) : (
            <>
              <div className="overflow-hidden rounded-xl border border-border/40 divide-y divide-border/30">
                {gitData.recentCommits.slice(0, 8).map((commit: any) => (
                  <div key={commit.id} className="flex items-center gap-3 px-4 py-2.5">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs">
                        {commit.authorAvatar ? (
                          <img
                            src={commit.authorAvatar}
                            alt={commit.author}
                            className="size-4 rounded-full"
                          />
                        ) : null}
                        <span className="max-w-full truncate text-xs font-medium text-muted-foreground">
                          {commit.author}
                        </span>
                        <span className="text-muted-foreground/40">·</span>
                        <span className="text-xs text-muted-foreground">
                          {formatDate(commit.time, undefined, undefined, true)}
                        </span>
                        <code className="rounded-full bg-muted/50 px-1.5 py-px text-xs font-medium text-muted-foreground">
                          {commit.id?.slice(0, 7)}
                        </code>
                      </div>
                      <p className="mt-0.5 truncate text-sm text-foreground">
                        {commit.message?.split("\n")[0]}
                      </p>
                    </div>
                    {commit.url ? (
                      <a
                        href={commit.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={commit.message?.split("\n")[0] || commit.id}
                        className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-primary/10 hover:text-primary"
                      >
                        <UiIcon name="arrow-up-right" className="size-3" />
                      </a>
                    ) : null}
                  </div>
                ))}
              </div>
              <a
                href={`${gitData.repository.url}/${git.definition.commitsPath}/${encodeURIComponent(gitData.branch || "main")}`}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-2 inline-flex items-center gap-1.5 text-sm font-medium text-primary transition-colors hover:text-primary/80"
              >
                {t.projectSettings.git.commits.viewAll}
                <UiIcon name="arrow-up-right" className="size-3 shrink-0" />
              </a>
            </>
          )}
        </SectionCard>

        {git.cloneCommand && <SectionCard
          title={t.projectSettings.git.cloneToken.title}
          description={t.projectSettings.git.cloneToken.description}
          icon={"key"}
          iconTone="primary"
        >
          {cloneTokenLoading ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <UiIcon name="spinner" className="size-4 animate-spin" />
              {t.projectSettings.git.cloneToken.loading}
            </div>
          ) : !cloneToken?.hasToken || editingCloneToken ? (
            <div className="space-y-2.5">
              <p className="text-sm text-muted-foreground">
                {t.projectSettings.git.cloneToken.explainer}
              </p>
              <div className="relative">
                <input
                  type={showCloneToken ? "text" : "password"}
                  value={cloneTokenInput}
                  onChange={(e) => setCloneTokenInput(e.target.value)}
                  placeholder="Access token"
                  spellCheck={false}
                  autoComplete="off"
                  className="h-10 w-full rounded-xl border border-border/50 bg-muted/20 px-3 pe-10 text-sm font-mono text-foreground outline-none transition-colors focus:border-primary/40"
                />
                <button
                  type="button"
                  onClick={() => setShowCloneToken((s) => !s)}
                  className="absolute end-2 top-1/2 -translate-y-1/2 size-7 rounded-lg flex items-center justify-center text-muted-foreground hover:bg-muted/40 hover:text-foreground transition-colors"
                  aria-label={
                    showCloneToken
                      ? t.projectSettings.git.cloneToken.hide
                      : t.projectSettings.git.cloneToken.show
                  }
                >
                  {showCloneToken ? <UiIcon name="eye-off" className="size-3.5" /> : <UiIcon name="eye" className="size-3.5" />}
                </button>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={saveCloneToken}
                  disabled={savingCloneToken || !cloneTokenInput.trim()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-foreground px-3.5 py-2 text-sm font-medium text-background transition-colors hover:bg-foreground/90 disabled:opacity-50"
                >
                  {savingCloneToken ? (
                    <UiIcon name="spinner" className="size-3.5 animate-spin" />
                  ) : (
                    <UiIcon name="check" className="size-3.5" />
                  )}
                  {t.projectSettings.git.cloneToken.saveToken}
                </button>
                {editingCloneToken && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingCloneToken(false);
                      setCloneTokenInput("");
                    }}
                    disabled={savingCloneToken}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-foreground/[0.06] px-3.5 py-2 text-sm font-medium text-foreground transition-colors hover:bg-foreground/[0.1]"
                  >
                    {t.projectSettings.git.cloneToken.cancel}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="rounded-xl border border-border/50 bg-muted/15 p-3.5 flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">
                  {t.projectSettings.git.cloneToken.savedTitle}
                </p>
                <p className="text-sm text-muted-foreground mt-0.5">
                  {interpolate(t.projectSettings.git.cloneToken.lastUpdated, {
                    when: cloneToken.setAt
                      ? new Date(cloneToken.setAt).toLocaleString()
                      : t.projectSettings.git.cloneToken.justNow,
                  })}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setEditingCloneToken(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-foreground/[0.06] px-3 py-1.5 text-sm font-medium text-foreground transition-colors hover:bg-foreground/[0.1]"
                >
                  {t.projectSettings.git.cloneToken.replace}
                </button>
                <button
                  type="button"
                  onClick={clearCloneToken}
                  disabled={savingCloneToken}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-danger-bg px-3 py-1.5 text-sm font-medium text-danger transition-colors hover:bg-danger-bg disabled:opacity-50"
                >
                  <UiIcon name="trash" className="size-3" />
                  {t.projectSettings.git.cloneToken.clear}
                </button>
              </div>
            </div>
          )}
        </SectionCard>}
      </div>
    </div>
  );
};

const ICON_TONES = {
  primary: "bg-primary/10 text-primary",
  warning: "bg-warning-bg text-warning",
} as const;

function SectionCard({
  title,
  description,
  icon: Icon,
  iconTone,
  actions,
  children,
}: {
  title: string;
  description: string;
  icon: IconName;
  iconTone: keyof typeof ICON_TONES;
  actions?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="overflow-hidden rounded-2xl border border-border/50 bg-card">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/40 px-5 py-4">
        <div className="flex min-w-0 grow basis-64 items-start gap-3">
          <div
            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${ICON_TONES[iconTone]}`}
          >
            <UiIcon name={Icon} className="size-4" />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-foreground">{title}</h3>
            <p className="mt-0.5 break-words text-sm text-muted-foreground">{description}</p>
          </div>
        </div>
        {actions ? <div className="shrink-0">{actions}</div> : null}
      </div>
      <div className="space-y-4 px-5 py-4">{children}</div>
    </div>
  );
}

function ReleaseImageEntryButton({ onClick }: { onClick: () => void }) {
  const { t } = useI18n();
  const copy = t.projectSettings.releaseImageSource.entry;

  return (
    <div className="mt-4 border-t border-border/40 pt-4">
      <button
        type="button"
        onClick={onClick}
        className="inline-flex items-center gap-2 rounded-xl border border-border/60 bg-background px-4 py-2.5 text-sm font-medium text-foreground transition-colors hover:bg-muted/50"
      >
        <UiIcon name="docker" className="size-4" />
        {copy.button}
      </button>
      <p className="mt-1.5 text-xs text-muted-foreground">{copy.description}</p>
    </div>
  );
}

function ProjectPreviewSettings() {
  const { id, projectData } = useProjectSettings();
  return gitProviderDefinition(projectData.gitProvider)?.capabilities.pullRequests && projectData.environmentType !== "preview" && projectData.gitOwner && projectData.gitRepo ? <PullRequestPreviews key={id} projectId={id} /> : null;
}
