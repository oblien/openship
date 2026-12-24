import { createProjectRouteRegistrar } from "../../../lib/project-route-registration";
import {
  reportCaughtError as observeCaughtError,
  diagnostics as errorDiagnostics,
} from "@repo/core/diagnostics";
import { findActiveDeployment } from "@repo/platform/engine/lib/active-deployment";
import { repos, type Project, type Deployment, type Domain } from "@repo/db";
import { withProjectRuntimeTransition } from "../../../lib/project-runtime-lock";
import { assertDeployVolumePolicy } from "../host-mount-policy";
import { recordRuntimeImageReceipts, runtimeImageTrackingRef } from "../../../lib/runtime-image-receipts";
import { safeErrorMessage, sanitizeProxySettings, normalizeServiceLabel } from "@repo/core";
import { ensureEdgeChallengeReady } from "../../../lib/edge-challenge";
import { repairEdgeVhosts } from "../../../lib/edge-vhost-repair";
import type {
  BuildResult,
  CommandExecutor,
  DeployConfig,
  DeployEnvironment,
  DeployPipelineResult,
  DeploymentResult,
  LogCallback,
  PromptUserFn,
  ResourceConfig,
  RuntimeAdapter,
} from "@repo/adapters";
import {
  type BareRuntime,
  BuildLogger,
  DockerRuntime,
  SwarmRuntime,
  resolveStaticOutputPath,
  ensurePortAvailable,
  isDockerHostPortAvailable,
  allocateHostPort,
  runDeployPipeline,
  ensureEdge,
  loopbackPortInventoryFor,
} from "@repo/adapters";
import { platform } from "../../../lib/platform-config";
import {
  resolveUpstreamUrl,
  resolveRouteStrategy,
  usesHostLoopbackUpstream,
} from "../../../lib/upstream-url";
import { compileProjectRoutingFields } from "../../../lib/project-routing-fields";
import { webhookRouteOptions } from "../../../lib/webhook-route";
import { resolveDeploymentRuntime } from "../../../lib/deployment-runtime";
import { isRealContainerRef } from "../../../lib/container-ref";
import { ensureRoutingReady } from "../../../lib/edge-reconcile";
import { type DeployRouting } from "../build-execution-plan";
import { attachLinkedNetworks } from "../attach-linked-networks";
import { probeDeployedReadiness } from "../readiness-probe";
import { syncProjectToServerManifest } from "../../../lib/openship-manifest-sync";
import { syncManagedEdgeRoutes, edgeUnsyncedWarning } from "../../../lib/managed-edge-proxy";
import { type RuntimeSecrets } from "../../external-secrets/runtime";
import {
  auditRoutedDomainTls,
  buildProjectRouteDomains,
  buildServiceRouteDomains,
  createTrackedSslProvider,
  ensureRouteDomainRecord,
  toRoutedDomainInputs,
  withEnsuredDomainRecord,
} from "../../../lib/routing-domains";
import { resolveEdgeProviderOptions } from "../../../lib/edge-provider-options";
import { pinnedEdgeImage } from "../../../lib/edge-image";
import { rollupDeploymentStatus } from "../service-checks";
import * as sessionManager from "../session-manager";
import {
  onFailure,
  onSuccess,
  onCancelled,
  setDeploymentStatus,
  routeIssuesWarning,
  type LifecycleContext,
} from "../deployment-lifecycle";
import { auditPorts } from "../port-audit.service";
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
} from "../pinned-host-ports";
import type { HostPortTargetIdentity } from "../../../lib/host-port-target";
import { reserveResolvedLoopbackRoutes } from "../observed-host-port-claims";
import { verifyDeployedContainers } from "../stability-audit.service";
import { resolveReadinessGate, runReadinessGate, type ResolvedReadinessGate } from "../readiness-gate";
import {
  auditStaticOutput,
  describeOutputFinding,
  outputFindingIsBroken,
  staticOutputTargets,
} from "../output-audit.service";
import {
  RELEASE_COMMAND_TIMEOUT_MS,
  releasePhaseSkipReason,
  resolveReleaseCommands,
  runReleasePhase,
} from "../release-phase";
import { snapshotToClass } from "../deployment-class";
import { beginDeploymentVerification } from "../deployment-verification";
import { restoreProjectRouting } from "../compose/recover-service-routing";
import { primaryAppWithInfrastructure } from "../compose/project-services";
import { resolveProjectRouteState } from "../../domains/project-route.service";
import { type DeploymentConfigSnapshot } from "../build.service";
import {
  raceDeploymentCancellation,
  deploymentCancellationKeepsProvisioned,
  throwIfDeploymentCancelled,
  DeploymentCancelledError,
} from "../deployment-cancellation";
import { rolloutRoles, type RoleRollout } from "../role-rollout";
import { runtimeRoleRolloutDeps } from "../role-runtime";
import {
  assertRoleInventorySettled,
  beginRoleHandover,
  pendingRoleHandover,
  recoverProjectRoleHandovers,
} from "../role-handover";
import { roleHandoverEnvironment } from "../role-handover-environment";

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
    const { onDeploymentReady } = await import("../rollback/index");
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
  staticServeRuntime: BareRuntime | null;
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
  runtimeSecrets?: RuntimeSecrets;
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
   * `executeRuntimeRelease`'s catch can't see phase locals), so they're collected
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
    auditPublishedPorts: (containerId: string) => ReturnType<typeof auditPorts>;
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

  // Keep the previous release available throughout the Docker startup watch.
  // Cloud publishes its preview URLs first and retains its own recovery path.
  const beforeRouting = readinessGate.stabilization.required && effectiveTarget !== "cloud";
  const log = (message: string, level?: "info" | "warn") => logger.log(`${message}\n`, level ?? "info");
  const stabilize = async (containerId: string, windowMs: number, stage: "before-routing" | "published") => {
    let unverified: string | undefined;
    const [finding] = await verifyDeployedContainers(
      runtime,
      [{ serviceName: project.name || project.slug || "app", containerId }],
      logger,
      { windowMs, onUnverified: (detail) => { unverified = detail; } },
    );
    if (unverified) {
      // Before cutover we can retain the incumbent. After publication a
      // transport failure alone is not evidence that the process crashed.
      if (stage === "before-routing") return unverified;
      onReadinessWarning(unverified);
    }
    if (finding && !finding.verdict.ok) return finding.detail;
    if (beforeRouting && phase.deployRouting.deployMode !== "worker" && finding?.verdict.status === "completed") {
      return "The application exited before it could serve traffic.";
    }
    return null;
  };

  return {
    canOverlap: serve.canOverlap,
    requireSuccessfulRoutes: !!phase.snapshot.uploadedArtifact ||
      (effectiveTarget === "cloud" && phase.deployRouting.deployMode === "static-file-serve"),
    healthCheck: !beforeRouting && !readinessGate.probe.enabled
      ? undefined
      : (containerId, cfg) =>
          runReadinessGate({
            gate: readinessGate,
            stabilize: beforeRouting ? (windowMs) => stabilize(containerId, windowMs, "before-routing") : undefined,
            // Non-local probes must support the target's transport. Static-output
            // checks always do; running-process checks support Server targets.
            probe:
              serve.readiness && (effectiveTarget === "local" || serve.readinessWorksRemotely)
                ? () => serve.readiness!(containerId, cfg)
                : undefined,
            probeSkippedReason: serve.readiness
              ? `Readiness: skipped — dialing the app's port only works for a local ` +
                `target (this deploy targets "${effectiveTarget}").`
              : undefined,
            onWarn: onReadinessWarning,
            log,
          }),
    verifyPublished: async (containerId, _cfg, urls) => {
      await beginDeploymentVerification(phase.dep, logger, urls);
      if (beforeRouting) {
        // An inconclusive port check can mean Docker lost the process during
        // publication. Inspect it while the previous release is still retained.
        const checks = await deps.auditPublishedPorts(containerId);
        if (checks.some(check => !check.checked)) {
          const failure = await stabilize(containerId, 0, "published");
          if (failure) throw new Error(failure);
        }
        return;
      }
      // Any optional port probe already ran in healthCheck.
      await runReadinessGate({
        gate: readinessGate,
        stabilize: (windowMs) => stabilize(containerId, windowMs, "published"),
        onWarn: onReadinessWarning,
        log,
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
  const { staticServeRuntime } = phase;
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

  // Workers and private containers also need a watch even without a public port.
  const published = !!snapshot.uploadedArtifact;
  const readinessGate = resolveReadinessGate(project.readiness, {
    runtime, cloudHosted: phase.effectiveTarget === "cloud", staticFiles: isStaticFileServe,
    requireHttp: published,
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
        // Uploaded applications reserve a separate loopback port. Other
        // pinned deployments still need the previous bind released first.
        canOverlap: (!usesHostLoopback || published) && !runtime.supports("retainedServiceCutover"),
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
            if (readinessGate.probe.required) return "Cannot verify the published application: " + verdict.skipped;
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
              // Artifact candidates need a distinct bind until the health gate
              // and route swap succeed. Existing claim cleanup reconciles both
              // ports against the surviving routes on success or failure.
              ...(published && prevDep?.containerId ? {
                reuseOccupiedPreferred: false,
                additionalAvoid: [...claims.map(claim => claim.port), ...(project.hostPort ? [project.hostPort] : [])],
              } : {}),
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

  if (published && (runtime.name !== "docker" || !serve.canOverlap ||
      (phase.effectiveTarget !== "local" && !serve.readinessWorksRemotely)))
    throw new Error("Uploaded applications require Docker with overlapping releases and readiness checks.");
  const prevDep = await findActiveDeployment(project);
  deployConfig.previousDeploymentId = prevDep?.id;

  // Resolve the previous deployment + its runtime so we can deactivate it cleanly.
  // A DISTINCT platform from this deploy's, so on a remote server it binds its own
  // bridge. Registered rather than released here: `deployEnv` closes over it to
  // deactivate/destroy the old containers, so it has to outlive this line — and the
  // `=== runtime` fallback must never be disposed, since that IS the live deploy's
  // transport (the Set dedupes it away).
  const move = snapshot.dockerMigration;
  const previousRuntime = prevDep?.containerId
    ? await resolveDeploymentRuntime(prevDep)
        .then((r) => r.runtime)
        .catch((diagnosticFailure) => {
          if (move) throw diagnosticFailure;
          observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-pipeline");
          return runtime;
        })
    : runtime;
  if (previousRuntime !== runtime) phase.transports.add(previousRuntime);
  if (move && (!(previousRuntime instanceof DockerRuntime) || previousRuntime.name !== "docker" ||
      prevDep?.id !== move.deploymentId || prevDep.containerId !== move.containerId))
    throw new Error("The previous Docker container cannot be verified.");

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

  // The port auditor owns filtering and deduplication. Read each container
  // once, whether the result is needed at publication or only for metadata.
  const ports = deployConfig.publicEndpoints?.length
    ? deployConfig.publicEndpoints.map(({ port }) => port ?? deployConfig.port)
    : [deployConfig.port];
  let publishedPorts: ReturnType<typeof auditPorts> | undefined;
  const auditPublishedPorts = (id: string) => {
    if (isStaticFileServe || isWorker) return Promise.resolve([]);
    publishedPorts ??= auditPorts(runtime, id, ports, logger);
    return publishedPorts;
  };

  // Runtime deploy environment (preflight + activate + deactivate + resolvers).
  let deployEnv = buildDeployEnvironment(phase, {
    serve,
    previousRuntime,
    plannedDomains,
    readinessGate,
    auditPublishedPorts,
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
  const routedHostnames: string[] = [];
  if (move) {
    if (domainClaimWarnings.length || obsoleteProjectDomains.length || !routableDomains.length || !usesManagedRouting)
      throw new Error("Confirm the application's existing OpenShip routes before moving it.");
    // Docker's old container and the Swarm gateway can coexist. Keep the
    // original running until health, every route and the database agree.
    deployEnv.canOverlap = true;
    deployEnv.requireSuccessfulRoutes = true;
    const restore = deployEnv.restorePublishedRoutes!;
    deployEnv.restorePublishedRoutes = async () => {
      // A lost database acknowledgement leaves the live target uncertain.
      // Keep both releases unless we can still prove Docker owns the routes.
      const live = await repos.project.findById(project.id);
      if (live?.activeDeploymentId !== move.deploymentId || live.serverId !== move.serverId || live.clusterId)
        throw new Error("Cannot confirm the previous Docker target. Check both releases before cleanup.");
      await restore();
    };
    deployEnv.commitVerified = async (containerId, url) => {
      try {
        await completeRelease({ status: "ready", containerId, url });
      } catch (error) {
        // The transaction may have committed even if its response was lost.
        if (ctx.settled !== "ready") {
          const live = await repos.project.findById(project.id);
          if (live?.activeDeploymentId !== dep.id || live.clusterId !== move.clusterId) throw error;
          ctx.settled = "ready";
        }
        observeCaughtError(error, "platform/engine/modules/deployments/runtime-release/deploy");
        logger.log("Swarm is live. Check the deployment log for incomplete follow-up work.\n", "warn");
      }
    };
  }
  const deployResult: DeployPipelineResult = roleFailure ?? await runDeployPipeline(
    deployEnv,
    {
      config: deployConfig,
      previousContainerId: prevDep?.containerId ?? undefined,
      domains: toRoutedDomainInputs(routableDomains, domainByHostname),
      routing: createProjectRouteRegistrar(project, routing, hostname => routedHostnames.push(hostname)),
      ssl: deploySsl,
      routeOptions: {
        ...webhookRouteOptions(project.webhookDomain, phase.hostPortTarget),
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

  if (!move) await completeRelease(deployResult, hostPortClaimWarning, roleRetirementWarning);

  // Use identical audits, image receipts and release bookkeeping for both paths.
  // Only a migration must commit before the previous runtime is retired.
  async function completeRelease(
    deployResult: DeployPipelineResult,
    hostPortClaimWarning?: string,
    roleRetirementWarning?: string | null,
  ) {
    // Host Docker already audited before retiring the previous release.
    const portCheck = deployResult.containerId ? await auditPublishedPorts(deployResult.containerId) : [];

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
    if (move && (warningMessage || routableDomains.some(route => !routedHostnames.includes(route.hostname))))
      throw new Error(warningMessage || "Could not verify every application route on Swarm.");
    if (warningMessage) {
      logger.log(`Deployment completed with warnings: ${warningMessage}\n`, "warn");
    }

    throwIfDeploymentCancelled(phase.cancellationSignal);
    if (phase.primaryApp) {
      const { recordPrimaryAppService } = await import("../primary-app-infrastructure");
      await recordPrimaryAppService(phase, deployResult.containerId!);
    }
    await onSuccess(ctx, {
      routedHostnames: !routeIssues.length && !postSync.warningMessage && !readinessWarnings.length && !outputBroken.length
        ? routedHostnames
        : [],
      containerId: deployResult.containerId!,
      url: deployResult.url,
      durationMs: buildResult.durationMs,
      ...(warningMessage ? { warningMessage } : {}),
      ...(Object.keys(metaPatch).length > 0 ? { metaPatch } : {}),
    });
  }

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

/** Publish a prepared runtime artifact under the existing cutover and cancellation locks. */
export async function publishRuntimeRelease(phase: DeployPhaseInputs): Promise<void> {
  const { ctx, project, dep, snapshot, primaryApp, runtime, buildResult, logger,
    cancellationSignal, hostPortTargetLockHeld, deployRouting: servedRouting } = phase;
  if (hostPortTargetLockHeld && !phase.hostPortTarget) {
    throw new Error("Cannot allocate a routed host port without a physical target identity");
  }
  const deployConfig = createServerDeployConfig(phase);
  if (snapshot.roleConfiguration) {
    if (!(runtime instanceof DockerRuntime) || !runtime.supports("roles"))
      throw new Error("Runtime role configuration requires a single-app Docker deployment");
    const roleRuntime = runtime;
    const configure = async () => {
      if (primaryApp && (await repos.project.findById(project.id))?.activeDeploymentId !== snapshot.roleConfiguration!.sourceDeploymentId)
        throw new Error("The active app changed. Retry this infrastructure or role configuration.");
      if (primaryApp) {
        const { prepareAttachedInfrastructure, carryAttachedInfrastructure } = await import("../primary-app-infrastructure");
        if (snapshot.targetServiceIds?.length) await prepareAttachedInfrastructure(phase);
        else await carryAttachedInfrastructure(phase);
      }
      const { runRoleConfigurationRollout } = await import("../role-configuration-rollout");
      await runRoleConfigurationRollout({ project, dep, runtime: roleRuntime, config: deployConfig, logger, signal: cancellationSignal,
        beforeStart: containerId => attachLinkedNetworks(project.id, roleRuntime, (message, level) => logger.log(`${message}\n`, level), dep.id, [containerId]),
        publish: async (containerId, warningMessage) => {
          if (primaryApp) {
            const { recordPrimaryAppService } = await import("../primary-app-infrastructure");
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
      const { prepareAttachedInfrastructure } = await import("../primary-app-infrastructure");
      await prepareAttachedInfrastructure(phase);
      throwIfDeploymentCancelled(cancellationSignal);
    }
    if (runtime.prepareDeployment && servedRouting.deployMode !== "static-file-serve") {
      const previous = await findActiveDeployment(project);
      deployConfig.previousContainerId = snapshot.dockerMigration ? undefined : previous?.containerId ?? undefined;
      await runtime.prepareDeployment(deployConfig);
      // Preparation pulls the exact registry digest on the manager. Publishing
      // a local build alone need not leave a Docker alias for that digest.
      if (snapshot.dockerMigration && runtime instanceof SwarmRuntime)
        await runtime.inspectDockerSource(snapshot.dockerMigration, buildResult.imageRef!);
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
  const move = snapshot.dockerMigration;
  if (move) {
    return withProjectRuntimeTransition(project.id, async () => {
      throwIfDeploymentCancelled(cancellationSignal);
      const live = await repos.project.findById(project.id);
      if (!live || live.deletionInProgress || live.activeDeploymentId !== move.deploymentId ||
          live.updatedAt.toISOString() !== move.expectedUpdatedAt || live.serverId !== move.serverId ||
          !(runtime instanceof SwarmRuntime) || !buildResult.imageRef ||
          (await repos.service.listByProject(project.id)).some(service => service.enabled) ||
          (await repos.service.listByDeployment(move.deploymentId)).some(row => row.containerId && row.containerId !== move.containerId))
        throw new Error("The application changed. Review the migration again.");
      await activate();
    }, cancellationSignal);
  }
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
}
