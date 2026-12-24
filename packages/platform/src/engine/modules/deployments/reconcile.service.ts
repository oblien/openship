/**
 * Deployment reconciliation.
 *
 * A deployment is `reconciling` when the connection to its host dropped after
 * container(s) started, so its true outcome is unknown. This reads the ACTUAL
 * remote state — per service and per app — and settles the deployment:
 *
 *   - all containers running        → ready   (+ advance active pointer)
 *   - some running                  → partial_failure (+ advance)
 *   - none running                  → failed  (never advance — forward-only)
 *   - a container is GONE (404)      → flagged `missing` (drift) and counted
 *                                      as down for the verdict
 *   - host still unreachable         → left `reconciling`, retried next tick
 *   - runtime can't inspect (bare)   → left `reconciling` (resolved via
 *                                      supersession when a redeploy lands)
 *
 * Works for server-backed (docker) AND cloud deployments: cloud drift shows up
 * as a `missing` from `getContainerInfo` when the workspace was deleted on
 * Openship Cloud. Uncertain artifacts stay protected until verification settles
 * the outcome. Successful releases enter the normal retention lifecycle; a
 * failure never advances the project pointer.
 */

import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { findActiveDeployment } from "@repo/platform/engine/lib/active-deployment";
import { repos, type Deployment, type Project } from "@repo/db";
import { safeErrorMessage } from "@repo/core";
import { disposeRuntime, resolveDeploymentRuntime } from "../../lib/deployment-runtime";
import { isRealContainerRef } from "../../lib/container-ref";
import { createReachabilityProbe } from "../../lib/server-reachability";
import { isConnectionLoss } from "../../lib/remote-state";
import { withLiveProjectRuntimeMutation } from "../../lib/project-runtime-lock";

export type ReconcileOutcome =
  | "finalized" // resolved to ready / partial_failure / failed
  | "unreachable" // couldn't reach the host — left reconciling, retry later
  | "unsupported" // runtime can't be inspected (bare) — left reconciling
  | "skipped"; // not a reconciling deployment

export interface DeploymentDrift {
  missingContainers: string[];
  detectedAt: string;
  serverId: string | null;
}

/** Whether the project's live release is NEWER than `dep` — if so, a reconcile
 *  to success must NOT steal the pointer back (forward-only). */
async function isSuperseded(project: Project, dep: Deployment): Promise<boolean> {
  if (!project.activeDeploymentId || project.activeDeploymentId === dep.id) return false;
  const active = await findActiveDeployment(project);
  if (!active) return false;
  return active.createdAt.getTime() >= dep.createdAt.getTime();
}

export async function reconcileDeployment(deploymentId: string): Promise<ReconcileOutcome> {
  const dep = await repos.deployment.findById(deploymentId);
  if (!dep || dep.status !== "reconciling") return "skipped";
  // Verification, pointer movement, and retention share the admission/cleanup
  // lock. A sweep cannot prune a newly verified release before it becomes live.
  return await withLiveProjectRuntimeMutation(dep.projectId, () => reconcileDeploymentUnlocked(deploymentId)) ?? "skipped";
}

async function reconcileDeploymentUnlocked(deploymentId: string): Promise<ReconcileOutcome> {
  const dep = await repos.deployment.findById(deploymentId);
  if (!dep || dep.status !== "reconciling") return "skipped";

  const meta = (dep.meta ?? {}) as Record<string, unknown> & {
    serverId?: string;
    deployTarget?: string;
  };
  const serverId = meta.serverId;
  const isCloud = meta.deployTarget === "cloud";

  // Server-backed: fast-fail if the host still isn't answering — leave the
  // deployment `reconciling` for the next tick rather than guessing.
  //
  // Org-checked BEFORE the probe: `meta.serverId` is a client-supplied snapshot value
  // and the probe resolves the row unscoped, so without this a deploy body could aim a
  // TCP dial at another org's host. A foreign id takes the same conservative branch as
  // a deleted one (below at the runtime resolve) — unreachable, never a guess.
  if (!isCloud && serverId) {
    const inOrg = await repos.server
      .getInOrganization(serverId, dep.organizationId)
      .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/reconcile.service"); return undefined; });
    if (!inOrg) return "unreachable";
    const probe = createReachabilityProbe();
    if (!(await probe.isReachable(serverId))) return "unreachable";
  }

  let runtime;
  try {
    ({ runtime } = await resolveDeploymentRuntime(dep));
  } catch (err) {
    if (isConnectionLoss(err)) return "unreachable";
    // Server removed / unresolvable — can't verify. Leave reconciling (a
    // redeploy supersedes it; task B17) rather than guessing failed.
    errorDiagnostics.warn("platform/engine/modules/deployments/reconcile.service", `[reconcile] ${dep.id}: cannot resolve runtime — ${safeErrorMessage(err)}`, err);
    return "unreachable";
  }

  // The resolved runtime holds a Docker-over-SSH loopback bridge for a remote
  // server, and this runs on a SCHEDULE for every reconciling deployment — so a
  // missed release accumulates one listener per tick, forever.
  try {
    // Bare runtime can't inspect containers by id — leave reconciling; the
    // one-active-per-project index excludes reconciling so a redeploy can land.
    if (!runtime.supports("containerInfo")) return "unsupported";

    // Inspect targets: every service container, or the single-app container.
    const serviceDeps = await repos.serviceDeployment.listByDeployment(dep.id);
    const targets = serviceDeps
      .filter((sd) => sd.containerId)
      .map((sd) => ({
        rowId: sd.id,
        containerId: sd.containerId as string,
        name: sd.serviceName ?? undefined,
        isService: true,
      }));
    if (targets.length === 0 && isRealContainerRef(dep.containerId)) {
      targets.push({ rowId: dep.id, containerId: dep.containerId, name: undefined, isService: false });
    }

    // Services that terminally FAILED with no container (e.g. build error) count
    // toward the verdict as "down" — otherwise a mix of build-failure +
    // connection-loss could wrongly resolve to "ready" and mask the failure.
    // `skipped` (unchanged, carried-forward) rows are NOT failures and are excluded.
    const failedNoContainer = serviceDeps.filter((sd) => {
      // `failed` vs `failure` — the compose catch writes "failed" while the repo
      // union says "failure"; match both. Cast because "failed" isn't in the union.
      const s = sd.status as string;
      return !sd.containerId && (s === "failure" || s === "failed" || s === "cancelled");
    }).length;

    if (targets.length === 0) {
      await repos.deployment.updateStatus(dep.id, "failed", {
        errorMessage: "Reconcile found no containers to verify.",
      });
      const { reconcileProjectRetentionSafe } = await import("./rollback/rollback-orchestrator");
      await reconcileProjectRetentionSafe(dep.projectId);
      return "finalized";
    }

    const missing: string[] = [];
    const observed: Array<{ rowId: string; status: "success" | "missing" | "failure" }> = [];
    let up = 0;
    for (const t of targets) {
      let state: "running" | "missing" | "down";
      try {
        const info = await runtime.getContainerInfo(t.containerId);
        state = info.status === "running" ? "running" : info.status === "missing" ? "missing" : "down";
      } catch (err) {
        observeCaughtError(err, "platform/engine/modules/deployments/reconcile.service");
        // A temporary daemon error gives no evidence about the container.
        // Docker reports confirmed absence as a "missing" result above.
        const code = (err as { statusCode?: unknown } | null)?.statusCode;
        if (isConnectionLoss(err) || code === 408 || code === 429 ||
            (typeof code === "number" && code >= 500 && code < 600)) {
          return "unreachable";
        }
        state = "down";
      }

      if (state === "running") up++;
      if (state === "missing") missing.push(t.name ?? t.containerId.slice(0, 12));

      if (t.isService) {
        observed.push({
          rowId: t.rowId,
          status: state === "running" ? "success" : state === "missing" ? "missing" : "failure",
        });
      }
    }

    // Only publish service outcomes after the whole inspection completes.
    for (const { rowId, status } of observed) {
      await repos.serviceDeployment
        .update(rowId, { status })
        .catch((diagnosticFailure) => {
          observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/reconcile.service");
        });
    }

    const total = targets.length + failedNoContainer;
    const verdict = up === total ? "ready" : up > 0 ? "partial_failure" : "failed";

    const nextMeta: Record<string, unknown> = { ...meta };
    if (missing.length > 0) {
      nextMeta.drift = {
        missingContainers: missing,
        detectedAt: new Date().toISOString(),
        serverId: serverId ?? null,
      } satisfies DeploymentDrift;
    } else {
      delete nextMeta.drift;
    }

    if (verdict === "failed") {
      // Forward-only: a failed reconcile NEVER advances the project pointer.
      await repos.deployment.updateStatus(dep.id, "failed", { meta: nextMeta });
      const { reconcileProjectRetentionSafe } = await import("./rollback/rollback-orchestrator");
      await reconcileProjectRetentionSafe(dep.projectId);
      return "finalized";
    }

    if (verdict === "partial_failure") {
      // Hold for an explicit keep/reject decision — same as the normal compose
      // finalize path — so a connection-loss deploy that reconciles to a partial
      // failure can't silently read as a clean "Deployed".
      const existingCompose =
        (nextMeta.composeDeployment as Record<string, unknown> | undefined) ?? {};
      nextMeta.composeDeployment = { ...existingCompose, decision: "pending" };
    }

    await repos.deployment.updateStatus(dep.id, verdict, { errorMessage: null, meta: nextMeta });

    const project = await repos.project.findById(dep.projectId);
    if (project && !(await isSuperseded(project, dep))) {
      const previousActive = await findActiveDeployment(project) ?? null;
      await repos.project.setActiveDeployment(project.id, dep.id);
      const { onDeploymentReady } = await import("./rollback/rollback-orchestrator");
      const finalDep = await repos.deployment.findById(dep.id);
      if (finalDep) await onDeploymentReady({ newDeployment: finalDep, previousActive });
    } else if (project) {
      // Verified after a newer release shipped: record its artifact without
      // moving the live pointer backward, then enforce the current window.
      await repos.deployment.setArtifactRetainedAt(dep.id, new Date());
      const { reconcileProjectRetentionSafe } = await import("./rollback/rollback-orchestrator");
      await reconcileProjectRetentionSafe(dep.projectId);
    }
    return "finalized";
  } finally {
    disposeRuntime(runtime);
  }
}

// De-dupe concurrent on-demand reconciles (e.g. rapid deployment-detail loads)
// so a burst of page views doesn't stampede the runtime.
const inFlight = new Set<string>();

/** Fire-and-forget reconcile for a `reconciling` deployment (on-load trigger).
 *  Safe to call unconditionally — no-ops if one is already running for this id. */
export function triggerReconcile(deploymentId: string): void {
  if (inFlight.has(deploymentId)) return;
  inFlight.add(deploymentId);
  void reconcileDeployment(deploymentId)
    .catch((err) => errorDiagnostics.error("platform/engine/modules/deployments/reconcile.service", `[reconcile] on-demand ${deploymentId} failed:`, safeErrorMessage(err), err))
    .finally(() => inFlight.delete(deploymentId));
}
