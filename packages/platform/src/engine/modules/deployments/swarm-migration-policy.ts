import {
  AppError,
  canonicalRegistryDigest,
  clusterWorkloadNeedsOperator,
  isProviderManagedRelease,
  releaseArtifactKind,
  resolveProjectVolumes,
  type ClusterWorkloadConfig,
} from "@repo/core";
import type { Deployment, Project } from "@repo/db";
import { isOblienConfigured } from "../../lib/platform-mode";
import type { DeploymentConfigSnapshot, DeploymentTriggerInput } from "./build.service";
import { projectToClass, snapshotToClass } from "./deployment-class";

/** Server-side admission for moving the reviewed Docker release to Swarm. */
export interface DockerMigration {
  serverId: string;
  deploymentId: string;
  containerId: string;
  expectedUpdatedAt: string;
  clusterId: string;
  runtimeId: string;
  config: ClusterWorkloadConfig;
}

function isStatelessWebSnapshot(snapshot: DeploymentConfigSnapshot) {
  return (
    !snapshot.roles?.length &&
    !snapshot.volumes?.length &&
    !snapshot.composeServices?.length &&
    snapshot.serviceDeploymentMode !== "services" &&
    snapshotToClass(snapshot).workload === "web"
  );
}

// A migration changes the scheduler for one running web container. The worker
// verifies the actual Docker identity, mounts and image before publishing it.
export function dockerMigrationSource(
  project: Project,
  active: Deployment | null | undefined,
  hasServices: boolean,
) {
  const meta = active?.meta as DeploymentConfigSnapshot | null;
  // Only user-managed Docker web projects on a connected server qualify.
  if (
    !project.serverId ||
    isOblienConfigured() ||
    project.workspaceId ||
    isProviderManagedRelease(project) ||
    project.deletionInProgress ||
    project.clusterId ||
    project.disabledAt ||
    project.runtimeMode === "bare" ||
    project.appTemplateId === "openship" ||
    project.gitProvider === "upload"
  )
    return;

  if (
    hasServices ||
    project.roles?.length ||
    resolveProjectVolumes(project.volumes, project.framework).length ||
    projectToClass(project).workload !== "web" ||
    clusterWorkloadNeedsOperator(project.framework, project.releaseSource?.imageTemplate)
  )
    return;

  // Check the running release independently. The user may have edited the
  // project since that container was started.
  if (
    !active ||
    active.status !== "ready" ||
    !active.imageRef ||
    !active.containerId ||
    !/^[a-f0-9]{64}$/.test(active.containerId) ||
    active.roleContainers?.length ||
    !meta ||
    meta.deployTarget !== "server" ||
    meta.serverId !== project.serverId ||
    meta.runtimeMode === "bare" ||
    meta.clusterId ||
    meta.managedWorkspaceId ||
    meta.managedServer ||
    meta.adopt ||
    !isStatelessWebSnapshot(meta) ||
    clusterWorkloadNeedsOperator(meta.framework, active.imageRef)
  )
    return;

  return { serverId: project.serverId, deploymentId: active.id, containerId: active.containerId };
}

// A prebuilt registry digest is already portable. A tag alone cannot prove
// which image will be pulled on a different node.
export function portableMigrationImage(project: Project, imageRef: string | null | undefined) {
  if (
    imageRef &&
    project.releaseSource &&
    releaseArtifactKind(project.releaseSource) === "image" &&
    canonicalRegistryDigest(imageRef)
  )
    return imageRef;
}

// A failed cutover may restore routes after a settings edit, but never over
// a different release or a project that has already switched targets.
export function ownsDockerSource(project: Project | undefined | null, move: DockerMigration) {
  return (
    !!project &&
    !project.clusterId &&
    !project.workspaceId &&
    project.serverId === move.serverId &&
    project.activeDeploymentId === move.deploymentId
  );
}

export function assertReviewedDockerProject(
  project: Project | undefined | null,
  move: DockerMigration,
): asserts project is Project {
  if (
    !project ||
    !ownsDockerSource(project, move) ||
    project.deletionInProgress ||
    project.disabledAt ||
    project.updatedAt.toISOString() !== move.expectedUpdatedAt
  )
    throw new AppError(
      "The reviewed Docker project changed. Reload before moving it.",
      409,
      "CLUSTER_WORKLOAD_CONFLICT",
    );
}

/** Resolve the destination as a proposal. Only the promotion transaction writes it. */
export function migrationDestination(
  project: Project,
  move: DockerMigration,
  data: DeploymentTriggerInput,
): Project {
  assertReviewedDockerProject(project, move);
  if (!data.refresh || data.reuseSnapshot)
    throw new AppError(
      "Moving to Swarm requires a fresh configuration release.",
      409,
      "CLUSTER_WORKLOAD_CONFLICT",
    );
  return { ...project, serverId: null, clusterId: move.clusterId, clusterConfig: move.config };
}

export function assertMigrationTarget(
  snapshot: DeploymentConfigSnapshot,
  move: DockerMigration,
  projectId: string,
  runsServices: boolean,
) {
  if (snapshot.clusterRuntimeId !== move.runtimeId)
    throw new AppError("The reviewed Swarm manager changed.", 409, "CLUSTER_RUNTIME_CHANGED");
  if (
    runsServices ||
    !isStatelessWebSnapshot(snapshot) ||
    snapshot.clusterId !== move.clusterId ||
    snapshot.clusterProjectId !== projectId ||
    snapshot.deployTarget !== "cluster"
  )
    throw new AppError(
      "The reviewed Docker application or Swarm destination changed.",
      409,
      "CLUSTER_WORKLOAD_CONFLICT",
    );
}

export function prepareMigrationRefresh(
  snapshot: DeploymentConfigSnapshot,
  move: DockerMigration,
  projectId: string,
  active: Deployment,
  runsServices: boolean,
) {
  assertMigrationTarget(snapshot, move, projectId, runsServices);
  const meta = active.meta as DeploymentConfigSnapshot | null;
  if (
    active.id !== move.deploymentId ||
    active.containerId !== move.containerId ||
    !active.imageRef ||
    !meta
  )
    throw new AppError("The reviewed Docker release changed.", 409, "CLUSTER_WORKLOAD_CONFLICT");
  if (meta.releaseImageRef) snapshot.releaseImageRef = active.imageRef;
}
