/**
 * Whole-host samples into `server_usage`, on the same 5-minute bucket as the
 * per-service sweep so the two series line up when the reader stacks them.
 */

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { readServerStats, readServerUsageDetail } from "@repo/adapters";
import { repos, type NewServerUsage } from "@repo/db";
import { safeErrorMessage } from "@repo/core";
import { env } from "../../config/env";
import { withServerExecution } from "../../lib/server-execution";
import { systemDebug, formatDuration } from "../../lib/system-debug";
import { bucketMinuteFor } from "./usage-sampler";

const MB = 1024 * 1024;

export interface ServerUsageSampleSummary {
  /** Index signature so this doubles as the job runner's JobSummary. */
  [key: string]: number;
  servers: number;
  samples: number;
  /** Servers that would not answer this tick. */
  unreachable: number;
}

/**
 * Sample every connected server. Never throws: a box that won't answer contributes
 * nothing for this tick, which the reader shows as a gap.
 *
 * Provider-managed servers are left out, as they are for the traffic scrape: reading
 * one means waking it, and an idle managed server must stay idle.
 */
export async function runServerUsageSampleSweep(): Promise<ServerUsageSampleSummary> {
  const startedAt = Date.now();
  const summary: ServerUsageSampleSummary = { servers: 0, samples: 0, unreachable: 0 };
  const servers = (await repos.server.list()).filter(
    (server) => server.organizationId && !server.workspaceId && server.purpose !== "migration_source" && (!env.CLOUD_MODE || !server.isLocal),
  );
  const minute = bucketMinuteFor(Date.now());
  const rows: NewServerUsage[] = [];

  // SERIAL across servers, for the reason the per-service sweep is: nothing waits on
  // this, and opening every connection at once is how a metrics job becomes an outage.
  for (const server of servers) {
    summary.servers++;
    try {
      const { stats, detail } = await withServerExecution(server.organizationId!, server.id, async (executor) => ({
        stats: await readServerStats(executor),
        // The totals are worth keeping even when the process walk fails.
        detail: await readServerUsageDetail(executor).catch((err: unknown) => {
          observeCaughtError(err, "platform/engine/modules/monitoring/server-usage-sampler");
          return null;
        }),
      }));
      rows.push({
        serverId: server.id,
        minute,
        cpuPercent: stats.cpu,
        cpuCores: detail?.cores ?? 0,
        load1: Number(stats.load1),
        memoryUsedMb: stats.memUsed / MB,
        memoryTotalMb: stats.memTotal / MB,
        diskUsedMb: stats.diskUsed / MB,
        diskTotalMb: stats.diskTotal / MB,
        networkRxBytes: detail?.networkRxBytes ?? 0,
        networkTxBytes: detail?.networkTxBytes ?? 0,
        diskReadBytes: detail?.diskReadBytes ?? 0,
        diskWriteBytes: detail?.diskWriteBytes ?? 0,
        topProcesses: detail?.processes ?? [],
      });
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/monitoring/server-usage-sampler");
      summary.unreachable++;
      systemDebug("server-usage-sampler", `sweep:unreachable server=${server.id} ${safeErrorMessage(err)}`);
    }
  }

  await repos.serverUsage.insertSamples(rows);
  summary.samples = rows.length;
  systemDebug(
    "server-usage-sampler",
    `sweep:done servers=${summary.servers} samples=${summary.samples} ` +
      `unreachable=${summary.unreachable} bucket=${minute} (${formatDuration(startedAt)})`,
  );
  return summary;
}
