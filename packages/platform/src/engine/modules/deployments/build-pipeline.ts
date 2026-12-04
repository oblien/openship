/** Build → deploy execution engine. Extracted from build.service.ts — private pipeline: kickoffBuild fires executeBuildAndDeploy, which runs the build, deploy phases, and post-deploy sync. */

import { withDeploymentExecutionOwnership } from "../../lib/deployment-execution-ownership";
import { createProjectRouteRegistrar } from "../../lib/project-route-registration";
import { withDiagnosticSpan } from "@repo/core/diagnostics/node";
import { reportError, reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { findActiveDeployment } from "@repo/platform/engine/lib/active-deployment";
import { posix as pathPosix } from "node:path";
import {
  repos,
  runOutsideAdvisoryLock,
  type Project,
  type Deployment,
  type Domain,
} from "@repo/db";
import {
  CloudBuildAdmissionDeferredError,
  withCloudBuildActivity,
  releaseCloudBuildSlot,
  runOutsideCloudBuildActivity,
} from "../../lib/cloud-build-activity";
import {
  withCloudWorkspaceActivity,
  runOutsideCloudWorkspaceActivity,
} from "../../lib/cloud-workspace-lock";
import {
  runOutsideProjectRuntimeLock,
  withProjectRuntimeTransition,
} from "../../lib/project-runtime-lock";
import { resolveDeploymentEnvironment } from "./deployment-environment";
import { assertDeployVolumePolicy } from "./host-mount-policy";
import { deploymentResourceFailure } from "./resource-failure";
import { recordRuntimeImageReceipts, runtimeImageTrackingRef } from "../../lib/runtime-image-receipts";
import {
  DEFAULT_GIT_PROVIDER,
  BUILD_ENV_VARS,
  AppError,
  DeployError,
  safeErrorMessage,
  sanitizeProxySettings,
  normalizeServiceLabel,
} from "@repo/core";
import { ensureEdgeChallengeReady } from "../../lib/edge-challenge";
import { repairEdgeVhosts } from "../../lib/edge-vhost-repair";
import type {
  BuildResult,
  CommandExecutor,
  DeployConfig,
  DeployEnvironment,
  DeployPipelineResult,
  DeploymentResult,
  LogCallback,
  LogEntry,
  PromptUserFn,
  ResourceConfig,
  RuntimeAdapter,
} from "@repo/adapters";
import {
  BareRuntime,
  CloudDockerRuntime,
  BuildLogger,
  DockerRuntime,
  STATIC_RELEASE_BASE,
  sharedMountExecutor,
  resolveStaticOutputPath,
  ensurePortAvailable,
  isDockerHostPortAvailable,
  allocateHostPort,
  runDeployPipeline,
  isMultiServiceRuntime,
  ensureEdge,
  loopbackPortInventoryFor,
} from "@repo/adapters";
import { platform } from "../../lib/platform-config";
import { cloudDockerNeedsBuild, ensureCloudDockerWorkspace } from "../../lib/cloud-docker-workspace";
import { assertCloudDeploymentLimits } from "../../lib/plan-guard";
import { cloudCapacityFailure } from "../../lib/cloud-capacity";
import {
  resolveUpstreamUrl,
  resolveRouteStrategy,
  usesHostLoopbackUpstream,
} from "../../lib/upstream-url";
import { compileProjectRoutingFields } from "../../lib/project-routing-fields";
import { env, webhookProxyTarget } from "../../config/index";
import {
  disposeRuntime,
  resolveDeploymentRuntime,
  resolveDeploymentPlatform,
  resolveEffectiveTarget,
  hostChannelDeployNotice,
  type DeploymentMeta,
} from "../../lib/deployment-runtime";
import { isRealContainerRef } from "../../lib/container-ref";
import { ensureRoutingReady } from "../../lib/edge-reconcile";
import {
  needsRunningApplication,
  resolveBuildRuntimeModes,
  resolveDeployRouting,
  reusedReleaseRouting,
  type DeployRouting,
} from "./build-execution-plan";
import { attachLinkedNetworks } from "./attach-linked-networks";
import { probeDeployedReadiness } from "./readiness-probe";
import { syncProjectToServerManifest } from "../../lib/openship-manifest-sync";
import { syncManagedEdgeRoutes, edgeUnsyncedWarning } from "../../lib/managed-edge-proxy";
import { decryptEnvMap } from "../../lib/encryption";
import {
  auditRoutedDomainTls,
  buildProjectRouteDomains,
  buildServiceRouteDomains,
  createTrackedSslProvider,
  ensureRouteDomainRecord,
  toRoutedDomainInputs,
  withEnsuredDomainRecord,
} from "../../lib/routing-domains";
import { normalizeTargetPath } from "../../lib/public-endpoints";
import { resolveRuntimeResources, resolveBuildResources } from "../../lib/resources";
import { cloneOnServerAvailable, resolveBuildGitCredentials } from "../git/clone-credentials";
import { getGitProvider, requireGitCapability, projectGitProvider, projectRepositoryRef } from "../git/provider";
import { resolveOrgOwner } from "../../lib/org-actor";
import { resolveEdgeProviderOptions } from "../../lib/edge-provider-options";
import { pinnedEdgeImage } from "../../lib/edge-image";
import {
  preCreateServiceDeployments,
  rollupDeploymentStatus,
} from "./service-checks";
import { firePreDeployBackups, type PreDeployBackupPolicy } from "../backups/triggers/pre-deploy";
import { buildBackgroundContext } from "../../lib/background-context";
import * as sessionManager from "./session-manager";
import {
  beginBuildTiming,
  completeBuildTiming,
  onFailure,
  onSuccess,
  onCancelled,
  reportPipelineError,
  setDeploymentStatus,
  routeIssuesWarning,
  type LifecycleContext,
} from "./deployment-lifecycle";
import { recordDeploymentArtifacts } from "./deployment-artifacts";
import { auditPorts } from "./port-audit.service";
import {
  allocateAndReservePinnedHostPort,
  suggestAlternativePinnedHostPort,
  convergeTargetHostPortClaims,
  convergeTargetHostPortClaimsUnlocked,
  findOwnedPinnedHostPort,
  prepareTargetPinnedHostPorts,
  reserveTargetPinnedHostPort,
  releaseNewPinnedHostPortClaims,
  withHostPortTargetLock,
  type AllocatedPinnedHostPort,
} from "./pinned-host-ports";
import type { HostPortTargetIdentity } from "../../lib/host-port-target";
import { reserveResolvedLoopbackRoutes } from "./observed-host-port-claims";
import { verifyDeployedContainers } from "./stability-audit.service";
import { acquireBuildSlot, buildHostKey, type BuildSlotRelease } from "./build-slots";
import {
  resolveReadinessGate,
  runReadinessGate,
  type ResolvedReadinessGate,
} from "./readiness-gate";
import {
  auditStaticOutput,
  describeOutputFinding,
  outputFindingIsBroken,
  staticOutputTargets,
} from "./output-audit.service";
import { MULTI_SERVICE_RELEASE_REMEDY, RELEASE_COMMAND_TIMEOUT_MS, releasePhaseSkipReason, resolveReleaseCommands, runReleasePhase } from "./release-phase";
import { createBuildConfig } from "./build-config";
import {
  pinnedAppImage,
  pinnedStaticDir,
  refreshAppDeploymentId,
  snapshotNeedsGitSource,
  strictRefreshImages,
} from "./pinned-artifacts";
import { snapshotToClass } from "./deployment-class";
import { resolveClonePlan } from "./clone-plan";
import { collapseTerminalLogs } from "./terminal-logs";
import { sanitizeLogsForPersistence } from "./build-log-sanitize";
import { beginDeploymentVerification } from "./deployment-verification";
import { restoreProjectRouting } from "./compose/recover-service-routing";
import {
  executeComposePipeline,
  resolveProjectServicePreflightServices,
  shouldUseProjectServicePipeline,
} from "./compose/index";
import { listProjectComposeServices, primaryAppWithInfrastructure } from "./compose/project-services";
import { serviceKind, type DeployableService } from "../../lib/deployable-service";
import { resolveProjectRouteState } from "../domains/project-route.service";
import { type DeploymentConfigSnapshot } from "./build.service";
import { deploymentImagePullPolicy } from "./image-pull-policy";
import * as settingsService from "../settings/settings.service";
import {
  registerDeploymentExecution,
  releaseDeploymentExecution,
  bindDeploymentBuildCancellation,
  raceDeploymentCancellation,
  deploymentCancellationKeepsProvisioned,
  completeDeploymentExecution,
  throwIfDeploymentCancelled,
  DeploymentCancelledError,
} from "./deployment-cancellation";
import { rolloutRoles, type RoleRollout } from "./role-rollout";
import { rolesUnsupportedReason, runtimeRoleRolloutDeps } from "./role-runtime";
import {
  assertRoleInventorySettled,
  beginRoleHandover,
  pendingRoleHandover,
  recoverProjectRoleHandovers,
} from "./role-handover";
import { roleHandoverEnvironment } from "./role-handover-environment";

// Build env = CI/telemetry defaults (BUILD_ENV_VARS) + the customer's own env
// vars. NODE_ENV is deliberately NOT set or overridden here: it's the customer's
// to control via their project env vars. Forcing it (e.g. NODE_ENV=production)
// makes npm/pnpm omit devDependencies, which breaks any build whose tooling
// (tailwind, postcss, typescript, …) lives in devDependencies.
function buildScopedEnvVars(envVars: Record<string, string>): {
  envVars: Record<string, string>;
} {
  return { envVars: { ...BUILD_ENV_VARS, ...envVars } };
}

function resolveStaticOutputDirectory(outputDirectory: string, targetPath?: string): string {
  const normalizedTargetPath = normalizeTargetPath(targetPath);
  if (!normalizedTargetPath || normalizedTargetPath === "/") {
    return outputDirectory;
  }

  if (!outputDirectory || outputDirectory === ".") {
    return normalizedTargetPath.slice(1);
  }

  return pathPosix.join(outputDirectory, normalizedTargetPath.slice(1));
}

/**
 * Compose-vs-normal pipeline gate (single source of truth).
 * Single mode short-circuits; otherwise we resolve services + pipeline in parallel.
 */
export async function resolveServicePipelineMode(
  project: Project,
  snapshot: DeploymentConfigSnapshot,
): Promise<{
  useSingleAppPipeline: boolean;
  useServicePipeline: boolean;
  servicePreflightServices: DeployableService[];
  primaryApp?: NonNullable<ReturnType<typeof primaryAppWithInfrastructure>>;
}> {
  // A deploy that TARGETS specific service IDs is a per-service action — "add
  // service", or redeploy one service. Those services are their own workspaces/
  // containers, provisioned independently of the project's main app. Run the
  // service pipeline for exactly them regardless of `serviceDeploymentMode`
  // (even a static / single-app main app): the executor scopes the deploy to
  // `targetServiceIds`, so the main app is never touched. This is the seam that
  // separates ADDED services from a NORMAL app deploy.
  const targetsSpecificServices = (snapshot.targetServiceIds?.length ?? 0) > 0;

  if (snapshot.serviceDeploymentMode === "single" && !targetsSpecificServices) {
    return { useSingleAppPipeline: true, useServicePipeline: false, servicePreflightServices: [] };
  }

  const supportsPrimaryApp = !env.CLOUD_MODE && !project.workspaceId &&
    !snapshot.managedWorkspaceId && !snapshot.managedServer && !snapshot.clusterId &&
    snapshot.deployTarget !== "cloud" && snapshot.deployTarget !== "cluster" &&
    snapshot.source !== "image" && !snapshot.releaseImageRef &&
    snapshotToClass(snapshot).workload !== "static";
  // Classify one canonical topology per decision. Re-reading between preflight
  // and primary-app selection can combine different concurrent service edits.
  // Other runtimes with frozen services keep their existing query-free path.
  const services = supportsPrimaryApp || !snapshot.composeServices?.length
    ? await listProjectComposeServices(project.id) : [];
  const [servicePreflightServices, useServicePipeline] = await Promise.all([
    resolveProjectServicePreflightServices(project.id, snapshot.composeServices, services),
    shouldUseProjectServicePipeline(project, snapshot.composeServices, services),
  ]);

  const primaryApp = useServicePipeline && supportsPrimaryApp
    ? primaryAppWithInfrastructure({ ...project, ...snapshot }, services) : null;
  const eligible = primaryApp && (!targetsSpecificServices ||
    snapshot.targetServiceIds!.every(id => primaryApp.infrastructure.some(service => service.id === id)));
  if (snapshot.retryBuildFromDeploymentId && snapshot.primaryAppServiceName &&
      (!eligible || primaryApp?.app.name !== snapshot.primaryAppServiceName))
    throw new AppError(
      "The primary app's service configuration changed. Use Redeploy with the current configuration.",
      409,
      "DEPLOYMENT_RETRY_TOPOLOGY_CHANGED",
    );
  return { useSingleAppPipeline: false, useServicePipeline: useServicePipeline && !eligible,
    servicePreflightServices, ...(eligible ? { primaryApp: primaryApp! } : {}) };
}

/**
 * Spawn the actual build pipeline for a freshly-queued deployment.
 *
 * Three callers (triggerDeployment, startBuild, redeployBuildSession) all
 * need to: locate the build session, register the SSE channel, then
 * fire-and-forget executeBuildAndDeploy with the safety-net error handler.
 * Extracted so changes (telemetry, throttling, queueing) happen in one
 * place instead of drifting across three.
 *
 * Returns the buildSessionId on success, or null when the build session
 * row is missing. The caller decides whether to throw or carry on - for
 * `redeploy` we want to skip silently; for `triggerDeployment` we throw.
 */
function detachedDeploymentContext<T>(work: () => T): T {
  return runOutsideAdvisoryLock(() => runOutsideProjectRuntimeLock(() =>
    runOutsideCloudWorkspaceActivity(() => runOutsideCloudBuildActivity(work))));
}

async function finishCloudBuildPhase(workspaceId: string | null) {
  if (!env.CLOUD_MODE || !workspaceId) return;
  await releaseCloudBuildSlot();
  void detachedDeploymentContext(() => import("./cloud-build-queue")
    .then(({ drainCloudBuildQueue }) => drainCloudBuildQueue(workspaceId)))
    .catch(error => errorDiagnostics.error("platform/engine/modules/deployments/build-pipeline", "Build-slot dispatch deferred to sweep", error));
}

export async function kickoffBuild(project: Project, dep: Deployment): Promise<string | null> {
  if (!env.CLOUD_MODE || !project.workspaceId) return kickoffBuildNow(project, dep);
  const { admitCloudBuild } = await import("./cloud-build-queue");
  return admitCloudBuild(project, dep, (resources, backupPolicies) => kickoffBuildNow(project, dep, resources, backupPolicies));
}

async function kickoffBuildNow(project: Project, dep: Deployment, reservedBuildResources?: ResourceConfig | null,
  backupPolicies?: readonly PreDeployBackupPolicy[]): Promise<string | null> {
  // Covers a legacy queued row submitted before the entry-point guard existed.
  resolveDeploymentEnvironment(project, dep.environment);
  const buildSession = await repos.deployment.findBuildSessionByDeploymentId(dep.id);
  if (!buildSession) return null;

  // Claim the durable execution lease SYNCHRONOUSLY before firing the async
  // `executeBuildAndDeploy`. This both prevents duplicate kickoff and closes the
  // create-session/delete gap: the claim locks the same live project row as
  // teardown, then atomically changes queued→building and stamps
  // build_session.startedAt. If deletion or another kickoff won, absolutely no
  // worker is launched from this stale caller.
  //
  // Without the synchronous queued→building transition, callers that chain
  // `redeployBuildSession` → `startBuild` (the dashboard does this on
  // every redeploy, see [build/[id]/page.tsx][1]) hit a race:
  //
  //   1. redeployBuildSession creates dep (status="queued") and calls
  //      kickoffBuild → fires executeBuildAndDeploy as `void`.
  //   2. kickoffBuild returns; the row is STILL "queued" because the
  //      async hasn't updated it yet.
  //   3. Dashboard reads the new deployment_id and calls /build/:id which
  //      runs startBuild → loadDeployment → status="queued" → falls through
  //      the idempotency guard at line ~1045 → kickoffBuild AGAIN.
  //   4. Two executeBuildAndDeploy in parallel for one deployment, both
  //      provisioning workspaces and double-logging to the same SSE
  //      stream - which is what users were seeing.
  //
  // [1]: apps/dashboard/src/app/(dashboard)/(deployment)/build/[id]/page.tsx
  const claimed = await repos.deployment.claimBuildExecution({
    deploymentId: dep.id,
    buildSessionId: buildSession.id,
    projectId: project.id,
    organizationId: dep.organizationId,
    executionFenced: true,
    ...(env.CLOUD_MODE && project.workspaceId ? { cloudBuildReservation: {
      workspaceId: project.workspaceId, resources: reservedBuildResources ?? null,
      exclusivePreparation: (backupPolicies?.length ?? 0) > 0,
    } } : {}),
  });
  if (claimed === "state_changed") return buildSession.id;
  if (claimed === "project_unavailable") {
    await repos.deployment.cancelUnclaimedBuild({
      deploymentId: dep.id,
      buildSessionId: buildSession.id,
      projectId: project.id,
    });
    throw new Error("Deployment could not start because the project is being deleted");
  }
  dep.status = "building";

  void detachedDeploymentContext(() => withDeploymentExecutionOwnership(dep.id, () => withDiagnosticSpan({ kind: "deployment", operation: "deployment.execute", component: "build-pipeline", projectId: project.id,
    deploymentId: dep.id, organizationId: dep.organizationId, serverId: project.serverId ?? undefined }, async () => {
    // A deferred row can be claimed again before this worker unwinds. Register
    // only after exact execution ownership, so it cannot reuse the old signal.
    const cancellationSignal = registerDeploymentExecution(dep.id);
    let deferred = false;
    try {
      // Recovery/cancellation can win before this delayed worker owns its fence.
      // This guard applies to SSH/local workers as well as managed Cloud builds.
      const current = await repos.deployment.findById(dep.id);
      if (!current || !["building", "deploying"].includes(current.status)) return;
      // Session admission can fail at capacity. It belongs inside the worker's
      // failure/lease cleanup so the claimed deployment cannot remain stuck.
      if (env.CLOUD_MODE && project.workspaceId && sessionManager.getSession(dep.id)) {
        // Deferred attempts keep their SSE subscribers, logs and sequence IDs.
        sessionManager.updateStatus(dep.id, "building");
      } else {
        sessionManager.createSession(dep.id, project.id);
      }
      const preDeployLogs: LogEntry[] = [];
      const persistPreDeployLogs = async () => {
        if (preDeployLogs.length === 0) return;
        await repos.deployment
          .updateBuildSession(buildSession.id, {
            logs: sanitizeLogsForPersistence(collapseTerminalLogs(preDeployLogs)),
          })
          .catch((error) =>
            errorDiagnostics.error("platform/engine/modules/deployments/build-pipeline", `[DEPLOY] Could not save backup logs for ${dep.id}:`, error),
          );
      };
      // Backup workers need workspace admission themselves. Complete this gate
      // before taking that lock, for every entry point and runtime (including
      // cached builds / Compose). Failures reach the normal failure handler.
      try {
        await firePreDeployBackups({
          projectId: project.id,
          organizationId: dep.organizationId,
          policies: backupPolicies,
          signal: cancellationSignal,
          log: (message, level = "info") => {
            const entry: LogEntry = { timestamp: new Date().toISOString(), level, message };
            preDeployLogs.push(entry);
            sessionManager.appendLog(dep.id, entry);
          },
          promptUser: async (prompt) => {
            await persistPreDeployLogs();
            throwIfDeploymentCancelled(cancellationSignal);
            return sessionManager.promptUser(dep.id, prompt);
          },
        });
      } finally {
        // Cancellation may originate on another replica. Do not strand a held
        // prompt, and retain the backup progress/decision even if no build ran.
        sessionManager.cancelPendingPrompt(dep.id);
        await persistPreDeployLogs();
      }
      const execute = async () => {
        // Cancellation/recovery can win while this worker waits for the server.
        // Re-read after admission so a recovered lease cannot start late work.
        if (project.workspaceId) {
          const current = await repos.deployment.findById(dep.id);
          if (!current || !["building", "deploying"].includes(current.status)) return;
        }
        await executeBuildAndDeploy(
          project,
          dep,
          buildSession.id,
          cancellationSignal,
          preDeployLogs,
          reservedBuildResources,
        );
      };
      if (env.CLOUD_MODE && project.workspaceId) {
        let activityStarted = false;
        try {
          await withCloudBuildActivity({ workspaceId: project.workspaceId, organizationId: dep.organizationId,
            projectId: project.id, deploymentId: dep.id }, async () => {
            activityStarted = true;
            await execute();
          }, cancellationSignal);
        } catch (error) {
          // Only an activation refusal is retryable. Never replay work or
          // cleanup that threw after the activity callback began.
          if (activityStarted || !(error instanceof CloudBuildAdmissionDeferredError)) throw error;
          deferred = await repos.deployment.deferUnactivatedCloudBuild({
            deploymentId: dep.id, buildSessionId: buildSession.id, projectId: project.id,
            organizationId: dep.organizationId, workspaceId: project.workspaceId,
          });
          if (deferred) {
            dep.status = "queued";
            sessionManager.updateStatus(dep.id, "queued");
          }
          // false means cancellation/state change won; retain normal final
          // acknowledgement rather than failing a deployment for temporary load.
        }
      } else {
        await withCloudWorkspaceActivity(project.workspaceId, execute, cancellationSignal, { scope: `project:${project.id}` });
      }
    } catch (err) {
      // Once reset succeeds, presentation errors must not terminalize the newly
      // queued job (or another replica's next claim).
      if (deferred) {
        errorDiagnostics.error("platform/engine/modules/deployments/build-pipeline", `Queued session update failed for ${dep.id}`, err);
        return;
      }
      errorDiagnostics.error("platform/engine/modules/deployments/build-pipeline", `[DEPLOY] Fatal error for ${dep.id}:`, err);
      // executeBuildAndDeploy's inner try/catch only arms onFailure() after
      // snapshot + route state resolve. Anything that throws before that
      // (missing snapshot, route lookup crash, runtime resolution) would
      // otherwise leave the row queued forever - this guarantees the
      // deployment is marked failed and the SSE stream gets a closing
      // message.
      await markDeploymentFailedFromOutside(dep.id, err);
    } finally {
      if (deferred) {
        // The transaction reset the durable lease. Keep execution ownership
        // through unregistering, and let the scheduled sweep retry without a
        // hot loop, completion acknowledgement, or retention work.
        releaseDeploymentExecution(dep.id, cancellationSignal);
      } else {
        // This is the quiescence acknowledgement used by project teardown. It is
        // deliberately later than every lifecycle hook, cleanup, transport
        // disposal, and fallback error write. A `cancelled` status by itself does
        // not prove the deploy-phase worker stopped touching the host.
        await completeDeploymentExecution(dep.id, buildSession.id, cancellationSignal);
        if (env.CLOUD_MODE && project.workspaceId) {
          // Setup can fail before shared host admission. Active commands never
          // lose their reservation through this unactivated-only cleanup.
          await repos.cloudBuildActivity.cancelReservation({ workspaceId: project.workspaceId,
            organizationId: dep.organizationId, projectId: project.id, deploymentId: dep.id });
          void detachedDeploymentContext(() => import("./cloud-build-queue")
            .then(({ drainCloudBuildQueue }) => drainCloudBuildQueue(project.workspaceId!)))
            .catch(error => errorDiagnostics.error("platform/engine/modules/deployments/build-pipeline", "Cloud build queue retry deferred to sweep", error));
        }
        // A limit can change while this worker is finishing, or after it fails.
        // Reclamation starts only after acknowledgement, under the same lock as
        // new deployment admission and teardown; either may win and defer it.
        await import("./rollback/rollback-orchestrator")
          .then(({ reconcileProjectRetentionSafe }) => reconcileProjectRetentionSafe(project.id))
          .catch((err) => errorDiagnostics.error("platform/engine/modules/deployments/build-pipeline", `[DEPLOY] Retention cleanup unavailable for ${project.id}:`, err));
      }
    }
  }))).catch(error => errorDiagnostics.error("platform/engine/modules/deployments/build-pipeline", `Execution cleanup remains pending for ${dep.id}`, error));

  return buildSession.id;
}

/**
 * Fallback failure handler for errors thrown out of executeBuildAndDeploy
 * before its own try/catch arms onFailure(). Without this, an early
 * snapshot/route-state crash would leave the deployment stuck at "queued"
 * forever (the void .catch() just logged to console).
 *
 * Idempotent - if the deployment already reached "failed"/"ready"/"cancelled",
 * skips. Otherwise marks failed, flushes a final log line through SSE so the
 * dashboard stops spinning, and ends the session.
 */
async function markDeploymentFailedFromOutside(
  deploymentId: string,
  error: unknown,
): Promise<void> {
  reportError(error, { kind: "deployment", component: "build-pipeline", deploymentId, handled: true });
  const message = safeErrorMessage(error);
  try {
    const dep = await repos.deployment.findById(deploymentId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-pipeline"); return null; });
    if (!dep) return;
    if (["failed", "ready", "cancelled", "action_required", "no_changes"].includes(dep.status)) {
      // Inner onFailure already ran (or the deploy somehow succeeded). Nothing to do.
      // `action_required` counts as "already ran": onFailure wrote it deliberately
      // along with the blocker's code + details, and this function's blind
      // `updateStatus(id, "failed")` below would erase that distinction.
      return;
    }
    const capacityError = cloudCapacityFailure(error, dep.projectId, undefined, (dep.meta as DeploymentMeta | null)?.managedWorkspaceId);
    await repos.deployment.updateStatus(deploymentId, "failed", {
      errorMessage: capacityError?.message ?? message,
      ...(capacityError ? { errorCode: capacityError.code, errorDetails: capacityError.details } : {}),
    }).catch((diagnosticFailure) => {
      observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-pipeline");
    });
    const buildSession = await repos.deployment
      .findBuildSessionByDeploymentId(deploymentId)
      .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-pipeline"); return null; });
    if (buildSession) {
      await repos.deployment
        .updateBuildSession(buildSession.id, {
          status: "failed",
        })
        .catch((diagnosticFailure) => {
          observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-pipeline");
        });
    }
    // SSE: surface the error to anyone watching the stream and close it.
    sessionManager.appendLog(deploymentId, {
      timestamp: new Date().toISOString(),
      message: `Deployment failed before build started: ${message}`,
      level: "error",
    });
    sessionManager.updateStatus(deploymentId, "failed");
  } catch (handlerErr) {
    errorDiagnostics.error("platform/engine/modules/deployments/build-pipeline",
      `[DEPLOY] markDeploymentFailedFromOutside crashed for ${deploymentId}:`,
      handlerErr,
    );
  }
}

/**
 * Hand the finished deployment to the rollback orchestrator: it retains the
 * previous release (stopping a durable unit when the project keeps artifacts),
 * marks both rows retained, prunes past the rollback window, and reclaims
 * superseded images.
 *
 * Runs for EVERY successful deploy — the retention *preference* is read live
 * from the project inside the orchestrator, not frozen onto the deployment. The
 * old `rollbackStrategy === "git"` bail-out here is exactly what left
 * `artifact_retained_at` null for every default project, which in turn made the
 * dashboard's Rollback action permanently unavailable.
 *
 * Best-effort: the new deployment is already live, so a failure here can only
 * affect restore bookkeeping, never the deploy outcome.
 */
async function archivePreviousDeployment(
  dep: Deployment,
  project: Project,
  logger: BuildLogger,
): Promise<void> {
  try {
    const { onDeploymentReady } = await import("./rollback/index");
    const finalDep = await repos.deployment.findById(dep.id);
    const prevDep = project.activeDeploymentId
      ? await findActiveDeployment(project)
      : null;
    if (finalDep) {
      await onDeploymentReady({ newDeployment: finalDep, previousActive: prevDep ?? null });
    }
  } catch (err) {
    observeCaughtError(err, "platform/engine/modules/deployments/build-pipeline");
    logger.log(
      `Warning: failed to record retention for rollback: ${safeErrorMessage(err)}\n`,
      "warn",
    );
  }
}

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

/**
 * Finalize a compose (multi-service) deploy after executeComposePipeline:
 * roll the per-service results up into the project-level status (override
 * `ready` with `partial_failure` when some services failed), emit
 * per-service GitHub Checks, then archive the previous deployment.
 * Mirrors the single-app finalize tail in executeServerDeploy.
 */
export async function finalizeComposeDeploy(opts: {
  project: Project;
  dep: Deployment;
  logger: BuildLogger;
}): Promise<void> {
  const { project, dep, logger } = opts;

  // Roll up the runtime outcome; the durable GitHub reporter observes it later.
  try {
    const finalDep = await repos.deployment.findById(dep.id);
    if (finalDep && finalDep.status === "ready") {
      const perService = await repos.serviceDeployment.listByDeployment(dep.id);
      const rolled = rollupDeploymentStatus(perService);
      if (rolled === "partial_failure") {
        // A partial failure is held for an explicit user decision: it must NOT
        // read as a clean "Deployed". Persist `decision: "pending"` on the meta
        // block (survives refresh; drives the "Action Required" banner + modal)
        // until the user keeps or rejects it. SSE stays "ready" (the succeeded
        // containers are already live in-place); the dashboard reads the
        // partial_failure row + pending marker for the real state.
        const meta = (finalDep.meta as Record<string, unknown> | null) ?? {};
        const existingCompose =
          (meta.composeDeployment as Record<string, unknown> | undefined) ?? {};
        const composeDeployment: Record<string, unknown> = {
          ...existingCompose,
          decision: "pending",
        };
        const warningMessage =
          (composeDeployment.warningMessage as string | undefined) ||
          "Some services failed — see service deployments for details.";
        // Trace it here too: this was SSE-meta-only, so the partial-failure reason
        // never made it into the persisted log (see the edge-warning note in
        // executeServerDeploy — same fix, same reason).
        logger.log(`Deployment completed with warnings: ${warningMessage}\n`, "warn");
        await setDeploymentStatus(dep.id, "partial_failure", {
          extra: { meta: { ...meta, composeDeployment } },
          sse: {
            status: "ready",
            // `decisionPending` explicitly, because THIS is the only thing that means a
            // keep/reject decision is being held. The live event used to carry only
            // `warningMessage`, so the client inferred the decision from "a warning exists on
            // success" — and every OTHER warning then opened the failed-services modal. A
            // successful deploy whose domains have no cert yet showed "Deployment finished with
            // failed services · 0 of 5 services failed · Retry 0 Failed Services".
            meta: { warningMessage, decisionPending: true },
          },
        });
      } else if (rolled === "failed") {
        // Shouldn't happen — the compose pipeline marks ready only on
        // at-least-one success — but guard defensively.
        await setDeploymentStatus(dep.id, "failed");
      }
    }
  } catch (err) {
    // Rollup failures must not roll back the deploy.
    errorDiagnostics.warn("platform/engine/modules/deployments/build-pipeline", `[build] service rollup failed for ${dep.id}:`, err);
  }

  // Archive the predecessor only after this deployment reaches a success state.
  // Failed, cancelled, and reconciling deployments leave the live release intact.
  const settled = await repos.deployment.findById(dep.id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-pipeline"); return null; });
  if (settled?.status === "ready" || settled?.status === "partial_failure") {
    await archivePreviousDeployment(dep, project, logger);
  }
}

async function executeBuildAndDeploy(
  project: Project,
  dep: Deployment,
  buildSessionId: string,
  cancellationSignal?: AbortSignal,
  initialLogs: LogEntry[] = [],
  reservedBuildResources?: ResourceConfig | null,
) {
  const plat = platform();
  throwIfDeploymentCancelled(cancellationSignal);
  let { runtime, routing, ssl, system } = plat;
  // Every transport THIS deploy opens, released in the `finally` at the bottom.
  // `plat`'s own runtime is the process-wide singleton and is deliberately never
  // added: disposing it would close the control plane's own Docker transport.
  const transports = new Set<RuntimeAdapter>();
  let finishBuildCancellation: (() => Promise<void>) | undefined;

  const snapshot = dep.meta as DeploymentConfigSnapshot | null;
  if (!snapshot) {
    throw new Error("Deployment has no config snapshot (meta is empty)");
  }
  if (!snapshot.roleConfiguration) delete snapshot.webOwnerDeploymentId;
  const routeState = await resolveProjectRouteState(project);

  const logs: LogEntry[] = [...initialLogs];
  const MAX_LOG_ENTRIES = 50_000;
  const resourceEvidence: LogEntry[] = [];

  const logCallback = (entry: LogEntry) => {
    if (entry.resourceIssue) resourceEvidence.push(entry);
    if (logs.length < MAX_LOG_ENTRIES) logs.push(entry);
    sessionManager.appendLog(dep.id, entry);
  };

  // Single logger instance for the entire build→deploy lifecycle
  const logger = new BuildLogger(logCallback);

  /**
   * Collapsed logs for DB persistence - resolves \r overwrites to final state,
   * then sanitized: the column is jsonb, which Postgres refuses to store when
   * the payload carries a NUL or an unpaired surrogate. Raw build output does
   * (a failed docker exec surfaces the multiplexed stream, frame headers and
   * all), and the rejected UPDATE used to be read as a deploy failure. This is
   * the ONE place the persisted array is built.
   */
  const persistLogs = () => {
    logger.flush();
    return sanitizeLogsForPersistence(collapseTerminalLogs(logs));
  };

  const provisioned: { imageRef?: string } = {};
  const ctx: LifecycleContext = {
    runtime,
    project,
    dep,
    buildSessionId,
    persistLogs,
    logger,
    provisioned,
    resourceEvidence,
  };

  let buildResourcesForRecovery: ResourceConfig | null | undefined;
  try {
    // Decide the runtime modes as DATA (no mutate-then-undo). Two historical
    // flips, encoded in resolveBuildRuntimeModes: services → Docker (containers
    // can't run bare); a server/self-hosted STATIC app → BUILD in a Docker sandbox
    // but keep a BARE serve/lifecycle identity (files served by the edge — a
    // persisted "docker" would make rollback/purge 404-no-op on the release dir and
    // leak it). Cloud static + Docker-less desktop-local static keep their own mode.
    const serviceMode = await resolveServicePipelineMode(project, snapshot);
    snapshot.primaryAppServiceName = serviceMode.primaryApp?.app.name;
    const willRunServices = serviceMode.useServicePipeline || !!serviceMode.primaryApp;
    const managedTarget = resolveEffectiveTarget(plat.target, snapshot) === "cloud";
    await assertCloudDeploymentLimits(dep.organizationId, {
      projectId: project.id,
      resources: snapshot.resources, buildResources: snapshot.buildResources,
      runsApplication: needsRunningApplication({
        workload: snapshotToClass(snapshot).workload,
        runtimeMode: snapshot.runtimeMode,
        cloudStaticHosting: snapshot.cloudStaticHosting,
        willRunServices,
        hasPrebuiltImage: Boolean(snapshot.releaseImageRef),
      }),
      services: willRunServices ? serviceMode.servicePreflightServices : undefined,
      retainedImages: strictRefreshImages(snapshot),
    });
    if (managedTarget) {
      if (!project.workspaceId || !project.serverId) throw new Error("Select a managed server before deploying this project");
      logger.log("→ Connecting to the project's managed server.\n");
      snapshot.managedServer = await ensureCloudDockerWorkspace({
        projectId: project.id, organizationId: dep.organizationId,
        signal: cancellationSignal, onProgress: message => logger.log(message),
      });
      snapshot.managedWorkspaceId = project.workspaceId;
      snapshot.serverId = project.serverId;
      snapshot.runtimeMode = willRunServices || snapshot.handoverAppImage ? "docker" : snapshot.runtimeMode ?? (project.runtimeMode === "bare" ? "bare" : "docker");
      snapshot.buildStrategy = "server";
      if (!await repos.deployment.updateStatus(dep.id, "building", { meta: snapshot })) {
        throw new Error("Deployment was cancelled while connecting to its server");
      }
    }
    // The runtime/workload axis, resolved from the frozen snapshot triple
    // (issue #538). `web` | `worker` | `static` replaces the old `hasServer`
    // boolean, which couldn't tell a portless worker from a static site.
    const workload = snapshotToClass(snapshot).workload;
    const runtimeModes = resolveBuildRuntimeModes({
      workload,
      serverId: snapshot.serverId,
      baseTarget: plat.target,
      effectiveTarget: resolveEffectiveTarget(plat.target, snapshot),
      willRunServices,
      hasPrebuiltImage: Boolean(snapshot.releaseImageRef),
      runtimeMode: snapshot.runtimeMode,
      cloudStaticHosting: snapshot.cloudStaticHosting,
    });
    if (runtimeModes.buildRuntimeMode === "docker" && snapshot.deployTarget !== "cluster") {
      logger.log(
        willRunServices
          ? "→ Services require the Docker runtime — running this service deploy on Docker.\n"
          : snapshot.releaseImageRef
            ? "→ Prebuilt release image requires Docker — pulling and running it without a source build.\n"
            : workload === "worker"
              ? "→ Running the worker in Docker.\n"
            : "→ Static build runs in a Docker sandbox; files are served by the edge.\n",
      );
    }

    // Resolve the platform for the BUILD with buildRuntimeMode as an OVERRIDE on a
    // shallow snapshot copy (resolveDeploymentPlatform is read-only) — never mutate
    // the real snapshot for a transient build need.
    const resolved = await resolveDeploymentPlatform(
      runtimeModes.buildRuntimeMode && runtimeModes.buildRuntimeMode !== snapshot.runtimeMode
        ? { ...snapshot, runtimeMode: runtimeModes.buildRuntimeMode }
        : snapshot,
      { organizationId: dep.organizationId, basePlatform: plat },
    );

    runtime = resolved.platform.runtime;
    const buildRuntime = runtime;
    finishBuildCancellation = bindDeploymentBuildCancellation(
      cancellationSignal,
      () => buildRuntime.cancelBuild(buildSessionId),
    );
    if (cancellationSignal) runtime.setOperationSignal?.(cancellationSignal);
    routing = resolved.platform.routing;
    ssl = resolved.platform.ssl;
    system = resolved.platform.system;
    ctx.runtime = runtime;
    if (runtime !== plat.runtime) transports.add(runtime);
    // Persist the serve/lifecycle identity ONCE (no undo): bare for static
    // file-serve, docker for services, unchanged otherwise.
    if (runtimeModes.serveRuntimeMode !== undefined) {
      snapshot.runtimeMode = runtimeModes.serveRuntimeMode;
    }

    // Build + deploy routing, keyed off the RESOLVED runtime (ground truth) — this
    // is the one place the old scattered `instanceof` checks now live.
    const deployRouting = resolveDeployRouting({
      workload,
      runtimeName: runtime.name,
      managedServer: resolved.effectiveTarget === "cloud",
      cloudStaticHosting: snapshot.releaseImageRef ? "server" : snapshot.cloudStaticHosting,
      rootDirectory: snapshot.rootDirectory,
      outputDirectory: snapshot.outputDirectory,
    });

    if (runtime instanceof CloudDockerRuntime && deployRouting.deployMode === "static-file-serve") {
      // Failure/cancellation cleanup owns file artifacts, not Docker handles.
      ctx.runtime = runtime.staticServeRuntime();
      transports.add(ctx.runtime);
    }

    const usesManagedRouting = resolved.usesManagedRouting;
    const targetExecutor: CommandExecutor | null = resolved.platform.executor;
    // Static releases live on a mount the api container shares 1:1 with its host,
    // so on the local box they need no host channel — see `sharedMountExecutor`.
    const staticExecutor = await sharedMountExecutor(resolved.platform);

    // Surface the resolved deploy path so the operator can SEE where it lands —
    // in particular the self-hosted sandbox-vs-direct runtime, the choice that
    // could silently flip to "direct" before runtimeMode was persisted.
    logger.log(
      `→ Deploy target: ${resolved.effectiveTarget}` +
        (resolved.serverId ? ` (server ${resolved.serverId.slice(0, 8)})` : "") +
        ` · runtime: ${
          workload === "static"
            ? `static (build runtime: ${runtime.name}, served as files)`
            : workload === "worker"
              ? "worker (supervised container, no port, no route)"
              : runtime.name === "swarm" ? "Docker Swarm services"
              : runtime.name === "kubernetes" ? "Kubernetes replicas"
              : resolved.runtimeMode === "docker"
                ? "sandboxed (Docker container)"
                : "direct (host process)"
        }\n`,
    );

    if (serviceMode.primaryApp && snapshot.targetServiceIds?.length) {
      const { prepareInfrastructureScopeSnapshot } = await import("./primary-app-infrastructure");
      await prepareInfrastructureScopeSnapshot(project, dep, snapshot, runtime);
    }

    // Runtime roles (#935) run beside the single-app web container on a Docker
    // server. Refuse before the build, so a refused deploy runs no build, no
    // release command and no container.
    const rolesRefusal = rolesUnsupportedReason({
      roles: snapshot.roles,
      runtime,
      deployMode: deployRouting.deployMode,
      multiService: serviceMode.useServicePipeline,
    });
    if (rolesRefusal) throw new Error(rolesRefusal);

    // Say ONCE, next to the target it describes, that this box can't drive its host
    // (#509). Deliberately outside any `routeStrategy` branch: the port-scan hint it
    // replaces only appeared under loopback-port, which is half of why a demoted
    // channel reached the first crashed container unannounced. Never gates the deploy.
    const hostNotice = hostChannelDeployNotice(targetExecutor);
    if (hostNotice) logger.log(`${hostNotice}\n`, "warn");

    await repos.deployment.updateBuildSession(buildSessionId, {
      status: "building",
    });
    await setDeploymentStatus(dep.id, "building");

    // Record unchanged services up front. The service pipeline owns progress
    // rows for targeted services; GitHub observes the persisted attempt.
    await preCreateServiceDeployments(dep.id, project.id, {
      targetServiceIds: snapshot.targetServiceIds,
      forceAll: dep.forceAll ?? false,
    }).catch((err) => {
      // Best-effort: fan-out is a dashboard concern. A crash here must
      // not block the main build.
      errorDiagnostics.warn("platform/engine/modules/deployments/build-pipeline", `[build] preCreateServiceDeployments crashed for ${dep.id}:`, err);
    });

    // Only the saved build configuration becomes Docker limits. Cloud admission
    // reservations coordinate host activity; they must not replace those limits.
    const prodResources = resolveRuntimeResources(snapshot.resources);
    const buildResources = resolveBuildResources(snapshot.buildResources);
    const needsBuild = !snapshot.releaseImageRef && !snapshot.refreshAppDeploymentId &&
      (willRunServices ? cloudDockerNeedsBuild(serviceMode.servicePreflightServices, strictRefreshImages(snapshot)) : true);
    if (reservedBuildResources !== undefined && needsBuild) {
      if (!reservedBuildResources) throw new AppError("The build has no resource reservation. Submit a new deployment.", 409, "CLOUD_BUILD_RESERVATION_MISSING");
      buildResourcesForRecovery = buildResources;
      logger.log("→ Cloud build admitted on the selected server.\n");
    } else if (snapshot.managedServer?.ownerWorkspaceId && needsBuild) {
      const { sampleCloudWorkspaceResources, workspaceBuildResources } = await import("../../lib/cloud-workspace-host");
      const id = snapshot.managedServer.ownerWorkspaceId;
      const { usage, capacity } = await sampleCloudWorkspaceResources(dep.organizationId, id, buildResources.cpuCores > 0 || buildResources.memoryMb > 0);
      workspaceBuildResources(capacity, usage, buildResources);
      buildResourcesForRecovery = buildResources;
      logger.log("→ Building inside the selected workspace.\n");
    }

    // Decrypt env vars from deployment (self-contained). decryptEnvMap
    // drops keys that fail decryption rather than leaking ciphertext into
    // the build environment.
    const failedEnvKeys: string[] = [];
    const envMap = decryptEnvMap(
      (dep.envVars ?? {}) as Record<string, string>,
      (key: string, err: unknown) => {
        failedEnvKeys.push(key);
        errorDiagnostics.warn("platform/engine/modules/deployments/build-pipeline", `[build] failed to decrypt env var ${key}: ${safeErrorMessage(err)}`);
      },
    );
    logger.protectSecrets([
      ...Object.values(envMap),
      ...serviceMode.servicePreflightServices.flatMap(service => [
        ...Object.values(service.environment ?? {}),
        ...Object.values(service.buildArgs ?? {}).filter((value): value is string => typeof value === "string"),
      ]),
    ]);
    if (snapshot.roleConfiguration && failedEnvKeys.length)
      throw new Error("The active environment could not be decrypted. Re-enter the affected variables before applying role settings.");
    // Surface dropped env in the BUILD LOG (not just the server console) so a
    // key-rotation data loss is visible to the operator instead of the build
    // silently running with missing env.
    if (failedEnvKeys.length > 0) {
      logger.log(
        `⚠ ${failedEnvKeys.length} environment variable(s) could not be decrypted and were skipped: ` +
          `${failedEnvKeys.join(", ")}. The encryption key likely changed since they were saved — ` +
          `re-enter them in the project's Environment settings and redeploy.`,
        "warn",
      );
    }
    // Single source of truth for buildStrategy, at the point of use. The deploy
    // entry points already resolve this onto the snapshot, but a legacy frozen
    // meta reused via rollback can arrive with it undefined — route through the
    // authority (idempotent for an already-resolved value) instead of a hardcoded
    // "server" fallback that would override the stack default ("local"). Resolved
    // here, at the point of use, so every reader below sees one value.
    const buildStrategy = await settingsService.resolveStrategy(
      snapshot.framework,
      snapshot.buildStrategy,
      { deployTarget: snapshot.deployTarget },
    );
    // Written BACK, not just held locally. Without this the resolved value reached
    // only the readers in this function (clone planning), while `createBuildConfig`
    // further down copies `snapshot.buildStrategy` verbatim into the adapter's
    // BuildConfig — so the clone plan saw "server" and the runtime saw the frozen
    // "local". One snapshot, one answer.
    snapshot.buildStrategy = buildStrategy;
    const buildEnv = buildScopedEnvVars(envMap);

    // Resolve a fresh GitHub token for cloning private repos.
    // Policy lives in resolveBuildGitToken - local builds keep the broad
    // resolver chain (token never leaves the API); remote builds in App
    // mode are installation-only; remote builds in non-App modes still
    // ship the user's token but the preflight check warns first.
    //
    // Org scoping: pass the project's organizationId so the App installation
    // lookup uses (organizationId, owner). The resolver falls back to the
    // per-user installation row when the org has none, but the org path is
    // the canonical one for multi-user deploys.
    // Automated/webhook builds have no human actor. Attribute the GitHub
    // token lookup to the org OWNER — the cloud-identity holder who owns
    // the App installation and is the only role with default GitHub
    // access (members need an explicit grant). A "first member" actor
    // would be DENIED by the github-access gate and break the build.
    const orgOwner = await resolveOrgOwner(dep.organizationId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-pipeline"); return null; });
    const actorUserId = orgOwner?.userId ?? "";

    // Resolved up front so the relay-fallback gate below can exclude
    // multi-service builds (whose clone path differs).
    const { useServicePipeline, servicePreflightServices, primaryApp } = await resolveServicePipelineMode(
      project,
      snapshot,
    );

    if (serviceMode.primaryApp && !primaryApp)
      throw new Error("Project services changed during deployment preparation. Retry the deployment.");
    if (primaryApp) {
      snapshot.attachedInfrastructureServiceIds = primaryApp.infrastructure.map(service => service.id);
      await repos.deployment.updateStatus(dep.id, "building", { meta: snapshot });
    }

    // Pinned artifacts, image-only stacks and local uploads have no Git credential path.
    const needsGitSource = snapshotNeedsGitSource(snapshot, servicePreflightServices);
    const gitProvider = needsGitSource ? projectGitProvider(project) : null;

    // Projects created before a GitHub Enterprise source was connected may
    // still carry github.com's clone origin. The installation is the durable
    // source selector, so normalize the frozen snapshot at execution time too;
    // this covers old projects and source rebindings without a data rewrite.
    if (gitProvider && project.gitOwner && project.gitRepo) {
      const cloneUrl = await gitProvider.cloneUrl(
        dep.organizationId,
        projectRepositoryRef(project),
        project.installationId,
      ).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-pipeline"); return null; });
      if (cloneUrl) snapshot.repoUrl = cloneUrl;
    }

    // "Clone on the server" — clone the repo directly on the remote build host
    // instead of cloning on the orchestrator and transferring the context. The
    // BARE runtime always clones on the target; DOCKER (incl. services) does so
    // only when the deploy opted in (snapshot.cloneStrategy === "server"). Cloud
    // builds run inside the workspace and never apply.
    // Single source of truth for the clone decision — shared with preflight via
    // resolveClonePlan so the two can never disagree (the drift that let preflight
    // pass an api-host clone the pipeline then rejected for a remote token). It
    // decides where the clone runs, the credential purpose that follows from that,
    // and desktop-relay eligibility. The desktop relay (reverse tunnel; nothing
    // persisted) is opted into per deploy via snapshot.forwardGitCredentials.
    const clonePlan = resolveClonePlan({
      isHosted: env.CLOUD_MODE,
      effectiveTarget: resolved.effectiveTarget,
      serverId: resolved.serverId,
      runtimeIsBare: runtime.name === "bare",
      cloneStrategy: snapshot.cloneStrategy,
      buildStrategy,
      isDesktop: plat.target === "desktop",
      forwardGitCredentials: snapshot.forwardGitCredentials,
      preferTargetClone: !!project.gitOwner && !!gitProvider?.preferTargetClone,
      dockerTransport: runtime instanceof DockerRuntime ? runtime.transport.kind : undefined,
    });
    const cloneOnTarget = clonePlan.cloneRunsOnTarget;
    // The relay needs a real SSH reverse tunnel — `reverseForward` exists on every
    // SSH executor and is absent only on a LocalExecutor (relay.ts). This is the
    // TRUE capability gate (not the server's SSH auth method); combined with the
    // config-level relayEligible + a local gh (probed in resolveBuildGitToken),
    // it makes forwarding the automatic clone path ahead of the api-host fallback.
    const allowRelayFallback =
      clonePlan.relayEligible && typeof targetExecutor?.reverseForward === "function";

    // Only resolve a git clone token when the deploy actually needs a SOURCE.
    // A services deploy where every enabled service runs a registry IMAGE (no
    // build / dockerfile / monorepo) clones nothing — so demanding a remote
    // GitHub token there is wrong and hard-fails "No GitHub token available".
    // This is the SAME exemption preflight applies (checkConfig.needsProjectSource),
    // so the two can't disagree. One-click app installs (Convex, n8n, …) are
    // exactly this case: image services, hasBuild=false. This is what makes the
    // app-install and advanced-deploy paths converge on one behavior.
    //
    // A PINNED artifact (rollback restore / migration cutover) is git-free for
    // the same reason: its image already exists, so nothing is cloned or built.
    // snapshotNeedsGitSource owns both answers — see pinned-artifacts.ts.
    //
    // The services list is REQUIRED for the image-only exemption: without it the
    // helper falls back to the project-level hasBuild flag, which a webhook- or
    // adopted-Docker-created snapshot may leave set even though every service runs
    // a registry image. Same arguments preflight passes (preflight.ts) — the two
    // must agree or a rollback resolves a git token it has no use for.


    const gitCred: Awaited<ReturnType<typeof resolveBuildGitCredentials>> = needsGitSource
      ? await resolveBuildGitCredentials(project.gitProvider ?? DEFAULT_GIT_PROVIDER, {
          ctx: buildBackgroundContext({
            userId: actorUserId,
            organizationId: dep.organizationId,
            label: "build:resolve-git-token",
          }),
          projectId: project.id,
          owner: project.gitOwner ?? undefined,
          repo: project.gitRepo ?? undefined,
          installationId: project.installationId ?? undefined,
          buildStrategy: clonePlan.cloneCredentialPurpose,
          // Only meaningful for an on-server clone — lets a per-server GitHub auth
          // config (device token / PAT / SSH key) win for that server.
          serverId: clonePlan.cloneRunsOnTarget ? resolved.serverId : null,
          allowRelayFallback,
          // Docker clone-on-server can degrade to an api-host clone, so resolve
          // gracefully (a LOCAL fallback credential, flagged apiHostFallback) instead
          // of hard-failing at token resolution after the server is provisioned.
          allowApiHostFallback: !env.CLOUD_MODE && clonePlan.dockerClonesOnTarget,
          // Lets the chain ask the target server whether it already reaches this
          // repo on its own — only consulted for a clone that runs THERE.
          serverExecutor: clonePlan.cloneRunsOnTarget ? targetExecutor : null,
          repoUrl: snapshot.repoUrl,
          onLog: (message) => logger.log(message),
          // Read .gitmodules at the deployed ref for submodule token expansion.
          gitRef: dep.commitSha ?? dep.branch ?? null,
        })
      : {};

    // Clone-on-server needs a credential the build host can actually AUTHENTICATE
    // WITH. Four qualify: the server's own ambient git access (nothing moves), an
    // ssh key or App/PAT token we ship it, the desktop relay, or a public repo
    // (nothing needed). An apiHostFallback token is a LOCAL credential for cloning
    // on the orchestrator — NOT usable there — so it does not qualify. When
    // nothing qualifies, fall back to cloning on the API host and transferring the
    // context — warn, never hard-fail. (The BARE runtime always clones on the
    // target and is gated by preflight separately, so this only changes DOCKER.)
    // The rule itself lives with the credential type (`cloneOnServerAvailable`), so a capability
    // check shown in the picker and the decision made here can never disagree.
    const cloneCredentialAvailable = cloneOnServerAvailable(gitCred).available;
    const effectiveCloneOnTarget =
      cloneOnTarget && (env.CLOUD_MODE || runtime.name === "bare" || cloneCredentialAvailable);
    if (!env.CLOUD_MODE && cloneOnTarget && runtime.name !== "bare" && !cloneCredentialAvailable) {
      logger.log(
        "Clone-on-server was requested, but nothing can authenticate the clone on the build host — " +
          "the server has no Git identity of its own, no App/PAT token is available, and no git " +
          "identity could be forwarded. Falling back to cloning on the API host and transferring the " +
          "build context. To clone directly on the server, connect it under Servers → Connections " +
          "(a read-only per-repo deploy key is the narrowest option), or install the Openship App / " +
          "add a per-project clone token.",
        "warn",
      );
    } else if (effectiveCloneOnTarget && gitCred.relay) {
      logger.log(
        "Cloning on the build host via your forwarded git identity — the credential is used for this build only and never persisted on the server.",
      );
    }

    // Monorepo sub-app rows (kind="monorepo") fan out through the standard
    // compose pipeline below - each gets its own image, container, and
    // route. Per-app build/start commands live on the service row; no
    // project-row mirroring needed and no snapshot mutation here.

    const buildConfig = createBuildConfig({
      project,
      dep,
      snapshot,
      sessionId: buildSessionId,
      envVars: buildEnv.envVars,
      resources: buildResources,
      gitToken: gitCred.token,
    });
    // A static app builds via the minimal nginx image (generateStaticDockerfile);
    // only this flag selects it. Bare builds ignore it. A worker also has
    // hasServer=false but must build its OWN image, not the static nginx one —
    // so key strictly off the static workload, not `!hasServer` (issue #538-B).
    buildConfig.isStatic = workload === "static";
    logger.protectSecrets([gitCred.token ?? "", gitCred.ssh?.privateKey ?? ""]);
    buildConfig.gitTokenRepositories = gitCred.tokenRepositories;
    // When opted in, the runtime clones on the remote build host instead of the
    // orchestrator transferring the context. The credential arrives either via
    // the relay (gitCredentialHelperPath, set once the relay is open) or the
    // short-lived token already on buildConfig.gitToken.
    buildConfig.cloneOnServer = effectiveCloneOnTarget;
    // Per-server SSH clone credential (ssh-server-key / ssh-deploy-key mode).
    // Consumed by the adapter clone step (git@github.com + GIT_SSH_COMMAND).
    if (gitCred.ssh) buildConfig.gitSsh = gitCred.ssh;
    // The server authenticates with its own credentials. Gated on the clone
    // actually running there: on the api-host path this names an identity that
    // isn't ours to use, and the adapter would find no credential at all.
    if (gitCred.ambient && effectiveCloneOnTarget) buildConfig.gitAmbient = gitCred.ambient;

    // Desktop git-credential relay opener, shared by the single-app and compose
    // paths. Opens the reverse tunnel + remote helper (nothing persisted on the
    // build host); the caller closes it in a `finally` the moment the build (and
    // its clone) finishes. Returns null when no relay was requested.
    const openRelayIfNeeded = async (): Promise<{
      scriptPath: string;
      close: () => Promise<void>;
    } | null> => {
      if (!gitCred.relay) return null;
      if (!targetExecutor || !resolved.serverId) {
        throw new Error(
          "Git credential forwarding is enabled, but no SSH executor is available for this server.",
        );
      }
      const relay = await requireGitCapability(getGitProvider(project.gitProvider ?? DEFAULT_GIT_PROVIDER).openCloneRelay, "credential forwarding")({
        serverId: resolved.serverId,
        executor: targetExecutor,
        sessionId: buildSessionId,
        // Repo-pin the relay to exactly this deploy's repo (when known) so it
        // never vends creds for any other repo. Absent owner/repo (e.g. a
        // local-path project) degrades to host-pin only.
        expectedOwner: project.gitOwner ?? undefined,
        expectedRepo: project.gitRepo ?? undefined,
      });
      if (!relay) {
        throw new Error(
          "Git credential forwarding is enabled for this server, but its SSH auth method can't host the credential relay. Use key or password auth for this server, install the GitHub App, or add a per-project token.",
        );
      }
      return relay;
    };

    // GH-676: cap concurrent image builds per build host so a push that fans out
    // to several auto-deploying projects queues their builds instead of running
    // them all against one Docker/containerd store at once. Only the build phase
    // holds the slot. Managed Cloud has its own plan-based queue and skips this.
    const takeBuildSlot = (): Promise<BuildSlotRelease> => {
      if (runtime.name !== "docker" || (env.CLOUD_MODE && project.workspaceId)) return Promise.resolve(() => {});
      const limit = env.OPENSHIP_MAX_CONCURRENT_BUILDS;
      return acquireBuildSlot(resolved.hostPortTarget?.targetKey ?? buildHostKey(resolved.serverId), limit, {
        signal: cancellationSignal,
        onWait: (ahead) =>
          logger.log(
            `Waiting for a build slot: ${ahead} build${ahead === 1 ? " is" : "s are"} ahead of this one ` +
              `on ${resolved.serverId ? "this server" : "this machine"} (limit ${limit} at a time, ` +
              `OPENSHIP_MAX_CONCURRENT_BUILDS)…\n`,
          ),
      });
    };

    if (useServicePipeline && isMultiServiceRuntime(runtime)) {
      // A compose project's release phase would have to name a SERVICE to run in
      // (there is no single app image), which v1 doesn't model — so say so
      // instead of dropping the declaration on the floor.
      await runReleasePhase({
        commands: resolveReleaseCommands(snapshot.releaseCommands),
        deliberateSkipReason: releasePhaseSkipReason(dep.trigger, snapshot.targetServiceIds),
        signal: cancellationSignal,
        unsupportedReason: "Project release commands are not supported on multi-service deployments",
        unsupportedRemedy: MULTI_SERVICE_RELEASE_REMEDY,
        log: (message, level) => logger.log(`${message}\n`, level),
      });

      // snapshot.composeServices is a DeployableService[] - mixed compose +
      // monorepo. syncFromCompose strictly owns compose rows; passing a
      // monorepo entry in causes a ghost compose-kind row to be inserted
      // alongside the real monorepo row (no DB unique constraint on
      // (projectId, name)). Filter to compose-kind before handing it off.
      const composeOnly = snapshot.composeServices?.filter((s) => serviceKind(s) === "compose");
      if (snapshot.securityApproval) {
        const { assertSecurityRefreshConfiguration } = await import("../updates/security-refresh-guard");
        await assertSecurityRefreshConfiguration(await repos.project.findById(project.id), snapshot);
      }
      // An unattended trigger only updates artifacts. Its approval rejects config
      // drift; it must not replay configuration over edits saved after admission.
      if (composeOnly?.length && !snapshot.capacityAdjustment && !snapshot.securityApproval) {
        // removeMissing: false — this list is the release's frozen snapshot, not
        // an authoritative inventory. On a rollback it predates services added
        // since; on any deploy the delete cascades `service_deployment` and so
        // empties the input deployComposeServices reaps de-listed containers
        // from. Removal belongs to the explicit reconcile path.
        await repos.service.syncFromCompose(project.id, composeOnly, {
          removeMissing: false,
        });
      }

      // Clone-on-server for compose: open one repo-pinned relay for the whole
      // fan-out (all services share the same repo), thread its helper path into
      // every service buildConfig, and close it once the pipeline settles.
      const composeRelay = await openRelayIfNeeded();
      try {
        throwIfDeploymentCancelled(cancellationSignal);
        await executeComposePipeline({
          project,
          dep,
          runtime,
          routing,
          ssl,
          system,
          executor: targetExecutor,
          localHost: resolved.platform.localHost,
          hostPortTarget: resolved.hostPortTarget,
          usesManagedRouting,
          logger,
          ctx,
          snapshot,
          buildSessionId,
          composeInterpolationEnv: envMap,
          buildEnvVars: buildEnv.envVars,
          buildResources,
          runtimeResources: prodResources,
          gitToken: gitCred.token,
          gitTokenRepositories: gitCred.tokenRepositories,
          gitCredentialHelperPath: composeRelay?.scriptPath,
          gitSsh: gitCred.ssh,
          gitAmbient: effectiveCloneOnTarget ? gitCred.ambient : undefined,
          cloneOnServer: effectiveCloneOnTarget,
          signal: cancellationSignal,
          takeBuildSlot,
          onBuildFinished: () => finishCloudBuildPhase(project.workspaceId),
        });
      } finally {
        if (composeRelay) await composeRelay.close().catch((diagnosticFailure) => {
          observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-pipeline");
        });
      }

      // Roll per-service results up into the project status, emit
      // per-service Checks, and archive the previous deployment.
      await finalizeComposeDeploy({ project, dep, logger });
      return;
    }

    if (useServicePipeline) {
      const msg = `Project services are not supported on the "${runtime.name}" runtime yet. Use Docker runtime or deploy as a single app.`;
      logger.log(msg, "error");
      await onFailure(ctx, msg);
      return;
    }

    if (!snapshot.hasBuild) {
      logger.step(
        "build",
        "completed",
        "Build disabled - skipping install & build, using source directly",
      );
    }

    const buildFromSource = async (): Promise<Awaited<ReturnType<typeof runtime.build>>> => {
      // Desktop git credential relay (fallback): the operator opted this server
      // into forwarding and there's no App/PAT token. Open the relay (reverse
      // tunnel + remote helper) right before the build so the clone fetches the
      // gh identity on demand — nothing persisted on the build host — and tear it
      // down in `finally` the moment the build (and its clone) finishes.
      const deployRelay = await openRelayIfNeeded();
      if (deployRelay) {
        buildConfig.gitCredentialHelperPath = deployRelay.scriptPath;
      }
      beginBuildTiming(ctx);
      try {
        // static-sandbox: build in a Docker sandbox, then extract the doc-root to a
        // host dir the edge serves. Everything else (server apps, bare-built static
        // on a Docker-less local box, cloud) builds normally.
        if (deployRouting.buildMode === "static-sandbox") {
          // buildMode is derived from runtime.name === "docker", so the cast is sound.
          const result = await (runtime as DockerRuntime).buildStaticToHost(
            buildConfig,
            runtime instanceof CloudDockerRuntime
              ? runtime.staticBuildPath(buildSessionId)
              : `${STATIC_RELEASE_BASE}/.builds/${buildSessionId}`,
            logger,
          );
          return { ...result, durationMs: completeBuildTiming(ctx, result.durationMs) ?? undefined };
        }
        const result = await runtime.build(buildConfig, logger);
        return { ...result, durationMs: completeBuildTiming(ctx, result.durationMs) ?? undefined };
      } finally {
        // A thrown adapter has no BuildResult. Freeze elapsed build work before
        // closing the credential relay, whose teardown is not build time.
        completeBuildTiming(ctx);
        // Reverse tunnel + remote helper script torn down regardless of outcome —
        // the credential is reachable only for the build's duration.
        if (deployRelay) await deployRelay.close().catch((diagnosticFailure) => {
          observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-pipeline");
        });
      }
    };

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
    let buildResult = reusedArtifact ?? preparedReleaseImage;
    if (!buildResult) {
      const release = await takeBuildSlot();
      try {
        throwIfDeploymentCancelled(cancellationSignal);
        buildResult = await buildFromSource();
      } finally {
        release();
      }
    }
    buildResult.durationMs = completeBuildTiming(ctx, buildResult.durationMs) ?? undefined;

    // ONLY an artifact this deploy PRODUCED goes on the cleanup list. `provisioned`
    // exists so onFailure/onCancelled can reclaim a half-built image or build dir,
    // and a REUSED artifact is not one: it is the target release's own retained
    // artifact, which this deploy is restoring, not making. Recording it here meant
    // a rollback that failed for any transient reason — the health gate, a route
    // apply, a dropped SSH — destroyed the release it was restoring. For a static
    // release that is an `rm -rf` of `releases/<depId>`, so the retryable rollback
    // came back as ARTIFACT_GONE and a release with no commit became permanently
    // un-restorable; for a server app it is `removeImage` on the retained tag. A
    // PIN is meant to be exempt from reclamation, and reclaiming it on the way to
    // reporting a FAILED deploy is the one moment nothing else will notice.
    if (!reusedArtifact && buildResult.artifactOwned !== false) {
      provisioned.imageRef = buildResult.imageRef;
    }
    await finishCloudBuildPhase(project.workspaceId);

    // The adapter's build abort controller ends when it returns an image. The
    // outer deployment signal remains live through preflight/activate/routing,
    // so a cancel that landed at the image boundary cannot fall through into a
    // deploy just because Docker finished a few milliseconds earlier. The
    // ownership record above is deliberately established first so cancellation
    // also reclaims an image that finished at that boundary.
    if (cancellationSignal?.aborted) {
      await onCancelled(ctx, buildResult.durationMs, {
        keepProvisioned: deploymentCancellationKeepsProvisioned(cancellationSignal),
      });
      return;
    }

    // A reused STATIC release is a directory whose doc-root offset was decided when
    // its files were extracted, so it is read back from that release instead of
    // re-derived from today's runtime resolution — see `reusedReleaseRouting`.
    // `deployRouting` above stays the BUILD's answer: the pin is a hint, and when
    // the artifact is gone we build from source and that answer is the correct one.
    const servedRouting = reusedArtifact
      ? reusedReleaseRouting(deployRouting, snapshot.staticServeOutputDir)
      : deployRouting;

    if (buildResult.status === "cancelled") {
      await onCancelled(ctx, buildResult.durationMs, {
        keepProvisioned: deploymentCancellationKeepsProvisioned(cancellationSignal),
      });
      return;
    }

    if (buildResult.status === "failed") {
      const capacityError = cloudCapacityFailure(buildResult.errorCause, project.id, buildResourcesForRecovery, project.workspaceId);
      if (capacityError) throw capacityError;
      await onFailure(ctx, buildResult.errorMessage ?? "Build failed", buildResult.durationMs,
        deploymentResourceFailure({ project, message: buildResult.errorMessage ?? "", cause: buildResult.errorCause }));
      return;
    }

    // Guard: build must produce an imageRef to proceed to deploy
    if (buildResult.status !== "deploying" || !buildResult.imageRef) {
      const msg = "Build completed but did not produce a deployable artifact";
      logger.step("build", "failed", msg);
      await onFailure(ctx, msg, buildResult.durationMs);
      return;
    }

    if (buildResult.managedCacheTargets?.length) await repos.project.recordBuildCacheReceipt(project.id, project.id, { targets: buildResult.managedCacheTargets, deploymentId: dep.id, completedAt: new Date().toISOString() });
    const previousBuild = project.activeDeploymentId ? await repos.deployment.findById(project.activeDeploymentId) : null;
    if (buildResult.durationMs && previousBuild?.buildDurationMs) {
      const difference = (buildResult.durationMs - previousBuild.buildDurationMs) / 1000;
      logger.log(`Build time: ${(buildResult.durationMs / 1000).toFixed(1)}s; ${Math.abs(difference).toFixed(1)}s ${difference < 0 ? "faster" : "slower"} than the previous active build.\n`);
    }

    // Admission to release work and automatic cancellation race on this row.
    // If cancellation wins, never proceed to release commands or activation.
    if (await setDeploymentStatus(dep.id, "deploying", {
      extra: { imageRef: buildResult.imageRef, buildDurationMs: buildResult.durationMs },
    }) === false) {
      await onCancelled(ctx, buildResult.durationMs, { keepProvisioned: deploymentCancellationKeepsProvisioned(cancellationSignal) });
      return;
    }
    // A completed Docker image can survive a later runtime failure. Recording
    // is optional; a failed receipt write keeps the existing cleanup behavior.
    try {
      await recordDeploymentArtifacts(dep, runtime, [{ imageRef: buildResult.imageRef }]);
    } catch (error) {
      observeCaughtError(error, "platform/engine/modules/deployments/build-pipeline");
      logger.log("The completed image could not be retained for a deployment-only retry.\n", "warn");
    }

    // Keep the exact lock decision on the phase. Post-route claim convergence
    // must use the unlocked helper only when this wrapper really acquired the
    // target lock; inferring that again inside the phase risks a nested lock when
    // a restored release changes the effective serve mode.
    const hostPortTargetLockHeld =
      usesManagedRouting &&
      deployRouting.deployMode === "server" &&
      resolved.effectiveTarget !== "cloud" &&
      usesHostLoopbackUpstream(resolveRouteStrategy(project.routeStrategy), runtime);
    const phase: DeployPhaseInputs = {
      ctx,
      project,
      dep,
      snapshot: snapshot,
      buildSessionId,
      runtime,
      routing,
      ssl,
      system,
      targetExecutor,
      staticExecutor,
      baseTarget: plat.target,
      effectiveTarget: resolved.effectiveTarget,
      serverId: resolved.serverId,
      hostPortTarget: resolved.hostPortTarget,
      hostPortTargetLockHeld,
      usesManagedRouting,
      routeState,
      buildResult,
      envMap,
      prodResources,
      logger,
      deployRouting: servedRouting,
      transports,
      cancellationSignal,
      primaryApp,
    };

    if (hostPortTargetLockHeld && !phase.hostPortTarget) {
      throw new Error("Cannot allocate a routed host port without a physical target identity");
    }
    const deployConfig = createServerDeployConfig(phase);
    if (snapshot.roleConfiguration) {
      if (!(runtime instanceof DockerRuntime) || !runtime.supports("roles") || useServicePipeline)
        throw new Error("Runtime role configuration requires a single-app Docker deployment");
      const roleRuntime = runtime;
      const configure = async () => {
        if (primaryApp && (await repos.project.findById(project.id))?.activeDeploymentId !== snapshot.roleConfiguration!.sourceDeploymentId)
          throw new Error("The active app changed. Retry this infrastructure or role configuration.");
        if (primaryApp) {
          const { prepareAttachedInfrastructure, carryAttachedInfrastructure } = await import("./primary-app-infrastructure");
          if (snapshot.targetServiceIds?.length) await prepareAttachedInfrastructure(phase);
          else await carryAttachedInfrastructure(phase);
        }
        const { runRoleConfigurationRollout } = await import("./role-configuration-rollout");
        await runRoleConfigurationRollout({ project, dep, runtime: roleRuntime, config: deployConfig, logger, signal: cancellationSignal,
          beforeStart: containerId => attachLinkedNetworks(project.id, roleRuntime, (message, level) => logger.log(`${message}\n`, level), dep.id, [containerId]),
          publish: async (containerId, warningMessage) => {
            if (primaryApp) {
              const { recordPrimaryAppService } = await import("./primary-app-infrastructure");
              await recordPrimaryAppService(phase, containerId);
            }
            await onSuccess(ctx, { containerId, url: dep.url ?? undefined, durationMs: buildResult.durationMs, warningMessage });
          } });
      };
      if (primaryApp) await withProjectRuntimeTransition(project.id, configure, cancellationSignal);
      else await configure();
      await archivePreviousDeployment(dep, project, logger);
      return;
    }
    const activate = async () => {
      if (primaryApp) {
        const { prepareAttachedInfrastructure } = await import("./primary-app-infrastructure");
        await prepareAttachedInfrastructure(phase);
        throwIfDeploymentCancelled(cancellationSignal);
      }
      if (runtime.prepareDeployment && servedRouting.deployMode !== "static-file-serve") {
        const previous = await findActiveDeployment(project);
        deployConfig.previousContainerId = previous?.containerId ?? undefined;
        await runtime.prepareDeployment(deployConfig);
      }
      if (runtime instanceof DockerRuntime && servedRouting.deployMode !== "static-file-serve") {
        const previous = await findActiveDeployment(project);
        deployConfig.previousContainerId = previous?.containerId ?? undefined;
        await runtime.prepareDeploymentVolumes(deployConfig);
      }
      await executeReleasePhase(phase, deployConfig);
      throwIfDeploymentCancelled(cancellationSignal);
      return hostPortTargetLockHeld
        ? withHostPortTargetLock(
            phase.hostPortTarget!,
            () => executeServerDeploy(phase, deployConfig),
            cancellationSignal,
          )
        : executeServerDeploy(phase, deployConfig);
    };
    const previous = await findActiveDeployment(project);
    if (
      runtime instanceof DockerRuntime &&
      runtime.supports("roles") &&
      (snapshot.roles?.length || previous?.roleContainers?.length || primaryApp)
    ) {
      // Runtime/project precedes host-port ownership, matching teardown. The
      // wait is cancellable: deletion may hold this lock while stopping workers.
      const roleRuntime = runtime;
      await withProjectRuntimeTransition(
        project.id,
        async () => {
          throwIfDeploymentCancelled(cancellationSignal);
          await recoverProjectRoleHandovers(project.id);
          const liveProject = await repos.project.findById(project.id);
          if (primaryApp && liveProject?.activeDeploymentId !== project.activeDeploymentId)
            throw new Error("The active app changed while building. Retry this deployment.");
          if (!liveProject || liveProject.deletionInProgress)
            throw new Error("Project cleanup is pending");
          Object.assign(project, liveProject);
          logger.log("Checking earlier runtime role containers before handover...\n");
          const active = await findActiveDeployment(project);
          await assertRoleInventorySettled(roleRuntime, project.id, active?.roleContainers ?? []);
          try {
            await activate();
          } finally {
            const current = await repos.deployment.findById(dep.id);
            if (
              current &&
              pendingRoleHandover(current) &&
              current.roleHandover?.phase !== "kept" &&
              dep.roleHandover?.phase !== "kept" &&
              ctx.settled !== "ready" &&
              !deploymentCancellationKeepsProvisioned(cancellationSignal)
            ) {
              await recoverProjectRoleHandovers(project.id, {
                executingDeploymentId: dep.id,
              }).catch((error) => {
                observeCaughtError(error, "platform/engine/modules/deployments/build-pipeline");
                logger.log(
                  `Role handover recovery is pending: ${safeErrorMessage(error)}\n`,
                  "warn",
                );
              });
            }
          }
        },
        cancellationSignal,
      );
    } else await activate();
  } catch (err) {
    // Cancellation is a normal terminal outcome, not a pipeline failure. This
    // catches cancellation during setup/compose orchestration as well as the
    // explicit post-build guards; the hook is idempotent at the DB outcome
    // layer, and the settled check avoids duplicate cleanup when a child path
    // already handled it.
    if (cancellationSignal?.aborted && !ctx.settled) {
      await onCancelled(ctx, undefined, {
        keepProvisioned: deploymentCancellationKeepsProvisioned(cancellationSignal),
      }).catch((cancelErr) =>
        errorDiagnostics.error("platform/engine/modules/deployments/build-pipeline", `[DEPLOY] Cancel cleanup failed for ${dep.id}:`, cancelErr),
      );
      return;
    }
    const message = logger.redact(err instanceof Error ? err.message : "Unknown error");
    if (process.env.OPENSHIP_DEBUG_PIPELINE) errorDiagnostics.error("platform/engine/modules/deployments/build-pipeline", "[pipeline]", new Error(message));
    // Only an UNSETTLED error is a deploy failure. An error thrown after the
    // outcome was recorded is bookkeeping: reporting it as a failure would
    // invert a working deploy and tear its containers down.
    const capacityError = cloudCapacityFailure(err, project.id, buildResourcesForRecovery, project.workspaceId);
    await reportPipelineError(
      ctx, capacityError?.message ?? message, logger,
      capacityError
        ? { errorCode: capacityError.code, errorDetails: capacityError.details }
        : deploymentResourceFailure({
            project, message, cause: err,
            meta: err instanceof DeployError
              ? { errorCode: err.code, errorDetails: err.details }
              : undefined,
          }),
    );
  } finally {
    await finishBuildCancellation?.();
    // The deploy is over either way — release the loopback bridges it opened.
    // Readiness and final verification both settle before these transports close.
    for (const rt of transports) disposeRuntime(rt);

  }
}

export interface DeployPhaseInputs {
  primaryApp?: NonNullable<ReturnType<typeof primaryAppWithInfrastructure>>;
  ctx: LifecycleContext;
  project: Project;
  dep: Deployment;
  snapshot: DeploymentConfigSnapshot;
  buildSessionId: string;
  runtime: Awaited<ReturnType<typeof platform>>["runtime"];
  routing: Awaited<ReturnType<typeof platform>>["routing"];
  ssl: Awaited<ReturnType<typeof platform>>["ssl"];
  system: Awaited<ReturnType<typeof platform>>["system"];
  targetExecutor: CommandExecutor | null;
  /** Reaches the static release tree; see `sharedMountExecutor`. */
  staticExecutor: CommandExecutor | null;
  /** Base platform target ("desktop" | "selfhosted" | "cloud") + the resolved
   *  per-deployment target/server — used to gate the `.openship` manifest write
   *  to desktop-mode server deploys only. */
  baseTarget: string;
  effectiveTarget: string;
  serverId: string | null;
  /** Physical host key used by durable claims and the allocation lock. */
  hostPortTarget: HostPortTargetIdentity | null;
  /** Whether executeServerDeploy is already inside the physical-target lock. */
  hostPortTargetLockHeld: boolean;
  /** Cancellation for the outer build → deploy worker. */
  cancellationSignal?: AbortSignal;
  usesManagedRouting: boolean;
  routeState: Awaited<ReturnType<typeof resolveProjectRouteState>>;
  buildResult: BuildResult;
  envMap: Record<string, string>;
  prodResources: ResourceConfig;
  logger: BuildLogger;
  /** Build/deploy routing decided once from the resolved runtime (static-sandbox /
   *  static-file-serve / server / static-edge) — replaces scattered `instanceof`. */
  deployRouting: DeployRouting;
  /**
   * Transports this deploy opened, released together when it ends.
   *
   * A deploy resolves MORE than one runtime — its own target platform, plus the
   * PREVIOUS deployment's runtime to deactivate the old containers — and each one
   * for a remote server binds its own Docker-over-SSH loopback bridge that only
   * `dispose()` closes. A phase can't release its own (a throw would skip it, and
   * `executeBuildAndDeploy`'s catch can't see phase locals), so they're collected
   * here and released in that function's `finally`.
   */
  transports: Set<RuntimeAdapter>;
}

/**
 * How a deploy SERVES its workload — the one place the static-file-serve vs
 * running-process divergence lives. `buildDeployEnvironment` composes the
 * DeployEnvironment from a `ServeStrategy` (the divergent bits) + shared
 * orchestration (edge/routing/SSL setup, previous-deployment teardown, upstream
 * URL) — so no closure re-branches `isStaticFileServe`/`runtime.name`.
 */
interface ServeStrategy {
  readonly canOverlap: boolean;
  /** Preflight: ensure the runtime/toolchain is ready. Noop for static file-serve
   *  (nothing runs). */
  ensureRuntimeReady(): Promise<void>;
  /** Preflight: ensure the workload's host ports are free. Noop for file-serve
   *  (no listening port). */
  ensurePorts(config: DeployConfig, promptUser: PromptUserFn): Promise<void>;
  /** Deploy the workload; the caller checks containerId + shapes the result. */
  activate(config: DeployConfig, onLog: LogCallback): Promise<DeploymentResult>;
  /** File-serve → a filesystem `root`; running processes route via resolveTargetUrl. */
  resolveRoute?: (containerId: string, config: DeployConfig) => Promise<{ staticRoot: string }>;
  /**
   * Post-activate readiness probe. What "ready" means is the strategy's business:
   * a running process answers on its port, a static site has servable files.
   *
   * REPORTS rather than throws: returns a failure detail, or null when the check
   * passed. The caller owns the verdict, because whether a failure warns or vetoes
   * the deploy is the project's `readiness.onFailure` choice, not this strategy's.
   */
  readiness?: (containerId: string, config: DeployConfig) => Promise<string | null>;
  /**
   * Whether `readiness` can reach a non-local deployment.
   *
   * Static-output checks use the routing provider for every target.
   * Running-process checks use the target executor on Server deployments.
   * Omitted/false restricts this probe to local targets; stabilization is
   * independent and can still reject remote deployments.
   */
  readinessWorksRemotely?: boolean;
}

/**
 * Build the runtime DeployEnvironment (preflight + activate + deactivate +
 * route/url resolvers) for a server deploy. The static-vs-process divergence is
 * encapsulated in `serve`; this composes it with the shared orchestration.
 */
function buildDeployEnvironment(
  phase: DeployPhaseInputs,
  deps: {
    serve: ServeStrategy;
    previousRuntime: DeployPhaseInputs["runtime"];
    plannedDomains: ReturnType<typeof buildProjectRouteDomains>;
    /** Effective startup and optional readiness policy for this target. */
    readinessGate: ResolvedReadinessGate;
    /** Sink for a failure the gate decided to WARN about rather than veto. The
     *  caller folds these into the deploy's action-required warning. */
    onReadinessWarning: (detail: string) => void;
    /** Actual target topology after runtime capabilities are accounted for. */
    usesHostLoopback: boolean;
    /** The reservation is chosen during preflight, after this environment exists. */
    reservedHostPort?: () => number | undefined;
    /**
     * Reserve any loopback host ports after edge convergence, but before the
     * ordinary live-port check and activation. This ordering is security
     * sensitive: a migrated vhost must enter the durable avoid-set before a new
     * workload can capture the port it still dials.
     */
    prepareHostPorts?: (config: DeployConfig) => Promise<void>;
  },
): DeployEnvironment {
  const { runtime, system, targetExecutor, routeState, logger, effectiveTarget, project } = phase;
  const { serve, previousRuntime, plannedDomains, readinessGate, onReadinessWarning } = deps;

  return {
    canOverlap: serve.canOverlap,
    requireSuccessfulRoutes:
      effectiveTarget === "cloud" && phase.deployRouting.deployMode === "static-file-serve",
    // Explicit readiness probes still gate publication. The longer startup
    // observation is the final, visible phase while the new route can be opened.
    healthCheck: !readinessGate.probe.enabled
      ? undefined
      : (containerId, cfg) =>
          runReadinessGate({
            gate: { ...readinessGate, stabilization: { ...readinessGate.stabilization, enabled: false } },
            // Non-local probes must support the target's transport. Static-output
            // checks always do; running-process checks support Server targets.
            probe:
              serve.readiness && (effectiveTarget === "local" || serve.readinessWorksRemotely)
                ? () => serve.readiness!(containerId, cfg)
                : undefined,
            probeSkippedReason: serve.readiness
              ? `Readiness: skipped — dialing the app's port only works for a local ` +
                `target (this deploy targets "${effectiveTarget}"). Turn on the ` +
                `restart-loop watch to cover remote targets.`
              : undefined,
            onWarn: onReadinessWarning,
            log: (message, level) => logger.log(`${message}\n`, level ?? "info"),
          }),
    verifyPublished: async (containerId, _cfg, urls) => {
      await beginDeploymentVerification(phase.dep, logger, urls);
      await runReadinessGate({
        gate: { ...readinessGate, probe: { ...readinessGate.probe, enabled: false } },
        // A static release is files, not a process; it has no restart loop.
        stabilize: containerId.includes("/")
          ? undefined
          : async (windowMs) => {
              const [unstable] = (
                await verifyDeployedContainers(
                  runtime,
                  [{ serviceName: project.name || project.slug || "app", containerId }],
                  logger,
                  { windowMs, onUnverified: onReadinessWarning },
                )
              ).filter((finding) => !finding.verdict.ok);
              return unstable ? unstable.detail : null;
            },
        onWarn: onReadinessWarning,
        log: (message, level) => logger.log(`${message}\n`, level ?? "info"),
      });
    },
    restorePublishedRoutes: project.activeDeploymentId
      ? () => restoreProjectRouting(project, targetExecutor)
      : undefined,
    // Auto-revert for the stop-first (non-overlap) path. Wired for BOTH runtimes:
    // Docker takes this path too whenever routeStrategy is loopback-port (the
    // default), and while it was bare-only a failed gate left the old container
    // force-removed with nothing to restore — the new one was reaped as well, so a
    // failed readiness check took the app down entirely. `deactivate` now stops
    // (retains) the previous container on this path, so there is something to start.
    reactivatePrevious: (id: string) =>
      id.includes("/") ? Promise.resolve() : previousRuntime.start(id),
    preflight: targetExecutor
      ? async (cfg, promptUser) => {
          if (system) {
            const systemLog = (entry: { message: string; level: "info" | "warn" | "error" }) => {
              logger.log(`${entry.message}\n`, entry.level);
            };

            throwIfDeploymentCancelled(phase.cancellationSignal);
            await serve.ensureRuntimeReady();
            // Domains are OPTIONAL — edge/routing/SSL toolchain setup is
            // best-effort and must NEVER fail the deploy. If OpenResty/certbot
            // can't be installed, or 80/443 takeover is declined, the app still
            // deploys and runs on its port; routing is flagged action-required
            // and retried later (route registration below is also best-effort).
            try {
              if (plannedDomains.length > 0) {
                // Routing needs OpenResty on 80/443. If a foreign proxy already
                // holds them, HOLD the deploy and prompt (migrate / take over /
                // cancel) — the same session prompt flow used for port conflicts.
                const edge = await ensureEdge(
                  targetExecutor,
                  (p) =>
                    ensureRoutingReady(targetExecutor, system, {
                      onLog: systemLog,
                      promptUser: p,
                    }),
                  {
                    promptUser,
                    onLog: systemLog,
                    nginx: await resolveEdgeProviderOptions(phase.serverId ?? undefined),
                    edgeImage: pinnedEdgeImage(),
                  },
                );
                if (edge.migrated && !edge.ok) {
                  // ensureEdge already rolled back to the previous proxy — we
                  // just don't fail the deploy over it.
                  logger.log(
                    "Edge migration failed — rolled back to the previous proxy; the app will deploy unrouted (Retry routing from the Domains tab).\n",
                    "warn",
                  );
                }
              }
              // Prepare certbot for pending custom domains too. Issuance still
              // waits for verification, but Verify/the background verifier must
              // not require a second deploy merely to install the toolchain.
              if (plannedDomains.some((d) => d.requiresSslTooling)) {
                await system.ensureFeature("ssl", systemLog);
              }
              // Same idea for Openship Cloud's target check: make the box able to
              // answer it now, so a free domain added later doesn't need a redeploy
              // first. Cheap and idempotent (a couple of stats once written).
              if (plannedDomains.length > 0) {
                await ensureEdgeChallengeReady(phase.project.organizationId, phase.routing, {
                  serverId: phase.serverId ?? undefined,
                  onLog: (m) => logger.log(m, "warn"),
                });
                // Converge the box's other vhosts only when this deploy needs edge routing.
                await repairEdgeVhosts(phase.routing, {
                  onLog: (m, level) => logger.log(m, level ?? "info"),
                });
              }
            } catch (err) {
              observeCaughtError(err, "platform/engine/modules/deployments/build-pipeline");
              logger.log(
                `Edge/routing setup failed — deploy continues; the app runs on its port and routing is retried later: ${safeErrorMessage(err)}\n`,
                "warn",
              );
            }
          }

          throwIfDeploymentCancelled(phase.cancellationSignal);
          // This is deliberately outside the best-effort routing catch. A route
          // may be optional, but reusing a port that an unreadable/stale vhost
          // still targets is not: it can serve one project's container through
          // another project's hostname. The strict inventory either imports the
          // observed ports into durable claims or aborts before the old workload
          // is stopped and before the new one binds.
          await deps.prepareHostPorts?.(cfg);
          throwIfDeploymentCancelled(phase.cancellationSignal);
          await serve.ensurePorts(cfg, promptUser);
        }
      : undefined,
    activate: async (cfg, onLog) => {
      const r = await serve.activate(cfg, onLog);
      if (!r.containerId) throw new Error("Deploy produced no container");
      return { containerId: r.containerId, url: r.url };
    },
    deactivate: (id) => {
      // A path-shaped id is a static release DIR — remove the files. A bare
      // previousRuntime's destroy already rm's it; but a post-change static's
      // previousRuntime resolves to Docker, whose destroy(dir) is a 404 no-op
      // that would LEAK the dir, so rm it ourselves via the target FS.
      if (id.includes("/")) {
        if (previousRuntime.name === "bare") return previousRuntime.destroy(id);
        if (targetExecutor) return targetExecutor.rm(id);
        return previousRuntime.destroy(id);
      }
      return previousRuntime.name === "bare"
        ? previousRuntime.stop(id)
        : previousRuntime.destroy(id);
    },
    // The non-overlap pre-stop: free the port, but keep the old workload
    // restorable until the new one proves out. STOP for both runtimes — Docker
    // used to force-remove here, which is why a failed health gate could take the
    // app down with nothing to revert to.
    //
    // A path-shaped id is a static release DIR: nothing is "running", so there is
    // no port to free and nothing to stop. Leaving it in place is what makes it
    // restorable; `deactivate` above still removes it on the overlap/success path.
    deactivateRetaining: (id) => (id.includes("/") ? Promise.resolve() : previousRuntime.stop(id)),
    // Discard the retained container after success. Container runtimes only: bare's
    // stopped release is a DIRECTORY owned by the retention/rollback window, and
    // destroying it here would delete a release that rollback still expects (bare
    // already only ever stopped it, so "no retire" is its existing behaviour).
    retireRetainedPrevious:
      previousRuntime.name === "bare"
        ? undefined
        : (id: string) => (id.includes("/") ? Promise.resolve() : previousRuntime.destroy(id)),
    // Release the port the failed deployment is holding so the revert can rebind
    // it. Uses the CURRENT runtime (it started this container), not previousRuntime.
    stopActivated: (id: string) => (id.includes("/") ? Promise.resolve() : runtime.stop(id)),
    resolveRoute: serve.resolveRoute,
    resolveTargetUrl: async (id, port) => {
      const strategy = resolveRouteStrategy(phase.project.routeStrategy);
      // Host-loopback topologies dial the reserved publish selected in preflight.
      // Read it back from the runtime only as a fallback for an older/unpinned
      // activation. Bare has no separate publish: the resolver uses its
      // 127.0.0.1:<appPort> identity.
      let hostPort: number | undefined;
      if (deps.usesHostLoopback && runtime.name !== "bare") {
        hostPort =
          deps.reservedHostPort?.() ??
          (await runtime.getContainerInfo(id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-pipeline"); return null; }))?.hostPort ??
          undefined;
      }
      const targetUrl = await resolveUpstreamUrl({
        strategy,
        runtime,
        containerId: id,
        containerPort: port,
        hostPort,
      });
      // Managed routes validate the upstream against the project's processes
      // and containers in CloudInfraProvider. A bare process uses the VM's
      // loopback, but does not participate in self-hosted OpenResty claims.
      if (phase.effectiveTarget !== "cloud") {
        await reserveResolvedLoopbackRoutes({
          target: phase.hostPortTarget,
          projectId: project.id,
          runtime,
          routes: [{ targetUrl, serviceId: phase.primaryApp?.app.id ?? null, containerId: id, containerPort: port }],
        });
      }
      return targetUrl;
    },
  };
}

/** One candidate configuration for release commands and activation. Host-port
 * reservations and the previous release are assigned during activation preflight. */
export function createServerDeployConfig(phase: DeployPhaseInputs): DeployConfig {
  const { dep, project, snapshot, buildSessionId, buildResult, envMap, prodResources, routeState } = phase;
  assertDeployVolumePolicy(snapshot.volumes, phase.runtime);
  return {
    deploymentId: dep.id,
    projectId: project.id,
    buildSessionId,
    imageRef: buildResult.imageRef!,
    prebuiltImage: Boolean(snapshot.releaseImageRef),
    environment: dep.environment,
    port: snapshot.port,
    // A worker publishes and dials nothing: the runtime skips ExposedPorts /
    // PortBindings / PORT (issue #538-B). `port` is left set but inert.
    portless: phase.deployRouting.deployMode === "worker",
    // The build may override the start command once it knows the output shape
    // (e.g. Next.js standalone → `node server.js` instead of `next start`).
    startCommand: buildResult.startCommand ?? snapshot.startCommand,
    stack: snapshot.framework,
    // Lets the runtime put the project's `node_modules/.bin` on PATH before the
    // start command runs — `next start` is a dependency binary, not a system one.
    packageManager: snapshot.packageManager,
    envVars: envMap,
    resources: prodResources,
    restartPolicy: phase.deployRouting.deployMode === "static-file-serve" ? "no" : "always",
    runtimeName: project.slug ?? project.id,
    slug: project.slug ?? project.id,
    // Stable per-project DNS alias so a single-app native container is
    // reachable east-west (another linked project resolves `<alias>:<port>`),
    // mirroring what compose services already get. Read only by
    // DockerRuntime.deploy(); other runtimes ignore it. Publishing stays
    // loopback-only — an alias is not exposure until an explicit link
    // (attachLinkedNetworks) puts a consumer on this project's network.
    networkAlias: normalizeServiceLabel(project.slug || project.name),
    // A user-chosen custom hostname (Stage D) resolves ALONGSIDE the default.
    extraAliases: project.internalAlias
      ? [normalizeServiceLabel(project.internalAlias)]
      : undefined,
    publicEndpoints: routeState.publicEndpoints,
    outputDirectory: snapshot.outputDirectory,
    // Optional chaining for the same reason as `volumes` below: a snapshot
    // persisted before this field existed (or one that simply never set it) has
    // none, and a redeploy/restore of that release must not crash on it. It did —
    // `.length` on undefined — which made every such release un-restorable.
    productionPaths: snapshot.productionPaths?.length ? snapshot.productionPaths : undefined,
    // `?? []` because a snapshot persisted before this field existed has none —
    // redeploying an old deployment must not crash on it.
    volumes: snapshot.volumes ?? [],
  };
}

async function executeReleasePhase(phase: DeployPhaseInputs, config: DeployConfig): Promise<void> {
  const { dep, snapshot, runtime, project, logger, cancellationSignal } = phase;
  const processWorkload = phase.deployRouting.deployMode === "server" ||
    phase.deployRouting.deployMode === "worker";
  await runReleasePhase({
    commands: resolveReleaseCommands(snapshot.releaseCommands),
    deliberateSkipReason: releasePhaseSkipReason(dep.trigger, snapshot.targetServiceIds),
    signal: cancellationSignal,
    run: processWorkload && runtime.supports("releaseCommand") && runtime.runReleaseCommand
      ? (command) => runtime.runReleaseCommand!(config, command, logger.callback, {
          timeoutMs: RELEASE_COMMAND_TIMEOUT_MS,
          signal: cancellationSignal,
          beforeStart: (containerId) => attachLinkedNetworks(
            project.id, runtime, (message, level) => logger.log(`${message}\n`, level),
            dep.id, [containerId],
          ),
        })
      : undefined,
    unsupportedReason: processWorkload
      ? `The "${runtime.name}" runtime cannot run release commands`
      : "Static sites cannot run release commands",
    log: (message, level) => logger.log(`${message}\n`, level),
  });
}

/** Server deploy via runDeployPipeline (VM / Docker / Bare). Handles static-self-hosted too. */
async function executeServerDeploy(phase: DeployPhaseInputs, deployConfig: DeployConfig): Promise<void> {
  const {
    ctx,
    project,
    dep,
    snapshot,
    buildSessionId,
    runtime,
    routing,
    ssl,
    usesManagedRouting,
    routeState,
    buildResult,
    envMap,
    prodResources,
    logger,
  } = phase;

  // Static sites are served as files by the edge (OpenResty `root`), regardless
  // of how they were BUILT — a Docker sandbox (server/self-hosted, the common
  // case) or bare (Docker-less desktop "This Machine"). A dedicated bare
  // file-serve runtime rooted at the edge-shared STATIC_RELEASE_BASE promotes
  // the built dir into a release and hands the edge a `root`. Its executor is the
  // one that reaches that tree — SSH for a remote server, LOCAL for the local box,
  // where /opt/openship/static is the one bind mount the api container, the edge and
  // the host all see, so no host channel is in the path (`sharedMountExecutor`).
  const isStaticFileServe = phase.deployRouting.deployMode === "static-file-serve";
  // A worker is a running container like a server, but portless: no host port to
  // pin, no readiness dial, no route (issue #538-B). It reuses the server variant's
  // lifecycle (deploy + attach linked networks + restart:always) with the
  // port/route/readiness seams stubbed out below.
  const isWorker = phase.deployRouting.deployMode === "worker";
  const staticServeRuntime = isStaticFileServe
    ? runtime instanceof CloudDockerRuntime
      ? runtime.staticServeRuntime()
      : phase.effectiveTarget === "cloud" && runtime instanceof BareRuntime
        ? runtime
        : new BareRuntime({
            workDir:
              process.env.OPENSHIP_NATIVE === "true" && phase.effectiveTarget === "local"
                ? `${process.env.OPENSHIP_DATA_DIR}/workloads/static`
                : STATIC_RELEASE_BASE,
            executor: phase.staticExecutor ?? undefined,
          })
    : null;
  if (staticServeRuntime) phase.transports.add(staticServeRuntime);
  // Where the static doc-root lives: "" when a Docker sandbox build already
  // extracted it (release root), else the configured output dir (bare build).
  const staticServeOutputDir = phase.deployRouting.staticServeOutputDir;

  // Any host-loopback topology pins a stable LOOPBACK host port for docker so the
  // edge target is predictable and survives container restarts. Reused across
  // redeploys (persisted on the project); allocated once on first deploy from a
  // live-probed free port. Bare owns 127.0.0.1:<port> and needs none. The
  // `effectiveTarget !== "cloud"` guard makes explicit that a cloud deploy never
  // allocates a host port on the orchestrator (cloud routes via Oblien, not a
  // loopback port) — defense-in-depth against a cloud→host-exec slip.
  const routeStrategy = resolveRouteStrategy(project.routeStrategy);
  const usesHostLoopback = phase.effectiveTarget !== "cloud" || runtime.name === "bare"
    ? usesHostLoopbackUpstream(routeStrategy, runtime) : false;

  // Pages/file serving has no process to watch. Managed Cloud containers do,
  // including workers and private apps that have no public HTTP endpoint.
  const readinessGate = resolveReadinessGate(project.readiness, {
    managedCloud: phase.effectiveTarget === "cloud" && !isStaticFileServe,
  });
  // Failures the gate chose to WARN about (onFailure: "warn"), folded into the
  // deploy's action-required warning alongside routing issues.
  const readinessWarnings: string[] = [];

  // How this deploy SERVES — the single object holding the static-file-serve vs
  // running-process divergence (restart/overlap, preflight, activate, route,
  // health). buildDeployEnvironment composes the pipeline env from it; the shared
  // edge/routing orchestration stays there (not duplicated per strategy).
  const baseServe: ServeStrategy = isStaticFileServe
    ? {
        canOverlap: phase.effectiveTarget === "cloud",
        ensureRuntimeReady: async () => {},
        ensurePorts: async () => {},
        activate: (cfg) =>
          staticServeRuntime!.deployStatic({ ...cfg, outputDirectory: staticServeOutputDir }),
        resolveRoute: async (id) => ({
          staticRoot: resolveStaticOutputPath(id, staticServeOutputDir),
        }),
        // A static site has no port to dial, so "ready" means the FILES are
        // servable: the routed path resolves and has an index. Probed from where
        // the edge actually looks (auditStaticOutput picks the vantage point), so
        // this catches the one failure mode a static deploy has — a 404 — which a
        // port probe structurally cannot see.
        //
        // Same probe as the always-on advisory `outputCheck` below; the difference
        // is only consequence. That one records a hint, this one can gate the
        // deploy when the project opted in with onFailure "fail".
        readiness: async (containerId) => {
          const targets = staticOutputTargets(
            resolveStaticOutputPath(containerId, staticServeOutputDir),
            routeState.publicEndpoints,
          );
          const findings = await auditStaticOutput(
            { routing, runtime: staticServeRuntime, containerId },
            targets,
            logger,
          );
          // `checked:false` is "we couldn't look", not "it's broken" — an
          // inconclusive probe must never veto a deploy. The full precedence
          // (including "the edge proved it serves, so a missing index.html is not a
          // failure") lives in outputFindingIsBroken, shared with the advisory fold
          // below and the dashboard hint so all three agree.
          const broken = findings.filter(outputFindingIsBroken);
          if (broken.length === 0) return null;
          return broken.map(describeOutputFinding).join("\n");
        },
        // Probed through the routing provider, so a remote server answers too.
        readinessWorksRemotely: true,
      }
    : {
        // Overlap (run-new-then-swap, zero-downtime) needs a unique container +
        // its own host port; a pinned loopback port can't be double-bound and bare
        // binds a fixed port → stop-first.
        canOverlap: !usesHostLoopback && !runtime.supports("retainedServiceCutover"),
        ensureRuntimeReady: async () => {
          if (runtime.supports("clusterStatus")) return;
          const system = phase.system;
          if (!system) return;
          await system.ensureFeature("deploy", (entry) =>
            logger.log(`${entry.message}\n`, entry.level),
          );
        },
        ensurePorts: async (cfg, promptUser) => {
          if (runtime.supports("clusterStatus") || phase.effectiveTarget === "cloud") return;
          const executor = phase.targetExecutor;
          if (!executor) return;
          // A published container binds exactly ONE host port — the loopback pin.
          // Its own port lives in the container's network namespace and can never
          // collide on the host, so probing it there compares an unrelated number
          // against the host's listeners: an app on 80 behind the edge reported a
          // conflict with the edge itself, and the only "continue" action offered
          // would have freed the edge — taking every routed site down to publish
          // one. Probe what the workload actually binds, which is also the
          // backstop `allocateHostPort` documents.
          if (cfg.hostPort !== undefined) {
            // The outgoing deployment still holds the pin at preflight time: the
            // loopback-port strategy can't overlap, so the pipeline stops it in
            // the very next step. Prompting the operator about our own container
            // would stall every redeploy on a conflict that resolves itself.
            const previousHostPort = prevDep?.containerId
              ? await previousRuntime
                  .getContainerInfo(prevDep.containerId)
                  .then((info) => info?.hostPort)
                  .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-pipeline"); return undefined; })
              : undefined;
            if (previousHostPort !== cfg.hostPort) {
              const allocation = initialHostPortAllocation;
              const target = phase.hostPortTarget;
              await ensurePortAvailable(executor, cfg.hostPort, logger, promptUser, {
                suggestAlternative:
                  allocation && target && phase.hostPortTargetLockHeld
                    ? (excluded) =>
                        suggestAlternativePinnedHostPort({
                          target,
                          allocation,
                          excluded,
                          readClaims: () =>
                            prepareTargetPinnedHostPorts({
                              target,
                              edgeProxy: loopbackPortInventoryFor(routing, executor),
                            }),
                          allocate: (options) => allocateHostPort(executor, options),
                          isAvailable: (port) => isDockerHostPortAvailable(executor, port),
                          onSelected: (allocation) => {
                            attemptedHostPortAllocations.push(allocation);
                            pinnedHostPort = cfg.hostPort = allocation.port;
                          },
                        })
                    : undefined,
              });
            }
            return;
          }
          // Without an explicit host publish, a container's port belongs to
          // its own network namespace. Checking it on the host can pause an
          // unrelated Docker deployment on the edge's port (e.g. nginx on 80).
          if (runtime.name !== "bare") return;
          // Bare: the app owns 127.0.0.1:<port> on the host, so its declared
          // ports are the ones to check.
          const ports = Array.from(
            new Set(
              (routeState.publicEndpoints.length > 0
                ? routeState.publicEndpoints
                : [{ port: cfg.port }]
              )
                .map((endpoint) => endpoint.port ?? cfg.port)
                .filter((port): port is number => Number.isFinite(port)),
            ),
          );
          // As with the loopback pin above: the outgoing release still holds its
          // ports at preflight, and bare can't overlap, so the pipeline stops it
          // in the very next step. Prompting about it would stall every redeploy.
          for (const port of ports) {
            await ensurePortAvailable(executor, port, logger, promptUser, {
              outgoingDeploymentId: prevDep?.id,
            });
          }
        },
        activate: async (cfg, onLog) => {
          const deployed = await runtime.deploy(cfg, onLog);
          // Single-app consumer: join the networks of any internally-linked
          // source apps so injected internal hosts (e.g. db:5432) resolve. The
          // compose path does this in compose/deploy.service.ts; this closes the
          // single-container gap. Service links require successful networking.
          await attachLinkedNetworks(project.id, runtime, (m, level) =>
            logger.log(`${m}\n`, level), cfg.deploymentId,
          );
          return deployed;
        },
        resolveRoute: undefined,
        readiness: async (containerId, cfg) => {
          // Address, dialing machine, and every message: all in probeDeployedReadiness, so
          // the compose per-service probe cannot answer this differently.
          const verdict = await probeDeployedReadiness({
            runtime,
            containerId,
            primaryPort: cfg.port,
            probe: readinessGate.probe,
            targetExecutor: phase.targetExecutor,
            log: (message, level) => logger.log(message, level),
          });
          // Could not ASK — so there is no verdict, and a verdict is the only thing
          // allowed to fail a deploy. Warn and pass: destroying a running deployment
          // because the probe couldn't reach it is GH-583, where a host channel that
          // forbade port forwarding read exactly like a dead app.
          if (verdict.skipped) {
            logger.log(
              `Health check SKIPPED: ${verdict.skipped} The deploy is left live and unverified.\n`,
              "warn",
            );
            return null;
          }
          return verdict.failure;
        },
        // Connected and managed servers share the same probe through their own
        // executor. A cluster without a comparable host does not use this path.
        readinessWorksRemotely: runtime.name !== "kubernetes" && Boolean(phase.targetExecutor),
      };

  // A worker serves through the running-process lifecycle (baseServe, since
  // `isStaticFileServe` is false for deployMode "worker") but publishes no port
  // and exposes no route. Stub the port/route/readiness seams: `ensurePorts`
  // has nothing to check, there's no port to dial for readiness, and overlap is
  // off so two instances never double-consume a queue during a swap.
  const serve: ServeStrategy = isWorker
    ? {
        ...baseServe,
        canOverlap: false,
        ensurePorts: async () => {},
        resolveRoute: undefined,
        readiness: undefined,
      }
    : baseServe;

  let pinnedHostPort: number | undefined;
  let initialHostPortAllocation: AllocatedPinnedHostPort | undefined;
  const attemptedHostPortAllocations: Array<
    Pick<AllocatedPinnedHostPort, "claim" | "previousClaim" | "claimWasCreated">
  > = [];
  const needsHostLoopbackClaim =
    usesManagedRouting && usesHostLoopback && !isStaticFileServe && !isWorker && phase.effectiveTarget !== "cloud";
  if (needsHostLoopbackClaim && (!phase.hostPortTarget || !phase.targetExecutor)) {
    throw new Error("Cannot inspect routed host ports without a physical target executor");
  }

  // Allocation is a PRE-FLIGHT effect, not an input-construction effect. In
  // particular it must run after edge migration: the migration may import a
  // stopped project's vhost to 127.0.0.1:X, and X has to be quarantined before
  // this deployment chooses a port. The promise makes the hook idempotent if a
  // pipeline wrapper probes preflight more than once.
  let hostPortPreparation: Promise<void> | null = null;
  const prepareHostPorts = needsHostLoopbackClaim
    ? async (config: DeployConfig): Promise<void> => {
        hostPortPreparation ??= (async () => {
          const target = phase.hostPortTarget!;
          const executor = phase.targetExecutor!;
          const claims = await prepareTargetPinnedHostPorts({
            target,
            edgeProxy: loopbackPortInventoryFor(routing, executor),
          });

          if (runtime.name !== "bare") {
            // Durable claims are host-wide, including other organizations and
            // stopped containers. The target lock surrounding this phase keeps
            // inventory → reservation → Docker bind atomic against other deploys.
            const owner = {
              projectId: project.id,
              serviceId: phase.primaryApp?.app.id ?? null,
              containerPort: snapshot.port,
            } as const;
            const allocation = await allocateAndReservePinnedHostPort({
              target,
              claims,
              owner,
              // Prefer the target's reservation, not this targetless cache. The
              // helper consults claims first, so a migration cannot move source
              // ownership.
              cachedPreferred: project.hostPort,
              allowLegacyContainerPort: true,
              allocate: (allocationOptions) => allocateHostPort(executor, allocationOptions),
            });
            attemptedHostPortAllocations.push(allocation);
            initialHostPortAllocation = allocation;
            pinnedHostPort = allocation.port;
            // A scan that couldn't RUN is not "nothing is listening". Say so
            // here or the bind failure blames Docker for a host we couldn't read.
            if (!allocation.scanned) {
              logger.log(
                `Couldn't read live port occupancy on the target, so ${pinnedHostPort} avoids only ` +
                  `database-pinned ports. If publishing it fails as "already allocated", ` +
                  `check that Openship can reach this host (Servers → this box).\n`,
                "warn",
              );
            }
            return;
          }

          // Bare apps bind their declared ports directly on the host. They
          // participate in the same namespace or a stopped bare app's old vhost
          // can be captured by a later Docker allocation.
          const barePorts = new Set(
            (routeState.publicEndpoints.length > 0
              ? routeState.publicEndpoints
              : [{ port: snapshot.port }]
            )
              .map((endpoint) => endpoint.port ?? snapshot.port)
              .filter((port): port is number => Number.isSafeInteger(port) && port > 0),
          );
          for (const port of barePorts) {
            const owner = { projectId: project.id, serviceId: phase.primaryApp?.app.id ?? null, containerPort: port } as const;
            const exact = findOwnedPinnedHostPort(claims, owner);
            const legacy = claims.find(
              (claim) =>
                claim.projectId === project.id &&
                claim.serviceId === (phase.primaryApp?.app.id ?? null) &&
                claim.containerPort === null &&
                claim.port === port,
            );
            const claim = await reserveTargetPinnedHostPort(target, {
              ...owner,
              containerPort: exact ? exact.containerPort : legacy ? legacy.containerPort : port,
              port,
            });
            attemptedHostPortAllocations.push({
              claim,
              previousClaim: exact ?? legacy,
              claimWasCreated: !exact && !legacy,
            });
          }
        })();

        await hostPortPreparation;
        // runDeployPipeline passes this same mutable config from preflight into
        // activate. Assign only after the reservation is durable.
        config.hostPort = pinnedHostPort;
      }
    : undefined;

  const prevDep = await findActiveDeployment(project);
  deployConfig.previousDeploymentId = prevDep?.id;

  // Resolve the previous deployment + its runtime so we can deactivate it cleanly.
  // A DISTINCT platform from this deploy's, so on a remote server it binds its own
  // bridge. Registered rather than released here: `deployEnv` closes over it to
  // deactivate/destroy the old containers, so it has to outlive this line — and the
  // `=== runtime` fallback must never be disposed, since that IS the live deploy's
  // transport (the Set dedupes it away).
  const previousRuntime = prevDep?.containerId
    ? await resolveDeploymentRuntime(prevDep)
        .then((r) => r.runtime)
        .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-pipeline"); return runtime; })
    : runtime;
  if (previousRuntime !== runtime) phase.transports.add(previousRuntime);

  // buildProjectRouteDomains turns the project's public endpoints (and
  // existing domain rows) into concrete routes. We persist a domain
  // record for each up front because SSL provisioning inside
  // runDeployPipeline writes cert status back onto these rows.
  const projectDomains = await repos.domain.listByProject(project.id);
  const domainByHostname = new Map(
    projectDomains.map((domain) => [domain.hostname.toLowerCase(), domain]),
  );
  const projectPlannedDomains = buildProjectRouteDomains({
    project,
    projectDomains,
    managedSlug: routeState.publicEndpoints.length > 0 ? routeState.primarySlug : undefined,
    publicEndpoints: routeState.publicEndpoints,
    runtimeName: runtime.name,
    certificateManagement: ssl.certificateManagement,
    usesManagedRouting,
    isStatic: isStaticFileServe,
    // Match live routing repair: a verified Domains-tab hostname on a single
    // app serves that app even when no endpoint mapping was saved (#1281).
    ...(!isStaticFileServe && !isWorker && phase.effectiveTarget !== "cloud"
      ? { defaultTargetPort: deployConfig.port }
      : {}),
    staticContainerPort:
      !isStaticFileServe &&
      phase.effectiveTarget === "cloud" &&
      runtime.name === "docker" &&
      snapshotToClass(snapshot).workload === "static"
        ? deployConfig.port
        : undefined,
  });
  const servicePlannedDomains = phase.primaryApp ? buildServiceRouteDomains({
    project, service: phase.primaryApp.app, runtimeName: runtime.name,
    certificateManagement: ssl.certificateManagement, usesManagedRouting, domainByHostname,
  }) : [];
  // Keep the existing service row as hostname owner. Project-level aliases still
  // work, while a mirrored endpoint cannot silently rebind a service domain.
  const plannedDomains = phase.primaryApp
    ? [...new Map([...projectPlannedDomains, ...servicePlannedDomains]
        .map(route => [route.hostname, route])).values()]
    : projectPlannedDomains;
  if (isStaticFileServe && phase.effectiveTarget === "cloud" && plannedDomains.length === 0) {
    throw new Error(
      "Cloud Pages requires a public endpoint. Configure a free or custom domain before deploying.",
    );
  }
  // Domains to prune after a successful deploy: project-level rows that
  // no longer back a current public endpoint AND aren't among the routes
  // we just planned. The size>0 guard is a safety valve — if endpoint
  // resolution yielded nothing (transient/empty), prune nothing rather
  // than nuke every route. The plannedHostnames check is belt-and-braces:
  // never prune a hostname this same deploy is registering.
  const activeRouteIds = new Set(
    routeState.publicEndpoints.map((endpoint) => endpoint.id).filter((id): id is string => !!id),
  );
  const plannedHostnames = new Set(plannedDomains.map((domain) => domain.hostname.toLowerCase()));
  const obsoleteProjectDomains =
    activeRouteIds.size > 0
      ? projectDomains.filter(
          (domain) =>
            !domain.serviceId &&
            // Never sweep a user-connected custom domain (may be portless / not a
            // build endpoint) — only free/generated routes are eligible.
            domain.domainType !== "custom" &&
            !activeRouteIds.has(domain.id) &&
            !plannedHostnames.has(domain.hostname.toLowerCase()),
        )
      : [];

  // Persist a domain record for each planned route. Track only generated rows
  // this call authoritatively created so they can be rolled back if the deploy
  // fails. Custom domains are durable user configuration, not deployment
  // artifacts: a failed redeploy must never detach them from the project.
  const createdDomainIds: string[] = [];
  const domainClaimWarnings: string[] = [];
  // Only domains we could CLAIM get routed. A hostname owned by another project
  // (ConflictError) is skipped entirely — not just un-claimed but NOT routed in
  // nginx either, or we'd hijack the other project's route. Domains are optional,
  // so a conflict never fails the deploy; it's flagged action-required instead.
  const routableDomains: typeof plannedDomains = [];
  for (const route of plannedDomains) {
    try {
      const ensured = await ensureRouteDomainRecord({
        projectId: project.id,
        route,
        domainByHostname,
      });
      const domainRecord = ensured.domain;
      if (ensured.created && domainRecord && domainRecord.domainType !== "custom") {
        createdDomainIds.push(domainRecord.id);
        logger.log(`Created domain record for "${route.hostname}".\n`);
      }
      // Same ordering hole the compose path has: the plan above was built from the
      // rows read BEFORE this loop, so a hostname minted right here was planned
      // with no row and came out `provisionSsl: false` — see
      // withEnsuredDomainRecord. Re-resolve against the row that exists now.
      routableDomains.push(withEnsuredDomainRecord(route, domainRecord));
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/deployments/build-pipeline");
      const message = safeErrorMessage(err);
      logger.log(`Skipping domain "${route.hostname}" (not routed — ${message}).\n`, "warn");
      domainClaimWarnings.push(`${route.hostname}: ${message}`);
    }
  }

  // Runtime deploy environment (preflight + activate + deactivate + resolvers).
  let deployEnv = buildDeployEnvironment(phase, {
    serve,
    previousRuntime,
    plannedDomains,
    readinessGate,
    onReadinessWarning: (detail) => readinessWarnings.push(detail),
    usesHostLoopback,
    reservedHostPort: () => pinnedHostPort,
    ...(prepareHostPorts ? { prepareHostPorts } : {}),
  });

  // Publish managed edge mappings before advertising links. Obsolete routes
  // stay available until verification succeeds, so recovery can restore them.
  let postSync: { warningMessage?: string } = {};
  const verifyPublished = deployEnv.verifyPublished!;
  deployEnv.verifyPublished = async (containerId, config, urls) => {
    postSync = await runPostDeploySync({
      plannedDomains, obsoleteProjectDomains: [], routing, usesManagedRouting,
      organizationId: dep.organizationId, serverId: phase.serverId ?? undefined, logger,
    });
    await verifyPublished(containerId, config, postSync.warningMessage ? [] : urls);
  };

  // Gate on the ROUTABLE set, not the plan: `routableDomains` carries the
  // post-ensure SSL verdict (and drops hostnames another project owns), and it is
  // what `toRoutedDomainInputs` hands the pipeline. Reading the pre-ensure plan
  // here left the tracked provider unwired for a first-deploy domain — so even
  // once issuance fired, nothing persisted the cert status onto the row.
  const deploySsl = routableDomains.some((domain) => domain.provisionSsl)
    ? createTrackedSslProvider(ssl, domainByHostname, (m) => logger.log(`${m}\n`))
    : ssl;

  // Pre-deploy backups have completed in kickoffBuild before workspace admission.

  // Reap leftover containers from a previous MULTI-SERVICE / monorepo
  // deployment when this deploy collapses to single-app mode. runDeployPipeline
  // only deactivates prevDep.containerId — which in compose mode is just the
  // old primary service's container (or the literal "compose" sentinel, not a
  // real container) — so the remaining per-service containers
  // (openship-{slug}-{service}) have no owner in the single-app path and would
  // otherwise orphan. Skip the one runDeployPipeline already handles and the
  // sentinel. Best-effort; never blocks the deploy.
  if (prevDep) {
    const prevServiceDeps = await repos.service.listByDeployment(prevDep.id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-pipeline"); return []; });
    for (const sd of prevServiceDeps) {
      if (!isRealContainerRef(sd.containerId) || sd.containerId === prevDep.containerId ||
        phase.primaryApp?.infrastructure.some(service => service.id === sd.serviceId)) {
        continue;
      }
      try {
        await previousRuntime.destroy(sd.containerId);
        logger.log(`Stopped leftover service container (${sd.containerId.slice(0, 12)}).\n`);
      } catch (err) {
        observeCaughtError(err, "platform/engine/modules/deployments/build-pipeline");
        logger.log(
          `Warning: failed to stop leftover service container: ${safeErrorMessage(err)}\n`,
          "warn",
        );
      }
    }
  }

  // Sanitized rather than passed through: this reaches generated nginx config, and
  // the row can also carry a value seeded from a repo config, not just the API.
  const proxySettings = sanitizeProxySettings(project.routingConfig?.proxy);

  // Runtime roles (#935): start this deployment's worker and scheduler containers
  // before the web container, beside the previous ones (see role-rollout.ts).
  // Runs when this deploy declares roles OR the previous one ran some, so roles
  // removed from openship.json are retired too.
  let roleRollout: RoleRollout | undefined;
  let roleFailure: DeployPipelineResult | undefined;
  const roleHandover =
    snapshot.roles?.length || prevDep?.roleContainers?.length
      ? await beginRoleHandover({
          dep,
          previous: prevDep,
          config: deployConfig,
          roles: snapshot.roles,
        })
      : undefined;
  if (roleHandover)
    deployEnv = roleHandoverEnvironment(deployEnv, roleHandover, phase.cancellationSignal);
  if (snapshot.roles?.length || prevDep?.roleContainers?.length) {
    try {
      roleRollout = await rolloutRoles(
        runtimeRoleRolloutDeps({
          roles: snapshot.roles,
          previousRoles: (prevDep?.meta as DeploymentConfigSnapshot | null)?.roles,
          previous: prevDep?.roleContainers,
          recordCreated: roleHandover?.recordCreated,
          recordStopIntent: roleHandover?.recordStopIntent,
          runtime,
          previousRuntime,
          config: deployConfig,
          logger,
          beforeStart: (containerId) => attachLinkedNetworks(
            project.id, runtime, (message, level) => logger.log(`${message}\n`, level),
            dep.id, [containerId],
          ),
          stabilizationWindowMs: readinessGate.stabilization.windowMs,
          signal: phase.cancellationSignal,
          keepProvisionedOnCancel: () => deploymentCancellationKeepsProvisioned(phase.cancellationSignal),
        }),
      );
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/deployments/build-pipeline");
      // rolloutRoles unwinds failures, including a failed pre-start journal write.
      const cancelled =
        phase.cancellationSignal?.aborted === true || err instanceof DeploymentCancelledError;
      if (cancelled) {
        logger.log("Role rollout cancelled.\n", "warn");
        roleFailure = { status: "cancelled", error: "Deployment cancelled" };
      } else {
        logger.log(`Role rollout failed: ${safeErrorMessage(err)}\n`, "error");
        roleFailure = { status: "failed", error: safeErrorMessage(err) };
      }
    }
  }

  // The shared pipeline retires the previous workload after a successful swap.
  // Snapshot retention keeps Docker images and stopped Bare releases, not live
  // copies of old containers.
  const deployResult: DeployPipelineResult = roleFailure ?? await runDeployPipeline(
    deployEnv,
    {
      config: deployConfig,
      previousContainerId: prevDep?.containerId ?? undefined,
      domains: toRoutedDomainInputs(routableDomains),
      routing: createProjectRouteRegistrar(project, routing),
      ssl: deploySsl,
      routeOptions: {
        ...(project.webhookDomain
          ? { webhookDomain: project.webhookDomain, webhookProxy: webhookProxyTarget }
          : {}),
        ...(proxySettings ? { proxy: proxySettings } : {}),
        // The project's vercel.json rules. Required, not optional: registerRoute REPLACES
        // the vhost, so without them this deploy DELETES any redirects/headers/cleanUrls a
        // domain edit or "Retry routing" had installed — a rule that worked would stop
        // working on the next push, silently.
        //
        // Skips are logged here (and nowhere else on this path): this is the single-app /
        // static shape, so no composite planner runs afterwards to resolve a path rewrite
        // against a real backend — what the compiler refused is genuinely not live, and the
        // deploy log is where someone looks after editing vercel.json. Same wording the
        // compose composite path uses, so there is one phrase to recognise.
        ...compileProjectRoutingFields(project.routingConfig, (note) =>
          logger.log(`vercel.json rule not applied — ${note}\n`, "warn"),
        ),
      },
      promptUser: (prompt) =>
        raceDeploymentCancellation(
          sessionManager.promptUser(dep.id, prompt),
          phase.cancellationSignal,
        ),
      signal: phase.cancellationSignal,
      keepProvisionedOnCancel: deploymentCancellationKeepsProvisioned(phase.cancellationSignal),
    },
    logger,
  ).catch(async (err) => {
    await roleRollout?.abort();
    throw err;
  });

  if (deployResult.preserveActivated) {
    // The same durable "kept" journal used by cancellation prevents role
    // recovery from removing a candidate that may still be receiving traffic.
    if (dep.roleHandover) dep.roleHandover.phase = "kept";
    await roleHandover?.kept().catch(error => {
      observeCaughtError(error, "platform/engine/modules/deployments/build-pipeline");
      logger.log("Could not persist retained role state; manual recovery is required.\n", "warn");
    });
    if (deployResult.containerId) await repos.deployment.setContainerId(dep.id, deployResult.containerId).catch(error => {
      observeCaughtError(error, "platform/engine/modules/deployments/build-pipeline");
      logger.log("Could not record the retained container; manual recovery is required.\n", "warn");
    });
  }

  if (deployResult.status === "cancelled") {
    if (deploymentCancellationKeepsProvisioned(phase.cancellationSignal))
      await roleHandover?.kept();
    // A cancellation can land after preflight reserved a host port or created a
    // generated domain, but before the pipeline reaches its normal success/fail
    // convergence. Reclaim only claims this attempt newly owns; an existing
    // exact claim remains protected for the live release.
    const keepProvisioned = deployResult.preserveActivated || deploymentCancellationKeepsProvisioned(phase.cancellationSignal);
    if (!keepProvisioned && phase.hostPortTarget && attemptedHostPortAllocations.length > 0) {
      await releaseNewPinnedHostPortClaims(
        phase.hostPortTarget,
        attemptedHostPortAllocations,
      ).catch((err) =>
        { observeCaughtError(err, "platform/engine/modules/deployments/build-pipeline"); return logger.log(
          `Warning: failed to release cancelled host-port reservations: ${safeErrorMessage(err)}\n`,
          "warn",
        ); },
      );
    }
    for (const id of keepProvisioned ? [] : createdDomainIds) {
      await repos.domain.remove(id).catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-pipeline");
      });
    }
    if (!keepProvisioned) await roleRollout?.abort();
    if (
      !keepProvisioned && deployResult.containerId &&
      !isStaticFileServe
    ) {
      await runtime
        .destroy(deployResult.containerId)
        .catch((err) =>
          { observeCaughtError(err, "platform/engine/modules/deployments/build-pipeline"); return logger.log(
            `Warning: failed to clean up cancelled container: ${safeErrorMessage(err)}\n`,
            "warn",
          ); },
        );
    }
    await onCancelled(ctx, buildResult.durationMs, {
      keepProvisioned,
    });
    return;
  }

  if (deployResult.status === "failed") {
    if (!deployResult.preserveActivated) await roleRollout?.abort();
    // Reap the container this deploy STARTED if it failed during/after routing.
    // activeDeploymentId only advances on SUCCESS, so a started-but-failed
    // container is never any future deploy's prevDep and the 1-deep
    // prev-deactivation can never reach it — that's exactly how containers
    // piled up (3 for one project). Destroy it via the current runtime now.
    // Static deploys have no container. Best-effort + idempotent.
    let failedWorkloadCleaned = !deployResult.containerId || isStaticFileServe;
    if (!deployResult.preserveActivated && deployResult.containerId && !isStaticFileServe) {
      try {
        await runtime.destroy(deployResult.containerId);
        failedWorkloadCleaned = true;
      } catch (err) {
        observeCaughtError(err, "platform/engine/modules/deployments/build-pipeline");
        logger.log(
          `Warning: failed to clean up container after deploy failure: ${safeErrorMessage(err)}\n`,
          "warn",
        );
      }
    }
    if (phase.hostPortTarget && attemptedHostPortAllocations.length > 0) {
      // Never blindly release a fresh claim after activation. If cleanup failed,
      // the workload can still own the bind; and even though route failures are
      // normally best-effort, a future pipeline change must not turn a written
      // vhost into an unclaimed upstream. Once workload cleanup is confirmed, the
      // same strict edge-scan convergence used on success can release only ports
      // proven absent while preserving every prior exact owner.
      const hasLegacyPreviousClaim = attemptedHostPortAllocations.some(
        (allocation) => allocation.previousClaim && allocation.previousClaim.containerPort === null,
      );
      if (!failedWorkloadCleaned) {
        logger.log(
          "Host-port reservation cleanup deferred because the failed workload could not be stopped; all reservations were retained.\n",
          "warn",
        );
      } else if (!phase.targetExecutor || hasLegacyPreviousClaim) {
        logger.log(
          "Host-port reservation cleanup deferred because prior ownership could not be proven exactly; all reservations were retained.\n",
          "warn",
        );
      } else {
        const desiredPublishes = attemptedHostPortAllocations.flatMap((allocation) => {
          const previous = allocation.previousClaim;
          return previous?.containerPort !== null && previous?.containerPort !== undefined
            ? [
                {
                  serviceId: previous.serviceId,
                  containerPort: previous.containerPort,
                  hostPort: previous.port,
                },
              ]
            : [];
        });
        const convergence = {
          target: phase.hostPortTarget,
          projectId: project.id,
          desiredPublishes,
          edgeProxy: loopbackPortInventoryFor(routing, phase.targetExecutor),
        };
        try {
          if (phase.hostPortTargetLockHeld) {
            await convergeTargetHostPortClaimsUnlocked(convergence);
          } else {
            await convergeTargetHostPortClaims(convergence);
          }
        } catch (err) {
          observeCaughtError(err, "platform/engine/modules/deployments/build-pipeline");
          logger.log(
            `Host-port reservation cleanup deferred; uncertain reservations were retained safely. ${safeErrorMessage(err)}\n`,
            "warn",
          );
        }
      }
    }
    // Roll back the domain rows this deploy created — it didn't take, so
    // its routes must not linger (they'd resurface as planned routes next
    // deploy). Best-effort; pre-existing rows are left untouched.
    for (const id of deployResult.preserveActivated ? [] : createdDomainIds) {
      await repos.domain
        .remove(id)
        .catch((err) =>
          { observeCaughtError(err, "platform/engine/modules/deployments/build-pipeline"); return logger.log(
            `Warning: failed to roll back domain record: ${safeErrorMessage(err)}\n`,
            "warn",
          ); },
        );
    }
    await onFailure(ctx, deployResult.error, buildResult.durationMs, {
      errorCode: deployResult.errorCode,
      errorDetails: deployResult.errorDetails,
    }, { keepProvisioned: deployResult.preserveActivated });
    return;
  }

  // The web container is live and routed: the previous deployment's role
  // containers retire now, the same moment its web container did. A removal
  // that fails comes back as a warning for this deploy (folded in below).
  await roleHandover?.committing();
  const roleRetirementWarning = await roleRollout?.commit();

  // Allocation authority is the target-scoped claim written before activation.
  // Keep the historical scalar only as a routing/UI compatibility cache, and do
  // not move it to a migration target until that target is genuinely live.
  if (pinnedHostPort !== undefined && pinnedHostPort !== project.hostPort) {
    await repos.project.update(project.id, { hostPort: pinnedHostPort }).catch((err) => {
      observeCaughtError(err, "platform/engine/modules/deployments/build-pipeline");
      logger.log(
        `Warning: the deployment is live and its host port is reserved, but the project cache ` +
          `could not be updated: ${safeErrorMessage(err)}\n`,
        "warn",
      );
    });
  }

  await runPostDeploySync({
    plannedDomains,
    obsoleteProjectDomains,
    routing,
    usesManagedRouting: false,
    organizationId: dep.organizationId,
    serverId: phase.serverId ?? undefined,
    // prevDep is intentionally NOT passed to runPostDeploySync anymore —
    // the RollbackOrchestrator below owns prev-artifact lifecycle now.
    // Keeping runPostDeploySync for managed-routing + obsolete-domain
    // cleanup only.
    logger,
  });

  // Route mutation is complete now, including removal of obsolete vhosts in
  // runPostDeploySync. Converge only at this boundary: releasing earlier could
  // let another deployment inherit a port which an old edge route still dials.
  //
  // This also runs when the NEW topology is container-IP/static. Its desired set
  // is then empty, which is how a successful loopback -> non-loopback transition
  // reclaims the old reservation. Such a path did not take the outer allocation
  // lock, so it acquires the lock here instead of calling the unlocked helper.
  let hostPortClaimWarning: string | undefined;
  if (phase.hostPortTarget && phase.targetExecutor) {
    const desiredPublishes = needsHostLoopbackClaim
      ? runtime.name === "bare"
        ? [...new Set(attemptedHostPortAllocations.map((allocation) => allocation.claim.port))].map(
            (port) => ({ serviceId: phase.primaryApp?.app.id ?? null, containerPort: port, hostPort: port }),
          )
        : pinnedHostPort !== undefined
          ? [{ serviceId: phase.primaryApp?.app.id ?? null, containerPort: snapshot.port, hostPort: pinnedHostPort }]
          : []
      : [];
    const convergence = {
      target: phase.hostPortTarget,
      projectId: project.id,
      desiredPublishes,
      edgeProxy: loopbackPortInventoryFor(routing, phase.targetExecutor),
    };
    try {
      const result = phase.hostPortTargetLockHeld
        ? await convergeTargetHostPortClaimsUnlocked(convergence)
        : await convergeTargetHostPortClaims(convergence);
      if (result.released > 0) {
        logger.log(
          `Released ${result.released} obsolete host-port reservation${result.released === 1 ? "" : "s"}.\n`,
        );
      }
    } catch (error) {
      observeCaughtError(error, "platform/engine/modules/deployments/build-pipeline");
      hostPortClaimWarning =
        "Host-port reservation cleanup was deferred; uncertain reservations were retained safely.";
      logger.log(`${hostPortClaimWarning} ${safeErrorMessage(error)}\n`, "warn");
    }
  }

  // Advisory port check — confirm the app is actually listening on its exposed
  // port(s) from INSIDE the instance. Runs after the deploy is live and never
  // throws (auditPorts is fully guarded), so it can't fail or delay-revert the
  // deploy; the result is pure metadata the dashboard uses to offer a "wrong
  // port?" fix. Exposed ports = the same publicEndpoints→port set the firewall
  // step uses. Static self-hosted has no listening process to probe.
  const auditedPorts = Array.from(
    new Set(
      (deployConfig.publicEndpoints && deployConfig.publicEndpoints.length > 0
        ? deployConfig.publicEndpoints
        : [{ port: deployConfig.port }]
      )
        .map((endpoint) => endpoint.port ?? deployConfig.port)
        .filter((port): port is number => Number.isFinite(port)),
    ),
  );
  const portCheck =
    isStaticFileServe || !deployResult.containerId
      ? []
      : await auditPorts(runtime, deployResult.containerId, auditedPorts, logger);

  // The file-side twin, for the case that HAS no port: a static site 404s when the
  // edge's `root` doesn't resolve to something servable, and until this ran the
  // static branch above just returned [] with nothing in its place — so the one
  // deploy shape whose only failure mode IS a 404 was the one shape we never
  // checked. Probed through `routing`, so it answers from where OpenResty looks
  // (a `root` present on the host but not bind-mounted into the edge container
  // reads as missing here — exactly the 404 a host-side probe can't see).
  const outputCheck =
    isStaticFileServe && deployResult.containerId
      ? await auditStaticOutput(
          { routing, runtime: staticServeRuntime, containerId: deployResult.containerId },
          staticOutputTargets(
            resolveStaticOutputPath(deployResult.containerId, staticServeOutputDir),
            routeState.publicEndpoints,
          ),
          logger,
        )
      : [];

  // `metaPatch` is spread into deployment.meta (persisted) and read back for the
  // SSE payload in onSuccess, so both live + refresh see the same result.
  const metaPatch: Record<string, unknown> = {};
  const priorImageReceipts = (dep.meta as { runtimeImages?: unknown } | null)?.runtimeImages ??
    (prevDep?.meta as { runtimeImages?: unknown } | null)?.runtimeImages;
  metaPatch.runtimeImages = recordRuntimeImageReceipts(priorImageReceipts,
    buildResult.baseImages !== undefined && buildResult.imageRef
      ? [{ imageRef: buildResult.imageRef, baseImages: buildResult.baseImages }] : []);
  // Image preparation resolves a registry tag to its immutable repo digest.
  // Freeze that exact reference into the successful deployment so a rollback
  // can re-pull the same bytes even after local image retention expires.
  if (snapshot.releaseImageRef && (runtime.supports("dockerHost") || runtime.supports("clusterStatus")) && buildResult.imageRef) {
    metaPatch.runtimeImageSource = runtimeImageTrackingRef(snapshot.releaseImageRef,
      (dep.meta as { runtimeImageSource?: unknown } | null)?.runtimeImageSource,
      dep.trigger === "rollback" || !!snapshot.refreshAppDeploymentId || !!snapshot.handoverAppImage);
    metaPatch.releaseImageRef = buildResult.imageRef;
  }
  if (portCheck.length > 0) metaPatch.portCheck = portCheck;
  if (outputCheck.length > 0) metaPatch.outputCheck = outputCheck;
  // Persist WHERE this deploy serves from. It can't be recomputed later: the read
  // path sees runtimeMode "bare" (the serve identity) and would answer
  // `project.outputDirectory`, while a sandbox-built static actually serves the
  // release root. See DeploymentMeta.staticServeOutputDir.
  if (isStaticFileServe) metaPatch.staticServeOutputDir = staticServeOutputDir;
  // Surface a free-domain edge-sync failure so the deploy doesn't read as cleanly
  // green with a dead .opsh.io URL. `edgeUnsynced` is the structured signal the
  // project status reads to flag "Action Required" + offer Retry routing;
  // `deployWarning` is the human message (both cleared when routing later syncs).
  if (postSync.warningMessage) {
    metaPatch.deployWarning = postSync.warningMessage;
    metaPatch.edgeUnsynced = true;
  }
  // Per-domain route-registration failures are best-effort in the pipeline
  // (domains are optional; the container is up + healthy). Fold them into the
  // SAME "Action Required" signal so an unrouted domain shows a routing warning
  // + the Domains-tab dot instead of failing an otherwise-good deploy. Cleared
  // by Retry routing / the next clean deploy.
  const routeIssues = [...domainClaimWarnings, ...(deployResult.routeWarnings ?? [])];
  // Check uncertain certificate records against this deploy's target. Routing
  // can succeed with only a bootstrap certificate; an SSH failure can also leave
  // a working certificate's metadata stale. The shared auditor distinguishes them.
  const tlsPending = await auditRoutedDomainTls({
    projectId: project.id,
    routes: routableDomains,
    routeWarnings: routeIssues,
    ssl,
    log: (message) => logger.log(`${message}\n`, "warn"),
  });
  if (routeIssues.length || tlsPending.length) {
    const msg = routeIssuesWarning(routeIssues, tlsPending);
    metaPatch.deployWarning = metaPatch.deployWarning ? `${metaPatch.deployWarning} · ${msg}` : msg;
    metaPatch.edgeUnsynced = true;
  }

  // An opted-in readiness check that failed with onFailure "warn": the deploy is
  // live, and this says what didn't answer. Kept as its OWN key rather than folded
  // into `deployWarning`, because any deployWarning makes the project read
  // `routingUnsynced` and offer "Retry routing" — the wrong fix to suggest for an
  // app that didn't answer on its port.
  // Make the always-on output verdict VISIBLE. Until this, the one deploy shape
  // whose only failure mode is a 404 recorded its finding into meta and told
  // nobody: the opt-in readiness gate is off by default, nothing read
  // `meta.outputCheck`, and a static site with an empty doc-root — or a doc-root
  // the edge cannot actually serve — reported fully green.
  //
  // Reuses the exact `deployWarning` + `edgeUnsynced` pair the routing/TLS blocks
  // above set, so the project's "Action Required" state, the Domains-tab dot and
  // the Retry-routing affordance all light up with no new meta key, no new
  // pending-action kind and no new dismissal surface — and the next clean deploy
  // clears it. Deliberately a WARNING, never a failure: the files are one setting
  // away from correct, so reverting a deploy over it helps nobody.
  //
  // Placed after the other writers ON PURPOSE — the postSync branch above ASSIGNS
  // deployWarning rather than appending, so folding this in earlier would let a
  // free-domain sync warning silently drop it.
  const outputBroken = outputCheck.filter(outputFindingIsBroken);
  if (outputBroken.length > 0) {
    const outputWarning =
      `Static output: ${outputBroken.map(describeOutputFinding).join(" ")} ` +
      `Check the Output Directory and redeploy.`;
    metaPatch.deployWarning = metaPatch.deployWarning
      ? `${String(metaPatch.deployWarning)} · ${outputWarning}`
      : outputWarning;
    metaPatch.edgeUnsynced = true;
  }

  if (readinessWarnings.length > 0) {
    metaPatch.readinessWarning = readinessWarnings.join(" · ");
  }

  // The warning belongs in the TRACE, not only on the SSE meta. It used to reach
  // the terminal solely because the dashboard wrote it client-side, so it was
  // absent from the persisted log — invisible on replay, in history, and to the
  // CLI. Emitting it here (matching the compose path's wording) makes the server
  // the single writer for every warning, so the client never has to add one.
  // The role retirement warning stays out of `deployWarning` for the same reason
  // as readiness: that key means routing trouble and offers "Retry routing".
  const deployWarnings = [
    metaPatch.deployWarning,
    metaPatch.readinessWarning,
    hostPortClaimWarning,
    roleRetirementWarning,
  ].filter((warning): warning is string => typeof warning === "string" && warning.length > 0);
  const warningMessage = deployWarnings.join(" · ");
  if (warningMessage) {
    logger.log(`Deployment completed with warnings: ${warningMessage}\n`, "warn");
  }

  throwIfDeploymentCancelled(phase.cancellationSignal);
  if (phase.primaryApp) {
    const { recordPrimaryAppService } = await import("./primary-app-infrastructure");
    await recordPrimaryAppService(phase, deployResult.containerId!);
  }
  await onSuccess(ctx, {
    containerId: deployResult.containerId!,
    url: deployResult.url,
    durationMs: buildResult.durationMs,
    ...(warningMessage ? { warningMessage } : {}),
    ...(Object.keys(metaPatch).length > 0 ? { metaPatch } : {}),
  });
  if (
    roleHandover &&
    !roleRetirementWarning &&
    (await repos.project.findById(project.id))?.activeDeploymentId === dep.id
  ) {
    await roleHandover.complete();
  }

  // FINAL STEP (desktop-only, best-effort): mirror this project onto the
  // server's .openship/manifest.json so a fresh orchestrator can re-adopt it.
  // Self-gated inside — a no-op for VPS/self-hosted and non-server targets.
  await syncProjectToServerManifest({
    baseTarget: phase.baseTarget,
    effectiveTarget: phase.effectiveTarget,
    serverId: phase.serverId,
    executor: phase.targetExecutor,
    project,
    deployment: dep,
    containerId: deployResult.containerId!,
    log: (msg) => logger.log(`${msg}\n`),
  });

  await archivePreviousDeployment(dep, project, logger);
}

/** After a successful deploy: managed-edge sync + prune obsolete
 *  domains/routes. Previous-deployment artifact lifecycle has moved
 *  to the RollbackOrchestrator (rollback/rollback-orchestrator.ts). */
async function runPostDeploySync(opts: {
  plannedDomains: ReturnType<typeof buildProjectRouteDomains>;
  obsoleteProjectDomains: Domain[];
  routing: Awaited<ReturnType<typeof platform>>["routing"];
  usesManagedRouting: boolean;
  organizationId: string;
  serverId?: string;
  logger: BuildLogger;
}): Promise<{ warningMessage?: string }> {
  const {
    plannedDomains,
    obsoleteProjectDomains,
    routing,
    usesManagedRouting,
    organizationId,
    serverId,
    logger,
  } = opts;

  // Collect free-domain edge-sync failures so a self-hosted + free-.opsh.io
  // deploy that comes up locally but whose cloud edge route didn't wire is
  // surfaced as a deployment warning — not just a buried log line that leaves
  // the operator with a green deploy and a dead URL.
  // Best-effort: this only wires the free .opsh.io URL through cloud edge.
  // Containers are up and custom domains route locally, so a cloud failure
  // (403, slug taken, unreachable) must not fail the deploy. Shared with the
  // standalone "retry routing" action via syncManagedEdgeRoutes.
  const edgeFailures: string[] = [];

  if (usesManagedRouting) {
    const managedTargets = plannedDomains
      .filter((d) => d.isCloud && d.managedSubdomain)
      .map((d) => ({ hostname: d.hostname, subdomain: d.managedSubdomain! }));
    const { failures } = await syncManagedEdgeRoutes(managedTargets, {
      organizationId,
      serverId,
      onLog: (msg, level) => logger.log(msg, level),
    });
    edgeFailures.push(...failures);
  }

  for (const domain of obsoleteProjectDomains) {
    if (routing) {
      await routing.removeRoute(domain.hostname).catch((err) => {
        observeCaughtError(err, "platform/engine/modules/deployments/build-pipeline");
        const message = safeErrorMessage(err);
        logger.log(
          `Warning: failed to remove stale route ${domain.hostname}: ${message}\n`,
          "warn",
        );
      });
    }

    await repos.domain.remove(domain.id).catch((err) => {
      observeCaughtError(err, "platform/engine/modules/deployments/build-pipeline");
      const message = safeErrorMessage(err);
      logger.log(
        `Warning: failed to remove stale domain record ${domain.hostname}: ${message}\n`,
        "warn",
      );
    });
  }

  // Previous-image GC moved to the RollbackOrchestrator. It archives
  // the prev image (not destroys it) so rollback stays possible, and
  // prunes beyond rollbackWindow + skips pinned.

  if (edgeFailures.length === 0) return {};
  return { warningMessage: edgeUnsyncedWarning(edgeFailures, "redeploy to retry") };
}
