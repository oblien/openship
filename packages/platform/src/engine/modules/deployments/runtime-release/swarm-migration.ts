import {
  DockerRuntime,
  SwarmRuntime,
  type BuildLogger,
  type DeployEnvironment,
  type DeployPipelineResult,
  type RuntimeAdapter,
} from "@repo/adapters";
import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { repos, type Deployment } from "@repo/db";
import { findActiveDeployment } from "../../../lib/active-deployment";
import { withProjectRuntimeTransition } from "../../../lib/project-runtime-lock";
import type { DeploymentMeta } from "../../../lib/deployment-runtime";
import type { LifecycleContext } from "../deployment-lifecycle";
import type { DeploymentConfigSnapshot } from "../build.service";
import { throwIfDeploymentCancelled } from "../deployment-cancellation";
import { pinnedAppImage, refreshAppDeploymentId } from "../pinned-artifacts";
import {
  assertReviewedDockerProject,
  dockerMigrationSource,
  ownsDockerSource,
  type DockerMigration,
} from "../swarm-migration-policy";
import type { DeployPhaseInputs } from "./deploy";

export async function reuseSwarmImage(
  move: DockerMigration,
  {
    snapshot,
    runtime,
    buildSessionId,
    logger,
  }: {
    snapshot: DeploymentConfigSnapshot;
    runtime: Pick<RuntimeAdapter, "name" | "supports">;
    buildSessionId: string;
    logger: BuildLogger;
  },
) {
  const image = pinnedAppImage(snapshot);
  if (
    !(runtime instanceof SwarmRuntime) ||
    !image ||
    refreshAppDeploymentId(snapshot) !== move.deploymentId
  )
    throw new Error("The reviewed Docker release cannot be transferred to this Swarm.");
  const digest = await runtime.migrateDockerImage(move, image, buildSessionId, logger);
  snapshot.handoverAppImage = digest;
  return digest;
}

interface RouteChecks {
  routableDomains: readonly { hostname: string }[];
  domainClaimWarnings: readonly string[];
  obsoleteProjectDomains: readonly { hostname: string }[];
  complete: (result: DeployPipelineResult) => Promise<void>;
}

export interface SwarmHandover {
  assertSourceRuntime(runtime: RuntimeAdapter): void;
  verifyPreparedImage(): Promise<string>;
  environment(env: DeployEnvironment, checks: RouteChecks): DeployEnvironment;
}

// The old Docker container stays live until every route and the project binding
// are confirmed. The shared pipeline owns activation, rollback and retirement.
function migrationEnvironment(
  { ctx, project, dep, logger, usesManagedRouting }: DeployPhaseInputs,
  move: DockerMigration,
  env: DeployEnvironment,
  { routableDomains, domainClaimWarnings, obsoleteProjectDomains, complete }: RouteChecks,
): DeployEnvironment {
  const restore = env.restorePublishedRoutes;
  if (
    !restore ||
    !usesManagedRouting ||
    !routableDomains.length ||
    domainClaimWarnings.length ||
    obsoleteProjectDomains.length
  )
    throw new Error("Confirm the application's existing OpenShip routes before moving it.");

  return {
    ...env,
    canOverlap: true,
    requireSuccessfulRoutes: true,
    async restorePublishedRoutes() {
      const live = await repos.project.findById(project.id);
      if (!ownsDockerSource(live, move))
        throw new Error(
          "Cannot confirm the previous Docker target. Check both releases before cleanup.",
        );
      await restore();
    },
    async commitVerified(containerId, url) {
      try {
        await complete({ status: "ready", containerId, url });
      } catch (error) {
        // A lost acknowledgement can mean the transaction succeeded. Never
        // undo a committed release or retire either side on an ambiguous read.
        if (ctx.settled !== "ready") {
          const live = await repos.project.findById(project.id);
          if (live?.activeDeploymentId !== dep.id || live.clusterId !== move.clusterId) throw error;
          ctx.settled = "ready";
        }
        observeCaughtError(
          error,
          "platform/engine/modules/deployments/runtime-release/swarm-migration",
        );
        logger.log(
          "Swarm is live. Check the deployment log for incomplete follow-up work.\n",
          "warn",
        );
      }
    },
  };
}

export function withSwarmMigration(
  phase: DeployPhaseInputs,
  move: DockerMigration,
  activate: (previous: Deployment, handover: SwarmHandover) => Promise<void>,
) {
  const {
    project,
    runtime,
    buildResult: { imageRef },
    cancellationSignal,
  } = phase;
  return withProjectRuntimeTransition(
    project.id,
    async () => {
      throwIfDeploymentCancelled(cancellationSignal);
      const live = await repos.project.findById(project.id);
      assertReviewedDockerProject(live, move);
      const previous = await findActiveDeployment(live);
      const services = await repos.service.listByProject(live.id);
      const source = dockerMigrationSource(
        live,
        previous,
        services.some((service) => service.enabled),
      );
      if (
        !previous ||
        !source ||
        source.containerId !== move.containerId ||
        !(runtime instanceof SwarmRuntime) ||
        !imageRef
      )
        throw new Error("The application changed. Review the migration again.");
      const inventory = await repos.service.listByDeployment(move.deploymentId);
      if (inventory.some((row) => row.containerId && row.containerId !== move.containerId))
        throw new Error("The application changed. Move additional services separately.");

      await activate(previous, {
        assertSourceRuntime(sourceRuntime) {
          if (!(sourceRuntime instanceof DockerRuntime) || sourceRuntime.name !== "docker")
            throw new Error("The previous Docker container cannot be verified.");
        },
        // Preparing the service pulls the registry digest onto the manager.
        // Check its actual image ID again before touching the running container.
        verifyPreparedImage: () => runtime.inspectDockerSource(move, imageRef),
        environment: (env, checks) => migrationEnvironment(phase, move, env, checks),
      });
    },
    cancellationSignal,
  );
}

// There is no status-only fallback. Remove the one-use instruction in the
// same transaction that transfers the project and records its new release.
export async function promoteSwarmMigration(
  { dep, project }: LifecycleContext,
  move: DockerMigration,
  {
    containerId,
    meta,
    ...release
  }: {
    containerId?: string;
    meta: DeploymentMeta | null;
    url?: string;
    version?: number;
    buildDurationMs?: number | null;
  },
) {
  if (!containerId || !meta) throw new Error("The Swarm release is incomplete.");
  const ready = { ...meta } as DeploymentConfigSnapshot;
  delete ready.dockerMigration;
  await repos.deployment.promoteDockerMigration({
    ...move,
    previousId: move.deploymentId,
    id: dep.id,
    projectId: project.id,
    organizationId: dep.organizationId,
    containerId,
    release: { ...release, meta: ready },
  });
}
