"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import type { ServerUsageConsumers } from "@repo/contracts";
import { Icon as UiIcon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { formatBytes, formatMb } from "@/components/monitoring/format";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/Modal";
import { SkeletonList } from "@/components/ui/Skeleton";
import { Tabs } from "@/components/ui/Tabs";
import { useDialogFocus } from "@/hooks/useDialogFocus";
import { projectEnvironmentHref } from "@/context/project-environments";
import { systemApi } from "@/lib/api/system";
import { getApiErrorMessage } from "@/lib/api/client";

export type ServerMetric = "cpu" | "memory" | "disk";
type Project = ServerUsageConsumers["projects"][number];

function ProjectActions({ project }: { project: Project }) {
  const { t } = useI18n();
  const review = (action: "stop" | "delete") =>
    projectEnvironmentHref(project.id, "advanced") + "?" +
      new URLSearchParams({ review: action, deployment: project.deploymentId });
  return (
    <div className="flex shrink-0 items-center">
      {project.canStop && (
        <Button asChild variant="ghost" size="icon">
          <Link prefetch={false} href={review("stop")} title={t.servers.consumers.stop}
            aria-label={`${t.servers.consumers.stop} · ${project.name} · ${project.environment}`}>
            <UiIcon name="pause" />
          </Link>
        </Button>
      )}
      {project.canDelete && (
        <Button asChild variant="ghost" size="icon" className="hover:text-danger">
          <Link prefetch={false} href={review("delete")} title={t.projectSettings.advanced.projectMenu.delete}
            aria-label={`${t.projectSettings.advanced.projectMenu.delete} · ${project.name} · ${project.environment}`}>
            <UiIcon name="trash" />
          </Link>
        </Button>
      )}
    </div>
  );
}

interface ConsumerRow {
  key: string;
  name: string;
  detail?: string;
  value: number | null;
  project?: Project;
}

function RankedList({ title, rows, metric, tools }: {
  title: string; rows: ConsumerRow[]; metric: ServerMetric; tools?: ReactNode;
}) {
  const { t, locale } = useI18n();
  const ranked = rows
    .filter((row): row is ConsumerRow & { value: number } => row.value !== null)
    .sort((a, b) => b.value - a.value)
    .slice(0, 10);
  const format = (value: number) => metric === "cpu"
    ? value.toLocaleString(locale, { maximumFractionDigits: 2 }) + "%"
    : metric === "disk" ? formatBytes(value) : formatMb(value);
  if (!ranked.length && !tools) return null;
  const peak = metric === "cpu" ? 100 : ranked[0]?.value || 1;
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{title}</h3>
        {tools}
      </div>
      {ranked.length === 0 ? (
        <p className="py-3 text-sm text-muted-foreground">{t.servers.consumers.empty}</p>
      ) : (
        <ol className="divide-y divide-border/40 rounded-2xl bg-muted/40 px-4">
          {ranked.map(({ key, name, detail, value, project }) => (
            <li key={key} className="flex items-center gap-3 py-3">
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="truncate" title={[name, detail].filter(Boolean).join(" · ")}>
                    {project ? (
                      <Link prefetch={false} href={projectEnvironmentHref(project.id)} className="hover:underline">{name}</Link>
                    ) : name}
                    {detail && <span className="text-xs text-muted-foreground"> · {detail}</span>}
                  </span>
                  <span className="shrink-0 font-medium tabular-nums">{format(value)}</span>
                </div>
                <div className="h-1 overflow-hidden rounded-full bg-muted" aria-hidden="true">
                  <div className="h-full rounded-full bg-foreground/50" style={{ width: `${Math.min(100, value / peak * 100)}%` }} />
                </div>
              </div>
              {project && (project.canStop || project.canDelete) && <ProjectActions project={project} />}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function Snapshot({ serverId, metric }: { serverId: string; metric: ServerMetric }) {
  const { t, locale } = useI18n();
  const copy = t.servers.consumers;
  const [attempt, setAttempt] = useState(0);
  const [data, setData] = useState<ServerUsageConsumers | null>(null);
  const [error, setError] = useState<string | null>(null);
  const resource = metric === "disk" ? "disk" : "compute";
  useEffect(() => {
    let active = true;
    systemApi.serverUsageConsumers(serverId, resource)
      .then(result => { if (active) setData(result); })
      .catch(failure => { if (active) setError(getApiErrorMessage(failure)); });
    return () => { active = false; };
  }, [serverId, resource, attempt]);

  const refresh = (
    <Button type="button" variant="ghost" size="icon" aria-label={t.billing.resourceOverview.refresh}
      onClick={() => { setData(null); setError(null); setAttempt(n => n + 1); }}>
      <UiIcon name="refresh" />
    </Button>
  );
  if (error) return (
    <div className="flex items-center justify-between gap-3">
      <p role="alert" className="text-sm text-danger">{error}</p>
      {refresh}
    </div>
  );
  if (!data) return <SkeletonList label={copy.title} count={4} />;
  const storage = data.storage;
  return (
    <div className="space-y-5">
      {data.partial && <p role="status" className="text-xs text-warning">{copy.partial}</p>}
      <RankedList title={copy.projects} metric={metric} tools={
        <div className="flex items-center gap-1">
          <time dateTime={data.measuredAt} className="text-xs text-muted-foreground tabular-nums">
            {new Date(data.measuredAt).toLocaleTimeString(locale)}
          </time>
          {refresh}
        </div>
      } rows={data.projects.map(project => ({
        key: project.id, name: project.name, detail: project.environment, project,
        value: metric === "cpu" ? project.cpuPercent : metric === "memory" ? project.memoryMb : project.diskBytes,
      }))} />
      {metric !== "disk" && data.processes.length > 0 &&
        <RankedList title={copy.processes} metric={metric} rows={data.processes.map(process => ({
          key: String(process.pid), name: process.name, detail: `${t.servers.usageHistory.pid} ${process.pid}`,
          value: (metric === "cpu" ? process.cpuPercent : process.memoryMb) || null,
        }))} />}
      {metric === "disk" && storage && (
        <RankedList title={copy.totals} metric={metric} rows={
          (["images", "volumes", "layers", "cache"] as const).map(key => ({
            key, name: copy[key], value: storage[key],
          }))
        } />
      )}
      <p className="text-xs leading-relaxed text-muted-foreground">
        {metric === "disk" ? copy.diskHint : copy.computeHint}
      </p>
    </div>
  );
}

export default function ServerResourceInspector({ serverId, initialMetric, onClose }: {
  serverId: string; initialMetric: ServerMetric; onClose: () => void;
}) {
  const { t } = useI18n();
  const [metric, setMetric] = useState(initialMetric);
  const title = t.servers.consumers.title;
  const { dialog, onKeyDown } = useDialogFocus(onClose);
  return (
    <Modal isOpen onClose={onClose} showCloseButton={false} width="620px" maxWidth="100%" maxHeight="85dvh" overflow="hidden">
      <div className="flex min-h-0 flex-col gap-3 p-5 sm:p-6" role="dialog" aria-modal="true" aria-label={title}
        ref={dialog} tabIndex={-1} onKeyDown={onKeyDown}>
        <header className="flex shrink-0 items-center justify-between gap-3">
          <h2 className="text-lg font-semibold">{title}</h2>
          <Button variant="ghost" size="icon" onClick={onClose} aria-label={t.billing.deployGate.close}>
            <UiIcon name="close" aria-hidden />
          </Button>
        </header>
        <Tabs<ServerMetric> className="shrink-0" size="sm" variant="pills" fullWidth centered value={metric} onChange={setMetric} ariaLabel={title}
          tabs={[
            { key: "cpu", label: t.servers.overview.cpu, icon: "cpu" },
            { key: "memory", label: t.servers.overview.memory, icon: "memory" },
            { key: "disk", label: t.servers.overview.disk, icon: "hard-drive" },
          ]} />
        <div className="min-h-0 overflow-y-auto">
          <Snapshot key={metric === "disk" ? "disk" : "compute"} serverId={serverId} metric={metric} />
        </div>
      </div>
    </Modal>
  );
}
