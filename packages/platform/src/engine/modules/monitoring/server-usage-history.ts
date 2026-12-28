/**
 * Whole-server usage over time, and who was using it — the read side of `server_usage`.
 *
 * The host's own reading is the total. Each project's share comes from the
 * `resource_usage` rows the per-service sweep already stores, and whatever the
 * projects do not explain is reported as "other" rather than left for the reader to
 * guess: the system itself, services no project owns, and projects this caller cannot
 * read. Without that row a chart shows apps adding up to 30% of a server sitting at 90%.
 *
 * Every CPU figure returned is a share of the whole server. `resource_usage` and the
 * process list store per-core percent. Each reading uses the host size at that time.
 */

import { repos, RESOURCE_BUCKET_MINUTES, type ServerUsageRow } from "@repo/db";
import { isGrantRestricted, NotFoundError } from "@repo/core";
import type { ServerUsageHistory } from "@repo/contracts";
import type { ExecutionContext } from "../../../context";
import { readableServerProjects } from "../../lib/authorized-projects";
import { isLocalHostRow } from "../../lib/box-org";
import { isInfrastructureServer } from "../system/server-access";
import { floorTo, usageHistoryWindow } from "./usage-history";

type Bucket = ServerUsageHistory["buckets"][number];

const round = (value: number) => Math.round(value * 100) / 100;

export function hostProcessShares(processes: Bucket["processes"], cores: number) {
  return processes.map(({ pid, name, memoryMb, threads, cpuSeconds, cpuPercent }) => ({
    pid, name, memoryMb, threads, cpuSeconds, cpuPercent: cores ? round(cpuPercent / cores) : 0,
  }));
}

export async function getServerUsageHistory(
  ctx: ExecutionContext,
  serverId: string,
  opts: { from?: string; to?: string } = {},
): Promise<ServerUsageHistory> {
  const server = await repos.server.getInOrganization(serverId, ctx.organizationId);
  if (!server || !isInfrastructureServer(server)) throw new NotFoundError("Server", serverId);

  const window = usageHistoryWindow(opts);
  if (!window) return { granularityMinutes: RESOURCE_BUCKET_MINUTES, projects: [], buckets: [] };
  const { fromMinute, toMinute, width } = window;
  const includeLocal = await isLocalHostRow(server);
  const projects = await readableServerProjects(ctx, serverId, { includeLocal });
  // Host processes cannot be attributed to a granted project. Match live Activity.
  const includeProcesses = !isGrantRestricted(ctx);
  const range = { serverId, fromMinute, toMinute: window.throughMinute };
  const [hostRows, projectRows] = await Promise.all([
    repos.serverUsage.querySamples(range),
    repos.resourceUsage.projectTotalsByServer({ ...range, width, projectIds: projects.map(p => p.id), includeLocal }),
  ]);

  // ── Host: average the gauges, difference and sum the counters ──────────────
  const host = new Map<number, {
    rows: ServerUsageRow[];
    shares: Bucket["projects"];
    seconds: number;
    rx: number;
    tx: number;
    read: number;
    write: number;
  }>();
  let previous: ServerUsageRow | undefined;
  for (const row of hostRows) {
    const key = floorTo(row.minute, width);
    let acc = host.get(key);
    if (!acc) host.set(key, (acc = { rows: [], shares: [], seconds: 0, rx: 0, tx: 0, read: 0, write: 0 }));
    acc.rows.push(row);
    // Missing detail is stored as zero counters and zero cores. Never turn
    // the next valid reading into all traffic since the last boot.
    if (previous && previous.cpuCores > 0 && row.cpuCores > 0 && row.minute - previous.minute === RESOURCE_BUCKET_MINUTES) {
      // A counter that went backwards means the server rebooted, not negative traffic.
      acc.seconds += RESOURCE_BUCKET_MINUTES * 60;
      acc.rx += Math.max(0, row.networkRxBytes - previous.networkRxBytes);
      acc.tx += Math.max(0, row.networkTxBytes - previous.networkTxBytes);
      acc.read += Math.max(0, row.diskReadBytes - previous.diskReadBytes);
      acc.write += Math.max(0, row.diskWriteBytes - previous.diskWriteBytes);
    }
    previous = row;
  }

  // Use the host's denominator for every project. A worker active for one of
  // twelve measurements should only contribute a twelfth of its peak load.
  for (const row of projectRows) {
    const bucket = host.get(row.minute);
    if (bucket) bucket.shares.push({
      id: row.projectId,
      cpuPercent: round(row.cpuSum / bucket.rows.length),
      memoryMb: round(row.memorySum / bucket.rows.length),
    });
  }

  // Walk the FULL range so an unreachable stretch is an explicit gap.
  const buckets: Bucket[] = [];
  for (let minute = fromMinute; minute <= toMinute; minute += width) {
    const acc = host.get(minute);
    if (!acc) {
      buckets.push({
        minute, hasData: false, cpuPercent: 0, load1: 0,
        memoryUsedMb: 0, memoryTotalMb: 0, diskUsedMb: 0, diskTotalMb: 0,
        counterSeconds: 0, processMinute: minute,
        networkRxBytes: 0, networkTxBytes: 0, diskReadBytes: 0, diskWriteBytes: 0,
        projects: [], otherCpuPercent: 0, otherMemoryMb: 0, processes: [],
      });
      continue;
    }
    const rows = acc.rows;
    const mean = (pick: (row: ServerUsageRow) => number) =>
      rows.reduce((sum, row) => sum + pick(row), 0) / rows.length;
    const last = rows[rows.length - 1]!;
    const busiest = rows.reduce((top, row) => (row.cpuPercent > top.cpuPercent ? row : top));
    const cpuPercent = mean(row => row.cpuPercent);
    const memoryUsedMb = mean(row => row.memoryUsedMb);
    const { shares } = acc;
    buckets.push({
      minute,
      hasData: true,
      cpuPercent: round(cpuPercent),
      load1: round(mean((row) => row.load1)),
      memoryUsedMb: round(memoryUsedMb),
      memoryTotalMb: round(last.memoryTotalMb),
      diskUsedMb: round(mean((row) => row.diskUsedMb)),
      diskTotalMb: round(last.diskTotalMb),
      counterSeconds: acc.seconds,
      networkRxBytes: acc.rx,
      networkTxBytes: acc.tx,
      diskReadBytes: acc.read,
      diskWriteBytes: acc.write,
      projects: shares,
      // Clamped: the two series are sampled seconds apart, so the parts can briefly
      // add up to more than the total.
      otherCpuPercent: round(Math.max(0, cpuPercent - shares.reduce((sum, p) => sum + p.cpuPercent, 0))),
      otherMemoryMb: round(Math.max(0, memoryUsedMb - shares.reduce((sum, p) => sum + p.memoryMb, 0))),
      processMinute: busiest.minute,
      processes: includeProcesses ? hostProcessShares(busiest.topProcesses, busiest.cpuCores) : [],
    });
  }

  return { granularityMinutes: width, projects, buckets };
}
