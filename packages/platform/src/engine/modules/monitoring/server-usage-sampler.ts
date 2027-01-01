/**
 * Whole-host samples into `server_usage`, on the same 5-minute bucket as the
 * per-service sweep so the two series line up when the reader stacks them.
 */

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { readServerStats, readServerUsageDetail } from "@repo/adapters";
import { repos } from "@repo/db";
import { safeErrorMessage } from "@repo/core";
import { mapWithLimit } from "../../lib/map-with-limit";
import { serverUsageGauges } from "../../lib/server-usage";
import { isInfrastructureServer } from "../system/server-access";
import { monitoringStopping } from "./poll-lifecycle";
import { SERVER_CONCURRENCY } from "./health-watch-policy";
import { withServerExecution } from "../../lib/server-execution";
import { systemDebug, formatDuration } from "../../lib/system-debug";
import { bucketMinuteFor } from "./usage-sampler";

export interface ServerUsageSampleSummary {
  /** Index signature so this doubles as the job runner's JobSummary. */
  [key: string]: number;
  servers: number;
  samples: number;
  /** Servers that would not answer this tick. */
  unreachable: number;
}

/** An unavailable host leaves a gap without blocking other organizations' samples. */
export async function runServerUsageSampleSweep(): Promise<ServerUsageSampleSummary> {
  const startedAt = Date.now();
  const summary: ServerUsageSampleSummary = { servers: 0, samples: 0, unreachable: 0 };
  const minute = bucketMinuteFor(startedAt);
  await mapWithLimit(await repos.server.list(), SERVER_CONCURRENCY, async server => {
    if (monitoringStopping() || !server.organizationId || !isInfrastructureServer(server)) return;
    summary.servers++;
    try {
      const { stats, detail } = await withServerExecution(server.organizationId, server.id, async (executor) => ({
        stats: await readServerStats(executor),
        // The totals are worth keeping even when the process walk fails.
        detail: await readServerUsageDetail(executor).catch((err: unknown) => {
          observeCaughtError(err, "platform/engine/modules/monitoring/server-usage-sampler");
          return null;
        }),
      }));
      // Persist independently. A host removed mid-sweep cannot invalidate other tenants' rows.
      const inserted = await repos.serverUsage.insertSample({
        serverId: server.id,
        minute,
        ...serverUsageGauges(stats),
        cpuCores: detail?.cores ?? 0,
        load1: Number(stats.load1),
        memoryTotalMb: stats.memTotal / 1048576,
        networkRxBytes: detail?.networkRxBytes ?? 0,
        networkTxBytes: detail?.networkTxBytes ?? 0,
        diskReadBytes: detail?.diskReadBytes ?? 0,
        diskWriteBytes: detail?.diskWriteBytes ?? 0,
        topProcesses: detail?.processes ?? [],
      });
      if (inserted) summary.samples++;
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/monitoring/server-usage-sampler");
      summary.unreachable++;
      systemDebug("server-usage-sampler", `sweep:unreachable server=${server.id} ${safeErrorMessage(err)}`);
    }
  });
  systemDebug(
    "server-usage-sampler",
    `sweep:done servers=${summary.servers} samples=${summary.samples} ` +
      `unreachable=${summary.unreachable} bucket=${minute} (${formatDuration(startedAt)})`,
  );
  return summary;
}
