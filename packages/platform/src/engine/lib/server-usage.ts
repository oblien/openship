import { readServerStats, type CommandExecutor, type DockerRuntime, type DockerStorageSnapshot, type ServerStats } from "@repo/adapters";
import { withTimeout } from "@repo/core";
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

/** Never ask fuse-overlayfs to size writable layers. It walks both directory
 * trees in daemon memory and keeps doing so after a caller times out. */
export async function readDockerStorage(docker: Pick<DockerRuntime["docker"], "info" | "df">): Promise<DockerStorageSnapshot | null> {
  const info = await withTimeout(docker.info(), 5_000, "Storage driver inspection timed out");
  if (info.Driver === "fuse-overlayfs") return null;
  return withTimeout(docker.df(), 15_000, "Storage inventory timed out");
}
