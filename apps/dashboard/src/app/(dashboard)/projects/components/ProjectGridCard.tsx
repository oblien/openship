"use client";

import { hasProjectRepository, isProviderProjectKind } from "@repo/core";
import { Icon, type IconName } from "@repo/ui/icons";
import Link from "next/link";
import { useRouter } from "next/navigation";
import DropdownMenu from "@/components/ui/DropdownMenu";
import type { Project } from "@/constants/mock";
import { ProjectIcon } from "@/components/shared/ProjectIcon";
import { getProjectStatus, projectCardHref, projectDisplayDomain } from "@/utils/project-status";
import { ProjectStatusBadge } from "@/components/shared/ProjectStatusBadge";
import { ServiceStatusIndicator } from "@/components/services/ServiceStatusBadge";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { timeAgo } from "@/lib/time";
import { getHostingLabel } from "./project-hosting";
import { draftLinks } from "./draft-links";

type Shortcut = {
  tab: string;
  label: string;
  value?: string | number;
  title?: string;
};

export default function ProjectGridCard({ project, updateAvailable }: {
  project: Project;
  updateAvailable?: boolean;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const { card, sidebar, draft } = t.projects;
  const domain = projectDisplayDomain(project);
  const branch = !domain && hasProjectRepository(project) ? project.gitBranch : null;
  const hosting = getHostingLabel(project, t);
  const clickTarget = projectCardHref(project);
  const status = getProjectStatus(project);
  const setup = status === "draft" ? draftLinks(project) : null;
  const base = `/projects/${encodeURIComponent(project.id)}`;
  const updatedAt = project.updatedAt || project.createdAt;

  const shortcuts: Shortcut[] = [];
  const { serviceCount, activeVersion } = project;
  const imported = project.providerImport;
  if (!imported && serviceCount && Number.isInteger(serviceCount) && serviceCount > 0) {
    shortcuts.push({
      tab: project.activeDeploymentId ? "services" : "topology",
      label: card.services, value: serviceCount,
    });
  }
  if (imported) {
    if (isProviderProjectKind(imported.kind)) {
      shortcuts.push(
        { tab: "services", label: card.services, value: serviceCount || undefined },
        { tab: "deployments", label: sidebar.tabs.deployments },
        { tab: "topology", label: sidebar.tabs.topology },
      );
    } else {
      shortcuts.push({ tab: "advanced", label: sidebar.tabs.settings });
    }
  } else if (!setup) {
    shortcuts.push({
      tab: "deployments", label: sidebar.tabs.deployments,
      value: activeVersion != null ? `v${activeVersion}` : undefined,
      title: activeVersion != null ? interpolate(card.liveVersion, { version: String(activeVersion) }) : undefined,
    }, { tab: "logs", label: sidebar.tabs.logs });
  }

  function action(id: string, icon: IconName, label: string, href: string) {
    return {
      id, label, icon: <Icon name={icon} className="size-4 text-muted-foreground" aria-hidden="true" />,
      onClick: () => router.push(href),
    };
  }

  return (
    <div className="@container/tile relative flex min-w-0 flex-col rounded-2xl bg-card has-[button[aria-expanded=true]]:z-30">
      <Link
        href={clickTarget}
        aria-label={project.name}
        className="absolute inset-0 z-0 rounded-2xl transition-colors hover:bg-foreground/[0.025] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />

      <div className="mx-4 mt-4 flex min-h-11 min-w-0 items-center gap-1 @min-[22rem]/tile:gap-2">
        <div className="me-1 flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-muted @min-[22rem]/tile:size-10">
          <ProjectIcon project={project} appTemplateId={project.appTemplateId} fallbackSeed={project.id} />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-base font-medium leading-snug text-foreground" title={project.name}>
            {project.name}
          </p>
          {domain ? (
            <p className="truncate text-sm text-muted-foreground" title={domain}>{domain}</p>
          ) : branch ? (
            <p className="flex items-center gap-1 text-sm text-muted-foreground" title={branch}>
              <Icon name="git-branch" className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{branch}</span>
            </p>
          ) : null}
        </div>
        {status === "live" ? (
          <span className="inline-flex shrink-0 items-center gap-1.5">
            <ServiceStatusIndicator status="running" />
            <ProjectStatusBadge project={project} className="bg-transparent text-xs font-medium text-muted-foreground" />
          </span>
        ) : (
          <ProjectStatusBadge project={project} className="max-w-[39%] rounded-lg px-2 py-1 text-xs font-medium leading-tight @min-[19rem]/tile:max-w-[46%]" />
        )}
        {!project.providerImport && <DropdownMenu
          className="z-20 -me-1.5"
          triggerLabel={`${project.name}: ${card.more}`}
          triggerClassName="flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted aria-expanded:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          actions={[
            action("open", "arrow-right", sidebar.open, clickTarget),
            action("topology", "network", sidebar.tabs.topology, `${base}/topology`),
            ...(setup ? [
              action("settings", "settings", setup.hasSource ? draft.settings : draft.connectSource, setup.edit),
            ] : [
              action("domains", "globe", sidebar.tabs.domains, `${base}/domains`),
              action("source", "git-branch", sidebar.tabs.source, `${base}/source`),
              action("settings", "settings", sidebar.tabs.advanced, `${base}/advanced`),
            ]),
          ]}
        />}
      </div>

      <div className="mx-4 mt-auto flex min-w-0 items-center gap-2 py-2 text-xs text-muted-foreground @min-[18rem]/tile:gap-5">
        {shortcuts.map(({ tab, label, value, title }) => (
          <Link
            key={tab}
            href={`${base}/${tab}`}
            aria-label={`${project.name}: ${label}`}
            title={title ?? label}
            className="relative z-10 -mx-1 inline-flex min-h-8 min-w-0 items-center gap-1 rounded-lg px-1 transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring @min-[18rem]/tile:-mx-1.5 @min-[18rem]/tile:gap-1.5 @min-[18rem]/tile:px-1.5"
          >
            <span className="truncate">{label}</span>
            {value != null && <span className="shrink-0 font-medium tabular-nums text-foreground/85">{value}</span>}
          </Link>
        ))}
        {setup && (
          <Link
            href={setup.review}
            className="relative z-10 -me-2 ms-auto inline-flex min-h-8 min-w-0 items-center gap-1.5 rounded-lg px-2 font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="truncate">{setup.hasSource ? draft.deployNow : draft.connectSource}</span>
            <Icon name="arrow-right" className="size-3.5 shrink-0 rtl:rotate-180" aria-hidden="true" />
          </Link>
        )}
      </div>

      <div className="mx-4 flex min-w-0 items-center gap-3 border-t border-border/50 py-2.5 text-xs text-muted-foreground">
        {hosting && (
          <div className="inline-flex min-w-0 items-center gap-1.5" title={hosting.label}>
            {hosting.icon}
            <span className="truncate">{hosting.label}</span>
          </div>
        )}
        <div className="ms-auto flex min-h-5 shrink-0 items-center gap-3">
          {updateAvailable && <span className="text-warning">{card.updateAvailable}</span>}
          <time dateTime={updatedAt}>{timeAgo(updatedAt, t)}</time>
        </div>
      </div>
    </div>
  );
}
