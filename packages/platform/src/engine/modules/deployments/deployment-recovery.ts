import { AppError, cloudProjectActivityScope, managedDestination, managedReleaseTarget, sameManagedDestination } from "@repo/core";
import { diagnostics } from "@repo/core/diagnostics";
import { repos, type Deployment, type Project } from "@repo/db";
import { tryWithCloudWorkspaceActivity } from "../../lib/cloud-workspace-lock";
import { recoverCloudBuildActivity } from "../../lib/cloud-build-activity";
import { env } from "../../config/env";
import { collectDeploymentManifest, executeCleanup } from "../projects/project-cleanup.service";
import { trackBackgroundWork } from "../../lib/background-work";
import type { DeploymentConfigSnapshot } from "./build.service";
import { tryWithDeploymentExecutionOwnership } from "../../lib/deployment-execution-ownership";

/** Exclusive API/native startup. Sweep process-local work before admitting new
 * builds, then attach watchers to surviving provider jobs without blocking boot. */
export async function recoverDeploymentsAfterRestart(reason: string): Promise<number> {
  const swept = await repos.deployment.sweepStaleInFlight(reason);
  await recoverUnfinishedDeploymentExecutions("managedRestart");
  return swept;
}

/** Called under the exact execution fence. Re-read all identities, including the
 * original session. A stale candidate must never fall through to generic cleanup. */
async function resumeManagedRelease(candidate: {
  deploymentId: string; projectId: string; organizationId: string; buildSessionId: string;
}, recoverInterrupted: boolean) {
  const [dep, project, session] = await Promise.all([
    repos.deployment.findById(candidate.deploymentId),
    repos.project.findByIdInOrganization(candidate.projectId, candidate.organizationId),
    repos.deployment.findBuildSession(candidate.buildSessionId),
  ]);
  if (!dep || !project || project.workspaceId || dep.projectId !== project.id ||
      dep.organizationId !== project.organizationId || session?.deploymentId !== dep.id ||
      session.projectId !== project.id || !session.executionFenced || !session.startedAt || session.finishedAt)
    return false;
  const snapshot = dep.meta as DeploymentConfigSnapshot | null;
  const saved = snapshot && managedDestination(snapshot);
  const destination = managedDestination(project);
  if (!saved || saved.provider !== snapshot?.deployTarget || !destination ||
      !sameManagedDestination(saved, destination)) return false;

  const { releaseExecutorFor, finishReleaseExecution } = await import("./release-executor");
  const executor = releaseExecutorFor(saved.provider);
  const interrupted = ["building", "deploying"].includes(dep.status);
  if (interrupted && !recoverInterrupted) return false;
  // Workers builds use a local container. After process loss only a completed
  // upload can be recovered. Stop the exact container before failing the build.
  const cleanup = dep.status === "cancelled" || (saved.provider === "cloudflare" && dep.status === "building");
  if (cleanup || !interrupted) {
    if (cleanup) await executor.cleanupCancelled(dep, project);
    return repos.deployment.recoverFencedBuildExecution({
      ...candidate, recoverInterrupted, reconciledProviderStatus: dep.status,
    });
  }

  const lifecycle = await import("./deployment-cancellation");
  const sessions = await import("./session-manager");
  const previousLogs = Array.isArray(session.logs) ? session.logs : [];
  if (!sessions.getSession(dep.id)) sessions.createSession(dep.id, project.id, previousLogs);
  if (snapshot.buildPhaseStartedAt)
    sessions.broadcastBuildTiming(dep.id, snapshot.buildPhaseStartedAt, dep.buildDurationMs);
  const signal = lifecycle.registerDeploymentExecution(dep.id);
  try {
    await executor.execute({ project, dep, buildSessionId: session.id, initialLogs: previousLogs,
      cancellationSignal: signal, recovering: true, onBuildFinished: async () => {} });
  } finally {
    await finishReleaseExecution(dep, project, session.id, signal);
  }
  return !(await repos.deployment.hasLiveBuildExecution(dep.id, project.id));
}

/** Recover a worker's durable completion acknowledgement without touching its
 * target host. A terminal status or missing local SSE session proves nothing:
 * the exact cross-process ownership fence must be available first. */
export async function recoverDeploymentExecution(
  dep: Deployment,
  project: Project,
  options: { recoverInterrupted?: boolean } = {},
): Promise<boolean> {
  if (dep.projectId !== project.id || dep.organizationId !== project.organizationId) return false;
  if (project.workspaceId) return recoverManagedDeploymentExecution(dep, project, options);
  return (await tryWithDeploymentExecutionOwnership(dep.id, async () => {
    // Read only after acquiring ownership: live builds need no session/log read.
    // Old replicas did not hold a fence for SSH/local builds. Never infer that
    // those untracked workers died during a rolling upgrade.
    const session = await repos.deployment.findBuildSessionByDeploymentId(dep.id);
    if (!session?.executionFenced || !session.startedAt || session.finishedAt) return false;
    const candidate = {
      deploymentId: dep.id, buildSessionId: session.id, projectId: project.id, organizationId: dep.organizationId,
    };
    const recovered = managedReleaseTarget(project)
      ? await resumeManagedRelease(candidate, options.recoverInterrupted === true)
      : await repos.deployment.recoverFencedBuildExecution({ ...candidate, recoverInterrupted: options.recoverInterrupted });
    // A deployment can have older session records. Closing one must not claim
    // quiescence while another execution acknowledgement is still outstanding.
    return recovered && !(await repos.deployment.hasLiveBuildExecution(dep.id, project.id));
  })) === true;
}

/** Reuse the scheduled Cloud recovery job for SSH-connected projects too.
 * Busy workers are skipped immediately; each row is revalidated under its fence. */
export async function recoverUnfinishedDeploymentExecutions(
  scope: "all" | "managed" | "managedRestart" = "all",
): Promise<number> {
  let afterId: string | undefined;
  let recovered = 0;
  for (;;) {
    const page = scope === "all"
      ? await repos.deployment.listUnfinishedFencedBuildExecutions(afterId)
      : await repos.deployment.listUnfinishedFencedBuildExecutions(afterId, 200, scope);
    for (const candidate of page) {
      try {
        // Recover this exact candidate, not the deployment's latest session:
        // a later finished session must not hide an older orphan indefinitely.
        // The repository rechecks the candidate's full identity under row locks.
        const recovery = tryWithDeploymentExecutionOwnership(candidate.deploymentId, async () => {
          if (candidate.providerManaged) return resumeManagedRelease(candidate, true);
          return repos.deployment.recoverFencedBuildExecution({ ...candidate, recoverInterrupted: true });
        });
        if (candidate.providerManaged) {
          // A resumed external job can outlive the sweep. Its execution fence prevents
          // later sweeps from starting another watcher and leaves other queues free to drain.
          void trackBackgroundWork(recovery.catch(error => diagnostics.error("deployment-recovery",
            `Managed release recovery remains pending for ${candidate.deploymentId}`, error)));
        } else if (await recovery) recovered++;
      } catch (error) {
        diagnostics.error("deployment-recovery", `Recovery remains pending for ${candidate.deploymentId}`, error);
      }
    }
    if (page.length < 200) break;
    afterId = page[page.length - 1]!.buildSessionId;
  }
  return recovered;
}

function matchesDestination(dep: Deployment, project: Project): boolean {
  const meta = dep.meta as {
    deployTarget?: string;
    serverId?: string;
    managedWorkspaceId?: string;
  } | null;
  return (
    !!project.workspaceId &&
    dep.organizationId === project.organizationId &&
    dep.projectId === project.id &&
    meta?.deployTarget === "cloud" &&
    meta.serverId === project.serverId &&
    (!meta.managedWorkspaceId || meta.managedWorkspaceId === project.workspaceId)
  );
}

/** A terminal deployment may outlive its controller. Reuse the same server
 * fence and remote-command recovery as the worker, never an elapsed-time guess.
 * A worker still waiting for that fence rechecks the durable cancellation before
 * entering the pipeline. Live/retained releases and volumes remain protected. */
export async function recoverManagedDeploymentExecution(
  dep: Deployment,
  project: Project,
  options: { recoverInterrupted?: boolean } = {},
): Promise<boolean> {
  if (!options.recoverInterrupted && ["queued", "building", "deploying"].includes(dep.status))
    return false;
  if (!project.workspaceId || !matchesDestination(dep, project)) return false;

  const identity = {
    workspaceId: project.workspaceId,
    organizationId: dep.organizationId,
    projectId: project.id,
    deploymentId: dep.id,
  };
  const activity = env.CLOUD_MODE ? await repos.cloudBuildActivity.find(identity) : null;
  if (activity) {
    const settleDeployment = async () => {
      const current = await repos.deployment.findById(dep.id);
      const owner = await repos.project.findById(project.id);
      if (
        !current ||
        !owner ||
        owner.workspaceId !== identity.workspaceId ||
        !matchesDestination(current, owner)
      )
        throw new AppError(
          "Deployment ownership changed during recovery",
          409,
          "BUILD_OWNERSHIP_MISMATCH",
        );
      if (["queued", "building", "deploying"].includes(current.status)) {
        if (!options.recoverInterrupted)
          throw new AppError(
            "The deployment has not been cancelled",
            409,
            "DEPLOYMENT_RECOVERY_PENDING",
          );
        // The execution-specific live-owner lock proves this controller is gone.
        // Never infer this from heartbeat age or a sibling replica restarting.
        await repos.deployment.updateStatus(current.id, "failed", {
          errorMessage:
            "The deployment was interrupted. Its build resources have been recovered; redeploy to retry.",
          errorCode: "DEPLOYMENT_INTERRUPTED",
        });
        current.status = "failed";
      }
      return { current, owner };
    };
    const recovered = await recoverCloudBuildActivity(
      identity,
      async ({ activated }) => {
        const { current, owner } = await settleDeployment();
        const keep =
          (current.meta as { cancellation?: { keepProvisioned?: boolean } } | null)?.cancellation
            ?.keepProvisioned === true;
        if (activated && !keep && ["cancelled", "failed"].includes(current.status)) {
          const manifest = await collectDeploymentManifest(current, owner, {
            protectRetained: true,
          });
          const cleanup = await executeCleanup(manifest);
          if (cleanup.failed.length)
            throw new AppError(
              "Interrupted build cleanup is still pending. It will be retried when the server is reachable.",
              503,
              "DEPLOYMENT_RECOVERY_PENDING",
            );
        }
      },
      {
        onFinished: async () => {
          await settleDeployment();
        },
      },
    );
    if (recovered) {
      const session = await repos.deployment.findBuildSessionByDeploymentId(dep.id);
      if (session && !session.finishedAt)
        await repos.deployment.acknowledgeBuildExecutionFinished(session.id);
    }
    return recovered;
  }

  if (["queued", "building", "deploying"].includes(dep.status)) return false;

  return (
    (await tryWithCloudWorkspaceActivity(
      project.workspaceId,
      async () => {
        const [current, owner] = await Promise.all([
          repos.deployment.findById(dep.id),
          repos.project.findById(project.id),
        ]);
        if (
          !current ||
          !owner ||
          owner.workspaceId !== project.workspaceId ||
          !matchesDestination(current, owner) ||
          ["queued", "building", "deploying"].includes(current.status)
        )
          return false;
        const session = await repos.deployment.findBuildSessionByDeploymentId(dep.id);
        if (!session || session.finishedAt) return true;

        const keep =
          (current.meta as { cancellation?: { keepProvisioned?: boolean } } | null)?.cancellation
            ?.keepProvisioned === true;
        if (!keep && (current.status === "cancelled" || current.status === "failed")) {
          const manifest = await collectDeploymentManifest(current, owner, {
            protectRetained: true,
          });
          const cleanup = await executeCleanup(manifest);
          if (cleanup.failed.length)
            throw new AppError(
              "The interrupted deployment could not finish cleanup. Retry cancellation when the server is reachable.",
              503,
              "DEPLOYMENT_RECOVERY_PENDING",
            );
        }
        await repos.deployment.acknowledgeBuildExecutionFinished(session.id);
        return true;
      },
      cloudProjectActivityScope(project.id),
    )) === true
  );
}
