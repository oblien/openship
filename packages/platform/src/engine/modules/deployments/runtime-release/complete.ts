import { resolveStaticOutputPath, type DeployPipelineResult } from "@repo/adapters";
import type { Deployment } from "@repo/db";
import { auditRoutedDomainTls, type PlannedRouteDomain } from "../../../lib/routing-domains";
import {
  recordRuntimeImageReceipts,
  runtimeImageTrackingRef,
} from "../../../lib/runtime-image-receipts";
import { throwIfDeploymentCancelled } from "../deployment-cancellation";
import { onSuccess, routeIssuesWarning } from "../deployment-lifecycle";
import {
  auditStaticOutput,
  describeOutputFinding,
  outputFindingIsBroken,
  staticOutputTargets,
} from "../output-audit.service";
import type { auditPorts } from "../port-audit.service";
import type { DeployPhaseInputs } from "./deploy";

interface ReleaseChecks {
  previous?: Deployment;
  auditPublishedPorts: (containerId: string) => ReturnType<typeof auditPorts>;
  routableDomains: PlannedRouteDomain[];
  domainClaimWarnings: string[];
  routedHostnames: string[];
  readinessWarnings: string[];
  edgeSyncWarning?: string;
  hostPortClaimWarning?: string;
  roleRetirementWarning?: string | null;
  requireVerifiedRoutes: boolean;
}

function runtimeImageMetadata(
  { dep, buildResult, snapshot, runtime }: DeployPhaseInputs,
  previous?: Deployment,
) {
  const meta = dep.meta as { runtimeImages?: unknown; runtimeImageSource?: unknown } | null;
  const prior =
    meta?.runtimeImages ?? (previous?.meta as { runtimeImages?: unknown } | null)?.runtimeImages;
  const runtimeImages = recordRuntimeImageReceipts(
    prior,
    buildResult.baseImages !== undefined && buildResult.imageRef
      ? [{ imageRef: buildResult.imageRef, baseImages: buildResult.baseImages }]
      : [],
  );

  // Retain both the tracked tag and the exact digest for a later rollback.
  if (
    !snapshot.releaseImageRef ||
    !buildResult.imageRef ||
    !(runtime.supports("dockerHost") || runtime.supports("clusterStatus"))
  )
    return { runtimeImages };
  return {
    runtimeImages,
    runtimeImageSource: runtimeImageTrackingRef(
      snapshot.releaseImageRef,
      meta?.runtimeImageSource,
      dep.trigger === "rollback" ||
        !!snapshot.refreshAppDeploymentId ||
        !!snapshot.handoverAppImage,
    ),
    releaseImageRef: buildResult.imageRef,
  };
}

// Probe first for opt-in readiness, then again after publication. The edge
// can serve different files once its routes and bind mounts are active.
export async function inspectStaticRelease(phase: DeployPhaseInputs, containerId: string) {
  const { routing, staticServeRuntime, deployRouting, routeState, logger } = phase;
  const targets = staticOutputTargets(
    resolveStaticOutputPath(containerId, deployRouting.staticServeOutputDir),
    routeState.publicEndpoints,
  );
  const findings = await auditStaticOutput(
    { routing, runtime: staticServeRuntime, containerId },
    targets,
    logger,
  );
  return { findings, problems: findings.filter(outputFindingIsBroken).map(describeOutputFinding) };
}

/** Audit and record a server release once, at the pipeline's commit point. */
export async function completeServerRelease(
  phase: DeployPhaseInputs,
  result: DeployPipelineResult,
  checks: ReleaseChecks,
) {
  const { ctx, project, deployRouting, logger, ssl } = phase;
  const { containerId } = result;
  const { routedHostnames, routableDomains, readinessWarnings, edgeSyncWarning } = checks;
  const portCheck = containerId ? await checks.auditPublishedPorts(containerId) : [];
  // Verify the document root as seen by the edge, including its bind mounts.
  const staticServe = deployRouting.deployMode === "static-file-serve";
  const { findings: outputCheck, problems: outputBroken } =
    staticServe && containerId
      ? await inspectStaticRelease(phase, containerId)
      : { findings: [], problems: [] };
  const routeIssues = [...checks.domainClaimWarnings, ...(result.routeWarnings ?? [])];
  const tlsPending = await auditRoutedDomainTls({
    projectId: project.id,
    routes: routableDomains,
    routeWarnings: routeIssues,
    ssl,
    log: (message) => logger.log(message + "\n", "warn"),
  });
  // Only these warnings enable Retry routing. A failing application probe or
  // deferred cleanup is shown in the log without flagging the edge as broken.
  const deployWarning = [
    edgeSyncWarning,
    routeIssues.length || tlsPending.length
      ? routeIssuesWarning(routeIssues, tlsPending)
      : undefined,
    outputBroken.length
      ? "Static output: " + outputBroken.join(" ") + " Check the Output Directory and redeploy."
      : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  const readinessWarning = readinessWarnings.join(" · ");
  const warningMessage = [
    deployWarning,
    readinessWarning,
    checks.hostPortClaimWarning,
    checks.roleRetirementWarning,
  ]
    .filter(Boolean)
    .join(" · ");
  if (
    checks.requireVerifiedRoutes &&
    (warningMessage || routableDomains.some((route) => !routedHostnames.includes(route.hostname)))
  )
    throw new Error(warningMessage || "Could not verify every application route before cutover.");
  if (warningMessage)
    logger.log("Deployment completed with warnings: " + warningMessage + "\n", "warn");

  throwIfDeploymentCancelled(phase.cancellationSignal);
  if (phase.primaryApp) {
    const { recordPrimaryAppService } = await import("../primary-app-infrastructure");
    await recordPrimaryAppService(phase, containerId!);
  }
  await onSuccess(ctx, {
    routedHostnames:
      routeIssues.length || edgeSyncWarning || readinessWarnings.length || outputBroken.length
        ? []
        : routedHostnames,
    containerId: containerId!,
    url: result.url,
    durationMs: phase.buildResult.durationMs,
    ...(warningMessage && { warningMessage }),
    metaPatch: {
      ...runtimeImageMetadata(phase, checks.previous),
      ...(portCheck.length && { portCheck }),
      ...(outputCheck.length && { outputCheck }),
      ...(staticServe && { staticServeOutputDir: deployRouting.staticServeOutputDir }),
      ...(deployWarning && { deployWarning, edgeUnsynced: true }),
      ...(readinessWarning && { readinessWarning }),
    },
  });
}
