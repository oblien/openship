/**
 * Rollback Orchestrator — owns retention policy and executes restores.
 *
 * ── Retention ────────────────────────────────────────────────────────────
 *
 *   1. ON EVERY SUCCESSFUL DEPLOY the previous release is marked retained
 *      (`artifact_retained_at`), and — for runtimes whose artifact is a
 *      durable unit (bare/cloud, capability `unitRestore`) whose project asked
 *      to keep artifacts — that unit is stopped-but-kept via `runtime.archive`.
 *      On Docker there is nothing to stop: the redeploy already removed the old
 *      container, and the IMAGE is the artifact — retained by the
 *      rollback-window keep set in `image-gc`.
 *
 *   2. AUTO-PURGE ON OVERFLOW — `prune` drops the oldest unpinned releases
 *      beyond `resolveRollbackWindow(project)` (explicit override, else the
 *      instance default of five). Active and pinned releases are exempt.
 *
 * ── Restore ──────────────────────────────────────────────────────────────
 *
 * `rollback(id)` asks `resolveRestorePlan` how this particular release can come back
 * (see restore-plan.ts for the modes and why), then executes:
 *
 *   redeploy-pinned / reacquire-image / rebuild → ONE `triggerDeployment` call
 *     carrying the target's frozen config + env. Retained images are pinned;
 *     an expired release image is pulled again from its frozen concrete ref;
 *     only a source rebuild uses the commit/repository. A restore is a real
 *     deployment: it gets the deploy pipeline's env, ports, volumes, labels,
 *     network, routing, health gate and stabilization watch for free, its own
 *     logs and SSE stream, and — because `onSuccess` reuses the version number
 *     for a commit — rolling back to v2 shows up as v2 again. The active pointer
 *     only ever moves FORWARD on success, so a failed restore leaves the current
 *     release serving.
 *
 *   unit-swap → `runtime.makeActive`, then probe and commit the pointer, with
 *     a compensating swap-back if the DB write fails.
 *
 * A restore is itself restorable: it records the release it moved away from as
 * `commit_sha_before`.
 */

import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { findActiveDeployment } from "@repo/platform/engine/lib/active-deployment";
import { repos, type Deployment, type Project } from "@repo/db";
import { BareRuntime, DockerRuntime, CloudDockerRuntime, ownsBuiltImage, isPinnedImageDigest, sharedMountExecutor, type DeploymentRef, type ResourceConfig, type RuntimeAdapter } from "@repo/adapters";
import { AppError, canonicalRegistryDigest, safeErrorMessage, withTimeout } from "@repo/core";
import { isArtifactRef, usableRef } from "../../../lib/container-ref";
import { acquireLocalHostExecutor, resolveDeploymentRuntime, resolveDeploymentRuntimeForRead } from "../../../lib/deployment-runtime";
import { LOCAL_HOST_PORT_TARGET } from "../../../lib/host-port-target";
import { withProjectRuntimeLock } from "../../../lib/project-runtime-lock";
import {
  checkNoActiveBuild,
  triggerDeployment,
  type DeploymentConfigSnapshot,
} from "../build.service";
import type { ExecutionContext } from "@repo/platform";
import { retainedArtifacts, effectiveServiceArtifacts } from "../retained-artifacts";
import { withRetentionLock } from "../retention-lock";
import { reclaimAutomaticRollbackArtifacts } from "../automatic-retention";
import { getHostDisk } from "../../../lib/host-disk";
import { snapshotNeedsGitSource, withoutPinnedArtifacts } from "../pinned-artifacts";
import { roleTeardownTimeoutMs } from "../role-runtime";
import {
  missingRestoreCommit,
  selectRestoreArtifacts,
  planNeedsRepository,
  shouldRetainArtifact,
  staticReleaseDir,
  ROLLBACK_ERROR_CODES,
  type RestorePlan,
} from "./restore-plan";

export { ROLLBACK_ERROR_CODES, planNeedsRepository, shouldRetainArtifact } from "./restore-plan";
export type { RestorePlan } from "./restore-plan";

/** Project the DB Deployment row down to the minimal DeploymentRef the
 *  runtime primitives consume. Keeps the adapter layer free of
 *  DB-specific shapes. */
function toRef(dep: Deployment): DeploymentRef {
  return {
    id: dep.id,
    projectId: dep.projectId,
    imageRef: dep.imageRef,
    containerId: dep.containerId,
  };
}

/**
 * Called by the deployment lifecycle when a new deployment goes `ready`.
 * Retains the previous release, marks both rows retained, prunes past the
 * window, then reclaims superseded images. An unfinished worker defers cleanup
 * until its final acknowledgement, after all deployment activity stops.
 *
 * Idempotent. Every step is best-effort: the new deployment is already live and
 * a bookkeeping failure must never roll it back.
 */
export async function onDeploymentReady(opts: {
  newDeployment: Deployment;
  previousActive: Deployment | null;
}): Promise<void> {
  return withProjectRuntimeLock(opts.newDeployment.projectId, () => onDeploymentReadyUnlocked(opts));
}

async function onDeploymentReadyUnlocked(opts: {
  newDeployment: Deployment;
  previousActive: Deployment | null;
}): Promise<void> {
  const { newDeployment, previousActive } = opts;
  const project = await repos.project.findById(newDeployment.projectId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/rollback/rollback-orchestrator"); return null; });
  if (!project || project.deletionInProgress || project.activeDeploymentId !== newDeployment.id) return;

  if (previousActive && previousActive.id !== newDeployment.id) {
    try {
      // Only a durable-unit runtime has something to stop-and-keep, and only
      // when the project wants artifacts held. Docker's artifact is the image
      // (retained by the keep set) and its container is already gone.
      if (shouldRetainArtifact(project) && previousActive.containerId !== newDeployment.containerId) {
        const { runtime } = await resolveDeploymentRuntime(previousActive);
        try {
          if (runtime.supports("unitRestore") && runtime.makeActive && !isArtifactRef(previousActive.containerId)) {
            await runtime.archive(toRef(previousActive));
          }
        } finally {
          await runtime.dispose?.();
        }
      }
      await repos.deployment.setArtifactRetainedAt(previousActive.id, new Date());
    } catch (err) {
      errorDiagnostics.error("platform/engine/modules/deployments/rollback/rollback-orchestrator",
        `[rollback-orchestrator] Failed to retain previous deployment ${previousActive.id}:`,
        err,
      );
    }
  }

  // The new deployment's own artifact is restorable by definition — this is
  // what makes the dashboard's rollback affordance honest for EVERY project,
  // not only those that opted into artifact retention.
  await repos.deployment.setArtifactRetainedAt(newDeployment.id, new Date()).catch((err) => {
    errorDiagnostics.error("platform/engine/modules/deployments/rollback/rollback-orchestrator", `[rollback-orchestrator] Failed to mark ${newDeployment.id} retained:`, err);
  });

  try {
    // A running build defers reclamation until its final acknowledgement. The
    // same hook also serves callers that have already completed their worker.
    await reconcileProjectRetention(newDeployment.projectId);
  } catch (err) {
    errorDiagnostics.error("platform/engine/modules/deployments/rollback/rollback-orchestrator",
      `[rollback-orchestrator] Prune failed for project ${newDeployment.projectId}:`,
      err,
    );
  }
}

/**
 * Resolve HOW a rollback to this deployment would run, without running it.
 *
 * Shared by `rollback()` and the restore-plan endpoint, so the confirm dialog's
 * copy (instant, registry reacquisition, or source rebuild), the GitHub-access
 * gate and the executor can never disagree about the mode.
 */
export async function resolveRestorePlan(targetDeploymentId: string): Promise<{
  target: Deployment;
  project: NonNullable<Awaited<ReturnType<typeof repos.project.findById>>>;
  plan: RestorePlan;
}> {
  const target = await repos.deployment.findById(targetDeploymentId);
  if (!target) {
    throw new AppError("Deployment not found", 404, "DEPLOYMENT_NOT_FOUND");
  }
  const project = await repos.project.findById(target.projectId);
  if (!project) {
    throw new AppError("Project not found", 404, "PROJECT_NOT_FOUND");
  }

  const serviceImages = await resolveEffectiveServiceImages(target);

  // Ask the host which of the candidate artifacts are actually still there, so a
  // reclaimed tag (or a removed release dir) degrades to a rebuild instead of
  // failing mid-deploy.
  const candidates = new Set<string>();
  for (const row of serviceImages) if (row.imageRef) candidates.add(row.imageRef);
  if (target.imageRef) candidates.add(target.imageRef);
  const staticDir = staticReleaseDir(target);

  let unitRestore = false;
  const presence = new Map<string, boolean>();
  let staticDirPresent = false;
  try {
    const { runtime, executor, localHost } = await resolveDeploymentRuntime(target);
    try {
      unitRestore = runtime.supports("unitRestore") && !!runtime.makeActive;
      if (unitRestore && runtime instanceof BareRuntime) {
        unitRestore = await runtime.canRestoreUnit(toRef(target));
      }
      if (runtime instanceof DockerRuntime) {
        for (const ref of candidates) {
          presence.set(ref, await runtime.imageExistsLocally(ref).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/rollback/rollback-orchestrator"); return false; }));
        }
      }
      if (staticDir) {
        // Reuse the already authorized destination while its transport is alive.
        // Local static mounts need no host SSH channel; managed and SSH servers
        // must inspect their own files, never a same-named path on the API host.
        const files = await sharedMountExecutor({ executor, localHost });
        staticDirPresent = files ? await files.exists(staticDir) : false;
      }
    } finally {
      await runtime.dispose?.();
    }
  } catch (err) {
    // Host unreachable / server row gone: we can't prove an artifact is there, so
    // plan a safe non-retained recovery rather than promising an instant restore.
    unitRestore = false;
    errorDiagnostics.warn("platform/engine/modules/deployments/rollback/rollback-orchestrator",
      `[rollback] Could not inspect the host for ${target.id}; planning artifact recovery: ${safeErrorMessage(err)}`, err,
    );
  }

  const plan = selectRestoreArtifacts({
    target,
    project,
    unitRestore,
    serviceImages,
    imagePresent: (ref) => presence.get(ref) === true,
    pathPresent: () => staticDirPresent,
  });

  // Admission discovers services even without historical rows and reclassifies
  // the primary app even for frozen lists. Only its current primary can use
  // the app image in place of a service pin.
  const frozen = target.meta as DeploymentConfigSnapshot;
  if (
    plan.mode === "redeploy-pinned" &&
    !plan.handoverStaticDir &&
    !target.commitSha?.trim()
  ) {
    const { resolveServicePipelineMode } = await import("../build-pipeline");
    const replay = {
      ...withoutPinnedArtifacts(frozen),
      handoverImages: plan.handoverImages,
      handoverAppImage: plan.handoverAppImage,
    };
    const mode = await resolveServicePipelineMode(project, replay);
    replay.primaryAppServiceName = mode.primaryApp?.app.name;
    // Explicit single mode skips service preflight, but admission still checks
    // any frozen service list before it would look up branch HEAD.
    const services = replay.composeServices?.length ? replay.composeServices : mode.servicePreflightServices;
    if (snapshotNeedsGitSource(replay, services)) {
      return { target, project, plan: missingRestoreCommit };
    }
  }

  return { target, project, plan };
}

/**
 * What image was each service actually RUNNING in this release?
 *
 * Not simply "this deployment's service rows": a deploy only rebuilds what
 * changed, so an untouched service's row carries its previous image forward, and
 * a smart-deploy `skipped` row may record no image at all. Walking backwards to
 * the last row that named an image is what lets a restore reuse the images
 * already on the host for the services a deploy never touched — the whole point
 * of per-service tracking — instead of rebuilding the entire stack.
 */
async function resolveEffectiveServiceImages(
  target: Deployment,
): Promise<Array<{ serviceName: string | null; imageRef: string | null }>> {
  const rows = await repos.service.listByDeployment(target.id);
  return (await effectiveServiceArtifacts(target, rows)).map((row) => ({
    serviceName: row.serviceName ?? null,
    imageRef: row.imageRef,
  }));
}

/**
 * User-triggered rollback. Resolves the plan, then executes it.
 */
export async function rollback(ctx: ExecutionContext, targetDeploymentId: string): Promise<void> {
  const { target, project, plan } = await resolveRestorePlan(targetDeploymentId);

  if (plan.mode === "ineligible") {
    throw new AppError(plan.message, 409, plan.code);
  }
  if (plan.mode === "unit-swap") {
    await withProjectRuntimeLock(project.id, async () => {
      // A cleanup may have won between the preview and this lock.
      const current = await resolveRestorePlan(targetDeploymentId);
      if (current.plan.mode !== "unit-swap") {
        throw new AppError("The retained runtime changed. Retry the rollback to use its current restore plan.", 409, ROLLBACK_ERROR_CODES.ARTIFACT_GONE);
      }
      await restoreViaUnitSwap(current.target, current.project);
      await reconcileProjectRetentionSafe(project.id);
    });
    return;
  }
  await restoreViaRedeploy(ctx, target, project, plan);
}

/**
 * Restore by deploying the target's frozen snapshot again, with its retained
 * images pinned (`redeploy-pinned`), a frozen release image pulled again
 * (`reacquire-image`), or source rebuilt from its commit (`rebuild`).
 *
 * Calls `triggerDeployment` (build.service) directly — no cycle: the
 * orchestrator already statically depends on build.service (for
 * checkNoActiveBuild), and build.service does NOT import rollback. The only
 * deploy↔rollback edge is build-pipeline's DYNAMIC import of `onDeploymentReady`.
 */
async function restoreViaRedeploy(
  ctx: ExecutionContext,
  target: Deployment,
  project: NonNullable<Awaited<ReturnType<typeof repos.project.findById>>>,
  plan: Extract<RestorePlan, { mode: "redeploy-pinned" | "reacquire-image" | "rebuild" }>,
): Promise<void> {
  // Where are we rolling back FROM? The currently-active release's commit —
  // recorded so this restore is itself reversible.
  const currentActive = project.activeDeploymentId
    ? await findActiveDeployment(project)
    : null;
  const prevSha = currentActive?.commitSha ?? target.commitShaBefore ?? undefined;

  if (plan.mode === "rebuild" && !target.commitSha) {
    throw new AppError(
      "Rollback target has no commit_sha to check out.",
      409,
      ROLLBACK_ERROR_CODES.ARTIFACT_GONE,
    );
  }

  // Ship the target's CAPTURED config + env verbatim — not a fresh snapshot from
  // the project's current columns / env_var table — so the restore runs exactly
  // what originally ran. `handoverImages` / `handoverAppImage` are the only
  // fields we overwrite: handover fields pin retained artifacts; the reacquire
  // branch reasserts the exact release ref selected from this same snapshot.
  const frozen = (target.meta ?? {}) as DeploymentConfigSnapshot;
  const meta = withoutPinnedArtifacts({ ...frozen });
  meta.rollbackSecretSourceId = target.id;
  if (plan.mode === "redeploy-pinned") {
    if (Object.keys(plan.handoverImages).length > 0) meta.handoverImages = plan.handoverImages;
    if (plan.handoverAppImage) meta.handoverAppImage = plan.handoverAppImage;
    if (plan.handoverStaticDir) meta.handoverStaticDir = plan.handoverStaticDir;
  } else if (plan.mode === "reacquire-image") {
    // Carry the ref selected by the pure plan back onto the cloned snapshot. Do
    // not call the release resolver here: today's project template/source may
    // differ, while this digest is the artifact the target actually ran.
    if (frozen.clusterId) {
      // A source-built cluster image is also a registry artifact. Use the
      // existing one-deployment pin so a later ordinary redeploy still builds
      // the project's source instead of inheriting an image-only source.
      meta.handoverAppImage = plan.releaseImageRef;
    } else {
      meta.releaseImageRef = plan.releaseImageRef;
    }
  }
  const replayBranch =
    plan.mode === "reacquire-image"
      ? (typeof meta.branch === "string" && meta.branch.trim()) || target.branch?.trim() || "main"
      : target.branch;

  // A restore can rebuild from source. Preserve the caller's credential scope
  // and repository permissions through the same checks as a new deployment.
  await triggerDeployment(ctx, {
    projectId: target.projectId,
    // Supplying a concrete frozen/default branch also prevents the generic
    // trigger path from asking today's linked repository for its default branch.
    branch: replayBranch,
    // A release-image reacquisition is intentionally commit-free. Passing even
    // a display-only abbreviated SHA makes triggerDeployment canonicalize it
    // through the project's CURRENT repository, violating rollback isolation.
    commitSha: plan.mode === "reacquire-image" ? undefined : (target.commitSha ?? undefined),
    commitMessage:
      target.commitMessage ??
      (target.commitSha ? `Rollback to ${target.commitSha.slice(0, 7)}` : "Rollback"),
    environment: target.environment,
    trigger: "rollback",
    // A restore brings the WHOLE release back — smart per-service targeting
    // would leave half the stack on the newer version.
    serviceIds: undefined,
    forceAll: true,
    commitShaBefore: prevSha,
    reuseSnapshot: { meta, envVars: (target.envVars as Record<string, string> | null) ?? null },
  });
}

/**
 * Restore a durable unit in place (bare supervisor unit, cloud workspace):
 * swap the runtime, probe that it actually came up, then commit the pointer.
 */
async function restoreViaUnitSwap(
  target: Deployment,
  project: NonNullable<Awaited<ReturnType<typeof repos.project.findById>>>,
): Promise<void> {
  // Guard against racing an in-flight deploy: makeActive fires immediately and
  // the still-building deploy's onDeploymentReady would clobber the swap. The
  // redeploy path gets this for free inside triggerDeployment.
  await checkNoActiveBuild(target.projectId);

  if (!target.artifactRetainedAt) {
    throw new AppError(
      "Rollback artifact is no longer retained for this deployment.",
      409,
      ROLLBACK_ERROR_CODES.ARTIFACT_GONE,
    );
  }

  const { runtime } = await resolveDeploymentRuntime(target);
  const makeActive = runtime.makeActive?.bind(runtime);
  if (!makeActive) {
    await runtime.dispose?.();
    throw new AppError(
      `Runtime "${runtime.name}" cannot restore a unit in place.`,
      409,
      ROLLBACK_ERROR_CODES.UNSUPPORTED_RUNTIME,
    );
  }

  const currentActive =
    (project.activeDeploymentId
      ? await findActiveDeployment(project)
      : null) ?? null;

  try {
    // The primitive handles BOTH halves of the swap: it stops `from` and starts
    // `to`. We don't call runtime.archive() afterwards — that would just stop an
    // already-stopped unit. A restore replays prior state, so the FROZEN
    // snapshot is the right resource source (unlike a redeploy, which re-reads
    // the project).
    const targetResources = (target.meta as DeploymentConfigSnapshot | null)?.resources as
      | ResourceConfig
      | undefined;

    let result;
    try {
      result = await makeActive({
        from: currentActive ? toRef(currentActive) : null,
        to: toRef(target),
        resources: targetResources ?? undefined,
      });
    } catch (err) {
      // The old unit may already be stopped when starting the target fails.
      await revertUnitSwap(runtime, target, currentActive, target.containerId);
      throw err;
    }

    const liveContainerId = result.containerId ?? target.containerId;

    // Health gate: don't point the project at a unit that didn't come up.
    // Runtimes that can't be inspected (bare has no containerInfo) skip this.
    if (liveContainerId && runtime.supports("containerInfo")) {
      const up = await probeRunning(runtime, liveContainerId);
      if (!up) {
        await revertUnitSwap(runtime, target, currentActive, liveContainerId);
        throw new AppError(
          "The restored version didn't come up; the previous version is still serving.",
          409,
          ROLLBACK_ERROR_CODES.NOT_READY,
        );
      }
    }

    // ── DB writes with compensating runtime rollback ──────────────────
    // The runtime has already swapped. Either both DB updates land or we swap
    // back, so the dashboard can never point at a release that isn't serving.
    try {
      if (result.containerId && result.containerId !== target.containerId) {
        await repos.deployment.setContainerId(
          target.id,
          result.containerId,
          result.url ?? undefined,
        );
      }
      // currentActive keeps its `artifact_retained_at` — it's now the
      // restorable previous version.
      await repos.project.setActiveDeployment(target.projectId, target.id);
    } catch (dbErr) {
      errorDiagnostics.error("platform/engine/modules/deployments/rollback/rollback-orchestrator",
        `[rollback] DB write failed after unit swap of ${target.id}; swapping back:`,
        dbErr,
      );
      await revertUnitSwap(runtime, target, currentActive, liveContainerId);
      throw dbErr;
    }
  } finally {
    await runtime.dispose?.();
  }

  // Re-register managed (.opsh.io) routes for the restored release — the shared
  // helper the deploy pipeline and the Domains tab use. Best-effort by contract:
  // routing never fails a deploy, and it must not fail a restore either.
  try {
    const { syncProjectManagedEdge } = await import("../../projects/project-runtime.service");
    const refreshed = await repos.project.findById(target.projectId);
    if (refreshed) {
      await syncProjectManagedEdge(refreshed, target.organizationId, { markOnFailure: true });
    }
  } catch (err) {
    errorDiagnostics.warn("platform/engine/modules/deployments/rollback/rollback-orchestrator", `[rollback] Managed edge sync after restore of ${target.id} failed:`, err);
  }
}

/** Poll until the unit reports running. Short by design — this gates the
 *  pointer flip, it isn't a readiness check for the app's own traffic. */
async function probeRunning(
  runtime: Awaited<ReturnType<typeof resolveDeploymentRuntime>>["runtime"],
  containerId: string,
  attempts = 10,
  intervalMs = 1_000,
): Promise<boolean> {
  for (let i = 0; i < attempts; i += 1) {
    const info = await runtime.getContainerInfo(containerId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/rollback/rollback-orchestrator"); return null; });
    if (info?.status === "running") return true;
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

/** Put the previous release back after a failed swap. Best-effort — a failure
 *  here is the one case that needs a human, so it's logged loudly. */
async function revertUnitSwap(
  runtime: Awaited<ReturnType<typeof resolveDeploymentRuntime>>["runtime"],
  target: Deployment,
  currentActive: Deployment | null,
  liveContainerId: string | null,
): Promise<void> {
  try {
    if (currentActive) {
      await runtime.makeActive?.({
        // The target may now be running under a different id than the row
        // records; use whatever is live.
        from: { ...toRef(target), containerId: liveContainerId },
        to: toRef(currentActive),
        resources: (currentActive.meta as DeploymentConfigSnapshot | null)?.resources as
          | ResourceConfig
          | undefined,
      });
    } else {
      // We promoted into an empty slot; the best we can do is stop it again.
      await runtime.archive({ ...toRef(target), containerId: liveContainerId });
    }
  } catch (err) {
    errorDiagnostics.error("platform/engine/modules/deployments/rollback/rollback-orchestrator",
      `[rollback] CRITICAL: could not restore the previous release after a failed swap of ${target.id}. ` +
        `The runtime may be serving ${liveContainerId ?? "nothing"} while the DB records ${currentActive?.id ?? "no active release"}. Manual reconciliation required.`,
      err,
    );
  }
}

/**
 * Enforce retention: releases beyond `resolveRollbackWindow(project)` get their
 * artifacts purged unless pinned. The active release is never purged.
 *
 * Called after every successful deploy, and exposed for admin tooling.
 */
export async function prune(projectId: string): Promise<{ purged: number; failed: number }> {
  return await withRetentionLock(projectId, pruneUnlocked) ?? { purged: 0, failed: 0 };
}

async function pruneUnlocked(
  project: Project,
  keep?: Awaited<ReturnType<typeof retainedArtifacts>>,
  runtimeOverride?: RuntimeAdapter,
  sweepExpiredRegistryImages = false,
): Promise<{ purged: number; failed: number }> {
  keep ??= await retainedArtifacts(project);
  const keptImages = keep.images;
  const deferredImages = new Set<string>();
  async function removableImage(image: string | null) {
    if (!image) return null;
    const key = canonicalRegistryDigest(image) ?? image;
    if (keptImages.has(key) || deferredImages.has(key)) return null;
    if (isPinnedImageDigest(image)) {
      const others = await repos.deployment.otherProjectsReferencingImage(project.id, image);
      for (const other of others) {
        if ((await repos.deployment.listInFlightByProject(other.id)).length ||
            (await retainedArtifacts(other)).images.has(key)) {
          deferredImages.add(key);
          return null;
        }
      }
    }
    return image;
  }
  async function purgeArtifact(runtime: RuntimeAdapter, ref: DeploymentRef) {
    try {
      await runtime.purge(ref);
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "REGISTRY_IMAGE_STILL_REFERENCED") throw error;
      await repos.deployment.queueRegistryCleanup(project.id, ref.id);
    }
  }
  let purged = 0;
  let failed = 0;
  for (const dep of keep.overflow) {
    try {
      // Read the complete inventory before any deletion. Losing the query must
      // never look like a release without services and clear its retry marker.
      const serviceRows = await effectiveServiceArtifacts(dep, await repos.service.listByDeployment(dep.id));
      const runtime = runtimeOverride ?? (await resolveDeploymentRuntime(dep)).runtime;
      try {
        // Roles share the release image. Remove them before purging that image,
        // while respecting references from every release in the keep set.
        const roleContainers = new Set(
          (dep.roleContainers ?? [])
            .map((role) => usableRef(role.containerId))
            .filter((id): id is string => !!id && !keep.containers.has(id)),
        );
        const roleTimeoutMs = roleTeardownTimeoutMs((dep.meta as DeploymentConfigSnapshot | null)?.roles);
        let roleFailure: unknown = null;
        await Promise.all(
          [...roleContainers].map(async (containerId) => {
            try {
              await withTimeout(
                runtime.destroy(containerId),
                roleTimeoutMs,
                `Role container ${containerId} removal timed out after ${roleTimeoutMs}ms`,
              );
            } catch (err) {
              observeCaughtError(err, "platform/engine/modules/deployments/rollback/rollback-orchestrator");
              roleFailure ??= err;
            }
          }),
        );
        // Keep the release's retry marker until every unprotected role is gone.
        if (roleFailure) throw roleFailure;
        const ref = toRef(dep);
        const container = usableRef(ref.containerId);
        const image = usableRef(ref.imageRef);
        const sharedUnit = container && keep.containers.has(container) &&
          (runtime.supports("unitRestore") || isArtifactRef(container));
        if (runtime.supports("rollback") && !sharedUnit) {
          await purgeArtifact(runtime, {
            ...ref,
            containerId: container && !keep.containers.has(container) ? container : null,
            imageRef: await removableImage(image),
          });
        }
        let serviceFailure: unknown = null;
        for (const row of serviceRows) {
          try {
            const serviceImage = usableRef(row.imageRef);
            const serviceDigest = usableRef(row.imageDigest);
            const serviceContainer = usableRef(row.containerId);
            if (isArtifactRef(serviceImage) && !keep.images.has(serviceImage!)) {
              await runtime.destroy(serviceImage!);
            }
            if (runtime instanceof DockerRuntime) {
              // Compose's deployment row is a sentinel; its per-service images
              // and containers are the actual artifacts. Reclaim them before
              // clearing the row, using the same protection as single apps.
              // A pulled service is reclaimed by its exact digest: its tag is
              // mutable and shared, so it is never the removal target.
              const purgeImage = serviceDigest && isPinnedImageDigest(serviceDigest)
                ? serviceDigest
                : !isArtifactRef(serviceImage) ? serviceImage : null;
              await purgeArtifact(runtime, {
                id: dep.id,
                projectId: dep.projectId,
                containerId: serviceContainer && !keep.containers.has(serviceContainer) &&
                  serviceContainer !== serviceImage ? serviceContainer : null,
                imageRef: await removableImage(purgeImage),
              });
            }
          } catch (err) {
            observeCaughtError(err, "platform/engine/modules/deployments/rollback/rollback-orchestrator");
            serviceFailure ??= err;
          }
        }
        if (serviceFailure) throw serviceFailure;
      } finally {
        if (!runtimeOverride) await runtime.dispose?.();
      }
      // A peer may use the same digest on another daemon. Its eventual cleanup
      // cannot be assumed to reclaim this copy. Revisit this release after the
      // peer lets go; removing its already-expired containers is idempotent.
      const isDeferred = (ref?: string | null) => ref && deferredImages.has(canonicalRegistryDigest(ref) ?? ref);
      if (isDeferred(dep.imageRef) || serviceRows.some(row => isDeferred(row.imageDigest) || isDeferred(row.imageRef))) continue;
      // The same project can move to another daemon. Once a newer release lets
      // go of its copy it cannot also reclaim the old host's copy.
      if (runtime instanceof DockerRuntime && !(runtime instanceof CloudDockerRuntime)) {
        const refs = [dep.imageRef, ...serviceRows.flatMap(row => [row.imageRef, row.imageDigest])];
        if (refs.some(ref => ref && keptImages.has(canonicalRegistryDigest(ref) ?? ""))) {
          await repos.deployment.queueRegistryCleanup(project.id, dep.id);
        }
      }
      await repos.deployment.setArtifactRetainedAt(dep.id, null);
      purged += 1;
    } catch (err) {
      failed += 1;
      errorDiagnostics.error("platform/engine/modules/deployments/rollback/rollback-orchestrator", `[rollback-orchestrator] Failed to purge ${dep.id}:`, err);
    }
  }
  if (sweepExpiredRegistryImages) {
    const retainedIds = new Set(keep.retained.map(dep => dep.id));
    for (const dep of await repos.deployment.pendingRegistryCleanup(project.id)) {
      let retry = true;
      try {
        if (dep.organizationId !== project.organizationId || dep.projectId !== project.id ||
            dep.artifactRetainedAt || dep.pinned || retainedIds.has(dep.id)) continue;
        const snapshot = (dep.meta ?? {}) as DeploymentConfigSnapshot;
        // A legacy implicit target can resolve to a different host after reconfiguration.
        if (snapshot.managedServer || snapshot.managedWorkspaceId || snapshot.clusterId ||
            (snapshot.deployTarget && !["local", "server"].includes(snapshot.deployTarget))) {
          retry = false;
          continue;
        }
        const { runtime, hostPortTarget, serverId } = await resolveDeploymentRuntimeForRead(dep);
        try {
          // An implicit server alias can point somewhere new after reconfiguration.
          const recordedHost = serverId ? serverId === snapshot.serverId :
            !snapshot.serverId && snapshot.deployTarget !== "server" && hostPortTarget?.targetKey === LOCAL_HOST_PORT_TARGET.targetKey;
          if (!(runtime instanceof DockerRuntime) || runtime instanceof CloudDockerRuntime || !recordedHost) {
            retry = false;
            continue;
          }
          if (!hostPortTarget?.stable) continue;
          const rows = await repos.service.listByDeployment(dep.id);
          const refs = new Set([dep.imageRef, ...rows.flatMap(row => [row.imageRef, row.imageDigest])]);
          let held = false;
          for (const ref of refs) {
            if (!ref || !isPinnedImageDigest(ref)) continue;
            if (!await removableImage(ref) || !await runtime.collectUnusedRegistryDigest(ref)) held = true;
          }
          retry = held;
        } finally {
          await runtime.dispose?.();
        }
      } catch (error) {
        failed++;
        errorDiagnostics.error("platform/engine/modules/deployments/rollback/rollback-orchestrator",
          `[image-gc] Could not collect registry images for expired release ${dep.id}`, error);
      } finally {
        await repos.deployment.settleRegistryCleanup(dep.id, retry);
      }
    }
  }
  if (purged > 0) console.log(`[rollback-orchestrator] project ${project.id}: reclaimed artifacts for ${purged} past release(s)`);
  return { purged, failed };
}

/** Reconcile the row, its artifacts, and leftover build tags under one lock.
 * Used by deploy completion, settings, unpinning, and the scheduled backstop. */
export async function reconcileProjectRetention(projectId: string, options?: { sweepExpiredRegistryImages: boolean }) {
  return await withRetentionLock(projectId, async (project) => {
    const result = await pruneUnlocked(project, undefined, undefined, options?.sweepExpiredRegistryImages);
    // A failed purge keeps its retry marker; don't let a second collector
    // remove more of that release while its cleanup is incomplete.
    if (result.failed) return { purged: result.purged, removed: 0, bytes: 0, skippedInUse: 0, errors: result.failed };
    const { reapProjectImages } = await import("../image-gc");
    const reaped = await reapProjectImages(project);
    if (reaped.errors || project.rollbackWindow != null || !project.activeDeploymentId)
      return { ...reaped, purged: result.purged };
    const active = await findActiveDeployment(project);
    if (!active) return { ...reaped, purged: result.purged };
    const destination = await resolveDeploymentRuntimeForRead(active);
    const { runtime, hostPortTarget } = destination;
    try {
      // This policy measures Docker storage only. Durable units and unknown
      // destinations keep their existing retention behavior.
      if (!(runtime instanceof DockerRuntime) || !hostPortTarget?.stable) return { ...reaped, purged: result.purged };
      const serverId = destination.serverId ?? undefined;
      // A socket runtime may not retain an executor. Its disk is on this host,
      // never an implicit/repurposed org server selected by an alias lookup.
      const executor = runtime.connectionOptions?.executor ??
        (hostPortTarget.targetKey === LOCAL_HOST_PORT_TARGET.targetKey ? await acquireLocalHostExecutor() : null);
      if (!executor) return { ...reaped, purged: result.purged };
      const automatic = await reclaimAutomaticRollbackArtifacts(project, {
        readDisk: () => getHostDisk(serverId, project.organizationId, { refresh: true, executor }),
        load: () => retainedArtifacts(project),
        ownedImages: async () => new Set((await runtime.listProjectImages(project.id)).flatMap(image => image.repoTags.filter(ownsBuiltImage))),
        purge: async (inventory) => {
          const historical = await resolveDeploymentRuntimeForRead(inventory.overflow[0]!);
          try {
            if (!(historical.runtime instanceof DockerRuntime) || historical.hostPortTarget?.stable !== true ||
                historical.hostPortTarget.targetKey !== hostPortTarget.targetKey) return { purged: 0, failed: 0 };
            // Use this exact verified connection for removal, not a second
            // resolution through a server alias that an operator can repoint.
            return await pruneUnlocked(project, inventory, historical.runtime);
          } finally {
            await historical.runtime.dispose?.();
          }
        },
      });
      return { ...reaped, purged: result.purged + automatic.purged, errors: reaped.errors + automatic.failed };
    } finally {
      await runtime.dispose?.();
    }
  }) ?? { purged: 0, removed: 0, bytes: 0, skippedInUse: 0, errors: 0 };
}

export async function reconcileProjectRetentionSafe(projectId: string): Promise<void> {
  try {
    await reconcileProjectRetention(projectId);
  } catch (err) {
    errorDiagnostics.error("platform/engine/modules/deployments/rollback/rollback-orchestrator", `[rollback-orchestrator] Cleanup deferred for ${projectId}:`, err);
  }
}

/**
 * Cap on pinned deployments per project. Bounds disk usage. Today
 * hardcoded; could be moved to instance_settings later.
 */
const MAX_PINNED_PER_PROJECT = 10;

export const PIN_ERROR_CODES = {
  LIMIT_REACHED: "PIN_LIMIT_REACHED",
  NOT_READY: "PIN_NOT_READY",
  ARTIFACT_GONE: "PIN_ARTIFACT_GONE",
} as const;

export async function setPin(deploymentId: string, pinned: boolean): Promise<void> {
  const dep = await repos.deployment.findById(deploymentId);
  if (!dep) {
    throw new AppError("Deployment not found", 404, "DEPLOYMENT_NOT_FOUND");
  }
  return withProjectRuntimeLock(dep.projectId, () => setPinUnlocked(deploymentId, pinned));
}

async function setPinUnlocked(deploymentId: string, pinned: boolean): Promise<void> {
  const dep = await repos.deployment.findById(deploymentId);
  if (!dep) throw new AppError("Deployment not found", 404, "DEPLOYMENT_NOT_FOUND");
  if (dep.pinned === pinned) return;

  if (pinned) {
    if (dep.status !== "ready" && dep.status !== "partial_failure") {
      throw new AppError(
        "Only successful deployments can be pinned.",
        409,
        PIN_ERROR_CODES.NOT_READY,
      );
    }
    if (!dep.artifactRetainedAt) {
      throw new AppError(
        "Cannot pin: rollback artifact is no longer retained for this deployment.",
        409,
        PIN_ERROR_CODES.ARTIFACT_GONE,
      );
    }
    const current = await repos.deployment.countPinned(dep.projectId);
    if (current >= MAX_PINNED_PER_PROJECT) {
      throw new AppError(
        `Pin limit reached (${MAX_PINNED_PER_PROJECT}). Unpin an older deployment first.`,
        409,
        PIN_ERROR_CODES.LIMIT_REACHED,
      );
    }
  }

  await repos.deployment.setPinned(deploymentId, pinned);
  if (!pinned) await reconcileProjectRetentionSafe(dep.projectId);
}
