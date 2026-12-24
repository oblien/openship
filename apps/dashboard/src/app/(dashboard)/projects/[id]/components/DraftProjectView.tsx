"use client";

import type { RemoveProjectInput } from "@repo/contracts";
import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { hasProjectRepository, managedReleaseTarget } from "@repo/core";
import { Icon as UiIcon, type IconName } from "@repo/ui/icons";
import { useProjectSettings } from "@/context/ProjectSettingsContext";
import { Button } from "@/components/ui/button";
import { ProjectStatusBadge } from "@/components/shared/ProjectStatusBadge";
import { InfrastructureProviderLogo } from "@/components/servers/InfrastructureProviderLogo";
import { AwsComposeSummary } from "@/components/import-project/aws/AwsComposeSummary";
import { describeBuildTarget } from "@/components/import-project/deploy-target-label";
import { getFrameworkConfig } from "@/components/import-project/Frameworks";
import { DeploymentsContent } from "@/app/(dashboard)/deployments/components";
import { getProjectStatus } from "@/utils/project-status";
import { draftLinks } from "../../components/draft-links";
import { useI18n, interpolate } from "@/components/i18n-provider";
import type { Dictionary } from "@/i18n";
import { DeleteConfirmationDialog } from "./DeleteConfirmationDialog";
import { DeletionModal } from "./DeletionModal";
import { InvestigationLink } from "@/components/assistant/InvestigationLink";

interface DraftProjectViewProps {
  /** Deletes this environment using the page's normal cleanup policy. */
  onDeleteProject: (options: RemoveProjectInput) => void | Promise<void>;
}

function relativeTime(iso: string | undefined, t: Dictionary): string {
  if (!iso) return "";
  const ms = new Date(iso).getTime();
  if (Number.isNaN(ms)) return "";
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return t.projects.time.justNow;
  if (m < 60) return interpolate(t.projects.time.minutesAgo, { count: String(m) });
  const h = Math.round(m / 60);
  if (h < 24) return interpolate(t.projects.time.hoursAgo, { count: String(h) });
  return interpolate(t.projects.time.daysAgo, { count: String(Math.round(h / 24)) });
}

/** Setup and deployment history for projects without a successful release. */
export function DraftProjectView({ onDeleteProject }: DraftProjectViewProps) {
  const { id, projectData } = useProjectSettings();
  const { t } = useI18n();
  const router = useRouter();
  const [deleting, setDeleting] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const status = getProjectStatus(projectData);
  const deletingNow = deleting || status === "deleting";
  const busy = deletingNow || !!projectData.deletionInProgress;

  const hasRepoSource = hasProjectRepository(projectData);
  const hasLocalSource = Boolean(projectData?.localPath);
  const isApp = Boolean(projectData?.isApp);
  const provider = managedReleaseTarget(projectData);
  const plan = projectData.awsRelease?.kind === "compose" ? projectData.awsRelease.compose : undefined;
  const { hasSource, edit, review } = draftLinks(projectData);
  const framework = projectData.framework ? getFrameworkConfig(projectData.framework) : null;
  // The project already carries its latest deployment. Let the shared history
  // own the request, pagination and errors instead of fetching a second list.
  const hasAttempts = Boolean(projectData.latestDeploymentId || projectData.latestDeploymentStatus);

  const heading = status === "failed"
    ? t.projects.draft.headingFailed
    : status === "cancelled"
      ? t.projects.draft.headingCancelled
      : hasSource ? t.projects.draft.headingReady : t.projects.draft.connectSource;
  const subtext = !hasSource
    ? t.projects.draft.subtextNoSource
    : status === "draft" ? t.projects.draft.subtextDraft : t.projects.draft.subtextOther;
  const target = provider ?? projectData.deployTarget;
  const hostingLabel = target ? describeBuildTarget({
    deployTarget: target,
    serverName: projectData.serverName ?? undefined,
    awsRelease: projectData.awsRelease ?? undefined,
    cloudflareRelease: projectData.cloudflareRelease ?? undefined,
  }, t) : t.projects.draft.targetPending;
  const copy = t.projects.draft;

  const handleConfirmDelete = async (options: RemoveProjectInput = {}) => {
    setShowDeleteDialog(false);
    setDeleting(true);
    try {
      await onDeleteProject(options);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
      <header className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <Button asChild variant="ghost" size="icon" className="app-nav-fallback shrink-0">
            <Link href={isApp ? "/apps" : "/projects"} aria-label={isApp ? t.dashboard.nav.apps : t.dashboard.nav.projects}>
              <UiIcon name="arrow-left" className="size-4 rtl:rotate-180" />
            </Link>
          </Button>
          <h1 className="min-w-0 truncate text-2xl font-medium tracking-tight text-foreground" title={projectData.name}>
            {projectData.name || t.projects.detail.projectFallback}
          </h1>
          <ProjectStatusBadge project={projectData} className="shrink-0 rounded-full px-2.5 py-1 text-xs font-medium" />
          {projectData.createdAt && (
            <span className="hidden items-center gap-1 text-xs text-muted-foreground @min-[40rem]/project-draft:flex">
              {copy.created}
              <time dateTime={String(projectData.createdAt)}>{relativeTime(String(projectData.createdAt), t)}</time>
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {status === "failed" && projectData.latestDeploymentId && !busy && (
            <InvestigationLink
              target={{ kind: "deployment", deploymentId: projectData.latestDeploymentId, projectId: id }}
            />
          )}
          <Button
            variant="ghost"
            disabled={busy}
            className="shrink-0 px-2.5 hover:bg-danger-bg hover:text-danger"
            aria-label={copy.delete}
            onClick={() => setShowDeleteDialog(true)}
          >
            <UiIcon name={deletingNow ? "spinner" : "trash"} className={`size-4 ${deletingNow ? "animate-spin" : ""}`} />
            <span className="sr-only @min-[32rem]/project-draft:not-sr-only">{copy.delete}</span>
          </Button>
        </div>
      </header>

      <div className="space-y-5">
        <section className="divide-y divide-border/50 rounded-2xl bg-card" aria-labelledby="draft-setup">
          <div className="flex flex-wrap items-center justify-between gap-4 p-5">
            <div className="min-w-0 flex-[1_1_20rem] space-y-1">
              <h2 id="draft-setup" className="text-base font-semibold">{heading}</h2>
              <p className="text-sm leading-5 text-muted-foreground">{subtext}</p>
            </div>
            <div className="flex w-full flex-wrap gap-2 @min-[48rem]/project-draft:w-auto">
              {hasSource && !isApp && (
                <Button variant="secondary" className="flex-auto" disabled={busy} onClick={() => router.push(edit)}>
                  <UiIcon name="sliders" />
                  {copy.settings}
                </Button>
              )}
              <Button className="flex-auto" disabled={busy} onClick={() => router.push(review)}>
                {hasSource ? copy.deployNow : copy.connectSource}
                <UiIcon name="arrow-right" className="rtl:rotate-180" />
              </Button>
            </div>
          </div>
          <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-x-6 gap-y-4 p-5">
            <DetailItem
              icon={target === "cloud" ? "cloud" : "server"}
              provider={provider}
              label={copy.target}
              value={hostingLabel}
              region={projectData.awsRelease?.region}
            />
            {isApp || (plan && !hasRepoSource && !hasLocalSource) ? (
              <DetailItem icon="layers" label={copy.sourceTitle} value={copy.managedImages} />
            ) : (
              <>
                {hasRepoSource && <DetailItem icon="folder-code" label={copy.repository} value={`${projectData.gitOwner}/${projectData.gitRepo}`} />}
                {hasRepoSource && projectData.gitBranch && <DetailItem icon="git-branch" label={copy.branch} value={String(projectData.gitBranch)} />}
                {hasLocalSource && <DetailItem icon="folder" label={copy.localPath} value={String(projectData.localPath)} />}
                {!hasSource && <DetailItem icon="folder" label={copy.sourceTitle} value={copy.noSourceText} />}
                {framework && !plan && <DetailItem icon="code" label={copy.framework} value={framework.name} />}
              </>
            )}
            {!plan && (projectData.serviceCount ?? 0) > 1 && (
              <DetailItem icon="layers" label={copy.services} value={String(projectData.serviceCount)} />
            )}
          </dl>
          {!isApp && hasSource && (projectData.options?.buildCommand || projectData.options?.outputDirectory) && (
            <dl className="grid gap-4 p-5 @min-[36rem]/project-draft:grid-cols-2">
              {projectData.options.buildCommand && <DetailItem icon="terminal" label={copy.build} value={String(projectData.options.buildCommand)} code />}
              {projectData.options.outputDirectory && <DetailItem icon="folder-out" label={t.projectSettings.build.runtime.outputDirectory} value={String(projectData.options.outputDirectory)} code />}
            </dl>
          )}
        </section>

        {hasAttempts && (
          <section aria-labelledby="draft-deployment-history">
            <div className="mb-4 space-y-1">
              <h2 id="draft-deployment-history" className="text-base font-medium">{copy.attemptsTitle}</h2>
              <p className="text-sm text-muted-foreground">{copy.attemptsDescription}</p>
            </div>
            <DeploymentsContent projectId={id} projectName={projectData.name} appTemplateId={projectData.appTemplateId ?? undefined} hideHeader hideSidebar />
          </section>
        )}

        {plan && (
          <section aria-labelledby="draft-services" className="rounded-2xl bg-card">
            <h2 id="draft-services" className="flex items-center gap-2 border-b border-border/50 px-5 py-4 text-sm font-semibold">
              {copy.services}
              <span className="rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                {Object.keys(plan.services).length}
              </span>
            </h2>
            <div className="px-5 py-1"><AwsComposeSummary plan={plan} /></div>
          </section>
        )}
      </div>
      {hasAttempts ? (
        <DeletionModal
          isOpen={showDeleteDialog}
          onClose={() => setShowDeleteDialog(false)}
          onConfirm={handleConfirmDelete}
          projectName={projectData.name || ""}
          projectId={projectData.id}
          managedProvider={provider}
          awsCompose={projectData.awsRelease?.compose}
          selfHosted={projectData.deployTarget !== "cloud"}
        />
      ) : (
        <DeleteConfirmationDialog
          isOpen={showDeleteDialog}
          onClose={() => setShowDeleteDialog(false)}
          onConfirm={() => handleConfirmDelete()}
          projectName={projectData.name || ""}
        />
      )}
    </>
  );
}

function DetailItem({ icon, provider, label, value, region, code = false }: {
  icon: IconName;
  provider?: ReturnType<typeof managedReleaseTarget>;
  label: string;
  value: string;
  region?: string;
  code?: boolean;
}) {
  return (
    <div className="relative min-w-0 space-y-1 ps-12">
      <dt className="text-xs text-muted-foreground">
        <span aria-hidden="true" className="absolute start-0 top-0.5 grid size-9 place-items-center rounded-xl bg-muted/60">
          {provider ? <InfrastructureProviderLogo providerId={provider} className="size-9 rounded-xl" />
            : <UiIcon name={icon} className="size-4" />}
        </span>
        {label}
      </dt>
      <dd className={`whitespace-pre-wrap text-sm [overflow-wrap:anywhere] ${code ? "font-mono" : ""}`}>
        {value}
        {region && <bdi className="whitespace-nowrap text-muted-foreground"> · {region}</bdi>}
      </dd>
    </div>
  );
}
