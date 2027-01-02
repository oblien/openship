"use client";

/**
 * A server's usage over time, and who was using it.
 *
 * The stat cards above answer "how busy is it now". This answers "what filled the
 * memory at 3am, and was it one of my apps or the system", which a live reading
 * cannot because it keeps nothing.
 *
 * One measure per chart, never two Y scales on one plot. CPU and memory are stacked by
 * project so the parts visibly add up to the server's own reading; the grey band is
 * whatever no project explains. Clicking any chart pins that moment and lists the
 * processes that were busiest then.
 */

import React, { useEffect, useMemo, useState } from "react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { ServerUsageHistory as History } from "@repo/contracts";
import { Icon as UiIcon } from "@repo/ui/icons";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { SkeletonBlock, SkeletonRegion } from "@/components/ui/Skeleton";
import { formatBytes, formatMb, usageTimeFormat } from "@/components/monitoring/format";
import { systemApi } from "@/lib/api/system";
import { getApiErrorMessage } from "@/lib/api/client";
import { CHART_CURSOR, CHART_TOOLTIP_LABEL_STYLE, CHART_TOOLTIP_STYLE } from "@/lib/chart-theme";

const RANGES = [
  { key: "day", hours: 24 },
  { key: "week", hours: 24 * 7 },
  { key: "month", hours: 24 * 30 },
] as const;

/** Projects that get their own colour. The rest fold into one band: a fifth hue is
 *  where neighbouring colours stop being tellable apart. */
const NAMED_PROJECTS = 4;
const SERIES = [1, 2, 3, 4].map((slot) => `var(--chart-series-${slot})`);
const REST = "var(--chart-series-rest)";
const SYNC = "server-usage-history";
const AXIS_TICK = { fontSize: 11, fill: "var(--color-muted-foreground)" };
const Y_AXIS_WIDTH = 64;
// Recharts defaults to the area stroke, which is a card-coloured separator here.
const PROJECT_TOOLTIP_ITEM = {
  color: "inherit",
  whiteSpace: "normal",
  overflowWrap: "anywhere",
  paddingBlock: 2,
} as const;

type Row = Record<string, number | string | null>;
interface Series {
  key: string;
  name: string;
  color: string;
}

function Chart({
  title,
  data,
  series,
  format,
  stacked = false,
  max,
  onPick,
}: {
  title: string;
  data: Row[];
  series: Series[];
  format: (value: number) => string;
  stacked?: boolean;
  max?: number;
  onPick: (index: number) => void;
}) {
  const Plot = stacked ? AreaChart : LineChart;
  return (
    <div className="min-w-0">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</h3>
        {/* One series needs no legend: the title already names it. */}
        {series.length > 1 && (
          <ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {series.map((s) => (
              <li key={s.key} className="flex min-w-0 items-center gap-1.5">
                <span className="size-2 shrink-0 rounded-sm" style={{ background: s.color }} />
                <span className="max-w-[10rem] truncate">{s.name}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <ResponsiveContainer width="100%" height={170}>
        <Plot
          data={data}
          syncId={SYNC}
          margin={{ top: 4, right: 8, bottom: 0, left: 0 }}
          onClick={(state) => {
            const index = Number(state?.activeTooltipIndex);
            if (Number.isInteger(index)) onPick(index);
          }}
        >
          <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" vertical={false} />
          <XAxis dataKey="label" tick={AXIS_TICK} stroke="var(--color-border)" interval="preserveStartEnd" minTickGap={40} />
          <YAxis
            tick={AXIS_TICK}
            stroke="var(--color-border)"
            tickFormatter={(value: number) => format(value)}
            width={Y_AXIS_WIDTH}
            domain={[0, max ?? "auto"]}
          />
          <Tooltip
            contentStyle={CHART_TOOLTIP_STYLE}
            labelStyle={CHART_TOOLTIP_LABEL_STYLE}
            itemStyle={stacked ? PROJECT_TOOLTIP_ITEM : undefined}
            wrapperStyle={stacked ? { maxWidth: `calc(100% - ${Y_AXIS_WIDTH}px)` } : undefined}
            cursor={CHART_CURSOR}
            formatter={(value: unknown, name: unknown) => [format(Number(value)), String(name)]}
          />
          {series.map((s) =>
            stacked ? (
              <Area
                key={s.key}
                type="monotone"
                dataKey={s.key}
                name={s.name}
                stackId="usage"
                // The surface-coloured stroke is the gap between bands, so two
                // neighbours never rely on hue alone to be told apart.
                stroke="var(--th-card-bg-solid)"
                strokeWidth={1}
                fill={s.color}
                fillOpacity={0.85}
                // A bucket with no sample is a gap, not a zero.
                connectNulls={false}
                isAnimationActive={false}
              />
            ) : (
              <Line
                key={s.key}
                type="monotone"
                dataKey={s.key}
                name={s.name}
                stroke={s.color}
                strokeWidth={2}
                dot={false}
                connectNulls={false}
                isAnimationActive={false}
              />
            ),
          )}
        </Plot>
      </ResponsiveContainer>
    </div>
  );
}

export function ServerUsageHistory({ serverId }: { serverId: string }) {
  const { t, locale } = useI18n();
  const copy = t.servers.usageHistory;
  const [range, setRange] = useState<(typeof RANGES)[number]["key"]>("day");
  const [history, setHistory] = useState<History | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<number | null>(null);

  useEffect(() => {
    let active = true;
    const hours = RANGES.find((r) => r.key === range)!.hours;
    const to = new Date();
    setHistory(null);
    setError(null);
    setPicked(null);
    systemApi
      .serverUsageHistory(serverId, {
        from: new Date(to.getTime() - hours * 60 * 60 * 1000).toISOString(),
        to: to.toISOString(),
      })
      .then((value) => {
        if (active) setHistory(value);
      })
      .catch((failure) => {
        if (active) setError(getApiErrorMessage(failure));
      });
    return () => {
      active = false;
    };
  }, [serverId, range]);

  const view = useMemo(() => {
    if (!history) return null;
    const timeFmt = usageTimeFormat(locale, history.granularityMinutes);
    const measured = history.buckets.filter((b) => b.hasData);

    // Rank by share of the server, CPU and memory together, so a memory hog that idles
    // on CPU still gets a colour. Colours follow the order the API lists projects in,
    // not the rank, so a project keeps its colour when the range changes.
    const score = new Map<string, number>();
    for (const bucket of measured)
      for (const p of bucket.projects)
        score.set(p.id, (score.get(p.id) ?? 0) + p.cpuPercent / 100 + (bucket.memoryTotalMb ? p.memoryMb / bucket.memoryTotalMb : 0));
    const top = new Set([...score].sort((a, b) => b[1] - a[1]).slice(0, NAMED_PROJECTS).map(([id]) => id));
    const named = history.projects.filter((p) => top.has(p.id));
    const folded = score.size > named.length;

    const stack: Series[] = [
      ...named.map((p, i) => ({ key: p.id, name: p.name, color: SERIES[i]! })),
      ...(folded ? [{ key: "rest", name: copy.otherProjects, color: REST }] : []),
      { key: "system", name: copy.system, color: "var(--chart-series-system)" },
    ];

    const rateFor = (bytes: number, seconds: number) => seconds > 0 ? bytes / seconds : null;
    const blank = (keys: string[]) => Object.fromEntries(keys.map((key) => [key, null]));
    const rows = (build: (bucket: History["buckets"][number]) => Row, keys: string[]) =>
      history.buckets.map((bucket) => ({
        label: timeFmt.format(new Date(bucket.minute * 60_000)),
        ...(bucket.hasData ? build(bucket) : blank(keys)),
      }));
    const share = (field: "cpuPercent" | "memoryMb", other: "otherCpuPercent" | "otherMemoryMb") =>
      rows(
        (bucket) => {
          const row: Row = { system: bucket[other], rest: 0 };
          for (const p of named) row[p.id] = 0;
          for (const p of bucket.projects) {
            if (top.has(p.id)) row[p.id] = p[field];
            else row.rest = Number(row.rest) + p[field];
          }
          return row;
        },
        stack.map((s) => s.key),
      );

    // Busiest moment by default: the one a reader most likely came to explain.
    const peak = history.buckets.reduce(
      (best, bucket, index) => (bucket.hasData && (best < 0 || bucket.cpuPercent > history.buckets[best]!.cpuPercent) ? index : best),
      -1,
    );
    return {
      empty: measured.length === 0,
      timeFmt,
      stack,
      peak,
      memoryTotal: Math.max(0, ...measured.map((b) => b.memoryTotalMb)),
      diskTotal: Math.max(0, ...measured.map((b) => b.diskTotalMb)),
      cpu: share("cpuPercent", "otherCpuPercent"),
      memory: share("memoryMb", "otherMemoryMb"),
      load: rows((b) => ({ load: b.load1 }), ["load"]),
      disk: rows((b) => ({ disk: b.diskUsedMb }), ["disk"]),
      network: rows((b) => ({ rx: rateFor(b.networkRxBytes, b.counterSeconds), tx: rateFor(b.networkTxBytes, b.counterSeconds) }), ["rx", "tx"]),
      diskIo: rows((b) => ({ read: rateFor(b.diskReadBytes, b.counterSeconds), write: rateFor(b.diskWriteBytes, b.counterSeconds) }), ["read", "write"]),
    };
  }, [history, locale, copy.otherProjects, copy.system]);

  const percent = (value: number) => `${value.toFixed(value >= 10 ? 0 : 1)}%`;
  const rate = (value: number) => `${formatBytes(value)}/s`;
  const shown = history && view ? history.buckets[picked ?? view.peak] : undefined;
  const pick = (index: number) => {
    if (history?.buckets[index]?.hasData) setPicked(index);
  };

  return (
    <div className="rounded-2xl bg-card p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <UiIcon name="activity" className="size-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold text-foreground">{copy.title}</h2>
        </div>
        <div className="flex gap-1 rounded-lg bg-muted/60 p-0.5" role="group" aria-label={copy.title}>
          {RANGES.map((r) => (
            <button
              key={r.key}
              type="button"
              aria-pressed={range === r.key}
              onClick={() => setRange(r.key)}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                range === r.key ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {copy.ranges[r.key]}
            </button>
          ))}
        </div>
      </div>

      {error ? (
        <p role="alert" className="text-sm text-muted-foreground">{error}</p>
      ) : !view ? (
        <SkeletonRegion label={copy.title} className="space-y-6">
          <SkeletonBlock className="h-44 w-full rounded-xl" />
          <SkeletonBlock className="h-44 w-full rounded-xl" />
        </SkeletonRegion>
      ) : view.empty ? (
        <div className="py-8 text-center">
          <h3 className="mb-1 text-sm font-medium text-foreground/80">{copy.emptyTitle}</h3>
          <p className="mx-auto max-w-sm text-xs leading-relaxed text-muted-foreground">{copy.empty}</p>
        </div>
      ) : (
        <div className="@container/usage-history space-y-6">
          <Chart title={copy.cpu} data={view.cpu} series={view.stack} format={percent} stacked max={100} onPick={pick} />
          <Chart title={copy.memory} data={view.memory} series={view.stack} format={formatMb} stacked max={view.memoryTotal || undefined} onPick={pick} />
          <div className="grid grid-cols-1 gap-6 @min-[44rem]/usage-history:grid-cols-2">
            <Chart
              title={copy.load}
              data={view.load}
              series={[{ key: "load", name: copy.load, color: SERIES[0]! }]}
              format={(value) => value.toFixed(2)}
              onPick={pick}
            />
            <Chart
              title={copy.disk}
              data={view.disk}
              series={[{ key: "disk", name: copy.disk, color: SERIES[0]! }]}
              format={formatMb}
              max={view.diskTotal || undefined}
              onPick={pick}
            />
            <Chart
              title={copy.network}
              data={view.network}
              series={[
                { key: "rx", name: copy.received, color: SERIES[0]! },
                { key: "tx", name: copy.sent, color: SERIES[1]! },
              ]}
              format={rate}
              onPick={pick}
            />
            <Chart
              title={copy.diskIo}
              data={view.diskIo}
              series={[
                { key: "read", name: copy.read, color: SERIES[0]! },
                { key: "write", name: copy.written, color: SERIES[1]! },
              ]}
              format={rate}
              onPick={pick}
            />
          </div>

          {shown && (
            <div className="border-t border-border/50 pt-4">
              <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {interpolate(copy.processes, { time: view.timeFmt.format(new Date(shown.processMinute * 60_000)) })}
                </h3>
                <span className="text-xs text-muted-foreground">{copy.pickHint}</span>
              </div>
              {shown.processes.length === 0 ? (
                <p className="text-xs text-muted-foreground">{copy.processesEmpty}</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm tabular-nums">
                    <thead>
                      <tr className="text-left text-xs text-muted-foreground">
                        <th className="py-1.5 pr-3 font-medium">{copy.process}</th>
                        <th className="py-1.5 pr-3 font-medium">{copy.pid}</th>
                        <th className="py-1.5 pr-3 text-right font-medium">{t.servers.overview.cpu}</th>
                        <th className="py-1.5 text-right font-medium">{t.servers.overview.memory}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shown.processes.map((process) => (
                        <tr key={process.pid} className="border-t border-border/40">
                          <td className="max-w-[16rem] truncate py-1.5 pr-3 text-foreground">{process.name}</td>
                          <td className="py-1.5 pr-3 text-muted-foreground">{process.pid}</td>
                          <td className="py-1.5 pr-3 text-right text-foreground">{percent(process.cpuPercent)}</td>
                          <td className="py-1.5 text-right text-foreground">{formatMb(process.memoryMb)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
