import { assertArtifactTarget } from "../uploaded-source";
import { envForPhase } from "@repo/core";
import type { ReleaseExecution } from "../release-executor";
import { prepareRuntimeArtifact, type buildOnRuntime } from "./build";
import { finalizeComposeDeploy, type publishRuntimeRelease, type DeployPhaseInputs } from "./deploy";
import {
  reportCaughtError as observeCaughtError,
  diagnostics as errorDiagnostics,
} from "@repo/core/diagnostics";
import { repos, type Project } from "@repo/db";
import { deploymentResourceFailure } from "../resource-failure";
import { DEFAULT_GIT_PROVIDER, BUILD_ENV_VARS, AppError, DeployError, safeErrorMessage } from "@repo/core";
import type { CommandExecutor, LogEntry, ResourceConfig, RuntimeAdapter } from "@repo/adapters";
import {
  assertLinuxDockerPlatform,
  BareRuntime,
  CloudDockerRuntime,
  BuildLogger,
  DockerRuntime,
  sharedMountExecutor,
  isMultiServiceRuntime,
} from "@repo/adapters";
import { platform } from "../../../lib/platform-config";
import { cloudDockerNeedsBuild, ensureCloudDockerWorkspace } from "../../../lib/cloud-docker-workspace";
import { assertCloudDeploymentLimits } from "../../../lib/plan-guard";
import { cloudCapacityFailure } from "../../../lib/cloud-capacity";
import { resolveRouteStrategy, usesHostLoopbackUpstream } from "../../../lib/upstream-url";
import { env } from "../../../config/index";
import {
  createStaticFileRuntime,
  disposeRuntime,
  resolveDeploymentPlatform,
  resolveEffectiveTarget,
  hostChannelDeployNotice,
} from "../../../lib/deployment-runtime";
import {
  needsRunningApplication,
  resolveBuildRuntimeModes,
  resolveDeployRouting,
  reusedReleaseRouting,
} from "../build-execution-plan";
import { deploymentExternalSecrets } from "../../external-secrets/runtime";
import { decryptEnvMap } from "../../../lib/encryption";
import { resolveRuntimeResources, resolveBuildResources } from "../../../lib/resources";
import { cloneOnServerAvailable, resolveBuildGitCredentials } from "../../git/clone-credentials";
import {
  getGitProvider,
  requireGitCapability,
  projectGitProvider,
  projectRepositoryRef,
} from "../../git/provider";
import { resolveOrgOwner } from "../../../lib/org-actor";
import { preCreateServiceDeployments } from "../service-checks";
import { buildBackgroundContext } from "../../../lib/background-context";
import * as sessionManager from "../session-manager";
import {
  onFailure,
  onCancelled,
  reportPipelineError,
  setDeploymentStatus,
  type LifecycleContext,
} from "../deployment-lifecycle";
import { recordDeploymentArtifacts } from "../deployment-artifacts";
import {
  MULTI_SERVICE_RELEASE_REMEDY,
  releasePhaseSkipReason,
  resolveReleaseCommands,
  runReleasePhase,
} from "../release-phase";
import { createBuildConfig } from "../build-config";
import { assertRestoreSource } from "../rollback/restore-plan";
import { snapshotNeedsGitSource, strictRefreshImages } from "../pinned-artifacts";
import { snapshotToClass } from "../deployment-class";
import { resolveClonePlan } from "../clone-plan";
import { collapseTerminalLogs } from "../terminal-logs";
import { sanitizeLogsForPersistence } from "../build-log-sanitize";
import {
  executeComposePipeline,
  resolveProjectServicePreflightServices,
  shouldUseProjectServicePipeline,
} from "../compose/index";
import { listProjectComposeServices, primaryAppWithInfrastructure } from "../compose/project-services";
import { serviceKind, type DeployableService } from "../../../lib/deployable-service";
import { resolveProjectRouteState } from "../../domains/project-route.service";
import { type DeploymentConfigSnapshot } from "../build.service";
import * as settingsService from "../../settings/settings.service";
import {
  bindDeploymentBuildCancellation,
  deploymentCancellationKeepsProvisioned,
  throwIfDeploymentCancelled,
} from "../deployment-cancellation";
import { rolesUnsupportedReason } from "../role-runtime";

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

export interface RuntimeReleaseStages {
  build: typeof buildOnRuntime;
  publish: typeof publishRuntimeRelease;
}

export async function executeRuntimeRelease({
  project, dep, buildSessionId, cancellationSignal, initialLogs,
  reservedBuildResources, onBuildFinished,
}: ReleaseExecution, stages: RuntimeReleaseStages): Promise<void> {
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
  // A worker must not expand an artifact-only rollback into a repository build
  // after admission. Only a fresh request can authorize the additional source.
  const artifactOnlyRollback = dep.trigger === "rollback" && !snapshotNeedsGitSource(snapshot);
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
  const ctx: LifecycleContext & { logger: BuildLogger } = {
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
    // Check before persisting a changed primary or provisioning a workspace.
    if (artifactOnlyRollback && snapshotNeedsGitSource(snapshot, serviceMode.servicePreflightServices)) {
      assertRestoreSource(dep.trigger, dep.commitSha, artifactOnlyRollback);
    }
    const willRunServices = serviceMode.useServicePipeline || !!serviceMode.primaryApp;
    const move = snapshot.dockerMigration;
    if (move && (willRunServices || project.clusterId || project.serverId !== move.serverId ||
        project.workspaceId || project.activeDeploymentId !== move.deploymentId ||
        project.updatedAt.toISOString() !== move.expectedUpdatedAt || snapshot.clusterId !== move.clusterId ||
        snapshot.clusterRuntimeId !== move.runtimeId || snapshot.clusterProjectId !== project.id))
      throw new Error("The reviewed Docker application or Swarm destination changed.");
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
    if (snapshot.uploadedArtifact) {
      assertArtifactTarget({ ...snapshot, deployTarget: resolved.effectiveTarget });
      if (willRunServices || !(runtime instanceof DockerRuntime) || runtime.name !== "docker")
        throw new Error("Uploaded artifacts require a single Docker application.");
      await runtime.assertReachable();
      assertLinuxDockerPlatform(await runtime.info(), snapshot.uploadedArtifact.architecture);
    }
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

    const usesManagedRouting = resolved.usesManagedRouting;
    const targetExecutor: CommandExecutor | null = resolved.platform.executor;
    // Static releases live on a mount the api container shares 1:1 with its host,
    // so on the local box they need no host channel — see `sharedMountExecutor`.
    const staticExecutor = await sharedMountExecutor(resolved.platform);
    // Keep one owner for extracted files through activation, failure and cancellation.
    const staticServeRuntime = deployRouting.deployMode !== "static-file-serve" ? null
      : runtime instanceof CloudDockerRuntime ? runtime.staticServeRuntime()
      : resolved.effectiveTarget === "cloud" && runtime instanceof BareRuntime ? runtime
      : createStaticFileRuntime(resolved.effectiveTarget, staticExecutor ?? undefined);
    if (staticServeRuntime) {
      if (staticServeRuntime !== runtime) transports.add(staticServeRuntime);
      // Container cleanup for attached services still belongs to Docker.
      if (runtime instanceof DockerRuntime && !willRunServices) ctx.runtime = staticServeRuntime;
    }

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
      const { prepareInfrastructureScopeSnapshot } = await import("../primary-app-infrastructure");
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
      const { sampleCloudWorkspaceResources, workspaceBuildResources } = await import("../../../lib/cloud-workspace-host");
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
    const buildVariables = envForPhase(envMap, snapshot.envPhases, "build");
    const runtimeVariables = envForPhase(envMap, snapshot.envPhases, "runtime");
    const buildEnv = buildScopedEnvVars(buildVariables);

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

    const runtimeSecrets = await deploymentExternalSecrets(
      dep, useServicePipeline || !!primaryApp, snapshot.targetServiceIds, primaryApp?.app.id,
    );
    logger.protectSecrets(runtimeSecrets.values());

    // Pinned artifacts, image-only stacks and local uploads have no Git credential path.
    const needsGitSource = snapshotNeedsGitSource(snapshot, servicePreflightServices);
    if (needsGitSource) assertRestoreSource(dep.trigger, dep.commitSha, artifactOnlyRollback);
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
    buildConfig.gitTokenIdentity = gitCred.tokenIdentity;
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
        const { assertSecurityRefreshConfiguration } = await import("../../updates/security-refresh-guard");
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
          runtimeSecrets,
          composeInterpolationEnv: buildVariables,
          buildEnvVars: buildEnv.envVars,
          buildResources,
          runtimeResources: prodResources,
          gitToken: gitCred.token,
          gitTokenIdentity: gitCred.tokenIdentity,
          gitTokenRepositories: gitCred.tokenRepositories,
          gitCredentialHelperPath: composeRelay?.scriptPath,
          gitSsh: gitCred.ssh,
          gitAmbient: effectiveCloneOnTarget ? gitCred.ambient : undefined,
          cloneOnServer: effectiveCloneOnTarget,
          signal: cancellationSignal,
          onBuildFinished,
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

    const { buildResult, reusedArtifact } = await prepareRuntimeArtifact({
      ctx, snapshot, runtime, workload, targetExecutor, staticExecutor, envMap: runtimeVariables, prodResources,
      buildFromSource: () => stages.build({
        ctx, runtime, buildConfig, buildMode: deployRouting.buildMode, effectiveTarget: resolved.effectiveTarget,
        openRelayIfNeeded, signal: cancellationSignal,
      }),
    });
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
    await onBuildFinished();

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
      staticServeRuntime,
      baseTarget: plat.target,
      effectiveTarget: resolved.effectiveTarget,
      serverId: resolved.serverId,
      hostPortTarget: resolved.hostPortTarget,
      hostPortTargetLockHeld,
      usesManagedRouting,
      routeState,
      buildResult,
      envMap: runtimeSecrets.materialize({
        ...runtimeVariables,
        ...runtimeSecrets.layer(primaryApp?.app.id ?? null, null),
        ...(primaryApp && runtimeSecrets.layer(primaryApp.app.id, primaryApp.app.id)),
      }),
      runtimeSecrets,
      prodResources,
      logger,
      deployRouting: servedRouting,
      transports,
      cancellationSignal,
      primaryApp,
    };

    await stages.publish(phase);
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
