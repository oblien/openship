/**
 * Deployment lifecycle hooks - shared onSuccess / onFailure for the
 * entire build→deploy process.
 *
 * The orchestrator (build.service.ts) creates a lifecycle context once
 * at the start of a deployment, then calls onSuccess or onFailure at
 * the end. These hooks handle everything:
 *
 *   onFailure  →  destroy resources → mark DB failed → finish session → SSE → notify
 *   onSuccess  →  persist container → mark DB ready → finish session → SSE → notify
 *
 * This keeps the orchestrator focused on sequencing (build → deploy)
 * while all side-effects on completion live here.
 */

import { reportError, reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import {
  repos,
  type Project,
  type Deployment,
  type NewDeployment,
  type ServiceDeployment,
  type Service,
} from "@repo/db";
import { DockerRuntime, isEdgeDownMessage, type BuildLogger, type LogEntry } from "@repo/adapters";
import type { RuntimeAdapter } from "@repo/adapters";
import { SYSTEM, managedReleaseTarget, redactUrlCredentials, safeErrorMessage } from "@repo/core";
import { env } from "../../config/index";
import { isArtifactRef } from "../../lib/container-ref";
import type { DeploymentMeta } from "../../lib/deployment-runtime";
import { notification } from "../../lib/notification-dispatcher";
import { audit } from "../../lib/audit-emitter";
import * as sessionManager from "./session-manager";
import type { BuildSessionState } from "./session-manager";
import { failureStatusFor } from "./blocking-errors";
import {
  sanitizeDeploymentMeta,
  sanitizeStorableStrings,
  sliceWithoutSplittingPair,
} from "./build-log-sanitize";
import { onWebmailDeployed } from "../mail/webmail/webmail-install.service";
import { computeCleanupKeepSet } from "../projects/cleanup-keep-set";
import { deploymentResourceFailure, type DeploymentFailureMeta } from "./resource-failure";
import { deploymentArtifacts } from "./deployment-artifacts";
import { recheckRejectedRegistryCredential } from "../credentials/credential.service";

/**
 * Shared routing/TLS advisory for a deploy whose workloads succeeded. Connection
 * errors don't prove an existing route or certificate stopped serving. Preserve
 * the specific failure and only prescribe an edge restart when it is known down.
 */
export function routeIssuesWarning(issues: string[], tlsPending: string[] = []): string {
  const parts: string[] = [];
  if (issues.length > 0) {
    const detail = issues.join("; ");
    parts.push(
      isEdgeDownMessage(detail)
        ? `The app is deployed and running, but its domains aren't being served: the edge on this ` +
            `server is down. Bring the edge back up, then Retry from the Domains tab: ${detail}`
        : `Some domain updates could not be confirmed — the app is deployed and running. ` +
            `Existing routes may still be serving; review the errors and Retry from the Domains tab: ${detail}`,
    );
  }
  // A certificate may be missing/invalid, or its check may have been interrupted.
  // Keep the per-host evidence without inferring a DNS failure or HTTPS outage.
  if (tlsPending.length > 0) {
    parts.push(
      `HTTPS could not be confirmed for ${tlsPending.length} domain${tlsPending.length === 1 ? "" : "s"} — ` +
        `review the certificate status and Verify from the Domains tab: ${tlsPending.join("; ")}`,
    );
  }
  return parts.join(" · ");
}

export interface LifecycleContext {
  /**
   * Optional - runtime is only touched when cleanup of a provisioned
   * image or service container is needed. Bespoke pipelines (e.g.
   * webmail) that don't go through `runtime.build` can omit it.
   */
  runtime?: RuntimeAdapter;
  project: Project;
  dep: Deployment;
  buildSessionId: string;
  /** Returns collapsed logs for DB persistence. */
  persistLogs: () => LogEntry[];
  /** The deployment's single logger. Optional for startup/recovery callers that
   * have no live log stream; normal build pipelines always provide it. */
  logger?: Pick<BuildLogger, "log"> & Partial<Pick<BuildLogger, "redact">>;
  /** Trusted runtime facts kept independently of bounded/collapsed build logs. */
  resourceEvidence?: readonly LogEntry[];
  /** Provisioned resources - set by the orchestrator as phases progress. */
  provisioned: { imageRef?: string };
  /**
   * Set by the terminal hooks below the moment the DEPLOYMENT ROW carries its
   * outcome. The pipeline's outer catch reads it: anything thrown afterwards (a
   * post-deploy step, the log-persistence write itself) must NOT be re-reported
   * through onFailure — that inverts a working deploy and tears down its
   * containers.
   */
  settled?: "ready" | "failed" | "cancelled" | "reconciling" | "no_changes";
  /** Actual build work only; frozen before deployment, failure cleanup or relay disposal. */
  buildTiming?: { startedAtMs?: number; durationMs: number | null };
}

/** Begin the existing build phase, excluding admission, deploy and cleanup work. */
export function beginBuildTiming(ctx: LifecycleContext): void {
  ctx.buildTiming ??= { startedAtMs: performance.now(), durationMs: null };
}

/** Store the provider or runtime boundary independently of the worker lease. */
export async function recordBuildPhase(ctx: LifecycleContext, start: string, durationMs: number | null, job?: string) {
  if (durationMs !== null) completeBuildTiming(ctx, durationMs);
  try {
    if (await repos.deployment.recordBuildPhase(ctx.dep.id, ctx.dep.organizationId, start, durationMs, job)) {
      if (ctx.dep.meta) Object.assign(ctx.dep.meta, { buildPhaseStartedAt: start });
      sessionManager.broadcastBuildTiming(ctx.dep.id, start, durationMs);
    }
  } catch (error) {
    observeCaughtError(error, "platform/engine/modules/deployments/build-timing");
  }
}

function validBuildDuration(durationMs: number | null | undefined): number | null {
  return typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0
    ? Math.min(2147483647, Math.round(durationMs))
    : null;
}

/** Freeze a returned adapter measurement, including an explicit zero. A thrown
 * adapter has no result, so use its actual elapsed build time. Never substitute
 * the deployment/session lifetime: it includes admission and cutover work. */
export function completeBuildTiming(
  ctx: LifecycleContext,
  durationMs?: number | null,
): number | null {
  if (ctx.buildTiming?.durationMs != null) return ctx.buildTiming.durationMs;
  const measured = validBuildDuration(durationMs) ??
    (ctx.buildTiming?.startedAtMs !== undefined
      ? validBuildDuration(Math.max(0, performance.now() - ctx.buildTiming.startedAtMs))
      : null);
  if (measured !== null) ctx.buildTiming = { ...ctx.buildTiming, durationMs: measured };
  return measured;
}

/** A recovery/outer-error caller may hold a stale deployment snapshot. Prefer
 * the completed build measurement already recorded in storage over missing
 * timing, and retain null when this attempt never obtained a measurement. */
async function resolveBuildDuration(
  ctx: LifecycleContext,
  durationMs?: number | null,
): Promise<number | null> {
  const measured = completeBuildTiming(ctx, durationMs);
  if (measured !== null) return measured;
  try {
    const current = await repos.deployment.findById(ctx.dep.id);
    return completeBuildTiming(ctx, current?.buildDurationMs ?? ctx.dep.buildDurationMs);
  } catch (error) {
    observeCaughtError(error, "platform/engine/modules/deployments/deployment-lifecycle");
    return completeBuildTiming(ctx, ctx.dep.buildDurationMs);
  }
}

/** Freeze only measured service attempts before abort cleanup. The write is
 * observability: failures cannot replace the original deployment outcome. */
export async function finishServiceDeploymentTimings(
  ctx: Pick<LifecycleContext, "dep">,
  finishedAt = new Date(),
): Promise<void> {
  try {
    await repos.service.finishStartedServiceDeploymentTimings(ctx.dep.id, finishedAt);
  } catch (error) {
    observeCaughtError(error, "platform/engine/modules/deployments/deployment-lifecycle");
  }
}

/** Build the persistable log array. Collapsing/sanitizing it is observability
 *  work, so a crash in it degrades to a one-line explanation, never a failure. */
export function collectLogs(ctx: LifecycleContext): LogEntry[] {
  try {
    return ctx.persistLogs();
  } catch (err) {
    const detail = safeErrorMessage(err);
    errorDiagnostics.error("platform/engine/modules/deployments/deployment-lifecycle", `[deployment-lifecycle] persistLogs crashed for ${ctx.dep.id}: ${detail}`, err);
    return [
      {
        timestamp: new Date().toISOString(),
        message: `Build logs could not be prepared for storage: ${detail}`,
        level: "error",
      },
    ];
  }
}

/** Only canonical project service rows can match a worker-derived keep list. */
async function attachedInfrastructureIds(dep: Deployment, services?: Service[]): Promise<Set<string>> {
  const declared = (dep.meta as { attachedInfrastructureServiceIds?: unknown } | null)?.attachedInfrastructureServiceIds;
  if (!Array.isArray(declared) || declared.length === 0) return new Set();
  const rows = services ?? await repos.service.listByProject(dep.projectId);
  return new Set(rows.filter(service =>
    declared.includes(service.id) && service.projectId === dep.projectId &&
    service.kind === "compose" && service.image && !service.build,
  ).map(service => service.id));
}

/**
 * Destroy only service containers this attempt actually owns.
 *
 * Compose intentionally copies an unchanged service's live container id onto
 * the new deployment row. Treating every row as newly provisioned therefore
 * destroys the previous active release during failure/cancellation cleanup.
 * The same retained-resource keep set used by delete/reject is the authority
 * here. If it cannot be computed, fail closed and leave cleanup to GC rather
 * than taking a serving workload down.
 */
async function cleanupOwnedServiceContainers(
  ctx: LifecycleContext,
  outcome: "failure" | "cancel",
): Promise<ServiceDeployment[]> {
  const serviceDeps = await repos.service.listByDeployment(ctx.dep.id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/deployment-lifecycle"); return []; });
  if (!ctx.runtime || serviceDeps.length === 0) return serviceDeps;

  let protectedContainers: Set<string>;
  try {
    protectedContainers = (
      await computeCleanupKeepSet(ctx.project, { excludeDeploymentId: ctx.dep.id })
    ).containers;
  } catch (err) {
    errorDiagnostics.error("platform/engine/modules/deployments/deployment-lifecycle",
      `[DEPLOY] ${ctx.dep.id}: couldn't resolve the live-container keep set during ${outcome}; ` +
        `protecting every service container: ${safeErrorMessage(err)}`, err,
    );
    return serviceDeps;
  }

  // This policy is durable: crash recovery reconstructs ctx from the deployment
  // row, so a process-local keep list would lose a ready database on restart.
  let retainedInfrastructure: Set<string>;
  try {
    retainedInfrastructure = await attachedInfrastructureIds(ctx.dep);
  } catch (error) {
    errorDiagnostics.error("platform/engine/modules/deployments/deployment-lifecycle",
      "Could not verify independent infrastructure ownership; automatic container cleanup deferred.", error);
    return serviceDeps;
  }
  for (const serviceDep of serviceDeps) {
    const containerId = serviceDep.containerId;
    if (!containerId) continue;
    if (protectedContainers.has(containerId) ||
      serviceDep.status === "success" && retainedInfrastructure.has(serviceDep.serviceId)) {
      console.log(
        `[DEPLOY] ${ctx.dep.id}: keeping service container ${containerId.slice(0, 12)} — ` +
          `it belongs to a live release or independently managed infrastructure`,
      );
      continue;
    }
    await ctx.runtime.destroy(containerId).catch((err) => {
      errorDiagnostics.error("platform/engine/modules/deployments/deployment-lifecycle",
        `[DEPLOY] Failed to destroy service container ${containerId} on ${outcome}:`,
        err,
      );
    });
  }

  return serviceDeps;
}

/**
 * Persisting the build log is OBSERVABILITY; the deployment's outcome is truth.
 * A throw here (a jsonb-hostile log payload, a dead connection) used to escape
 * onSuccess into the pipeline's outer catch, which re-ran onFailure — recording
 * a working deploy as failed AND skipping the SSE terminal event that follows
 * every call, so the deploy header stayed on "Deploying" forever.
 */
async function finishSession(
  buildSessionId: string,
  status: string,
  durationMs: number | null,
  logs?: LogEntry[],
): Promise<void> {
  await repos.deployment
    .finishBuildSession(buildSessionId, status, durationMs, logs)
    .catch((err) =>
      errorDiagnostics.error("platform/engine/modules/deployments/deployment-lifecycle",
        `[deployment-lifecycle] finishBuildSession(${buildSessionId}, ${status}) failed — ` +
          `deployment outcome unchanged: ${safeErrorMessage(err)}`, err,
      ),
    );
}

/**
 * What the pipeline's outer catch does with an error.
 *
 * It sees two very different things: a real build/deploy failure, and an error
 * thrown AFTER a terminal hook already recorded the outcome (a post-deploy step,
 * the log-persistence write itself). Re-reporting the second through onFailure
 * inverts a working deploy and destroys the image plus every service container
 * that had just come up, so it degrades to a warning on the live stream.
 *
 * Lives here rather than inline in build-pipeline so the decision is exercisable
 * without standing up the whole build platform.
 */
/** Commit intent follows publication and may already have retired predecessors.
 * A later exception/cancellation must never tear the published candidate down.
 * The journal reconciler owns completion; this only closes the current stream. */
export async function protectRoleHandoverOutcome(ctx: LifecycleContext): Promise<void> {
  if (ctx.settled || ctx.dep.roleHandover?.phase !== "committing") return;
  // Set before any read: loss of the DB connection is not permission to unwind.
  ctx.settled = "reconciling";
  try {
    const current = await repos.deployment.findById(ctx.dep.id);
    if (current?.status === "ready") {
      ctx.settled = "ready";
      await finishSession(ctx.buildSessionId, "ready", current.buildDurationMs, collectLogs(ctx));
      sessionManager.updateStatus(ctx.dep.id, "ready");
    } else {
      await onReconciling(ctx, {
        warningMessage: "Role handover completion is pending. Openship will retry when the server is reachable.",
      });
    }
  } catch (error) {
    observeCaughtError(error, "platform/engine/modules/deployments/deployment-lifecycle");
  }
}

export async function reportPipelineError(
  ctx: LifecycleContext,
  message: string,
  logger: Pick<BuildLogger, "log">,
  errorMeta?: { errorCode?: string; errorDetails?: Record<string, unknown> },
): Promise<void> {
  message = ctx.logger?.redact?.(message) ?? message;
  if (ctx.settled) {
    errorDiagnostics.warn("platform/engine/modules/deployments/deployment-lifecycle",
      `[build] post-settlement error for ${ctx.dep.id} (outcome ${ctx.settled} kept): ${message}`,
    );
    logger.log(
      `Warning: a step after the deployment was recorded ${ctx.settled} failed: ${message}\n`,
      "warn",
    );
    return;
  }
  // onFailure owns the one canonical terminal error line. Give it this logger
  // for recovery/test contexts that did not construct the normal pipeline ctx.
  ctx.logger ??= logger;
  await onFailure(ctx, message, undefined, errorMeta);
}

function truncateError(msg: string): string {
  const max = SYSTEM.DEPLOYMENTS.MAX_ERROR_MESSAGE_LENGTH;
  // Sanitized because the error text is raw process output too, and a NUL kills
  // a plain text column ("invalid byte sequence for encoding UTF8: 0x00") just
  // as it kills jsonb. Cut on a code-point boundary for the same reason the log
  // cap does — a half-emoji here would be copied verbatim into an SSE frame and
  // a notification payload.
  const clean = sanitizeStorableStrings(msg);
  return clean.length > max ? sliceWithoutSplittingPair(clean, max) + "…" : clean;
}

/** Append the terminal reason exactly once before logs are collapsed/persisted.
 * Individual build/deploy branches may emit step diagnostics, but none of them
 * should have to remember a second DB-log write. */
function ensureTerminalFailureLog(ctx: LifecycleContext, error?: string): void {
  if (!error || !ctx.logger) return;
  const terminalMessage = `Error: ${truncateError(error)}`;
  let alreadyPresent = false;
  try {
    alreadyPresent = ctx
      .persistLogs()
      .some((entry) => entry.level === "error" && entry.message.trim() === terminalMessage.trim());
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/deployment-lifecycle");
    // collectLogs below owns the observable fallback for a broken persistence
    // callback. The live terminal line is still worth emitting here.
  }
  if (!alreadyPresent) ctx.logger.log(terminalMessage, "error");
}

/**
 * Write a terminal outcome onto the deployment row.
 *
 * For runtime deployments the status IS the record. Managed publications use
 * recordManagedPublication because their metadata is required for recovery.
 * The jsonb blobs riding along with runtime outcomes (`meta`,
 * `errorDetails`) are observability, assembled partly from user data — a compose
 * env value long enough to hit the per-entry cap, raw process output from a
 * failed prepare step — and Postgres rejects the WHOLE statement over one bad
 * byte in them. An unguarded write therefore threw out of onSuccess, the
 * pipeline read the throw as a deploy failure, and every container that had just
 * come up was destroyed. So the blobs are SHED and the write retried; the
 * outcome never depends on them.
 *
 * Never throws. A status write that cannot land at all must not strand the
 * stream either — the caller's terminal SSE event is what closes it, and a
 * deploy whose `complete` never arrives sits on "Deploying" with nothing coming
 * to correct it. Returns the DB error when the row does NOT carry the outcome,
 * so the caller can surface it, or null on success.
 */
async function recordOutcome(
  depId: string,
  status: string,
  extra: Partial<NewDeployment>,
  sheddable: ReadonlyArray<keyof NewDeployment> = [],
): Promise<{ state: "applied" | "refused" | "failed"; error: string | null }> {
  const attempts: Array<{ label: string; extra: Partial<NewDeployment> }> = [{ label: "", extra }];
  const shed = { ...extra };
  for (const key of sheddable) delete shed[key];
  if (Object.keys(shed).length < Object.keys(extra).length) {
    attempts.push({ label: `without ${sheddable.join("/")}`, extra: shed });
  }
  if (Object.keys(shed).length > 0) attempts.push({ label: "status only", extra: {} });

  let lastError = "";
  for (const [index, attempt] of attempts.entries()) {
    try {
      const applied = await repos.deployment.updateStatus(depId, status, attempt.extra);
      if (index > 0) {
        errorDiagnostics.error("platform/engine/modules/deployments/deployment-lifecycle",
          `[deployment-lifecycle] ${depId}: recorded "${status}" ${attempt.label} — ` +
            `the rejected payload was dropped: ${lastError}`,
        );
      }
      // ONLY an explicit `false` is a refusal (the row is already cancelled).
      // Inferring one from any falsy return would turn a successful deploy into a
      // cancelled one the moment a caller's stub — or a future impl — returns
      // nothing. "refused" suppresses the success; "failed" must not.
      return { state: applied === false ? "refused" : "applied", error: null };
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/deployments/deployment-lifecycle");
      lastError = safeErrorMessage(err);
    }
  }
  errorDiagnostics.error("platform/engine/modules/deployments/deployment-lifecycle",
    `[deployment-lifecycle] ${depId}: could not record outcome "${status}": ${lastError}`,
  );
  // The write failed outright. The deploy still SUCCEEDED, so the caller reports
  // ready with an explanation rather than inverting a working deploy.
  return { state: "failed", error: lastError };
}

export async function cleanupBuildArtifact(
  runtime: RuntimeAdapter,
  artifactRef: string,
): Promise<void> {
  // An absolute-path ref is a filesystem build DIRECTORY (a bare build dir, or a
  // static Docker build's extracted doc-root at STATIC_RELEASE_BASE/.builds/…),
  // NOT a docker image. removeImage would fail on a path and leak the dir, so
  // remove it as a directory — destroy() rm's an absolute path on both runtimes.
  // The rule itself lives in `isArtifactRef`, shared with the teardown collector
  // that used to open-code the opposite answer (issue #640).
  if (isArtifactRef(artifactRef)) {
    await runtime.destroy(artifactRef);
    return;
  }
  if (runtime instanceof DockerRuntime) {
    await runtime.removeImage(artifactRef);
    return;
  }

  await runtime.destroy(artifactRef);
}

/**
 * Set a deployment's status on BOTH layers in one call: the DB row
 * (repos.deployment.updateStatus) and the in-memory SSE session
 * (sessionManager.updateStatus). Every non-terminal transition needs
 * both, and they were previously hand-written at each call site.
 *
 * The SSE layer only knows the legacy statuses, so for a DB-only status
 * (e.g. "partial_failure") pass an explicit `sse.status` (typically
 * "ready" + a warningMessage); otherwise the SSE status mirrors the DB
 * status.
 *
 * NOTE: terminal completion (ready/failed/cancelled) is owned by
 * onSuccess/onFailure/onCancelled — use those, not this helper.
 */
export async function setDeploymentStatus(
  deploymentId: string,
  dbStatus: string,
  opts?: {
    extra?: Partial<NewDeployment>;
    sse?: {
      status?: BuildSessionState["status"];
      meta?: {
        errorCode?: string;
        errorDetails?: Record<string, unknown>;
        warningMessage?: string;
        errorMessage?: string;
        /**
         * A keep/reject decision is being HELD for this deployment (a partial failure).
         *
         * Sent explicitly because it is not derivable from anything else on the event. The client
         * used to infer it from "there is a warningMessage and the deploy succeeded", which is
         * true of a partial failure and also of every routing/TLS advisory on a perfectly
         * successful deploy — so a project whose domains had no cert yet was shown "Deployment
         * finished with failed services · 0 of 5 services failed".
         */
        decisionPending?: boolean;
      };
    };
  },
): Promise<boolean> {
  const applied = await repos.deployment.updateStatus(deploymentId, dbStatus, opts?.extra);
  // An explicit `false` means the row is already cancelled and stayed that way.
  // Broadcasting anyway would tell the UI the deploy the user stopped is still
  // moving. Any other return counts as applied — see recordOutcome.
  if (applied === false) return false;
  sessionManager.updateStatus(
    deploymentId,
    opts?.sse?.status ?? (dbStatus as BuildSessionState["status"]),
    opts?.sse?.meta,
  );
  return true;
}

/**
 * INDETERMINATE completion: the connection to the server dropped after
 * container(s) started, so we can neither confirm success nor declare failure.
 *
 * Persist `reconciling` and finish the build stream — but, unlike onFailure,
 * DO NOT destroy the build artifact or the service containers (they may be
 * running perfectly) and DO NOT advance the project's active pointer
 * (forward-only: only a confirmed success advances it). A later
 * `reconcileDeployment` reads the true remote state and settles this to
 * ready / partial_failure / failed.
 */
export async function onReconciling(
  ctx: LifecycleContext,
  result: { containerId?: string; warningMessage?: string; durationMs?: number | null },
): Promise<void> {
  const { dep, buildSessionId } = ctx;
  result = { ...result, durationMs: await resolveBuildDuration(ctx, result.durationMs) };

  if (result.containerId) {
    await repos.deployment.setContainerId(dep.id, result.containerId).catch((diagnosticFailure) => {
      observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/deployment-lifecycle");
    });
  }

  const collapsed = collectLogs(ctx);
  await recordOutcome(dep.id, "reconciling", {
    errorMessage: null,
    buildDurationMs: result.durationMs ?? null,
  });
  ctx.settled = "reconciling";
  // The build stream is finished; the SSE layer has no "reconciling", so close
  // it as "ready" with a warning. The dashboard reads the DB row's `reconciling`
  // status for the actual state (same split as partial_failure).
  await finishSession(buildSessionId, "ready", result.durationMs ?? null, collapsed);
  sessionManager.updateStatus(dep.id, "ready", {
    warningMessage:
      result.warningMessage ?? "Connection lost during deploy — verifying remote state.",
  });
}

/**
 * NO-OP completion: a compose deploy that carried EVERY service forward, so it
 * built, created and probed nothing (`composeDeployMadeNoChanges`).
 *
 * Like onReconciling and unlike onSuccess: does NOT advance the active pointer and
 * does NOT record a container. The CURRENT active deployment still owns the live
 * containers and the image they run; this row owns nothing, so promoting it would
 * make an empty release the newest `ready` one and a rollback target.
 *
 * Tears nothing down, deliberately: `onFailure` and `onCancelled` both destroy the
 * deployment's service containers, and the containers listed under THIS row are
 * the ones still serving.
 */
export async function onNoChanges(
  ctx: LifecycleContext,
  result: { warningMessage?: string; durationMs?: number | null },
): Promise<void> {
  const { project, buildSessionId, dep } = ctx;
  result = { ...result, durationMs: await resolveBuildDuration(ctx, result.durationMs) };

  const collapsed = collectLogs(ctx);
  const reason =
    result.warningMessage ??
    "No changes to deploy — every service was already up to date, so the current release stayed live.";
  // Under `composeDeployment.warningMessage` because that is where the build-status
  // refresh path reads a persisted deploy note from. Sanitized like onSuccess's
  // meta — a NUL in the reason must not fail the write.
  const previousMeta = (dep.meta as DeploymentMeta | null) ?? {};
  const mergedMeta = sanitizeDeploymentMeta({
    ...previousMeta,
    composeDeployment: { ...(previousMeta.composeDeployment ?? {}), warningMessage: reason },
  });
  await recordOutcome(
    dep.id,
    "no_changes",
    { errorMessage: null, meta: mergedMeta, buildDurationMs: result.durationMs ?? null },
    ["meta"],
  );
  ctx.settled = "no_changes";
  // The SSE layer has no third terminal state, so the stream closes "ready" and
  // the dashboard reads `no_changes` off the row (same split as onReconciling).
  await finishSession(buildSessionId, "ready", result.durationMs ?? null, collapsed);
  sessionManager.updateStatus(dep.id, "ready", { warningMessage: reason });

  notification.emit({
    organizationId: dep.organizationId,
    eventType: "deployment.no_changes",
    resourceType: "deployment",
    resourceId: dep.id,
    payload: {
      projectName: project.name,
      branch: dep.branch,
      commitSha: dep.commitSha,
      durationMs: result.durationMs,
      message: reason,
    },
  });

  audit.recordAsync(
    { organizationId: dep.organizationId, actorUserId: null, source: "system" },
    {
      eventType: "deployment.no_changes",
      resourceType: "deployment",
      resourceId: dep.id,
      before: { status: dep.status },
      after: {
        status: "no_changes",
        projectId: project.id,
        branch: dep.branch,
        commitSha: dep.commitSha,
        durationMs: result.durationMs,
      },
    },
  );
}

export async function onFailure(
  ctx: LifecycleContext,
  error?: string,
  durationMs?: number | null,
  errorMeta?: { errorCode?: string; errorDetails?: Record<string, unknown>; errorMessage?: string },
  opts: { keepProvisioned?: boolean } = {},
): Promise<void> {
  const { runtime, project, dep, buildSessionId, provisioned } = ctx;
  if (dep.roleHandover?.phase === "committing") {
    await protectRoleHandoverOutcome(ctx);
    return;
  }
  // Redact before ANY sink (error reporter, SSE, notification payloads, the row):
  // a clone failure can quote the credentialed clone URL.
  if (error) error = redactUrlCredentials(ctx.logger?.redact?.(error) ?? error);
  if (errorMeta && ctx.logger?.redact) errorMeta = sanitizeStorableStrings(errorMeta, 0, value => ctx.logger!.redact!(value));
  durationMs = await resolveBuildDuration(ctx, durationMs);
  // Only settle clocks that were actually started; retained/untouched rows keep
  // their existing outcome and timing. Capture the endpoint before cleanup.
  await finishServiceDeploymentTimings(ctx);
  if (project.workspaceId) {
    errorMeta = {
      ...errorMeta,
      ...deploymentResourceFailure({
        project, message: error ?? "", meta: errorMeta,
        logs: ctx.resourceEvidence ?? collectLogs(ctx),
      }),
    };
  }
  reportError(error ?? "Deployment failed", { kind: "deployment", component: "deployment-lifecycle",
    operation: "deployment.failed", organizationId: dep.organizationId, projectId: project.id,
    deploymentId: dep.id, serverId: project.serverId ?? undefined, durationMs: durationMs ?? undefined, code: errorMeta?.errorCode, handled: true });

  // Do this at the lifecycle choke point, before cleanup can add secondary
  // diagnostics, so both SSE and the persisted build session end with the real
  // failure reason even for direct compose-pipeline failures (#751).
  ensureTerminalFailureLog(ctx, error);

  // Routing recovery can leave either release serving traffic. Preserve both
  // until the operator resolves it; an ordinary failed attempt still cleans up.
  if (!opts.keepProvisioned && runtime && provisioned.imageRef) {
    try {
      // A verified completed Docker image survives for bounded deployment-only
      // retry; incomplete artifacts and failed containers retain normal cleanup.
      if (!deploymentArtifacts(dep.meta)) await cleanupBuildArtifact(runtime, provisioned.imageRef);
    } catch (destroyErr) {
      errorDiagnostics.error("platform/engine/modules/deployments/deployment-lifecycle", `[DEPLOY] Failed to destroy ${provisioned.imageRef} on failure:`, destroyErr);
      // Retry once after a short delay
      await new Promise((r) => setTimeout(r, 2000));
      await cleanupBuildArtifact(runtime, provisioned.imageRef).catch((retryErr) => {
        errorDiagnostics.error("platform/engine/modules/deployments/deployment-lifecycle", `[DEPLOY] Retry destroy also failed for ${provisioned.imageRef}:`, retryErr);
      });
    }
  }

  if (!opts.keepProvisioned) await cleanupOwnedServiceContainers(ctx, "failure");

  // INVARIANT: failure writes the DEPLOYMENT row only — NEVER the project row.
  // The project's live-release pointer (activeDeploymentId) advances solely on
  // success (onSuccess) so a failed deploy has zero effect on the project's
  // live state. Do not add a setActiveDeployment call here.
  const errorMessage = error ? truncateError(error) : undefined;
  const collapsed = collectLogs(ctx);
  // PERSIST the classification, not just the prose. The code + details used to
  // reach the in-memory session only, so a restart left the row saying "Port 3000
  // is already in use by …" with no machine-readable cause, no pid, and nothing
  // able to offer a fix. See migration 0080.
  //
  // A code with a resolution the operator can carry out is persisted as
  // `action_required` (failureStatusFor). That is a DB-ONLY distinction — the SSE
  // session below is always told `failed`, because "ready|failed|cancelled" is
  // what closes the stream (session-manager). Same split as `partial_failure`.
  const dbStatus = failureStatusFor(errorMeta?.errorCode);
  const outcome = await recordOutcome(
    dep.id,
    dbStatus,
    {
      // The outcome and its measurement survive together even if the later
      // build-session/log write fails. Status readers can use this record.
      buildDurationMs: durationMs ?? null,
      errorMessage,
      errorCode: errorMeta?.errorCode ?? null,
      errorDetails: sanitizeStorableStrings(errorMeta?.errorDetails) ?? null,
    },
    ["errorDetails"],
  );

  // The row refused the write because it is already cancelled: the user stopped
  // this deploy mid-flight and the pipeline then failed under its own teardown.
  // The cancel is the truth. Broadcasting `failed` over it anyway is what let a
  // stopped install report itself as a failure — the row said `cancelled` while
  // the stream said `failed`, so the wizard flagged a neutral cancel AND took the
  // failure message, and printed "Install failed" under "Install cancelled".
  //
  // cancelBuildSession has already torn down what it provisioned and already
  // broadcast `cancelled`, so settle the session as cancelled and emit nothing
  // further: no second terminal event, and no `deployment.failed` notification
  // for a deploy the user ended on purpose. Mirrors the guard in onSuccess.
  if (outcome.state === "refused") {
    errorDiagnostics.warn("platform/engine/modules/deployments/deployment-lifecycle",
      `[deployment-lifecycle] ${dep.id}: deploy failed after the user cancelled it; ` +
        `leaving the row cancelled and reporting the cancel rather than a failure`,
    );
    ctx.settled = "cancelled";
    await finishSession(buildSessionId, "cancelled", durationMs ?? null, collapsed);
    return;
  }

  ctx.settled = "failed";
  await finishSession(buildSessionId, "failed", durationMs ?? null, collapsed);
  sessionManager.updateStatus(dep.id, "failed", {
    ...errorMeta,
    errorMessage,
  });

  // Notify — dispatch to every subscribed channel (per-user prefs +
  // org defaults). Fire-and-forget: the dispatcher fans out across
  // email/webhook/in-app/slack based on each member's subscriptions.
  const lastLogs = collapsed
    .slice(-50)
    .map((l) => l.message)
    .join("\n");
  notification.emit({
    organizationId: dep.organizationId,
    eventType: "deployment.failed",
    resourceType: "deployment",
    resourceId: dep.id,
    payload: {
      projectName: project.name,
      branch: dep.branch,
      commitSha: dep.commitSha,
      errorMessage: errorMessage ?? "Unknown error",
      // The classified cause rides along so a webhook/Slack consumer can branch
      // on it instead of parsing the message. Still emitted for
      // `action_required` — that deploy DID fail, and anything watching failures
      // must not go blind just because we can also offer a fix.
      errorCode: errorMeta?.errorCode,
      logsTail: lastLogs,
      durationMs,
    },
  });

  // Audit — async fire-and-forget; never blocks the failure path.
  // actorUserId is null here because the lifecycle runs in background;
  // the user who triggered the deploy is recorded on the original
  // `deployment.created` audit_event row.
  audit.recordAsync(
    { organizationId: dep.organizationId, actorUserId: null, source: "system" },
    {
      eventType: "deployment.failed",
      resourceType: "deployment",
      resourceId: dep.id,
      before: { status: dep.status },
      after: {
        status: dbStatus,
        projectId: project.id,
        branch: dep.branch,
        commitSha: dep.commitSha,
        errorMessage,
        errorCode: errorMeta?.errorCode,
        durationMs,
      },
    },
  );

  // The deploy is already terminal. A diagnostic check must not turn a package
  // permission failure into a disabled registry login, or replace its error.
  if (
    errorMeta?.errorCode === "REGISTRY_ACCESS_DENIED" &&
    typeof errorMeta.errorDetails?.registry === "string"
  ) {
    try {
      await recheckRejectedRegistryCredential(dep.organizationId, errorMeta.errorDetails.registry);
    } catch (checkError) {
      observeCaughtError(checkError, "platform/engine/modules/deployments/registry-credential-recheck");
    }
  }
}

export async function onCancelled(
  ctx: LifecycleContext,
  durationMs?: number | null,
  opts: { keepProvisioned?: boolean } = {},
): Promise<void> {
  const { runtime, dep, buildSessionId, provisioned } = ctx;
  if (dep.roleHandover?.phase === "committing") {
    await protectRoleHandoverOutcome(ctx);
    return;
  }
  durationMs = await resolveBuildDuration(ctx, durationMs);
  await finishServiceDeploymentTimings(ctx);

  if (!opts.keepProvisioned && runtime && provisioned.imageRef) {
    try {
      await cleanupBuildArtifact(runtime, provisioned.imageRef);
    } catch (destroyErr) {
      errorDiagnostics.error("platform/engine/modules/deployments/deployment-lifecycle", `[DEPLOY] Failed to destroy ${provisioned.imageRef} on cancel:`, destroyErr);
      await new Promise((r) => setTimeout(r, 2000));
      await cleanupBuildArtifact(runtime, provisioned.imageRef).catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/deployment-lifecycle");
      });
    }
  }

  // Destroy containers this attempt owns, while preserving any unchanged
  // containers carried from the active release. Then close every service's UI
  // status for this cancelled attempt.
  const serviceDeps = opts.keepProvisioned
    ? await repos.service.listByDeployment(dep.id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/deployment-lifecycle"); return []; })
    : await cleanupOwnedServiceContainers(ctx, "cancel");
  const services =
    serviceDeps.length > 0 ? await repos.service.listByProject(dep.projectId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/deployment-lifecycle"); return []; }) : [];
  const serviceNameMap = new Map(services.map((s) => [s.id, s.name]));

  const retainedInfrastructure = await attachedInfrastructureIds(dep, services);
  for (const serviceDep of serviceDeps) {
    const retained = serviceDep.status === "success" && retainedInfrastructure.has(serviceDep.serviceId);
    sessionManager.broadcastServiceStatus(dep.id, {
      serviceName: serviceNameMap.get(serviceDep.serviceId) ?? serviceDep.serviceId,
      serviceId: serviceDep.serviceId,
      status: retained ? "running" : "failed",
      ...(retained ? { containerId: serviceDep.containerId ?? undefined } : { error: "Deployment cancelled" }),
    });
  }

  // INVARIANT: cancel writes the DEPLOYMENT row only — NEVER the project row.
  // A cancelled redeploy leaves activeDeploymentId (the last successful release)
  // exactly as it was. Do not add a setActiveDeployment call here.
  await recordOutcome(dep.id, "cancelled", { buildDurationMs: durationMs });
  ctx.settled = "cancelled";
  await finishSession(buildSessionId, "cancelled", durationMs ?? null, collectLogs(ctx));
  sessionManager.updateStatus(dep.id, "cancelled");

  notification.emit({
    organizationId: dep.organizationId,
    eventType: "deployment.cancelled",
    resourceType: "deployment",
    resourceId: dep.id,
    payload: {
      projectName: ctx.project.name,
      branch: dep.branch,
      commitSha: dep.commitSha,
      durationMs,
    },
  });
}

/** Release numbering is cosmetic — see the call site's ordering invariant. */
export async function readReleaseVersion(
  projectId: string,
  commitSha: string | null | undefined,
): Promise<number | undefined> {
  try {
    return (
      (await repos.deployment.findReadyVersionByCommit(projectId, commitSha)) ??
      (await repos.deployment.getNextReadyVersion(projectId))
    );
  } catch (err) {
    errorDiagnostics.error("platform/engine/modules/deployments/deployment-lifecycle",
      `[deployment-lifecycle] release version lookup failed project=${projectId}: ${safeErrorMessage(err)} — release left unnumbered`, err,
    );
    return undefined;
  }
}

export async function onSuccess(
  ctx: LifecycleContext,
  result: {
    routedHostnames?: string[];
    containerId?: string;
    url?: string;
    durationMs?: number | null;
    warningMessage?: string;
    decisionPending?: boolean;
    metaPatch?: Record<string, unknown>;
    /** Evidence for failed services in an otherwise published partial rollout. */
    failureMeta?: DeploymentFailureMeta;
  },
): Promise<void> {
  const { project, dep, buildSessionId } = ctx;
  result = { ...result, durationMs: await resolveBuildDuration(ctx, result.durationMs) };

  // ORDERING INVARIANT: the workload is already up, so NOTHING between here and
  // `ctx.settled = "ready"` below may throw. The pipeline's outer catch reads an
  // unsettled throw as a deploy failure and runs onFailure, which destroys the
  // build artifact and every service container that had just started. So each
  // step down to the settlement line is either the outcome write itself
  // (shed-and-retry, never throws) or explicitly best-effort.
  const hostedPublication = managedReleaseTarget((dep.meta as DeploymentMeta | null) ?? {}) ??
    managedReleaseTarget(project) ??
    (result.metaPatch?.awsPublication ? "aws" : result.metaPatch?.cloudflarePublication ? "cloudflare" : undefined);
  if (!hostedPublication) await repos.deployment
    .setContainerId(dep.id, result.containerId, result.url)
    .catch((err) =>
      errorDiagnostics.error("platform/engine/modules/deployments/deployment-lifecycle",
        `[deployment-lifecycle] setContainerId failed deployment=${dep.id} container=${result.containerId}: ${safeErrorMessage(err)}`, err,
      ),
    );

  // Sanitized: metaPatch carries service/routing warnings built from raw process
  // output, and `meta` is jsonb written BEFORE the outcome — one NUL in a warning
  // string would fail the "ready" write and take the whole deploy down with it.
  // `sanitizeDeploymentMeta`, not the plain scrubber: meta carries
  // `composeServices` (the frozen env a rollback replays), which is an encrypted
  // operational record, not log text. Redacting it wrote `***` into a DSN and
  // broke the restore — see `sanitizeDeploymentMeta`.
  const mergedMeta = sanitizeDeploymentMeta(
    result.metaPatch
      ? { ...((dep.meta as DeploymentMeta | null) ?? {}), ...result.metaPatch }
      : ((dep.meta as DeploymentMeta | null) ?? null),
  );

  // Assign the human-friendly version NOW, on success — not at create. A version
  // is a shipped release: only successful deploys get one, and it's per-commit
  // (redeploying the same commit reuses its number rather than burning a new
  // one). The one-in-flight-per-project index serializes deploys, so the
  // MAX(ready)+1 fallback can't race.
  //
  // The number is COSMETIC: a transient read failure leaves the release
  // unnumbered (drizzle omits an undefined column) rather than tearing down a
  // deploy that worked.
  const version = await readReleaseVersion(project.id, dep.commitSha);

  if (hostedPublication) {
    // A provider may be live even if the database is unavailable. Never retry
    // as status-only, announce success, or release the execution lease without
    // the receipt. The provider executor can reconcile the same publication.
    const patch = sanitizeDeploymentMeta(result.metaPatch);
    try {
      await repos.deployment.recordManagedPublication({
        id: dep.id, projectId: project.id, organizationId: dep.organizationId,
        provider: hostedPublication, url: result.url, version, buildDurationMs: result.durationMs,
        receipt: hostedPublication === "aws" ? patch?.awsPublication : patch?.cloudflarePublication,
        deployWarning: typeof patch?.deployWarning === "string" ? patch.deployWarning : undefined,
      });
    } catch (error) {
      ctx.settled = "reconciling";
      errorDiagnostics.error("platform/engine/modules/deployments/deployment-lifecycle",
        `[deployment-lifecycle] Publication receipt pending for ${dep.id}`, error);
      ctx.logger?.log("Saving the publication receipt failed. OpenShip will verify this release again.", "warn");
      return;
    }
  }
  const outcome = hostedPublication ? { state: "applied", error: null } : await recordOutcome(
    dep.id,
    "ready",
    {
      errorMessage: null, meta: mergedMeta, version, buildDurationMs: result.durationMs,
      ...(result.failureMeta ? {
        errorCode: result.failureMeta.errorCode,
        errorDetails: sanitizeStorableStrings(result.failureMeta.errorDetails),
      } : {}),
    },
    ["meta", "errorDetails"],
  );
  const outcomeError = outcome.error;

  // The row refused the write because it is already cancelled: the user stopped
  // this deploy while it was in the deploy phase, which is not cancellable, so it
  // ran to completion anyway. Everything below publishes a SUCCESS — the active
  // release pointer above all — and none of it may happen for a deployment that
  // was cancelled. cancelBuildSession already tore down what it provisioned and
  // already broadcast `cancelled`, so this returns silently rather than emitting
  // a second terminal event.
  if (outcome.state === "refused") {
    errorDiagnostics.warn("platform/engine/modules/deployments/deployment-lifecycle",
      `[deployment-lifecycle] ${dep.id}: deploy finished after the user cancelled it; ` +
        `leaving the row cancelled and NOT advancing the active release`,
    );
    ctx.settled = "cancelled";
    await finishSession(buildSessionId, "cancelled", result.durationMs ?? null, collectLogs(ctx));
    return;
  }

  // From here the deployment ROW says ready: the outcome is recorded, so
  // nothing below may be allowed to turn it into a failure.
  ctx.settled = "ready";

  // Everything from here down is bookkeeping around an outcome that is already
  // recorded, so each step is best-effort with a loud server-side log. Nothing
  // in this tail may throw: it would skip the terminal SSE event below, and a
  // deploy whose `complete` never arrives sits on "Deploying" forever with
  // nothing ever coming to correct it.
  if (!hostedPublication) await repos.project
    .setActiveDeployment(project.id, dep.id)
    .catch((err) =>
      errorDiagnostics.error("platform/engine/modules/deployments/deployment-lifecycle",
        `[deployment-lifecycle] setActiveDeployment failed project=${project.id} deployment=${dep.id}: ${safeErrorMessage(err)}`, err,
      ),
    );

  // A newer release makes a prior held keep/reject decision moot — mark it
  // superseded so no stale deployment reads as "Action Required". Best-effort.
  await repos.deployment
    .supersedePendingDecisions(project.id, dep.id)
    .catch((err) =>
      errorDiagnostics.warn("platform/engine/modules/deployments/deployment-lifecycle",
        `[deployment-lifecycle] supersedePendingDecisions failed project=${project.id}: ${safeErrorMessage(err)}`, err,
      ),
    );

  // Persist the DURABLE server binding (self-hosted). deployment.meta.serverId is
  // the per-deploy snapshot; project.server_id is the current owner that
  // resolveSnapshotTarget reads FIRST, so a later fresh/partial redeploy stays on
  // the server instead of falling back to "local". Best-effort + idempotent; we
  // never CLEAR it on a local deploy (a wrong-local resolve must not silently
  // unbind) — unbinding happens via explicit retarget or FK ON DELETE SET NULL.
  if (
    mergedMeta?.serverId &&
    mergedMeta.deployTarget !== "cloud" &&
    project.serverId !== mergedMeta.serverId
  ) {
    await repos.project
      .update(project.id, { serverId: mergedMeta.serverId })
      .catch((err) =>
        errorDiagnostics.warn("platform/engine/modules/deployments/deployment-lifecycle",
          `[deployment-lifecycle] persist server binding failed project=${project.id} server=${mergedMeta.serverId}: ${safeErrorMessage(err)}`, err,
        ),
      );
  }

  // Never move traffic for a rejected, cancelled or partially published release.
  // TLS can still be pending until the new records propagate.
  if (mergedMeta?.routingDnsPlan) {
    let warning: string | undefined;
    try {
      if (outcome.state !== "applied" || result.decisionPending || !result.routedHostnames?.length)
        throw new Error("The destination routes could not be confirmed.");
      const { applyDeploymentDns } = await import("./deployment-dns");
      await applyDeploymentDns(dep.organizationId, project.id, dep.id, mergedMeta.routingDnsPlan, result.routedHostnames);
    } catch (error) {
      observeCaughtError(error, "platform/engine/modules/deployments/deployment-lifecycle");
      warning = "DNS setup needs attention. Review the records in Domains & Routes.";
      result.warningMessage = [result.warningMessage, warning].filter(Boolean).join(" ");
      ctx.logger?.log(`${warning} ${safeErrorMessage(error)}\n`, "warn");
    }
    await repos.deployment.finishRoutingDns(dep.id, project.id, dep.organizationId, warning)
      .catch(error => observeCaughtError(error, "platform/engine/modules/deployments/deployment-lifecycle"));
  }

  // Invalidate any cached update_status for this project so subsequent drift checks
  // poll fresh upstream state rather than comparing the newly deployed version
  // against a stale pre-deploy cache entry.
  try {
    await repos.updateStatus.deleteByProject(project.id);
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/deployment-lifecycle");
    // Cache invalidation is best-effort bookkeeping after a successful deploy.
  }
  await finishSession(buildSessionId, "ready", result.durationMs ?? null, collectLogs(ctx));
  sessionManager.updateStatus(dep.id, "ready", {
    ...result.failureMeta,
    ...(hostedPublication && result.url ? { publishedUrl: result.url } : {}),
    // The deploy WORKED whether or not the row took the write, and the terminal
    // event has to go out either way — but say so, because the row the dashboard
    // re-reads on refresh may still say "deploying".
    warningMessage: outcomeError
      ? [
          result.warningMessage,
          `The deploy succeeded but recording it failed (${outcomeError}); the deployment record may be out of date.`,
        ]
          .filter(Boolean)
          .join(" ")
      : result.warningMessage,
    decisionPending: result.decisionPending,
    // Advisory port-check results ride the live `complete` event so the dashboard
    // can raise the "wrong port?" modal immediately; the same data is persisted in
    // meta (above) for re-hydration on refresh.
    portCheck: (mergedMeta as DeploymentMeta | null)?.portCheck ?? undefined,
  });

  notification.emit({
    organizationId: dep.organizationId,
    eventType: "deployment.succeeded",
    resourceType: "deployment",
    resourceId: dep.id,
    payload: {
      projectName: project.name,
      branch: dep.branch,
      commitSha: dep.commitSha,
      url: result.url,
      durationMs: result.durationMs,
    },
  });

  // Audit — async fire-and-forget. actorUserId null; the trigger
  // attribution lives on the original `deployment.created` row.
  // Records BOTH before and after for state transitions so an auditor
  // can see exactly what changed without joining the deployment table.
  audit.recordAsync(
    { organizationId: dep.organizationId, actorUserId: null, source: "system" },
    {
      eventType: "deployment.succeeded",
      resourceType: "deployment",
      resourceId: dep.id,
      before: { status: dep.status },
      after: {
        status: "ready",
        projectId: project.id,
        branch: dep.branch,
        commitSha: dep.commitSha,
        url: result.url,
        durationMs: result.durationMs,
      },
    },
  );

  // Webmail on Openship Cloud, routed on the mail server's own `mail.<domain>`:
  // the mail VPS proxies that hostname to the cloud URL, which can only be
  // registered once the URL exists. Await it so the deployment execution lease
  // brackets this remote route/certificate write; otherwise project deletion
  // could observe a finished worker, remove the route, and have this detached
  // hook recreate it afterwards. The hook catches/logs its own failures and
  // returns immediately for every non-webmail deploy.
  await onWebmailDeployed(project, result.url);
}
