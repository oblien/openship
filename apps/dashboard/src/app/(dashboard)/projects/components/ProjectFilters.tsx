"use client";

import type { DeployTarget } from "@repo/core";
import { Icon as UiIcon } from "@repo/ui/icons";

import { type ReactNode } from "react";
import type { Project } from "@/constants/mock";
import { useI18n } from "@/components/i18n-provider";
import type { Dictionary } from "@/i18n";
import { getHostingLabel } from "./project-hosting";

export type ProjectFilter =
  | { kind: "all" }
  | { kind: Exclude<DeployTarget, "server"> }
  | { kind: "server"; name: string };

/** Stable string key for a filter (used for active-state comparison + React keys). */
export function projectFilterKey(filter: ProjectFilter): string {
  return filter.kind === "server" ? `server:${filter.name}` : filter.kind;
}

export function projectMatchesFilter(project: Project, filter: ProjectFilter): boolean {
  if (filter.kind === "all") return true;
  if (filter.kind === "server") return project.deployTarget === "server" && (project.serverName || "") === filter.name;
  return project.deployTarget === filter.kind;
}

export interface ProjectFilterOption {
  key: string;
  filter: ProjectFilter;
  label: string;
  icon: ReactNode;
  count: number;
}

/** Group the loaded projects by destination, keeping individual server names. */
export function buildProjectFilterOptions(projects: Project[], t: Dictionary): ProjectFilterOption[] {
  const order: ProjectFilter["kind"][] = ["all", "cloud", "aws", "cloudflare", "cluster", "server", "local"];
  const groups = new Map<string, ProjectFilterOption>();
  for (const project of projects) {
    const kind = order.find(target => target === project.deployTarget);
    if (!kind || kind === "all") continue;
    const filter: ProjectFilter = kind === "server" ? { kind, name: project.serverName || "" } : { kind };
    const key = projectFilterKey(filter);
    const group = groups.get(key);
    if (group) {
      group.count++;
      continue;
    }
    const hosting = getHostingLabel(project, t);
    if (hosting) groups.set(key, { key, filter, ...hosting, count: 1 });
  }

  return [
    {
      key: "all",
      filter: { kind: "all" },
      label: t.projects.filters.allProjects,
      icon: <UiIcon name="grid" className="size-4" />,
      count: projects.length,
    },
    ...Array.from(groups.values()).sort(
      (a, b) => order.indexOf(a.filter.kind) - order.indexOf(b.filter.kind),
    ),
  ];
}

interface ProjectFiltersProps {
  options: ProjectFilterOption[];
  active: ProjectFilter;
  onChange: (filter: ProjectFilter) => void;
}

export function ProjectFilters({ options, active, onChange }: ProjectFiltersProps) {
  const { t } = useI18n();
  const activeKey = projectFilterKey(active);

  return (
    <div className="bg-card rounded-2xl">
      <div className="px-5 py-4 border-b border-border/50">
        <h2 className="font-semibold text-foreground text-[15px]">{t.projects.filters.title}</h2>
        <p className="text-xs text-muted-foreground">{t.projects.filters.subtitle}</p>
      </div>
      <div className="p-2">
        {options.map((opt) => {
          const isActive = opt.key === activeKey;
          return (
            <button
              key={opt.key}
              type="button"
              onClick={() => onChange(opt.filter)}
              aria-pressed={isActive}
              className={
                "w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm transition-colors " +
                (isActive
                  ? "bg-primary/10 text-foreground"
                  : "text-muted-foreground hover:bg-muted/60 hover:text-foreground")
              }
            >
              <div className={`flex size-5 items-center justify-center ${isActive ? "text-primary" : "text-muted-foreground"}`}>{opt.icon}</div>
              <span className="flex-1 text-start truncate">{opt.label}</span>
              <span className={"text-xs tabular-nums " + (isActive ? "text-foreground" : "text-muted-foreground/60")}>
                {opt.count}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
