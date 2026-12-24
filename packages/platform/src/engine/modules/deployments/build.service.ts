import { assertServiceRedirects } from "../../lib/service-redirects";
import { nativeJobsEnabled } from "../../native/execution-policy";
import { assertProjectRoutingTarget } from "../projects/project-routing-capabilities";
/**
 * Build service — build session LIFECYCLE + config/snapshot helpers.
 *
 * Public API: triggerDeployment, requestBuildAccess, redeployBuildSession,
 * startBuild, cancelBuildSession, respondToPrompt, createQueuedDeployment,
 * checkNoActiveBuild, buildConfigSnapshot, runDeploymentPreflight,
 * encryptEnvVars, metaWithPrevious, loadDeployment.
 * (getBuildSessionStatus moved to ./build-status.service.)
 *
 * The build→deploy EXECUTION engine (kickoffBuild → executeBuildAndDeploy
 * → deploy phases → post-deploy sync) lives in `./build-pipeline.ts`.
 * Lifecycle entry points here call `kickoffBuild` from there; the split
 * keeps this file focused on session state + request validation. The
 * pipeline owns the deploy↔rollback cycle (a deliberate dynamic import).
 */

import { generateId, DEFAULT_GIT_PROVIDER, isHostedTarget, managedDestination, managedReleaseTarget, assertRuntimeVersionTarget, getRuntimeVersionPolicy, isManagedReleasePublishing, resolveRuntimeImages } from "@repo/core";
import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { assertNotControlPlane } from "@repo/platform/engine/lib/resource-access";
import { findActiveDeployment } from "@repo/platform/engine/lib/active-deployment";
import {
  repos,
  toComposeSpec,
  composeValuesEqual,
  unresolvedComposeEnvironmentKeys,
  type Project,
  type Service,
  type DeploymentResourceChanges,
  type AutomaticBuildCancellation,
} from "@repo/db";
import {
  AppError,
  awsPageCacheEnabled,
  NotFoundError,
  ValidationError,
  ForbiddenError,
  SYSTEM,
  STACKS,
  safeErrorMessage,
  compareCommitSha,
  getRuntimeImage,
  isFullCommitSha,
  isReleaseProvider,
  releaseArtifactKind,
  renderReleaseImage,
  looksLikeSecretKey,
  mergeAdvanced,
  resolveProjectVolumes,
  runtimeRoleDefinition,
  resolveTierResources,
  type StackId,
  type DeployTarget,
  type BuildStrategy,
  type StackDefinition,
  type ReleaseSource,
  type SourceKind,
  type BuildKind,
  type WorkloadType,
  type OpenshipEnv,
  type StackRole,
} from "@repo/core";
import type { LogEntry, ResourceConfig } from "@repo/adapters";
import { decodeResources } from "../../lib/resources";
import { resolveEnvDirtyServiceIds } from "./env-drift";
import { staticUploadProjectError, withProjectStateLock } from "../../lib/project-runtime-lock";
import { resolveDeploymentEnvironment } from "./deployment-environment";
import type { DeploymentHostingDomain, HostingDomainSetupPhase, HostingValidationRecord, TBuildAccessBody } from "@repo/contracts";
import type { DeploymentDnsPlan } from "./deployment-dns";
import { platform } from "../../lib/platform-config";
import { captureProjectEnv, envForPhase, type EnvPhases } from "@repo/core";
import { decryptEnvMap, encrypt } from "../../lib/encryption";
import { projectRepository, hasProjectRepository, assertProjectRepositoryAccess } from "../git/provider";
import { resolveSmartRoute } from "./smart-route";
import type { SecurityUpdateApproval } from "../updates/security-refresh-guard";
import { assertRestoreSource } from "./rollback/restore-plan";
import { composeCouldHaveChanged } from "./compose/path";
import { freezeResolvedServicePipeline } from "./compose/project-services";
import { snapshotNeedsGitSource, snapshotNeedsProjectSource, withoutPinnedArtifacts, strictRefreshImages } from "./pinned-artifacts";
import { deploymentWorkload, projectToClass, snapshotToClass } from "./deployment-class";
import { needsRunningApplication } from "./build-execution-plan";
import {
  resolveProjectInfo,
  resolveProjectSourceEnv,
  type ProjectInfo,
  type ProjectSourceEnv,
} from "./prepare.service";
import {
  assertComposeReviewed,
  resolveComposeReviewedRevision,
} from "./compose-review";
import { ComposeConfigurationError } from "./compose-configuration-error";
import { admitPublish, publishRoot, verifyPublish } from "../../../publish-store";
import type { PreparedArtifact, UploadedArtifact } from "../../../artifacts/prepare";
import { applyUploadedArtifact, assertArtifactProject, assertArtifactTarget, projectUploadSession, selectedArtifact } from "./uploaded-source";
import {
  hasMaskedValue,
  isMaskedValue,
  mergeServiceEnv,
  unmaskBuildArgs,
} from "../../lib/secret-env";
import { assertValidCustomDomains, customHostnamesOf } from "../../lib/custom-domain-guard";
import { assertFreeEndpointsAllowed, composeEndpointChanges } from "../../lib/free-domain-guard";
import { resolveServicePublicEndpoints } from "../../lib/public-endpoints";
import {
  assertBuildMinutesAvailable,
  assertPlanAllowsDeployShape,
  assertPlanAllowsResourceTier,
  assertCloudDeploymentLimits,
} from "../../lib/plan-guard";
import { assertProjectSourceAccess } from "../../lib/local-source-authority";
import type { ExecutionContext as RequestContext } from "@repo/platform";
import { resolveEffectiveTarget, type PortCheckResult } from "../../lib/deployment-runtime";
import { requireOrgServer } from "../../lib/server-target";
import * as sessionManager from "./session-manager";
import {
  requestDeploymentCancellation,
  waitForDeploymentQuiescence,
} from "./deployment-cancellation";
import {
  collectDeploymentManifest,
  executeCleanup,
  type CleanupManifest,
} from "../projects/project-cleanup.service";
import { runPreflightChecks, PREFLIGHT_ERROR_CODES, type PreflightResult } from "./preflight";
import {
  isMultiServiceProject,
  listProjectComposeServices,
  projectServicesToDeployableServices,
  shouldUseProjectServicePipeline,
} from "./compose/index";
import * as settingsService from "../settings/settings.service";
import { type DeployableService, serviceKind } from "../../lib/deployable-service";
import {
  listProjectRouteRows,
  resolveProjectRouteState,
  syncProjectRouteState,
} from "../domains/project-route.service";
import { assertBuildRuntimeAccess, assertDirectRuntimeAccess } from "./runtime-access";
import { kickoffBuild, resolveServicePipelineMode } from "./build-pipeline";
import { createProvisionLock } from "../../lib/provision-lock";
import { assertExactServiceTargets } from "./exact-service-targets";
import {
  resolveReleaseDist,
  resolveReleaseVersion,
  ReleaseVersionUnavailableError,
} from "../../lib/release-resolver";
import { commitSourceKey, projectBranch } from "../projects/project-crud.service";
import { env } from "../../config/index";

function throwPreflightFailure(preflight: PreflightResult): never {
  const failedChecks = preflight.checks.filter((check) => check.status === "fail");
  const failures = failedChecks.map((check) => `${check.label}: ${check.message}`).join("; ");
  const codes = Array.from(
    new Set(
      failedChecks.map((check) => check.code).filter((code): code is string => Boolean(code)),
    ),
  );
  // A github-credential failure is ACTIONABLE — the dashboard maps these codes
  // to the DeployCredentialModal (install App / add token / connect server /
  // build local). Surface one even when other checks also failed, so the user
  // gets the modal instead of a generic "checks failed" toast.
  const CREDENTIAL_CODES: string[] = [
    PREFLIGHT_ERROR_CODES.GITHUB_CLI_REMOTE_BUILD_REJECTED,
    PREFLIGHT_ERROR_CODES.GITHUB_REMOTE_TOKEN_REQUIRED,
    PREFLIGHT_ERROR_CODES.GITHUB_APP_INSTALLATION_REQUIRED,
  ];
  const credentialCode = CREDENTIAL_CODES.find((c) => codes.includes(c));
  const errorCode =
    credentialCode ??
    (codes.length === 1 && failedChecks.every((check) => check.code === codes[0])
      ? codes[0]
      : "PRE_DEPLOY_CHECKS_FAILED");

  throw new AppError(`Pre-deploy checks failed: ${failures}`, 403, errorCode);
}

/** Wrap a snapshot with the project's currently-active deployment id (rollback target). */
export async function metaWithPrevious(
  snapshot: DeploymentConfigSnapshot,
  project: Project,
): Promise<DeploymentConfigSnapshot> {
  const previous = await findActiveDeployment(project);
  return {
    ...snapshot,
    previousActiveDeploymentId: previous?.id,
    envCapture: "flat-v1",
  };
}

/** Run preflight against a snapshot+route state and throw a structured failure on any check fail. */
export async function runDeploymentPreflight(
  snapshot: DeploymentConfigSnapshot,
  routeState: Awaited<ReturnType<typeof resolveProjectRouteState>>,
  opts: {
    ctx: RequestContext;
    composeServices?: DeployableService[];
    multiService?: boolean;
    /** Git owner of the source repo. Cloud preflight uses it to verify the
     *  GitHub App is installed for this owner before the build pipeline
     *  spends resources cloning a repo it can't access. */
    gitProvider?: string | null;
    gitOwner?: string | null;
    /** Project id — passed to the remote-clone-token preflight check so
     *  project-scoped clone tokens are considered. */
    projectId?: string;
    needsDomainAccess?: boolean;
    /** Catalog app whose recommendations are checked against the target machine. */
    appTemplateId?: string | null;
  },
): Promise<void> {
  if (snapshot.uploadedArtifact) {
    assertArtifactTarget(snapshot);
    if (opts.multiService || snapshot.composeServices?.length)
      throw new ValidationError("Artifact uploads require a single application.");
  }
  if (isHostedTarget(snapshot.deployTarget)) {
    const { validateManagedRelease, requireManagedReleaseAccount } = await import("./managed-release");
    if (routeState.publicEndpoints.length || routeState.primaryCustomDomain)
      throw new ValidationError("Set provider custom domains with hostingDomains, and leave server endpoints empty.");
    validateManagedRelease(snapshot, opts.multiService);
    await requireManagedReleaseAccount(opts.ctx.organizationId, managedDestination(snapshot)!, {
      needsDomainAccess: opts.needsDomainAccess,
    });
    return;
  }
  assertRuntimeVersionTarget({ runtimeVersion: snapshot.runtimeVersion, runtimeImage: snapshot.runtimeImageOverride ? snapshot.runtimeImage : undefined, framework: snapshot.framework, runtimeMode: snapshot.runtimeMode, workloadType: snapshot.workload, buildKind: snapshot.build, sourceKind: snapshot.source, projectType: opts.multiService ? "compose" : null });
  const preflight = await runPreflightChecks(snapshot, {
    customDomain: routeState.primaryCustomDomain,
    slug:
      routeState.publicEndpoints.length > 0 && routeState.primaryDomainType === "free"
        ? routeState.primarySlug
        : undefined,
    ctx: opts.ctx,
    publicEndpoints: routeState.publicEndpoints,
    ...(opts.composeServices ? { composeServices: opts.composeServices } : {}),
    ...(opts.multiService !== undefined ? { multiService: opts.multiService } : {}),
    ...(opts.gitProvider !== undefined ? { gitProvider: opts.gitProvider } : {}),
    ...(opts.gitOwner !== undefined ? { gitOwner: opts.gitOwner } : {}),
    ...(opts.projectId !== undefined ? { projectId: opts.projectId } : {}),
    ...(opts.appTemplateId !== undefined ? { appTemplateId: opts.appTemplateId } : {}),
    buildStrategy: snapshot.buildStrategy as "local" | "server" | undefined,
  });
  if (!preflight.ok) {
    throwPreflightFailure(preflight);
  }
}

export interface HostingDomainSetup {
  phase: HostingDomainSetupPhase;
  access?: { enabled: boolean; revision: string; primary?: string };
  removeDefaultAfter?: string;
  events?: { at: number; message: string }[];
  routes: DeploymentHostingDomain[];
  detail?: string;
  validationRecords?: HostingValidationRecord[];
  /** The first successful hostname in this batch already became primary. */
  preservePrimary?: boolean;
  lease?: { owner: string; until: number };
}

/** Server-side admission for moving the reviewed Docker release to Swarm. */
export interface DockerMigration {
  serverId: string;
  deploymentId: string;
  containerId: string;
  expectedUpdatedAt: string;
  clusterId: string;
  runtimeId: string;
  config: import("@repo/core").ClusterWorkloadConfig;
}

/** Config snapshot stored in deployment.meta - self-contained build+deploy config. */
export interface DeploymentConfigSnapshot {
  /** Issued only by Scale, consumed by one deployment and stripped on replay. */
  dockerMigration?: DockerMigration;
  /** Frozen source identity for history and provider-specific links. */
  gitProvider?: string;
  gitOwner?: string;
  gitRepo?: string;
  /** Consent and expected state for an automatic trigger; never environment overrides. */
  securityApproval?: SecurityUpdateApproval;
  /** Worker-authored completed-image receipt and one-shot retry provenance. */
  completedBuildArtifacts?: import("./deployment-artifacts").DeploymentArtifacts;
  rollbackSecretSourceId?: string;
  retryBuildFromDeploymentId?: string;
  /** Set by lifecycle persistence after encrypted configuration bypasses log redaction. */
  configurationSecretsPreserved?: boolean;
  /** Idempotency for an explicit capacity adjustment; never accepted over HTTP. */
  capacityAdjustment?: { key: string; requestHash: string };
  /** Internal Cloud service-slot reservation, derived at queue creation. */
  cloudApplicationSlot?: boolean;
  /** Frozen stack names reserve slots before their service rows are synchronized. */
  cloudServiceSlots?: string[];
  /** Owning organization — required so server lookups can be org-scoped. */
  organizationId?: string;
  repoUrl: string;
  branch: string;
  framework: string;
  buildImage: string;
  runtimeVersion?: string;
  runtimeImageOverride?: boolean;
  runtimeImage: string;
  packageManager: string;
  installCommand: string;
  runtimeInstallCommand?: string;
  buildCommand: string;
  outputDirectory: string;
  productionPaths: string[];
  /** Resolved persistent mounts (compose syntax) — the project's declaration or
   *  the stack default. Snapshotted so a redeploy of an OLD deployment mounts
   *  what that deployment mounted, not what the project says today. */
  volumes: string[];
  rootDirectory: string;
  /** The declared compose file or folder, repository-relative; see composeBuildDirectory. */
  composePath?: string;
  port: number;
  startCommand: string;
  /**
   * Commands run once between this deployment's build and its cutover. Frozen
   * here for the same reason `volumes` is: a redeploy of an OLD deployment must
   * replay the commands THAT release declared, not what the project says today.
   * Absent on every row written before the field existed — and absent means no
   * release phase, so those redeploy exactly as they always did.
   */
  releaseCommands?: string[];
  /**
   * Extra processes (workers, a scheduler) this release runs beside the web
   * app, frozen for the same reason as `releaseCommands`: a redeploy of an OLD
   * deployment must run the roles THAT release declared. Absent on every row
   * written before the field existed and on every project without roles, so
   * those snapshots are unchanged.
   */
  roles?: StackRole[];
  resources: ResourceConfig | null;
  buildResources: ResourceConfig | null;
  /** Whether the project needs a running server (false = static, deploy via Pages) */
  hasServer: boolean;
  /** Whether the project needs a build step (false = deploy source directly) */
  hasBuild: boolean;
  /**
   * Deployment class frozen at request time (issue #538). The three orthogonal
   * axes every downstream reads via `snapshotToClass` — source (clone-or-not),
   * build (how the artifact is produced), workload (web / worker / static).
   * Absent on snapshots frozen before #538; `snapshotToClass` then derives them
   * from the legacy fields above, so rollback of an old release stays correct.
   */
  source?: SourceKind;
  build?: BuildKind;
  workload?: WorkloadType;
  /** Absolute path to a local project directory (alternative to repoUrl) */
  localPath?: string;
  /** Validated upload capability; never accept a client-supplied control-plane path. */
  uploadSessionId?: string;
  uploadedArtifact?: UploadedArtifact;
  /**
   * Release source (gitProvider === "release"). Resolved by
   * `applyReleaseSourceToSnapshot` in the async entry points: the semver plus
   * either an extracted archive (`localPath`) or a concrete registry image
   * (`releaseImageRef`). Captured so history, rollback, and drift all share the
   * same stable anchor; neither artifact runs a source build.
   */
  releaseVersion?: string;
  /** Raw upstream tag (for example `v1.2.3`). Kept separately from the
   * normalized releaseVersion so an image template using `{tag}` is stable. */
  releaseTag?: string;
  /** Concrete prebuilt image selected for this release. This is deliberately
   * separate from buildImage, which is the builder used for source builds. */
  releaseImageRef?: string;
  releaseAsset?: string;
  releaseRepo?: string;
  /** Build strategy: "server" (build in workspace) or "local" (build on host) */
  buildStrategy?: BuildStrategy;
  /** Deploy target: "local" (this machine), "server" (remote SSH), or "cloud" (Oblien) */
  deployTarget?: DeployTarget;
  cloudflareRelease?: import("@repo/core").CloudflareReleaseDestination;
  workerChange?: import("@repo/core").WorkerChange;
  cloudflareProgress?: import("@repo/core").WorkerPublicationProgress;
  cloudflareUpload?: { resource: string; revision: string };
  cloudflarePublication?: {
    url: string;
    resource: string;
    revision: string;
    versionId?: string;
    primaryHostname: string | null;
  };
  awsRelease?: import("@repo/core").AwsReleaseDestination;
  hostingDomains?: DeploymentHostingDomain[];
  routingDnsPlan?: DeploymentDnsPlan;
  routingDnsWarning?: string;
  hostingHostname?: string;
  hostingDnsCredentialId?: string;
  hostingDnsReplacement?: string;
  buildPhaseStartedAt?: string | null;
  /** AWS-assigned job id, written only by the executing worker. */
  awsBuildId?: string;
  awsPublication?: {
    private?: boolean;
    images?: Record<string,string>;
    url: string;
    resource: string;
    revision: string;
    primaryHostname?: string | null;
    domainSetup?: HostingDomainSetup;
  };
  clusterId?: string;
  clusterRuntimeId?: string;
  clusterProjectId?: string;
  clusterConfig?: import("@repo/core").ClusterWorkloadConfig;
  /** Execution host identity for a connected server or managed Cloud workspace. */
  serverId?: string;
  /** Runtime mode: "bare" (direct process) or "docker" (container-based) */
  runtimeMode?: "bare" | "docker";
  /** Absent in legacy snapshots: preserve their existing container hosting. */
  cloudStaticHosting?: "pages" | "server";
  managedWorkspaceId?: string;
  managedServer?: { projectId: string; workspaceId: string; ownerWorkspaceId: string };
  /**
   * Adopt an already-running process instead of building + starting one. Set
   * for the self-deployed control plane so it becomes a real deployment without
   * a second process binding the port. Threaded onto DeployConfig.adopt.
   */
  adopt?: boolean;
  /** Project services fan-out mode captured for this deployment. */
  serviceDeploymentMode?: "services" | "single";
  /** Derived by the worker before infrastructure reconciliation; automatic
   * application failure/recovery must not destroy these independent services. */
  attachedInfrastructureServiceIds?: string[];
  /** Canonical app identity shared by artifact admission and the service snapshot. */
  primaryAppServiceName?: string;
  /**
   * Deployable services captured at deploy request time. Mixed shape:
   * compose-source rows AND monorepo sub-app rows travel through the
   * same pipeline, discriminated by `kind`. See `DeployableService`.
   */
  composeServices?: DeployableService[];
  /** PINNED ARTIFACTS: serviceName → an already-present image ref that deploys
   *  verbatim (no build, no pull). Two producers: the migration cutover's
   *  one-time handover, and a rollback restoring a past release's retained
   *  images. A plain Redeploy strips them so it rebuilds natively. Read through
   *  `pinned-artifacts.ts`, consumed by buildComposeImages. */
  handoverImages?: Record<string, string>;
  /** Single-app twin of `handoverImages` — the whole release is this one image.
   *  Set by a rollback restore; consumed by the single-app build phase. */
  handoverAppImage?: string;
  /** Env-only refresh of a single app. Reuse this active deployment's retained
   * artifact and fail closed if it is unavailable — never fall into a rebuild. */
  refreshAppDeploymentId?: string;
  /** Internal configuration rollout: preserve web and reuse equivalent roles. */
  roleConfiguration?: {
    sourceDeploymentId: string;
    webContainerId: string;
    webOwnerDeploymentId: string;
    imageId: string;
  };
  /** Creation owner of a web container carried across configuration revisions. */
  webOwnerDeploymentId?: string;
  /** STATIC twin: a retained release DIRECTORY on the host to promote again
   *  (static releases have no image). Set by a rollback restore. */
  handoverStaticDir?: string;
  /** Summary of a compose deployment fan-out, when applicable. */
  composeDeployment?: {
    totalServices: number;
    successfulServices: number;
    failedServices: number;
    failedServiceNames: string[];
    warningMessage?: string;
    /**
     * User decision for a partial-failure deploy that is held for review.
     * `"pending"` = awaiting keep/reject (drives the "Action Required" UX);
     * `"kept"` = the operator confirmed it. Absent for non-partial deploys.
     */
    decision?: "pending" | "kept";
  };
  /**
   * A non-fatal post-deploy warning to surface on an otherwise-successful
   * deploy — e.g. a self-hosted + free-.opsh.io deploy whose cloud edge route
   * didn't sync (app is live locally but the free URL won't resolve yet).
   * Persisted so it survives a page refresh, not just the live SSE event.
   */
  deployWarning?: string;
  /**
   * Advisory post-deploy port-probe results (one per exposed port/service).
   * Point-in-time; drives the dashboard's skippable "wrong port?" modal.
   */
  portCheck?: PortCheckResult[];
  /**
   * Ports (single-app) / service ids (compose) the operator dismissed from the
   * port advisory — so it doesn't re-nag after a refresh.
   */
  portCheckSkipped?: (number | string)[];
  /**
   * Where this release SERVES its static files from, relative to its release
   * root. Written by the deploy pipeline; documented on `DeploymentMeta`, which
   * is the same `deployment.meta` blob viewed from the read side.
   *
   * Declared here because the snapshot view READS it back: a rollback that
   * reuses this release's pinned directory must serve the doc-root the files
   * were actually extracted into, which cannot be recomputed (a self-hosted
   * static builds in a Docker sandbox but persists `runtimeMode: "bare"`). See
   * `reusedReleaseRouting`.
   */
  staticServeOutputDir?: string;
  previousActiveDeploymentId?: string;
  /**
   * Shape of this row's `envVars` capture. `"flat-v1"` = one unscoped
   * `Record<key, encryptedValue>` with no service scoping and no provenance, so
   * a key that was project-scoped at capture is indistinguishable from a
   * service-scoped one. A rollback replays this map over every service (see
   * `frozenEnvWins`), and the restore-plan diff marks affected keys
   * `scopeAmbiguous` for exactly that reason. Absent on rows written before this
   * field existed — which are also flat-v1; the stamp exists so a future scoped
   * capture can be told apart without guessing.
   */
  envCapture?: "flat-v1";
  envPhases?: EnvPhases;
  /**
   * Smart per-service target list. When set, only these service ids
   * are (re)built; others are recorded as `service_deployment` rows
   * with `status='skipped'` so the fan-out has a complete record.
   */
  targetServiceIds?: string[];
  /** Force registry-backed images to be pulled even when the same mutable tag
   * already exists locally. This is deployment intent, not durable project
   * configuration, and is cleared when a snapshot is reused. */
  forcePullImages?: boolean;
  /**
   * `targetServiceIds` is an EXCLUSIVE scope, not just a build subset: a service outside
   * it is never deployed, never failed and never reaped.
   *
   * Without it, an untargeted service is only spared if the deploy can CARRY it forward —
   * which reads `project.activeDeploymentId`, so a project with no previous release cannot
   * carry anything and the "spared" service is deployed normally. A migration reusing
   * already-running containers in place needs the stronger guarantee: it has no previous
   * deployment at that moment, and deploying one of those rows would put a SECOND
   * container on the original's bare volumes.
   */
  strictServiceScope?: boolean;
  /**
   * `targetServiceIds` came from changed-path routing (a push webhook or the
   * manual smart redeploy), not from an explicit service selection. A routed
   * target is only "probably affected" — an image-only service with an empty
   * rootDirectory matches every push — so the deploy still runs the
   * unchanged-external carry check for targets instead of recreating them
   * outright (#2115). Explicit selections leave this unset and recreate.
   */
  keepUnchangedTargets?: boolean;
  /**
   * Subset of `targetServiceIds` to REFRESH — recreate the container with
   * fresh env but WITHOUT rebuilding the image (env-only change, code
   * unchanged). They deploy from their previous image ref. Empty/absent =
   * every targeted service is rebuilt normally.
   */
  refreshServiceIds?: string[];
  /**
   * Per-deploy opt-in to forward the operator's LOCAL `gh` identity to the
   * remote host for the on-server clone (desktop-only; default off). Drives the
   * HTTPS credential relay in the build pipeline — see `allowRelayFallback`.
   * Nothing is persisted on the remote; the relay closes when the build ends.
   */
  forwardGitCredentials?: boolean;
  /**
   * Where the repo is cloned for a docker server deploy: "api-host" (default —
   * clone on the orchestrator, transfer the context) or "server" (clone on the
   * build host; desktop forwards creds via the relay, non-desktop ships a
   * short-lived token). Ignored for cloud; bare always clones on the target.
   */
  cloneStrategy?: "api-host" | "server";
}

/**
 * Request body for POST /deployments/build/access. Derived from the single
 * source `BuildAccessBody` (deployment.schema.ts) so the type, the runtime
 * body, and the MCP tool's param schema can't drift. `services` is the wire
 * subset of DeployableService (extra parser/monorepo fields optional), so it
 * stays assignable to DeployableService[] where consumed below.
 */
export type BuildAccessInput = TBuildAccessBody;

/** Narrow the free-form `project.runtime_mode` text column (string | null) to
 *  the runtime-isolation union — a validated check instead of an unchecked
 *  `as` cast, so a stray/legacy DB value can't be mistyped as a valid mode. */
function toRuntimeMode(value: string | null | undefined): "bare" | "docker" | undefined {
  return value === "bare" || value === "docker" ? value : undefined;
}

/** Build a config snapshot from the project - pure pass-through, no fallbacks.
 *  All values must be set by prepare / ensureProject before this is called. */
export function buildConfigSnapshot(project: Project, branch?: string): DeploymentConfigSnapshot {
  const deploymentClass = projectToClass(project);
  assertRuntimeVersionTarget({ ...project, ...deploymentClass, buildKind: deploymentClass.build, sourceKind: deploymentClass.source, workloadType: deploymentClass.workload });
  const policy = getRuntimeVersionPolicy(project.framework);
  const runtime = project.runtimeVersion == null && !(project.runtimeImage && policy)
    ? undefined
    : resolveRuntimeImages(project.framework, project.runtimeVersion ?? policy!.defaultVersion, project.buildImage, project.runtimeImage);

  return {
    // Owning org — needed by every downstream that does an org-scoped
    // lookup (preflight bridge, github installation resolver, runtime
    // factory). Multiple call sites used to set this AFTER snapshot
    // creation and the preflight call would race with `undefined` →
    // cloudClient({organizationId: undefined}) → null → outer code
    // shows "no cloud account connected". Set it here once, at the
    // source, where every snapshot consumer can rely on it.
    organizationId: project.organizationId,
    repoUrl: project.gitUrl ?? "",
    ...(hasProjectRepository(project) ? {
      gitProvider: project.gitProvider ?? DEFAULT_GIT_PROVIDER, gitOwner: project.gitOwner!, gitRepo: project.gitRepo!,
    } : {}),
    branch: branch || project.gitBranch || (project.localPath ? "main" : ""),
    framework: project.framework!,
    buildImage: project.buildImage!,
    runtimeImage: project.runtimeImage ?? resolveRuntimeImage(project),
    ...(project.runtimeImage && { runtimeImageOverride: true }),
    ...(runtime && { runtimeVersion: runtime.runtimeVersion, buildImage: runtime.buildImage, runtimeImage: runtime.runtimeImage }),
    packageManager: project.packageManager!,
    installCommand: project.installCommand!,
    ...(project.runtimeInstallCommand && { runtimeInstallCommand: project.runtimeInstallCommand }),
    buildCommand: project.buildCommand!,
    outputDirectory: project.outputDirectory!,
    productionPaths: parseProductionPaths(project.productionPaths, project.framework),
    volumes: resolveProjectVolumes(project.volumes as string[] | null, project.framework),
    rootDirectory: project.rootDirectory || "",
    // Only when declared, so a snapshot without one stays byte-identical.
    ...(project.composePath ? { composePath: project.composePath } : {}),
    port: project.port ?? 3000,
    startCommand: project.startCommand!,
    // Only carried when the project declared some: an absent key keeps the
    // snapshot byte-identical to a pre-release-phase one.
    ...(Array.isArray(project.releaseCommands) && project.releaseCommands.length > 0
      ? { releaseCommands: project.releaseCommands as string[] }
      : {}),
    // Same rule: only a non-empty list, so a project without roles snapshots
    // byte-identical to before. when/unless/slot are preset-only and never frozen.
    ...(Array.isArray(project.roles) && project.roles.length > 0
      ? { roles: project.roles.map(runtimeRoleDefinition) }
      : {}),
    resources: (project.resources as ResourceConfig) || null,
    buildResources: (project.buildResources as ResourceConfig) || null,
    hasServer: project.hasServer ?? !!project.startCommand?.trim(),
    hasBuild: project.hasBuild ?? true,
    // Freeze the resolved three-axis class once (issue #538). Downstream reads
    // it via snapshotToClass and never re-derives — a redeploy of THIS release
    // classifies as it did the day it was built, even after the project's flags
    // change.
    ...deploymentClass,
    localPath: !env.CLOUD_MODE && deploymentClass.source === "upload" ? project.localPath || undefined : undefined,
    // Both a managed owner and a direct provider binding identify Cloud.
    // Resolve the full execution identity below, independently of UI input.
    // Freeze the cache choice so resumed builds publish with the policy they were packaged for.
    ...(project.awsRelease && {
      awsRelease: { ...project.awsRelease, pageCache: awsPageCacheEnabled(project.awsRelease) },
    }),
    ...(project.cloudflareRelease && { cloudflareRelease: project.cloudflareRelease }),
    deployTarget: managedReleaseTarget(project) ?? (project.workspaceId ? "cloud" : project.clusterId ? "cluster" : undefined),
    ...(project.workspaceId ? { managedWorkspaceId: project.workspaceId } : {}),
    ...(project.clusterId ? { clusterId: project.clusterId, clusterProjectId: project.id, clusterConfig: project.clusterConfig ?? { replicas: 1 } } : {}),
    // Runtime isolation mode persisted on the project (editable in the Runtime
    // tab). So a redeploy/webhook deploy respects the saved choice instead of
    // re-defaulting. The wizard's per-deploy override still wins when passed.
    runtimeMode: toRuntimeMode(project.runtimeMode),
    cloudStaticHosting: project.cloudStaticHosting ?? "pages",
  };
}

/**
 * Resolve a release-source project (`gitProvider === "release"`) into one
 * explicit frozen artifact. Archive releases resolve to a local directory;
 * image releases render a concrete registry reference. `buildImage` is never
 * touched: it configures source-build sandboxes and is not a deploy artifact.
 *
 * Version precedence lives in resolveReleaseVersion: explicit webhook/redeploy
 * tag → pinnedVersion → newest advertised. There is intentionally no fallback
 * to OpenShip's own package version for arbitrary projects.
 *
 * Mutates `snapshot` in place and returns the resolved semver (no leading "v").
 */
export async function applyReleaseSourceToSnapshot(
  project: Project,
  snapshot: DeploymentConfigSnapshot,
  opts?: { version?: string; ctx?: RequestContext },
): Promise<string> {
  const source = (project.releaseSource as ReleaseSource | null) ?? null;
  if (!source) {
    throw new AppError(
      `Project ${project.id} has gitProvider "release" but no releaseSource configured.`,
      400,
      "RELEASE_SOURCE_MISSING",
    );
  }

  let release: Awaited<ReturnType<typeof resolveReleaseVersion>>;
  try {
    release = await resolveReleaseVersion(source, opts?.ctx?.organizationId === project.organizationId
      ? opts
      : { version: opts?.version });
  } catch (err) {
    if (err instanceof ReleaseVersionUnavailableError) {
      throw new AppError(err.message, 424, "RELEASE_VERSION_UNAVAILABLE");
    }
    throw err;
  }

  if (releaseArtifactKind(source) === "image") {
    if (snapshotToClass(snapshot).workload === "static") {
      throw new AppError(
        "A prebuilt container image must run as a web app or worker, not a static-file deployment.",
        400,
        "RELEASE_IMAGE_STATIC_UNSUPPORTED",
      );
    }
    snapshot.releaseImageRef = renderReleaseImage(source.imageTemplate!, release);
    snapshot.releaseVersion = release.version;
    snapshot.releaseTag = release.tag;
    snapshot.releaseRepo = source.mode === "github" ? source.repo : undefined;
    snapshot.releaseAsset = undefined;
    snapshot.repoUrl = "";
    snapshot.localPath = undefined;
    snapshot.installCommand = "";
    snapshot.buildCommand = "";
    snapshot.hasBuild = false;
    snapshot.source = "image";
    snapshot.build = "prebuilt";
    snapshot.runtimeMode = "docker";
    return release.version;
  }

  // Archive resolution downloads + extracts onto this control plane. Registry
  // images do not, so only this legacy artifact kind is unavailable in SaaS.
  if (env.CLOUD_MODE) {
    throw new ForbiddenError("Release archive projects are not available in cloud mode");
  }

  const result = await resolveReleaseDist({
    name: project.slug || project.id,
    version: release.version,
    source,
  });

  // Deploy the prebuilt dist as-is: point localPath at it, drop any git repo,
  // and never build. Install still runs iff the project keeps hasBuild=true
  // (install-only apps like webmail); a pure static/binary dist sets hasBuild=false.
  snapshot.localPath = result.dir;
  snapshot.repoUrl = "";
  snapshot.buildCommand = "";
  snapshot.releaseVersion = result.version;
  snapshot.releaseTag = release.tag;
  snapshot.releaseImageRef = undefined;
  snapshot.releaseAsset = result.asset;
  snapshot.releaseRepo = source.mode === "github" ? source.repo : undefined;
  return result.version;
}

async function resolveLatestCommitInfo(ctx: RequestContext, project: Project, branch: string) {
  if (!hasProjectRepository(project)) {
    return {};
  }

  const head = await projectRepository(ctx, project).latestCommit(branch);
  if (head?.sha && branch === projectBranch(project)) {
    try {
      await repos.updateStatus.upsert({
        organizationId: project.organizationId,
        projectId: project.id,
        kind: "commit",
        checkedAt: new Date(),
        detail: {
          key: commitSourceKey(project),
          latestSha: head.sha,
          latestMessage: head.message ?? null,
        },
      });
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build.service");
      // Cache persistence is best-effort; a deploy must not fail after GitHub
      // already returned a usable commit merely because this write failed.
    }
  }
  return head ? { commitSha: head.sha, commitMessage: head.message } : {};
}

/**
 * Canonicalize a caller-supplied commit ref to the commit's full sha.
 *
 * `POST /deployments` takes `commitSha` as a free string — `openship deploy
 * --commit 1eeaf76`, the MCP deploy tool, a CI script — and git checks out
 * anything it is given, so an abbreviated sha builds exactly the right code while
 * the row records a name nothing downstream can match by value: the drift check
 * compares it against a 40-char branch HEAD (which is how a project deployed at
 * `1eeaf76` ends up being offered `1eeaf76` as a new commit, permanently), the
 * commit-status API rejects a short sha outright, and the in-flight webhook dedupe
 * misses. Resolved ONCE here, before anything compares or stores it.
 *
 * Fail-soft: an unresolvable ref (no GitHub repo, no credential, rate limit) is
 * kept verbatim. The deploy still knows how to check it out; only the bookkeeping
 * is less precise, and that is not worth failing a deploy over.
 */
async function canonicalizeCommitRef(
  ctx: RequestContext,
  project: Project,
  ref: string | undefined,
): Promise<string | undefined> {
  const trimmed = ref?.trim();
  if (!trimmed) return trimmed;
  if (isFullCommitSha(trimmed)) return trimmed.toLowerCase();
  if (!hasProjectRepository(project)) return trimmed;
  const found = await projectRepository(ctx, project).commit(trimmed).catch(
    (diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build.service"); return null; },
  );
  return found?.sha ?? trimmed;
}

async function resolveProjectBranch(ctx: RequestContext, project: Project, branch?: string) {
  const configuredBranch = branch?.trim() || project.gitBranch?.trim();
  if (configuredBranch) return configuredBranch;

  if (hasProjectRepository(project)) {
    const repository = await projectRepository(ctx, project).info();
    return repository.default_branch;
  }

  return "main";
}

// Values and provenance travel together. This definition is shared by source
// copying and change detection so a newly modeled field cannot be lost in one.
const COMPOSE_SOURCE_FIELDS = {
  image: { columns: ["image"], advancedKey: "imageTemplate" },
  command: { columns: ["command", "commandArgv"], advancedKey: "commandTemplate" },
  buildArgs: { columns: ["buildArgs"], advancedKey: "buildArgTemplateKeys" },
  buildTarget: { columns: [], advancedKey: "buildTarget" },
  buildTargetTemplate: { columns: [], advancedKey: "buildTargetTemplate" },
} as const;
type ComposeSourceField = keyof typeof COMPOSE_SOURCE_FIELDS;
type ComposeSource = Pick<DeployableService, "build" | "image" | "command" | "commandArgv" | "buildArgs" | "advanced">;

/** Copy only the fields owned by this source, retaining other operator settings. */
function withComposeSourceFields(
  service: DeployableService,
  source: ComposeSource,
  fields: readonly ComposeSourceField[],
): DeployableService {
  const advanced = { ...(service.advanced ?? {}) };
  const merged: DeployableService = { ...service, advanced };
  for (const field of fields) {
    const { columns, advancedKey } = COMPOSE_SOURCE_FIELDS[field];
    for (const column of columns) {
      const value = column === "buildArgs" ? source.buildArgs ?? undefined : source[column];
      Object.assign(merged, { [column]: structuredClone(value) });
    }
    const value = source.advanced?.[advancedKey];
    if (value !== undefined) {
      Object.assign(advanced, { [advancedKey]: structuredClone(value) });
    } else {
      delete advanced[advancedKey];
    }
  }
  if (!Object.keys(advanced).length) merged.advanced = undefined;
  return merged;
}

function sameComposeSourceValues(a: ComposeSource, b: ComposeSource, field: ComposeSourceField): boolean {
  return COMPOSE_SOURCE_FIELDS[field].columns.every((column) =>
    column === "buildArgs" || column === "commandArgv"
      ? composeValuesEqual(a[column] ?? null, b[column] ?? null)
      : a[column] === b[column],
  );
}

function withComposeBuildSource(service: DeployableService, source: ComposeSource): DeployableService {
  // The trusted source owns the stage, including a return to the final stage.
  return withComposeSourceFields(service, {
    ...source,
    advanced: source.build || service.build || service.advanced?.buildTarget
      ? { ...source.advanced, buildTarget: source.advanced?.buildTarget ?? null }
      : source.advanced,
  }, ["image", "buildArgs", "buildTarget", "buildTargetTemplate"]);
}

/**
 * A deploy-wizard payload is allowed to own routing/runtime edits, but a fresh
 * source reconciliation owns image/build inputs and their interpolation
 * provenance. Re-attach those fields from the canonical rows so an older
 * browser tab cannot overwrite a just-resolved image or build argument with its
 * scan-time value.
 */
function mergeCanonicalComposeBuildSource(
  requested: DeployableService[],
  canonical: DeployableService[],
  initial: DeployableService[],
): DeployableService[] {
  const initialByName = new Map(initial.map((service) => [service.name, service]));
  const byName = new Map(
    canonical
      .filter((service) => serviceKind(service) === "compose")
      .map((service) => [service.name, service]),
  );
  return requested.map((service) => {
    if (serviceKind(service) !== "compose") return service;
    const source = byName.get(service.name);
    if (!source) return service;
    const withBuild = withComposeBuildSource(service, source);
    // #1613: the canonical command template is re-attached only when the
    // request did not edit the command — a wizard runtime edit is literal
    // input, and the file's expression must not reinterpret it.
    const baseline = initialByName.get(service.name);
    const commandUnchanged = sameComposeSourceValues(service, source, "command") ||
      (baseline !== undefined && sameComposeSourceValues(service, baseline, "command"));
    return withComposeSourceFields(
      withBuild,
      commandUnchanged
        ? source
        : { command: service.command, commandArgv: service.commandArgv, advanced: undefined },
      ["command"],
    );
  });
}

/**
 * Folder scans happen before the wizard collects project env. Re-scan the same
 * uploaded bytes with the final deployment env, then replace source-owned build
 * inputs. A caller that actually changed the image after the initial scan keeps
 * that literal override and loses the stale image-template marker; build args
 * have no wizard editor and always come from the refreshed source.
 */
function mergeRefreshedFolderBuildSource(
  current: DeployableService[],
  initialScan: DeployableService[],
  refreshedScan: DeployableService[],
): DeployableService[] {
  const initialByName = new Map(initialScan.map((service) => [service.name, service]));
  const refreshedByName = new Map(refreshedScan.map((service) => [service.name, service]));

  return current.map((service) => {
    if (serviceKind(service) !== "compose") return service;
    const refreshed = refreshedByName.get(service.name);
    if (!refreshed) return service;

    const initial = initialByName.get(service.name);
    // #1613: same rule as the image above, for the command — an operator edit
    // after the initial scan is literal input, and the scan's expression must
    // not reinterpret it. Otherwise the refreshed template (fresh diagnostics)
    // replaces whatever the service carried.
    const commandEditedAfterScan =
      initial !== undefined &&
      !sameComposeSourceValues(service, initial, "command");
    const commandSource = commandEditedAfterScan
      ? { command: service.command, commandArgv: service.commandArgv, advanced: undefined }
      : refreshed;
    const buildSource = initial && service.image !== initial.image
      ? { ...refreshed, image: service.image,
          advanced: { ...refreshed.advanced, imageTemplate: undefined } }
      : refreshed;
    return withComposeSourceFields(withComposeBuildSource(service, buildSource), commandSource, ["command"]);
  });
}

function sameComposeSource(a: DeployableService[], b: DeployableService[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((service, index) => {
    const other = b[index];
    return other?.name === service.name &&
      (Object.keys(COMPOSE_SOURCE_FIELDS) as ComposeSourceField[]).every((field) => {
        const { advancedKey } = COMPOSE_SOURCE_FIELDS[field];
        return sameComposeSourceValues(service, other, field) &&
          composeValuesEqual(service.advanced?.[advancedKey] ?? null, other.advanced?.[advancedKey] ?? null);
      });
  });
}

/** A stored baseline written before a newly modeled compose field existed must
 * be normalized once even when the triggering push only changed application
 * code. `buildArgs` is the version marker here: every current `toComposeSpec`
 * writes it (including `{}`), while pre-#689 baselines omit it. A null baseline
 * likewise still needs its first repo reconciliation. Missing environment
 * provenance and unreviewed cached values also require a source read (#893). */
function composeRowsNeedBaselineUpgrade(
  rows: Array<Pick<Service, "kind" | "importedSpec" | "environment" | "advanced">>,
): boolean {
  return rows.some((row) => {
    if (row.kind !== "compose") return false;
    const baseline = row.importedSpec;
    const templateKeys = new Set(row.advanced?.environmentTemplateKeys ?? []);
    const overrideKeys = new Set(row.advanced?.environmentOverrideKeys ?? []);
    return !baseline || !Object.hasOwn(baseline, "buildArgs") ||
      (Object.keys(baseline.environment ?? {}).length > 0 &&
        !Object.hasOwn(baseline.advanced ?? {}, "environmentTemplateKeys")) ||
      (baseline.advanced?.environmentTemplateKeys ?? []).some(
        (key) => !overrideKeys.has(key) && !templateKeys.has(key),
      ) ||
      unresolvedComposeEnvironmentKeys(row, baseline).length > 0;
  });
}

/**
 * Re-parse the project's current docker-compose source and 3-way reconcile it against the
 * stored service rows (repos.service.reconcileFromCompose): source-owned fields
 * follow the repo while explicit service overrides are preserved. Declared or
 * previously imported Compose sources must remain valid before deployment.
 * Independently attached services do not require Compose in an app's repository.
 * GitHub and local-path sources converge on
 * resolveProjectInfo, so deploy has one parser and one 3-way merge policy.
 *
 * `changedPaths` (webhook only) is an optimization: when we have a definite,
 * non-empty changed-file list that does NOT include a compose file, skip drift
 * scans for an already-materialized project. Bootstrap always scans once: an
 * optimization must not leave a declared compose project with zero services.
 * When the list is absent (manual redeploy) or empty, reconcile runs to be safe.
 * Image-only Compose rows also always refresh: old rows cannot prove whether
 * their stored string was authored literally or produced by missing interpolation.
 */
async function reconcileComposeSource(
  ctx: RequestContext,
  project: Project,
  branch: string,
  options: {
    changedPaths?: string[] | null;
    composeRevision?: string;
    /** Accept the current Compose source as reviewed for this deploy only (derived from the scanned source; see resolveComposeReviewedRevision). */
    acceptComposeChanges?: boolean;
    interpolationEnv?: Record<string, string>;
  } = {},
): Promise<ProjectInfo | undefined> {
  let bootstrapping = false;
  const localPath = env.CLOUD_MODE ? undefined : project.localPath?.trim();
  const isLocalSource = Boolean(localPath);
  try {
    if (!isLocalSource && (!project.gitOwner || !project.gitRepo)) return;
    const composeRows = await listProjectComposeServices(project.id);
    const hasComposeRows = composeRows.some((s) => s.kind === "compose");
    // Image-only rows created by an older release carry no provenance, so we
    // cannot tell a literal image from one whose `${VAR}` was already erased.
    // Re-read those sources even for code-only webhooks. Current templated rows
    // need the same refresh when project env changes; literal image-only rows
    // pay a conservative source read in exchange for never guessing about an
    // artifact. A templated stage also needs the current project and .env
    // values even on a code-only push. Literal source builds keep the fast path.
    const needsSourceRefresh = composeRows.some((service) =>
      serviceKind(service) === "compose" &&
      (!service.build || service.importedSpec?.advanced?.buildTargetTemplate || service.advanced?.buildTargetTemplate),
    );
    bootstrapping = !hasComposeRows && isMultiServiceProject(project);
    if (!hasComposeRows && !bootstrapping) return; // not a compose project
    const needsBaselineUpgrade = composeRowsNeedBaselineUpgrade(composeRows);
    // changedPaths is only a drift optimization. A declared compose project
    // with no rows must scan once regardless of which file triggered the first
    // webhook; otherwise the service pipeline is selected with an empty service
    // set and the project can never bootstrap.
    if (
      !bootstrapping &&
      !needsBaselineUpgrade &&
      !isLocalSource &&
      options.changedPaths &&
      options.changedPaths.length > 0 &&
      !needsSourceRefresh &&
      !composeCouldHaveChanged(project.composePath, options.changedPaths)
    ) {
      return; // this push didn't touch the compose file → no drift possible
    }
    const composePath = project.composePath?.trim() || undefined;
    // `kind: compose` also represents independently added image services. An
    // app scan can legitimately have no Compose services (#959); only a project
    // that declares Compose or holds an imported baseline needs them back, and
    // gets them even when its root also looks like an app (#1020).
    const expectsComposeServices =
      isMultiServiceProject(project) ||
      composeRows.some((service) => service.kind === "compose" && service.importedSpec != null);
    const expectCompose = expectsComposeServices && !composePath ? { expectCompose: true } : {};
    // Without rootDirectory, a subpath project re-scans at the detected root and
    // finds no compose (or the wrong one), so the deploy fails.
    // Local wins when present because that is the build source transferred to a
    // remote server; any stale Git metadata must not change what gets parsed.
    const info = isLocalSource
      ? await resolveProjectInfo({
          source: "local",
          path: localPath!,
          composePath,
          rootDirectory: project.rootDirectory ?? undefined,
          env: options.interpolationEnv,
          ...expectCompose,
        })
      : await resolveProjectInfo({
          source: "git",
          provider: project.gitProvider ?? DEFAULT_GIT_PROVIDER,
          serverId: project.serverId ?? undefined,
          owner: project.gitOwner!,
          repo: project.gitRepo!,
          branch,
          ctx,
          composePath,
          rootDirectory: project.rootDirectory ?? undefined,
          env: options.interpolationEnv,
          ...expectCompose,
        });
    const services = info.services ?? [];
    if (services.length === 0) {
      // Keep an app scan's source env, leave the attached services alone, and
      // require a nonempty source only when the project, scan, or imported
      // baseline declares one.
      if (!expectsComposeServices && info.projectType !== "services") return info;
      throw new ComposeConfigurationError(
        `The configured compose path "${project.composePath ?? "repository root"}" contains no services.`,
      );
    }
    assertComposeReviewed(
      project.id,
      composeRows,
      services,
      resolveComposeReviewedRevision(project.id, services, {
        composeRevision: options.composeRevision,
        acceptComposeChanges: options.acceptComposeChanges,
      }),
    );
    await repos.service.reconcileFromCompose(project.id, services);
    return info;
  } catch (err) {
    if (err instanceof AppError) throw err;
    // If localPath is inaccessible (e.g. controller runs containerized where the
    // host directory isn't mounted) but the project's existing Compose services
    // are already stored and image-only (no build context), warn and keep the
    // stored service definitions instead of failing closed (#1583).
    const isEnoent = (err as NodeJS.ErrnoException)?.code === "ENOENT";
    if (
      isLocalSource &&
      isEnoent &&
      !bootstrapping
    ) {
      const composeRows = await listProjectComposeServices(project.id).catch((error) => {
        observeCaughtError(error, "platform/engine/modules/deployments/build.service");
        return [];
      });
      const isImageOnly =
        composeRows.length > 0 &&
        composeRows.every((s) => serviceKind(s) === "compose" && !s.build && Boolean(s.image));
      if (isImageOnly) {
        errorDiagnostics.warn(
          "platform/engine/modules/deployments/build.service",
          `[compose-source] localPath "${localPath}" is inaccessible (${safeErrorMessage(err)}); keeping stored image-only services for ${project.id}.`,
        );
        return undefined;
      }
    }
    const action = bootstrapping ? "initialize" : "refresh";
    // Once a source refresh is required, running a cached definition after a
    // failed read cannot claim to deploy the requested configuration (#893).
    // Return an operator-visible error before queuing a deployment. Explicit
    // rollback/snapshot replay already bypasses this source reconciliation.
    throw new AppError(
      `Could not ${action} compose services from "${project.composePath ?? "repository root"}": ${safeErrorMessage(err)}`,
      bootstrapping || isLocalSource || err instanceof ComposeConfigurationError ? 400 : 502,
    );
  }
}

/**
 * Read the small environment-only slice of a Git/local source when Compose
 * reconciliation did not already return it. This keeps explicit single-app
 * mode free of Compose parsing while giving every deployment entry point the
 * same openship.json environment semantics.
 */
async function resolveLifecycleSourceEnv(
  ctx: RequestContext,
  project: Project,
  branch: string,
): Promise<ProjectSourceEnv | undefined> {
  if (isReleaseProvider(project.gitProvider)) return undefined;
  const localPath = env.CLOUD_MODE ? undefined : project.localPath?.trim();
  if (!localPath && (!project.gitOwner || !project.gitRepo)) return undefined;

  try {
    return localPath
      ? await resolveProjectSourceEnv(
          { source: "local", path: localPath },
          project.rootDirectory ?? "",
        )
      : await resolveProjectSourceEnv(
          {
            source: "git",
            provider: project.gitProvider ?? DEFAULT_GIT_PROVIDER,
            serverId: project.serverId ?? undefined,
            owner: project.gitOwner!,
            repo: project.gitRepo!,
            branch,
            ctx,
          },
          project.rootDirectory ?? "",
        );
  } catch (err) {
    const isEnoent = (err as NodeJS.ErrnoException)?.code === "ENOENT";
    if (localPath && isEnoent) {
      const composeRows = await listProjectComposeServices(project.id).catch((error) => {
        observeCaughtError(error, "platform/engine/modules/deployments/build.service");
        return [];
      });
      const isImageOnly =
        composeRows.length > 0 &&
        composeRows.every((s) => serviceKind(s) === "compose" && !s.build && Boolean(s.image));
      if (isImageOnly) {
        errorDiagnostics.warn(
          "platform/engine/modules/deployments/build.service",
          `[source-env] localPath "${localPath}" is inaccessible (${safeErrorMessage(err)}); keeping stored environment for ${project.id}.`,
        );
        return undefined;
      }
    }
    if (localPath) {
      throw new AppError(`Could not read project environment: ${safeErrorMessage(err)}`, 400);
    }
    errorDiagnostics.warn("platform/engine/modules/deployments/build.service", `[source-env] refresh skipped for ${project.id}:`, err);
    return undefined;
  }
}

/**
 * Single source of truth for a deployment's rollback context. Replaces the
 * blocks that were hand-copied (with divergent defaults) across
 * requestBuildAccess / triggerDeployment / redeployBuildSession / the webhook
 * push path.
 *
 *   - rollbackStrategy: explicit override wins, else the project default, else
 *     `"git"` (cheap re-clone at the prior commit; the unified default — set
 *     `project.defaultRollbackStrategy = "snapshot"` for instant artifact
 *     restore). createQueuedDeployment's backstop matches this same `"git"`.
 *   - commitShaBefore: explicit override wins, else the last successful deploy
 *     on this branch — the anchor a git-strategy rollback re-clones to.
 */
export async function resolveRollbackContext(
  project: Project,
  branch: string,
  override?: { rollbackStrategy?: "snapshot" | "git"; commitShaBefore?: string },
): Promise<{ rollbackStrategy: "snapshot" | "git"; commitShaBefore?: string }> {
  const rollbackStrategy =
    override?.rollbackStrategy ??
    (project.defaultRollbackStrategy as "snapshot" | "git" | undefined) ??
    "git";

  let commitShaBefore = override?.commitShaBefore;
  if (!commitShaBefore) {
    const lastGood = await repos.deployment
      .getLatestSuccessfulForBranch(project.id, branch)
      .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build.service"); return null; });
    commitShaBefore = lastGood?.commitSha ?? undefined;
  }

  return { rollbackStrategy, commitShaBefore };
}

/**
 * Single source of truth for a deployment snapshot's TARGET — deployTarget +
 * serverId + runtimeMode. Used by BOTH deploy entry points (requestBuildAccess
 * and triggerDeployment) so they can never diverge on where a project deploys.
 *
 * Precedence:
 *   - deployTarget: managed workspace binding (immutable without a migration)
 *       > explicit per-deploy override (the wizard picker) > workspaceId
 *       > project.serverId (the DURABLE server binding — survives a fresh/partial
 *         snapshot that a redeploy would otherwise resolve to "local")
 *       > the project's ACTIVE deployment's last target (what it runs on now)
 *       > undefined (host default, resolved later by the pipeline's resolver).
 *   - serverId: kept for connected servers and managed Cloud hosts. Direct
 *       Cloud/local targets discard stale server IDs from older snapshots.
 *   - runtimeMode: override > project.runtimeMode column > active-meta.
 */
export async function resolveSnapshotTarget(
  project: Project,
  override?: { deployTarget?: DeployTarget; serverId?: string; runtimeMode?: "bare" | "docker" },
): Promise<{ deployTarget?: DeployTarget; serverId?: string; runtimeMode?: "bare" | "docker"; clusterId?: string; clusterRuntimeId?: string; clusterProjectId?: string; clusterConfig?: import("@repo/core").ClusterWorkloadConfig }> {
  const managed = managedReleaseTarget(project);
  if (managed || isHostedTarget(override?.deployTarget)) {
    if (!managed || project.serverId || project.workspaceId || project.clusterId || override?.serverId ||
        (override?.deployTarget && override.deployTarget !== managed))
      throw new AppError("This project is bound to a different deployment destination.", 409, "MANAGED_RELEASE_TARGET");
    await assertProjectRoutingTarget(project, managed);
    return { deployTarget: managed };
  }
  const activeMeta = project.activeDeploymentId
    ? ((await findActiveDeployment(project).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build.service"); return null; }))
        ?.meta as DeploymentConfigSnapshot | null)
    : null;

  // Managed ownership pins the host. Otherwise preserve the existing override,
  // durable binding and historical snapshot precedence described above.
  let deployTarget: DeployTarget | undefined;
  if (project.workspaceId && ((override?.serverId && override.serverId !== project.serverId) ||
    (override?.deployTarget && override.deployTarget !== "cloud" && !(override.deployTarget === "server" && override.serverId === project.serverId))))
    throw new AppError("Changing this project's Cloud workspace requires a migration", 409, "CLOUD_WORKSPACE_TARGET_CONFLICT");
  if (project.workspaceId) deployTarget = "cloud";
  else if (override?.deployTarget) deployTarget = override.deployTarget;
  else if (project.clusterId) deployTarget = "cluster";
  else if (project.serverId) deployTarget = "server";
  else if (activeMeta?.deployTarget) deployTarget = activeMeta.deployTarget === "cluster" ? "local" : activeMeta.deployTarget;
  else if (activeMeta?.serverId) deployTarget = "server";

  await assertProjectRoutingTarget(project, deployTarget);

  if (project.clusterId && override?.deployTarget && override.deployTarget !== "cluster")
    throw new AppError("Change this project's cluster target in Topology before deploying to a different target.", 409, "CLUSTER_TARGET_CONFLICT");
  if (deployTarget === "cluster") {
    const clusterId = project.clusterId ?? activeMeta?.clusterId;
    if (!clusterId) throw new AppError("Choose a cluster in the project topology first.", 422, "CLUSTER_TARGET_REQUIRED");
    const { requireClusterDeploymentTarget } = await import("../../lib/cluster-deployment-target");
    const { runtime } = await requireClusterDeploymentTarget(project.organizationId, clusterId);
    return { deployTarget, serverId: undefined, runtimeMode: "docker", clusterId, clusterRuntimeId: runtime.id, clusterProjectId: project.id, clusterConfig: project.clusterConfig ?? { replicas: 1 } };
  }

  const serverId =
    project.workspaceId ? project.serverId ?? undefined : deployTarget === "server"
      ? (override?.serverId ?? project.serverId ?? activeMeta?.serverId ?? undefined)
      : undefined;

  if (deployTarget === "cloud" && (!project.workspaceId || !serverId))
    throw new AppError("Choose a managed server for this project before deploying", 409, "DEPLOYMENT_SERVER_REQUIRED");

  const runtimeMode =
    override?.runtimeMode ?? toRuntimeMode(project.runtimeMode) ?? activeMeta?.runtimeMode;

  if (process.env.OPENSHIP_NATIVE === "true" && process.env.OPENSHIP_NATIVE_ALLOW_HOST_EXECUTION !== "true") {
    const local = deployTarget === "local" || (!deployTarget && !env.CLOUD_MODE && env.DEPLOY_MODE !== "cloud");
    const server = serverId ? await requireOrgServer(serverId, project.organizationId) : null;
    const { isLocalHostRow } = await import("../../lib/box-org");
    if (local || (server && await isLocalHostRow(server)))
      throw new AppError("Host execution is disabled by this native installation's policy", 403, "HOST_EXECUTION_DISABLED");
  }

  return { deployTarget, serverId, runtimeMode, clusterId: undefined, clusterRuntimeId: undefined, clusterProjectId: undefined, clusterConfig: undefined };
}

function resolveRuntimeImage(project: Project): string {
  const stackId = (
    project.framework && project.framework in STACKS ? project.framework : "unknown"
  ) as StackId;

  // Only a STATIC site is served by the static (nginx) image. A worker is a normal
  // long-running container that happens to publish no port, so it runs the stack
  // base image exactly like a web app (#538-B) — routing through the workload axis
  // keeps this from mis-reading a worker's `hasServer=false` mirror as static.
  if (deploymentWorkload(project) === "static") {
    return getRuntimeImage("static", project.packageManager ?? undefined);
  }

  // Follows the buildImage detection stored on the project, so a pinned Ruby
  // cannot end up with a runtime on a different one (bundler installs into a
  // version-scoped path, so a mismatch leaves the runtime with no gems).
  return getRuntimeImage(
    stackId,
    project.packageManager ?? undefined,
    project.buildImage,
  );
}

/** Parse productionPaths from DB text (comma-separated) with STACKS fallback. */
function parseProductionPaths(
  raw: string | null | undefined,
  framework: string | null | undefined,
): string[] {
  if (raw)
    return raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  if (framework && framework in STACKS) {
    const paths = STACKS[framework as StackId] as StackDefinition;
    return paths.productionPaths ? [...paths.productionPaths] : [];
  }
  return [];
}

/** Encrypt a plaintext key-value map. Returns null if empty. */
export function encryptEnvVars(envVars?: Record<string, string>): Record<string, string> | null {
  if (!envVars || Object.keys(envVars).length === 0) return null;
  const encrypted: Record<string, string> = {};
  for (const [k, v] of Object.entries(envVars)) {
    encrypted[k] = encrypt(v);
  }
  return encrypted;
}

type StoredProjectEnv = {
  externalSecret?: unknown;
  key: string;
  value: string;
  isSecret: boolean;
};

/**
 * Resolve the env map submitted by the deploy wizard without destroying values
 * the browser was never allowed to read.
 *
 * The shared mask sentinel means "keep the stored value"; it is never itself an
 * environment value. Every real value, including an explicitly empty one, is
 * encrypted normally. A sentinel with no stored secret behind it is dropped.
 */
function resolveSubmittedProjectEnv(
  submitted: Record<string, string>,
  storedRows: StoredProjectEnv[],
): PersistableProjectEnv[] {
  const storedByKey = new Map(storedRows.map((row) => [row.key, row]));
  const rows: PersistableProjectEnv[] = [];

  for (const [key, submittedValue] of Object.entries(submitted)) {
    const stored = storedByKey.get(key);
    if (stored?.externalSecret) continue;
    const preservesUnreadableSecret = stored?.isSecret === true && isMaskedValue(submittedValue);

    if (isMaskedValue(submittedValue) && !preservesUnreadableSecret) {
      // The mask is a transport sentinel, never an environment value. With no
      // matching saved secret there is nothing safe to recover.
      continue;
    }

    rows.push({
      key,
      value: preservesUnreadableSecret ? stored.value : encrypt(submittedValue),
      isSecret: stored?.isSecret ?? looksLikeSecretKey(key),
    });
  }

  return rows;
}

type PersistableProjectEnv = { key: string; value: string; isSecret: boolean };
type SourceEnvInfo = ProjectSourceEnv;

function openshipEnvValue(value: OpenshipEnv[string]): { value: string; isSecret: boolean } {
  return typeof value === "string"
    ? { value, isSecret: false }
    : { value: value.value, isSecret: value.secret === true };
}

/**
 * Layer source-owned environment defaults underneath the project environment.
 *
 * The source is never trusted through the browser: `openship.json` and an
 * explicitly imported root `.env` arrive at build/access only as masked names,
 * then this server-side source scan recovers their values. Existing/supplied
 * project rows win. Newly inherited values are returned separately so callers
 * can persist them without replacing unrelated project-owned rows.
 */
async function mergeSourceEnvDefaults(
  project: Pick<Project, "id" | "cloudflareRelease">,
  environment: string,
  encryptedProjectEnv: Record<string, string> | null,
  sourceInfo: SourceEnvInfo | undefined,
  submitted?: Record<string, string>,
  selectedSourceEnvKeys: readonly string[] = [],
): Promise<{
  encrypted: Record<string, string> | null;
  additions: PersistableProjectEnv[];
}> {
  const projectId = project.id;
  const inherited = new Set(project.cloudflareRelease?.linkedWorker?.secrets ?? []);
  const encrypted = { ...(encryptedProjectEnv ?? {}) };
  const sourceDefaults = new Map<string, { value: string; isSecret: boolean }>();

  for (const [key, value] of Object.entries(sourceInfo?.openshipEnv ?? {})) {
    sourceDefaults.set(key, openshipEnvValue(value));
  }

  // A root `.env` remains opt-in. New clients send a values-free key list so an
  // existing project's full env map stays server-owned; masked entries in the
  // legacy full payload remain supported. Recover only those selected keys,
  // never every value discovered beside the source tree.
  const selectedRootEnvKeys = new Set(selectedSourceEnvKeys);
  for (const [key, value] of Object.entries(submitted ?? {})) {
    if (isMaskedValue(value)) selectedRootEnvKeys.add(key);
  }
  for (const key of selectedRootEnvKeys) {
    if (!sourceDefaults.has(key) && sourceInfo?.rootEnv && Object.hasOwn(sourceInfo.rootEnv, key)) {
      sourceDefaults.set(key, {
        value: sourceInfo.rootEnv[key]!,
        isSecret: looksLikeSecretKey(key),
      });
    }
  }

  const linkedKeys = new Set(sourceDefaults.size
    ? (await repos.project.listEnvVars(projectId, environment, null)).filter(row => row.externalSecret).map(row => row.key)
    : []);
  const additions: PersistableProjectEnv[] = [];
  for (const [key, source] of sourceDefaults) {
    if (Object.hasOwn(encrypted, key) || linkedKeys.has(key)) continue;
    // A source default must never become a linked secret, including one
    // being retired. This runs before any caller can persist additions.
    if (inherited.has(key))
      throw new ValidationError(
        "Remove the source default for the inherited Worker secret " + key + ".",
      );
    const row = { key, value: encrypt(source.value), isSecret: source.isSecret };
    encrypted[key] = row.value;
    additions.push(row);
  }

  return {
    encrypted: Object.keys(encrypted).length > 0 ? encrypted : null,
    additions,
  };
}

/**
 * Load a deployment + its project, refusing if their organizations don't
 * agree. The calling route's permission middleware already verified the
 * caller is a member of the deployment's org; this is a defense-in-depth
 * check against a deployment ever outliving a project moving orgs.
 */
export async function loadDeployment(deploymentId: string) {
  const dep = await repos.deployment.findById(deploymentId);
  if (!dep) throw new NotFoundError("Deployment", deploymentId);

  const project = await repos.project.findById(dep.projectId);
  if (!project) throw new NotFoundError("Deployment", deploymentId);

  if (dep.organizationId !== project.organizationId) {
    throw new NotFoundError("Deployment", deploymentId);
  }

  return { dep, project };
}

/** Throw if the project already has an in-progress deployment. */
export async function checkNoActiveBuild(projectId: string) {
  // The exact repository query includes a cancelled/terminal-looking row while
  // its claimed build worker is still unwinding. Status-only history paging can
  // neither prove worker completion nor guarantee the active row is on page 1.
  const [active] = await repos.deployment.listInFlightByProject(projectId);
  if (active && !["queued", "building", "deploying"].includes(active.status)) {
    const project = await repos.project.findById(projectId);
    const { recoverDeploymentExecution } = await import("./deployment-recovery");
    if (project && await recoverDeploymentExecution(active, project)) return;
  }
  if (active) {
    const cancelling = active.status === "cancelled";
    throw new AppError(
      cancelling
        ? `The previous deployment is still finishing cancellation (${active.id}). ` +
            "Wait a few seconds and retry; a parallel redeploy is blocked until its worker stops."
        : `A deployment is already in progress (${active.id}). Cancel it first or wait for it to complete.`,
      409, "DEPLOYMENT_IN_PROGRESS",
    );
  }
}

export async function createQueuedDeployment(opts: Parameters<typeof createQueuedDeploymentUnlocked>[0]) {
  // A service env apply owns the same lock until its replacement is durable.
  // Once a queued row exists, apply refuses it via listInFlightByProject, so
  // neither ordering can replace the same container concurrently.
  // Submission only changes DB state; the worker owns shared host admission.
  return withProjectStateLock(opts.projectId, async () => {
    // A retention sweep can win the lock after replay preflight.
    if (opts.meta.uploadedArtifact) assertArtifactTarget(opts.meta);
    if (!opts.newPublish) {
      if (opts.meta.uploadedArtifact && snapshotNeedsProjectSource(opts.meta))
        await verifyPublish(publishRoot(), opts.projectId, opts.meta.localPath, opts.meta.uploadedArtifact);
      return createQueuedDeploymentUnlocked(opts);
    }
    const id = opts.routingDnsPlan?.deploymentId ?? generateId("dep");
    return admitPublish({
      root: publishRoot(),
      projectId: opts.projectId,
      staging: opts.newPublish.staging,
      app: opts.newPublish.app,
      queue: localPath => createQueuedDeploymentUnlocked({
        ...opts, meta: { ...opts.meta, localPath },
      }, id),
      referenced: async () => !!(await repos.deployment.findById(id)),
    });
  });
}

async function createQueuedDeploymentUnlocked(opts: {
  /** Only the initial upload owns a new directory. Replays borrow their original input. */
  newPublish?: { staging: string; app: PreparedArtifact };
  /** Explicit domain attachment belongs only to this deployment request. */
  workerChange?: import("@repo/core").WorkerChange;
  hostingDomains?: DeploymentHostingDomain[];
  routingDnsPlan?: DeploymentDnsPlan;
  actionRequestId?: string;
  actionLeaseOwner?: string;
  previewAdmission?: { id: string; token: string };
  /** Internal, reviewed resource edit committed with deployment admission. */
  roleChanges?: import("@repo/db").DeploymentRoleChanges;
  resourceChanges?: DeploymentResourceChanges;
  projectId: string;
  /** Org that owns this deployment. Pass project.organizationId — the
   *  scoping key for the row. (Actor attribution lives on the audit
   *  layer, not on the deployment row.) */
  organizationId: string;
  branch: string;
  environment: string;
  framework: string;
  meta: DeploymentConfigSnapshot;
  envVars: Record<string, string> | null;
  /** Existing app URL when a configuration revision keeps its primary container. */
  preservedUrl?: string | null;
  commitSha?: string;
  commitMessage?: string;
  trigger?: string;
  /** Rollback policy for THIS deployment. Defaults to 'git' (matches
   *  resolveRollbackContext + the project default). */
  rollbackStrategy?: "snapshot" | "git";
  /** SHA active before this deploy — used by git-strategy rollback. */
  commitShaBefore?: string;
  /** Force-rebuild every service regardless of changed paths. */
  forceAll?: boolean;
  /** Smart per-service targeting — passed through to the executor via meta. */
  serviceIds?: string[];
  /** Subset of serviceIds to recreate WITHOUT rebuilding (env-only refresh). */
  refreshServiceIds?: string[];
  /**
   * Treat `serviceIds` as an EXCLUSIVE scope: a service outside it is never deployed,
   * never failed, and never reaped — not merely "carried forward if we can".
   *
   * The distinction is load-bearing. Carry-forward has exactly one source,
   * `previousByServiceId` off `project.activeDeploymentId`, so a project with NO previous
   * deployment cannot carry anything: an untargeted service that is enabled and has an
   * image falls straight through to a normal deploy. That is how a migration's
   * adopt-in-place reuse set got a SECOND container on the still-running originals' bare
   * volumes. Set this whenever the untargeted services must be untouchable regardless of
   * whether a previous release exists.
   */
  strictServiceScope?: boolean;
  /** Live base for path routing. Only these targets may keep unchanged images. */
  routedFromDeploymentId?: string | null;
  /** Changed-file paths traced for this version (file/root tracing). */
  changedPaths?: string[] | null;
  changedPathsTruncated?: boolean;
}, deploymentId = opts.routingDnsPlan?.deploymentId) {
  // Persist the smart-deploy serviceIds onto the snapshot so the
  // executor can find them without re-resolving from request scope.
  // Historical snapshots are configuration inputs for NEW releases. A worker receipt
  // belongs exclusively to the deployment that started that job.
  const {
    awsBuildId: _oldJob,
    awsPublication: _oldPublication,
    workerChange: _oldChange,
    cloudflarePublication: _oldWorker,
    cloudflareUpload: _oldUpload,
    cloudflareProgress: _oldProgress,
    hostingDomains: _oldDomains,
    hostingHostname: _oldHostname,
    hostingDnsCredentialId: _oldDns,
    hostingDnsReplacement: _oldReview,
    // Routing provenance describes one deployment's target subset; a reused
    // or forwarded snapshot must not inherit it (#2115).
    keepUnchangedTargets: _oldKeepUnchangedTargets,
    ...requestedMeta
  } = opts.meta;
  let meta: DeploymentConfigSnapshot = { ...requestedMeta, buildPhaseStartedAt: null };
  // A retry, rollback or redeploy must never reuse an earlier DNS approval.
  delete meta.routingDnsPlan;
  delete meta.routingDnsWarning;
  if (opts.routingDnsPlan) meta.routingDnsPlan = opts.routingDnsPlan;
  if (opts.workerChange) meta.workerChange = opts.workerChange;
  if (opts.hostingDomains?.length) meta.hostingDomains = opts.hostingDomains;
  if (isHostedTarget(meta.deployTarget)) {
    delete meta.deployWarning;
    const { validateManagedRelease, assertReleaseCanPublish } = await import("./managed-release");
    const owner = await repos.project.findByIdInOrganization(opts.projectId, opts.organizationId);
    if (!owner) throw new NotFoundError("Project", opts.projectId);
    assertReleaseCanPublish(owner);
    // The new version may already serve traffic even if retiring an old
    // subscription failed. Carry that exact approved transition forward
    // from the active receipt only, never from client or historical metadata.
    if (meta.cloudflareRelease && !meta.workerChange && owner.activeDeploymentId) {
      const active = await findActiveDeployment(owner);
      const saved = active?.meta as DeploymentConfigSnapshot | undefined;
      const pending = saved?.workerChange;
      const receipt = saved?.cloudflarePublication;
      if (pending && saved?.cloudflareProgress?.stage === "incomplete") {
        const { assertWorkerChange } = await import("../compute/cloudflare/change");
        assertWorkerChange(meta.cloudflareRelease, { previous: pending.next, next: pending.next });
        if (!receipt?.versionId || !receipt.revision)
          throw new ValidationError("Confirm the live Worker version.");
        meta.workerChange = {
          ...pending,
          activeId: owner.activeDeploymentId,
          repair: true,
          revision: receipt.revision,
          versionId: receipt.versionId,
        };
      }
    }
    validateManagedRelease(meta, !!opts.serviceIds?.length);
    if ((meta.awsRelease?.kind!=="compose" || meta.composeServices?.some(s=>s.enabled!==false && !!s.build)) && !/^[a-f0-9]{40}$/i.test(opts.commitSha ?? "")) throw new ValidationError("Select a resolved Git commit for this managed release.");
  }
  if (opts.serviceIds && opts.serviceIds.length > 0) {
    meta = { ...meta, targetServiceIds: opts.serviceIds };
  }
  if (opts.refreshServiceIds && opts.refreshServiceIds.length > 0) {
    meta = { ...meta, refreshServiceIds: opts.refreshServiceIds };
  }
  // Only meaningful WITH a scope — on its own it would describe an exclusion of nothing.
  if (opts.strictServiceScope && opts.serviceIds && opts.serviceIds.length > 0) {
    meta = { ...meta, strictServiceScope: true };
  }
  // Same scoping rule: routing provenance only describes a target subset.
  if (opts.routedFromDeploymentId !== undefined && opts.serviceIds?.length) {
    meta = { ...meta, keepUnchangedTargets: true };
  }

  // Plan entitlements, checked BEFORE the row exists so an out-of-allowance org
  // gets a clean 402 instead of a `failed` deployment to clean up. This is THE
  // enforcement point: every deploy entry funnels here — requestBuildAccess,
  // redeployBuildSession (which runs no preflight, so a preflight-only gate would
  // be bypassed by the Redeploy button and by apply-update) and
  // triggerDeployment (webhook push, incoming webhooks, service-connection
  // auto-redeploy). Both gates no-op unless CLOUD_MODE.
  await assertPlanAllowsDeployShape(opts.organizationId, {
    serverId: meta.serverId,
    workload: snapshotToClass(meta).workload,
    targetServiceIds: meta.targetServiceIds ?? null,
    // Workload alone is not enough: a compose/services project deploying ALL its
    // services carries no targetServiceIds, and if its `hasServer` is false the
    // workload resolves to "static" — so a container stack would read as a static
    // site. This is the same predicate the pipeline itself branches on, so the
    // gate and the executor can't disagree about what will run.
    usesServicePipeline: async () => {
      const project = await repos.project.findById(opts.projectId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build.service"); return null; });
      return project ? shouldUseProjectServicePipeline(project, meta.composeServices) : false;
    },
  }, meta.managedWorkspaceId ?? null);
  // An exact image refresh performs no build and must remain usable when the
  // monthly build allowance is exhausted. Workload eligibility is still checked.
  const { cloudDockerNeedsBuild } = await import("../../lib/resources");
  const needsBuild = meta.composeServices?.length
    ? cloudDockerNeedsBuild(meta.composeServices, strictRefreshImages(meta))
    : !meta.refreshAppDeploymentId && !meta.releaseImageRef;
  if (needsBuild) await assertBuildMinutesAvailable(opts.organizationId, meta.managedWorkspaceId ?? null, meta.serverId);
  const insertDeployment = async () => {
    if (env.CLOUD_MODE && resolveEffectiveTarget("cloud", meta) === "cloud") {
      const project = await repos.project.findByIdInOrganization(opts.projectId, opts.organizationId);
      if (!project) throw new AppError("Project not found", 404, "PROJECT_NOT_FOUND");
      if (project.staticPublisherKey) throw staticUploadProjectError();
      const mode = await resolveServicePipelineMode(project, meta);
      if (mode.useServicePipeline) {
        // An exclusive migration/service deployment must not validate dormant
        // routes belonging to services it will never activate.
        const targetNames = meta.strictServiceScope && meta.targetServiceIds?.length
          ? new Set((await repos.service.listByProject(project.id))
              .filter(service => meta.targetServiceIds!.includes(service.id)).map(service => service.name))
          : null;
        await assertFreeEndpointsAllowed(opts.organizationId,
          mode.servicePreflightServices.filter(service => service.enabled !== false && (!targetNames || targetNames.has(service.name)))
            .flatMap(service => resolveServicePublicEndpoints(service, { projectSlug: project.slug })), {
            capability: "managed-compose-domains", workspaceId: project.workspaceId,
            knownHostnames: (await repos.domain.listByProject(project.id)).map(domain => domain.hostname),
          });
      }
      const runsApplication = needsRunningApplication({
        workload: snapshotToClass(meta).workload,
        runtimeMode: meta.runtimeMode,
        cloudStaticHosting: meta.cloudStaticHosting,
        willRunServices: mode.useServicePipeline,
        hasPrebuiltImage: Boolean(meta.releaseImageRef),
      });
      meta = {
        ...meta,
        cloudApplicationSlot: !mode.useServicePipeline && runsApplication,
        cloudServiceSlots: mode.useServicePipeline
          ? mode.servicePreflightServices.filter(service => service.enabled !== false).map(service => service.name)
          : [],
      };
      await assertCloudDeploymentLimits(opts.organizationId, {
        projectId: opts.projectId,
        resources: meta.resources, buildResources: meta.buildResources,
        runsApplication,
        services: mode.useServicePipeline ? mode.servicePreflightServices : undefined,
        retainedImages: strictRefreshImages(meta),
      });

    }

    // Version is NOT assigned here. A version number represents a shipped
    // release (a successful deploy of a commit), so it's assigned in onSuccess —
    // per-commit, reusing the number when the same commit is redeployed. Failed
    // and in-flight deploys stay version=null and show no badge.

    // The insert is atomic against the one-active-per-project index: undefined
    // means another deployment won/holds the slot (raced past checkNoActiveBuild,
    // or a queued/building one already exists). Surface the same conflict as the
    // early-rejection path, so automatic admissions can wait for the slot.
    return repos.deployment.create({
      ...(deploymentId && { id: deploymentId }),
      projectId: opts.projectId,
      organizationId: opts.organizationId,
      branch: opts.branch,
      commitSha: opts.commitSha,
      commitMessage: opts.commitMessage,
      trigger: opts.trigger ?? "manual",
      actionRequestId: opts.actionRequestId,
      environment: opts.environment,
      ...(opts.preservedUrl !== undefined ? { url: opts.preservedUrl } : {}),
      framework: opts.framework,
      status: "queued",
      // Release/dist deploy identity, from the resolved snapshot. Like commit_sha
      // (not the human `version` counter): set at CREATE so it's queryable while
      // the build is in flight — drives new-version suppression + webhook dedupe.
      releaseVersion: meta.releaseVersion ?? null,
      meta,
      envVars: opts.envVars,
      // Default to git: most projects are GitHub-backed and re-cloning
      // at the previous commit_sha is cheaper than archiving artifacts.
      // Callers that need snapshot pass it explicitly (or set the
      // per-project default via project.defaultRollbackStrategy).
      rollbackStrategy: opts.rollbackStrategy ?? "git",
      commitShaBefore: opts.commitShaBefore,
      forceAll: opts.forceAll ?? false,
      queuedBuild: {
        expectedActiveDeploymentId: opts.routedFromDeploymentId,
        actionLeaseOwner: opts.actionLeaseOwner,
        previewAdmission: opts.previewAdmission,
        resourceChanges: opts.resourceChanges,
        roleChanges: opts.roleChanges,
      },
      changedPaths: opts.changedPaths ?? null,
      changedPathsTruncated: opts.changedPathsTruncated ?? false,
    });
  };
  const dep = env.CLOUD_MODE
    ? await createProvisionLock(`cloud:service-quota:${opts.organizationId}`).run(insertDeployment)
    : await insertDeployment();
  if (!dep) {
    throw new AppError(
      "Another deployment is already in progress for this project. Wait for it to finish or cancel it.",
      409, "DEPLOYMENT_IN_PROGRESS",
    );
  }

  // Supersede any lingering `reconciling` deployment for this project (a prior
  // connection-loss deploy that never got verified). This new deploy replaces
  // it, so mark the old one `failed` — status only, no container destroy: the
  // compose in-place replacement path handles the old containers, and an
  // unreachable host would just hang here. Best-effort.
  await repos.deployment
    .supersedeReconciling(opts.projectId, dep.id)
    .catch((err) =>
      errorDiagnostics.warn("platform/engine/modules/deployments/build.service", `[build] supersede reconciling for ${opts.projectId} failed:`, err),
    );

  // Creating a new deployment IS the decision on any prior partial-failure
  // "keep or reject" that's still pending for this project — retry / redeploy /
  // webhook all supersede it. Clear it at CREATE time (not deferred to
  // onDeploymentReady, which never fires if this build stays building or fails)
  // so the "Action Required" banner + modal disappear immediately and can't
  // re-arm the retry loop. Best-effort, matching supersedeReconciling above.
  await repos.deployment
    .supersedePendingDecisions(opts.projectId, dep.id)
    .catch((err) =>
      errorDiagnostics.warn("platform/engine/modules/deployments/build.service", `[build] supersede pending decisions for ${opts.projectId} failed:`, err),
    );

  return dep;
}

/** Subscribe to live build logs by deployment ID (dep_xxx). */
export { subscribe as subscribeToBuildSession } from "./session-manager";

/** Resolve a pending pipeline prompt (e.g. port conflict). */
export async function respondToPrompt(deploymentId: string, action: string): Promise<boolean> {
  await loadDeployment(deploymentId);
  return sessionManager.respondToPrompt(deploymentId, action);
}

/**
 * Default public endpoint for a deploy that supplied none: a free subdomain from
 * the project slug. Static sites route by path, server apps by port — an endpoint
 * with neither is dropped downstream (see deriveEnvironmentPublicEndpoints), so
 * pick the one the project's shape needs.
 */
function defaultFreeEndpoint(project: { slug: string; hasServer: boolean; port: number | null }): {
  domain: string;
  domainType: "free";
  port?: string;
  targetPath?: string;
} {
  return project.hasServer && project.port
    ? { domain: project.slug, domainType: "free", port: String(project.port) }
    : { domain: project.slug, domainType: "free", targetPath: "/" };
}

export async function requestBuildAccess(
  ctx: RequestContext,
  input: BuildAccessInput,
  /**
   * INTERNAL-only options — deliberately a second argument rather than fields on
   * `BuildAccessInput`, which is the wire body. These values can change which services
   * are touched or bypass normal artifact acquisition, so only server-side callers get
   * to set them.
   */
  internal?: {
    strictServiceScope?: boolean;
    /** One-time migration image pins, keyed by canonical service name. */
    handoverImages?: Record<string, string>;
    /** Single-app counterpart to `handoverImages`. */
    handoverAppImage?: string;
  },
) {
  const {
    projectId,
    branch,
    environment,
    envVars,
    sourceEnvKeys,
    publicEndpoints,
    buildStrategy,
    deployTarget,
    serverId,
    runtimeMode,
    serviceDeploymentMode,
    services,
    serviceIds,
    refreshServiceIds,
    cloudResourceTier,
    cloudResourceCustom,
    cloneStrategy,
  } = input;

  const project = await repos.project.findById(projectId);
  if (!project) {
    throw new NotFoundError("Project", projectId);
  }
  if (project.organizationId !== ctx.organizationId) throw new NotFoundError("Project", projectId);
  await assertProjectSourceAccess(ctx, project);
  const deployEnvironment = resolveDeploymentEnvironment(project, environment);
  if (runtimeMode === "bare") await assertDirectRuntimeAccess(ctx);
  const resolvedTarget = await resolveSnapshotTarget(project, {
    deployTarget,
    serverId,
    runtimeMode,
  });
  let workerChange: DeploymentConfigSnapshot["workerChange"];
  if (input.workerChange) {
    const { requireOrganizationAdmin } = await import("../../lib/organization-authorization");
    const { authorization } = await import("../../lib/authorization");
    await requireOrganizationAdmin(ctx);
    await authorization.authorize(
      { ...ctx, scopeMode: "fixed" },
      {
        resourceType: "server",
        resourceId: "*",
        action: "admin",
      },
    );
    const { assertWorkerChange } = await import("../compute/cloudflare/change");
    assertWorkerChange(project.cloudflareRelease, input.workerChange);
    const active = await findActiveDeployment(project);
    const current = active?.meta as DeploymentConfigSnapshot | undefined;
    // The client identifies the exact deployment it reviewed. Derive the
    // immutable Cloudflare receipt from that row instead of trusting the client.
    if (input.workerChange.activeId !== active?.id)
      throw new AppError(
        "The active Worker changed. Refresh and review it again.",
        409,
        "WORKER_CHANGE_CONFLICT",
      );
    const receipt = current?.cloudflarePublication;
    if (
      project.framework !== "cloudflare-worker" ||
      !active ||
      active.status !== "ready" ||
      !receipt?.versionId ||
      !receipt.revision ||
      current?.cloudflareProgress?.stage !== "verified"
    )
      throw new ValidationError(
        "Verify the active Worker deployment before changing its settings.",
      );
    assertWorkerChange(current.cloudflareRelease, input.workerChange);
    workerChange = {
      previous: project.cloudflareRelease!,
      next: input.workerChange.next,
      activeId: active.id,
      ...(input.workerChange.secretActions && { secretActions: input.workerChange.secretActions }),
      revision: receipt.revision,
      versionId: receipt.versionId,
    };
  }
  if (input.hostingDomain && input.hostingDomains)
    throw new ValidationError("Submit custom domains in one list.");
  const requestedDomains = input.hostingDomains ?? (input.hostingDomain ? [input.hostingDomain] : []);
  const hostingDomains: DeploymentHostingDomain[] = [];
  if (requestedDomains.some(route => route.dnsCredentialId) || input.routingDns?.length) {
    const { requireRoutingDnsAccess } = await import("../projects/hosting-domain-access");
    await requireRoutingDnsAccess(ctx);
  }
  if (requestedDomains.length) {
    const destination = managedDestination(project);
    if (!destination || destination.provider !== resolvedTarget.deployTarget)
      throw new ValidationError("Choose a managed hosting destination for these custom domains.");
    const { reviewHostingDomain } = await import("../projects/hosting-domain-access");
    const seen = new Set<string>();
    for (const route of requestedDomains) {
      const reviewed = await reviewHostingDomain(ctx.organizationId, project.id, destination, route);
      if (seen.has(reviewed.hostname)) throw new ValidationError(`The hostname ${reviewed.hostname} is listed twice.`);
      seen.add(reviewed.hostname);
      hostingDomains.push(reviewed);
    }
  }
  if (resolvedTarget.deployTarget === "cloud" && buildStrategy === "local")
    throw new AppError("Managed servers build on the selected server. Choose a server build to continue.", 400, "MANAGED_SERVER_BUILD_STRATEGY");
  if (process.env.OPENSHIP_NATIVE === "true" && process.env.OPENSHIP_NATIVE_ALLOW_HOST_EXECUTION !== "true") {
    if (buildStrategy === "local" || deployTarget === "local")
      throw new AppError("Host execution is disabled by this native installation's policy", 403, "HOST_EXECUTION_DISABLED");
  }
  // Validate an explicit host-root capability before compose reconciliation,
  // route persistence, or deployment-row creation. Runtime/preflight reuse the
  // same guard; this early call makes invalid/foreign targeting atomic even for
  // public repositories and folder uploads that need no Git credential probe.
  if (serverId) await requireOrgServer(serverId, ctx.organizationId);
  // Org-membership is verified by the route-level requirePermission
  // middleware before this is reached.
  // GitHub access gate: default-deny for everyone but the org owner —
  // a member can deploy a GitHub-backed project only when granted this
  // repo. Hard-stop here so they can't fall through to their personal
  // token on a local build (owner-control bypass) or fail mid-build.
  await assertProjectRepositoryAccess(ctx, project);

  await checkNoActiveBuild(project.id);

  // Folder-upload: resolve the session UP FRONT — its scanned compose services
  // feed the service-mode decision below. The snapshot mutations it drives still
  // happen further down, after target resolution (which the upload mode overrides).
  const uploadSession = projectUploadSession(input.uploadSessionId, ctx, project, resolvedTarget.serverId);
  const artifact = uploadSession?.artifactUpload ? selectedArtifact(uploadSession) : undefined;
  if (uploadSession) {
    if (artifact) {
      assertArtifactTarget(resolvedTarget);
      assertArtifactProject(project);
      if (uploadSession.serverId && uploadSession.serverId !== resolvedTarget.serverId)
        throw new ValidationError("This artifact was uploaded for another server.");
      if (services?.length || serviceIds?.length || internal?.handoverAppImage || internal?.handoverImages)
        throw new ValidationError("Artifact uploads require a single application.");
      resolvedTarget.runtimeMode = "docker";
    }
    uploadSession.projectId = project.id;
  }

  // Resolve the deployment's project environment before parsing Compose. Image
  // interpolation is part of deployment configuration, so the source refresh
  // and the eventual build must see the exact same values. Keep the encrypted
  // map for the deployment row and decrypt only the in-memory interpolation copy.
  const connectedEnv = await (await import("../projects/project-connection.service")).refreshConnectionEnv(ctx, project.id, deployEnvironment);
  const storedRows = await repos.project.listEnvVars(project.id, deployEnvironment, null);
  const savedEnv = captureProjectEnv(storedRows);
  const envPhases = { ...savedEnv.phases, ...input.envPhases };
  // The wizard may submit only edited values. Connections take precedence over its cached copy.
  const submittedProjectEnv = envVars && Object.keys(envVars).length
    ? resolveSubmittedProjectEnv({ ...envVars, ...connectedEnv }, storedRows)
    : [];
  const values = { ...savedEnv.values, ...Object.fromEntries(submittedProjectEnv.map(row => [row.key, row.value])) };
  let deploymentEnvVars = Object.keys(values).length ? values : null;
  // Transfers belong to this deployment until the publication transaction
  // promotes them. Do not leak a failed attempt into later ordinary builds.
  const transfers = new Set(
    workerChange?.secretActions?.filter((row) => row.action === "manage").map((row) => row.name),
  );
  for (const name of project.cloudflareRelease?.linkedWorker?.secrets ?? []) {
    if (
      Object.hasOwn(deploymentEnvVars ?? {}, name) &&
      (!transfers.has(name) || envPhases[name] !== "runtime")
    )
      throw new ValidationError(
        "Only approved transfers may set inherited Worker secrets. Use a runtime-only variable for " +
          name +
          ".",
      );
  }
  const composeInterpolationEnv = decryptEnvMap(
    envForPhase(deploymentEnvVars ?? {}, envPhases, "build"),
  );

  // A folder scan happens before the wizard collects project env. Re-read the
  // exact staged source now, against the deployment's frozen env, so Compose's
  // adjacent `.env` and the submitted project values participate in ONE
  // interpolation pass. Session-held parser output remains the comparison base
  // that lets us distinguish an unchanged preview from a literal caller edit.
  const initialUploadServices = uploadSession?.services ?? [];
  let refreshedUploadServices: DeployableService[] | undefined;
  let sourceInfo: SourceEnvInfo | undefined =
    uploadSession &&
    (uploadSession.rootEnv !== undefined || uploadSession.openshipEnv !== undefined)
      ? {
          rootEnv: uploadSession.rootEnv,
          openshipEnv: uploadSession.openshipEnv,
        }
      : undefined;
  if (uploadSession && serviceDeploymentMode !== "single" && uploadSession.services !== undefined) {
    try {
      const { scanFolderSession } = await import("../projects/folder/folder.service");
      const refreshed = await scanFolderSession(uploadSession, {
        env: composeInterpolationEnv,
        composePath: project.composePath ?? undefined,
        rememberServices: false,
      });
      sourceInfo = refreshed;
      refreshedUploadServices = refreshed.services;
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/deployments/build.service");
      throw new AppError(
        `Could not refresh the uploaded Compose source: ${safeErrorMessage(err)}`,
        400,
      );
    }
  }

  // The uploaded folder's compose file is the only description a new folder
  // deploy has of its service set. Adopt the refreshed scan when neither the
  // request nor the canonical table has rows yet.
  // `imageTemplate` and `commandTemplate` (#1613) are parser provenance, never
  // client authority. Strip any copy supplied on the wire; the canonical repo
  // row / server-side upload scan below is the only producer allowed to
  // attach them again.
  let effectiveServices: DeployableService[] | undefined = services?.map((service) =>
    serviceKind(service) === "compose"
      ? withComposeSourceFields(service, {
          image: service.image, command: service.command, commandArgv: service.commandArgv,
          advanced: undefined,
        }, ["image", "command", "buildTargetTemplate"])
      : service,
  );
  if (
    !effectiveServices?.length &&
    serviceDeploymentMode !== "single" &&
    refreshedUploadServices?.length &&
    (await listProjectComposeServices(project.id)).length === 0
  ) {
    effectiveServices = refreshedUploadServices;
  }

  const resolvedBranch = await resolveProjectBranch(ctx, project, branch);
  // Pin the source checked by the review gate and the source built by the worker
  // to the same commit, even if the branch moves while this request is running.
  const { commitSha, commitMessage } = await resolveLatestCommitInfo(ctx, project, resolvedBranch);

  // Reconcile the repo's compose BEFORE resolving the service set — the third
  // deploy entry point (alongside redeployBuildSession + triggerDeployment) that
  // must do this. Without it a deploy only ever sees the CURRENT service rows, so
  // a repo compose service that isn't in the collection yet (e.g. a migrated
  // stack whose repo adds `redis`) is never created or deployed. reconcileFromCompose
  // CREATES the missing ones (native) and, for freshly-adopted rows (importedSpec
  // null), bootstraps their baseline while KEEPING the adopted image — so mapped
  // services reuse their running image (no rebuild) and everything else in the
  // compose is taken from the repo. An explicit single-app deploy is an
  // authoritative topology choice: do not parse, materialize, or validate the
  // declared compose file behind the caller's back.
  const initialComposeServices = !uploadSession && effectiveServices?.length && serviceDeploymentMode !== "single"
    ? projectServicesToDeployableServices(await listProjectComposeServices(project.id))
    : [];
  let scannedServices: ProjectInfo["services"];
  if (serviceDeploymentMode !== "single") {
    const reconciled = await reconcileComposeSource(ctx, project, commitSha ?? resolvedBranch, {
      composeRevision: input.composeRevision,
      interpolationEnv: composeInterpolationEnv,
    });
    sourceInfo ??= reconciled;
    scannedServices = reconciled?.services;
  }

  if (!sourceInfo) {
    if (uploadSession) {
      try {
        const { resolveFolderSessionSourceEnv } = await import("../projects/folder/folder.service");
        sourceInfo = await resolveFolderSessionSourceEnv(
          uploadSession,
          project.rootDirectory ?? "",
        );
      } catch (err) {
        observeCaughtError(err, "platform/engine/modules/deployments/build.service");
        throw new AppError(
          `Could not read uploaded project environment: ${safeErrorMessage(err)}`,
          400,
        );
      }
    } else {
      sourceInfo = await resolveLifecycleSourceEnv(ctx, project, resolvedBranch);
    }
  }

  // `openship.json.env` is a source-owned DEFAULT layer. Resolve it again from
  // the trusted source here (never from the masked browser payload), put saved /
  // explicitly submitted project values above it, and freeze the result onto
  // this deployment. This is the missing link in #795: the downstream Docker
  // adapter already consumes deployment env as build args, but the declared
  // values previously never entered that snapshot.
  const sourceEnv = await mergeSourceEnvDefaults(
    project,
    deployEnvironment,
    deploymentEnvVars,
    sourceInfo,
    envVars,
    sourceEnvKeys,
  );
  deploymentEnvVars = sourceEnv.encrypted;
  for (const key of Object.keys(input.envPhases ?? {})) {
    if (!Object.hasOwn(deploymentEnvVars ?? {}, key)) {
      throw new AppError(`Unknown deployment variable "${key}"`, 400);
    }
  }

  // Source interpolation and the wizard payload have different ownership. The
  // source owns `image` + its raw expression; the wizard owns routing/runtime
  // edits. Merge after reconciliation so a stale browser scan cannot overwrite
  // the value just resolved from this deployment's env. Folder uploads use the
  // initial session scan as their edit baseline and the final-env re-scan as
  // their source of truth.
  if (serviceDeploymentMode !== "single") {
    const canonicalRows = await listProjectComposeServices(project.id);
    const canonicalServices = projectServicesToDeployableServices(canonicalRows);

    if (refreshedUploadServices) {
      let current = effectiveServices;
      if (!current?.length && canonicalServices.length > 0) {
        current = canonicalServices.filter((service) => service.enabled !== false);
      }
      if (!current?.length) current = refreshedUploadServices;

      // With no explicit request list, newly discovered services belong to the
      // uploaded source too. An explicit list remains an intentional topology
      // selection (the wizard supports removing a service before deploy).
      if (!services?.length) {
        const names = new Set(current.map((service) => service.name));
        current = [
          ...current,
          ...refreshedUploadServices.filter((service) => !names.has(service.name)),
        ];
      }

      const merged = mergeRefreshedFolderBuildSource(
        current,
        initialUploadServices,
        refreshedUploadServices,
      );
      if (effectiveServices?.length || !sameComposeSource(current, merged)) {
        effectiveServices = merged;
      }
    } else if (effectiveServices?.length && canonicalServices.length > 0) {
      effectiveServices = mergeCanonicalComposeBuildSource(effectiveServices, canonicalServices, initialComposeServices);
    }
  }

  // Migration handover refs bypass build/pull, so they are both internal-only
  // and validated before any route or deployment write. The map is
  // keyed by the canonical service name consumed by pinnedServiceImage; a typo
  // must fail closed instead of silently rebuilding a transferred image.
  const handoverImages = internal?.handoverImages;
  const handoverAppImage = internal?.handoverAppImage?.trim();
  if (
    (handoverImages && Object.keys(handoverImages).length > 0) ||
    internal?.handoverAppImage !== undefined
  ) {
    const persistedServices = await listProjectComposeServices(project.id);
    const knownServiceNames = new Set([
      ...persistedServices.map((service) => service.name),
      ...(effectiveServices ?? []).map((service) => service.name),
    ]);
    const invalidEntries = Object.entries(handoverImages ?? {}).filter(
      ([name, ref]) => !knownServiceNames.has(name) || !ref.trim() || ref.trim().startsWith("/"),
    );
    if (invalidEntries.length > 0) {
      throw new AppError(
        `Invalid migration image handover for service${invalidEntries.length === 1 ? "" : "s"}: ${invalidEntries
          .map(([name]) => name)
          .join(", ")}`,
        400,
      );
    }
    if (
      internal?.handoverAppImage !== undefined &&
      (!handoverAppImage || handoverAppImage.startsWith("/"))
    ) {
      throw new AppError("Invalid migration application image handover", 400);
    }
  }

  // A deploy form is an overlay, including when an older tab omits some service
  // variables. Recover masked values and retain unsubmitted saved values before
  // freezing the snapshot. The stored row outranks a stale upload preview.
  if (effectiveServices?.length) {
    const previews = new Map(scannedServices?.map(service => [service.name, service]));
    const sourceByName = new Map<string, ReturnType<typeof toComposeSpec>>();
    const realArgsByName = new Map<string, Record<string, string | null>>();
    for (const s of uploadSession?.services ?? []) {
      sourceByName.set(s.name, toComposeSpec(s));
    }
    for (const s of await listProjectComposeServices(project.id)) {
      sourceByName.set(s.name, toComposeSpec(s));
      realArgsByName.set(s.name, s.buildArgs ?? {});
    }
    for (const s of uploadSession?.services ?? []) {
      if (s.name && s.buildArgs) realArgsByName.set(s.name, s.buildArgs);
    }
    effectiveServices = effectiveServices.map((s) => {
      const source = serviceKind(s) === "compose" ? sourceByName.get(s.name) : undefined;
      const environment = mergeServiceEnv(source?.environment, s.environment);
      const preview = previews.get(s.name);
      const templateKeys = new Set(s.advanced?.environmentTemplateKeys ?? []);
      for (const key of source?.advanced?.environmentTemplateKeys ?? []) {
        // The wizard echoes the scan's resolved preview. Restore the expression
        // only when both the submitted preview and the canonical source match.
        const expression = preview?.environmentTemplates?.[key];
        if (expression !== undefined && expression === source?.environment?.[key] &&
            s.environment?.[key] === preview?.environment?.[key]) {
          environment[key] = expression;
        }
        if (environment[key] === source?.environment?.[key]) templateKeys.add(key);
        else templateKeys.delete(key);
      }
      const hasTemplateMarker =
        Object.hasOwn(s.advanced ?? {}, "environmentTemplateKeys") ||
        Object.hasOwn(source?.advanced ?? {}, "environmentTemplateKeys");
      const overrideKeys = [
        ...new Set([
          ...(source?.advanced?.environmentOverrideKeys ?? []),
          ...(s.advanced?.environmentOverrideKeys ?? []),
        ]),
      ];
      return {
        ...s,
        environment,
        ...((hasTemplateMarker || overrideKeys.length) && {
          advanced: mergeAdvanced(s.advanced ?? null, {
            ...(hasTemplateMarker && { environmentTemplateKeys: [...templateKeys] }),
            ...(overrideKeys.length > 0 && { environmentOverrideKeys: overrideKeys }),
          }),
        }),
        ...(hasMaskedValue(s.buildArgs) && {
          buildArgs: unmaskBuildArgs(s.buildArgs, realArgsByName.get(s.name)),
        }),
      };
    });
  }

  const projectDomains = await listProjectRouteRows(project.id);
  let routeState = await resolveProjectRouteState(project, { projectDomains });
  const snapshot = buildConfigSnapshot(project, resolvedBranch);
  snapshot.envPhases = envPhases;

  // Release/dist source: resolve version → prebuilt dist dir → snapshot.localPath
  // (no build). Runs here, not in the sync buildConfigSnapshot, because the
  // cache-miss path downloads. Everything downstream sees a plain localPath deploy.
  if (isReleaseProvider(project.gitProvider)) {
    await applyReleaseSourceToSnapshot(project, snapshot, { ctx });
  }

  // Caller-supplied endpoints win. If the caller omitted them (an MCP/API deploy)
  // AND the project has no route yet, default a free subdomain from the project
  // slug — otherwise a static deploy creates an UNBOUND page (404) and a server
  // deploy gets no public URL. The dashboard wizard always sends one; this is parity.
  //
  // NOT for services projects: a services deploy exposes PER SERVICE (each row
  // carries its own publicEndpoints), so there is no project-level domain to
  // default. An internal-only services stack (e.g. a migrated postgres/redis)
  // must deploy with no public route — defaulting a free .opsh.io project domain
  // here made self-hosted migration fail preflight (free domains need cloud edge).
  // A service-FIRST project (docker-compose / services framework) is a services
  // deploy even when this request carries no service list — its rows already
  // describe the set. Keyed on the project's own framework, so a normal app that
  // merely had a sidecar service added still defaults its project domain below.
  const isServicesDeploy =
    serviceDeploymentMode === "services" ||
    !!effectiveServices?.length ||
    (serviceDeploymentMode !== "single" && isMultiServiceProject(project));
  let nextPublicEndpoints = publicEndpoints;
  if (
    !managedReleaseTarget(project) && nextPublicEndpoints === undefined &&
    routeState.publicEndpoints.length === 0 &&
    // A prebuilt upload carries no routing intent. Keep it private until
    // the caller selects a domain, including on an offline installation.
    !artifact &&
    !isServicesDeploy &&
    // A worker is reached by nothing — it gets no default free subdomain (#538-B).
    // The route layer (project-route.service) also refuses to route one, but not
    // manufacturing the endpoint here keeps a portless deploy from ever synthesizing
    // a route it can't answer.
    deploymentWorkload(project) !== "worker"
  ) {
    nextPublicEndpoints = [defaultFreeEndpoint(project)];
  }

  if (nextPublicEndpoints !== undefined) {
    const routing = await syncProjectRouteState(project, {
      projectDomains,
      nextPublicEndpoints,
      slug: routeState.publicEndpoints.find((endpoint) => endpoint.domainType === "free")?.domain,
      // A deploy must never delete or null a user's custom domain, even
      // if this deploy's endpoint set omitted it or lost its port (e.g. a target
      // that mis-resolved to "local"). Pending verification is still durable
      // user configuration. The Domains editor keeps the default (off), so an
      // explicit removal there still applies.
      preserveCustomDomains: true,
    });
    routeState = routing;
  }

  const requestedServiceMode =
    serviceDeploymentMode === "single"
      ? "single"
      : serviceDeploymentMode === "services" || effectiveServices?.length
        ? "services"
        : undefined;

  if (requestedServiceMode) {
    snapshot.serviceDeploymentMode = requestedServiceMode;
  }
  // Migration image handover (one-time): mapped services deploy from their
  // transferred/running image with no build/pull. Only ever set by the migration
  // orchestrator's first deploy; a normal deploy leaves it unset → native build/pull.
  if (handoverImages && Object.keys(handoverImages).length > 0) {
    snapshot.handoverImages = Object.fromEntries(
      Object.entries(handoverImages).map(([name, ref]) => [name, ref.trim()]),
    );
  }
  if (handoverAppImage) snapshot.handoverAppImage = handoverAppImage;
  if (requestedServiceMode === "services" && effectiveServices?.length) {
    snapshot.composeServices = effectiveServices;
    // Persist compose services to the canonical service table NOW, at
    // deploy-request time — not only deep inside the compose pipeline. A build
    // that FAILS before the pipeline's own sync (clone/prepare error, image
    // pull, etc.) would otherwise leave the project with ZERO service rows, so
    // the config-edit wizard (which reads the service table) collapses to
    // single-app even though the compose config is right here. syncFromCompose
    // is idempotent and strictly owns compose rows, so filter out monorepo
    // entries (they'd create ghost compose rows) exactly like the pipeline does.
    // Best-effort: a persist failure must never block the deploy.
    const composeOnly = effectiveServices.filter((s) => serviceKind(s) === "compose");
    if (composeOnly.length) {
      const storedServices = await repos.service.listByProject(project.id);
      await assertServiceRedirects(project, composeOnly);
      const routes = composeEndpointChanges(composeOnly, storedServices);
      await assertFreeEndpointsAllowed(project.organizationId, routes.endpoints, {
        capability: "managed-compose-domains", workspaceId: project.workspaceId,
        knownHostnames: routes.knownHostnames,
      });
      // #342: these rows' custom hostnames become vhosts like any other, so they
      // carry the same shape gate as the service editors — and it runs on the set
      // ACTUALLY persisted, which includes the compose a folder upload adopts when
      // the request body carried no `services`. Net-new only: a deploy that echoes
      // back a hostname the rows already hold is never refused (a deploy is not the
      // place to enforce a cleanup). The project's OWN publicEndpoints are gated by
      // syncProjectRouteState further down. Costs a query only when a custom service
      // hostname is actually declared; throws BEFORE the best-effort persist below.
      if (customHostnamesOf(composeOnly).length) {
        assertValidCustomDomains(composeOnly, { known: customHostnamesOf(storedServices) });
      }
      await repos.service
        // removeMissing: false — deploy-time sync creates and updates only. A
        // service dropped from the compose file is removed by the explicit
        // reconcile path, which can tell an intentional deletion from a stale
        // snapshot; deleting here cascades its deploy history and orphans its
        // running container (see syncFromCompose's docblock).
        .syncFromCompose(project.id, composeOnly, { removeMissing: false })
        .catch((err) =>
          errorDiagnostics.warn("platform/engine/modules/deployments/build.service",
            `[requestBuildAccess] failed to persist compose services: ${safeErrorMessage(err)}`, err,
          ),
        );
    }
  }
  // Classify against the resolved destination so an explicit Cloud/cluster
  // choice cannot be mistaken for a self-hosted primary app.
  Object.assign(snapshot, resolvedTarget);
  const serviceMode = await resolveServicePipelineMode(
    project,
    snapshot,
  );
  const { useServicePipeline, servicePreflightServices } = serviceMode;
  await assertBuildRuntimeAccess(ctx, snapshot, useServicePipeline || !!serviceMode.primaryApp);
  freezeResolvedServicePipeline(snapshot, serviceMode);

  // Keep the validated upload capability with the snapshot. Cloud transfers
  // only the session's source; a persisted path alone grants no filesystem access.
  if (artifact) {
    if (useServicePipeline || serviceMode.primaryApp)
      throw new ValidationError("Artifact uploads require a single application.");
    // Only the queued record gets the durable path, under the project lock.
    applyUploadedArtifact(snapshot, artifact.artifact, uploadSession?.stagingDir);
  } else if (uploadSession) {
    snapshot.localPath = uploadSession.stagingDir;
    snapshot.uploadSessionId = uploadSession.id;
  }

  // Persist an EXPLICIT runtime-isolation choice (the deploy "sandbox vs direct"
  // modal pick) onto the project so it STICKS. Without this the choice lives only
  // in this one deployment's snapshot: the modal re-asks every deploy, a later
  // config-save reads project.runtimeMode (still null) and writes the host
  // default, and a redeploy then resolves to that default (bare) — silently
  // flipping a docker/sandbox project to direct-on-host. Best-effort: a failed
  // persist must not block the deploy. Only write when it actually changed.
  if ((runtimeMode === "bare" || runtimeMode === "docker") && runtimeMode !== project.runtimeMode) {
    await repos.project
      .update(project.id, { runtimeMode })
      .catch((err) =>
        errorDiagnostics.warn("platform/engine/modules/deployments/build.service",
          `[requestBuildAccess] failed to persist runtimeMode: ${safeErrorMessage(err)}`, err,
        ),
      );
  }

  // Resolve effective build strategy via settings service.
  // Pass deployTarget so that — absent an explicit per-deploy choice — the
  // cloud target defaults to a cloud-side build (right toolchain, no host
  // resource burn). See settingsService.resolveStrategy priority chain.
  snapshot.buildStrategy = await settingsService.resolveStrategy(
    snapshot.framework,
    buildStrategy ?? snapshot.buildStrategy,
    { deployTarget: snapshot.deployTarget },
  );
  // Git-credential forwarding is now a GENERIC per-operator preference (Settings →
  // Clone credentials), not a per-deploy toggle. Source it from the deploying
  // user's setting as an EXPLICIT boolean: clone-plan treats `!== false` as
  // eligible, so leaving it undefined when the setting is off would silently
  // re-enable the relay on desktop. The build pipeline still enforces desktop +
  // server-build + SSH gating before opening the relay.
  snapshot.forwardGitCredentials = await settingsService.getForwardGitToServer(ctx.userId);
  // Per-deploy clone location. "server" makes a docker deploy clone on the build
  // host (relay on desktop, token otherwise); the pipeline gates it. Default
  // "api-host" (clone on the orchestrator + transfer) when unset.
  if (cloneStrategy === "server" || cloneStrategy === "api-host") {
    snapshot.cloneStrategy = cloneStrategy;
  }

  // Cloud power is a container ceiling inside the selected server. It never
  // allocates another VM. Bare applications share the host's resources directly.
  if (
    snapshot.deployTarget === "cloud" &&
    !(
      snapshot.cloudStaticHosting === "pages" &&
      snapshotToClass(snapshot).workload === "static" &&
      !useServicePipeline &&
      !snapshot.releaseImageRef
    ) &&
    ((snapshot.cloudStaticHosting === "server" && snapshotToClass(snapshot).workload === "static") ||
      snapshot.runtimeMode !== "bare" ||
      useServicePipeline ||
      snapshot.framework === "docker" ||
      snapshot.releaseImageRef) &&
    cloudResourceTier
  ) {
    try {
      snapshot.resources = decodeResources(cloudResourceTier === "custom"
        ? cloudResourceCustom ?? {}
        : resolveTierResources(cloudResourceTier));
    } catch (error) {
      observeCaughtError(error, "platform/engine/modules/deployments/build.service");
      throw new ValidationError(error instanceof Error ? error.message : "Invalid resource limits");
    }
    await assertPlanAllowsResourceTier(ctx.organizationId, snapshot.resources,
      snapshot.managedWorkspaceId ?? project.workspaceId ?? null, snapshot.serverId);
  }

  // ── Preflight: validate config + domain before creating any resources ──
  await runDeploymentPreflight(snapshot, routeState, {
    ctx,
    needsDomainAccess: hostingDomains.length > 0,
    composeServices: servicePreflightServices,
    multiService: useServicePipeline,
    gitProvider: project.gitProvider,
    gitOwner: project.gitOwner,
    projectId: project.id,
    // Catalog apps receive an advisory host-capacity check.
    appTemplateId: project.appTemplateId,
  });

  // ── Resolve rollback context (shared helper — single default) ─────────
  const { rollbackStrategy, commitShaBefore } = await resolveRollbackContext(
    project,
    snapshot.branch,
  );

  let routingDnsPlan: DeploymentDnsPlan | undefined;
  if (input.routingDns?.length) {
    if (managedReleaseTarget(project)) throw new ValidationError("Use the hosting domain for managed hosting DNS.");
    const { reviewDeploymentDns } = await import("./deployment-dns");
    routingDnsPlan = await reviewDeploymentDns(ctx, project, input.routingDns, snapshot.serverId);
  }

  const dep = await createQueuedDeployment({
    ...(artifact && { newPublish: { staging: snapshot.localPath!, app: artifact } }),
    hostingDomains,
    workerChange,
    routingDnsPlan,
    projectId: project.id,
    organizationId: project.organizationId,
    branch: snapshot.branch,
    commitSha,
    commitMessage,
    environment: deployEnvironment,
    framework: snapshot.framework,
    meta: await metaWithPrevious(snapshot, project),
    envVars: deploymentEnvVars,
    rollbackStrategy,
    commitShaBefore,
    // Service-scoped folder-upload/MCP deploy: only these services are (re)built;
    // the rest carry forward on their existing containers. Without this a
    // folder-upload deploy rebuilt the WHOLE stack and needlessly recreated
    // stateful services (DBs/caches) on an unrelated change.
    serviceIds,
    refreshServiceIds,
    strictServiceScope: internal?.strictServiceScope,
  });

  // Store env vars on project as "latest defaults"
  const defaults = submittedProjectEnv.filter((row) => !transfers.has(row.key));
  // Imported .env defaults receive their phase in the insert below.
  const additions = new Set(sourceEnv.additions.map((row) => row.key));
  const editedPhases = Object.fromEntries(
    Object.entries(input.envPhases ?? {}).filter(
      ([key]) => !additions.has(key) && !transfers.has(key),
    ),
  );
  if (defaults.length || Object.keys(editedPhases).length)
    await repos.project.mergeEnvVars(
      project.id,
      deployEnvironment,
      defaults,
      [],
      null,
      editedPhases,
    );
  if (sourceEnv.additions.length > 0) {
    // Add only missing source defaults after the optional wizard overlay.
    // This preserves the ownership rule: a saved/operator value always wins,
    // while headless and folder deploys gain newly declared defaults.
    await repos.project.fillMissingEnvVars(project.id, deployEnvironment, sourceEnv.additions.map(row => ({
      ...row, phase: Object.hasOwn(envPhases, row.key) ? envPhases[row.key] : "both",
    })));
  }

  // Kick off the build BEFORE returning so the dashboard can attach via the
  // safe GET /:id/stream path (startBuild=false) instead of the racy POST
  // /:id/build round-trip. Without this, the dashboard had to make a second
  // call that both starts the build AND opens SSE — when that call stalled
  // (common during cloud-workspace provisioning), the SSE reconnect gate
  // refused to retry and the user saw an empty terminal until refresh.
  //
  // Mirrors `redeployBuildSession`'s kickoff — same race, same fix. startBuild
  // is idempotent (see its guard) so a stale follow-up POST is a no-op.
  await kickoffBuild(project, dep);

  return {
    success: true,
    deployment_id: dep.id,
    project_id: project.id,
  };
}

/**
 * Cancel an in-flight deployment.
 *
 * `keepProvisioned` aborts the build and marks the row cancelled but SKIPS the
 * runtime teardown — the record-only ("remove from Openship only") delete needs
 * to quiesce an in-flight deploy while honoring its "nothing on the server is
 * touched" guarantee, so it must never destroy the containers/images the deploy
 * had already provisioned.
 */
export async function cancelBuildSession(
  deploymentId: string,
  opts: { keepProvisioned?: boolean; automaticRequest?: AutomaticBuildCancellation } = {},
) {
  const { dep, project } = await loadDeployment(deploymentId);

  if ((project.staticPublisherKey && dep.status === "deploying") ||
      isManagedReleasePublishing((dep.meta as DeploymentConfigSnapshot | null)?.deployTarget, dep.status))
    throw new AppError("The provider has started publishing this release. Wait for the endpoint update to finish.", 409, "MANAGED_RELEASE_PUBLISHING");

  if (opts.automaticRequest && !["queued", "building"].includes(dep.status))
    return { success: false, pending: false, status: "cancelled" as const, message: "This deployment has already left the cancellable build phase." };

  const retryingCancellation = dep.status === "cancelled" &&
    await repos.deployment.hasLiveBuildExecution(dep.id, dep.projectId);
  if (!["queued", "building", "deploying"].includes(dep.status) && !retryingCancellation) {
    throw new ForbiddenError("Cannot cancel a deployment that is not in progress");
  }

  const keepProvisioned = opts.keepProvisioned === true || (retryingCancellation &&
    (dep.meta as { cancellation?: { keepProvisioned?: boolean } } | null)?.cancellation?.keepProvisioned === true);

  // Win the outcome in the database BEFORE cleanup or transport cancellation.
  // This closes the read→cancel race where the worker could publish `ready`
  // while this handler was still collecting its cleanup manifest. The repo
  // transition only accepts queued/building/deploying; a release that became
  // ready first is left untouched.
  const cancellationMeta = keepProvisioned ? { cancellation: { keepProvisioned: true } } : undefined;
  if (
    !retryingCancellation && !(opts.automaticRequest
      ? await repos.deployment.cancelObsoleteAutomaticBuild(dep.id, opts.automaticRequest)
      : await repos.deployment.cancelInFlight(dep.id, cancellationMeta ? { meta: cancellationMeta } : undefined))
  ) {
    if (opts.automaticRequest) return { success: false, pending: false, status: "cancelled" as const, message: "The automatic deployment request changed." };
    throw new ForbiddenError("Cannot cancel a deployment that is no longer in progress");
  }

  // Cancel the OUTER deployment worker as well as the adapter's build command.
  // The image may already be complete while the worker is blocked in a prompt,
  // preflight, or a host-scoped provisioning lock; changing the DB row alone
  // leaves that worker holding the project lease indefinitely.
  requestDeploymentCancellation(dep.id, { keepProvisioned: keepProvisioned || undefined });
  sessionManager.cancelPendingPrompt(dep.id);

  // Read after the cancellation transition: a queued worker may have claimed
  // its lease while this request was waiting. Once cancelled, kickoff cannot
  // claim it, so this read identifies the actual cleanup owner.
  const buildSession = await repos.deployment.findBuildSessionByDeploymentId(deploymentId);

  // The worker forwards cancellation to its actual build adapter, including
  // when this request lands on another process. The process-wide default
  // runtime here may be Bare while the worker is building Docker on a server.

  // 1. Exactly ONE owner tears runtime resources down. A claimed worker owns
  //    its build artifacts and containers and performs cancellation cleanup as
  //    it unwinds; racing it here can delete a resource between its activate and
  //    bookkeeping steps. Only a queued/unstarted deployment has no worker, so
  //    the handler owns that manifest. Volumes are never cleaned: cancel !=
  //    delete, and the user may retry.
  if (keepProvisioned) {
    console.log(`[CANCEL] ${dep.id}: keeping provisioned resources (record-only delete)`);
  } else if (!buildSession?.startedAt && !managedReleaseTarget(project)) {
    // protectRetained: a cancelled compose deploy carries the LIVE release's
    // containerId/imageRef onto its own service rows for every service it hadn't
    // replaced yet, so an unprotected manifest tears down the running app.
    const manifest = await collectDeploymentManifest(dep, project, {
      protectRetained: true,
    }).catch((diagnosticFailure): CleanupManifest => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build.service"); return ({ projectId: dep.projectId, resources: [] }); });
    if (manifest.resources.length > 0) {
      await executeCleanup(manifest).catch((err) => {
        // Per-item failures are already isolated inside executeCleanup, so we
        // only land here on an unexpected crash. Log and continue - cancel
        // still has to mark the deployment cancelled, leak or no leak.
        errorDiagnostics.error("platform/engine/modules/deployments/build.service", `[CANCEL] Cleanup crashed for ${dep.id}:`, err);
      });
    }
  } else {
    console.log(`[CANCEL] ${dep.id}: worker owns runtime cleanup while cancellation unwinds`);
  }

  // 2. Surface service-level cancellation in the SSE stream so the UI stops
  //    showing per-service spinners.
  const snapshot = dep.meta as DeploymentConfigSnapshot | null;
  if (snapshot?.serviceDeploymentMode !== "single") {
    const services = await repos.service.listByProject(dep.projectId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build.service"); return []; });
    for (const svc of services) {
      sessionManager.broadcastServiceStatus(dep.id, {
        serviceName: svc.name,
        serviceId: svc.id,
        status: "failed",
        error: "Deployment cancelled",
      });
    }
  }

  // 3. Persist the cancelled status + close the SSE stream.
  // INVARIANT: cancel writes the DEPLOYMENT row only — NEVER the project row.
  // activeDeploymentId (the last successful release) is left untouched, so a
  // cancelled redeploy has zero effect on the project's live state.
  if (buildSession) {
    // cancelInFlight already persisted status + duration atomically. Cleanup
    // time and a late worker result must not overwrite that counter.
    // If kickoff never acquired the execution lease, there is no worker whose
    // outer finally can acknowledge completion. Close that session here. The
    // repo predicate refuses this write when startedAt is non-null, so a real
    // worker remains visible to teardown until it actually returns.
    await repos.deployment.acknowledgeUnstartedBuildSession(buildSession.id);
  }
  // Broadcast cancelled AFTER service statuses so UI receives the service updates first
  sessionManager.updateStatus(dep.id, "cancelled");

  // A terminal-looking deployment row is not proof that its worker stopped.
  // Wait briefly for the outer pipeline finally to close the durable execution
  // lease. If it cannot do so in the cooperative window, keep the result
  // explicitly pending: callers must not claim cancellation completed or offer
  // an immediate redeploy while the old worker may still touch the target host.
  let quiescent = await waitForDeploymentQuiescence(dep.id, dep.projectId);
  let recoveryWarning: string | undefined;
  if (!quiescent) {
    try {
      const { recoverDeploymentExecution } = await import("./deployment-recovery");
      quiescent = await recoverDeploymentExecution({ ...dep, status: "cancelled" }, project);
    } catch (error) {
      recoveryWarning = safeErrorMessage(error);
      errorDiagnostics.warn("platform/engine/modules/deployments/build.service", `[CANCEL] ${dep.id}: recovery pending: ${recoveryWarning}`, error);
    }
  }
  if (!quiescent) {
    return {
      success: false,
      pending: true,
      status: "cancelling" as const,
      message:
        recoveryWarning ?? ("Cancellation was requested, but the deployment worker is still stopping. " +
        "Redeploy remains blocked until cancellation finishes."),
    };
  }

  return {
    success: true,
    pending: false,
    status: "cancelled" as const,
    message: "Deployment cancelled",
  };
}

export async function redeployBuildSession(
  ctx: RequestContext,
  deploymentId: string,
  opts?: { useExistingCommit?: boolean; reuseBuild?: boolean; trigger?: string; composeRevision?: string },
) {
  const { dep: oldDep, project } = await loadDeployment(deploymentId);
  if (ctx.organizationId !== project.organizationId) throw new NotFoundError("Deployment", deploymentId);
  await assertProjectSourceAccess(ctx, project, oldDep.meta as DeploymentConfigSnapshot | null);
  resolveDeploymentEnvironment(project, oldDep.environment);
  // The Openship control plane updates itself via the CLI — never a redeploy.
  // The apply-update endpoint (updates.service) reaches redeploy directly, and
  // the self-app is a repo-less release project so the GitHub gate below
  // short-circuits without catching it — guard explicitly here too, matching
  // triggerDeployment. Otherwise "Apply update" no-ops on the adopt deployment
  // and fakes success while the running control plane is untouched.
  assertNotControlPlane(project);
  if (opts?.reuseBuild) {
    if (opts.useExistingCommit) throw new AppError("Choose either a deployment-only retry or a rebuild of the same commit.", 400);
    const { retryBuiltDeployment } = await import("./retry-built-deployment");
    return retryBuiltDeployment(ctx, oldDep, project);
  }
  // GitHub access gate (default-deny): a member can redeploy a
  // GitHub-backed project only when granted this repo.
  await assertProjectRepositoryAccess(ctx, project);
  const resolvedBranch = await resolveProjectBranch(ctx, project, oldDep.branch ?? undefined);

  // Prefer the old deployment's snapshot; fall back to a fresh one from the project
  const frozenMeta = oldDep.meta as DeploymentConfigSnapshot | null;
  const meta = frozenMeta ?? buildConfigSnapshot(project, resolvedBranch);
  const branch = meta.branch || resolvedBranch;

  // Resources are a RUNTIME knob, not part of the build identity, so they must be
  // re-read from the project on every redeploy. Freezing them meant a
  // PATCH /projects/:id/resources was silently ignored forever: the container was
  // recreated from the original snapshot each time (and a manual
  // `docker update --memory` got wiped along with it). Reuse of the frozen
  // *source* (commit, build config) is still intentional — only these two fields
  // are refreshed. Rollback goes through triggerDeployment's reuseSnapshot path,
  // not here, so restoring an exact prior state is unaffected.
  meta.resources = (project.resources as ResourceConfig) || null;
  meta.buildResources = (project.buildResources as ResourceConfig) || null;

  if (!frozenMeta) {
    const t = await resolveSnapshotTarget(project);
    Object.assign(meta, t);
    meta.serverId = t.serverId;
    meta.runtimeMode = t.runtimeMode;
  }

  // buildStrategy is re-resolved on EVERY redeploy, frozen snapshot or not — it is a
  // policy answer about the instance, not part of the build identity, so it belongs
  // with `resources` above rather than with the frozen source.
  //
  // Passing the frozen value through as `explicit` keeps it: resolveStrategy returns
  // an explicit choice unchanged. The one thing it does NOT keep is a "local" that is
  // no longer permitted, because its CLOUD_MODE branch answers "server" before it
  // looks at `explicit`. That is the whole point — a project promoted from a
  // self-hosted install arrives with a frozen "local" and, while this sat inside the
  // `!frozenMeta` branch, every redeploy of it asked the cloud runtime to build on
  // the SaaS host. The runtime now refuses that too (HostBuildForbiddenError); this
  // is the half that keeps a legitimate deploy working instead of failing.
  meta.buildStrategy = await settingsService.resolveStrategy(meta.framework, meta.buildStrategy, {
    deployTarget: meta.deployTarget,
  });

  // Release/dist source: refresh the resolved dist dir. useExistingCommit →
  // redeploy the SAME version; default → newest advertised (parity with the
  // "redeploy latest commit" semantics below). Re-resolving also guards against
  // a frozen snapshot whose cached dist dir was since pruned.
  if (isReleaseProvider(project.gitProvider)) {
    // A same-version redeploy of an image release must replay the exact frozen
    // reference, even if the project template has since changed. The runtime
    // will re-pull it when the local artifact was pruned. Archive releases still
    // re-resolve their frozen version because their cached directory may be gone.
    const canReplayFrozenImage = opts?.useExistingCommit && Boolean(frozenMeta?.releaseImageRef);
    if (!canReplayFrozenImage) {
      await applyReleaseSourceToSnapshot(project, meta, {
        ctx,
        version: opts?.useExistingCommit
          ? (frozenMeta?.releaseTag ?? frozenMeta?.releaseVersion)
          : undefined,
      });
    }
  }

  // Two redeploy modes:
  //   default            — rebuild against the LATEST commit on the branch.
  //                        This is "redeploy this branch" semantics; what
  //                        the auto-redeploy hooks and the main deploy UI use.
  //   useExistingCommit  — rebuild against THE SAME commit the old deployment
  //                        used. The dashboard offers this as a fallback when
  //                        an old deployment's artifact has been purged from
  //                        the retention window — gives the user back that
  //                        specific code without a manual git+redeploy dance.
  const { commitSha, commitMessage } =
    opts?.useExistingCommit && oldDep.commitSha
      ? {
          commitSha: oldDep.commitSha,
          commitMessage: oldDep.commitMessage ?? `Redeploy ${oldDep.commitSha.slice(0, 7)}`,
        }
      : await resolveLatestCommitInfo(ctx, project, branch);

  // ── Refresh compose services from current DB state ─────────────────────
  // The old snapshot's `composeServices` is frozen to whatever existed when
  // it was created. If the user added (or disabled) a service since then,
  // the redeploy must see the current shape - otherwise newly-added Postgres
  // / Redis / etc. rows would sit in the DB but never actually deploy.
  //
  // listProjectComposeServices returns BOTH kind="compose" AND
  // kind="monorepo" rows, so this refresh picks up newly-added sub-apps too
  // (e.g. a user adding `apps/admin` to a project that previously had only
  // `apps/web`).
  //
  // We deliberately don't touch `serviceDeploymentMode` - the downstream
  // pipeline gate (shouldUseProjectServicePipeline) re-queries the DB and
  // chooses the right mode regardless. Forcing it here would silently
  // override an explicit user choice on the original deployment.
  // Reconcile upstream compose drift BEFORE reading the rows, so this redeploy
  // picks up repo changes on unedited services (and flags edited ones). See
  // reconcileComposeSource. A composePath bootstrap is intentionally strict;
  // an explicitly frozen single-app deployment must remain single and must not
  // materialize compose rows as a side effect of redeploying it.
  await (await import("../projects/project-connection.service")).refreshConnectionEnv(ctx, project.id, oldDep.environment);
  const savedEnv = captureProjectEnv(await repos.project.listEnvVars(project.id, oldDep.environment, null));
  let currentProjectEnv = savedEnv.values;
  // Configuration and code must come from the same selected revision. A branch
  // may have moved or removed Compose since an exact-commit retry was requested.
  const sourceRef = commitSha ?? branch;
  let currentSourceInfo: SourceEnvInfo | undefined;
  if (meta.serviceDeploymentMode !== "single") {
    currentSourceInfo = await reconcileComposeSource(ctx, project, sourceRef, {
      composeRevision: opts?.composeRevision,
      interpolationEnv: decryptEnvMap(envForPhase(currentProjectEnv, savedEnv.phases, "build")),
    });
  }
  currentSourceInfo ??= await resolveLifecycleSourceEnv(ctx, project, sourceRef);
  const sourceEnv = await mergeSourceEnvDefaults(
    project,
    oldDep.environment,
    currentProjectEnv,
    currentSourceInfo,
  );
  currentProjectEnv = sourceEnv.encrypted ?? {};
  if (sourceEnv.additions.length > 0) {
    await repos.project.fillMissingEnvVars(project.id, oldDep.environment, sourceEnv.additions);
  }

  const currentComposeRows = await listProjectComposeServices(project.id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build.service"); return []; });
  const currentComposeServices = projectServicesToDeployableServices(
    currentComposeRows.filter((s) => s.enabled),
  );
  // Strip PINNED ARTIFACTS: they are inputs to one specific deploy (a migration
  // cutover, or a rollback restoring a retained release). Carrying them onto a
  // Redeploy would keep re-deploying that stale image and never reclone+rebuild
  // (and 404 once the tag is reclaimed) — a redeployed project must behave like
  // a native repo project. A real rollback re-pins from its OWN target's meta.
  const forwardedMeta = withoutPinnedArtifacts(meta);
  const refreshedMeta: DeploymentConfigSnapshot = {
    ...forwardedMeta,
    envPhases: savedEnv.phases,
    composeServices: currentComposeServices.length > 0 ? currentComposeServices : undefined,
  };

  const mode = await resolveServicePipelineMode(project, refreshedMeta);
  if (refreshedMeta.uploadedArtifact) {
    assertArtifactTarget(refreshedMeta);
    if (mode.useServicePipeline || mode.primaryApp)
      throw new ValidationError("Artifact uploads require a single application.");
  }
  await assertBuildRuntimeAccess(ctx, refreshedMeta, mode.useServicePipeline || !!mode.primaryApp);

  // ── Resolve rollback context (shared helper — single default) ─────────
  const { rollbackStrategy, commitShaBefore } = await resolveRollbackContext(project, branch);

  // Normal redeploy means current configuration + latest commit. The old
  // deployment's envVars is a release snapshot and belongs only to rollback.
  // Service-scoped rows stay out of this flat capture: the compose deployer
  // reads them live per service and applies them after compose inline env.
  const dep = await createQueuedDeployment({
    projectId: project.id,
    organizationId: project.organizationId,
    branch,
    commitSha,
    commitMessage,
    trigger: opts?.trigger ?? "redeploy",
    environment: oldDep.environment,
    framework: oldDep.framework || refreshedMeta.framework,
    meta: await metaWithPrevious(refreshedMeta, project),
    envVars: Object.keys(currentProjectEnv).length > 0 ? currentProjectEnv : null,
    rollbackStrategy,
    commitShaBefore,
  });

  // Kick off the actual build. Without this, the new deployment row would
  // sit in "queued" status forever - the main deploy UI worked around this
  // by following up with POST /:id/build, but the dashboard's auto-redeploy
  // call sites (ServicesTab, ServiceDetailPanel) don't, and end-users see
  // a stuck "Queued" pill. startBuild is idempotent (see its guard below),
  // so the main UI's follow-up POST is a no-op instead of an error.
  await kickoffBuild(project, dep);

  return {
    success: true,
    deployment_id: dep.id,
    project_id: project.id,
  };
}

export async function startBuild(ctx: RequestContext, deploymentId: string) {
  const { dep, project } = await loadDeployment(deploymentId);

  // Idempotent for already-running / completed deployments. redeploy now
  // auto-triggers the build, but the existing main-deploy UI still POSTs
  // /:id/build right after to attach its SSE stream - we want that POST to
  // succeed (so SSE attaches to the running session) instead of 400'ing.
  // Terminal states (ready/failed/cancelled/action_required) are also "do
  // nothing, return ok". `action_required` MUST be here: it is a settled failure
  // whose artifact is already gone, so without it this would re-run the build on
  // the existing row instead of no-op'ing, and the row's recorded blocker would
  // be overwritten mid-flight. Resolving a blocker creates a NEW deployment
  // (redeploy), it never restarts this one.
  if (
    [
      "building",
      "deploying",
      "ready",
      "failed",
      "cancelled",
      "action_required",
      "no_changes",
    ].includes(dep.status)
  ) {
    return {
      success: true,
      deployment_id: dep.id,
      project_id: project.id,
      alreadyStarted: true as const,
    };
  }

  if (!["queued"].includes(dep.status)) {
    throw new ForbiddenError(`Build session is in an unexpected state: ${dep.status}`);
  }

  // A queued session can outlive the role that originally authorized it.
  if (ctx.organizationId !== project.organizationId) throw new NotFoundError("Deployment", deploymentId);
  const snapshot = (dep.meta as DeploymentConfigSnapshot | null) ?? buildConfigSnapshot(project);
  await assertProjectSourceAccess(ctx, project, snapshot);
  if (snapshot.runtimeMode !== "docker" && !isHostedTarget(snapshot.deployTarget)) {
    const mode = await resolveServicePipelineMode(project, snapshot);
    await assertBuildRuntimeAccess(ctx, snapshot, mode.useServicePipeline || !!mode.primaryApp);
  }

  const buildSessionId = await kickoffBuild(project, dep);
  if (!buildSessionId) throw new NotFoundError("BuildSession for deployment", deploymentId);

  return {
    success: true,
    deployment_id: dep.id,
    project_id: project.id,
  };
}

export interface DeploymentTriggerInput {
    projectId: string;
    /**
     * Explicit registered-server target for CLI/API deploys. It is resolved by
     * the same snapshot-target and org-scoped preflight path as the dashboard;
     * omit it to retain the project's durable/active target.
     */
    serverId?: string;
    branch?: string;
    commitSha?: string;
    commitMessage?: string;
    environment?: string;
    trigger?: string;
    /**
     * Smart per-service deploy: when provided, only these services are
     * (re)built. Other enabled services are still tracked as
     * `service_deployment` rows with `status='skipped'` so the project
     * has a complete fan-out record for this deployment.
     */
    serviceIds?: string[];
    /** Internal deployment intent used by scoped incoming webhooks. Persisted
     * on this deployment's worker snapshot; deliberately not exposed by the
     * HTTP deployment controller. */
    forcePullImages?: boolean;
    /** Internal exclusive target scope. When true, services outside an
     * explicit serviceIds set are never started as a fallback when there is no
     * prior deployment to carry forward. */
    strictServiceScope?: boolean;
    /** Internal only. The signed push planner chose the scope using this
     * live release. Null is a first deployment. Queued pushes replan. */
    routedFromDeploymentId?: string | null;
    /**
     * How the rollback artifact for THIS deployment is preserved.
     * `'snapshot'` (default) → archive image + workspace.
     * `'git'`               → no artifact archive; rollback re-clones
     *                         at `commitShaBefore` and rebuilds.
     */
    rollbackStrategy?: "snapshot" | "git";
    /**
     * Commit SHA that was active BEFORE this deploy — the git-strategy
     * rollback target. Required for `rollbackStrategy: 'git'`.
     */
    commitShaBefore?: string;
    /**
     * Force a rebuild of every enabled service even if its root
     * directory's files didn't change. Set by the dashboard toggle, by
     * commit-message tokens (`[force]`, `[force-deploy]`,
     * `[redeploy-all]`), a forced push or an explicit one-shot override.
     */
    forceAll?: boolean;
    /**
     * Paths since the live release (webhook only), or null for an unknown diff. Passed to
     * the compose-source reconciler so it can skip the GitHub scan when the compose
     * file wasn't among them. Absent on manual triggers → reconcile runs.
     */
    changedPaths?: string[] | null;
    /**
     * Accept the current Compose source as reviewed for THIS deployment only.
     * Set by the CLI `--accept-compose-changes` flag and by incoming webhooks
     * whose saved action config opts in. The gate derives the revision from
     * the source scanned for this deploy, so it clears for exactly what is
     * being deployed — it never accepts a different revision, and dashboard
     * deploys keep requiring an explicit in-app review.
     */
    acceptComposeChanges?: boolean;
    /** Exact source revision reviewed in the dashboard. */
    composeRevision?: string;
    /**
     * Smart per-service routing for a MANUAL multi-service redeploy: trace the
     * files changed between the active deployment's commit and the new HEAD and
     * rebuild ONLY the affected services (same detection the webhook uses). Used
     * by the dashboard "Redeploy" button. Falls back to a full rebuild for
     * single-app projects, same-commit / config-only redeploys, or when the
     * diff can't be determined. Ignored when forceAll/serviceIds is set.
     */
    smartRoute?: boolean;
    /** Server-computed scope shown by the commit banner. */
    updateRevision?: string;
    /**
     * ATOMIC redeploy of a PAST deployment's exact config + env (git-strategy
     * rollback). When set, the new deployment ships this frozen snapshot + env
     * VERBATIM instead of rebuilding from the project's current (mutable)
     * columns / env_var table — so a rollback runs exactly what originally ran,
     * even if the project config or env changed since. Leave undefined for a
     * normal deploy (fresh snapshot from the project).
     */
    reuseSnapshot?: {
      meta: DeploymentConfigSnapshot;
      envVars: Record<string, string> | null;
    };
    /**
     * REFRESH: re-apply the current runtime env to the active deployment
     * WITHOUT pulling a new commit or rebuilding. Recreates the env-changed
     * services (or all enabled if none are dirty) from their EXISTING images.
     * Reuses the active deployment's commit — never touches git or the image
     * builder. Dashboard "Refresh" button.
     */
    refresh?: boolean;
    /** Internal reviewed resource edit, never accepted from an HTTP deployment body. */
    resourceChanges?: DeploymentResourceChanges;
    /** Internal consent-bound instruction; never accepted from public deployment inputs. */
    securityApproval?: SecurityUpdateApproval;
    /**
     * Release/dist source: deploy THIS specific version (the `release` webhook
     * passes the published tag). Omitted for a manual redeploy, which re-resolves
     * the newest advertised version. Ignored for non-release projects.
     */
    releaseVersion?: string;
  /** Internal Actions admission receipt; public deployment inputs cannot set it. */
  actionRequestId?: string;
  actionLeaseOwner?: string;
  previewAdmission?: { id: string; token: string };
  actionEvent?: Record<string, unknown>;
}

/** Automatic pushes can be delivered through both the App and repo hook.
 * Use the same decision before admission and after losing a race to another request. */
async function matchingPush(project: Project, commitSha: string) {
  const building = await repos.deployment.findInProgressByCommit(project.id, commitSha);
  if (building) return building;
  const live = await findActiveDeployment(project);
  return compareCommitSha(live?.commitSha, commitSha) === "same" ? live : undefined;
}

export async function triggerDeployment(
  ctx: RequestContext, data: DeploymentTriggerInput, migration?: DockerMigration,
) {
  const receivedAt = new Date();
  const project = await repos.project.findById(data.projectId);
  if (!project || project.organizationId !== ctx.organizationId)
    throw new NotFoundError("Project", data.projectId);
  const push = data.trigger === "webhook" && !data.actionRequestId;
  // The queue transaction refuses an intent overtaken by a newer deployment.
  const canQueue = push && project.autoDeploy && nativeJobsEnabled();
  const latest = canQueue ? await repos.deployment.findLatestByProject(project.id) : undefined;
  try {
    return await triggerDeploymentNow(ctx, project, data, migration);
  } catch (error) {
    if (!push || !(error instanceof AppError) ||
        (error.code !== "DEPLOYMENT_IN_PROGRESS" && error.code !== "UPDATE_SCOPE_CHANGED"))
      throw error;
    const commitSha = await canonicalizeCommitRef(ctx, project, data.commitSha);
    if (!data.forceAll && commitSha) {
      // The earlier winner may already have gone live while we were planning.
      const current = await repos.project.findByIdInOrganization(project.id, ctx.organizationId);
      if (!current) throw new NotFoundError("Project", project.id);
      const existing = await matchingPush(current, commitSha);
      if (existing) return { deployment: existing, skipped: true as const };
    }
    if (!canQueue) throw error;
    const { queueBlockedPush } = await import("../git/queued-pushes");
    const branch = await resolveProjectBranch(ctx, project, data.branch);
    const request = await queueBlockedPush(
      ctx,
      project,
      { ...data, branch, commitSha },
      latest?.id ?? null,
      receivedAt,
    );
    if (!request) throw error;
    return {
      deployment: undefined,
      skipped: true as const,
      awaitingActions: request,
      queuedPush: true as const,
    };
  }
}

async function triggerDeploymentNow(
  ctx: RequestContext, project: Project, data: DeploymentTriggerInput, migration?: DockerMigration,
) {
  if (migration && (!data.refresh || data.reuseSnapshot || project.clusterId || project.workspaceId ||
      project.serverId !== migration.serverId || project.activeDeploymentId !== migration.deploymentId ||
      project.updatedAt.toISOString() !== migration.expectedUpdatedAt))
    throw new AppError("The reviewed Docker project changed. Reload before moving it.", 409, "CLUSTER_WORKLOAD_CONFLICT");
  await assertProjectSourceAccess(ctx, project, data.reuseSnapshot?.meta);
  if (data.updateRevision && data.refresh) {
    throw new AppError("A scoped update cannot be combined with a configuration refresh.", 400);
  }
  if (project.providerImport) throw new AppError("This project is linked to an external deployment.", 409, "PROJECT_LINKED");
  if (data.previewAdmission && data.commitSha) {
    const existing = await repos.pullRequestPreview.admittedDeployment(data.previewAdmission.id, data.previewAdmission.token, data.commitSha);
    if (existing && existing.projectId === project.id) {
      if (existing.status === "queued") await kickoffBuild(project, existing);
      return { deployment: existing, skipped: true as const };
    }
  }
  if (data.actionRequestId) {
    const existing = await repos.actions.deploymentForActionRequest(ctx.organizationId, data.actionRequestId);
    if (existing && existing.projectId === project.id) {
      assertNotControlPlane(project);
      if (existing.status === "queued") await kickoffBuild(project, existing);
      return { deployment: existing, skipped: true as const };
    }
  }
  const environment = resolveDeploymentEnvironment(project, data.environment);
  if (data.serverId) await requireOrgServer(data.serverId, ctx.organizationId);
  // The Openship control plane IS the running host service, not a redeployable
  // workload — it updates itself via the CLI. It's a release-provider project, so
  // the git/localPath 403 below would NOT catch it; guard it explicitly.
  assertNotControlPlane(project);
  // Org-membership verified at the route boundary. No userId equality
  // check here — that would block team members.

  // A fresh manual deployment of an upload-only app follows its active
  // release. Never fall back to a newer (possibly failed) staging session.
  const activeUpload = !data.reuseSnapshot && project.gitProvider === "upload" && project.activeDeploymentId &&
    !project.gitUrl && !project.localPath
    ? (await findActiveDeployment(project))?.meta as DeploymentConfigSnapshot | undefined
    : undefined;
  const published = activeUpload?.uploadedArtifact ? activeUpload : undefined;

  // Refuse for MISSING SOURCE only when this deploy actually needs source.
  //
  // A release/dist-source project has neither a git URL nor a stored localPath —
  // its dist dir is resolved per-deploy by applyReleaseSourceToSnapshot below.
  // Two more kinds legitimately have neither: a registry-image-only stack (an
  // adopted Docker migration, which builds nothing — the exemption preflight
  // already makes), and a ROLLBACK replaying pinned artifacts. Both used to be
  // refused here, before preflight could apply its own, smarter rule.
  if (
    !data.refresh && !published &&
    !project.gitUrl &&
    !project.localPath &&
    !isReleaseProvider(project.gitProvider)
  ) {
    const sourceless = data.reuseSnapshot
      ? snapshotNeedsProjectSource(data.reuseSnapshot.meta)
      : snapshotNeedsProjectSource(
          { hasBuild: project.hasBuild ?? undefined },
          projectServicesToDeployableServices(
            (await listProjectComposeServices(project.id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build.service"); return []; })).filter((s) => s.enabled),
          ),
        );
    if (sourceless) {
      throw new ForbiddenError("Project has no git repository or local path configured");
    }
  }
  // Keep artifact replays independent of today's linked repository. Even a
  // default branch or an abbreviated commit can otherwise trigger a provider call.
  const artifactOnly = data.reuseSnapshot && !snapshotNeedsGitSource(data.reuseSnapshot.meta);
  if (!artifactOnly) await assertProjectRepositoryAccess(ctx, project);

  const branch = artifactOnly
    ? data.branch?.trim() || data.reuseSnapshot?.meta.branch?.trim() || "main"
    : await resolveProjectBranch(ctx, project, data.branch);
  // Webhook dedupe and drift detection both compare the canonical commit.
  let requestedCommitSha = artifactOnly
    ? data.commitSha?.trim()
    : await canonicalizeCommitRef(ctx, project, data.commitSha);

  if (data.trigger === "webhook" && !data.forceAll && requestedCommitSha) {
    const existing = await matchingPush(project, requestedCommitSha);
    if (existing) return { deployment: existing, skipped: true as const };
  }
  if (data.trigger === "webhook" && !data.actionRequestId) {
    const request = await (await import("../actions/deployment-gate")).queueActionDeployment(ctx, project, { ...data, branch, commitSha: requestedCommitSha });
    if (request) return { awaitingActions: request, deployment: undefined, skipped: true as const };
  }

  await checkNoActiveBuild(project.id);

  // Reconcile upstream compose drift before the pipeline reads service rows —
  // covers webhook (git push) + manual triggers. Skip atomic rollback: it must
  // ship the frozen snapshot verbatim. `changedPaths` (webhook) lets it skip the
  // repo scan when the push didn't touch the compose file. Existing projects
  // reconcile best-effort; a declared compose project with no rows is strict so
  // it cannot silently fall through with an empty service set.
  if (data.strictServiceScope && !data.serviceIds?.length) {
    throw new AppError("An exact deployment scope requires at least one service ID", 400);
  }

  // Freeze the project env before source reconciliation. This same encrypted
  // map is attached to the deployment below, so Compose image interpolation
  // and the worker cannot observe two different configuration revisions.
  let envPhases = data.reuseSnapshot?.meta.envPhases;
  let encryptedEnvVars: Record<string, string> | null;
  if (data.reuseSnapshot) {
    encryptedEnvVars = data.reuseSnapshot.envVars;
  } else {
    await (await import("../projects/project-connection.service")).refreshConnectionEnv(ctx, project.id, environment);
    const { values: rawEnvMap, phases } = captureProjectEnv(await repos.project.listEnvVars(project.id, environment, null));
    envPhases = phases;
    encryptedEnvVars = Object.keys(rawEnvMap).length > 0 ? rawEnvMap : null;
  }

  if (!migration && !data.reuseSnapshot && data.trigger !== "rollback") {
    // A pinned commit selects configuration as well as code, including for
    // manual deployments, required checks, and admitted previews.
    const sourceRef = requestedCommitSha ?? branch;
    let sourceInfo: SourceEnvInfo | undefined = await reconcileComposeSource(ctx, project, sourceRef, {
      changedPaths: data.changedPaths,
      acceptComposeChanges: data.acceptComposeChanges,
      composeRevision: data.composeRevision,
      interpolationEnv: decryptEnvMap(envForPhase(encryptedEnvVars ?? {}, envPhases, "build")),
    });
    sourceInfo ??= await resolveLifecycleSourceEnv(ctx, project, sourceRef);
    const sourceEnv = await mergeSourceEnvDefaults(
      project,
      environment,
      encryptedEnvVars,
      sourceInfo,
    );
    encryptedEnvVars = sourceEnv.encrypted;
    if (sourceEnv.additions.length > 0) {
      await repos.project.fillMissingEnvVars(project.id, environment, sourceEnv.additions);
    }
  }

  if (data.previewAdmission) {
    await (await import("../projects/pull-request-previews")).preparePreviewDeployment(ctx, project, data.previewAdmission);
  }

  // Scoped internal callers (incoming deploy hooks) require an exact target
  // set. Re-check after compose reconciliation because that step can remove,
  // replace, or disable service rows after the hook-level validation ran. A
  // stale ID must fail before a deployment row is queued, never degrade into a
  // partial or broader deployment.
  if (data.strictServiceScope && data.serviceIds?.length) {
    try {
      assertExactServiceTargets(await repos.service.listByProject(project.id), data.serviceIds);
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/deployments/build.service");
      throw new AppError(safeErrorMessage(err), 400);
    }
  }

  // ATOMIC rollback path: reuse the target deployment's frozen snapshot verbatim
  // (its build config was already resolved + valid at original-deploy time).
  // Normal path: build a fresh snapshot from the project's current columns.
  const reuse = data.reuseSnapshot;
  const snapshot = reuse
    ? ({ ...reuse.meta } as DeploymentConfigSnapshot)
    : buildConfigSnapshot(project, branch);
  // Completed changes remain in history for review. They cannot authorize
  // another transition during rollback or invalidate its frozen settings.
  delete snapshot.workerChange;
  delete snapshot.dockerMigration;
  snapshot.envPhases = envPhases;
  // This is an instruction for THIS run, not release configuration. In
  // particular, a rollback that reuses a snapshot from an incoming webhook
  // must not inherit its force-pull behavior.
  if (data.forcePullImages) snapshot.forcePullImages = true;
  else delete snapshot.forcePullImages;
  // Consent belongs to this admission. A later rollback must replay its artifact
  // without inheriting an earlier automatic update's source/consent checks.
  if (data.securityApproval) snapshot.securityApproval = data.securityApproval;
  else delete snapshot.securityApproval;
  const routeState = await resolveProjectRouteState(project);

  // Resolve the snapshot's target (deployTarget + serverId + runtimeMode) from
  // the single source of truth shared with requestBuildAccess. buildConfigSnapshot
  // only knows cloud-vs-undefined (it can't see which server a self-hosted project
  // last deployed to — that lives in the deployment meta), so without this a
  // redeploy/webhook of a self-hosted *server* project loses its target and, on a
  // SaaS instance, defaults to cloud → wrong cloud preflight → 403. The resolver
  // retains serverId for connected and managed hosts while discarding stale
  // identities on direct Cloud targets. Reuse/rollback carries its frozen target.
  if (!reuse) {
    // Resolve the proposed destination without changing the live project.
    const resolvedTarget = await resolveSnapshotTarget(
      migration ? { ...project, serverId: null, clusterId: migration.clusterId, clusterConfig: migration.config } : project,
      data.serverId ? { deployTarget: "server", serverId: data.serverId } : undefined,
    );
    Object.assign(snapshot, resolvedTarget);
    if (migration) {
      if (resolvedTarget.clusterRuntimeId !== migration.runtimeId)
        throw new AppError("The reviewed Swarm manager changed.", 409, "CLUSTER_RUNTIME_CHANGED");
      snapshot.dockerMigration = migration;
      snapshot.buildStrategy = "server";
    }
  }

  if (published?.uploadedArtifact)
    applyUploadedArtifact(snapshot, published.uploadedArtifact, published.localPath);

  // Release/dist source: resolve the version (webhook-supplied tag, else newest)
  // → prebuilt dist dir → snapshot.localPath, no build. A reused (rollback)
  // snapshot already froze its localPath + releaseVersion, so leave it untouched.
  if (!migration && !reuse && isReleaseProvider(project.gitProvider)) {
    await applyReleaseSourceToSnapshot(project, snapshot, { version: data.releaseVersion, ctx });
  }

  {
    // Non-UI callers (CI, webhook, manual API) don't pass buildStrategy, so the
    // snapshot inherits `undefined` from buildConfigSnapshot and the later
    // fallback at resolveBuildGitToken collapses everything to "server". Run
    // it through resolveStrategy so a non-cloud stack with a "local" default
    // gets the same answer the UI would give — single source of truth.
    //
    // Runs for a REUSED (rollback) snapshot too. That looks like it contradicts
    // "restore the exact prior state", and for the source it would — but a frozen
    // explicit value is returned unchanged here, so the only thing a rollback loses
    // is a "local" the instance no longer permits, which it could not have honoured
    // anyway (the cloud runtime refuses it at the sink). Rolling back to a build that
    // cannot run is not a restored state.
    snapshot.buildStrategy = await settingsService.resolveStrategy(
      snapshot.framework,
      snapshot.buildStrategy,
      { deployTarget: snapshot.deployTarget },
    );
  }

  const serviceMode = await resolveServicePipelineMode(
    project,
    snapshot,
  );
  const { useServicePipeline, servicePreflightServices } = serviceMode;
  await assertBuildRuntimeAccess(ctx, snapshot, useServicePipeline || !!serviceMode.primaryApp);
  freezeResolvedServicePipeline(snapshot, serviceMode);
  // A legacy snapshot can look fully pinned until admission discovers a source
  // service or reclassifies the primary. Authorize that repository before preflight.
  if (artifactOnly && snapshotNeedsGitSource(snapshot)) {
    await assertProjectRepositoryAccess(ctx, project);
    requestedCommitSha = await canonicalizeCommitRef(ctx, project, requestedCommitSha);
  }
  if (data.securityApproval) {
    const service = await repos.service.findById(data.securityApproval.serviceId);
    if (
      !service ||
      service.projectId !== project.id ||
      data.serviceIds?.length !== 1 ||
      data.serviceIds[0] !== service.id
    )
      throw new AppError("Automatic update requires exactly its approved service.", 409);
    // Resolve a verified registry artifact through the existing image preparation;
    // configuration and environment still use the normal refresh snapshot.
    snapshot.handoverImages = { [service.name]: data.securityApproval.image };
  }

  // Resolve once, before preflight: a single-app refresh is a pinned-artifact
  // deploy, so preflight and git-token resolution must both see that it needs no
  // source/build. The active row is also the artifact owner for Bare releases.
  let refreshActive: Awaited<ReturnType<typeof repos.deployment.findById>> | null = null;
  if (data.refresh) {
    refreshActive = project.activeDeploymentId
      ? await findActiveDeployment(project).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build.service"); return null; })
      : null;
    if (!refreshActive) {
      throw new AppError("Nothing to refresh yet — deploy the project first.", 409);
    }

    if (migration) {
      if (useServicePipeline || serviceMode.primaryApp || refreshActive.id !== migration.deploymentId ||
          refreshActive.containerId !== migration.containerId || !refreshActive.imageRef ||
          snapshotToClass(snapshot).workload !== "web" || snapshot.volumes?.length || snapshot.roles?.length)
        throw new AppError("The reviewed Docker release changed.", 409, "CLUSTER_WORKLOAD_CONFLICT");
      const activeMeta = refreshActive.meta as DeploymentConfigSnapshot;
      if (activeMeta.releaseImageRef) snapshot.releaseImageRef = refreshActive.imageRef;
    }
    if (!useServicePipeline) {
      const workload = snapshotToClass(snapshot).workload;
      if (workload === "static") {
        throw new AppError(
          "This is a static site, so it has no running environment to refresh. Use Redeploy when its build environment changes.",
          409,
        );
      }
      if (snapshot.deployTarget === "cloud") {
        throw new AppError(
          "Apply without rebuilding is not available for this cloud app yet. Use Redeploy to apply its environment changes.",
          409,
        );
      }
      snapshot.refreshAppDeploymentId = refreshActive.id;
      if (refreshActive.imageRef) snapshot.handoverAppImage = refreshActive.imageRef;
    }
  }

  // ── Preflight: validate config before creating any resources ────
  await runDeploymentPreflight(snapshot, routeState, {
    ctx,
    composeServices: servicePreflightServices,
    multiService: useServicePipeline,
    gitProvider: project.gitProvider,
    gitOwner: project.gitOwner,
    projectId: project.id,
    // Catalog apps receive an advisory host-capacity check.
    appTemplateId: project.appTemplateId,
  });

  // ── Resolve commit info: fetch HEAD from GitHub if not provided ────
  let commitSha = requestedCommitSha;
  let commitMessage = data.commitMessage;
  if (data.refresh && refreshActive) {
    // Refresh never pulls new code. Keep the active commit only for display.
    commitSha = refreshActive.commitSha ?? commitSha;
    commitMessage = commitMessage ?? refreshActive.commitMessage ?? undefined;
  }
  // Fetch HEAD only for a deploy that actually needs SOURCE. A refresh must
  // never touch git; neither must a restore whose artifacts are all pinned (its
  // release may predate any commit at all — a local-path or folder-upload
  // project — and reaching for GitHub there would fail a rollback that has
  // everything it needs on disk).
  if (!commitSha && !data.refresh && snapshotNeedsGitSource(snapshot)) {
    // Legacy snapshots resolve saved services at admission. They may have
    // changed since rollback planning, so never substitute today's branch.
    assertRestoreSource(data.trigger, commitSha);
    const head = await resolveLatestCommitInfo(ctx, project, branch);
    commitSha = head.commitSha;
    commitMessage = commitMessage ?? head.commitMessage;
  } else if (
    !commitMessage && !data.trigger && !reuse && !data.refresh &&
    (data.smartRoute || data.forceAll) && commitSha && hasProjectRepository(project)
  ) {
    // The banner pins the displayed revision, so HEAD may have moved by now.
    // Keep the verified message in history without accepting text from the client.
    const commit = await projectRepository(ctx, project).commit(commitSha).catch((error) => {
      observeCaughtError(error, "platform/engine/modules/deployments/build.service");
      return null;
    });
    if (commit && compareCommitSha(commit.sha, commitSha) === "same") commitMessage = commit.message;
  }

  // ── Resolve rollback context (shared helper — single default) ─────────
  // Explicit caller arg wins so the git-strategy rollback path can flip on a
  // per-rollback basis even when the project default is "snapshot".
  const { rollbackStrategy, commitShaBefore } = await resolveRollbackContext(project, branch, {
    rollbackStrategy: data.rollbackStrategy,
    commitShaBefore: data.commitShaBefore,
  });
  // ── Smart per-service routing (manual multi-service redeploy) ─────────
  // Resolve which services to (re)build via the shared helper — the one
  // resolution concern that mirrors the other resolveX helpers. Inert unless
  // smartRoute is set and the caller hasn't already targeted services / this
  // isn't a reuse rollback. See resolveSmartRoute for the fallback policy.
  const {
    forceAll: resolvedForceAll,
    serviceIds: resolvedServiceIds,
    changedPaths: resolvedChangedPaths,
  } = await resolveSmartRoute(ctx, project, {
    smartRoute: data.smartRoute,
    forceAll: data.forceAll,
    serviceIds: data.serviceIds,
    isReuse: !!reuse,
    commitSha,
    updateRevision: data.updateRevision,
  });

  // ── Env-only refresh: when the router picked a code-changed subset, ALSO
  //    recreate env-changed services with fresh env but WITHOUT rebuilding.
  //    Strictly ADDITIVE — it only adds services to the deploy set (never
  //    removes), so a missed detection can't drop a real rebuild and a false
  //    positive merely recreates a container. A forceAll deploy (same OR
  //    different commit) stays a full rebuild — env applies through it, and the
  //    dedicated Refresh action is the surgical env-only path. Only on the
  //    smart-redeploy path (not an explicit/forced/reuse deploy). ──
  let finalForceAll = resolvedForceAll;
  let finalServiceIds = resolvedServiceIds;
  let refreshServiceIds: string[] | undefined;
  const smartRoute = data.smartRoute && !data.forceAll && !data.serviceIds?.length && !reuse && !data.refresh;
  const routedFrom = smartRoute ? project.activeDeploymentId : data.routedFromDeploymentId;
  if (smartRoute) {
    const envDirty = await resolveEnvDirtyServiceIds(project, environment);
    if (envDirty && envDirty.size > 0 && !finalForceAll && finalServiceIds) {
      // Code-changed subset + env-only services → deploy the union; the
      // env-only ones (not code-changed) refresh without a rebuild.
      const codeChanged = new Set(finalServiceIds);
      refreshServiceIds = [...envDirty].filter((id) => !codeChanged.has(id));
      finalServiceIds = [...new Set([...finalServiceIds, ...envDirty])];
    }
  }

  // ── Refresh override: recreate services from their existing images with
  //    current env, no build/clone. Targets env-changed services (respects a
  //    running DB when only an app service's env changed); falls back to all
  //    enabled so the button always re-applies config. Every targeted service
  //    is ALSO a refresh service → excluded from the build → empty buildable →
  //    the build phase (and its clone) is skipped entirely. ──
  if (data.refresh) {
    const enabledIds = (await repos.service.listByProject(project.id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build.service"); return []; }))
      .filter((s) => s.enabled)
      .map((s) => s.id);
    // Target precedence: explicit serviceIds (per-service refresh from the UI)
    // → forceAll (explicit environment refresh) → env-changed services
    // (surgical, leaves a running DB alone) → all enabled.
    let target: string[];
    if (data.serviceIds && data.serviceIds.length > 0) {
      target = data.serviceIds.filter((id) => enabledIds.includes(id));
    } else if (data.forceAll) {
      // An explicit environment-wide refresh also reapplies non-env settings
      // (for example CPU/memory). An unrelated dirty env key must not narrow it.
      target = enabledIds;
    } else {
      const envDirty = await resolveEnvDirtyServiceIds(project, environment);
      target = envDirty && envDirty.size > 0 ? [...envDirty] : enabledIds;
    }
    // An empty target must NOT fall through: createQueuedDeployment only writes
    // targetServiceIds/refreshServiceIds when non-empty, so an empty set would
    // leave forceAll=false with no subset → the compose build treats it as
    // "build everything" and re-clones — the exact opposite of a refresh. Fail
    // loudly instead.
    if (target.length === 0 && useServicePipeline) {
      throw new AppError(
        "Nothing to refresh — this services project has no enabled services to re-apply config to.",
        409,
      );
    }
    finalForceAll = false;
    // A single app has no service rows by design. Its refresh marker above
    // drives retained-artifact reuse; leaving these undefined keeps it on the
    // single-app pipeline without turning an empty subset into "build all".
    finalServiceIds = target.length > 0 ? target : undefined;
    refreshServiceIds = target.length > 0 ? target : undefined;
  }

  // Changed-file routing may name the inherited app's service row. That is a
  // normal application release, not a general Compose service action: retain
  // the release/role engine and let it carry unchanged infrastructure. Exact
  // hooks and explicit manual service selections retain their requested scope.
  if (
    !data.refresh && !reuse && serviceMode.primaryApp &&
    finalServiceIds?.includes(serviceMode.primaryApp.app.id) &&
    (routedFrom !== undefined || (data.trigger === "webhook" && !data.strictServiceScope))
  ) {
    finalForceAll = true;
    finalServiceIds = undefined;
    refreshServiceIds = undefined;
  }

  const dep = await createQueuedDeployment({
    projectId: project.id,
    organizationId: project.organizationId,
    branch,
    commitSha,
    commitMessage,
    trigger: data.trigger ?? "manual",
    actionRequestId: data.actionRequestId,
    actionLeaseOwner: data.actionLeaseOwner,
    previewAdmission: data.previewAdmission,
    environment,
    framework: snapshot.framework,
    meta: await metaWithPrevious(snapshot, project),
    envVars: encryptedEnvVars,
    rollbackStrategy,
    commitShaBefore,
    forceAll: finalForceAll,
    routedFromDeploymentId: routedFrom,
    serviceIds: finalServiceIds,
    refreshServiceIds,
    strictServiceScope: data.strictServiceScope,
    resourceChanges: data.resourceChanges,
    // Store the exact comparison used for routing in the original admission.
    // A deduplicated push must never rewrite a previous deployment's history.
    changedPaths: resolvedChangedPaths ?? data.changedPaths ?? null,
    changedPathsTruncated: data.changedPaths === null,
  });

  const buildSessionId = await kickoffBuild(project, dep);
  if (!buildSessionId) throw new Error("Build session was not created");

  return {
    deployment: dep,
  };
}
