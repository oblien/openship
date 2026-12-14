/** Shared deployment admission, backups, execution ownership and completion. */
import { finishReleaseExecution, releaseExecutorFor } from "./release-executor";
import { withDeploymentExecutionOwnership } from "../../lib/deployment-execution-ownership";
import { withDiagnosticSpan } from "@repo/core/diagnostics/node";
import {
  reportError,
  reportCaughtError as observeCaughtError,
  diagnostics as errorDiagnostics,
} from "@repo/core/diagnostics";
import { repos, runOutsideAdvisoryLock, type Project, type Deployment } from "@repo/db";
import {
  CloudBuildAdmissionDeferredError,
  withCloudBuildActivity,
  releaseCloudBuildSlot,
  runOutsideCloudBuildActivity,
} from "../../lib/cloud-build-activity";
import { withCloudWorkspaceActivity, runOutsideCloudWorkspaceActivity } from "../../lib/cloud-workspace-lock";
import { runOutsideProjectRuntimeLock } from "../../lib/project-runtime-lock";
import { resolveDeploymentEnvironment } from "./deployment-environment";
import { cloudProjectActivityScope, safeErrorMessage } from "@repo/core";
import type { LogEntry, ResourceConfig } from "@repo/adapters";
import { cloudCapacityFailure } from "../../lib/cloud-capacity";
import { env } from "../../config/index";
import { type DeploymentMeta } from "../../lib/deployment-runtime";
import { firePreDeployBackups, type PreDeployBackupPolicy } from "../backups/triggers/pre-deploy";
import * as sessionManager from "./session-manager";
import { collapseTerminalLogs } from "./terminal-logs";
import { sanitizeLogsForPersistence } from "./build-log-sanitize";
import { type DeploymentConfigSnapshot } from "./build.service";
import {
  registerDeploymentExecution,
  releaseDeploymentExecution,
  throwIfDeploymentCancelled,
} from "./deployment-cancellation";

export { resolveServicePipelineMode } from "./runtime-release/execute";
export { finalizeComposeDeploy, createServerDeployConfig, type DeployPhaseInputs } from "./runtime-release/deploy";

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

/**
 * Spawn the actual build pipeline for a freshly-queued deployment.
 *
 * Three callers (triggerDeployment, startBuild, redeployBuildSession) all
 * need to: locate the build session, register the SSE channel, then
 * fire-and-forget the release executor with the safety-net error handler.
 * Extracted so changes (telemetry, throttling, queueing) happen in one
 * place instead of drifting across three.
 *
 * Returns the buildSessionId on success, or null when the build session
 * row is missing. The caller decides whether to throw or carry on - for
 * `redeploy` we want to skip silently; for `triggerDeployment` we throw.
 */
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

  // Claim before returning the session ID. A dashboard or webhook retry can
  // arrive while the worker is starting, and teardown takes the same row lock.
  // Only the caller that transitions queued → building may launch the worker.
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
      const executor = releaseExecutorFor((dep.meta as DeploymentConfigSnapshot | null)?.deployTarget);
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
        await executor.execute({
          project, dep, buildSessionId: buildSession.id, cancellationSignal,
          initialLogs: preDeployLogs, reservedBuildResources,
          onBuildFinished: () => finishCloudBuildPhase(project.workspaceId),
        });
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
        await withCloudWorkspaceActivity(project.workspaceId, execute, cancellationSignal, { scope: cloudProjectActivityScope(project.id) });
      }
    } catch (err) {
      // Once reset succeeds, presentation errors must not terminalize the newly
      // queued job (or another replica's next claim).
      if (deferred) {
        errorDiagnostics.error("platform/engine/modules/deployments/build-pipeline", `Queued session update failed for ${dep.id}`, err);
        return;
      }
      errorDiagnostics.error("platform/engine/modules/deployments/build-pipeline", `[DEPLOY] Fatal error for ${dep.id}:`, err);
      // Failures before a backend establishes its lifecycle still need to
      // settle the durable deployment and close its status stream.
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
        await finishReleaseExecution(dep, project, buildSession.id, cancellationSignal);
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
 * Fallback failure handler for errors thrown out of the release executor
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
