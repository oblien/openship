/**
 * Shared deploy pipeline. The pipeline defines the SEQUENCE; each runtime
 * provides a DeployEnvironment that implements the steps. Composed in the
 * service layer from existing runtime + routing adapter methods.
 *
 *   - preflight:        (optional) validate prerequisites before committing
 *   - activate:         runtime.deploy()  → start container/workload/process
 *   - healthCheck:      (optional, deferred) readiness gate for the new one
 *   - resolveTargetUrl: runtime.getContainerIp() → internal URL for routing
 *   - routing:          routing.registerRoute()   → reverse-proxy config
 *   - verifyPublished:  (optional) observe startup while published links are live
 *   - deactivate:       runtime.stop()/destroy()  → stop the PREVIOUS one
 *
 * The order of activate vs deactivate depends on env.canOverlap:
 *   - OVERLAP (docker/cloud): activate new → health-gate → route → verify → deactivate
 *     old LAST. Old serves until traffic is repointed (zero-downtime) and a
 *     failure before the repoint leaves it untouched (auto-revert).
 *   - NON-OVERLAP (fixed port): stop old (RETAINING it) → activate new → health →
 *     route → retire the old one, and on failure reactivatePrevious to restore it.
 *     Note this is NOT bare-only: Docker lands here too whenever the project's
 *     routeStrategy is loopback-port (the default), since a pinned host port can't
 *     be double-bound. Retaining rather than destroying is what makes the revert
 *     real for both — see deactivateRetaining.
 *
 * Cloud:       activate handles expose (URL returned), no resolveTargetUrl.
 * Self-hosted: activate creates container, resolveTargetUrl + routing wire Nginx.
 */

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import type { DeployConfig, LogCallback, RouteConfig, SslResult } from "../types";
import type { PromptPayload } from "@repo/core";
import type { BuildLogger } from "./build-pipeline";
import { DeployError, safeErrorMessage, withTimeout } from "@repo/core";
import {
  registerResolvedRoutes,
  type RouteRegistrationOptions,
  type RoutedDomainInput,
} from "./route-registration";

/** Raised internally when the outer deployment worker was cancelled. */
export class DeployCancelledError extends Error {
  constructor(message = "Deployment cancelled") {
    super(message);
    this.name = "DeployCancelledError";
  }
}

function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DeployCancelledError();
}

function delayWithCancellation(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DeployCancelledError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new DeployCancelledError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// ─── Prompt callback ────────────────────────────────────────────────────────

/**
 * Callback that pauses the pipeline and asks the user for a decision.
 * Returns the action string chosen by the user.
 */
export type { PromptPayload } from "@repo/core";

export type PromptUserFn = (prompt: PromptPayload) => Promise<string>;

// ─── Deploy environment abstraction ─────────────────────────────────────────

export interface DeployEnvironment {
  /** Exported static hosting is the workload: publication must succeed before retiring the old release. */
  requireSuccessfulRoutes?: boolean;
  /** Final cancellable boundary. A rejected commit restores routes before teardown. */
  commitVerified?(containerId: string, url?: string): Promise<void>;
  /**
   * Optional pre-deploy validation - fail fast before committing resources.
   *
   * Receives `promptUser` so it can pause the pipeline and ask the user
   * for a decision (e.g. "port is occupied - free it or abort?").
   *
   * Throw to abort with a descriptive error message.
   */
  preflight?(config: DeployConfig, promptUser: PromptUserFn): Promise<void>;

  /** Spin up the new deployment (container / workload / process). */
  activate(config: DeployConfig, onLog: LogCallback): Promise<{ containerId: string; url?: string }>;

  /** Destroy a previous deployment (release slug, domain, resources). */
  deactivate(containerId: string): Promise<void>;

  /**
   * Stop the previous deployment while keeping it RESTORABLE — the non-overlap
   * path's pre-stop, where the old workload must release a fixed port before the
   * new one can bind but must also survive a failed health gate.
   *
   * Paired with `reactivatePrevious` (failure → bring it back) and
   * `retireRetainedPrevious` (success → discard it). Omit and the pipeline falls
   * back to `deactivate`, which for a container runtime force-removes: there is
   * then nothing to revert to, so a failed gate loses the old deployment AND the
   * new one (the caller reaps a failed deploy's container). That was the behaviour
   * before this seam existed.
   */
  deactivateRetaining?(containerId: string): Promise<void>;

  /**
   * Discard a deployment that `deactivateRetaining` stopped, once the new one has
   * succeeded. Only called for a container actually retained by this run.
   */
  retireRetainedPrevious?(containerId: string): Promise<void>;

  /**
   * Stop the workload THIS run activated, before reverting to the previous one.
   *
   * Required for a non-overlap revert to actually work: non-overlap exists because
   * old and new contend for one fixed port, so while the failed new deployment is
   * still running it holds that port and restarting the old one fails ("port is
   * already allocated"). The caller reaps the failed container, but only after the
   * pipeline returns — too late to matter here.
   */
  stopActivated?(containerId: string): Promise<void>;

  /**
   * Can the NEW deployment run SIMULTANEOUSLY with the previous one?
   *
   * true  (docker/cloud — unique container name + own host port / isolated
   *        workspace): the pipeline starts → health-gates → routes the new
   *        deployment BEFORE stopping the old one. A failure anywhere before
   *        the route swap leaves the old one untouched and still serving =
   *        zero-downtime on the happy path + zero-impact auto-revert.
   * false (bare — fixed host port): the old process must be stopped before the
   *        new one can bind, so the pipeline keeps the legacy stop-first order
   *        and, on failure, calls reactivatePrevious to bring the old one back.
   *
   * Defaults to falsey (stop-first) — backward-compatible for static/compose.
   */
  canOverlap?: boolean;

  /**
   * Optional readiness gate for the just-activated deployment. Throw to mark
   * the deploy failed — in the overlap path this auto-reverts to the old
   * deployment (it was never touched).
   *
   * Explicit readiness requirements belong here. A longer startup observation
   * can use verifyPublished while retaining the previous release for recovery.
   */
  healthCheck?(containerId: string, config: DeployConfig): Promise<void>;

  /** Final startup observation after publication, before retiring the previous release. */
  verifyPublished?(containerId: string, config: DeployConfig, urls: string[]): Promise<void>;
  /** Restore the incumbent's routing if final verification fails after publication. */
  restorePublishedRoutes?(): Promise<void>;

  /** Activation, its health gate and route-target validation succeeded. Publication may continue
   * while independent services and startup dependents become runnable. */
  onRuntimeReady?(containerId: string): void;

  /**
   * Restart a previously-STOPPED deployment — the non-overlap (bare) auto-revert
   * path. Only meaningful when deactivate() merely stopped the old deployment
   * (keeping its artifact on disk) so it can be started again. Omit for runtimes
   * that destroy on deactivate or run old+new concurrently (overlap never stops
   * the old one before success, so there is nothing to restore).
   */
  reactivatePrevious?(previousContainerId: string): Promise<void>;

  /**
   * Resolve the internal target URL for reverse-proxy routing.
   *
   * Return null if the container has no routable IP (e.g. not ready yet).
   * Omit entirely when routing is handled by activate() (cloud expose).
   */
  resolveTargetUrl?(containerId: string, port: number): Promise<string | null>;

  /** Resolve a route target directly for proxy or static-file routing. */
  resolveRoute?(containerId: string, config: DeployConfig): Promise<Omit<RouteConfig, "domain" | "tls"> | null>;
}

// ─── Routing abstraction (subset of RoutingProvider) ────────────────────────

export interface DeployRouting {
  registerRoute(route: RouteConfig): Promise<void>;
}

export interface DeploySsl {
  provisionCert(domain: string): Promise<SslResult>;
}

// ─── Pipeline input / output ────────────────────────────────────────────────

export interface DeployPipelineInput {
  config: DeployConfig;
  /** Container ID of the currently-active deployment (undefined on first deploy). */
  previousContainerId?: string;
  /**
   * Whether this run should stop the previous deployment. Defaults to true.
   * Set false when the caller's post-deploy step will stop+RETAIN the old one
   * itself — e.g. snapshot rollback, where archivePreviousDeployment archives
   * the artifact. previousContainerId stays accurate either way; this only
   * controls whether the pipeline calls deactivate.
   */
  deactivatePrevious?: boolean;
  /**
   * Ceiling on each best-effort teardown call (stop / retain / retire) of the
   * PREVIOUS deployment. Defaults to {@link TEARDOWN_TIMEOUT_MS}. Exposed so tests
   * can use a small value; 0 disables the bound (never do that in production —
   * see the constant's note).
   */
  teardownTimeoutMs?: number;
  /** Verified domains that need routing. */
  domains: RoutedDomainInput[];
  /** Routing provider - omit when routing is handled by the runtime (cloud). */
  routing?: DeployRouting;
  /** SSL provider - used when a domain needs cert provisioning/checks. */
  ssl?: DeploySsl;
  /** Options for webhook proxy injection during route registration. */
  routeOptions?: RouteRegistrationOptions;
  /** Callback to pause and prompt the user - required for interactive preflight. */
  promptUser?: PromptUserFn;
  /** Outer deployment cancellation. Checked at every mutating boundary. */
  signal?: AbortSignal;
  /** Record-only teardown: stop the worker but leave runtime resources exactly
   * as they are, including a newly activated workload and retained predecessor. */
  keepProvisionedOnCancel?: boolean;
}

export interface DeployPipelineResult {
  status: "ready" | "failed" | "cancelled";
  containerId?: string;
  url?: string;
  error?: string;
  /** Machine-readable error code (e.g. PORT_IN_USE) for UI-driven recovery. */
  errorCode?: string;
  /** Structured details about the error (e.g. { port, pid, command }). */
  errorDetails?: Record<string, unknown>;
  /**
   * Per-domain routing failures on an OTHERWISE-SUCCESSFUL deploy (status
   * "ready"). Domains are optional and routes register after the container is
   * up + healthy, so a routing failure never flips status to "failed" — it's
   * collected here. Callers surface it as a project "routing action required"
   * warning (and clear it on a retry / next clean deploy). Empty/undefined = all
   * routes registered.
   */
  routeWarnings?: string[];
  /** Routing recovery was inconclusive; retain the candidate and its resource claims. */
  preserveActivated?: boolean;
}

/**
 * Hard ceiling on ONE best-effort teardown call against the previous deployment.
 *
 * These calls reach a container runtime over a transport that can half-open: a
 * local Docker socket configures NO request timeout at all (contrast SSH's 600 s
 * and TCP's 30 s in docker-transport.ts), and `destroy()` is an `inspect` +
 * force-`remove` pair, either of which the daemon can accept and then never
 * answer — a force-remove blocks while the container's main process is
 * unkillable, an `inspect` can wedge on daemon-side state. A `.catch()` covers a
 * REJECTION; it does nothing for a promise that never settles.
 *
 * That is openship#629: the overlap path stops the old deployment LAST, so an
 * unbounded await there parked the whole deploy in `deploying` forever — routes
 * and TLS already swapped to the new container, but `activeDeploymentId`, the
 * release version, and the terminal SSE event all sit downstream of the return
 * and never happened. Worse, the row keeps the project's one in-flight slot
 * (a partial unique index), so no redeploy and no rollback could run either.
 *
 * 30 s matches the ceilings the API already puts on the SAME `runtime.destroy()`
 * call elsewhere (project cleanup 30 s, service teardown 20 s, docker inspect 10 s).
 *
 * Note `withTimeout` races — it does NOT cancel the underlying request. Exceeding
 * the bound means we stop WAITING; the request stays pending until its transport
 * dies. That is the right trade for a janitorial step and the reason this bound is
 * only applied to best-effort teardown, never to `activate` (whose result the
 * deploy genuinely depends on).
 */
const TEARDOWN_TIMEOUT_MS = 30_000;

// ─── Pipeline ────────────────────────────────────────────────────────────────

/**
 * Run the deploy pipeline. Order depends on env.canOverlap (see file header):
 *   overlap     → activate → health-gate → route → verify → deactivate old (last)
 *   non-overlap → stop old → activate → health-gate → route → verify → retire old
 *
 * Called by the service layer after a successful build. The service composes
 * the DeployEnvironment from the RuntimeAdapter's existing methods.
 *
 * Step events ("deploy" running/completed/failed) are owned by this pipeline,
 * just as build-pipeline owns clone/install/build events.
 */
export async function runDeployPipeline(
  env: DeployEnvironment,
  input: DeployPipelineInput,
  logger: BuildLogger,
): Promise<DeployPipelineResult> {
  const {
    config,
    previousContainerId,
    domains,
    routing,
    ssl,
    routeOptions,
    promptUser,
    signal,
  } = input;
  const overlap = env.canOverlap === true;
  const teardownTimeoutMs = input.teardownTimeoutMs ?? TEARDOWN_TIMEOUT_MS;

  /**
   * Run one best-effort teardown call under a ceiling, downgrading BOTH a
   * rejection and a timeout to a warning. Every teardown of the previous
   * deployment goes through here so none of them can strand the deploy — the
   * new container is already live, healthy and routed by the time these run,
   * so failing the deploy over a janitorial step would take a working release
   * down and repoint traffic at the older one.
   */
  const bestEffortTeardown = async (what: string, run: () => Promise<void>): Promise<void> => {
    try {
      await withTimeout(
        run(),
        teardownTimeoutMs,
        `timed out after ${teardownTimeoutMs}ms (the container runtime never answered)`,
      );
    } catch (err) {
      observeCaughtError(err, "adapters/runtime/deploy-pipeline");
      logger.log(`Warning: ${what}: ${safeErrorMessage(err)}\n`, "warn");
    }
  };

  // Track the container we activate so a failure DURING/AFTER routing can
  // report it back to the caller for cleanup — a started-but-unrouted
  // container must not orphan.
  let activatedContainerId: string | undefined;
  let publicationAttempted = false;
  let verifying = false;
  let preserveActivated = false;

  // Set when the non-overlap pre-stop merely STOPPED the old deployment instead of
  // destroying it. Two consumers: the failure path starts it again, and the success
  // path retires it. Left undefined when nothing was retained, so neither fires.
  let retainedPreviousId: string | undefined;

  // Stop the previous deployment — best-effort, never aborts the deploy.
  // Skipped when the caller opts out (deactivatePrevious === false): the old
  // one keeps serving until the caller's own post-deploy step stops+retains it.
  const deactivatePrevious = async () => {
    if (!previousContainerId || input.deactivatePrevious === false) return;
    logger.log("Stopping previous deployment…\n");
    await bestEffortTeardown("failed to stop previous deployment", () =>
      env.deactivate(previousContainerId),
    );
  };

  /**
   * The non-overlap pre-stop. Prefers the RETAINING variant so a failure later in
   * this run can restore the old deployment; falls back to the destructive
   * `deactivate` for an environment that doesn't implement it.
   */
  const stopPreviousRetaining = async () => {
    if (!previousContainerId || input.deactivatePrevious === false) return;
    if (!env.deactivateRetaining) {
      await deactivatePrevious();
      return;
    }
    logger.log("Stopping previous deployment (kept restorable until this one is healthy)…\n");
    let stopped = false;
    await bestEffortTeardown("failed to stop previous deployment", async () => {
      await env.deactivateRetaining!(previousContainerId);
      stopped = true;
    });
    // Only claim the retention when the stop actually landed. Recording it after a
    // timeout would tell the failure path to "restore" a deployment that was never
    // stopped, and the success path to retire one we may not own.
    if (stopped) retainedPreviousId = previousContainerId;
  };

  /** Discard the retained previous deployment once the new one is live. */
  const retireRetainedPrevious = async () => {
    if (!retainedPreviousId || !env.retireRetainedPrevious) return;
    await bestEffortTeardown("failed to clean up the previous deployment", () =>
      env.retireRetainedPrevious!(retainedPreviousId!),
    );
  };

  try {
    throwIfCancelled(signal);
    logger.step("deploy", "running", "Deploying...");

    // ── Pre-deploy validation ────────────────────────────────────────
    if (env.preflight) {
      const noopPrompt: PromptUserFn = async () => "abort";
      await env.preflight(config, promptUser ?? noopPrompt);
      throwIfCancelled(signal);
    }

    // ── Non-overlap only: stop OLD first (it holds the fixed port) ─────
    // The new process can't bind until the old one releases the port, so
    // there's an unavoidable downtime window here. Overlap runtimes skip
    // this entirely — the old deployment keeps serving until the route swap.
    if (!overlap && previousContainerId) {
      await stopPreviousRetaining();
      // Give the OS a moment to release the port / socket.
      await delayWithCancellation(1000, signal);
    }

    // ── Activate the new deployment ──────────────────────────────────
    throwIfCancelled(signal);
    const onLog: LogCallback = (entry) => logger.callback(entry);
    const { containerId, url } = await env.activate(config, onLog);
    activatedContainerId = containerId;
    throwIfCancelled(signal);

    if (!containerId) {
      throw new Error("Deploy completed but no container was created");
    }

    // ── Health gate (deferred seam — no-op until a runtime implements it) ─
    // Runs BEFORE routes are repointed, so an unhealthy new deployment throws
    // here and the overlap path auto-reverts to the still-running old one.
    if (env.healthCheck) {
      await env.healthCheck(containerId, config);
      throwIfCancelled(signal);
    }

    // ── Register routes (repoint traffic to the new deployment) ───────
    const routeTarget = env.resolveRoute
      ? await env.resolveRoute(containerId, config)
      : env.resolveTargetUrl
        ? await env.resolveTargetUrl(containerId, config.port).then((targetUrl) => targetUrl ? { targetUrl } : null)
        : null;
    throwIfCancelled(signal);
    const routeTargetsByPort = env.resolveTargetUrl
      ? new Map<number, Omit<RouteConfig, "domain" | "tls">>()
      : undefined;

    if (env.resolveTargetUrl && routeTargetsByPort) {
      const uniquePorts = Array.from(
        new Set(domains.map((domain) => domain.targetPort ?? config.port)),
      );

      for (const port of uniquePorts) {
        throwIfCancelled(signal);
        if (port === config.port && routeTarget) {
          routeTargetsByPort.set(port, routeTarget);
          continue;
        }

        const targetUrl = await env.resolveTargetUrl(containerId, port);
        if (targetUrl) {
          routeTargetsByPort.set(port, { targetUrl });
        }
      }
    }

    throwIfCancelled(signal);
    env.onRuntimeReady?.(containerId);

    // Best-effort: returns per-domain warnings instead of throwing. A routing
    // failure here must NOT fail the deploy — the container is already up + healthy.
    publicationAttempted = true;
    const routeWarnings = await registerResolvedRoutes(
      logger,
      routing,
      ssl,
      domains,
      routeTarget,
      routeTargetsByPort,
      routeOptions,
    );
    if (env.requireSuccessfulRoutes && routeWarnings.length) {
      throw new Error(`Route publication failed: ${routeWarnings.join("; ")}`);
    }
    throwIfCancelled(signal);

    if (env.verifyPublished) {
      verifying = true;
      logger.step("deploy", "completed", "Application started and routes configured");
      // A route warning may mean the old destination is still serving. Do not
      // advertise any URL as the new release when publication is uncertain.
      const urls = routeWarnings.length || !routing || !routeTarget ? [] : domains
        .filter(domain => !domain.hostname.includes("*"))
        .map(domain => `${domain.tls ? "https" : "http"}://${domain.hostname}`);
      if (!routeWarnings.length && url) urls.push(url);
      await env.verifyPublished(containerId, config, [...new Set(urls)]);
      throwIfCancelled(signal);
      logger.step("verify", "completed", "Startup verification finished");
    }

    // After committing, cancellation must not unwind an already-live release.
    if (env.commitVerified) await env.commitVerified(containerId, url);

    // ── Overlap only: now the new one is healthy + routed, stop OLD LAST ─
    // Best-effort, and a no-op when the caller set deactivatePrevious=false
    // (snapshot rollback — archivePreviousDeployment stops+retains it instead).
    if (overlap) {
      await deactivatePrevious();
    }

    // Non-overlap: the old deployment was stopped-and-kept in case this run failed.
    // It didn't, so discard it now. No-op when nothing was retained.
    await retireRetainedPrevious();

    if (!verifying) logger.step("deploy", "completed", "Deployed successfully");

    return {
      status: "ready",
      containerId,
      url,
      ...(routeWarnings.length ? { routeWarnings } : {}),
    };
  } catch (err) {
    observeCaughtError(err, "adapters/runtime/deploy-pipeline");
    const msg = safeErrorMessage(err);
    const errorCode = err instanceof DeployError ? err.code : undefined;
    const errorDetails = err instanceof DeployError ? err.details : undefined;
    const cancelled = signal?.aborted || err instanceof DeployCancelledError;
    if (cancelled) {
      logger.step(verifying ? "verify" : "deploy", "failed", "Deployment cancelled");
      logger.log(
        "Deployment cancelled while it was unwinding; the previous release was preserved.\n",
        "warn",
      );
    } else {
      logger.step(verifying ? "verify" : "deploy", "failed", `Deploy failed: ${msg}`);
      logger.log(`\x1b[1;31mDeploy failed: ${msg}\x1b[0m\n`, "error");
    }

    // Non-overlap auto-revert: the old deployment was stopped before the new one
    // started, so on failure start it again (best-effort — the pre-stop RETAINS it
    // for exactly this). Overlap runtimes never stopped the old one pre-success, so
    // there is nothing to restore. Without this a failed health gate left the
    // project with no running deployment at all, since the caller also reaps the
    // failed deploy's own container.
    if (
      !overlap &&
      previousContainerId &&
      env.reactivatePrevious &&
      !(cancelled && input.keepProvisionedOnCancel)
    ) {
      try {
        logger.log("Deploy failed — restarting the previous deployment…\n", "warn");
        // Free the contended port FIRST. The failed deployment is still running
        // (a health-gate failure means it started fine, it just never answered),
        // and non-overlap exists precisely because both bind the same fixed port —
        // so restarting the old one while the new one holds it fails outright.
        // Bounded for the same reason as the success-path teardown: an unbounded
        // await here would park the deployment in `deploying` instead of letting it
        // reach `failed`, which is #629 wearing the failure path's clothes.
        if (activatedContainerId && env.stopActivated) {
          await bestEffortTeardown("couldn't stop the failed deployment before reverting", () =>
            env.stopActivated!(activatedContainerId!),
          );
        }
        await withTimeout(
          env.reactivatePrevious(previousContainerId),
          teardownTimeoutMs,
          `timed out after ${teardownTimeoutMs}ms restarting the previous deployment`,
        );
      } catch (revertErr) {
        observeCaughtError(revertErr, "adapters/runtime/deploy-pipeline");
        logger.log(
          `Warning: failed to restart previous deployment: ${safeErrorMessage(revertErr)}\n`,
          "warn",
        );
      }
    }

    if (publicationAttempted && env.restorePublishedRoutes &&
        !(cancelled && input.keepProvisionedOnCancel)) {
      try {
        await env.restorePublishedRoutes();
      } catch (restoreError) {
        preserveActivated = true;
        observeCaughtError(restoreError, "adapters/runtime/deploy-pipeline");
        logger.log(`Previous routing could not be fully restored; both releases were retained: ${safeErrorMessage(restoreError)}\n`, "warn");
      }
    }

    return {
      status: cancelled ? "cancelled" : "failed",
      ...(cancelled ? { error: "Deployment cancelled" } : { error: msg, errorCode, errorDetails }),
      containerId: activatedContainerId,
      ...(preserveActivated ? { preserveActivated: true } : {}),
    };
  }
}
