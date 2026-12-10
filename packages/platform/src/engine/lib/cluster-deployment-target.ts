import {
  AppError,
  KubernetesRemovedError,
  assertClusterProviderAvailable,
  validateClusterWorkload,
  type ComposeAdvanced,
} from "@repo/core";
import { repos } from "@repo/db";
import {
  SwarmRuntime,
  assertSwarmServiceConfig,
  type KubernetesApi,
} from "@repo/adapters";
import { env } from "../config";
import { inspectHostIssuedIdentity } from "./host-port-target";
import { resolveHostPortTargetIdentity } from "./host-port-target";
import { registryAuthResolver } from "../modules/credentials/registry-auth";
import { usesPrivateNetwork } from "../modules/projects/project-connection.util";
import {
  createServerDockerRuntime,
  resolveServerExecutor,
  resolveTargetPlatform,
  type DeploymentMeta,
  type ResolvedDeploymentPlatform,
} from "./deployment-runtime";

export async function requireClusterDeploymentTarget(
  organizationId: string,
  clusterId: string,
  runtimeId?: string,
) {
  if (env.CLOUD_MODE)
    throw new AppError(
      "Server clusters are available on self-hosted OpenShip.",
      404,
      "CAPABILITY_UNAVAILABLE",
    );
  const cluster = await repos.computeCluster.get(organizationId, clusterId);
  const runtime = await repos.clusterRuntime.get(organizationId, clusterId);
  // Kubernetes access is removed: a saved K3s runtime can never be used again.
  if (runtime) assertClusterProviderAvailable(runtime.provider);
  if (
    !runtime ||
    runtime.status !== "ready" ||
    !runtime.plan.clusterUid ||
    (runtimeId && runtime.id !== runtimeId)
  )
    throw new AppError(
      "This cluster is not ready for scaling, or its installation has changed. Open the cluster to review its setup.",
      409,
      "CLUSTER_NOT_READY",
    );
  if (
    cluster.serverIds.length !== runtime.plan.hosts.length ||
    runtime.plan.hosts.some((host) => !cluster.serverIds.includes(host.serverId))
  )
    throw new AppError(
      "The servers in this cluster have changed since scaling was verified. Open the cluster to review its setup.",
      409,
      "CLUSTER_RUNTIME_CHANGED",
    );
  return { cluster, runtime };
}

export async function assertClusterWorkloadSupported(input: {
  projectId: string;
  workload: string;
  volumes?: string[];
  services?: unknown[];
  framework?: string | null;
  image?: string;
  imageRepository?: string;
  provider?: "k3s" | "swarm";
}) {
  if (input.provider === "swarm") {
    if (input.workload === "static")
      throw new AppError(
        "Use a web container image to serve static files on Swarm.",
        422,
        "CLUSTER_WORKLOAD_UNSUPPORTED",
      );
    const services = (input.services ?? []) as Array<{
      image?: string | null;
      advanced?: ComposeAdvanced;
      ports?: string[];
      volumes?: string[];
      restart?: string;
    }>;
    for (const service of services)
      assertSwarmServiceConfig({ advanced: service.advanced, ports: service.ports ?? [] });
    if (
      !input.imageRepository &&
      (services.length
        ? services.some((service) => !service.image || service.advanced?.build)
        : !input.image)
    )
      throw new AppError(
        "Choose a registry repository for source builds so every Swarm node can pull the release.",
        422,
        "CLUSTER_REGISTRY_REQUIRED",
      );
  } else {
    throw new KubernetesRemovedError();
  }
  const links = [
    ...(await repos.projectConnection.listBySource(input.projectId)),
    ...(await repos.projectConnection.listByTarget(input.projectId)),
  ];
  if (links.some((link) => usesPrivateNetwork(link) && !link.sourceDatabaseId))
    throw new AppError(
      "This project has connections on a Docker private network. Configure connections reachable from the server cluster before moving this application.",
      422,
      "CLUSTER_CONNECTIONS_UNSUPPORTED",
    );
}

type ClusterTarget = Awaited<ReturnType<typeof requireClusterDeploymentTarget>>;

export interface ClusterApiConnection {
  api: KubernetesApi;
  runtime: ClusterTarget["runtime"];
  gateway: ClusterTarget["runtime"]["plan"]["hosts"][number];
  target: Awaited<ReturnType<typeof resolveServerExecutor>>;
  edgeSourceIps: string[];
}

/**
 * Kubernetes access is removed from this build. This used to read the K3s
 * admin certificate over privileged SSH and tunnel to the cluster API; now it
 * refuses before resolving any server, credential or connection.
 */
export async function openClusterApi(
  _organizationId: string,
  _clusterId: string,
  _runtimeId?: string,
): Promise<ClusterApiConnection> {
  throw new KubernetesRemovedError();
}

export async function resolveClusterDeploymentRuntime(
  snapshot: DeploymentMeta,
  organizationId?: string,
) {
  if (
    !organizationId ||
    !snapshot.clusterId ||
    !snapshot.clusterRuntimeId ||
    !snapshot.clusterProjectId ||
    !snapshot.clusterConfig
  )
    throw new AppError(
      "This deployment is missing its saved cluster target.",
      409,
      "CLUSTER_TARGET_REQUIRED",
    );
  validateClusterWorkload(snapshot.clusterConfig);
  const project = await repos.project.findByIdInOrganization(
    snapshot.clusterProjectId,
    organizationId,
  );
  if (!project) throw new AppError("Cluster project not found.", 404, "PROJECT_NOT_FOUND");
  const selected = await requireClusterDeploymentTarget(
    organizationId,
    snapshot.clusterId,
    snapshot.clusterRuntimeId,
  );
  if (selected.runtime.provider === "swarm") {
    const gateway = selected.runtime.plan.hosts[0]!;
    const target = await resolveServerExecutor(gateway.serverId, organizationId);
    if (
      !gateway.hostIdentity ||
      (await inspectHostIssuedIdentity(target.executor)) !== gateway.hostIdentity
    )
      throw new AppError(
        "The Swarm manager's machine identity changed.",
        409,
        "CLUSTER_HOST_CHANGED",
      );
    const runtime = new SwarmRuntime({
      projectId: snapshot.clusterProjectId,
      runtimeId: selected.runtime.id,
      clusterUid: selected.runtime.plan.clusterUid!,
      managerNodeId: gateway.nodeName,
      config: snapshot.clusterConfig,
      builder: () => createServerDockerRuntime(gateway.serverId, organizationId),
      resolveRegistryAuth: registryAuthResolver(organizationId),
    });
    const hostPortTarget = await resolveHostPortTargetIdentity({
      localHost: target.isLocal,
      serverId: target.id,
      executor: target.executor,
      connection: target.hostPortConnection,
    });
    return { runtime, serverId: gateway.serverId, hostPortTarget };
  }
  // requireClusterDeploymentTarget already refused every non-Swarm provider.
  throw new KubernetesRemovedError();
}

export async function resolveClusterDeploymentPlatform(
  snapshot: DeploymentMeta,
  organizationId?: string,
): Promise<ResolvedDeploymentPlatform> {
  const resolved = await resolveClusterDeploymentRuntime(snapshot, organizationId);
  try {
    const gatewayPlatform = await resolveTargetPlatform(
      "server",
      "bare",
      resolved.serverId,
      organizationId,
    );
    await gatewayPlatform.runtime.dispose?.();
    return {
      platform: { ...gatewayPlatform, runtime: resolved.runtime },
      effectiveTarget: "cluster",
      runtimeMode: "docker",
      usesManagedRouting: true,
      serverId: resolved.serverId,
      hostPortTarget: resolved.hostPortTarget,
    };
  } catch (error) {
    await resolved.runtime.dispose();
    throw error;
  }
}
