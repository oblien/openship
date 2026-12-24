import {
  clusterDatabasePodCount,
  isProviderManagedRelease,
  resolveWorkload,
  type ClusterWorkloadStatus,
  type ClusterWorkloadConfig,
  type ClusterVolume,
} from "@repo/core";
import type { Service, ServiceContainer } from "@/lib/api/services";
import type { ProjectConnection } from "@/lib/api/connections";
import type { DeliveryTopology, ClusterDatabase } from "@repo/contracts";
import { hasSeparateApplication } from "@/lib/project-application";
import { runtimeRoleState, type RuntimeRole, type ProjectRuntimeRoles } from "@/lib/runtime-roles";
export { hasSeparateApplication } from "@/lib/project-application";

/** A projection of saved project data. Canvas positions never define infrastructure. */
export interface TopologyProject {
  id: string;
  name: string;
  framework: string;
  projectType?: "app" | "services" | "monorepo";
  environmentName?: string;
  environmentType?: string;
  activeDeploymentId?: string | null;
  activeVersion?: number | null;
  activeDeploymentStatus?: string | null;
  latestDeploymentStatus?: string | null;
  enabled?: boolean | null;
  awsRelease?: unknown;
  cloudflareRelease?: unknown;
  deployTarget?: import("@repo/core").DeployTarget;
  runtimeMode?: string | null;
  clusterId?: string | null;
  clusterConfig?: ClusterWorkloadConfig | null;
  serverName?: string | null;
  serverId?: string | null;
  isApp?: boolean;
  appTemplateId?: string | null;
  options?: { hasServer?: boolean; workloadType?: string; [key: string]: unknown };
  access?: { host: string | null; url: string | null; urls?: string[] };
  domains?: Array<{ domain: string; serviceId?: string | null; [key: string]: unknown }>;
}

export type TopologyTone = "edge" | "service" | "postgres" | "redis";
export type TopologyState =
  | "running"
  | "starting"
  | "restarting"
  | "stopped"
  | "failed"
  | "unknown"
  | "disabled"
  | "restricted"
  | "configured"
  | "pending"
  | "succeeded"
  | "cancelled"
  | "skipped";

type DeliveryService = DeliveryTopology["nodes"][number]["service"] | "oblien";

export const deliveryPresentation: Record<DeliveryService, {
  logo: string | null;
  detail: string;
  tone: "edge" | "service";
}> = {
  aws: { logo: "aws", detail: "AWS resource", tone: "service" },
  ec2: { logo: "aws-ec2-instance", detail: "EC2 instance", tone: "service" },
  cloudflare: { logo: "cloudflare", detail: "Proxied hostnames", tone: "edge" },
  worker: { logo: "cloudflare", detail: "Worker name", tone: "service" },
  cloudfront: { logo: "aws-cloudfront", detail: "Distribution hostname", tone: "edge" },
  lambda: { logo: "aws-lambda", detail: "Origin hostname", tone: "service" },
  s3: { logo: "aws-s3", detail: "Origin hostname", tone: "service" },
  alb: { logo: "aws-elb", detail: "Application Load Balancer", tone: "edge" },
  ecs: { logo: "aws-ecs", detail: "ECS on Fargate", tone: "service" },
  rds: { logo: "aws-rds", detail: "Amazon RDS", tone: "service" },
  elasticache: { logo: "aws-elasticache", detail: "Amazon ElastiCache", tone: "service" },
  efs: { logo: "aws-efs", detail: "Elastic File System", tone: "service" },
  eventbridge: { logo: "aws-eventbridge", detail: "EventBridge schedule", tone: "service" },
  external: { logo: null, detail: "Existing endpoint", tone: "service" },
  origin: { logo: null, detail: "Origin hostname", tone: "service" },
  oblien: { logo: "oblien", detail: "Public routing", tone: "edge" },
};

export interface TopologyResource {
  id: string;
  kind:
    | "delivery"
    | "application"
    | "role"
    | "service"
    | "edge"
    | "environment"
    | "linked"
    | "instance"
    | "traffic"
    | "database"
    | "volume"
    | "workflow-job"
    | "workflow-step";
  deliveryService?: DeliveryService;
  role?: RuntimeRole;
  deploymentId?: string;
  name: string;
  description: string;
  tone: TopologyTone;
  state: TopologyState;
  projectId: string;
  serviceId?: string;
  service?: Service;
  container?: ServiceContainer;
  image?: string | null;
  version?: string;
  /** Only a runtime observation may supply the number of running instances. */
  instances?: number;
  replicaStatus?: ClusterWorkloadStatus;
  clusterPod?: ClusterWorkloadStatus["pods"][number] & { role?: string };
  database?: ClusterDatabase;
  /** A logical database header whose observed members are visible on the canvas. */
  replicaGroup?: boolean;
  volume?: ClusterVolume;
  ownerName?: string;
  pending?: boolean;
  isNew?: boolean;
  /** Optional dependency depth for non-infrastructure graphs. */
  layoutColumn?: number;
  /** Expanded node content reserves its actual size in the shared layout. */
  layoutHeight?: number;
  layoutWidth?: number;
  /** Child nodes move with their parent and use parent-relative positions. */
  parentId?: string;
  /** An explicit canvas position, relative to the parent only when parentId is set. */
  layoutPosition?: { x: number; y: number };
  workflowStep?: { jobId: string; index: number; kind: "action" | "command" };
}

export interface TopologyRelation {
  id: string;
  source: string;
  target: string;
  kind: "route" | "dependency" | "binding" | "sequence";
  sourceHandle?: string;
  targetHandle?: string;
  /** Route the vertical segment through the gap before the target column. */
  targetGutter?: number;
  readOnly?: boolean;
  /** A runtime service route is not an editable public domain. */
  scope?: "instances" | "database" | "storage" | "roles" | "delivery";
  databaseId?: string;
  volumeName?: string;
  label: string;
  description: string;
  serviceId?: string;
  dependencyName?: string;
  connection?: ProjectConnection;
  pending?: boolean;
  enabled?: boolean;
}

export interface ProjectTopologyGraph {
  nodes: TopologyResource[];
  edges: TopologyRelation[];
}

export const applicationNodeId = (projectId: string) => `application:${projectId}`;
export const serviceNodeId = (serviceId: string) => `service:${serviceId}`;
export const environmentNodeId = (projectId: string) => `environment:${projectId}`;
export const databaseNodeId = (id: string) => `database:${id}`;
export const volumeNodeId = (name: string) => `volume:${name}`;

/** Auxiliary failover voters are workloads, not database data replicas. */
export function databaseInstanceStatus(database: ClusterDatabase) {
  const desired = clusterDatabasePodCount(database.config);
  const dataPods = database.observation?.pods.filter((pod) => pod.role !== "sentinel");
  const ready = dataPods?.filter((pod) => pod.ready).length;
  return {
    desired,
    ready,
    settled: database.status === "ready" && !!database.observation?.ready && ready === desired,
  };
}

export function addClusterVolumes(
  graph: ProjectTopologyGraph,
  project: TopologyProject,
  volumes: readonly ClusterVolume[],
): ProjectTopologyGraph {
  const nodes = [...graph.nodes];
  const edges = [...graph.edges];
  for (const volume of volumes) {
    nodes.push({
      id: volumeNodeId(volume.name),
      kind: "volume",
      name: volume.name,
      description: `Shared files · ${volume.sizeGiB} GiB`,
      projectId: project.id,
      tone: "service",
      volume,
      state:
        volume.robustness === "faulted" || volume.phase === "Lost"
          ? "failed"
          : volume.phase === "Deleting"
            ? "stopped"
            : volume.phase !== "Bound" || volume.robustness !== "healthy"
              ? "starting"
              : "running",
    });
    const mount = project.clusterConfig?.mounts?.find((mount) => mount.name === volume.name);
    if (mount && nodes.some((node) => node.id === applicationNodeId(project.id)))
      edges.push({
        id: `volume-connection:${volume.name}`,
        source: applicationNodeId(project.id),
        target: volumeNodeId(volume.name),
        kind: "binding",
        scope: "storage",
        volumeName: volume.name,
        label: mount.mountPath,
        description: `${mount.readOnly ? "Read-only files" : "Shared files"} at ${mount.mountPath}. Deploy the application after changing this connection.`,
      });
  }
  return { nodes, edges };
}

export function addClusterDatabases(
  graph: ProjectTopologyGraph,
  project: TopologyProject,
  databases: readonly ClusterDatabase[],
): ProjectTopologyGraph {
  const nodes = [...graph.nodes];
  const edges = [...graph.edges];
  for (const database of databases) {
    if (database.status === "deleted" || database.projectId !== project.id) continue;
    const instances = databaseInstanceStatus(database);
    const state: TopologyState =
      database.status === "ready"
        ? !database.observation
          ? "unknown"
          : instances.settled
            ? "running"
            : database.observation.ready
              ? "starting"
              : "failed"
        : ["failed", "interrupted"].includes(database.status)
          ? "failed"
          : database.status === "retained"
            ? "stopped"
            : "starting";
    nodes.push({
      id: databaseNodeId(database.id),
      kind: "database",
      name: database.name,
      projectId: project.id,
      tone: database.config.engine,
      description:
        database.config.engine === "postgres"
          ? `PostgreSQL · 1 primary${database.config.instances > 1 ? ` + ${database.config.instances - 1} read replicas` : ""}`
          : database.config.mode === "cluster"
            ? `Redis · ${database.config.instances} shards`
            : database.config.mode === "replication"
              ? `Redis · 1 primary + ${database.config.instances - 1} replicas`
              : "Redis · Standalone",
      state,
      database,
      instances: instances.ready,
    });
    if (database.envKey && nodes.some((node) => node.id === applicationNodeId(project.id)))
      edges.push({
        id: `database-connection:${database.id}`,
        source: applicationNodeId(project.id),
        target: databaseNodeId(database.id),
        kind: "binding",
        scope: "database",
        databaseId: database.id,
        label: database.envKey,
        description: `${database.envKey} connects this application to the database over its private network. Redeploy the application after changing the connection.`,
      });
    if (database.readEnvKey && nodes.some((node) => node.id === applicationNodeId(project.id)))
      edges.push({
        id: `database-read-connection:${database.id}`,
        source: applicationNodeId(project.id),
        target: databaseNodeId(database.id),
        kind: "binding",
        scope: "database",
        databaseId: database.id,
        label: database.readEnvKey,
        description: `${database.readEnvKey} connects this application to read replicas over its private network. Queries must use this connection explicitly; replicas may lag.`,
      });
  }
  return { nodes, edges };
}

export function buildDatabaseReplicaTopology(
  project: TopologyProject,
  database: ClusterDatabase,
): ProjectTopologyGraph {
  const pods = database.observation?.pods ?? [];
  const nodes: TopologyResource[] = pods.map((pod) => ({
    id: `database-pod:${database.id}:${pod.name}`,
    kind: "instance",
    projectId: project.id,
    name:
      pod.role === "primary"
        ? "Primary"
        : pod.role === "replica"
          ? "Replica"
          : pod.role === "sentinel"
            ? "Failover voter"
            : pod.name,
    description: pod.serverName ?? "Assigning a server",
    state: pod.ready ? "running" : pod.phase === "Failed" ? "failed" : "starting",
    tone: database.config.engine,
    clusterPod: pod,
  }));
  // PostgreSQL reports the actual primary. Redis roles can change independently
  // of StatefulSet names; do not invent a replication graph from pod ordinals.
  const primary = database.observation?.primary;
  const edges: TopologyRelation[] =
    primary && pods.some((pod) => pod.name === primary)
      ? pods
          .filter((pod) => pod.name !== primary)
          .map((pod) => ({
            id: `replication:${database.id}:${pod.name}`,
            source: `database-pod:${database.id}:${primary}`,
            target: `database-pod:${database.id}:${pod.name}`,
            kind: "route",
            scope: "instances",
            label: pod.role === "sentinel" ? "Failover monitoring" : "Replication",
            description:
              pod.role === "sentinel"
                ? "Sentinel monitors the primary and coordinates failover; it does not store application data."
                : database.config.engine === "postgres"
                  ? "PostgreSQL streaming replication managed by the database operator."
                  : "Redis asynchronous replication managed by the database operator.",
          }))
      : [];
  return { nodes, edges };
}

/** Expand observations only. Logical database bindings and management IDs stay unchanged. */
export function expandDatabaseReplicas(
  graph: ProjectTopologyGraph,
  project: TopologyProject,
): ProjectTopologyGraph {
  const nodes: TopologyResource[] = [];
  const edges = [...graph.edges];
  for (const resource of graph.nodes) {
    if (!resource.database) {
      nodes.push(resource);
      continue;
    }
    const members = buildDatabaseReplicaTopology(project, resource.database);
    // Sentinel voters monitor failover; they are not additional copies of the data.
    // The existing Instances view still includes them for inspection.
    const data = members.nodes
      .filter((node) => node.clusterPod?.role !== "sentinel")
      .sort((a, b) => a.id.localeCompare(b.id));
    if (
      !data.length ||
      (data.length === 1 && clusterDatabasePodCount(resource.database.config) === 1)
    ) {
      nodes.push(resource);
      continue;
    }
    const primary = data.find(
      (node) => node.clusterPod?.name === resource.database!.observation?.primary,
    );
    const remaining = data.filter((node) => node !== primary);
    const columns = remaining.length > 3 ? 2 : 1;
    const rows = Math.max(1, Math.ceil(remaining.length / columns));
    const { width, height, gapX } = DEFAULT_TOPOLOGY_NODE_LAYOUT;
    const gapY = 24,
      header = 72;
    const memberHeight = rows * height + (rows - 1) * gapY;
    const offset = primary && remaining.length ? 1 : 0;
    const memberColumns = remaining.length ? columns + offset : 1;
    nodes.push({
      ...resource,
      replicaGroup: true,
      layoutWidth: memberColumns * width + (memberColumns - 1) * gapX,
      layoutHeight: header + memberHeight,
    });
    for (const node of data) {
      const index = remaining.indexOf(node);
      nodes.push({
        ...node,
        parentId: resource.id,
        layoutPosition:
          node === primary
            ? { x: 0, y: header + (memberHeight - height) / 2 }
            : {
                x: (offset + (index % columns)) * (width + gapX),
                y: header + Math.floor(index / columns) * (height + gapY),
              },
      });
    }
    const ids = new Set(data.map((node) => node.id));
    edges.push(...members.edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target)));
  }
  return { nodes, edges };
}

export function clusterInstances(status: ClusterWorkloadStatus) {
  return [...status.pods]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((pod, index) => ({
      pod,
      name: `Instance ${index + 1}`,
      server:
        pod.serverName ?? (pod.nodeName ? "Server details unavailable" : "Assigning a server"),
      state: (pod.ready
        ? "running"
        : /BackOff|Error|Failed/.test(pod.phase)
          ? "failed"
          : pod.phase === "Succeeded"
            ? "stopped"
            : pod.phase === "Unknown"
              ? "unknown"
              : "starting") as TopologyState,
    }));
}

export function buildClusterReplicaTopology(
  project: TopologyProject,
  status: ClusterWorkloadStatus,
): ProjectTopologyGraph {
  const nodes: TopologyResource[] = clusterInstances(status).map(
    ({ pod, name, server, state }) => ({
      id: `pod:${pod.name}`,
      kind: "instance",
      projectId: project.id,
      name,
      description: server,
      tone: "service",
      clusterPod: pod,
      state,
    }),
  );
  const edges: TopologyRelation[] = [];
  if (resolveWorkload(project.options?.workloadType, project.options?.hasServer) === "web") {
    const id = `cluster-service:${project.id}`;
    for (const node of nodes)
      edges.push({
        id: `${id}:${node.id}`,
        source: id,
        target: node.id,
        kind: "route",
        scope: "instances",
        label: node.clusterPod?.ready ? "Serving" : "Not ready",
        description: "Traffic goes to healthy instances automatically.",
        enabled: node.clusterPod?.ready,
      });
    nodes.unshift({
      id,
      kind: "traffic",
      name: "Traffic distribution",
      description: "Routes to healthy instances",
      projectId: project.id,
      tone: "service",
      state: status.ready > 0 ? "running" : status.desired === 0 ? "stopped" : "starting",
    });
  }
  return { nodes, edges };
}

/** Presentation only: recognizing a logo never grants replication capabilities. */
export function servicePresentation(service: Pick<Service, "image" | "kind" | "build">): {
  tone: TopologyTone;
  label: string;
} {
  const image = service.image?.split("@")[0]?.split("/").pop()?.split(":")[0]?.toLowerCase() ?? "";
  if (["postgres", "postgresql", "pgvector", "timescaledb"].includes(image)) {
    return { tone: "postgres", label: "PostgreSQL" };
  }
  if (["redis", "valkey", "keydb", "dragonfly"].includes(image)) {
    return {
      tone: "redis",
      label: image === "redis" ? "Redis" : image === "valkey" ? "Valkey" : "Cache",
    };
  }
  if (
    [
      "mysql",
      "mariadb",
      "mongo",
      "mongodb",
      "clickhouse",
      "clickhouse-server",
      "cockroach",
    ].includes(image)
  ) {
    return { tone: "postgres", label: "Database" };
  }
  return {
    tone: "service",
    label: service.kind === "monorepo" || service.build ? "Application" : "Service",
  };
}

function containerState(
  container: ServiceContainer | undefined,
  service: Service,
  deployed: boolean,
): TopologyState {
  if (
    container &&
    ["running", "starting", "restarting", "stopped", "failed", "unknown"].includes(container.status)
  ) {
    return container.status as TopologyState;
  }
  if (!service.enabled) return "disabled";
  return deployed ? "unknown" : "configured";
}

export function buildProjectTopology({
  project,
  services: configuredServices,
  containers,
  connections,
  delivery,
  cluster,
  roles,
}: {
  project: TopologyProject;
  services: readonly Service[];
  delivery?: DeliveryTopology | null;
  /** null means the host query has not succeeded; it does not mean zero instances. */
  containers: readonly ServiceContainer[] | null;
  connections: readonly ProjectConnection[];
  cluster?: ClusterWorkloadStatus | null;
  roles?: ProjectRuntimeRoles | null;
}): ProjectTopologyGraph {
  const nodes: TopologyResource[] = [];
  const edges: TopologyRelation[] = [];
  const managed = isProviderManagedRelease(project);
  const services = managed ? [] : configuredServices;
  const serviceByName = new Map(services.map((service) => [service.name, service]));
  const liveById = new Map(containers?.map((container) => [container.serviceId, container]));
  const hasPrimaryApplication = !managed && hasSeparateApplication(project, services);
  const version = project.activeVersion != null ? `v${project.activeVersion}` : undefined;

  if (hasPrimaryApplication) {
    nodes.push({
      id: applicationNodeId(project.id),
      kind: "application",
      projectId: project.id,
      name: project.name,
      description:
        resolveWorkload(project.options?.workloadType, project.options?.hasServer) === "static"
          ? "Static application"
          : project.options?.workloadType === "worker"
            ? "Worker"
            : "Application",
      tone: "service",
      version,
      ...(cluster ? { replicaStatus: cluster, instances: cluster.ready } : {}),
      // The release record is not a live container probe.
      state:
        project.enabled === false
          ? "disabled"
          : cluster
            ? cluster.desired === 0
              ? "stopped"
              : cluster.available >= cluster.desired &&
                  cluster.observedGeneration >= cluster.generation
                ? "running"
                : "starting"
            : project.activeDeploymentId
              ? "unknown"
              : "configured",
    });
  }

  if (!managed && roles?.deploymentId && roles.deploymentId === project.activeDeploymentId) {
    for (const role of roles.roles) {
      const state = runtimeRoleState(role);
      const id = `role:${project.id}:${role.name}`;
      nodes.push({
        id,
        kind: "role",
        projectId: project.id,
        name: role.name,
        role,
        deploymentId: roles.deploymentId,
        tone: "service",
        description: `${role.kind ? role.kind[0].toUpperCase() + role.kind.slice(1) : "Role"} · ${role.replicas} replica${role.replicas === 1 ? "" : "s"}`,
        state: state === "missing" ? "failed" : state,
        instances: role.containers.some((replica) => replica.status === "unknown")
          ? undefined
          : role.containers.filter((replica) => replica.status === "running").length,
      });
      if (hasPrimaryApplication)
        edges.push({
          id: `role-release:${project.id}:${role.name}`,
          source: applicationNodeId(project.id),
          target: id,
          kind: "binding",
          scope: "roles",
          readOnly: true,
          label: "Runtime role",
          description: "Shares the application's deployment image and environment.",
        });
    }
  }

  for (const service of services) {
    const container = liveById.get(service.id);
    const presentation = servicePresentation(service);
    const state = containerState(container, service, !!project.activeDeploymentId);
    nodes.push({
      id: serviceNodeId(service.id),
      kind: "service",
      projectId: project.id,
      serviceId: service.id,
      name: service.name,
      description: presentation.label,
      tone: presentation.tone,
      state,
      service,
      container,
      image: container?.imageRef ?? service.image,
      // A service may have been carried from an older release. Its observed image
      // is authoritative; the project's latest version is not its image version.
      instances:
        container && state !== "unknown"
          ? container.containerId && state === "running"
            ? 1
            : 0
          : undefined,
    });
    for (const dependencyName of service.dependsOn ?? []) {
      const dependency = serviceByName.get(dependencyName);
      if (!dependency) continue;
      edges.push({
        id: `dependency:${service.id}:${dependency.id}`,
        source: serviceNodeId(service.id),
        target: serviceNodeId(dependency.id),
        kind: "dependency",
        label: "Starts after",
        serviceId: service.id,
        dependencyName,
        description: `${service.name} starts after ${dependency.name}. Connection credentials are configured separately.`,
      });
    }
  }

  // Show public routing only where the stored configuration actually declares it.
  const routed = services.filter((service) => service.exposed);
  const mainDomains = (project.domains ?? []).filter((domain) => !domain.serviceId);
  const mainIsPublic =
    hasPrimaryApplication && (mainDomains.length > 0 || (!routed.length && !!project.access?.host));
  if (routed.length || mainIsPublic) {
    const edgeId = `edge:${project.id}`;
    nodes.unshift({
      id: edgeId,
      kind: "edge",
      projectId: project.id,
      name: project.deployTarget === "cloud" ? "Oblien Edge" : "OpenShip Edge",
      ...(project.deployTarget === "cloud" && { deliveryService: "oblien" as const }),
      tone: "edge",
      state: "configured",
      description: "Public routing",
    });
    for (const service of routed) {
      edges.push({
        id: `route:${service.id}`,
        source: edgeId,
        target: serviceNodeId(service.id),
        kind: "route",
        label: service.customDomain || service.domain || "Public route",
        serviceId: service.id,
        description: `Public routing for ${service.name}${service.exposedPort ? ` on port ${service.exposedPort}` : ""}.`,
      });
    }
    if (mainIsPublic)
      edges.push({
        id: `route:${project.id}`,
        source: edgeId,
        target: applicationNodeId(project.id),
        kind: "route",
        label: mainDomains[0]?.domain || project.access?.host || "Public route",
        description: "Public routing for this application.",
      });
  }

  if (delivery) {
    const nodeId = (id: string) => id === "server-edge" ? `edge:${project.id}` : `delivery:${project.id}:${id}`;
    const serverEdge = nodes.find(n => n.id === nodeId("server-edge"));
    for (const item of delivery.nodes) {
      if (!managed && !serverEdge) continue;
      nodes.push({ id: nodeId(item.id), kind: "delivery", projectId: project.id,
        deliveryService: item.service, name: item.name, description: item.description,
        state: item.state, tone: deliveryPresentation[item.service].tone,
        layoutColumn: !managed && item.service === "cloudflare" ? -1 : item.column });
    }
    const byId = new Map(nodes.map(node => [node.id, node]));
    for (const route of delivery.routes) {
      const source = nodeId(route.source), target = nodeId(route.target);
      const from = byId.get(source), to = byId.get(target);
      if (!from || !to) continue;
      const kind = route.kind ?? (from.deliveryService === "eventbridge" ? "sequence"
        : from.deliveryService === "ecs" ? "binding" : "route");
      edges.push({ id: JSON.stringify([source, target, route.label]), source, target,
        kind, scope: "delivery", readOnly: true, label: route.label, description: route.label });
    }
  }

  // A project connection injects an ENVIRONMENT-scoped variable. Drawing it to
  // every API (or the selected API) would invent per-service network semantics.
  const ownedConnections = connections.filter(
    (connection) => connection.targetProjectId === project.id,
  );
  if (ownedConnections.length) {
    const environmentId = environmentNodeId(project.id);
    nodes.push({
      id: environmentId,
      kind: "environment",
      projectId: project.id,
      name: project.environmentName || project.environmentType || "Environment",
      description: "Shared environment bindings",
      tone: "service",
      state: "configured",
    });
    const linkedIds = new Set<string>();
    for (const connection of ownedConnections) {
      const linkedId = `linked:${connection.sourceProjectId}:${connection.sourceServiceId ?? "app"}`;
      if (!linkedIds.has(linkedId)) {
        linkedIds.add(linkedId);
        nodes.push({
          id: linkedId,
          kind: "linked",
          projectId: connection.sourceProjectId,
          serviceId: connection.sourceServiceId ?? undefined,
          name: connection.sourceServiceName || connection.sourceName,
          ownerName: connection.sourceName,
          description: "Linked service",
          tone: servicePresentation({ image: connection.sourceAppTemplateId, build: null }).tone,
          state: "unknown",
        });
      }
      edges.push({
        id: `binding:${connection.id}`,
        source: environmentId,
        target: linkedId,
        kind: "binding",
        label: connection.envKey,
        description: `${connection.envKey} is provided to the whole environment over ${connection.mode === "internal" ? "the private network" : "a public endpoint"}.`,
        connection,
      });
    }
  }
  return { nodes, edges };
}

export interface TopologyNodeLayout {
  width: number;
  height: number;
  gapX: number;
  gapY: number;
  align?: "center" | "start";
  /** Pack disconnected nodes beside the dependency columns, without routing edges through peers. */
  maxIndependentRows?: number;
}

export const DEFAULT_TOPOLOGY_NODE_LAYOUT: TopologyNodeLayout = {
  width: 250,
  height: 160,
  gapX: 90,
  gapY: 40,
};

/** Deterministic first layout; later refreshes preserve the user's positions. */
export function topologyPositions(
  graph: ProjectTopologyGraph,
  layout = DEFAULT_TOPOLOGY_NODE_LAYOUT,
): Record<string, { x: number; y: number }> {
  let columns = new Map<number, TopologyResource[]>();
  const positions: Record<string, { x: number; y: number }> = {};
  for (const node of graph.nodes) {
    if (node.parentId || node.layoutPosition) {
      positions[node.id] = node.layoutPosition ?? { x: 0, y: 0 };
      continue;
    }
    const column =
      node.layoutColumn ??
      (node.kind === "edge" || node.kind === "traffic"
        ? 0
        : node.kind === "linked"
          ? 3
          : node.kind === "environment" || node.tone === "postgres" || node.tone === "redis"
            ? 2
            : 1);
    columns.set(column, [...(columns.get(column) ?? []), node]);
  }
  if (layout.maxIndependentRows && layout.maxIndependentRows > 0) {
    const rows = Math.max(1, Math.floor(layout.maxIndependentRows));
    const connected = new Set(graph.edges.flatMap((edge) => [edge.source, edge.target]));
    const wrapped = new Map<number, TopologyResource[]>();
    const independent: TopologyResource[] = [];
    for (const [column, nodes] of [...columns].sort(([a], [b]) => a - b)) {
      const linked = nodes.filter((node) => connected.has(node.id));
      if (linked.length) wrapped.set(column, linked);
      independent.push(...nodes.filter((node) => !connected.has(node.id)));
    }
    const start = Math.max(-1, ...wrapped.keys()) + 1;
    for (let index = 0; index * rows < independent.length; index++)
      wrapped.set(start + index, independent.slice(index * rows, (index + 1) * rows));
    columns = wrapped;
  }
  const widths = new Map(
    [...columns].map(([column, nodes]) => [
      column,
      Math.max(layout.width, ...nodes.map((node) => node.layoutWidth ?? layout.width)),
    ]),
  );
  for (const [column, nodes] of columns) {
    const totalHeight =
      nodes.reduce((height, node) => height + (node.layoutHeight ?? layout.height), 0) +
      Math.max(0, nodes.length - 1) * layout.gapY;
    const x =
      column * (layout.width + layout.gapX) +
      [...widths]
        .filter(([other]) => other < column)
        .reduce((extra, [, width]) => extra + width - layout.width, 0);
    let y = layout.align === "start" ? 0 : (layout.height - totalHeight) / 2;
    for (const node of nodes) {
      positions[node.id] = { x, y };
      y += (node.layoutHeight ?? layout.height) + layout.gapY;
    }
  }
  return positions;
}

export function dependencyProblem(
  services: readonly Service[],
  sourceId: string,
  targetId: string,
): string | null {
  const source = services.find((service) => service.id === sourceId);
  const target = services.find((service) => service.id === targetId);
  if (!source || !target) return "Choose two services in this environment.";
  if (source.id === target.id) return "A service cannot depend on itself.";
  if (source.dependsOn?.includes(target.name)) return "This dependency already exists.";
  const byName = new Map(services.map((service) => [service.name, service]));
  const seen = new Set<string>();
  const reaches = (name: string): boolean => {
    if (name === source.name) return true;
    if (seen.has(name)) return false;
    seen.add(name);
    return (byName.get(name)?.dependsOn ?? []).some(reaches);
  };
  return reaches(target.name) ? "This would create a circular startup dependency." : null;
}
