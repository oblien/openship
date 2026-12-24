/**
 * How do we put a past deployment back on the air?
 *
 * This is the one place that decides, and it decides at ROLLBACK time from
 * what is actually still on the host — never from a flag frozen onto the
 * deployment row when it was created.
 *
 *   "unit-swap"        The runtime's artifact is a durable per-deployment UNIT
 *                      that survived the redeploy (bare: supervisor unit +
 *                      release dir; cloud: stopped workspace + disk). Restart
 *                      it in place — genuinely instant. Capability:
 *                      `unitRestore`.
 *
 *   "redeploy-pinned"  Docker. Containers are disposable and the redeploy
 *                      removed the previous one, so the durable artifact is
 *                      the IMAGE — which the rollback-window keep set already
 *                      retains for every project (see image-gc.computeKeepSet).
 *                      Restore = run the NORMAL deploy step with the target's
 *                      frozen config snapshot + env and its images PINNED, so
 *                      no build and no clone happen. Env, published port,
 *                      volumes, labels, network, healthcheck, routing, the
 *                      health gate and the stabilization watch all come from
 *                      the deploy pipeline rather than being re-implemented.
 *
 *   "reacquire-image" A single-app release image aged out locally, but the
 *                      target's frozen snapshot recorded its concrete registry
 *                      reference (normally an immutable repo digest). Replay
 *                      that snapshot so the normal prebuilt-image path pulls
 *                      the exact artifact again — no repository, commit, or
 *                      current release template involved.
 *
 *   "rebuild"          No artifact left, but we know the commit. Same deploy
 *                      call, minus the pinned images: it re-clones and rebuilds
 *                      that commit. Slower, always correct.
 *
 * INVARIANT: a rollback never dead-ends when it has a reproducible source. A
 * frozen release-image ref is reacquired; a known commit is rebuilt. That's why
 * "the artifact was pruned" is not itself an error — it selects a slower branch.
 *
 * Pure and synchronous by construction (image presence is resolved by the
 * caller and passed in), so every branch is unit-testable without a daemon —
 * same shape as image-gc's `computeKeepSet`.
 */

import { AppError, validateImageReference } from "@repo/core";
import { COMPOSE_SENTINEL, usableRef } from "../../../lib/container-ref";
import { hasRedactedFrozenConfiguration } from "../compose/redacted-frozen-env";
import { snapshotNeedsGitSource, withoutPinnedArtifacts, type PinnedArtifactSnapshot } from "../pinned-artifacts";

export { usableRef };

export const ROLLBACK_ERROR_CODES = {
  NOT_READY: "ROLLBACK_NOT_READY",
  ALREADY_ACTIVE: "ROLLBACK_ALREADY_ACTIVE",
  ARTIFACT_GONE: "ROLLBACK_ARTIFACT_GONE",
  SOURCE_CHANGED: "ROLLBACK_SOURCE_CHANGED",
  UNSUPPORTED_RUNTIME: "ROLLBACK_UNSUPPORTED_RUNTIME",
  CONFIGURATION_REDACTED: "ROLLBACK_CONFIGURATION_REDACTED",
} as const;

export type RollbackErrorCode = (typeof ROLLBACK_ERROR_CODES)[keyof typeof ROLLBACK_ERROR_CODES];

/**
 * Does this project want past artifacts held so a restore can skip the build?
 *
 * `project.defaultRollbackStrategy` is a RETENTION preference, read LIVE — never
 * a decision frozen onto each deployment. Flipping it therefore applies to
 * releases that already exist, which is the whole point: the old per-deployment
 * flag meant "keep artifacts" only ever took effect for future deploys.
 *
 * Lives here (with the planner, which imports nothing) so the deploy pipeline can
 * read it without importing the orchestrator — that would close a static cycle
 * through build.service.
 */
export function shouldRetainArtifact(project: { defaultRollbackStrategy: string }): boolean {
  return project.defaultRollbackStrategy !== "git";
}

export type RestorePlan =
  | { mode: "unit-swap" }
  | {
      mode: "redeploy-pinned";
      /** service NAME → image tag to deploy verbatim (no build, no pull). Keyed
       *  by name because that's what `snapshot.handoverImages` is keyed by. */
      handoverImages: Record<string, string>;
      /** Single-app equivalent of the above. */
      handoverAppImage?: string;
      /** STATIC release: the retained release DIRECTORY to promote again. */
      handoverStaticDir?: string;
      /** Services whose image is gone; they rebuild inside the same deploy
       *  (a service with no pinned image simply falls into the buildable set). */
      rebuildServices: string[];
      /** Resolved from the effective services. Until then, assume missing images need Git. */
      needsRepository?: boolean;
    }
  | {
      mode: "reacquire-image";
      /** Concrete reference frozen by the successful target deployment. */
      releaseImageRef: string;
    }
  | { mode: "rebuild"; commitSha: string }
  | { mode: "ineligible"; code: RollbackErrorCode; message: string };

export const missingRestoreCommit = {
  mode: "ineligible",
  code: ROLLBACK_ERROR_CODES.ARTIFACT_GONE,
  message: "This release still needs repository files but has no commit to restore them from.",
} as const;

export interface RestorePlanInput {
  target: {
    id: string;
    status: string;
    containerId: string | null;
    imageRef: string | null;
    commitSha: string | null;
    artifactRetainedAt: Date | null;
    /** The frozen per-deploy config snapshot. A restore REPLAYS it, so a release
     *  that never recorded one (rows predating the snapshot) can't be restored —
     *  better to say so here than to start a deploy that dies in the pipeline. */
    meta?: unknown;
  };
  project: { activeDeploymentId: string | null };
  /** `runtime.supports("unitRestore")` — the artifact is a restartable unit. */
  unitRestore: boolean;
  /**
   * The EFFECTIVE image for each of the target release's services — resolved by
   * the caller, because a service that didn't change in a given deploy carries
   * its previous image forward, and a smart-deploy `skipped` row may record none
   * at all. See `resolveEffectiveServiceImages`.
   */
  serviceImages?: Array<{ serviceName: string | null; imageRef: string | null }>;
  /** Is this image tag still on the deploy host? Resolved by the caller
   *  (DockerRuntime.imageExistsLocally) so this function stays pure. */
  imagePresent?: (imageRef: string) => boolean;
  /** Does this release DIRECTORY still exist on the host? Static releases only. */
  pathPresent?: (path: string) => boolean;
}

/**
 * A STATIC release records a host PATH where every other kind records a
 * container/workspace id — the same convention `DockerRuntime.destroy` and
 * `cleanupBuildArtifact` key off. Its artifact is that directory of built files.
 */
export function staticReleaseDir(target: { containerId: string | null }): string | null {
  const id = target.containerId?.trim();
  return id && id.startsWith("/") ? id : null;
}

/** A queued rollback can see different services when the worker picks it up.
 * Check again before any Git fallback, including on legacy deployments. */
export function assertRestoreSource(
  trigger: string | null | undefined,
  sha: string | null | undefined,
  artifactOnly = false,
) {
  if (trigger !== "rollback") return;
  if (!sha?.trim()) {
    throw new AppError(missingRestoreCommit.message, 409, missingRestoreCommit.code);
  }
  if (artifactOnly) {
    throw new AppError(
      "Rollback now requires repository access. Review the changed services and retry.",
      409,
      ROLLBACK_ERROR_CODES.SOURCE_CHANGED,
    );
  }
}

/** Plan and execute with the same surviving pins, without inheriting old deployment intent. */
export function restoreSnapshot<T extends PinnedArtifactSnapshot>(frozen: T, plan: RestorePlan): T {
  const replay = withoutPinnedArtifacts(frozen);
  if (plan.mode === "redeploy-pinned") {
    if (Object.keys(plan.handoverImages).length) replay.handoverImages = plan.handoverImages;
    if (plan.handoverAppImage) replay.handoverAppImage = plan.handoverAppImage;
    if (plan.handoverStaticDir) replay.handoverStaticDir = plan.handoverStaticDir;
  }
  return replay;
}

/** Callers without live topology must rely on the frozen primary and services. */
export function planRestore(input: RestorePlanInput): RestorePlan {
  const plan = selectRestoreArtifacts(input);
  const snapshot = input.target.meta as PinnedArtifactSnapshot | null;
  if (
    plan.mode === "redeploy-pinned" &&
    !plan.handoverStaticDir &&
    !input.target.commitSha?.trim() &&
    snapshot?.composeServices?.length &&
    snapshotNeedsGitSource(restoreSnapshot(snapshot, plan))
  ) {
    return missingRestoreCommit;
  }
  return plan;
}

/** A pinned candidate still needs a source check against the effective primary. */
export function selectRestoreArtifacts(input: RestorePlanInput): RestorePlan {
  const { target, project, unitRestore } = input;

  // `partial_failure` counts as success: some services are up and the release
  // is a legitimate restore point (it's also what the compose keep/reject
  // decision restores when the operator rejects a bad deploy).
  if (target.status !== "ready" && target.status !== "partial_failure") {
    return {
      mode: "ineligible",
      code: ROLLBACK_ERROR_CODES.NOT_READY,
      message: "Only successful deployments can be rolled back to.",
    };
  }
  if (project.activeDeploymentId === target.id) {
    return {
      mode: "ineligible",
      code: ROLLBACK_ERROR_CODES.ALREADY_ACTIVE,
      message: "This deployment is already active.",
    };
  }
  // Every restore mode except the in-place unit swap replays the frozen snapshot.
  // Without one there is nothing to replay — fail here with a reason instead of
  // starting a deploy that dies on "Deployment has no config snapshot".
  const hasSnapshot =
    !!target.meta && typeof target.meta === "object" && Object.keys(target.meta).length > 0;
  if (!hasSnapshot && !(unitRestore && target.containerId && target.artifactRetainedAt)) {
    return {
      mode: "ineligible",
      code: ROLLBACK_ERROR_CODES.ARTIFACT_GONE,
      message:
        "This deployment didn't record a config snapshot, so it can't be replayed. Deploy again to create a restorable release.",
    };
  }

  // STATIC first, and deliberately before the unit check: a static release has
  // no process to restart — its "container id" is the directory of built files
  // the edge serves. Restoring it means promoting those files again, so the
  // deploy step re-points the edge at them. (Treating that path as a unit is how
  // a static rollback used to end up calling `start("/var/lib/...")`.)
  const staticDir = staticReleaseDir(target);
  if (staticDir) {
    const dirPresent = input.pathPresent ?? (() => true);
    if (dirPresent(staticDir)) {
      return {
        mode: "redeploy-pinned",
        handoverImages: {},
        handoverStaticDir: staticDir,
        rebuildServices: [],
      };
    }
    return target.commitSha?.trim()
      ? { mode: "rebuild", commitSha: target.commitSha }
      : {
          mode: "ineligible",
          code: ROLLBACK_ERROR_CODES.ARTIFACT_GONE,
          message:
            "This release's files are no longer on the host and it has no commit to rebuild from.",
        };
  }

  // Bare / cloud: the unit is still there, stopped. Restart it.
  if (unitRestore && target.containerId && target.artifactRetainedAt) {
    return { mode: "unit-swap" };
  }

  if (hasRedactedFrozenConfiguration(target.meta)) {
    return {
      mode: "ineligible",
      code: ROLLBACK_ERROR_CODES.CONFIGURATION_REDACTED,
      message:
        "This release's saved configuration may contain credentials removed by an older Openship version. " +
        "Rollback was not started and the active release was left unchanged. " +
        "Choose an intact release, or redeploy the original source with the required credentials to create a new restore point.",
    };
  }

  // Kubernetes releases live in the registry, including images built from Git.
  // Their availability is not the local Docker cache's retention state. Reuse
  // the exact published digest and let the normal deploy report a registry
  // failure; never silently build different bytes for this restore.
  const clusterSnapshot = target.meta as { clusterId?: unknown } | null | undefined;
  const clusterImage = usableRef(target.imageRef);
  if (typeof clusterSnapshot?.clusterId === "string" && clusterSnapshot.clusterId &&
      clusterImage && /@sha256:[a-f0-9]{64}$/.test(clusterImage) &&
      validateImageReference(clusterImage) === null &&
      !(input.serviceImages ?? []).some(row => !!row.serviceName?.trim())) {
    return { mode: "reacquire-image", releaseImageRef: clusterImage };
  }

  const present = input.imagePresent ?? (() => true);

  // Compose: per-service tags off the target's own service rows.
  const handoverImages: Record<string, string> = {};
  const rebuildServices: string[] = [];
  for (const row of input.serviceImages ?? []) {
    const name = row.serviceName?.trim();
    if (!name) continue;
    const ref = usableRef(row.imageRef);
    if (ref && present(ref)) handoverImages[name] = ref;
    else rebuildServices.push(name);
  }

  // Single-app: the release's own image.
  const appRef = usableRef(target.imageRef);
  const handoverAppImage = appRef && present(appRef) ? appRef : undefined;

  if (handoverAppImage || Object.keys(handoverImages).length > 0) {
    return {
      mode: "redeploy-pinned",
      handoverImages,
      ...(handoverAppImage ? { handoverAppImage } : {}),
      rebuildServices,
    };
  }

  // A tracked single-app release image is reproducible without source code. A
  // successful deploy freezes the concrete ref it actually prepared (Docker
  // replaces a mutable tag with its repo digest), so replaying this snapshot can
  // pull those exact bytes after local image GC. Do this BEFORE the commit
  // fallback: release-image projects legitimately have no commit, and rebuilding
  // a now-linked repository would restore a different source entirely.
  const frozen = target.meta as
    | { releaseImageRef?: unknown; serviceDeploymentMode?: unknown }
    | null
    | undefined;
  const frozenReleaseImageRef =
    typeof frozen?.releaseImageRef === "string" ? usableRef(frozen.releaseImageRef) : null;
  const hasNamedServices = (input.serviceImages ?? []).some((row) => !!row.serviceName?.trim());
  const composeRelease =
    target.imageRef?.trim() === COMPOSE_SENTINEL ||
    frozen?.serviceDeploymentMode === "services" ||
    hasNamedServices;
  if (frozenReleaseImageRef && !composeRelease) {
    return { mode: "reacquire-image", releaseImageRef: frozenReleaseImageRef };
  }

  // Nothing retained — but the commit is the other artifact.
  if (target.commitSha?.trim()) {
    return { mode: "rebuild", commitSha: target.commitSha };
  }

  return {
    mode: "ineligible",
    code: ROLLBACK_ERROR_CODES.ARTIFACT_GONE,
    message:
      "This deployment can't be restored: its artifact is no longer retained and it has no commit to rebuild from.",
  };
}

/** Does this plan need the repository? Only a rebuild (including a mixed compose
 *  restore) clones. Reacquiring a frozen registry image needs the registry, not
 *  a Git repository, commit, or source token. */
export function planNeedsRepository(plan: RestorePlan): boolean {
  if (plan.mode === "rebuild") return true;
  if (plan.mode === "redeploy-pinned") return plan.needsRepository ?? (plan.rebuildServices.length > 0);
  return false;
}
