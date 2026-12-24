import { assertProjectClusterAccess } from "../../lib/cluster-access";
import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { repos, type Project, type Deployment } from "@repo/db";
import { isOblienConfigured } from "../../lib/platform-mode";
import type { DeploymentConfigSnapshot, DockerMigration } from "../deployments/build.service";
import {
  AppError,
  canonicalRegistryDigest,
  releaseArtifactKind,
  clusterWorkloadNeedsOperator,
  isProviderManagedRelease,
  resolveProjectVolumes,
  safeErrorMessage,
  validateClusterWorkload,
  clusterWorkloadUnsupportedReason,
  type ClusterWorkloadStatus,
} from "@repo/core";
import { kubernetesProjectNamespace } from "@repo/adapters";
import { ProjectClusterSchemas, type ProjectCluster } from "@repo/contracts";
import type { ResourceServices } from "../../../resource-operations";
import type { ProjectDependencies } from "../../../projects";
import type { ExecutionContext } from "../../../context";
import { assertResourceInOrg } from "../../lib/resource-access";
import {
  assertClusterWorkloadSupported,
  requireClusterDeploymentTarget,
} from "../../lib/cluster-deployment-target";
import { withDeploymentRuntime, type DeploymentMeta } from "../../lib/deployment-runtime";
import { findActiveDeployment } from "../../lib/active-deployment";
import { withLiveProjectRuntimeMutation } from "../../lib/project-runtime-lock";
import { assertProjectStorageEmpty } from "../../lib/project-storage-guard";
import { assertProjectRoutingTarget } from "./project-routing-capabilities";
import { fleetAdmin } from "../system/managed-network.operations";
import { authorizeMember } from "../system/server-cluster.operations";
import { projectToClass, snapshotToClass } from "../deployments/deployment-class";

// Failed and cancelled attempts may also retain containers, data and routes.
// Check again under the project lock when saving a new Swarm target.
async function swarmMigrationReason(projectId: string, hasActiveRelease = false) {
  if (hasActiveRelease || (await repos.deployment.hasProjectDeployments(projectId)))
    return "This project has deployment history. Use Scale to move a running stateless Docker app, or migrate its data and routes separately.";
}

function assertClusterProject(project: Project) {
  if (project.workspaceId || isProviderManagedRelease(project))
    throw new AppError(
      "This application is managed by its hosting provider.",
      409,
      "CLUSTER_WORKLOAD_UNSUPPORTED",
    );
}

// A migration changes the scheduler for one running web container. The worker
// verifies the actual Docker identity, mounts and image before publishing it.
function dockerSource(
  project: Project,
  active: Deployment | null | undefined,
  hasServices: boolean,
) {
  const meta = active?.meta as DeploymentConfigSnapshot | null;
  if (
    isOblienConfigured() ||
    project.clusterId ||
    !project.serverId ||
    project.disabledAt ||
    project.runtimeMode === "bare" ||
    project.appTemplateId === "openship" ||
    project.gitProvider === "upload" ||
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
    meta.roles?.length ||
    project.roles?.length ||
    hasServices ||
    meta.composeServices?.length ||
    meta.serviceDeploymentMode === "services" ||
    meta.volumes?.length ||
    resolveProjectVolumes(project.volumes, project.framework).length ||
    projectToClass(project).workload !== "web" ||
    snapshotToClass(meta).workload !== "web" ||
    clusterWorkloadNeedsOperator(project.framework, project.releaseSource?.imageTemplate) ||
    clusterWorkloadNeedsOperator(meta.framework, active.imageRef)
  )
    return;
  return { serverId: project.serverId, deploymentId: active.id, containerId: active.containerId };
}

// A prebuilt registry digest is already portable. A tag alone cannot prove
// which image will be pulled on a different node.
function portableImage(project: Project, imageRef: string | null | undefined) {
  if (imageRef && project.releaseSource && releaseArtifactKind(project.releaseSource) === "image" &&
      canonicalRegistryDigest(imageRef))
    return imageRef;
}

export function createProjectClusterOperations(
  recordAudit: ProjectDependencies["recordAudit"],
) {
  async function read(ctx: ExecutionContext, id: string): Promise<ProjectCluster> {
    const project = await repos.project.findById(id);
    assertResourceInOrg(project, "Project", ctx.organizationId, id);
    assertClusterProject(project);
    await assertProjectClusterAccess(ctx.organizationId, project.clusterId);
    const services = (await repos.service.listByProject(id)).filter((service) => service.enabled);
    const selectedRuntime = project.clusterId
      ? await repos.clusterRuntime.get(ctx.organizationId, project.clusterId)
      : null;
    const active = await findActiveDeployment(project);
    const meta = active?.meta as DeploymentMeta | null;
    if (meta?.clusterId && meta.clusterId !== project.clusterId)
      await assertProjectClusterAccess(ctx.organizationId, meta.clusterId);
    const workload = {
      workload: projectToClass(project).workload,
      framework: project.framework,
      image: project.releaseSource?.imageTemplate,
      volumes: resolveProjectVolumes(project.volumes, project.framework),
      services,
    };
    const reasonFor = (provider?: "swarm" | "k3s") =>
      project.appTemplateId === "openship"
        ? "The OpenShip control plane cannot be replicated through application scaling."
        : clusterWorkloadUnsupportedReason({ ...workload, provider });
    // An unbound draft can have services that only Swarm can place. Keep the
    // selected runtime authoritative once the project has a cluster.
    let unavailableReason = reasonFor(selectedRuntime?.provider);
    let targetRestrictions: ProjectCluster["targetRestrictions"];
    const source = dockerSource(project, active, !!services.length);
    if (!project.clusterId) {
      const k3s = unavailableReason;
      const swarm =
        reasonFor("swarm") ?? (source ? undefined : await swarmMigrationReason(id, !!active));
      unavailableReason = k3s && swarm ? swarm : null;
      if (!unavailableReason && (k3s || swarm)) targetRestrictions = k3s ? { k3s } : { swarm };
    }
    const result: ProjectCluster = {
      unavailableReason,
      ...(source && { canMigrateToSwarm: true as const }),
      ...(targetRestrictions && { targetRestrictions }),
      clusterId: project.clusterId,
      serverId: project.serverId,
      config: project.clusterConfig,
      requiresImageRepository: services.length
        ? services.some((service) => !service.image || !!service.advanced?.build)
        : source ? !portableImage(project, active?.imageRef)
        : !project.releaseSource || releaseArtifactKind(project.releaseSource) !== "image",
      updatedAt: project.updatedAt.toISOString(),
      activeDeploymentId: active?.id ?? null,
      activeClusterId: meta?.clusterId ?? null,
      ...(meta?.clusterConfig ? { activeReplicas: meta.clusterConfig.replicas } : {}),
      internalHost:
        meta?.clusterId &&
        active?.containerId?.startsWith("k8s:") &&
        snapshotToClass(meta).workload === "web"
          ? `app.${kubernetesProjectNamespace(project.id)}.svc.cluster.local`
          : null,
      status: null,
      error: null,
      observedAt: null,
    };
    if (active?.containerId && meta?.clusterId) {
      try {
        result.status = await withDeploymentRuntime(active, async (runtime) => {
          if (!runtime.supports("clusterStatus") || !runtime.status)
            throw new Error("The active release does not use the cluster runtime.");
          if (active.containerId === "compose") {
            const rows = await repos.service.listByDeployment(active.id);
            const statuses: ClusterWorkloadStatus[] = [];
            for (const row of rows) {
              if (!row.containerId) continue;
              const status = await runtime.status(row.containerId);
              statuses.push({
                ...status,
                message: status.message ? `${row.serviceName}: ${status.message}` : null,
              });
            }
            if (!statuses.length)
              throw new Error("No service instances are recorded for this release.");
            return statuses.reduce((total, status) => ({
              desired: total.desired + status.desired,
              ready: total.ready + status.ready,
              available: total.available + status.available,
              updated: total.updated + status.updated,
              generation: total.generation + status.generation,
              observedGeneration: total.observedGeneration + status.observedGeneration,
              message: [total.message, status.message].filter(Boolean).join("; ") || null,
              pods: [...total.pods, ...status.pods],
            }));
          }
          return runtime.status(active.containerId!);
        });
        result.observedAt = new Date().toISOString();
      } catch (error) {
        observeCaughtError(error, "platform/engine/modules/projects/project-cluster.operations");
        result.error = safeErrorMessage(error);
      }
    }
    return result;
  }
  const record = (ctx: ExecutionContext, id: string, after: unknown) =>
    recordAudit(ctx, {
      eventType: "project.updated",
      resourceType: "project",
      resourceId: id,
      after,
    });
  return {
    getClusterWorkload: read,
    async setClusterTarget(ctx, id, input) {
      await fleetAdmin(ctx);
      const changed = await withLiveProjectRuntimeMutation(id, async (project) => {
        assertResourceInOrg(project, "Project", ctx.organizationId, id);
        assertClusterProject(project);
        if (!input.clusterId || (project.clusterId && project.clusterId !== input.clusterId))
          await assertProjectClusterAccess(ctx.organizationId, project.clusterId);
        if (input.clusterId) await assertProjectRoutingTarget(project, "cluster");
        if (
          input.clusterId !== project.clusterId &&
          (await repos.clusterDatabase.list(ctx.organizationId, id)).some(
            (database) => database.clusterId !== input.clusterId,
          )
        )
          throw new AppError(
            "Choose the same cluster as this project's databases, or remove or migrate those databases before changing the application's cluster.",
            409,
            "CLUSTER_DATABASES_ATTACHED",
          );
        if (project.clusterId && input.clusterId !== project.clusterId)
          await assertProjectStorageEmpty(ctx.organizationId, id, project.clusterId);
        if (project.appTemplateId === "openship")
          throw new AppError(
            "The OpenShip control plane cannot be moved through workload scaling.",
            409,
            "CLUSTER_WORKLOAD_UNSUPPORTED",
          );
        const { checkNoActiveBuild } = await import("../deployments/build.service");
        await checkNoActiveBuild(id);
        if (input.clusterId) {
          if (!input.config)
            throw new AppError(
              "Choose how many application instances to run.",
              422,
              "CLUSTER_CONFIG_REQUIRED",
            );
          validateClusterWorkload(input.config);
          const { runtime } = await requireClusterDeploymentTarget(
            ctx.organizationId,
            input.clusterId,
          );
          if (
            runtime.provider === "swarm"
              ? input.acknowledgePlacement !== true
              : input.stateless !== true
          )
            throw new AppError(
              runtime.provider === "swarm"
                ? "Acknowledge Swarm placement: named volumes stay on the connected manager with one instance."
                : "Confirm that instances can run independently before selecting Kubernetes.",
              422,
              "CLUSTER_PLACEMENT_ACKNOWLEDGEMENT_REQUIRED",
            );
          if (runtime.provider === "swarm" && project.clusterId !== input.clusterId) {
            const reason = await swarmMigrationReason(project.id);
            if (reason) throw new AppError(reason, 422, "CLUSTER_MIGRATION_REQUIRED");
          }
          for (const host of runtime.plan.hosts) await authorizeMember(ctx, host.serverId);
          await assertClusterWorkloadSupported({
            provider: runtime.provider,
            projectId: id,
            workload: projectToClass(project).workload,
            framework: project.framework,
            volumes: resolveProjectVolumes(project.volumes, project.framework),
            services: (await repos.service.listByProject(id)).filter((service) => service.enabled),
            image:
              project.releaseSource && releaseArtifactKind(project.releaseSource) === "image"
                ? (project.releaseSource.imageTemplate ?? "prebuilt")
                : undefined,
            imageRepository: input.config.imageRepository,
          });
        }
        await repos.clusterRuntime.bindProject(
          ctx.organizationId,
          id,
          input.clusterId,
          input.clusterId ? input.config! : null,
          input.expectedUpdatedAt,
        );
        record(ctx, id, {
          action: "cluster.target",
          clusterId: input.clusterId,
          config: input.config ?? null,
        });
        return true;
      });
      if (!changed) throw new AppError("Project is being removed.", 409, "PROJECT_UNAVAILABLE");
      return read(ctx, id);
    },
    async scaleClusterWorkload(ctx, id, input) {
      const result = await withLiveProjectRuntimeMutation(id, async (project) => {
        assertResourceInOrg(project, "Project", ctx.organizationId, id);
        assertClusterProject(project);
        if (
          (!input.migration && (!project.clusterId || !project.clusterConfig)) ||
          project.activeDeploymentId !== input.expectedDeploymentId ||
          project.updatedAt.toISOString() !== input.expectedUpdatedAt
        )
          throw new AppError(
            "The project or active release changed. Reload before scaling.",
            409,
            "CLUSTER_WORKLOAD_CONFLICT",
          );
        const move = input.migration;
        if (move) await fleetAdmin(ctx);
        await assertProjectClusterAccess(ctx.organizationId, project.clusterId);
        const active = await findActiveDeployment(project);
        const meta = active?.meta as DeploymentMeta | null;
        if (!move && (!meta?.clusterId || meta.clusterId !== project.clusterId))
          throw new AppError(
            "Deploy this project to its selected cluster before scaling it.",
            409,
            "CLUSTER_DEPLOY_REQUIRED",
          );
        const { checkNoActiveBuild, triggerDeployment } =
          await import("../deployments/build.service");
        await checkNoActiveBuild(id);
        const config = move
          ? { replicas: input.replicas, imageRepository: move.imageRepository }
          : { ...project.clusterConfig, replicas: input.replicas };
        validateClusterWorkload(config);
        let migration: DockerMigration | undefined;
        if (move) {
          const services = await repos.service.listByProject(id);
          const source = dockerSource(
            project,
            active,
            services.some((service) => service.enabled),
          );
          if (!source || !move.stateless || !move.acknowledgeDowntime)
            throw new AppError(
              "Review a running, stateless Docker application and confirm the interruption before moving it.",
              409,
              "CLUSTER_MIGRATION_REQUIRED",
            );
          await assertProjectRoutingTarget(project, "cluster");
          const { runtime } = await requireClusterDeploymentTarget(
            ctx.organizationId,
            move.clusterId,
          );
          if (
            runtime.provider !== "swarm" ||
            runtime.plan.hosts.length !== 1 ||
            runtime.plan.hosts[0]?.serverId !== source.serverId
          )
            throw new AppError(
              "Choose the Swarm manager on this application's current server.",
              409,
              "CLUSTER_MIGRATION_TARGET",
            );
          await authorizeMember(ctx, source.serverId);
          await assertClusterWorkloadSupported({
            provider: "swarm",
            projectId: id,
            workload: "web",
            image: portableImage(project, active?.imageRef),
            imageRepository: config.imageRepository,
          });
          migration = {
            ...source,
            expectedUpdatedAt: input.expectedUpdatedAt,
            clusterId: move.clusterId,
            runtimeId: runtime.id,
            config,
          };
        } else {
          await repos.clusterRuntime.bindProject(
            ctx.organizationId,
            id,
            project.clusterId,
            config,
            input.expectedUpdatedAt,
          );
        }
        // A configuration release reuses the immutable image. It uses the same
        // admission, cancellation, logs, history and recovery as every deploy.
        const deployed = await triggerDeployment(
          ctx,
          {
            projectId: id,
            refresh: true,
            forceAll: true,
            ...(migration && { routedFromDeploymentId: migration.deploymentId }),
          },
          migration,
        );
        if (!deployed.deployment)
          throw new AppError("Deployment was not queued", 409, "ACTIONS_CHECKS_PENDING");
        record(ctx, id, {
          action: move ? "cluster.migration.requested" : "cluster.replicas",
          clusterId: move?.clusterId ?? project.clusterId,
          replicas: input.replicas,
          deploymentId: deployed.deployment.id,
        });
        return { deploymentId: deployed.deployment.id };
      });
      if (!result) throw new AppError("Project is being removed.", 409, "PROJECT_UNAVAILABLE");
      return result;
    },
  } satisfies ResourceServices<typeof ProjectClusterSchemas>;
}
