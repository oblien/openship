import { publishRoot, verifyPublish } from "../../../../publish-store";
import type { DeployTarget, WorkloadType } from "@repo/core";
import { staticReleaseBase } from "../../../lib/deployment-runtime";
import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import type { BuildConfig, BuildResult, CommandExecutor, ResourceConfig, RuntimeAdapter } from "@repo/adapters";
import {
  BareRuntime,
  CloudDockerRuntime,
  BuildLogger,
  DockerRuntime,
  SwarmRuntime,
} from "@repo/adapters";
import type { DeployRouting } from "../build-execution-plan";
import { recordBuildPhase, beginBuildTiming, completeBuildTiming, type LifecycleContext } from "../deployment-lifecycle";
import { pinnedAppImage, pinnedStaticDir, refreshAppDeploymentId } from "../pinned-artifacts";
import type { DeploymentConfigSnapshot } from "../build.service";
import { deploymentImagePullPolicy } from "../image-pull-policy";

/**
 * A build that isn't one: this release's artifact is already on the host, so
 * hand the deploy step a BuildResult pointing straight at it.
 *
 * Two shapes, because "the artifact" differs by deploy kind:
 *   - an IMAGE tag (server apps) — verified with the daemon.
 *   - a release DIRECTORY (static sites, which have no image) — verified on the
 *     host filesystem. The deploy step promotes those files again, exactly as it
 *     promotes a freshly-extracted build.
 *
 * Ordinary rollback pins return null when their artifact has been reclaimed,
 * which lets the caller rebuild from source. A refresh marker is stricter: Apply
 * explicitly promises no rebuild, so a missing active artifact throws and tells
 * the user to Redeploy instead of silently shipping different code.
 */
async function reuseRetainedArtifact(opts: {
  snapshot: DeploymentConfigSnapshot;
  runtime: Pick<RuntimeAdapter, "name" | "supports">;
  buildSessionId: string;
  targetExecutor?: CommandExecutor | null;
  /** Reaches the static release tree; see `sharedMountExecutor`. */
  staticExecutor?: CommandExecutor | null;
  logger: BuildLogger;
}): Promise<BuildResult | null> {
  const { snapshot, runtime, buildSessionId, targetExecutor, logger } = opts;

  const reuse = (artifactRef: string) => {
    logger.step(
      "build",
      "completed",
      `Reusing retained artifact ${artifactRef} — no rebuild needed`,
    );
    return {
      sessionId: buildSessionId,
      status: "deploying" as const,
      imageRef: artifactRef,
      durationMs: 0,
      startCommand: snapshot.startCommand,
    };
  };
  const gone = (artifactRef: string) => {
    logger.log(
      `Retained artifact ${artifactRef} is no longer on the host — rebuilding from source.\n`,
      "warn",
    );
    return null;
  };

  const staticDir = pinnedStaticDir(snapshot);
  if (staticDir) {
    // A pin we cannot VERIFY is a pin we don't trust: rebuild rather than fail the
    // deploy, which is what an executor that can't reach the tree at all would do.
    const exists = await (opts.staticExecutor ?? targetExecutor)
      ?.exists(staticDir)
      .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-pipeline"); return false; });
    return exists ? reuse(staticDir) : gone(staticDir);
  }

  const refreshFrom = refreshAppDeploymentId(snapshot);
  if (snapshot.dockerMigration) {
    const image = pinnedAppImage(snapshot);
    if (!(runtime instanceof SwarmRuntime) || !image || refreshFrom !== snapshot.dockerMigration.deploymentId)
      throw new Error("The reviewed Docker release cannot be transferred to this Swarm.");
    const digest = await runtime.migrateDockerImage(snapshot.dockerMigration, image, buildSessionId, logger);
    snapshot.handoverAppImage = digest;
    return reuse(digest);
  }
  if (runtime.supports("clusterStatus") && (refreshFrom || pinnedAppImage(snapshot))) {
    const image = pinnedAppImage(snapshot);
    if (!image || !/@sha256:[a-f0-9]{64}$/.test(image)) {
      throw new Error("This cluster release has no immutable image to reuse. Redeploy it before applying replica or configuration changes.");
    }
    return reuse(image);
  }
  if (refreshFrom) {
    if (runtime instanceof BareRuntime) {
      const release = await runtime.retainedReleaseArtifact(refreshFrom);
      if (release) return reuse(release);
      throw new Error(
        `Cannot refresh without rebuilding: the active release ${refreshFrom} is no longer retained. Use Redeploy instead.`,
      );
    }

    if (!(runtime instanceof DockerRuntime)) {
      throw new Error(
        `Apply without rebuilding is not supported by the ${runtime.name} runtime. Use Redeploy instead.`,
      );
    }

    const image = pinnedAppImage(snapshot);
    if (!image || !(await runtime.imageExistsLocally(image).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-pipeline"); return false; }))) {
      throw new Error(
        "Cannot refresh without rebuilding because the active container image is unavailable. Use Redeploy instead.",
      );
    }
    return reuse(image);
  }

  const image = pinnedAppImage(snapshot);
  if (!image) return null;
  // Only Docker's artifact is an image; any other runtime takes its normal path.
  const present =
    runtime instanceof DockerRuntime
      ? await runtime.imageExistsLocally(image).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-pipeline"); return false; })
      : false;
  return present ? reuse(image) : gone(image);
}

/** Produce a source artifact on the configured runtime. Every build target observes the job's cancellation signal. */
export async function buildOnRuntime({
  ctx, runtime, buildConfig, buildMode, effectiveTarget, openRelayIfNeeded,
}: {
  ctx: LifecycleContext & { logger: BuildLogger };
  runtime: RuntimeAdapter;
  buildConfig: BuildConfig;
  buildMode: DeployRouting["buildMode"];
  effectiveTarget: DeployTarget;
  signal: AbortSignal;
  openRelayIfNeeded: () => Promise<{ scriptPath: string; close(): Promise<void> } | null>;
}): Promise<BuildResult> {
  const { logger, buildSessionId } = ctx;
  // Desktop git credential relay (fallback): the operator opted this server
  // into forwarding and there's no App/PAT token. Open the relay (reverse
  // tunnel + remote helper) right before the build so the clone fetches the
  // gh identity on demand — nothing persisted on the build host — and tear it
  // down in `finally` the moment the build (and its clone) finishes.
  const deployRelay = await openRelayIfNeeded();
  if (deployRelay) {
    buildConfig.gitCredentialHelperPath = deployRelay.scriptPath;
  }
  const start = new Date().toISOString();
  try {
    await recordBuildPhase(ctx, start, null);
    beginBuildTiming(ctx);
    // static-sandbox: build in a Docker sandbox, then extract the doc-root to a
    // host dir the edge serves. Everything else (server apps, bare-built static
    // on a Docker-less local box, cloud) builds normally.
    if (buildMode === "static-sandbox") {
      // buildMode is derived from runtime.name === "docker", so the cast is sound.
      const result = await (runtime as DockerRuntime).buildStaticToHost(
        buildConfig,
        runtime instanceof CloudDockerRuntime
          ? runtime.staticBuildPath(buildSessionId)
          : `${staticReleaseBase(effectiveTarget)}/.builds/${buildSessionId}`,
        logger,
      );
      return { ...result, durationMs: completeBuildTiming(ctx, result.durationMs) ?? undefined };
    }
    const result = await runtime.build(buildConfig, logger);
    return { ...result, durationMs: completeBuildTiming(ctx, result.durationMs) ?? undefined };
  } finally {
    // A thrown adapter has no BuildResult. Freeze elapsed build work before
    // closing the credential relay, whose teardown is not build time.
    const duration = completeBuildTiming(ctx);
    if (duration !== null) await recordBuildPhase(ctx, start, duration);
    // Reverse tunnel + remote helper script torn down regardless of outcome —
    // the credential is reachable only for the build's duration.
    if (deployRelay) await deployRelay.close().catch((diagnosticFailure) => {
      observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-pipeline");
    });
  }
}

export async function prepareRuntimeArtifact({
  ctx, snapshot, runtime, workload,
  targetExecutor, staticExecutor, envMap, prodResources, buildFromSource,
}: {
  ctx: LifecycleContext & { logger: BuildLogger };
  snapshot: DeploymentConfigSnapshot;
  runtime: RuntimeAdapter;
  workload: WorkloadType;
  targetExecutor: CommandExecutor | null;
  staticExecutor: CommandExecutor | null;
  envMap: Record<string, string>;
  prodResources: ResourceConfig;
  buildFromSource: () => Promise<BuildResult>;
}): Promise<{ buildResult: BuildResult; reusedArtifact: boolean }> {
  const { project, dep, buildSessionId, logger } = ctx;
  if (!snapshot.hasBuild) {
    logger.step(
      "build",
      "completed",
      "Build disabled - skipping install & build, using source directly",
    );
  }

  // A restore ships the retained artifact PINNED, so there's nothing to build,
  // clone or relay a credential for (see reuseRetainedArtifact). A pin is a
  // hint, never a guarantee — if the artifact is gone we build from source.
  const reusedArtifact = await reuseRetainedArtifact({
    snapshot,
    runtime,
    buildSessionId,
    targetExecutor,
    staticExecutor,
    logger,
  });
  // Recheck at consumption, including when a pinned image disappeared in the queue.
  if (!reusedArtifact && snapshot.uploadedArtifact)
    await verifyPublish(publishRoot(), project.id, snapshot.localPath, snapshot.uploadedArtifact);
  let preparedReleaseImage: BuildResult | null = null;
  const releaseImageRef = snapshot.releaseImageRef?.trim();
  if (reusedArtifact) completeBuildTiming(ctx, 0);
  if (!reusedArtifact && releaseImageRef) {
    // Pulling an existing registry image is not a source build, even if image
    // preparation or the later deployment fails.
    completeBuildTiming(ctx, 0);
    if (!runtime.supports("prebuiltImage") || !runtime.prepareImage) {
      throw new Error(
        `The ${runtime.name} runtime cannot deploy a prebuilt container image. Choose Docker or Cloud.`,
      );
    }
    preparedReleaseImage = await runtime.prepareImage(
      {
        sessionId: buildSessionId,
        projectId: project.id,
        slug: project.slug ?? undefined,
        imageRef: releaseImageRef,
        envVars: {
          ...envMap,
          ...(workload === "web" ? { PORT: String(snapshot.port) } : {}),
        },
        resources: prodResources,
        // Updates, deploy hooks and manual deploys of a mutable ref refresh the
        // image; digest-pinned refs are reused when already present. Shared with
        // the Compose path so Docker and the cluster builder behave the same.
        forcePull: deploymentImagePullPolicy(dep, snapshot.forcePullImages, releaseImageRef).force,
        refreshMutableTag: deploymentImagePullPolicy(dep, snapshot.forcePullImages, releaseImageRef).refreshMutableTag,
      },
      logger,
    );
  }
  const buildResult = reusedArtifact ?? preparedReleaseImage ?? (await buildFromSource());
  buildResult.durationMs = completeBuildTiming(ctx, buildResult.durationMs) ?? undefined;
  return { buildResult, reusedArtifact: reusedArtifact !== null };
}
