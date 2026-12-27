/**
 * Resource usage over time — the read side of `resource_usage`.
 *
 * Three things here are less obvious than they look, and each has a wrong version
 * that produces a plausible-looking chart:
 *
 * 1. **"All" is summed, not stored.** No project-total row exists, so All is the
 *    per-bucket sum across services. A stored total would be a redundant copy free to
 *    drift, and wrong the moment a service is added or removed mid-window.
 *
 * 2. **Network counters are cumulative, so the series is a DIFFERENCE.** The runtimes
 *    report bytes since container start. Plotting them raw gives a monotonic ramp that
 *    says nothing; differencing consecutive buckets gives throughput. A restart resets
 *    the counter, so a negative difference means "restarted", not "negative traffic" —
 *    clamped to 0.
 *
 * 3. **Gaps must survive aggregation.** The output walks the full bucket range rather
 *    than the rows present, so a stretch with no samples (host down, sampler skipped)
 *    renders as explicit zero buckets instead of silently compressing the x-axis and
 *    making an outage look like continuous service.
 */

import { repos, RESOURCE_BUCKET_MINUTES, SINGLE_APP_SERVICE_KEY } from "@repo/db";
import { NotFoundError } from "@repo/core";
import type { ExecutionContext as RequestContext } from "@repo/platform";
import { composeMonitor } from "./aws/compose";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface UsageHistoryBucket {
  /** Bucket start, epoch minutes. */
  minute: number;
  /** Average per-core CPU percent over the bucket. >100 is valid on a multi-core box. */
  cpuPercent: number;
  /** Average resident memory over the bucket, MB. */
  memoryMb: number;
  /** Bytes moved DURING this bucket (differenced from the cumulative counters). */
  networkRxBytes: number;
  networkTxBytes: number;
  /** False when no sample landed here — lets the UI render a gap rather than a zero. */
  hasData: boolean;
}

export interface UsageHistoryResult {
  buckets: UsageHistoryBucket[];
  /** Selectable series, for the All | service picker. */
  services: Array<{ serviceKey: string; name: string }>;
  /** Width of each returned bucket in minutes (>= RESOURCE_BUCKET_MINUTES). */
  granularityMinutes: number;
  /** Which series this is: a serviceKey, or null for All. */
  serviceKey: string | null;
}

/**
 * Target bucket count for a chart. Wider windows aggregate up to stay near this —
 * a 7-day window at raw 5-minute resolution is 2016 points, which is both slow to
 * ship and unreadable at chart width.
 */
const TARGET_BUCKETS = 180;

/** Roll up to a multiple of the base width so bucket edges always line up. */
function granularityFor(fromMinute: number, toMinute: number): number {
  const span = Math.max(1, toMinute - fromMinute);
  const ideal = span / TARGET_BUCKETS;
  const steps = Math.max(1, Math.ceil(ideal / RESOURCE_BUCKET_MINUTES));
  return steps * RESOURCE_BUCKET_MINUTES;
}

export function floorTo(minute: number, width: number): number {
  return Math.floor(minute / width) * width;
}

/** Align service and server charts to the same inclusive range of complete buckets. */
export function usageHistoryWindow(opts: { from?: string; to?: string }, cloudWatch = false) {
  const toMs = opts.to ? new Date(opts.to).getTime() : Date.now();
  const fromMs = opts.from ? new Date(opts.from).getTime() : toMs - 86_400_000;
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return null;

  const from = Math.floor(fromMs / 60_000);
  const to = Math.floor(toMs / 60_000);
  let width = granularityFor(from, to);
  // Older CloudWatch series must use an hourly period or a multiple of it.
  if (cloudWatch && Date.now() - fromMs >= 63 * 86_400_000) width = Math.ceil(width / 60) * 60;
  const fromMinute = floorTo(from, width);
  const toMinute = floorTo(to, width);
  const throughMinute = toMinute + width - 1;
  // The database stores signed 32-bit epoch minutes.
  if (fromMinute < -2_147_483_648 || throughMinute > 2_147_483_647) return null;
  return { fromMinute, toMinute, throughMinute, width, toMs };
}

// ─── Read ────────────────────────────────────────────────────────────────────

export async function getProjectUsageHistory(
  ctx: RequestContext,
  projectId: string,
  opts: { from?: string; to?: string; serviceKey?: string } = {},
): Promise<UsageHistoryResult> {
  const project = await repos.project.findById(projectId);
  if (!project || project.organizationId !== ctx.organizationId) {
    throw new NotFoundError("Project", projectId);
  }

  const services = await repos.service.listByProject(projectId);
  const selectable = services.map((s) => ({ serviceKey: s.id, name: s.name }));

  const empty: UsageHistoryResult = {
    buckets: [],
    services: selectable,
    granularityMinutes: RESOURCE_BUCKET_MINUTES,
    serviceKey: opts.serviceKey ?? null,
  };
  const window = usageHistoryWindow(opts, project.awsRelease?.kind === "compose");
  if (!window) return empty;
  const { fromMinute, toMinute, width, toMs } = window;
  let monitor: Awaited<ReturnType<typeof composeMonitor>>;
  if (project.awsRelease?.kind === "compose") {
    const { findActiveDeployment } = await import("../../lib/active-deployment");
    const active = await findActiveDeployment(project);
    if (!active) return empty;
    monitor = await composeMonitor(project, active);
    if (!monitor) return empty;
  }

  // A serviceKey the caller doesn't own must not silently return another project's
  // data. Validated against this project's own services (plus the single-app
  // sentinel); anything else falls back to All rather than erroring, matching how the
  // traffic resolver treats an untracked domain.
  const validKeys = new Set([...selectable.map((s) => s.serviceKey), SINGLE_APP_SERVICE_KEY]);
  const serviceKey =
    opts.serviceKey && validKeys.has(opts.serviceKey) ? opts.serviceKey : undefined;

  if (monitor) {
    const series = await monitor.metrics(fromMinute * 60_000, toMs, width * 60);
    const selectedName = selectable.find(s => s.serviceKey === serviceKey)?.name;
    const byTime = new Map<number, UsageHistoryBucket>();
    for (let minute = fromMinute; minute <= toMinute; minute += width) {
      byTime.set(minute, { minute, cpuPercent: 0, memoryMb: 0,
        networkRxBytes: 0, networkTxBytes: 0, hasData: false });
    }
    for (const service of series) {
      if (selectedName && selectedName !== service.name) continue;
      for (const point of service.points) {
        const bucket = byTime.get(floorTo(point.timestamp / 60_000, width));
        if (!bucket || point.cpuPercent === undefined || point.memoryMb === undefined) continue;
        bucket.cpuPercent += point.cpuPercent;
        bucket.memoryMb += point.memoryMb;
        bucket.hasData = true;
      }
    }
    return {
      buckets: [...byTime.values()],
      services: selectable.filter(s => series.some(metric => metric.name === s.name)),
      granularityMinutes: width, serviceKey: serviceKey ?? null,
    };
  }

  const rows = await repos.resourceUsage.querySamples({
    projectId,
    serviceKey,
    fromMinute,
    toMinute: window.throughMinute,
  });

  // ── Difference the cumulative network counters, PER SERIES ────────────────
  //
  // Per series, not globally: services' counters are independent, and differencing
  // across an interleaved stream would subtract one service's total from another's.
  const lastNet = new Map<string, { rx: number; tx: number }>();
  const deltas = rows.map((r) => {
    const prev = lastNet.get(r.serviceKey);
    lastNet.set(r.serviceKey, { rx: r.networkRxBytes, tx: r.networkTxBytes });
    return {
      ...r,
      // Clamp at 0: a counter that went backwards means the container restarted, not
      // that it un-sent bytes. First sample of a series has no predecessor → 0.
      rxDelta: prev ? Math.max(0, r.networkRxBytes - prev.rx) : 0,
      txDelta: prev ? Math.max(0, r.networkTxBytes - prev.tx) : 0,
    };
  });

  // ── Accumulate into output buckets ────────────────────────────────────────
  //
  // CPU and memory are AVERAGED, network is SUMMED — they answer different questions
  // ("how loaded was it" vs "how much moved"). Averaging bytes would understate a
  // wide bucket; summing a gauge would be meaningless.
  //
  // For All, each bucket's CPU is the sum across services, then averaged over the
  // number of sample ROUNDS in the bucket — so a 3-service stack sampled twice in a
  // 15-minute bucket reports the stack's typical load, not 6x it.
  interface Acc {
    cpuSum: number;
    memSum: number;
    rx: number;
    tx: number;
    /** Distinct sample rounds (bucket minutes) seen, the divisor for the averages. */
    rounds: Set<number>;
  }
  const acc = new Map<number, Acc>();
  for (const r of deltas) {
    const key = floorTo(r.minute, width);
    let a = acc.get(key);
    if (!a) {
      a = { cpuSum: 0, memSum: 0, rx: 0, tx: 0, rounds: new Set() };
      acc.set(key, a);
    }
    a.cpuSum += r.cpuPercent;
    a.memSum += r.memoryMb;
    a.rx += r.rxDelta;
    a.tx += r.txDelta;
    a.rounds.add(r.minute);
  }

  // Walk the FULL range so gaps are explicit zero buckets, not a compressed axis.
  const buckets: UsageHistoryBucket[] = [];
  for (let m = fromMinute; m <= toMinute; m += width) {
    const a = acc.get(m);
    const rounds = a ? a.rounds.size : 0;
    buckets.push({
      minute: m,
      cpuPercent: rounds > 0 ? Math.round((a!.cpuSum / rounds) * 100) / 100 : 0,
      memoryMb: rounds > 0 ? Math.round((a!.memSum / rounds) * 100) / 100 : 0,
      networkRxBytes: a?.rx ?? 0,
      networkTxBytes: a?.tx ?? 0,
      hasData: rounds > 0,
    });
  }

  return {
    buckets,
    services: selectable,
    granularityMinutes: width,
    serviceKey: serviceKey ?? null,
  };
}
