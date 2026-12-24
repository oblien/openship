import { repos, type Project } from "@repo/db";
import {
  AppError,
  assertWorkloadReplicas,
  isSingleServerReplicaTarget,
  serviceReplicaWorkload,
  composeNamespaceDependencies,
  resolveProjectVolumes,
  safeErrorMessage,
  workloadReplicaUnsupportedReason,
} from "@repo/core";
import { reportCaughtError } from "@repo/core/diagnostics";
import { WorkloadScalingSchemas, type WorkloadScaling } from "@repo/contracts";
import type { ResourceServices } from "../../../resource-operations";
import type { ProjectDependencies } from "../../../projects";
import type { ExecutionContext } from "../../../context";
import { assertResourceInOrg } from "../../lib/resource-access";
import { platform } from "../../lib/platform-config";
import { resolveEffectiveTarget, withDeploymentRuntime } from "../../lib/deployment-runtime";
import type { DeploymentConfigSnapshot } from "../deployments/build.service";
import { usableRef, COMPOSE_SENTINEL } from "../../lib/container-ref";
import { containerIdForService } from "../services/service-container";
import { withLiveProjectRuntimeMutation } from "../../lib/project-runtime-lock";
import { findActiveDeployment } from "../../lib/active-deployment";
import { readDeployMeta } from "./project-deploy-target";
import { projectToClass } from "../deployments/deployment-class";
import { isMaterializedAppRow } from "../services/materialized-app-row";

export function createWorkloadScalingOperations(
  recordAudit: ProjectDependencies["recordAudit"],
): ResourceServices<typeof WorkloadScalingSchemas> {
  async function load(ctx: ExecutionContext, id: string, serviceId?: string, locked?: Project) {
    const project = locked ?? (await repos.project.findById(id));
    assertResourceInOrg(project, "Project", ctx.organizationId, id);
    const services = (await repos.service.listByProject(id)).filter((item) => item.enabled);
    const selected = serviceId ? services.find((item) => item.id === serviceId) : undefined;
    if (serviceId && !selected) throw new AppError("Service not found.", 404, "NOT_FOUND");
    const materializedApp = selected && isMaterializedAppRow(project, selected);
    const service = selected && !materializedApp ? selected : undefined;
    const active = await findActiveDeployment(project);
    const meta = active?.meta as DeploymentConfigSnapshot | null;
    const controlPlane = project.appTemplateId === "openship";
    const configuration = service
      ? serviceReplicaWorkload(service, project, controlPlane)
      : {
          workload: projectToClass(project).workload,
          framework: project.framework,
          image: project.releaseSource?.imageTemplate,
          volumes: resolveProjectVolumes(project.volumes, project.framework),
          controlPlane,
        };
    const serviceRelease =
      active?.containerId === COMPOSE_SENTINEL ||
      (meta?.serviceDeploymentMode === "services" && !meta.primaryAppServiceName);
    const target =
      service ??
      (serviceRelease ? services.find((item) => isMaterializedAppRow(project, item)) : undefined);
    const namespaceDependent = services.find((item) =>
      composeNamespaceDependencies(item.advanced).includes(service?.name ?? project.slug),
    );
    const view: WorkloadScaling = {
      replicas: service ? (service.replicas ?? 1) : (project.replicas ?? 1),
      activeReplicas: service
        ? (meta?.composeServices?.find((item) => item.name === service.name)?.replicas ?? 1)
        : (meta?.replicas ?? 1),
      activeDeploymentId: active?.id ?? null,
      updatedAt: [
        project.updatedAt.toISOString(),
        ...(service ? [service.updatedAt.toISOString()] : []),
      ].join("/"),
      serviceId: service?.id ?? null,
      unavailableReason: project.clusterId
        ? "Use this cluster's instance settings."
        : !selected && !target && serviceRelease && services.length > 0
          ? "Select an application or service to change its instance count."
          : namespaceDependent
            ? `Service "${namespaceDependent.name}" shares this workload's network or process namespace. Remove that dependency before adding instances.`
            : workloadReplicaUnsupportedReason(configuration),
      status: null,
      error: null,
    };
    const result = { project, service, target, active, configuration, view };
    if (view.unavailableReason) return result;

    // A project may have moved to a managed destination since its last Docker release.
    const { deployTarget } = readDeployMeta(project, active);
    const unsupported = "Multiple instances require a single-server Docker runtime.";
    if (deployTarget && !isSingleServerReplicaTarget(deployTarget, project.runtimeMode)) {
      view.unavailableReason = unsupported;
      return result;
    }
    if (
      active &&
      ((meta?.serverId ?? null) !== project.serverId ||
        (meta?.clusterId ?? null) !== project.clusterId ||
        resolveEffectiveTarget(platform().target, meta ?? {}) !== deployTarget)
    ) {
      view.unavailableReason = "Deploy to the selected destination before changing instances.";
      return result;
    }
    const containerId = usableRef(
      active && target
        ? await containerIdForService(active, target)
        : serviceRelease
          ? null
          : active?.containerId,
    );
    if (active && containerId && deployTarget) {
      try {
        await withDeploymentRuntime(active, async (runtime) => {
          if (!runtime.supports("replicas") || !runtime.status) {
            view.unavailableReason = unsupported;
            return;
          }
          view.status = await runtime.status(containerId);
        });
      } catch (error) {
        reportCaughtError(error, "platform/engine/modules/projects/workload-scaling.operations");
        view.error = safeErrorMessage(error);
      }
    } else view.unavailableReason = "Deploy this workload before changing its instance count.";
    return result;
  }
  return {
    async getWorkloadScaling(ctx, id, input) {
      return (await load(ctx, id, input.serviceId)).view;
    },
    async scaleWorkload(ctx, id, input) {
      const result = await withLiveProjectRuntimeMutation(id, async (locked) => {
        const { project, service, target, active, configuration, view } = await load(
          ctx,
          id,
          input.serviceId,
          locked,
        );
        if (
          view.updatedAt !== input.expectedUpdatedAt ||
          !active ||
          active.id !== input.expectedDeploymentId
        )
          throw new AppError(
            "The workload changed. Reload and review its instance count again.",
            409,
            "WORKLOAD_SCALING_CONFLICT",
          );
        if (view.unavailableReason || view.error)
          throw new AppError(
            view.unavailableReason ?? view.error!,
            409,
            "WORKLOAD_REPLICAS_UNAVAILABLE",
          );
        assertWorkloadReplicas(input.replicas, configuration);
        const { checkNoActiveBuild, triggerDeployment } =
          await import("../deployments/build.service");
        await checkNoActiveBuild(id);
        const result = await triggerDeployment(ctx, {
          projectId: project.id,
          refresh: true,
          trigger: "configuration",
          ...(target ? { serviceIds: [target.id], strictServiceScope: true } : {}),
          replicaChanges: {
            expectedActiveDeploymentId: active.id,
            expectedProjectUpdatedAt: project.updatedAt,
            replicas: input.replicas,
            ...(service
              ? {
                  service: {
                    id: service.id,
                    name: service.name,
                    expectedUpdatedAt: service.updatedAt,
                  },
                }
              : {}),
          },
        });
        if (!result.deployment)
          throw new AppError("Deployment was not queued.", 409, "ACTIONS_CHECKS_PENDING");
        recordAudit(ctx, {
          eventType: "project.updated",
          resourceType: "project",
          resourceId: id,
          after: {
            action: "workload.replicas",
            serviceId: service?.id ?? null,
            replicas: input.replicas,
          },
        });
        return { deploymentId: result.deployment.id };
      });
      if (!result) throw new AppError("Project is being removed.", 409, "PROJECT_UNAVAILABLE");
      return result;
    },
  };
}
