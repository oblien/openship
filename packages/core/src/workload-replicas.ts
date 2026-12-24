import { AppError } from "./errors";
import { clusterWorkloadNeedsOperator } from "./cluster-workload";
import { isStaticService, resolveSubAppRecipe } from "./sub-app-recipe";
import { parseVolumeMount } from "./volume-spec";
import type { ComposeAdvanced, DeployTarget } from "./types";
import { composeNamespaceDependencies } from "./compose-namespace";

export const MAX_WORKLOAD_REPLICAS = 100;

/** Destination eligibility only. The active runtime must also advertise replica support. */
export function isSingleServerReplicaTarget(
  target: DeployTarget | null | undefined,
  runtimeMode?: string | null,
): boolean {
  return (
    (target === "local" || target === "server") && (runtimeMode == null || runtimeMode === "docker")
  );
}

export function validateWorkloadReplicas(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_WORKLOAD_REPLICAS)
    throw new AppError("Choose between 1 and 100 instances.", 422, "WORKLOAD_REPLICAS_INVALID");
}

/** Both Compose readers map these equivalent inputs into one stored replica count. */
export function readComposeReplicas(
  service: Record<string, unknown>,
  interpolate = (value: string) => value,
): number | undefined {
  const deploy = service.deploy as Record<string, unknown> | undefined;
  const read = (value: unknown) => {
    if (value === undefined) return undefined;
    const resolved = typeof value === "string" ? interpolate(value) : value;
    if (typeof resolved !== "number" && (typeof resolved !== "string" || !/^\d+$/.test(resolved)))
      throw new AppError(
        "Compose replicas must be a whole number from 1 to 100.",
        422,
        "WORKLOAD_REPLICAS_INVALID",
      );
    const count = Number(resolved);
    validateWorkloadReplicas(count);
    return count;
  };
  const scale = read(service.scale);
  const replicas = read(deploy?.replicas);
  if (scale !== undefined && replicas !== undefined && scale !== replicas)
    throw new AppError(
      "Compose scale and deploy.replicas must agree.",
      422,
      "WORKLOAD_REPLICAS_INVALID",
    );
  const count = replicas ?? scale;
  if ((count ?? 1) > 1 && deploy?.mode !== undefined && deploy.mode !== "replicated")
    throw new AppError(
      "Application replicas require replicated deployment mode.",
      422,
      "WORKLOAD_REPLICAS_UNSUPPORTED",
    );
  if ((count ?? 1) > 1 && service.container_name)
    throw new AppError(
      "Remove container_name before running multiple instances.",
      422,
      "WORKLOAD_REPLICAS_UNSUPPORTED",
    );
  return count;
}

function exposedPortRange(entry: string) {
  const match = /^(\d+)(?:-(\d+))?(?:\/(tcp|udp))?$/.exec(entry);
  const first = Number(match?.[1]);
  const last = Number(match?.[2] ?? match?.[1]);
  if (!match || first < 1 || last > 65535 || last < first)
    throw new AppError(
      "Compose expose requires a valid TCP or UDP port or range.",
      422,
      "COMPOSE_PORT_INVALID",
    );
  return { first, last, protocol: match[3] ?? "tcp" };
}

/** Keep ranges compact in the Compose review and persisted service configuration. */
export function readComposeExposedPorts(
  value: unknown,
  interpolate = (entry: string) => entry,
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value))
    throw new AppError(
      "Compose expose must be a list of container ports.",
      422,
      "COMPOSE_PORT_INVALID",
    );
  const ports = value.map((entry) => {
    const { first, last, protocol } = exposedPortRange(interpolate(String(entry)));
    return first === last ? `${first}/${protocol}` : `${first}-${last}/${protocol}`;
  });
  return [...new Set(ports)];
}

/** Only a replicated workload needs a proxy listener for every distinct port. */
export function replicaGatewayPorts(entries: readonly string[]): string[] {
  const ports = new Set<string>();
  for (const entry of entries) {
    const { first, last, protocol } = exposedPortRange(entry);
    for (let port = first; port <= last; port++) {
      ports.add(`${port}/${protocol}`);
      if (ports.size > 128)
        throw new AppError(
          "A replica gateway supports at most 128 distinct ports.",
          422,
          "WORKLOAD_REPLICAS_UNSUPPORTED",
        );
    }
  }
  return [...ports];
}

interface ReplicaWorkload {
  workload?: string;
  framework?: string | null;
  image?: string | null;
  volumes?: readonly string[] | null;
  advanced?: ComposeAdvanced | null;
  controlPlane?: boolean;
}

/** Resolve inherited stack commands identically for the inspector, admission and release. */
export function serviceReplicaWorkload(
  service: Parameters<typeof resolveSubAppRecipe>[0] &
    Pick<ReplicaWorkload, "image" | "volumes" | "advanced">,
  defaults: Parameters<typeof resolveSubAppRecipe>[1],
  controlPlane: boolean,
): ReplicaWorkload {
  return {
    workload: isStaticService(resolveSubAppRecipe(service, defaults)) ? "static" : undefined,
    framework: service.framework,
    image: service.image,
    volumes: service.volumes,
    advanced: service.advanced,
    controlPlane,
  };
}

/** Shared by the editor, admission and Docker. Replicas never imply database replication. */
export function workloadReplicaUnsupportedReason(input: ReplicaWorkload): string | null {
  if (input.controlPlane)
    return "The OpenShip control plane cannot be replicated through application scaling.";
  if (input.workload === "static") return "Static files have no application process to replicate.";
  if (clusterWorkloadNeedsOperator(input.framework, input.image))
    return "Use database management for synchronized database replicas and failover.";
  if (input.volumes?.some((value) => !parseVolumeMount(value).options.includes("ro")))
    return "Multiple instances require stateless storage. Remove writable mounts or make them read-only first.";
  if (input.advanced?.networkMode || input.advanced?.pidMode)
    return "Shared network or process namespaces cannot be used with multiple instances.";
  if (input.advanced?.gpus || input.advanced?.runtime)
    return "GPU allocation must be configured per instance before scaling this workload.";
  return null;
}

export function assertWorkloadReplicas(replicas: number, input: ReplicaWorkload): void {
  validateWorkloadReplicas(replicas);
  if (replicas === 1) return;
  const reason = workloadReplicaUnsupportedReason(input);
  if (reason) throw new AppError(reason, 422, "WORKLOAD_REPLICAS_UNSUPPORTED");
}

export function assertWorkloadReplicaTopology(
  services: readonly {
    name: string;
    replicas?: number | null;
    advanced?: ComposeAdvanced | null;
  }[],
): void {
  const replicated = new Set(
    services.filter((service) => (service.replicas ?? 1) > 1).map((service) => service.name),
  );
  for (const service of services) {
    const shared = composeNamespaceDependencies(service.advanced).find((name) =>
      replicated.has(name),
    );
    if (shared)
      throw new AppError(
        `Service "${service.name}" shares a namespace with "${shared}". Remove that dependency before adding instances.`,
        422,
        "WORKLOAD_REPLICAS_UNSUPPORTED",
      );
  }
}
