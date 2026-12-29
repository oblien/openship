"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { formatCpuCores } from "@repo/core";
import type { ServerUsageConsumers } from "@repo/contracts";
import { Icon as UiIcon } from "@repo/ui/icons";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { CollapsibleCard } from "@/components/monitoring/CollapsibleCard";
import { formatBytes, formatMb } from "@/components/monitoring/format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SkeletonList } from "@/components/ui/Skeleton";
import { projectEnvironmentHref } from "@/context/project-environments";
import { useMonitorStream } from "@/hooks/useMonitorStream";

const metrics = {
  cpu: { icon: "cpu", color: "var(--chart-series-3)" },
  memory: { icon: "memory", color: "var(--chart-series-1)" },
  disk: { icon: "hard-drive", color: "var(--chart-series-4)" },
} as const;

export type ServerMetric = keyof typeof metrics;
type Project = ServerUsageConsumers["projects"][number];
type Process = ServerUsageConsumers["processes"][number];
type ActivityProps = {
  serverId: string;
  metric: ServerMetric;
  onMetricChange: (metric: ServerMetric) => void;
};

function percent(value: number | null, locale: string) {
  return value == null ? "—" : value.toLocaleString(locale, { maximumFractionDigits: 2 }) + "%";
}

function Meter({ metric, value }: { metric: ServerMetric; value: number }) {
  return (
    <span aria-hidden className="block h-1 overflow-hidden rounded-full bg-foreground/[.07]">
      <span className="block h-full" style={{
        width: `${Math.max(0, Math.min(100, value))}%`, backgroundColor: metrics[metric].color,
      }} />
    </span>
  );
}

function MetricPicker({ metric, onMetricChange, host }: Pick<ActivityProps, "metric" | "onMetricChange"> & {
  host?: ServerUsageConsumers["host"];
}) {
  const { t, locale } = useI18n();
  const labels = t.servers.overview;
  const capacity = (used: number, total: number) =>
    total ? interpolate(labels.usageOf, { used: formatMb(used), total: formatMb(total) }) : undefined;
  const values = host && {
    cpu: { pct: host.cpuPercent, detail: host.cpuCores ? formatCpuCores(host.cpuCores) : undefined },
    memory: {
      pct: host.memoryTotalMb ? host.memoryUsedMb * 100 / host.memoryTotalMb : null,
      detail: capacity(host.memoryUsedMb, host.memoryTotalMb),
    },
    disk: {
      pct: host.diskTotalMb ? host.diskUsedMb * 100 / host.diskTotalMb : null,
      detail: capacity(host.diskUsedMb, host.diskTotalMb),
    },
  };
  return (
    <div className="grid grid-cols-3 gap-1 rounded-2xl bg-card p-1" role="group" aria-label={t.servers.resources.usageTitle}>
      {(["cpu", "memory", "disk"] as const).map(key => {
        const { icon, color } = metrics[key];
        const reading = values?.[key];
        const usage = reading?.pct == null ? undefined : percent(Math.round(reading.pct), locale);
        return (
          <button key={key} type="button" aria-pressed={key === metric} aria-label={labels[key]}
            aria-description={[usage, reading?.detail].filter(Boolean).join(" ")} title={reading?.detail}
            onClick={() => onMetricChange(key)}
            className="flex h-10 min-w-0 items-center justify-center gap-1.5 rounded-xl px-1.5 text-xs font-medium text-muted-foreground hover:bg-muted/60 focus-visible:outline-ring aria-pressed:bg-muted aria-pressed:text-foreground @min-[30rem]/activity:gap-2 @min-[30rem]/activity:text-sm">
            <UiIcon name={icon} className="hidden size-4 shrink-0 @min-[30rem]/activity:block" style={{ color }} aria-hidden />
            <span className="truncate">{labels[key]}</span>
            {usage && <span className="shrink-0 tabular-nums" dir="ltr">{usage}</span>}
            {reading?.detail && <span className="hidden truncate text-xs font-normal text-muted-foreground tabular-nums @min-[52rem]/activity:block">{reading.detail}</span>}
          </button>
        );
      })}
    </div>
  );
}

function ProjectDetails({ project, metric, connected }: { project: Project; metric: ServerMetric; connected: boolean }) {
  const { t, locale } = useI18n();
  const copy = t.servers.consumers;
  const review = (action: "stop" | "delete") =>
    projectEnvironmentHref(project.id, "advanced") + "?" +
      new URLSearchParams({ review: action, deployment: project.deploymentId });
  const containers = project.containers?.slice().sort((a, b) => metric === "cpu"
    ? (b.cpuPercent ?? 0) - (a.cpuPercent ?? 0) : b.memoryMb - a.memoryMb);
  return (
    <div className="space-y-3">
      {containers?.map(({ service, cpuPercent, memoryMb }, i) => (
        <div key={i} className="flex items-center gap-3 text-xs tabular-nums">
          <UiIcon name="layers" aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{service || `${t.actions.container} ${i + 1}`}</span>
          <span>{percent(cpuPercent, locale)} {t.servers.overview.cpu}</span>
          <bdi className="min-w-16 text-end" dir="ltr">{formatMb(memoryMb)}</bdi>
        </div>
      ))}
      {project.storage && (
        <dl className="flex flex-wrap gap-x-6 gap-y-2">
          <Fact label={copy.layers} value={formatBytes(project.storage.layers)} />
          <Fact label={copy.volumes} value={formatBytes(project.storage.volumes)} />
        </dl>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button asChild variant="secondary" size="sm">
          <Link prefetch={false} href={projectEnvironmentHref(project.id)}>
            {t.servers.managedControls.workloads.openProject}<UiIcon name="arrow-up-right" />
          </Link>
        </Button>
        {connected && project.canStop && (
          <Button asChild variant="ghost" size="sm">
            <Link prefetch={false} href={review("stop")}><UiIcon name="pause" />{copy.stop}</Link>
          </Button>
        )}
        {connected && project.canDelete && (
          <Button asChild variant="ghost" size="sm" className="text-danger hover:text-danger">
            <Link prefetch={false} href={review("delete")}><UiIcon name="trash" />{t.projectSettings.advanced.projectMenu.delete}</Link>
          </Button>
        )}
      </div>
    </div>
  );
}

function Fact({ label, value }: { label: string; value: ReactNode }) {
  return <div className="space-y-1 text-xs">
    <dt className="text-muted-foreground">{label}</dt>
    <dd className="font-medium tabular-nums"><bdi dir="ltr">{value}</bdi></dd>
  </div>;
}

function ProcessDetails({ process }: { process: Process }) {
  const { t, locale } = useI18n();
  const copy = t.servers.consumers;
  return (
    <dl className="flex flex-wrap gap-x-6 gap-y-3">
      <Fact label={t.servers.usageHistory.pid} value={process.pid} />
      <Fact label={t.servers.overview.cpu} value={percent(process.cpuPercent, locale)} />
      <Fact label={t.servers.overview.memory} value={formatMb(process.memoryMb)} />
      {process.threads != null && <Fact label={copy.threads} value={process.threads} />}
      {process.cpuSeconds != null && <Fact label={copy.cpuTime} value={process.cpuSeconds.toLocaleString(locale) + " s"} />}
    </dl>
  );
}

interface ConsumerRow {
  key: string;
  name: string;
  detail?: string;
  value: number | null;
  content: ReactNode;
}

function RankedList({ group, metric, rows, query, peak }: {
  group: "projects" | "processes" | "totals"; metric: ServerMetric; rows: ConsumerRow[]; query: string; peak: number;
}) {
  const { t, locale } = useI18n();
  const copy = t.servers.consumers;
  const [expanded, setExpanded] = useState<string | null>(null);
  const ranked = rows
    .filter(row => !query || `${row.name} ${row.detail ?? ""}`.toLocaleLowerCase(locale).includes(query))
    .sort((a, b) => (b.value ?? -1) - (a.value ?? -1));
  const visible = ranked.slice(0, 10);
  // Reserve the last slot for an open row if sorting would hide its details.
  const selected = ranked.find(row => row.key === expanded);
  if (selected && !visible.includes(selected)) visible[visible.length - 1] = selected;
  const format = (value: number | null) => value == null ? "—" : metric === "cpu"
    ? percent(value, locale) : metric === "disk" ? formatBytes(value) : formatMb(value);
  return (
    <CollapsibleCard title={copy[group]} summary={String(visible.length)} storageKey={`server-activity:${group}`} defaultOpen>
      {visible.length === 0 ? (
        <p className="px-5 pb-5 pt-3 text-sm text-muted-foreground">{query ? copy.noResults : copy.empty}</p>
      ) : (
        <ol className="@container/ranking divide-y divide-border/40 pb-1">
          {visible.map(({ key, name, detail, value, content }) => {
            const open = key === expanded;
            return (
              <li key={key}>
                <button type="button" aria-expanded={open} onClick={() => setExpanded(open ? null : key)}
                  className="flex min-h-11 w-full items-center gap-2 px-5 py-2.5 text-start text-sm hover:bg-muted/50 focus-visible:bg-muted focus-visible:outline-none @min-[27rem]/ranking:gap-3 @min-[36rem]/ranking:gap-4">
                  <span className="min-w-0 flex-1 items-baseline gap-4 @min-[36rem]/ranking:grid @min-[36rem]/ranking:grid-cols-[3fr_2fr]">
                    <span className={`block min-w-0 font-medium only:col-span-full ${open ? "[overflow-wrap:anywhere]" : "truncate"}`} title={name}><bdi>{name}</bdi></span>
                    {detail && <span className="block truncate text-xs tabular-nums text-muted-foreground">{detail}</span>}
                  </span>
                  <span className="hidden w-[18%] @min-[21rem]/ranking:block @min-[27rem]/ranking:w-[28%] @min-[36rem]/ranking:w-[36%]">{value != null && <Meter metric={metric} value={value / peak * 100} />}</span>
                  <span className="min-w-[5.5em] text-end font-medium tabular-nums"><bdi dir="ltr">{format(value)}</bdi></span>
                  <UiIcon name="chevron-down" aria-hidden className={`size-4 shrink-0 text-muted-foreground motion-safe:transition-transform ${open ? "rotate-180" : ""}`} />
                </button>
                {open && <div className="mx-3 mb-3 rounded-xl bg-background/60 p-4">{content}</div>}
              </li>
            );
          })}
        </ol>
      )}
    </CollapsibleCard>
  );
}

export default function ServerResourceInspector({ serverId, metric, onMetricChange }: ActivityProps) {
  const { t, locale } = useI18n();
  const copy = t.servers.consumers;
  const status = t.servers.resources;
  const [coresOpen, setCoresOpen] = useState(false);
  const [paused, setPaused] = useState(false);
  const [search, setSearch] = useState("");
  const resource = metric === "disk" ? "disk" : "compute";
  // CPU and Memory sort the same paused sample. A different feed needs its own first reading.
  useEffect(() => setPaused(false), [serverId, resource]);
  const stream = useMonitorStream(serverId, !paused, resource);
  const data = stream.consumers;
  const live = stream.isConnected && !data?.recorded;
  const query = search.trim().toLocaleLowerCase(locale);
  const state = paused || stream.paused ? status.paused
    : stream.error || data?.recorded ? status.lastReading : live ? status.live : status.connecting;
  const secondary = resource === "disk" ? "totals" : "processes";
  const storage = data?.storage;
  const cores = data?.host?.cpuByCore;
  const coresLabel = t.projectSettings.resources.customPanel.cpuCores;
  const rows: ConsumerRow[] = resource === "disk"
    ? (["images", "volumes", "layers", "cache"] as const).flatMap(key => storage?.[key] == null ? [] : [{
        key, name: copy[key], value: storage[key],
        content: <p className="text-xs leading-relaxed text-muted-foreground">{copy.storageInfo[key]}</p>,
      }])
    : (data?.processes ?? []).map(process => ({
        key: `${process.pid}:${process.name}`, name: process.name, detail: `${t.servers.usageHistory.pid} ${process.pid}`,
        value: metric === "cpu" ? process.cpuPercent : process.memoryMb,
        content: <ProcessDetails process={process} />,
      }));
  const projects: ConsumerRow[] = (data?.projects ?? []).map(project => ({
    key: `${project.id}:${project.deploymentId}`, name: project.name, detail: project.environment,
    value: metric === "cpu" ? project.cpuPercent : metric === "memory" ? project.memoryMb : project.diskBytes,
    content: <ProjectDetails project={project} metric={metric} connected={!stream.error} />,
  }));
  // Keep bars comparable across both lists, even while filtering or collapsing one.
  const peak = metric === "cpu" ? 100 : Math.max(0, ...[...projects, ...rows].map(row => row.value ?? 0)) || 1;

  return (
    <section className="@container/activity space-y-4" aria-label={copy.title}>
      <MetricPicker metric={metric} host={data?.host} onMetricChange={onMetricChange} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="relative min-w-0 flex-1 basis-32 @min-[32rem]/activity:max-w-xs">
          <UiIcon name="search" aria-hidden className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" variant="filled" className="h-9 ps-9" value={search} aria-label={copy.filter}
            placeholder={copy.filter} onChange={event => setSearch(event.target.value)} />
        </label>
        {cores?.length ? (
          <Button type="button" variant="secondary" size="sm" aria-expanded={coresOpen} onClick={() => setCoresOpen(!coresOpen)}>
            {coresLabel}
            <span className="text-muted-foreground tabular-nums @min-[52rem]/activity:hidden">{data?.host?.cpuCores}</span>
            <UiIcon name="chevron-down" aria-hidden className={coresOpen ? "rotate-180" : ""} />
          </Button>
        ) : null}
        <div className="ms-auto flex items-center gap-3 text-xs text-muted-foreground">
          {data && <time className="tabular-nums" dateTime={data.measuredAt}>{new Date(data.measuredAt).toLocaleTimeString(locale)}</time>}
          <span className={live ? "text-success" : ""}>{state}</span>
          {!stream.error && <Button variant="secondary" size="sm" disabled={!data && !paused} onClick={() => setPaused(!paused)}>
            <UiIcon name={paused ? "play" : "pause"} />{paused ? copy.resume : copy.pause}
          </Button>}
        </div>
      </div>
      {coresOpen && cores?.length ? (
        <dl aria-label={coresLabel} className="grid max-h-56 grid-cols-[repeat(auto-fit,minmax(min(100%,16rem),1fr))] gap-x-8 gap-y-3 overflow-y-auto rounded-2xl bg-card px-5 py-4">
          {cores.map(({ id, percent: usage }) => (
            <div key={id} className="flex items-center gap-3 text-xs tabular-nums">
              <dt className="min-w-14 text-muted-foreground">{t.servers.overview.cpu} {id}</dt>
              <dd className="flex flex-1 items-center gap-3">
                <span className="flex-1"><Meter metric="cpu" value={usage} /></span>
                <bdi dir="ltr" className="min-w-10 text-end font-medium">{percent(usage, locale)}</bdi>
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {stream.error && (
        <div role="alert" className="flex items-center justify-between gap-3 rounded-2xl bg-card p-4">
          <span className="text-sm text-muted-foreground">{stream.error}</span>
          <Button variant="secondary" size="sm" onClick={stream.reconnect}><UiIcon name="refresh" />{t.servers.banner.retry}</Button>
        </div>
      )}
      {data ? <>
        {data.partial && <p role="status" className="text-xs text-muted-foreground">{copy.partial}</p>}
        <div className="space-y-4 [overflow-anchor:none]">
          <RankedList group="projects" metric={metric} query={query} rows={projects} peak={peak} />
          {rows.length > 0 && <RankedList key={secondary} group={secondary} metric={metric} rows={rows} query={query} peak={peak} />}
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {metric === "disk" ? copy.diskHint : copy.computeHint}
        </p>
      </> : !stream.error && <SkeletonList label={copy.title} count={5} />}
    </section>
  );
}
