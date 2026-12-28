import { dockerProjectStorage, dockerStorageTotals, readServerStats, readServerUsageDetail } from "@repo/adapters";
import type { ServerUsageConsumers, ServerUsageConsumersInput } from "@repo/contracts";
import { AppError, isGrantRestricted, NotFoundError } from "@repo/core";
import { reportCaughtError } from "@repo/core/diagnostics";
import { repos, RESOURCE_BUCKET_MINUTES } from "@repo/db";
import { roleAllowsResourceType } from "../../../authorization";
import type { ExecutionContext } from "../../../context";
import { authorization } from "../../lib/authorization";
import { readableProjects } from "../../lib/authorized-projects";
import { isLocalHostRow } from "../../lib/box-org";
import { TtlCache } from "../../lib/cache";
import { createServerDockerRuntime } from "../../lib/deployment-runtime";
import { mapWithLimit } from "../../lib/map-with-limit";
import { isControlPlaneProject } from "../../lib/resource-access";
import { withServerExecution } from "../../lib/server-execution";
import { readDockerStorage, serverUsageGauges } from "../../lib/server-usage";
import { isInfrastructureServer, requireConnectedServer } from "../system/server-access";
import { sampleTargets } from "./project-usage";
import { hostProcessShares } from "./server-usage-history";

type Project = Awaited<ReturnType<typeof repos.project.listActiveByServer>>[number];
type Measurement = Pick<ServerUsageConsumers["projects"][number], "id" | "cpuPercent" | "memoryMb" | "diskBytes" | "containers" | "storage">;
type Snapshot = Omit<ServerUsageConsumers, "projects"> & { projects: Measurement[] };

// Cache measurements only. A click on CPU then RAM, or two viewers of one
// machine, should cost the host one read. Resolve visibility anew on every call.
const snapshots = new TtlCache<Promise<Snapshot>>({ maxSize: 250 });
const TOP = 10;
const LIVE_LIMIT = 32;

function unavailable() {
  return new AppError("Resource measurements are unavailable on this host.", 503, "SERVER_USAGE_UNAVAILABLE");
}

function diagnostic(error: unknown) {
  reportCaughtError(error, "platform/engine/modules/monitoring/server-usage-consumers");
  return null;
}

// On a busy host, use the last complete sweep instead of issuing hundreds
// of one-second stats calls or ranking an arbitrary subset of containers.
async function recentSample(serverId: string, projects: Project[], includeLocal: boolean): Promise<Snapshot | null> {
  const toMinute = Math.floor(Date.now() / 60_000);
  const rows = await repos.serverUsage.querySamples({
    serverId, fromMinute: toMinute - 2 * RESOURCE_BUCKET_MINUTES, toMinute,
  });
  const host = rows.at(-1);
  if (!host?.cpuCores) return null;
  const totals = await repos.resourceUsage.projectTotalsByServer({
    serverId, projectIds: projects.map(p => p.id), width: RESOURCE_BUCKET_MINUTES,
    fromMinute: host.minute, toMinute: host.minute, includeLocal,
  });
  return {
    measuredAt: new Date(host.minute * 60_000).toISOString(),
    partial: true,
    recorded: true,
    host: {
      cpuPercent: host.cpuPercent, cpuCores: host.cpuCores,
      memoryUsedMb: host.memoryUsedMb, memoryTotalMb: host.memoryTotalMb,
      diskUsedMb: host.diskUsedMb, diskTotalMb: host.diskTotalMb,
    },
    projects: totals.map(row => ({
      id: row.projectId, cpuPercent: row.cpuSum, memoryMb: row.memorySum, diskBytes: null,
    })),
    processes: hostProcessShares(host.topProcesses, host.cpuCores),
  };
}

// One execution lease for both host measurements. Disk never walks the process table.
async function readHost(organizationId: string, serverId: string, includeProcesses: boolean) {
  return withServerExecution(organizationId, serverId, async executor => {
    const [stats, detail] = await Promise.all([
      readServerStats(executor, { perCore: includeProcesses }).catch(diagnostic),
      includeProcesses ? readServerUsageDetail(executor).catch(diagnostic) : null,
    ]);
    return {
      host: stats ? {
        ...serverUsageGauges(stats),
        cpuCores: stats.cpuCores ?? (detail?.cores || undefined),
        cpuByCore: stats.cpuByCore,
        memoryTotalMb: stats.memTotal / (1024 * 1024),
      } : undefined,
      detail,
    };
  }).catch(diagnostic);
}

async function measure(
  organizationId: string, serverId: string, projects: Project[], resource: ServerUsageConsumersInput["resource"], includeLocal: boolean,
): Promise<Snapshot> {
  const runtime = resource === "disk" || projects.length ? await createServerDockerRuntime(serverId, organizationId).catch(diagnostic) : null;
  try {
    if (resource === "disk") {
      if (!runtime) throw unavailable();
      const storage = await readDockerStorage(runtime.docker).catch(diagnostic);
      if (!storage) throw unavailable();
      const sizes = dockerProjectStorage(storage, projects);
      const reading = await readHost(organizationId, serverId, false);
      return {
        host: reading?.host,
        measuredAt: new Date().toISOString(),
        partial: sizes.some(p => p.bytes == null),
        storage: dockerStorageTotals(storage),
        processes: [],
        projects: sizes.flatMap(({ id, bytes, storage }) => bytes
          ? [{ id, cpuPercent: null, memoryMb: null, diskBytes: bytes, storage }]
          : []),
      };
    }

    const inventory = await runtime?.listAllContainers().catch(diagnostic);
    const ids = new Set(projects.map(p => p.id));
    const targets = (inventory ?? []).flatMap(container => {
      const id = container.labels["openship.project"];
      return container.state === "running" && id && ids.has(id)
        ? [{
            containerId: container.id, projectId: id, status: "running" as const,
            service: (container.labels["openship.service"] || container.labels["com.docker.compose.service"] || "").slice(0, 100),
          }]
        : [];
    });
    const overBudget = targets.length > LIVE_LIMIT;
    if (overBudget) {
      const recent = await recentSample(serverId, projects, includeLocal);
      if (recent) return recent;
      // A newly connected host may have no sweep yet. Its process list
      // is still available in a single bounded read.
    }
    const [reading, samples] = await Promise.all([
      readHost(organizationId, serverId, true),
      runtime && !overBudget ? sampleTargets(runtime, targets) : [],
    ]);
    const detail = reading?.detail;
    const cores = detail?.cores || (samples.length && runtime ? (await runtime.docker.info().catch(diagnostic))?.NCPU : 0);
    if (!detail?.cores && !samples.some(s => s.usage)) throw unavailable();
    const totals = new Map<string, Measurement & { containers: NonNullable<Measurement["containers"]> }>();
    for (const { projectId: id, service, usage } of samples) {
      if (!usage) continue;
      const cpuPercent = cores ? usage.cpuPercent / cores : null;
      const total = totals.get(id) ?? { id, cpuPercent: null, memoryMb: null, diskBytes: null, containers: [] };
      total.containers.push({ service, cpuPercent, memoryMb: usage.memoryMb });
      if (cpuPercent !== null) total.cpuPercent = (total.cpuPercent ?? 0) + cpuPercent;
      total.memoryMb = (total.memoryMb ?? 0) + usage.memoryMb;
      totals.set(id, total);
    }
    return {
      host: reading?.host,
      measuredAt: new Date().toISOString(),
      partial: overBudget || !detail?.cores || (!inventory && projects.length > 0) || samples.some(s => !s.usage),
      projects: [...totals.values()],
      processes: detail?.cores ? hostProcessShares(detail.processes, detail.cores) : [],
    };
  } finally {
    await runtime?.dispose();
  }
}

export async function getServerUsageConsumers(
  ctx: ExecutionContext, serverId: string, { resource }: ServerUsageConsumersInput,
): Promise<ServerUsageConsumers> {
  const { organizationId } = ctx;
  const server = await requireConnectedServer(ctx, serverId);
  if (!isInfrastructureServer(server)) throw new NotFoundError("Server", serverId);
  const includeLocal = await isLocalHostRow(server);
  const projects = includeLocal
    ? await repos.project.listActiveByServer(organizationId, serverId, { includeLocal: true })
    : await repos.project.listActiveByServer(organizationId, serverId);
  const key = JSON.stringify([organizationId, serverId, resource, projects.map(p => [p.id, p.activeDeploymentId])]);
  const cached = snapshots.get(key);
  const pending = cached ?? measure(organizationId, serverId, projects, resource, includeLocal);
  // Share slow in-flight reads, then start the short TTL on completion.
  if (!cached) snapshots.set(key, pending, 45);
  let snapshot: Snapshot;
  try {
    snapshot = await pending;
  } catch (error) {
    if (snapshots.get(key) === pending) snapshots.delete(key);
    throw error;
  }
  if (!cached && snapshots.get(key) === pending) {
    snapshots.set(key, pending, resource === "disk" ? 30 : 8);
  }
  const restricted = isGrantRestricted(ctx);
  const visible = await readableProjects(ctx, projects);
  const byId = new Map(visible.map(p => [p.id, p]));
  const rows = snapshot.projects.filter(row => byId.has(row.id));
  const metrics = resource === "disk" ? ["diskBytes"] as const : ["cpuPercent", "memoryMb"] as const;
  const top = new Set(metrics.flatMap(metric => rows
    .filter(row => row[metric] != null)
    .sort((a, b) => b[metric]! - a[metric]!)
    .slice(0, TOP)));
  return {
    measuredAt: snapshot.measuredAt,
    partial: snapshot.partial,
    recorded: snapshot.recorded,
    host: restricted ? undefined : snapshot.host,
    processes: restricted ? [] : snapshot.processes,
    ...(!restricted && snapshot.storage && { storage: snapshot.storage }),
    projects: await mapWithLimit([...top], 4, async row => {
      const project = byId.get(row.id)!;
      // The operation already resolved membership and the server query
      // established ownership. Only scoped principals need per-project grants.
      const can = (action: "write" | "admin") => {
        if (ctx.credential?.readOnly || isControlPlaneProject(project) || project.isProviderImport) return false;
        if (!restricted && ctx.role !== "restricted") return roleAllowsResourceType(ctx.role, "project", action);
        return authorization.checkPermissionOnResource({ ...ctx, scopeMode: "fixed" }, {
          resourceType: "project", resourceId: project.id, action,
        });
      };
      return {
        ...row,
        name: project.isApp && project.groupName ? project.groupName : project.name,
        environment: project.environmentName,
        deploymentId: project.activeDeploymentId,
        canStop: !project.disabledAt && await can("write"),
        canDelete: await can("admin"),
      };
    }),
  };
}
