/**
 * @repo/adapters - platform abstraction layer.
 *
 * Three layers, one entry point:
 *   1. Runtime  → build/deploy/stop/start lifecycle (Docker, Bare, Cloud)
 *   2. Infra    → routing (OpenResty) + SSL (certbot/ACME) - separate from runtime
 *   3. System   → prerequisite checks + setup validation (self-hosted only)
 *
 * The Platform ties them together:
 *   const { runtime, routing, ssl, system } = getPlatform();
 */

// ─── Shared types ────────────────────────────────────────────────────────────
export type {
  ResourceConfig,
  ContainerStatus,
  BuildStrategy,
  BuildConfig,
  ImageArtifactConfig,
  DeployPublicEndpoint,
  DeployConfig,
  BuildResult,
  DeploymentResult,
  BuildStep,
  LogEntry,
  LogCallback,
  RuntimeLogStreamOptions,
  ContainerInfo,
  ResourceUsage,
  RouteConfig,
  RouteProxyLocation,
  RouteRedirect,
  RouteHeaderRule,
  RouteHostRedirect,
  SslResult,
  ManualCert,
  SshConfig,
  ExecOnly,
  CommandExecutor,
  ShellOptions,
  ShellSession,
  ProvisionLock,
  AmbientGitVia,
} from "./types";

// The one clone-command assembler (token / relay / ssh / ambient) + its shell
// quoting, shared with the API so a probe and the clone it predicts can't drift.
export { projectBuildKitWorker, removeProjectBuildKitWorker } from "./runtime/docker-buildkit-worker";
export { recordComponentImage, collectComponentImages } from "./system/component-image-retention";
export { setDefaultBuildKitImage, resolveBuildKitImage } from "./runtime/docker-buildkit-image";
export {
  sq,
  assembleGitClone,
  gitShellCommand,
  injectGitToken,
  gitCredentialPair,
  toGitHubSshUrl,
  type GitCloneAuth,
  type GitCloneInvocation,
} from "./runtime/git-clone";

export { BUILD_STEPS } from "./types";

export { cloudCpus, DEFAULT_RESOURCE_CONFIG, DEFAULT_BUILD_RESOURCE_CONFIG } from "./types";

// ─── Runtime layer ───────────────────────────────────────────────────────────
export type {
  RuntimeAdapter,
  RuntimeCapability,
  ReleaseCommandOptions,
  MultiServiceRuntimeAdapter,
  MultiServiceGroupHandle,
  MultiServiceDeployConfig,
  MultiServiceDeployResult,
  DeploymentRef,
  RollbackInput,
  MakeActiveResult,
  DockerMount,
  DockerPortBinding,
  DockerContainerSummary,
  DockerContainerDetail,
  DockerVolumeInfo,
  DockerNetworkInfo,
  ContainerLifecycleEvent,
} from "./runtime/types";
export { assertCapability, isMultiServiceRuntime } from "./runtime/types";
export {
  DockerRuntime,
  buildNetworkAliases,
  ownsBuiltImage,
  isPinnedImageDigest,
  toStopConfig,
  type BuildCachePruneOptions,
  type BuildCachePruneResult,
  type DockerConnectionOptions,
} from "./runtime/docker";
export { containerInfoFromDockerSummary } from "./runtime/docker-container-info";
export { DEFAULT_BUILD_CACHE_KEEP_BYTES, BUILD_STORAGE_GC_FREE_FRACTION } from "./runtime/docker-build-cache";
// The pull-auth shape, so the API can type the credential resolver it injects (#581).
export type { DockerRegistryAuth } from "./runtime/docker-auth";
export {
  resolveLocalDockerSocketPath,
  DEFAULT_DOCKER_SOCKET_PATH,
} from "./runtime/docker-transport";
export {
  transferImage,
  resolveTransferredImageRef,
  type ImageTransferOptions,
  type ImageTransferResult,
} from "./runtime/image-transfer";
export { BareRuntime, STATIC_RELEASE_BASE, type BareRuntimeOptions } from "./runtime/bare";
export {
  MANAGED_ARTIFACT_BASE,
  assertManagedArtifactPath,
  isArtifactPathRef,
  removeManagedArtifact,
} from "./runtime/managed-artifact";
// The doc-root resolver, exported so the output-check path derives the served
// location with the SAME confinement rules the deploy used (no reimplementation:
// this function is what rejects absolute paths and `../` traversal out of the root).
export { resolveServedStaticPath, resolveStaticOutputPath } from "./runtime/stack-output";
export type { CloudAdminProxy } from "./infra/cloud-admin";
export { HostBuildForbiddenError, isHostBuildForbiddenError } from "./runtime/host-build-policy";
export {
  CloudDockerRuntime,
  CLOUD_DOCKER_IMAGE,
  type CloudDockerOptions,
} from "./runtime/cloud/docker";
export {
  cloudWorkspaceStatus,
  waitForCloudDockerWorkspace,
  waitForCloudWorkspaceStopped,
} from "./runtime/cloud/workspace-ready";
export { cloudDockerProjectPaths, isCloudProjectMountSource } from "./runtime/cloud/docker-paths";
export { projectVolumeName } from "./runtime/docker-project-volume";
export { ensureCloudProjectVolume } from "./runtime/cloud/docker-volume";
export { updateCloudWorkspaceResources } from "./runtime/cloud/workspace-resources";
export { CloudWorkspaceExecutor } from "./runtime/cloud/workspace-executor";
export { CloudServerConnection } from "./runtime/cloud/server-connection";
export {
  withManagedCommandTracking,
  currentManagedCommandTracking,
} from "./runtime/cloud/command-tracking";
export { BuildLogger, BuildLogger as PipelineLogger } from "./runtime/build-pipeline";
export {
  type DeployEnvironment,
  type DeployRouting,
  type DeployPipelineInput,
  type DeployPipelineResult,
  type PromptPayload,
  type PromptUserFn,
  runDeployPipeline,
  DeployCancelledError,
} from "./runtime/deploy-pipeline";
export {
  type RoutedDomainInput,
  type RouteRegistrationOptions,
  registerResolvedRoutes,
} from "./runtime/route-registration";
// Post-deploy stabilization watch — "the container was created" is not "the
// container stayed up", and every point-in-time status read says it did.
export {
  type ContainerStabilitySample,
  type StabilityOptions,
  type StabilityStatus,
  type StabilityVerdict,
  classifyStability,
  watchContainerStability,
  restartsAfter,
} from "./runtime/stability";
export {
  type PortOccupant,
  type PortStopTarget,
  type AlternativeHostPort,
  type SuggestAlternativeHostPort,
  probeListeningPort,
  probeListeningPortOwners,
  isDockerHostPortAvailable,
  ensurePortAvailable,
} from "./runtime/port-conflict";
// Exported because apps/ consumes them, and only for that: the label keys and the
// build-helper rule each existed in more than one place before, and both decide whether
// something is treated as Openship's. The rest of the port-ownership vocabulary stays
// internal — the two in-package consumers import it from ./system/port-owner directly.
export { OPENSHIP_LABEL, isBuildHelperMarkers } from "./system/port-owner";
export {
  allocateHostPort,
  pickHostPort,
  type AllocateHostPortOptions,
  type HostPortAllocation,
} from "./runtime/host-port";
export { type RuntimeMode, type CreateRuntimeOptions, createRuntime } from "./runtime/index";
export { resolveDockerfileCandidates } from "./runtime/docker-paths";
export {
  scopedVolumeName,
  ensureScopedVolumeName,
  scopeVolumeBinds,
  isHostPathSource,
} from "./runtime/volume-namespace";

// ─── Infrastructure layer ────────────────────────────────────────────────────
export type {
  RoutingProvider,
  SslProvider,
  ProvisionCertOptions,
  DnsCertificateProvider,
} from "./infra/types";
export { createRouteProtection, revokeRouteSessions, assertRouteProtection, type RouteProtection } from "./infra/route-protection";
export { NginxProvider, type NginxProviderOptions, type RateLimitConfig } from "./infra/nginx";
// For the upstream-down e2e in apps/api: it asserts on the real marker rather than a copy of
// the string, which could drift from the page it is checking for.
export { EDGE_UPSTREAM_DOWN_SENTINEL } from "./infra/edge-upstream-down";
export {
  compileVercelRouting,
  sourceToLocation,
  sourceToPattern,
  type SourcePattern,
  type CompiledRouting,
  type CompiledRedirect,
  type CompiledHeaderRule,
} from "./infra/vercel-routing";
export { compileRoutingToOblien, type OblienRoutingContext } from "./runtime/oblien-routing";
export { CloudInfraProvider } from "./infra/cloud";
export { CloudPageOwnershipError, createCloudPagePublisher } from "./infra/cloud-page";
export { NoopInfraProvider } from "./infra/noop";
export {
  ACME_HTTP01_PORT,
  OPENRESTY_MGMT_PORT,
  EDGE_CONTAINER_MOUNTS,
  EDGE_HOST_PATHS,
  EDGE_HOST_STATE_DIR,
  EDGE_CHALLENGE_DIR,
  EDGE_CHALLENGE_HOST_DIR,
  EDGE_CHALLENGE_ROOT,
  EDGE_CHALLENGE_URL_PREFIX,
  EDGE_SHARED_DICTS,
  OPENRESTY_DEFAULT_PATHS,
  deployLuaScripts,
  detectOpenRestyPaths,
  edgeChallengeVhostConf,
  edgeDefaultCatchAllConf,
  edgeDefaultCertPaths,
  type OpenRestyPaths,
} from "./infra/openresty-lua";
export { bakedEdgeNginxConf } from "./infra/edge-baked-conf";
export {
  MAIL_CONTAINER,
  MAIL_DB_CONTAINER,
  MAIL_HOST_STATE_DIR,
  MAIL_CONTAINER_MOUNTS,
  MAIL_HOST_PATHS,
  MAIL_PORTS,
  MAIL_DB_NAME,
  MAIL_DB_USER,
  MAIL_DB_HOST_BIND,
  MAIL_DB_PORT,
  MAIL_DB_DEFAULT_PORT,
  MAIL_DB_FALLBACK_PORT,
  MAIL_DB_PORT_RANGE_MAX,
  MAIL_DB_INTERNAL_PORT,
  resolveMailDbPort,
  type MailMount,
} from "./infra/mail-container";

// ─── System layer ────────────────────────────────────────────────────────────
export type {
  ComponentStatus,
  EdgeClassification,
  EdgeOccupant,
  EdgePolicy,
  EdgeStatus,
  EdgeStopTarget,
  Feature,
  FeatureReadiness,
  InstallerConfig,
  InstallResult,
  PrerequisiteRule,
  ProxyKind,
  RuntimeMode as SystemRuntimeMode,
  SystemComponentDefinition,
  SetupResult,
  SystemCheckResult,
  SystemLog,
  SystemLogCallback,
} from "./system/types";
export type { EdgeConflictDetails, ImportedSite, ProxyScanResult } from "./system/types";
export {
  classifyProxy,
  detectEdgeContainer,
  EDGE_CONTAINER_NAME,
  EdgeConflictError,
  EdgeMigrateRequested,
  edgeCrashReason,
  edgeIsBroken,
  freeEdgeTargets,
  invalidateEdgeContainer,
  ourEdgeContainerRunning,
  probeEdge,
  resolveOurEdgeContainer,
  stopTargetsForStatus,
  type EdgeFreeResult,
} from "./system/proxy/detect";
export {
  buildImage,
  containerImageRef,
  containerState,
  dockerAvailable,
  imageExistsLocally,
  managedImagesAreFromSource,
  setManagedImagesFromSource,
  type ManagedImageKind,
} from "./system/managed-image";
export {
  containerEdgeProvider,
  ensureContainerEdge,
  resolveEdgeImage,
  setDefaultEdgeImage,
  buildEdgeRunCommand,
  verifyEdgeServing,
  type ContainerEdgeOptions,
  type ContainerEdgeResult,
  type EdgeServingVerdict,
  type EdgeProviderOptions,
} from "./system/proxy/ensure-container-edge";
export {
  ensureContainerMail,
  startContainerMail,
  resolveMailImage,
  setDefaultMailImage,
  detectMailContainer,
  verifyMailEngine,
  buildMailRunCommand,
  buildDbRunCommand,
  retainedDbPort,
  findAvailableMailDbPort,
  MAIL_DB_IMAGE,
  type ContainerMailOptions,
  type ContainerMailResult,
} from "./system/mail/ensure-container-mail";
export {
  detectMailEngine,
  startHostMail,
  HOST_MAIL_UNITS,
  type MailEngineFlavor,
  type MailEngineProbe,
} from "./system/mail/detect-engine";
export { scanImportableSites, canImportProxy, scanOpenshipEdge } from "./system/proxy/import";
export {
  runEdgeTakeover,
  registerImportedSites,
  type EdgeTakeoverOptions,
  type EdgeTakeoverResult,
  type RegisterImportedSitesOptions,
} from "./system/proxy/takeover";
export {
  recoverInterruptedTakeover,
  beginEdgeTakeover,
  rollbackEdgeTakeover,
  completeEdgeTakeover,
} from "./system/proxy/takeover-journal";
// The consolidated reverse-proxy / edge facade (single point for the chain).
export {
  detectEdge,
  importSites,
  takeoverOnMigrate,
  foreignProxyOnEdge,
  ensureEdge,
} from "./system/proxy";
export { scanRunningOpenshipEdge, unreachableStaticRoots } from "./system/proxy/import";
export type { UnreachableStaticRoot } from "./system/proxy/import";
// The reverse-proxy READ api: sites, by-port index, per-host vhost + cert.
export {
  edgeProxy,
  edgeProxyFor,
  loopbackPortInventoryFor,
  buildProxyRouteIndex,
  collectProxyCerts,
} from "./system/proxy/api";
export type {
  EdgeProxyApi,
  ProxySiteRoute,
  ProxySiteRouteSsl,
  AdoptedCert,
  CertCandidate,
} from "./system/proxy/api";
export { validateCertFor, readDeclaredPair, isSafeCertPath } from "./system/proxy/cert-material";
export { certbotLineageDirs } from "./system/proxy/certbot-lineages";

export type { SetupState, SetupStateStore, ComponentState } from "./system/state";
export { FileStateStore } from "./system/state";

export type {
  DistroFamily,
  EnvironmentProfile,
  LinuxDistro,
  SystemArch,
  SystemFirewall,
  SystemLibc,
  SystemOs,
  SystemPackageManager,
  SystemSelinux,
  SystemServiceManager,
} from "./system/environment";
export {
  ENVIRONMENT_PROFILE_TTL_MS,
  invalidateEnvironment,
  resolveEnvironment,
} from "./system/environment";
export type {
  EnvOps,
  HostCommands,
  HostFacts,
  Op,
  PackageVariants,
  ReleaseArch,
} from "./system/environment-ops";
export { envOps, HOST_STATE_DIR, opScript } from "./system/environment-ops";
export {
  invalidateLocalEnvironment,
  resolveLocalEnvironmentSync,
} from "./system/environment-local";
export { elevatedExecutor, elevateCommand } from "./system/elevated-executor";
export type { Privileged, RootChecked } from "./system/privilege";
export { privilegedExecutor, rootChecked, rootOrDegrade } from "./system/privilege";
export { systemCatalog, MIN_DOCKER_VERSION } from "./system/catalog";
export { SERVER_STATS_COMMAND, readServerStats, type ServerStats } from "./system/server-stats";
export {
  SERVER_USAGE_DETAIL_COMMAND, readServerUsageDetail, type ServerUsageDetail,
} from "./system/server-usage-detail";
export { dockerProjectStorage, dockerStorageTotals, type DockerStorageSnapshot } from "./runtime/docker-storage";
export { deleteCloudWorkspace } from "./runtime/cloud/workspace-delete";
// Native-module versioning + migration framework (verify → reconcile).
export {
  resolveVerifiedCatalog,
  loadEmbeddedCatalog,
  fetchRemoteCatalog,
  reconcileServerModule,
  readManifest,
  readManifestOrSeed,
  manifestPath,
  MODULES_STATE_DIR,
  type VerifiedCatalog,
  type ModuleCatalog,
  type ReconcileResult,
  type ReconcileOptions,
  type PendingConsent,
  type OnBoxManifest,
} from "./system/modules";
export { SYSTEM_COMPONENTS, getSystemComponentDefinition } from "./system/components";
export {
  REMOTE_SERVER_REQUIRED_COMPONENTS,
  resolveSystemComponentInstallPlan,
} from "./system/requirements";
export {
  isRemoteConnectionError,
  isRetryableRemoteConnectionError,
  isSshAuthError,
  isRuntimeNotFoundError,
  isSshDisconnectedError,
  SshDisconnectedError,
  SshCooldownError,
  HostChannelUnavailableError,
  isHostChannelUnavailableError,
} from "./system/errors";
export {
  probeTcp,
  probeTcpDetailed,
  probeHostedHttp,
  probeHttp,
  waitForReady,
  type TcpProbeFailure,
  type TcpProbeResult,
} from "./system/reachability";
export {
  parseListeningPorts,
  probePortListeningOnce,
  waitForPortListening,
  type PortProbeExecutor,
  type PortProbeResult,
} from "./system/port-listen";
export {
  scanPorts,
  parseSsListeners,
  parseProcNetListeners,
  isLoopbackAddress,
  describeService,
  type PortScanExecutor,
  type PortScanResult,
  type HostListener,
  type PortProto,
  type PortFamily,
} from "./system/port-scan";
export {
  probeStaticOutput,
  type OutputProbeResult,
  type StaticProbeOptions,
} from "./system/output-exists";

export {
  LocalExecutor,
  SshExecutor,
  SystemSshExecutor,
  createExecutor,
  createHostExecutor,
  runningInContainer,
  unavailableExecutor,
  hostControlDisabled,
  setHostControlOverride,
  hostChannelHealth,
  invalidateHostChannelAuth,
  containerBridgeCidr,
  type HostChannelHealth,
  type HostChannelCode,
  type HostChannelForwarding,
} from "./system/executor";
export { DockerEdgeExecutor } from "./system/docker-edge-executor";
export {
  edgeContainerExecutor,
  containerCommand,
  readEdgeFile,
  writeEdgeFile,
  type EdgeFilesAt,
} from "./system/edge-container-executor";
export {
  EDGE_DOWN_MARKER,
  edgeDownExplanation,
  explainEdgeDown,
  isEdgeDownFailure,
  isEdgeDownMessage,
} from "./system/edge-exec-error";
export {
  ensureRemoteJournal,
  runJournaled,
  runReliable,
  execReliable,
  parseFrame,
  OpInterruptedError,
  OPSH_RUN_VERSION,
  REMOTE_ENV_PREFIX,
  type JournalRunResult,
  type RunJournaledOptions,
  type ReliableRunResult,
  type RunReliableOptions,
} from "./system/remote-journal";

export {
  checkAll as checkAllComponents,
  checkComponents,
  checkDocker,
  needsDockerGroupRefresh,
  checkGit,
  checkEdge,
  COMPONENT_CHECKS,
} from "./system/checks";
export {
  COMPONENT_INSTALLERS,
  COMPONENT_UNINSTALLERS,
  getRemovalSupport,
  installContainerEdge,
  installDocker,
  installGit,
  installRsync,
  uninstallEdge,
  uninstallRsync,
} from "./system/installer";
export { SystemManager, type SystemManagerOptions } from "./system/setup";

// ─── Toolchain layer ────────────────────────────────────────────────────────
export type {
  ToolchainStatus,
  ToolchainCheckResult,
  ToolchainCheckEntry,
  ToolchainInstallPlan,
  ToolchainInstallResult,
} from "./toolchain";

export { toolchainCatalog } from "./toolchain";
export { checkTool, checkTools, checkToolchain, checkToolchainForStack } from "./toolchain";
export { installTool, installTools } from "./toolchain";

// ─── Dockerfile planning ────────────────────────────────────────────────────
export type {
  CompileDockerfileOptions,
  DockerfileCommandForm,
  DockerfileInstruction,
  DockerfileInstructionKeyword,
  DockerfileParseResult,
  WorkspaceBuildPlan,
  WorkspaceBuildStagePlan,
  WorkspaceCommand,
  WorkspaceCopyStep,
  WorkspaceExposedPort,
  WorkspacePlanDiagnostic,
  WorkspacePlanSeverity,
  WorkspaceRuntimePlan,
  WorkspaceRunStep,
  WorkspaceStageStep,
} from "./dockerfile";
export {
  compileDockerfileParseResult,
  compileDockerfileToWorkspacePlan,
  parseDockerfile,
} from "./dockerfile";

// ─── Platform (top-level entry point) ────────────────────────────────────────
export type { PlatformTarget, PlatformConfig, Platform } from "./platform";
export {
  createPlatform,
  initPlatform,
  getPlatform,
  peekPlatform,
  resetPlatform,
  sharedMountExecutor,
} from "./platform";

// ─── Oblien SDK (re-export for single source of truth) ───────────────────────
export { withOblienThrottleRetry } from "./oblien-throttle";
export { Billing as OblienBilling, Runtime as OblienRuntime, type RequestOptions as OblienRequestOptions } from "oblien";
export { Oblien, OblienError, cloudWorkspaceCreationFailure } from "./oblien";
export { oblienApiBaseUrl, oblienApiUrl, toOblienVmLimits, toOblienVmCapacity, toOblienVmPolicy, toOblienVmOffer, cloudBillingContract } from "./oblien-contract";
export type {
  FirewallReadState,
  NamespaceResourceLimits,
  NamespaceUsageUnits,
  NamespaceUsageUnitBucket,
  NamespaceUsageUnitsParams,
} from "oblien";

// ─── Backup adapters (importing the index seeds all three registries) ───────
export * from "./backup";
export {
  privateNetworkTools,
  PrivateNetworkError,
  type PrivateNetworkProbe,
} from "./network/private-network";
export {
  managedNetworkTools,
  type ManagedHostTransaction,
  type ManagedHostReceipt,
} from "./network/managed-network";
export {
  k3sTools,
  k3sFirewallScript,
  type K3sHostContext,
  type K3sHostInspection,
} from "./cluster/k3s";
export * from "./cluster/kubernetes-api";
export * from "./cluster/kubernetes-mutation";
export * from "./cluster/storage";
export * from "./cluster/storage-host";
export * from "./cluster/volumes";
export * from "./cluster/kubernetes-label";
export * from "./cluster/project-manifests";
export * from "./cluster/database";
export { databaseArchiveName } from "./cluster/redis-backups";
export * from "./runtime/kubernetes";
export { splitRuntimeEnv, droppedRuntimeEnvMessage } from "./runtime/runtime-env";

export {
  managedProcessState,
  readManagedProcessStatus,
  waitForManagedProcess,
} from "./runtime/cloud/server-connection";

export { resolveSshAuthSock } from "./system/ssh-support";
export { readLocalGlabToken } from "./system/local-gitlab";
export { probeLocalGitHubToken } from "./system/local-github";
export {
  ActionsWorker,
  probeActionCapabilities,
  type ActionWorkerSnapshot,
} from "./actions/worker";

export {
  dockerArchitecture,
  assertLinuxDockerPlatform,
  ensureDockerEmulation,
  probeDockerExecutionPlatforms,
  DOCKER_BINFMT_IMAGE,
} from "./runtime/docker-platforms";
export { inspectDockerSwarm } from "./runtime/swarm/inspect";
export { SwarmRuntime } from "./runtime/swarm/runtime";
export { assertSwarmServiceConfig } from "./runtime/swarm/spec";
export { prepareRemoteSource } from "./runtime/remote-source";

export { withDeploymentProgress } from "./runtime/deployment-progress";
