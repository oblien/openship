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
 * process list store per-CORE percent, so both are divided by the core count here.
 */

import { repos, RESOURCE_BUCKET_MINUTES, type ServerUsageRow } from "@repo/db";
import { NotFoundError } from "@repo/core";
import type { ServerUsageHistory } from "@repo/contracts";
import type { ExecutionContext } from "../../../context";
import { authorization } from "../../lib/authorization";
import { floorTo, granularityFor } from "./usage-history";

type Bucket = ServerUsageHistory["buckets"][number];

const round = (value: number) => Math.round(value * 100) / 100;

interface ProjectAcc {
  cpu: number;
  memory: number;
  /** Distinct sample rounds, the divisor that turns sums into "typical load". */
  rounds: Set<number>;
}

export async function getServerUsageHistory(
  ctx: ExecutionContext,
  serverId: string,
  opts: { from?: string; to?: string } = {},
): Promise<ServerUsageHistory> {
  const server = await repos.server.getInOrganization(serverId, ctx.organizationId);
  if (!server || server.workspaceId || server.purpose === "migration_source") throw new NotFoundError("Server", serverId);

  const toMs = opts.to ? new Date(opts.to).getTime() : Date.now();
  const fromMs = opts.from ? new Date(opts.from).getTime() : toMs - 24 * 60 * 60 * 1000;

  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs)
    return { granularityMinutes: RESOURCE_BUCKET_MINUTES, projects: [], buckets: [] };

  // Only projects the caller may read are named. The rest stay inside "other".
  const projects: ServerUsageHistory["projects"] = [];
  for (const project of await repos.project.listActiveByServer(ctx.organizationId, serverId)) {
    if (
      await authorization.checkPermissionOnResource(ctx, {
        resourceType: "project",
        resourceId: project.id,
        action: "read",
      })
    )
      projects.push({ id: project.id, name: project.name });
  }

  const width = granularityFor(Math.floor(fromMs / 60_000), Math.floor(toMs / 60_000));
  const fromMinute = floorTo(Math.floor(fromMs / 60_000), width);
  const toMinute = floorTo(Math.floor(toMs / 60_000), width);
  // Through the END of the last bucket, as the project reader does.
  const window = { fromMinute, toMinute: toMinute + width - 1 };

  const [hostRows, projectRows] = await Promise.all([
    repos.serverUsage.querySamples({ serverId, ...window }),
    repos.resourceUsage.querySamplesForProjects({ serverId, projectIds: projects.map((p) => p.id), ...window }),
  ]);

  // ── Host: average the gauges, difference and sum the counters ──────────────
  const host = new Map<number, { rows: ServerUsageRow[]; rx: number; tx: number; read: number; write: number }>();
  let previous: ServerUsageRow | undefined;
  for (const row of hostRows) {
    const key = floorTo(row.minute, width);
    let acc = host.get(key);
    if (!acc) host.set(key, (acc = { rows: [], rx: 0, tx: 0, read: 0, write: 0 }));
    acc.rows.push(row);
    // Missing detail is stored as zero counters and zero cores. Never turn
    // the next valid reading into all traffic since the last boot.
    if (previous && previous.cpuCores > 0 && row.cpuCores > 0 && row.minute - previous.minute === RESOURCE_BUCKET_MINUTES) {
      // A counter that went backwards means the server rebooted, not negative traffic.
      acc.rx += Math.max(0, row.networkRxBytes - previous.networkRxBytes);
      acc.tx += Math.max(0, row.networkTxBytes - previous.networkTxBytes);
      acc.read += Math.max(0, row.diskReadBytes - previous.diskReadBytes);
      acc.write += Math.max(0, row.diskWriteBytes - previous.diskWriteBytes);
    }
    previous = row;
  }

  // ── Projects: sum a project's services per round, then average the rounds ──
  const perProject = new Map<number, Map<string, ProjectAcc>>();
  for (const row of projectRows) {
    const key = floorTo(row.minute, width);
    let bucket = perProject.get(key);
    if (!bucket) perProject.set(key, (bucket = new Map()));
    let acc = bucket.get(row.projectId);
    if (!acc) bucket.set(row.projectId, (acc = { cpu: 0, memory: 0, rounds: new Set() }));
    acc.cpu += row.cpuPercent;
    acc.memory += row.memoryMb;
    acc.rounds.add(row.minute);
  }

  // Walk the FULL range so an unreachable stretch is an explicit gap.
  const buckets: Bucket[] = [];
  for (let minute = fromMinute; minute <= toMinute; minute += width) {
    const acc = host.get(minute);
    if (!acc) {
      buckets.push({
        minute, hasData: false, cpuPercent: 0, load1: 0,
        memoryUsedMb: 0, memoryTotalMb: 0, diskUsedMb: 0, diskTotalMb: 0,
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
    // 0 cores means the host did not report them: per-core figures cannot be converted,
    // so they are left out instead of being shown on the wrong scale.
    const cores = [...rows].reverse().find((row) => row.cpuCores > 0)?.cpuCores ?? 0;

    const cpuPercent = mean((row) => row.cpuPercent);
    const memoryUsedMb = mean((row) => row.memoryUsedMb);
    const shares = [...(perProject.get(minute) ?? [])].map(([id, project]) => ({
      id,
      cpuPercent: cores ? round(project.cpu / project.rounds.size / cores) : 0,
      memoryMb: round(project.memory / project.rounds.size),
    }));
    buckets.push({
      minute,
      hasData: true,
      cpuPercent: round(cpuPercent),
      load1: round(mean((row) => row.load1)),
      memoryUsedMb: round(memoryUsedMb),
      memoryTotalMb: round(last.memoryTotalMb),
      diskUsedMb: round(mean((row) => row.diskUsedMb)),
      diskTotalMb: round(last.diskTotalMb),
      networkRxBytes: acc.rx,
      networkTxBytes: acc.tx,
      diskReadBytes: acc.read,
      diskWriteBytes: acc.write,
      projects: shares,
      // Clamped: the two series are sampled seconds apart, so the parts can briefly
      // add up to more than the total.
      otherCpuPercent: round(Math.max(0, cpuPercent - shares.reduce((sum, p) => sum + p.cpuPercent, 0))),
      otherMemoryMb: round(Math.max(0, memoryUsedMb - shares.reduce((sum, p) => sum + p.memoryMb, 0))),
      processes: busiest.topProcesses.map((process) => ({
        ...process,
        cpuPercent: cores ? round(process.cpuPercent / cores) : process.cpuPercent,
      })),
    });
  }

  return { granularityMinutes: width, projects, buckets };
}
