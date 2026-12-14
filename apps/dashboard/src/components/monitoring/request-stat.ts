import type { Dictionary } from "@/i18n";
import { interpolate } from "@/components/i18n-provider";
import type { AnalyticsData } from "@/hooks/useProjectEndpoints";
import { formatCount } from "./format";

export function requestStat(
  t: Dictionary,
  provider: string | null,
  summary?: AnalyticsData["summary"],
  hostname?: string | null,
) {
  const total = formatCount(summary?.totalRequests ?? 0);
  if (provider) {
    return {
      label: interpolate(t.projects.stats.providerRequests, { provider }),
      icon: "globe" as const,
      value: total,
      subtext: [hostname ?? t.projects.monitoring.allDomains, t.projectDetail.general.traffic.last24Hours].join(" · "),
    };
  }
  return {
    label: t.projects.stats.serverRequests,
    icon: "server" as const,
    value: total,
    subtext: summary ? interpolate(t.projects.stats.requestsSubtext, {
      total,
      avg: String(summary.avgRequestsPerHour),
    }) : undefined,
  };
}
