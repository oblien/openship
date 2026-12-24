"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import type { ServerUsageConsumers } from "@repo/contracts";
import { Icon as UiIcon } from "@repo/ui/icons";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { CollapsibleCard } from "@/components/monitoring/CollapsibleCard";
import { formatBytes, formatMb } from "@/components/monitoring/format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SkeletonBlock, SkeletonList } from "@/components/ui/Skeleton";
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

function Meter({ metric, value, segmented = false }: { metric: ServerMetric; value: number; segmented?: boolean }) {
  return (
    <span aria-hidden className={`block overflow-hidden bg-foreground/[.07] ${segmented ? "h-2 rounded-sm" : "h-1 rounded-full"}`}
      style={segmented ? { maskImage: "repeating-linear-gradient(to right, black 0 5px, transparent 5px 7px)" } : undefined}>
      <span className="block h-full motion-safe:transition-[width] duration-500"
        style={{ width: `${Math.max(0, Math.min(100, value))}%`, backgroundColor: metrics[metric].color }} />
    </span>
  );
}

function MetricPicker({ metric, onMetricChange, host, loading }: Pick<ActivityProps, "metric" | "onMetricChange"> & {
  host?: ServerUsageConsumers["host"];
  loading: boolean;
}) {
  const { t, locale } = useI18n();
  const labels = t.servers.overview;
  return (
    <div className="grid grid-cols-3 gap-1 rounded-2xl bg-card p-1.5" role="group" aria-label={t.servers.resources.usageTitle}>
      {(["cpu", "memory", "disk"] as const).map(key => {
        const { icon, color } = metrics[key];
        const used = key === "memory" ? host?.memoryUsedMb : key === "disk" ? host?.diskUsedMb : undefined;
        const total = key === "memory" ? host?.memoryTotalMb : key === "disk" ? host?.diskTotalMb : undefined;
        const pct = key === "cpu" ? host?.cpuPercent : total && used != null ? used * 100 / total : undefined;
        const capacity = used != null && total ? interpolate(labels.usageOf, { used: formatMb(used), total: formatMb(total) }) : undefined;
        return (
          <button key={key} type="button" aria-pressed={key === metric} aria-label={labels[key]} title={capacity}
            onClick={() => onMetricChange(key)}
            className="min-w-0 space-y-3 rounded-xl px-2 py-3 text-start text-muted-foreground transition-colors hover:bg-muted/60 focus-visible:outline-ring aria-pressed:bg-muted aria-pressed:text-foreground @min-[36rem]/activity:px-5 @min-[36rem]/activity:py-4">
            <span className="flex items-center gap-2 text-sm font-medium">
              <UiIcon name={icon} className="size-4 shrink-0" style={{ color }} aria-hidden />
              <span className="truncate">{labels[key]}</span>
              {key === metric && <UiIcon name="check" className="ms-auto hidden size-4 shrink-0 @min-[36rem]/activity:block" />}
            </span>
            {loading && <>
              <SkeletonBlock className="my-4 h-5 w-12" />
              <SkeletonBlock className="h-2" />
            </>}
            {host && <>
              <span className="flex flex-wrap items-baseline gap-x-3 tabular-nums">
                <span className="text-xl font-semibold tracking-tight text-foreground">{pct == null ? "—" : percent(Math.round(pct), locale)}</span>
                {capacity && <span className="hidden text-xs text-muted-foreground @min-[44rem]/activity:inline">{capacity}</span>}
              </span>
              <Meter metric={key} value={pct ?? 0} segmented />
            </>}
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
    .filter((row): row is ConsumerRow & { value: number } => row.value !== null)
    .sort((a, b) => b.value - a.value)
    .slice(0, 10);
  const visible = ranked.filter(row => `${row.name} ${row.detail ?? ""}`.toLocaleLowerCase(locale).includes(query));
  const format = (value: number) => metric === "cpu"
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
                  <span className="hidden w-[18%] @min-[21rem]/ranking:block @min-[27rem]/ranking:w-[28%] @min-[36rem]/ranking:w-[36%]"><Meter metric={metric} value={value / peak * 100} /></span>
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
  const rows: ConsumerRow[] = resource === "disk"
    ? (["images", "volumes", "layers", "cache"] as const).flatMap(key => storage?.[key] == null ? [] : [{
        key, name: copy[key], value: storage[key],
        content: <p className="text-xs leading-relaxed text-muted-foreground">{copy.storageInfo[key]}</p>,
      }])
    : (data?.processes ?? []).map(process => ({
        key: `${process.pid}:${process.name}`, name: process.name, detail: `${t.servers.usageHistory.pid} ${process.pid}`,
        value: metric === "cpu" ? process.cpuPercent : process.memoryMb,
        content: <ProcessDetails process={process} />,
      })).filter(row => row.value > 0);
  const projects: ConsumerRow[] = (data?.projects ?? []).map(project => ({
    key: `${project.id}:${project.deploymentId}`, name: project.name, detail: project.environment,
    value: metric === "cpu" ? project.cpuPercent : metric === "memory" ? project.memoryMb : project.diskBytes,
    content: <ProjectDetails project={project} metric={metric} connected={!stream.error} />,
  }));
  // Keep bars comparable across both lists, even while filtering or collapsing one.
  const peak = metric === "cpu" ? 100 : Math.max(0, ...[...projects, ...rows].map(row => row.value ?? 0)) || 1;

  return (
    <section className="@container/activity space-y-5" aria-label={copy.title}>
      <MetricPicker metric={metric} host={data?.host} loading={!data && !stream.error} onMetricChange={onMetricChange} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="relative min-w-0 flex-1 basis-48 @min-[32rem]/activity:max-w-xs">
          <UiIcon name="search" aria-hidden className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" variant="filled" className="h-9 ps-9" value={search} aria-label={copy.filter}
            placeholder={copy.filter} onChange={event => setSearch(event.target.value)} />
        </label>
        <div className="ms-auto flex items-center gap-3 text-xs text-muted-foreground">
          {data && <time className="tabular-nums" dateTime={data.measuredAt}>{new Date(data.measuredAt).toLocaleTimeString(locale)}</time>}
          <span className={live ? "text-success" : ""}>{state}</span>
          {!stream.error && <Button variant="secondary" size="sm" disabled={!data && !paused} onClick={() => setPaused(!paused)}>
            <UiIcon name={paused ? "play" : "pause"} />{paused ? copy.resume : copy.pause}
          </Button>}
        </div>
      </div>
      {stream.error && (
        <div role="alert" className="flex items-center justify-between gap-3 rounded-2xl bg-card p-4">
          <span className="text-sm text-muted-foreground">{stream.error}</span>
          <Button variant="secondary" size="sm" onClick={stream.reconnect}><UiIcon name="refresh" />{t.servers.banner.retry}</Button>
        </div>
      )}
      {data ? <>
        {data.partial && <p role="status" className="text-xs text-muted-foreground">{copy.partial}</p>}
        <div className="space-y-4">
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
