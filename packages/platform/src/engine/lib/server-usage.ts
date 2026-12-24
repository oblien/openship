import { readServerStats, type CommandExecutor, type ServerStats } from "@repo/adapters";
import type { CloudWorkspaceUsage } from "@repo/contracts";

export function unavailableServerUsage(reason: string): CloudWorkspaceUsage {
  return {
    measuredAt: new Date().toISOString(),
    available: false,
    reason,
    cpuPercent: null,
    memoryUsedMb: null,
    memoryAvailableMb: null,
    diskUsedMb: null,
    diskAvailableMb: null,
    diskTotalMb: null,
    sharedDiskMb: null,
    projects: [],
  };
}

const MB = 1024 * 1024;

export function serverUsageGauges(stats: ServerStats) {
  return {
    cpuPercent: stats.cpu,
    memoryUsedMb: stats.memUsed / MB,
    diskUsedMb: stats.diskUsed / MB,
    diskTotalMb: stats.diskTotal / MB,
  };
}

/** Convert the shared host sample once; purchased disk is never a measurement. */
export async function sampleServerUsage(executor: CommandExecutor): Promise<CloudWorkspaceUsage> {
  const stats = await readServerStats(executor);
  return {
    ...unavailableServerUsage(""),
    available: true,
    reason: null,
    ...serverUsageGauges(stats),
    memoryAvailableMb: stats.memAvail / MB,
    diskAvailableMb: stats.diskAvail / MB,
  };
}
