import dynamic from "next/dynamic";
import { useState } from "react";
import type { ServerMetric } from "@/components/servers/ServerResourceInspector";
import { formatBytes } from "@/lib/formatBytes";
import { Icon as UiIcon, type IconName } from "@repo/ui/icons";
import type { ComponentStatus, ServerStats } from "@/lib/api/system";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";

const ServerResourceInspector = dynamic(() => import("@/components/servers/ServerResourceInspector"));

function formatUptime(seconds: string): string {
  const s = Math.floor(parseFloat(seconds));
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

/**
 * Usage bar. Neutral foreground tone by default - amber when the value
 * climbs past 70%, red past 90%. The colour is a function of the data,
 * not arbitrary per-metric branding.
 */
function UsageBar({ pct }: { pct: number }) {
  const tone =
    pct >= 90
      ? "bg-danger-solid"
      : pct >= 70
        ? "bg-warning-solid"
        : "bg-foreground/60";
  return (
    <span className="block h-1.5 bg-muted rounded-full overflow-hidden mt-3">
      <span
        className={`block h-full rounded-full transition-all duration-700 ease-out ${tone}`}
        style={{ width: `${Math.min(pct, 100)}%` }}
      />
    </span>
  );
}

function StatCard({
  icon: Icon,
  label,
  value,
  sub,
  pct,
  onInspect,
}: {
  icon: IconName;
  label: string;
  value: string;
  sub?: string;
  pct?: number;
  onInspect?: () => void;
}) {
  const Card = onInspect ? "button" : "div";
  return (
    <Card
      type={onInspect ? "button" : undefined}
      aria-haspopup={onInspect ? "dialog" : undefined}
      onClick={onInspect}
      className={`min-w-0 bg-card rounded-2xl p-5 text-start ${onInspect ? "group cursor-pointer transition-colors hover:bg-muted/70 focus-visible:outline-2 focus-visible:outline-ring" : ""}`}
    >
      <span className="flex items-center gap-2 mb-3">
        <UiIcon name={Icon}
          className="size-4 text-muted-foreground"
        />
        <span className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
          {label}
        </span>
        {onInspect && <UiIcon name="arrow-up-right" className="ms-auto size-4 text-muted-foreground group-hover:text-foreground" />}
      </span>
      <span className="block text-2xl font-semibold text-foreground tracking-tight tabular-nums">
        {value}
      </span>
      {sub && (
        <span className="block text-xs text-muted-foreground mt-1 tabular-nums">{sub}</span>
      )}
      {pct != null && <UsageBar pct={pct} />}
    </Card>
  );
}

export function OverviewTab({
  stats,
  components,
  checking,
  monitorConnected,
  monitorError,
  onReconnectMonitor,
  showComponents = true,
  inspectServerId,
}: {
  stats: ServerStats | null;
  components: ComponentStatus[];
  checking: boolean;
  monitorConnected: boolean;
  monitorError: string | null;
  onReconnectMonitor: () => void;
  showComponents?: boolean;
  inspectServerId?: string;
}) {
  const { t } = useI18n();
  const [metric, setMetric] = useState<ServerMetric | null>(null);
  const inspect = (key: ServerMetric) => inspectServerId ? () => setMetric(key) : undefined;
  const healthyCount = components.filter((c) => c.healthy).length;
  const totalCount = components.length;
  const allHealthy = totalCount > 0 && healthyCount === totalCount;
  const unhealthyCount = totalCount - healthyCount;

  const memPct =
    stats && stats.memTotal > 0
      ? Math.round((stats.memUsed / stats.memTotal) * 100)
      : null;
  const diskPct =
    stats && stats.diskTotal > 0
      ? Math.round((stats.diskUsed / stats.diskTotal) * 100)
      : null;

  return (
    <div className="@container/server-overview space-y-6">
      {(monitorError || (!monitorConnected && stats)) && <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-muted/40 p-4 text-sm"><p className="min-w-0 break-words text-muted-foreground">{monitorError ?? t.billing.resourceOverview.unavailable}</p><Button size="sm" variant="secondary" onClick={onReconnectMonitor}>{t.billing.plansRoute.tryAgain}</Button></div>}
      {/* Stat cards - neutral icons; the bar tone is the only thing that
          changes with the data, so resting state is calm and high usage
          stands out. */}
      <div className="grid grid-cols-2 @min-[44rem]/server-overview:grid-cols-4 gap-4">
        <StatCard
          icon={"cpu"}
          onInspect={inspect("cpu")}
          label={t.servers.overview.cpu}
          value={stats ? `${stats.cpu}%` : "-"}
          sub={
            stats
              ? interpolate(t.servers.overview.load, {
                  load1: String(stats.load1),
                  load5: String(stats.load5),
                  load15: String(stats.load15),
                })
              : undefined
          }
          pct={stats?.cpu ?? undefined}
        />
        <StatCard
          icon={"memory"}
          onInspect={inspect("memory")}
          label={t.servers.overview.memory}
          value={stats ? `${memPct}%` : "-"}
          sub={
            stats
              ? interpolate(t.servers.overview.usageOf, {
                  used: formatBytes(stats.memUsed),
                  total: formatBytes(stats.memTotal),
                })
              : undefined
          }
          pct={memPct ?? undefined}
        />
        <StatCard
          icon={"hard-drive"}
          onInspect={inspect("disk")}
          label={t.servers.overview.disk}
          value={stats ? `${diskPct}%` : "-"}
          sub={
            stats
              ? interpolate(t.servers.overview.usageOf, {
                  used: formatBytes(stats.diskUsed),
                  total: formatBytes(stats.diskTotal),
                })
              : undefined
          }
          pct={diskPct ?? undefined}
        />
        <StatCard
          icon={"clock"}
          label={t.servers.overview.uptime}
          value={stats ? formatUptime(stats.uptime) : "-"}
          sub={stats ? t.servers.overview.sinceLastBoot : undefined}
        />
      </div>

      {metric && inspectServerId && (
        <ServerResourceInspector
          key={inspectServerId}
          serverId={inspectServerId}
          initialMetric={metric}
          onClose={() => setMetric(null)}
        />
      )}

      {/* Components - inline-header card pattern matching the rest of
          the dashboard. No icon-in-emerald-circle; just a small muted
          icon next to the heading. */}
      {showComponents && <div className="bg-card rounded-2xl p-5">
        <div className="flex items-center justify-between gap-3 mb-4">
          <div className="flex items-center gap-2 min-w-0">
            <UiIcon name="activity"
              className="size-4 text-muted-foreground shrink-0"
            />
            <h2 className="font-semibold text-foreground text-sm">
              {t.servers.overview.components}
            </h2>
          </div>
          <span className="text-xs text-muted-foreground tabular-nums shrink-0">
            {checking
              ? t.servers.overview.checking
              : allHealthy
                ? t.servers.overview.allOperational
                : totalCount > 0
                  ? interpolate(t.servers.overview.unhealthyOf, {
                      unhealthy: String(unhealthyCount),
                      total: String(totalCount),
                    })
                  : t.servers.overview.noData}
          </span>
        </div>

        {checking && totalCount === 0 ? (
          <div className="flex items-center justify-center py-8">
            <UiIcon name="spinner" className="size-4 animate-spin text-muted-foreground" />
          </div>
        ) : totalCount > 0 ? (
          <div className="divide-y divide-border/40 -mx-5">
            {components.map((comp) => (
              <div
                key={comp.name}
                className="flex items-center gap-3 px-5 py-3"
              >
                {comp.healthy ? (
                  <UiIcon name="check-circle"
                    className="size-4 text-success shrink-0"
                  />
                ) : (
                  <UiIcon name="x-circle"
                    className="size-4 text-danger shrink-0"
                  />
                )}
                <span className="text-sm text-foreground flex-1 truncate">
                  {comp.label || comp.name}
                </span>
                {comp.version && (
                  <span className="text-xs font-mono text-muted-foreground bg-muted/60 px-1.5 py-0.5 rounded">
                    v{comp.version}
                  </span>
                )}
                <span
                  className={`text-xs font-medium ${
                    comp.healthy
                      ? "text-success"
                      : "text-danger"
                  }`}
                >
                  {comp.healthy ? t.servers.overview.healthy : t.servers.overview.unhealthy}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground text-center py-6">
            {t.servers.overview.noHealthData}
          </p>
        )}
      </div>}
    </div>
  );
}
