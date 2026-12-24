import { join } from "node:path";
import { assertManagementAccess } from "../modules/billing/management.service";
import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import {
  createPlatform,
  currentManagedCommandTracking,
  DockerRuntime,
  BareRuntime,
  STATIC_RELEASE_BASE,
  isHostChannelUnavailableError,
  peekPlatform,
  resolveStaticOutputPath,
  unavailableExecutor,
  type CommandExecutor,
  type CloudServerConnection,
  type DockerConnectionOptions,
  type Platform,
  type RuntimeAdapter,
  type SshConfig,
} from "@repo/adapters";
import type { Deployment } from "@repo/db";
import { repos } from "@repo/db";
import {
  AppError,
  isHostedTarget,
  HOST_CHANNEL_UNAFFECTED,
  HostUnreachableError,
  resolveWorkload,
  safeErrorMessage,
  type DeployTarget,
  type RuntimeMode,
  type WorkloadType,
} from "@repo/core";
import { env } from "../config/index";
import { trackBackgroundWork } from "./background-work";
import { isArtifactRef, isRealContainerRef } from "./container-ref";
import { assertManagedServerCanWork } from "./cloud-workspace-access";
import { createRemoteCloudAdmin } from "./cloud/admin-proxy";
import { resolveOrgCloudUserId } from "./cloud/transport";
import { platform } from "./platform-config";
import { buildSshConfig, sshManager } from "./ssh-manager";
import { createProvisionLock } from "./provision-lock";
import { boxOwningOrgId, isLocalHostRow } from "./box-org";
import { isConnectionLoss } from "./remote-state";
import { edgeProviderOptions, resolveEdgeProviderOptions } from "./edge-provider-options";
import { findLocalServer } from "./startup/self-server";
import { assertServerWorkspaceMatchesDeployment, requireOrgServer } from "./server-target";
import { registryAuthResolver } from "../modules/credentials/registry-auth";
import { issueNamespaceToken } from "./openship-cloud";
import { createTenantCloudAdmin } from "./cloud-tenant-admin";
import {
  LOCAL_HOST_PORT_TARGET,
  resolveHostPortTargetIdentity,
  type HostPortConnectionLocator,
  type HostPortTargetIdentity,
} from "./host-port-target";

/**
 * The shape of `deployment.meta` JSONB. Snapshotted per-deploy —
 * historical for any given deployment row, not a live binding.
 * Persistent bindings live on the project row (e.g.
 * `project.cloud_workspace_id`); meta is the source for one-time
 * info the build pipeline needs to remember.
 */
export interface DeploymentMeta {
  routingDnsPlan?: import("../modules/deployments/deployment-dns").DeploymentDnsPlan;
  deployTarget?: DeployTarget;
  runtimeMode?: RuntimeMode;
  workload?: WorkloadType;
  hasServer?: boolean;
  serviceDeploymentMode?: "single" | "services";
  serverId?: string;
  clusterId?: string;
  clusterRuntimeId?: string;
  clusterProjectId?: string;
  clusterConfig?: import("@repo/core").ClusterWorkloadConfig;
  replicas?: number;
  /**
   * Adopt an already-running, externally-supervised process instead of building
   * + starting one. Set for the self-deployed control plane (the "openship"
   * self-app): the deployment is real (row + activeDeploymentId + routes/SSL via
   * the normal pipeline) but the bare runtime never starts a unit. Inert for
   * `resolveEffectiveTarget`; only the runtime's deploy step reads it (via the
   * `adopt` flag threaded onto DeployConfig).
   */
  adopt?: boolean;
  /**
   * Release/dist-source deploy: the semver version this deployment shipped
   * (no leading "v"). Captured in the snapshot by `applyReleaseSourceToSnapshot`
   * and promoted to the `deployment.release_version` column onSuccess — the
   * drift banner's `current` anchor.
   */
  releaseVersion?: string;
  /** Raw upstream release tag and the concrete prebuilt image frozen for a
   * container-release deployment. */
  releaseTag?: string;
  releaseImageRef?: string;
  /**
   * "local" | "server" — where the build runs. A local build targeting cloud
   * keeps the project LOCAL-canonical and uploads the output to a cloud
   * workspace (no promote/transfer); see resolveEffectiveTarget.
   */
  buildStrategy?: "local" | "server";
  /** Logical subscription target, distinct from a provider workspace/container id. */
  managedWorkspaceId?: string;
  /** Container IDs in this deployment belong to this shared Docker host. */
  managedServer?: { projectId: string; workspaceId: string; ownerWorkspaceId: string };
  /**
   * Advisory post-deploy port probe — one entry per exposed port (single-app)
   * or exposed service (compose). Point-in-time; never gates the deploy. The
   * dashboard raises a skippable "is that the right port?" modal for any entry
   * that is `checked && !listening`.
   */
  portCheck?: PortCheckResult[];
  /**
   * Ports (single-app) or service ids (compose) the operator dismissed from the
   * port advisory, so it doesn't re-nag after a refresh.
   */
  portCheckSkipped?: (number | string)[];
  /**
   * An OPT-IN readiness check that failed while the project's
   * `readiness.onFailure` was "warn" — the deploy is live and `ready`, and this
   * records what didn't answer.
   *
   * Deliberately NOT merged into `deployWarning`: any `deployWarning` makes the
   * project read `routingUnsynced` (see enrichProject), which offers "Retry
   * routing" — the wrong affordance for an app that didn't answer on its port.
   */
  readinessWarning?: string;
  /**
   * Advisory post-deploy static-output probe — the file-side twin of `portCheck`,
   * one entry per routed path. Point-in-time; never gates the deploy. An entry
   * that is `checked && (!found || !hasIndex)` is a 404 waiting to happen.
   */
  outputCheck?: OutputCheckResult[];
  /** Routed paths the operator dismissed from the output advisory. */
  outputCheckSkipped?: string[];
  /**
   * The outputDirectory this deployment is actually SERVED from, relative to its
   * release root — `""` when a Docker sandbox build already extracted the doc-root.
   *
   * Persisted because it CANNOT be recomputed after the fact: `resolveDeployRouting`
   * keys off the BUILD runtime (docker for a sandbox static) while `runtimeMode` is
   * persisted as the SERVE identity ("bare"), so a later recompute reads "bare" and
   * answers `project.outputDirectory` — pointing a probe at `<root>/dist` when the
   * edge serves `<root>`. Reading it back is the only way the check and the edge
   * agree on one path.
   */
  staticServeOutputDir?: string;
  /** Compose roll-up. Loosely typed on purpose — the pipeline writes a wider
   *  object than any one reader needs. */
  composeDeployment?: { warningMessage?: string } & Record<string, unknown>;
}

/**
 * The host directory a deployment SERVES static files from, or null when it isn't
 * a static one. THE one answer to that question outside the deploy pipeline — the
 * live route apply and the output-check probe both read it, and they have to agree:
 * the probe reports on the very directory the vhost was pointed at, so two copies
 * of this formula means the probe can pass on a path nothing serves (or fail on one
 * that works).
 *
 * `containerId` on a static-file-serve deployment is its release root on the host.
 * `staticServeOutputDir` MUST come from meta and is checked for PRESENCE, not
 * truthiness — `""` is the real answer for a Docker-sandbox build (which already
 * extracted the doc root), and treating it as absent points one directory too deep
 * at a path that doesn't exist. `?? project.outputDirectory` covers deployments
 * predating the field.
 *
 * Null for a project that runs a server (its routes are upstreams, not files), a
 * deployment with no release root, or an outputDirectory `resolveStaticOutputPath`
 * rejects as absolute/escaping.
 */
export function resolveDeploymentStaticRoot(
  deployment: Pick<Deployment, "containerId" | "meta">,
  project: {
    hasServer?: boolean | null;
    workloadType?: string | null;
    outputDirectory?: string | null;
  },
): string | null {
  // Only a STATIC workload serves a release directory. A worker also has
  // `hasServer=false` but its containerId is a real container, not a doc-root, so
  // classify by workload — not the legacy boolean — or a worker's stop/start would
  // dial a bogus static path (#538-B).
  if (
    resolveWorkload(project.workloadType, project.hasServer) !== "static" ||
    !isArtifactRef(deployment.containerId)
  ) {
    return null;
  }
  const meta = (deployment.meta ?? {}) as DeploymentMeta;
  const outputDirectory = meta.staticServeOutputDir ?? project.outputDirectory ?? "";
  try {
    return resolveStaticOutputPath(deployment.containerId!.trim(), outputDirectory);
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "platform/engine/lib/deployment-runtime");
    return null;
  }
}

export type { PortCheckResult } from "@repo/core";
import type { PortCheckResult } from "@repo/core";

/** Advisory static-output audit result — the file-side counterpart to
 *  PortCheckResult. `path` is the routed targetPath ("/" or "/foo"). */
export interface OutputCheckResult {
  path: string;
  /** The resolved on-disk/served location that was probed. */
  servedPath?: string;
  /** The served path exists. */
  found: boolean;
  /** A servable index is present (file, or dir with index.html). */
  hasIndex: boolean;
  /** False = probe inconclusive (runtime can't exec / errored) — no advisory. */
  checked: boolean;
  /**
   * Status the EDGE answered for a real request to this route. Absent = no HTTP
   * signal (nothing to ask as, no curl, nothing accepted the connection).
   *
   * The filesystem fields say the bytes are reachable from where the edge looks;
   * this says the edge actually serves them — the one check that catches
   * unreadable file modes and a vhost that was never written.
   */
  status?: number;
  /**
   * The edge answered and it was not a failure (2xx/3xx, or 401/403 where a policy
   * answered a route that DID resolve). ABSENT = no signal — readers must test
   * `served === false`, never `!served`, or every pre-existing record with no HTTP
   * half reads as broken.
   */
  served?: boolean;
  skippedReason?: "no-exec" | "no-output-dir";
}

export interface ResolvedDeploymentPlatform {
  platform: Platform;
  effectiveTarget: DeployTarget;
  runtimeMode: RuntimeMode;
  usesManagedRouting: boolean;
  /** Stable execution host identity, including subscription-managed Cloud servers. */
  serverId: string | null;
  /** Physical TCP bind namespace used by durable claims and allocation locks. */
  hostPortTarget: HostPortTargetIdentity | null;
}

type OrgServer = NonNullable<Awaited<ReturnType<typeof repos.server.getInOrganization>>>;
type ResolvedServerTarget = Awaited<ReturnType<typeof resolveServerExecutor>>;

/**
 * Resolve the org's deploy-target server and RETURN THE ROW (not just the
 * id) — the single org-scoped lookup the caller needs, so there's no
 * second fetch and no non-org fallback path.
 *
 * Server selection is strictly org-scoped: an explicit serverId is verified
 * to belong to the org (the deploy snapshot's serverId comes from the
 * request body and is NOT validated by the route tag — IDOR guard), and an
 * implicit selection only ever considers THIS org's servers.
 */
async function resolveOrgServer(
  serverId: string | undefined,
  organizationId: string | undefined,
): Promise<OrgServer> {
  if (!organizationId) {
    throw new Error("Cannot resolve a server deployment target without an organization ID");
  }

  if (serverId) {
    return requireOrgServer(serverId, organizationId);
  }

  const servers = (await repos.server.listByOrganization(organizationId, true)).filter(server => !server.workspaceId);
  if (servers.length === 1 && servers[0]) {
    return servers[0];
  }

  if (servers.length === 0) {
    throw new Error("No server configured. Connect a server in Settings.");
  }

  throw new Error(
    "Deployment target is a server, but this deployment has no server ID. Redeploy and select a server explicitly.",
  );
}

async function resolveServerTargetTopology(
  serverId: string | undefined,
  organizationId: string | undefined,
): Promise<{ server: OrgServer; isLocal: boolean }> {
  const server = await resolveOrgServer(serverId, organizationId);
  return serverTargetTopology(server, organizationId);
}

async function serverTargetTopology(server: OrgServer, organizationId?: string) {
  if (server.workspaceId) throw new AppError(
    "Resolve this managed server through its deployment destination", 409, "MANAGED_SERVER_CONTEXT_REQUIRED");
  if (server.oblienCredentialId) {
    if (!organizationId || server.organizationId !== organizationId || !server.oblienVmId || server.isLocal)
      throw new AppError("Invalid connected VM binding", 409, "OBLIEN_VM_BINDING_INVALID");
    if (env.CLOUD_MODE) await assertManagementAccess(organizationId, server.id);
    return { server, isLocal: false };
  }
  if (!server.sshHost) throw new AppError("Server connection is missing", 409, "SERVER_CONNECTION_MISSING");
  const isLocal = await isLocalHostRow(server);
  if (env.CLOUD_MODE && !isLocal) await assertManagementAccess(organizationId!, server.id);
  if (isLocal) await assertLocalDeploymentAccess(organizationId);
  return { server, isLocal };
}

/** One authority check before either a host channel or the local Docker socket. */
async function assertLocalDeploymentAccess(organizationId?: string): Promise<void> {
  const target = platform().target;
  if (env.CLOUD_MODE || target === "cloud") {
    throw new AppError("The cloud control plane cannot be a local deployment target", 403, "LOCAL_HOST_ACCESS_DENIED");
  }
  // An embedding application explicitly owns its native runtime policy. Desktop
  // runs on its user's machine; the multi-organization host boundary is selfhosted.
  if (process.env.OPENSHIP_NATIVE === "true") {
    if (process.env.OPENSHIP_NATIVE_ALLOW_HOST_EXECUTION !== "true") {
      throw new AppError("Host execution is disabled by this native installation's policy", 403, "HOST_EXECUTION_DISABLED");
    }
    return;
  }
  if (target === "desktop") return;
  if (!organizationId || organizationId !== await boxOwningOrgId()) {
    throw new AppError(
      "Local deployments require the organization that owns this host. Select a server belonging to this organization.",
      403,
      "LOCAL_HOST_ACCESS_DENIED",
    );
  }
}

/**
 * Read-only transport topology for preflight. It uses the same org-scoped
 * server selection and local-host predicate as runtime construction, without
 * acquiring an SSH/host executor merely to answer where Docker source can run.
 */
export async function resolvePlannedTargetTopology(
  target: DeployTarget,
  serverId: string | undefined,
  organizationId: string | undefined,
): Promise<{
  serverId: string | null;
  dockerTransport: "socket" | "ssh" | "cloud" | undefined;
}> {
  if (target === "local") return { serverId: null, dockerTransport: "socket" };
  if (target !== "server") return { serverId: null, dockerTransport: undefined };
  const { server, isLocal } = await resolveServerTargetTopology(serverId, organizationId);
  return {
    serverId: server.id,
    dockerTransport: server.oblienCredentialId ? "cloud" : isLocal ? "socket" : "ssh",
  };
}

/**
 * THE authority for "given the host platform + this deployment's snapshot,
 * where does it actually land?". Returns a concrete DeployTarget
 * ("local" | "server" | "cloud") — never the host platform literal. Preflight
 * and the build pipeline both route through this so their notion of the target
 * can never drift (a drift caused the self-hosted→cloud-preflight 403).
 */
export function resolveEffectiveTarget(
  base: Platform["target"],
  snapshot: DeploymentMeta,
): DeployTarget {
  if (isHostedTarget(snapshot.deployTarget)) {
    if (snapshot.serverId || snapshot.managedWorkspaceId || snapshot.clusterId || snapshot.managedServer)
      throw new AppError("Hosted destination conflicts with a server binding.", 409, "MANAGED_RELEASE_TARGET");
    return snapshot.deployTarget;
  }
  if (snapshot.deployTarget === "cluster" || snapshot.clusterId) {
    if (((base === "cloud" || env.CLOUD_MODE) && (!snapshot.clusterId || !snapshot.clusterRuntimeId || !snapshot.clusterProjectId)) || snapshot.serverId || snapshot.managedServer || snapshot.managedWorkspaceId || (snapshot.deployTarget && snapshot.deployTarget !== "cluster"))
      throw new AppError("Cluster metadata conflicts with the deployment target.", 409, "CLUSTER_TARGET_CONFLICT");
    return "cluster";
  }
  if (snapshot.managedServer || snapshot.managedWorkspaceId) {
    if ((snapshot.serverId && !snapshot.managedWorkspaceId) || (snapshot.deployTarget && snapshot.deployTarget !== "cloud")) {
      throw new Error("Cloud Docker workspace metadata conflicts with the deployment target");
    }
    // Its builds run on the provider VM even when a self-hosted API initiated
    // the deployment. A server build strategy must never select the API host.
    return "cloud";
  }
  // An explicit Cloud destination must never degrade to local execution merely
  // because an old or incomplete client omitted its managed-server binding.
  if (snapshot.deployTarget === "cloud") return "cloud";
  if (process.env.OPENSHIP_NATIVE === "true") {
    // The embedded host explicitly selects its default runtime. Desktop's
    // product default (cloud) must not reinterpret a native bare installation.
    return snapshot.deployTarget ?? (snapshot.serverId ? "server" : env.DEPLOY_MODE === "cloud" ? "cloud" : "local");
  }
  // AUTO-DETECT, don't hardcode per host platform: a deployment PINNED to a
  // specific server always routes over SSH to that server — whether the host is
  // a self-hosted box OR the DESKTOP app operating a remote server. Only the SaaS
  // (base "cloud") reaches its workloads via the cloud API instead of SSH. This
  // is what makes a desktop→remote-server deploy's edge/SSL run on the SERVER
  // (over SSH), not silently fall back to the laptop's noop provider.
  if (snapshot.serverId) return "server";
  if (base === "desktop") return snapshot.deployTarget ?? "cloud";
  if (base === "selfhosted") {
    // UI chose "server" target but serverId may be missing → still route to SSH
    if (snapshot.deployTarget === "server") return "server";
    return "local";
  }
  return "cloud";
}

/** Snapshots recorded before `runtimeMode` was persisted run on the target's default
 *  runtime. Every reader of a release's runtime must resolve it here, or an upgraded
 *  project is treated as a different runtime than the one actually serving it. */
export function resolveSnapshotRuntimeMode(
  snapshot: DeploymentMeta,
  effectiveTarget: DeployTarget,
  base: Platform = platform(),
): RuntimeMode {
  return snapshot.runtimeMode ?? (effectiveTarget === "cloud" || base.runtime.name === "docker" ? "docker" : "bare");
}

/** Normalize execution identity once at the runtime boundary. A managed server
 * is resolved through its owner; it can never fall through to SSH or the API's
 * local Docker socket. Dedicated native and Docker use this same destination. */
type ResolvedExecutionDestination = { snapshot: DeploymentMeta; server: OrgServer | null };

export async function resolveExecutionDestination(
  snapshot: DeploymentMeta,
  organizationId?: string,
): Promise<ResolvedExecutionDestination> {
  if (!snapshot.serverId && !snapshot.managedWorkspaceId) return { snapshot, server: null };
  if (!organizationId)
    throw new AppError(
      "An organization is required to resolve this server",
      403,
      "SERVER_ACCESS_REQUIRED",
    );
  const { requireWorkspaceServer } = await import("./cloud-workspace-scope");
  const server = snapshot.serverId
    ? await requireOrgServer(snapshot.serverId, organizationId)
    : await requireWorkspaceServer(organizationId, snapshot.managedWorkspaceId!);
  assertServerWorkspaceMatchesDeployment(server.workspaceId, snapshot);
  if (server.workspaceId) {
    return {
      snapshot: {
        ...snapshot,
        serverId: server.id,
        managedWorkspaceId: server.workspaceId,
        deployTarget: "cloud",
      },
      server,
    };
  }
  if (env.CLOUD_MODE) await assertManagementAccess(organizationId, server.id);
  return { snapshot, server };
}

export function usesManagedRouting(
  base: Platform["target"],
  effectiveTarget: DeployTarget,
): boolean {
  if (process.env.OPENSHIP_NATIVE === "true" && process.env.OPENSHIP_NATIVE_ROUTING === "none" && effectiveTarget === "local") return false;
  // Managed (local OpenResty) routing applies only to on-box targets. A cloud
  // target — including the local-orchestrated cloud deploy — routes via cloud
  // pages/edge, not the local proxy.
  return (
    (effectiveTarget === "server" || effectiveTarget === "local" || effectiveTarget === "cluster") &&
    (effectiveTarget === "server" || base === "selfhosted" || base === "desktop")
  );
}

/**
 * Resolve the server's owned namespace, using the pinned Cloud connection for
 * linked installations. Never select a credential from an arbitrary org member.
 */
async function resolveCloudPlatformForOrg(
  organizationId: string | undefined,
  bindingMeta: DeploymentMeta["managedServer"],
  managedWorkspaceId: string | undefined,
  runtimeMode: RuntimeMode,
): Promise<Platform> {
  if (!organizationId || !managedWorkspaceId || !bindingMeta)
    throw new AppError("This deployment has no managed server binding", 409, "DEPLOYMENT_SERVER_REQUIRED");
  // A retained deployment stays on its recorded server when a project moves.
  // Resolve that owned server, never the project's mutable current binding.
  const project = await repos.project.findByIdInOrganization(bindingMeta.projectId, organizationId);
  if (!project) throw new AppError("Deployment project not found", 404, "PROJECT_NOT_FOUND");
  const binding = await repos.cloudDockerWorkspace.find({ ownerWorkspaceId: managedWorkspaceId }, organizationId);
  if (!binding || binding.workspaceId !== bindingMeta.workspaceId || binding.ownerWorkspaceId !== managedWorkspaceId ||
      (bindingMeta.ownerWorkspaceId && bindingMeta.ownerWorkspaceId !== managedWorkspaceId))
    throw new AppError("Managed server does not belong to this deployment", 404, "CLOUD_WORKSPACE_NOT_FOUND");
  const result = await issueNamespaceToken(organizationId, managedWorkspaceId);
  if (binding.namespace !== result.namespace) throw new AppError("Managed server namespace changed", 409, "CLOUD_NAMESPACE_MISMATCH");
  return createPlatform({
    target: "cloud", runtime: runtimeMode,
    cloudToken: result.token, cloudNamespace: result.namespace, cloudApiUrl: result.providerApiUrl,
    cloudBeforeProvision: () => assertManagedServerCanWork(organizationId, managedWorkspaceId, { vmId: bindingMeta.workspaceId }),
    allowHostBuild: !env.CLOUD_MODE && (process.env.OPENSHIP_NATIVE !== "true" || process.env.OPENSHIP_NATIVE_ALLOW_HOST_EXECUTION === "true"),
    cloudAdminProxy: env.CLOUD_MODE ? createTenantCloudAdmin(organizationId, result.namespace, managedWorkspaceId) : createRemoteCloudAdmin(organizationId, managedWorkspaceId),
    cloudServer: {
      ...bindingMeta, ownerWorkspaceId: managedWorkspaceId,
      provisionLock: createProvisionLock(`cloud:server:${binding.workspaceId}`),
      buildCacheProtection: async () => {
        const { buildCacheProtection } = await import("./build-cache-protection");
        return buildCacheProtection(organizationId, managedWorkspaceId);
      },
      bridgeLock: createProvisionLock(`cloud:docker-bridge:${binding.workspaceId}`),
      resolveRegistryAuth: registryAuthResolver(organizationId),
    },
  });
}

/**
 * Derive the physical bind namespace from the exact server resolution that also
 * built the platform. Reusing that object is load-bearing: a legacy implicit
 * single-server snapshot must not perform a second mutable server selection for
 * its host-port identity.
 */
function resolveServerHostPortTarget(
  target: ResolvedServerTarget,
): Promise<HostPortTargetIdentity> {
  return resolveHostPortTargetIdentity({
    requireStable: !!target.provider,
    localHost: target.isLocal,
    serverId: target.id,
    executor: target.executor,
    connection: target.hostPortConnection,
  });
}

/** Static deployment and lifecycle operations must agree on the release root. */
export function staticReleaseBase(target: DeployTarget) {
  return process.env.OPENSHIP_NATIVE === "true" && target === "local"
    ? join(process.env.OPENSHIP_DATA_DIR!, "workloads", "static")
    : STATIC_RELEASE_BASE;
}

export function createStaticFileRuntime(target: DeployTarget, executor?: CommandExecutor) {
  return new BareRuntime({ workDir: staticReleaseBase(target), executor, allowHostBuild: false });
}

function isNativeStaticRelease(snapshot: DeploymentMeta) {
  return process.env.OPENSHIP_NATIVE === "true" && snapshot.runtimeMode === "bare" &&
    typeof snapshot.staticServeOutputDir === "string" && resolveWorkload(snapshot.workload, snapshot.hasServer) === "static";
}

/**
 * Resolve one local/server deployment target once and derive every consumer
 * from it: platform, concrete server id, and physical host-port identity.
 */
async function resolveSelfHostedDeploymentTarget(
  target: "local" | "server",
  runtimeMode: RuntimeMode,
  snapshot: DeploymentMeta,
  organizationId: string | undefined,
  server?: OrgServer | null,
): Promise<Pick<ResolvedDeploymentPlatform, "platform" | "serverId" | "hostPortTarget">> {
  if (target === "local") {
    // A Docker-built site records "bare" for its file lifecycle. Authorize the
    // installed runtime first, then reopen the same instance-owned static store.
    const staticFiles = isNativeStaticRelease(snapshot) && platform().runtime.name === "docker";
    const local = await resolveTargetPlatform("local", staticFiles ? "docker" : runtimeMode, undefined, organizationId);
    return {
      platform: staticFiles ? { ...local, runtime: createStaticFileRuntime(target) } : local,
      serverId: null,
      hostPortTarget: LOCAL_HOST_PORT_TARGET,
    };
  }

  const resolvedServer = server
    ? await createServerExecutor(await serverTargetTopology(server, organizationId))
    : await resolveServerExecutor(snapshot.serverId, organizationId);
  const resolvedPlatform = await createPlatformForResolvedServer(resolvedServer, runtimeMode, organizationId);
  try {
    return {
      platform: resolvedPlatform,
      serverId: resolvedServer.id,
      hostPortTarget: await resolveServerHostPortTarget(resolvedServer),
    };
  } catch (error) {
    disposePlatform(resolvedPlatform);
    throw error;
  }
}

export async function resolveDeploymentPlatform(
  snapshot: DeploymentMeta,
  opts?: { organizationId?: string; basePlatform?: Platform },
): Promise<ResolvedDeploymentPlatform> {
  return createDeploymentPlatform(await resolveExecutionDestination(snapshot, opts?.organizationId), opts);
}

async function createDeploymentPlatform(
  destination: ResolvedExecutionDestination,
  opts?: { organizationId?: string; basePlatform?: Platform },
): Promise<ResolvedDeploymentPlatform> {
  const { snapshot } = destination;
  const basePlatform = opts?.basePlatform ?? platform();
  const effectiveTarget = resolveEffectiveTarget(basePlatform.target, snapshot);
  if (isHostedTarget(effectiveTarget)) throw new AppError("The provider manages this release without a server runtime.", 409, "PROVIDER_MANAGED_RELEASE");
  if (effectiveTarget === "cluster") {
    const { resolveClusterDeploymentPlatform } = await import("./cluster-deployment-target");
    return resolveClusterDeploymentPlatform(snapshot, opts?.organizationId);
  }
  const runtimeMode = resolveSnapshotRuntimeMode(snapshot, effectiveTarget, basePlatform);

  if (effectiveTarget === "local" || effectiveTarget === "server") {
    const resolvedTarget = await resolveSelfHostedDeploymentTarget(
      effectiveTarget,
      runtimeMode,
      snapshot,
      opts?.organizationId,
      destination.server,
    );
    return {
      ...resolvedTarget,
      effectiveTarget,
      runtimeMode,
      usesManagedRouting: usesManagedRouting(basePlatform.target, effectiveTarget),
    };
  }

  // A bound Cloud Docker project stays on the provider even when orchestrated
  // by a linked self-hosted installation; admin operations still go to the SaaS.
  // SaaS deployments must use the org's token too. The process-wide platform
  // has reseller credentials and is never a customer workload authority.
  const resolvedPlatform = await resolveCloudPlatformForOrg(opts?.organizationId, snapshot.managedServer, snapshot.managedWorkspaceId, runtimeMode);

  return {
    platform: resolvedPlatform,
    effectiveTarget,
    runtimeMode,
    usesManagedRouting: usesManagedRouting(basePlatform.target, effectiveTarget),
    serverId: snapshot.serverId ?? null,
    hostPortTarget: null,
  };
}

// ─── Target → Platform factory ───────────────────────────────────────────────

/** Bind a runtime borrower to its existing transport disposal lifecycle. */
async function createWithRetainedConnection<T extends Platform | RuntimeAdapter>(
  executor: CommandExecutor,
  create: () => Promise<T>,
  releaseConnection: () => void | Promise<void> = sshManager.retainExecutor(executor),
): Promise<T> {
  try {
    const value = await create();
    const runtime = "runtime" in value ? value.runtime : value as RuntimeAdapter;
    const dispose = runtime.dispose?.bind(runtime);
    let disposal: Promise<void> | undefined;
    // The runtime already owns its transport lifetime. Its pooled connection
    // must outlive the same work, including slow construction and cleanup.
    runtime.dispose = () => disposal ??= (async () => {
      try { await dispose?.(); }
      finally { await releaseConnection(); }
    })();
    return value;
  } catch (error) {
    await releaseConnection();
    throw error;
  }
}

/**
 * Resolve a full Platform for the given deploy target and runtime mode.
 *
 * Single entry point for all non-cloud target resolution.
 * Handles every cell in the matrix:
 *
 *               local                    server (SSH)
 *   bare    BareRuntime(LocalExec)   BareRuntime(SshExec)
 *   docker  DockerRuntime(socket)    DockerRuntime(ssh transport)
 *
 * Each cell also gets the matching routing (OpenResty) and system manager.
 * Cloud deployments go through the separate cloud-token flow.
 *
 * For server targets, the executor is acquired from `sshManager` (pooled,
 * idle-TTL, auto-retry) instead of creating a fresh SSH connection.
 */
async function createPlatformForResolvedServer(
  resolved: ResolvedServerTarget,
  runtimeMode: RuntimeMode,
  organizationId?: string,
): Promise<Platform> {
  const resolveRegistryAuth = organizationId ? registryAuthResolver(organizationId) : undefined;
  const { id, executor, isLocal, ssh } = resolved;

  // The auto-registered "This Server" row IS the OpenShip host (VPS /
  // server-host mode): local host executor, host docker socket (DooD),
  // everything on-box.
  if (isLocal) {
    return createWithRetainedConnection(executor, () => createPlatform({
      target: "selfhosted",
      runtime: runtimeMode,
      executor,
      localHost: true,
      docker:
        runtimeMode === "docker"
          ? { transport: "socket" as const, resolveRegistryAuth }
          : undefined,
      nginx: edgeProviderOptions(),
      provisionLock: createProvisionLock("provision:local"),
    }));
  }

  return createWithRetainedConnection(executor, async () => createPlatform({
    target: "selfhosted",
    runtime: runtimeMode,
    executor,
    localHost: false,
    ssh: ssh ?? undefined,
    bare: { allowHostBuild: !env.CLOUD_MODE, ...(env.CLOUD_MODE ? { prepareSource: async (build, directory, logger) => {
      const { prepareRemoteSource } = await import("@repo/adapters");
      return prepareRemoteSource({ executor }, build, directory, logger);
    } } : {}) },
    docker:
      runtimeMode === "docker"
        ? {
            ...serverDockerTransport(resolved),
            resolveRegistryAuth,
            buildCacheBudgetBytes: serverBuildCacheBudget(id),
            nativeBuilds: !env.CLOUD_MODE && process.env.OPENSHIP_DOCKER_BUILD_DRIVER === "docker",
          }
        : undefined,
    nginx: await resolveEdgeProviderOptions(resolved.server),
    // Serialize provisioning per target server, so concurrent deploys (across
    // projects / single-app + compose) never race apt/openresty/networks/state.
    provisionLock: createProvisionLock(`provision:server:${id}`),
  }), resolved.provider && (() => resolved.provider!.dispose()));
}

export async function resolveTargetPlatform(
  target: "local" | "server",
  runtimeMode: RuntimeMode = "bare",
  serverId?: string,
  organizationId?: string,
): Promise<Platform> {
  if (target === "local") await assertLocalDeploymentAccess(organizationId);
  if (process.env.OPENSHIP_NATIVE === "true" && target === "local") {
    const owned = platform();
    if (owned.runtime.name !== runtimeMode) throw new AppError("This native installation is configured for a different local runtime", 409, "RUNTIME_UNAVAILABLE");
    // Reuse the instance-owned runtime, including its work directory and
    // routing configuration. Creating another default provider loses ownership.
    return owned;
  }
  // For SSH server targets, use the managed connection pool
  if (target === "server") {
    // ONE resolution for the server's executor + transport (isLocal → host
    // executor + socket docker; else → pooled SSH). Shared with
    // createServerDockerRuntime / createServerCommandExecutor — no drift.
    const resolved = await resolveServerExecutor(serverId, organizationId);
    return createPlatformForResolvedServer(resolved, runtimeMode, organizationId);
  }

  // Bind registry credential lookup to the deployment's organization at the
  // platform factory. Every local Docker pull then uses the same tenant-safe
  // resolver as the server helper above.
  const resolveRegistryAuth = organizationId ? registryAuthResolver(organizationId) : undefined;

  // "local" is not a destination anyone picks — it is the ABSENCE of a binding
  // (no cloud workspace, no serverId), so it always means "this box". Nothing
  // offers it: `project.server_id` is ON DELETE SET NULL, so deleting a server is
  // enough to make the next deploy for that project derive it.
  //
  // Which is why it resolves through the SAME executor as the isLocal "This Server"
  // row above. One machine, one path — whether the deploy arrived with that row
  // picked in the wizard or with no binding left at all. Before this, the branch
  // took `createPlatform`'s default `createExecutor()`, a plain local executor: on a
  // compose install that ran every host-side step inside the API CONTAINER, against
  // the wrong filesystem, which is precisely the hazard `createHostExecutor` exists
  // to refuse — reached through a different door. Now a dead channel refuses out
  // loud, with the remedy, and the container workload deploys as before.
  //
  // READ the row, never create it. `findLocalServer` shares its gates with
  // `ensureLocalServer` (self-server.ts), so there is no second definition of "this
  // box's row" to drift from — but registering a server is preparation, not part of
  // resolving a deploy. Calling the ensure here made every deploy on a row-less box
  // responsible for an insert plus the creation path's public-IP lookup (an outbound
  // request), on a function that also runs for plain runtime reads.
  //
  // Only the id is wanted, and only as bookkeeping: null and non-null both resolve to
  // the same pooled host channel below, so a missing row degrades into "no borrow
  // marker", never into a different machine.
  const localRow = await findLocalServer().catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/lib/deployment-runtime"); return null; });
  const executor = await acquireLocalHostExecutor(localRow?.id);
  return createWithRetainedConnection(executor, () => createPlatform({
    target: "selfhosted",
    runtime: runtimeMode,
    executor,
    // Explicit, and load-bearing now that an executor is injected: `createPlatform`
    // infers "this machine" from `localHost ?? !executor`, so an injected executor
    // would otherwise read as REMOTE — turning off the containerized edge provider
    // and the same-path-mount rule (`sharedMountExecutor`) for the local box.
    localHost: true,
    docker:
      runtimeMode === "docker" ? { transport: "socket" as const, resolveRegistryAuth } : undefined,
    nginx: edgeProviderOptions(),
    // Still serialize provisioning: two local deploys share the same host's
    // openresty/docker/state. Same lock name as the isLocal row's branch, because
    // it is the same host being provisioned.
    provisionLock: createProvisionLock("provision:local"),
  }));
}

/**
 * Build a DockerRuntime pointed at an org server's Docker daemon over SSH, for
 * READ-ONLY inspection (migrating an existing Docker deployment into Openship).
 *
 * Unlike `resolveTargetPlatform`, this skips routing/ssl/system managers and the
 * provision lock — inspection never provisions. The dockerode calls multiplex
 * over the server's pooled SSH connection. Callers MUST `await rt.dispose()` to
 * tear down the loopback bridge; the pooled executor itself is owned by
 * `sshManager` and is left intact.
 */
export async function createServerDockerRuntime(
  /** Undefined is allowed: `resolveServerExecutor` falls back to the org's single
   *  server, which is the same fallback a server-target deploy with no recorded
   *  serverId takes. Keeps that rule in ONE place. */
  serverId: string | undefined,
  organizationId: string,
): Promise<DockerRuntime> {
  const resolved = await resolveServerExecutor(serverId, organizationId);
  return createDockerRuntimeForResolvedServer(resolved, organizationId);
}

/**
 * The server's configured managed build-cache budget (null = automatic). Read on every collection,
 * not captured here, so a changed setting applies to the next build on a retained connection.
 * Only SSH runtimes use managed BuildKit caches; socket runtimes build with the host daemon's
 * native cache, so they never receive this option.
 */
function serverBuildCacheBudget(
  serverId: string | null | undefined,
): (() => Promise<number | null>) | undefined {
  if (!serverId) return undefined;
  return async () => (await repos.server.get(serverId))?.buildCacheBudgetBytes ?? null;
}

function serverDockerTransport(target: Pick<ServerExecution, "executor" | "provider" | "ssh">): DockerConnectionOptions {
  if (target.provider) {
    const connection = target.provider;
    return { transport: "cloud", executor: target.executor, cloudConnection: () => connection.connectDocker() };
  }
  return toDockerSshTransport(target.ssh!, target.executor);
}

async function createDockerRuntimeForResolvedServer(
  resolved: Pick<Awaited<ReturnType<typeof resolveServerExecutor>>, "id" | "executor" | "isLocal" | "ssh" | "provider">,
  organizationId: string,
): Promise<DockerRuntime> {
  const { id, executor, isLocal } = resolved;
  // Registry credentials for every pull this runtime makes, bound to THIS org. Injected
  // rather than read from the host's docker config: it is the only source that works on
  // every install shape, and binding the org here means no later call site can resolve
  // another tenant's login (#581).
  const resolveRegistryAuth = registryAuthResolver(organizationId);
  // isLocal ("This Server") → the host daemon over the local/mounted socket
  // (bare host, or DooD when the API is containerized) — no SSH bridge. Others
  // → dockerode over the pooled SSH connection.
  if (isLocal) {
    return DockerRuntime.create({ transport: "socket", resolveRegistryAuth });
  }
  return createWithRetainedConnection(executor, () =>
    DockerRuntime.create({
      ...serverDockerTransport(resolved),
      resolveRegistryAuth,
      buildCacheBudgetBytes: serverBuildCacheBudget(id),
      nativeBuilds: !env.CLOUD_MODE && process.env.OPENSHIP_DOCKER_BUILD_DRIVER === "docker",
    }), resolved.provider && (() => resolved.provider!.dispose()),
  );
}

/**
 * Executors we handed back REFUSING, and the reason, so the fact travels with the
 * handle instead of in a cache someone has to invalidate (#509).
 *
 * Keyed by the executor object on purpose: a deploy already holds the very executor
 * that was demoted, so identity answers "were host operations available to THIS
 * deploy, on THIS box?" with no key, no TTL, and no way to describe a different
 * target's channel. Entries die with the executor.
 */
const hostChannelRefusals = new WeakMap<CommandExecutor, string>();

/** Last demotion reason we logged, so the decision is logged once per outage and
 *  not once per resolve — see the `console.warn` below. Cleared on recovery. */
let lastLoggedRefusal: string | null = null;

/**
 * One line for a deploy log: host operations were skipped, why, and that the deploy
 * itself is unaffected.
 *
 * Callers emit this ONCE per deploy, before the fan-out. Without it the #509 box does
 * not fail any more — it degrades in silence, because each host touchpoint absorbs the
 * refusal on its own terms: `allocateHostPort` reports an unscanned host (and only
 * under `loopback-port` routing), and the edge/routing step logs "deploy continues".
 * Neither names the channel, so the first legible symptom is a container that dies
 * later over a config file that never landed.
 *
 * Returns null unless this executor is one we demoted — the notice is EVIDENCE, so it
 * is never printed for a target whose channel nothing has decided anything about.
 */
export function hostChannelDeployNotice(executor?: CommandExecutor | null): string | null {
  const reason = executor ? hostChannelRefusals.get(executor) : undefined;
  if (!reason) return null;
  return (
    "Host operations are unavailable on this deploy target, so this deploy skips them: " +
    "live host port-occupancy scans and host-side edge/routing steps. Anything that MUST " +
    "be written on the host — an app template's generated config file — still fails.\n" +
    `${reason}\n${HOST_CHANNEL_UNAFFECTED}`
  );
}

/**
 * This box's host executor, with "this box has no host channel" demoted from a
 * resolve-time throw to a use-time one.
 *
 * `serverId` is the canonical isLocal row when the box has one, and the executor is
 * then POOLED — `sshManager.acquire` hands back the shared host channel, which is what
 * stops one deploy from leaving behind an sshd session (#291). Without a row (desktop,
 * the SaaS, `--no-host-control`) there is nothing to pool against, so the channel is
 * constructed directly. Same box either way, so it must be the same policy: one
 * function, so a target that arrives by the derived `local` door cannot end up with a
 * gentler rule than the one that arrives as a picked server row.
 *
 * A local row's WORKLOAD lives behind the mounted Docker socket; the executor is
 * for host-side extras (static file serve, port scans, host config). So a box with
 * host control off — or containerized with no channel provisioned — should still
 * deploy containers, and only fail on the extras. Before this, `createHostExecutor`
 * throwing at construction meant every deploy to "This Server" died the moment host
 * control was switched off, which is exactly what a blocked-channel banner used to
 * recommend (#490).
 *
 * A channel that is configured but UNREACHABLE arrives here as the same typed error,
 * raised by the manager once it has watched the channel fail — and it is demoted for
 * the same reason. That is not pretending it works: the executor handed back refuses
 * every call with the firewall remedy attached, and the banner and server health both
 * report host control as unavailable. The alternative is what #490 actually did —
 * every container deploy to "This Server" dying on a channel it never needed.
 *
 * The demotion is RECORDED and LOGGED here, because this is where it is decided:
 * before, "this box cannot drive its host" was concluded silently and the operator's
 * first evidence was a symptom several steps downstream (#509). `hostChannelRefusals`
 * carries it forward to the deploy log; the log line covers everything that never
 * reaches a deploy log at all.
 *
 * Any other acquire failure still propagates.
 */
export async function acquireLocalHostExecutor(serverId?: string): Promise<CommandExecutor> {
  try {
    // One pooled channel either way — `acquire(localRow)` resolves to the very same
    // executor `acquireHostChannel()` returns, and the row id only adds the borrow
    // marker that lets `probeReachable`/idle cleanup see the row. So the branch is
    // bookkeeping, never a difference in WHICH executor this box gets.
    //
    // The no-row door used to call `createHostExecutor()` here instead, which is a
    // fresh SshExecutor outside the pool, outside the concurrent-acquire dedup and
    // outside the channel-health gate — the unpooled idiom that reached 8,000+
    // orphaned sshd sessions (#291), reintroduced on the one path that has no row to
    // launder through `acquire`. Both doors now take the pooled channel.
    const executor = serverId
      ? await sshManager.acquire(serverId)
      : await sshManager.acquireHostChannel();
    // Recovered — re-arm the log so the NEXT outage is reported rather than deduped
    // against the last one.
    lastLoggedRefusal = null;
    return executor;
  } catch (err) {
    if (!isHostChannelUnavailableError(err)) throw err;
    // Carry the CODE through, not just the prose: the refusal this stands in for is the
    // same fact as the acquire that failed, so a `disabled` channel must not be re-labelled
    // `not_configured` when the refusal is finally raised at use time.
    const executor = unavailableExecutor(err.message, err.code);
    hostChannelRefusals.set(executor, err.message);
    // Once per outage, not per resolve: this sits on every deploy AND on read paths
    // (logs, status polls), so an unconditional line here would bury the log it is
    // meant to be found in. The reason carries the remedy.
    if (lastLoggedRefusal !== err.message) {
      lastLoggedRefusal = err.message;
      errorDiagnostics.warn("platform/engine/lib/deployment-runtime",
        `[host-channel] host operations unavailable on this box (${err.code}). ` +
          `${HOST_CHANNEL_UNAFFECTED} ${err.message}`, err,
      );
    }
    return executor;
  }
}

/**
 * THE single server → {executor, endpoint, transport} resolver. One place
 * decides how to reach a server, so resolveTargetPlatform (deploy),
 * createServerDockerRuntime (docker/migrate), and createServerCommandExecutor
 * (direct transfer) never drift:
 *   - isLocal "This Server" → the LOCAL host executor (createHostExecutor:
 *     LocalExecutor bare / SSH→host when containerized) + host docker socket;
 *     `ssh` is null (no bridge). Closes the gap where callers assumed SSH.
 *   - remote → the pooled SSH executor + its decrypted SshConfig.
 * `conn` is the box's SSH endpoint as a PEER would dial it (a placeholder for an
 * isLocal peer — the direct-transfer both-direction probe routes around it by
 * making the local box the initiator).
 */
type ServerExecution = {
  server: OrgServer;
  id: string;
  executor: CommandExecutor;
  provider?: CloudServerConnection;
  conn: { host: string; port: number; user: string } | null;
  isLocal: boolean;
  ssh: SshConfig | null;
  hostPortConnection: HostPortConnectionLocator | null;
};

export async function resolveServerExecutor(
  serverId: string | undefined,
  organizationId: string | undefined,
): Promise<ServerExecution> {
  return createServerExecutor(await resolveServerTargetTopology(serverId, organizationId));
}

async function createServerExecutor({ server, isLocal }: { server: OrgServer; isLocal: boolean }): Promise<ServerExecution> {
  if (server.oblienCredentialId && server.organizationId && server.oblienVmId) {
    const { connectedOblienVm } = await import("./connected-oblien-vm");
    const provider = await connectedOblienVm(server.organizationId, server.oblienCredentialId, server.oblienVmId);
    return { server, id: server.id, executor: provider.executor, provider, conn: null, isLocal: false, ssh: null, hostPortConnection: null };
  }
  // resolveServerTargetTopology has rejected managed/missing connections.
  const sshHost = server.sshHost!;
  const conn = {
    host: sshHost,
    port: server.sshPort ?? 22,
    user: server.sshUser || "root",
  };
  const hostPortConnection: HostPortConnectionLocator = {
    sshHost,
    sshPort: server.sshPort,
    sshJumpHost: server.sshJumpHost,
    sshTransport: server.sshTransport,
    sshArgs: server.sshArgs,
  };
  // isLocal "This Server" OR a row that actually points at THIS host (a plain SSH
  // row for the local box — loopback / SERVER_IP — in the box-owning org). Both
  // resolve to the local host executor + mounted docker socket (DooD); dialing SSH
  // to them hits the API's own loopback (no sshd) — the "Can't reach 127.0.0.1"
  // failure. Org-gated (isLocalHostRow) so a teammate's org can't mint a host-root
  // target from a loopback row.
  if (isLocal) {
    // Self-heal the persisted flag so EVERY `server.isLocal` consumer (edge,
    // domains, tunnels, the servers list) agrees — not just this resolver.
    // One-time, idempotent, best-effort; never blocks or fails the deploy.
    if (!server.isLocal) {
      repos.server.update(server.id, { isLocal: true }).catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "platform/engine/lib/deployment-runtime");
      });
    }
    // POOLED, not a fresh `createHostExecutor()`. This executor outlives the call
    // (the deploy holds it), so it can't be scoped with `withHostExecutor` — but
    // `acquire` returns the shared host channel for a local row, which is what
    // stops one deploy from leaving behind an sshd session (#291).
    return {
      server,
      id: server.id,
      executor: await acquireLocalHostExecutor(server.id),
      conn,
      isLocal: true,
      ssh: null,
      hostPortConnection,
    };
  }
  const executor = await sshManager.acquire(server.id);
  const ssh = server.sshHost ? await buildSshConfig(server) : null;
  if (!ssh) {
    throw new Error("Invalid SSH configuration. Check host, auth method, and credentials.");
  }
  return { server, id: server.id, executor, conn, isLocal: false, ssh, hostPortConnection };
}

/**
 * A server's raw CommandExecutor + SSH endpoint, for the direct
 * server-to-server migration transfer. Thin façade over resolveServerExecutor.
 */
export async function createServerCommandExecutor(
  serverId: string,
  organizationId: string,
): Promise<{
  executor: CommandExecutor;
  conn: { host: string; port: number; user: string };
  isLocal: boolean;
}> {
  const { executor, conn, isLocal, provider } = await resolveServerExecutor(serverId, organizationId);
  if (!conn) {
    await provider?.dispose();
    throw new AppError("Direct SSH transfers require an SSH server connection.", 409, "SSH_CONNECTION_REQUIRED");
  }
  return { executor, conn, isLocal };
}

/** Map the shared SSH config → dockerode SSH transport options with pooled executor. */
function toDockerSshTransport(ssh: SshConfig, executor: CommandExecutor): DockerConnectionOptions {
  return {
    transport: "ssh" as const,
    executor, // ← reuses the pooled SSH connection for Docker API calls
    host: ssh.host,
    port: ssh.port,
    username: ssh.username,
    hostVerifier: ssh.hostVerifier,
    password: ssh.password,
    privateKey: ssh.privateKey,
    privateKeyPassphrase: ssh.privateKeyPassphrase,
    sshAgent: ssh.sshAgent,
    sshTransport: ssh.sshTransport,
    sshJumpHost: ssh.sshJumpHost,
    sshArgs: ssh.sshArgs,
    useSystemSsh: ssh.useSystemSsh,
  };
}

// ─── Per-deployment runtime resolution ───────────────────────────────────────

function assertDeploymentProjectTarget(snapshot: DeploymentMeta, projectId?: string) {
  if (snapshot.clusterId && projectId && snapshot.clusterProjectId !== projectId)
    throw new AppError("Cluster workload does not belong to this deployment's project", 404, "CLUSTER_WORKLOAD_NOT_FOUND");
}

/**
 * Resolve the correct RuntimeAdapter for an existing deployment.
 *
 * Used by observability endpoints (logs, restart, stop, usage) that
 * need the runtime matching the deployment's original target.
 *
 * Returns `serverId` so callers can retain/release the SSH connection
 * for long-lived operations (streaming).
 */
export async function resolveDeploymentRuntime(
  dep: Pick<Deployment, "meta" | "organizationId"> & Partial<Pick<Deployment, "projectId">>,
): Promise<{
  runtime: RuntimeAdapter;
  /**
   * Routing provider for the deployment's ACTUAL host — the local box, or a
   * remote server/sandbox over SSH. This is the single, reused routing the
   * deploy pipeline uses; callers that re-apply routes on edit MUST use it
   * rather than the global `platform()` singleton (which only ever targets the
   * orchestrator's local openresty).
   */
  routing: Platform["routing"];
  effectiveTarget: DeployTarget;
  serverId: string | null;
  /** Physical bind namespace used by durable host-port ownership. */
  hostPortTarget: HostPortTargetIdentity | null;
  /** Executor that reaches the same host as `routing`, including managed servers. */
  executor: Platform["executor"];
  /** Whether the static release mount is shared with this API process. */
  localHost: boolean;
}> {
  const snapshot = (dep.meta ?? {}) as DeploymentMeta;
  assertDeploymentProjectTarget(snapshot, dep.projectId);
  if (snapshot.managedServer && dep.projectId && snapshot.managedServer.projectId !== dep.projectId) {
    throw new AppError("Cloud Docker workspace does not belong to this deployment's project", 404, "CLOUD_WORKSPACE_NOT_FOUND");
  }
  const resolved = await resolveDeploymentPlatform(snapshot, {
    organizationId: dep.organizationId,
  });
  return {
    runtime: resolved.platform.runtime,
    routing: resolved.platform.routing,
    effectiveTarget: resolved.effectiveTarget,
    serverId: resolved.serverId,
    hostPortTarget: resolved.hostPortTarget,
    executor: resolved.platform.executor,
    localHost: resolved.platform.localHost,
  };
}

/**
 * The RUNTIME ALONE for a deployment — for READ paths (live container state,
 * logs, usage) that never provision anything.
 *
 * `resolveDeploymentRuntime` above picks `.runtime` off a FULL platform, and
 * building that platform is not free: on a bare self-hosted box `createPlatform`
 * eagerly constructs the infra provider, which runs `detectOpenRestyPaths` and
 * then re-asserts the nginx.conf include + self-heals the edge Lua — inside the
 * `provision:local` provision lock. Fine for a deploy; wrong for a POLLED read,
 * which only needs one `docker ps`, and which then contends with any in-flight
 * deploy holding that lock (that contention is how service status timed out and
 * rendered "unknown" while the containers were up).
 *
 * The target decision is NOT re-derived here: `resolveEffectiveTarget` stays the
 * one authority (so `deployTarget:"server"` with no recorded serverId, and a
 * desktop deployment with no deployTarget, both resolve exactly as a deploy
 * would), and the server→docker transport stays `createServerDockerRuntime`.
 * Only cloud keeps the platform path — its runtime is an Oblien HTTP client with
 * no executor and no OpenResty, so there is nothing to skip.
 *
 * Callers own `runtime.dispose()` (tears down the SSH loopback bridge; no-op on
 * the socket transport).
 */
/**
 * Every container an existing deployment owns: its services' containers when it
 * has any, else its own single container, then its runtime role containers
 * (workers, schedulers) in recorded order. The web container comes first, so a
 * resume starts it first. Duplicate ids appear once.
 *
 * Shared because "the deployment's container" is plural for a compose project and
 * singular everywhere else, and each caller that re-derived it got a different
 * answer — `disableProject` read `deployment.containerId` alone, so pausing a
 * compose project stopped the app and left every sidecar running.
 */
export async function deploymentContainerIds(
  dep: Pick<Deployment, "id" | "containerId" | "roleContainers">,
): Promise<string[]> {
  // Deliberately NOT error-swallowing: if we can't read the service rows we don't
  // know how many containers this deployment has, and falling back to the single
  // `containerId` would quietly act on one of them.
  const rows = await repos.service.listByDeployment(dep.id);
  const serviceIds = [
    ...new Set(rows.map((r) => r.containerId).filter((id): id is string => !!id)),
  ];
  const primaryIds =
    serviceIds.length > 0
      ? serviceIds
      : // The compose sentinel is a marker, not a container: returning it made a pause
        // report success having stopped nothing (docker 404 → `isAbsent` → swallowed).
        isRealContainerRef(dep.containerId)
        ? [dep.containerId]
        : [];
  const roleIds = (dep.roleContainers ?? []).map((ref) => ref.containerId).filter((id) => !!id);
  return [...new Set([...primaryIds, ...roleIds])];
}

/**
 * Run one container action against a deployment's runtime — THE entry point for
 * every non-deploy runtime operation (enable/disable, restart, logs, info, usage).
 *
 * It exists because each of those call sites used to open its own transport, and
 * each got a different subset of the three things all of them need:
 *
 *   1. the READ resolver, not a full platform. A full platform builds the infra
 *      provider, which runs `detectOpenRestyPaths` plus the edge-Lua self-heal
 *      inside the `provision:local` provision lock — so a status read or a pause
 *      queued behind any in-flight deploy. That is the "the action takes forever"
 *      half of the service-panel timeouts, and the project actions still had it.
 *   2. `dispose()`, always. The SSH branch mints a NEW loopback bridge per
 *      runtime (see docker.ts `watchContainerEvents`), so a call site that
 *      forgets leaks a listening socket plus an ssh client per click — and the
 *      bridge's own accept path warns about exactly the fd pressure that causes.
 *   3. one error classification. A refused key or an unreachable box is not a
 *      client error; mapping it here means every caller reports 503 with the real
 *      cause instead of each inventing a status.
 *
 * For a LONG-LIVED runtime (log streaming, where the transport must outlive this
 * call) use `resolveDeploymentRuntimeForRead` directly and dispose in the
 * stream's cleanup — this helper's whole contract is that the runtime is dead
 * when it returns.
 */
export async function withDeploymentRuntime<T>(
  dep: Pick<Deployment, "meta" | "organizationId">,
  fn: (runtime: RuntimeAdapter, serverId: string | null) => Promise<T>,
): Promise<T> {
  const { runtime, serverId } = await resolveDeploymentRuntimeForRead(dep);
  try {
    return await fn(runtime, serverId);
  } catch (err) {
    observeCaughtError(err, "platform/engine/lib/deployment-runtime");
    throw asHostUnreachable(err);
  } finally {
    disposeRuntime(runtime);
  }
}

/**
 * THE disposal step, so "how do we release a transport" has one answer.
 *
 * Best-effort: a transport that is already dead can't
 * be closed politely, and a teardown failure must never replace the caller's real
 * error. Every caller releases unconditionally: even a bare runtime can borrow
 * a pooled SSH connection. Managed admission waits for disposal because it can
 * execute remote source cleanup after closing the transport. Other callers release
 * in the background. Process-owned runtimes are excluded below.
 */
export function disposeRuntime(runtime: RuntimeAdapter | null | undefined): void {
  release(runtime);
}

/** The one place `dispose()` is actually invoked. Structural rather than typed to
 *  `RuntimeAdapter` because the platform loop below releases whichever layers we
 *  decided to release, and those don't share an interface. */
function release(layer: { dispose?: () => Promise<void> } | null | undefined): void {
  if (!layer || ownedByProcessPlatform(layer)) return;
  try {
    const completion = trackBackgroundWork(Promise.resolve(layer.dispose?.()).catch((diagnosticFailure) => {
      observeCaughtError(diagnosticFailure, "platform/engine/lib/deployment-runtime");
    }));
    currentManagedCommandTracking()?.defer(completion);
  }
  catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "platform/engine/lib/deployment-runtime"); /* Teardown must not replace the operation's error. */ }
}

/**
 * Is this layer one the process-wide platform owns, rather than one this resolve built?
 *
 * `resolveDeploymentPlatform` returns `basePlatform` itself — the `getPlatform()` singleton —
 * whenever the effective target is cloud and no org-scoped platform is needed, which on the
 * SaaS (`CLOUD_MODE`) is every such request. `withDeploymentPlatform`'s `finally` then hands
 * the singleton's own layers to `release()`, so one deploy's teardown would dispose the
 * transport every other request in the process is using. It is a no-op today only because a
 * cloud runtime happens to have no `dispose()` — which is precisely the assumption
 * `PLATFORM_DISPOSAL` exists to stop us from making, and it dies the day one gains one.
 *
 * Identity, not a flag: the caller cannot know whether the resolver handed it a fresh
 * platform or the shared one, so asking it to declare ownership reintroduces the bug at
 * fourteen call sites. `peekPlatform` rather than `platform()` because disposal must still
 * work before startup and in unit tests, where "there is no singleton" means "not it".
 */
function ownedByProcessPlatform(layer: object): boolean {
  const shared = peekPlatform();
  if (!shared) return false;
  return (Object.keys(PLATFORM_DISPOSAL) as PlatformDisposableField[]).some(
    (field) => shared[field] === layer,
  );
}

/**
 * Every `Platform` field that CAN be disposed — read off the type, not listed by
 * hand, so a provider that gains a `dispose()` cannot stay invisible here.
 *
 * The probe is `"dispose" extends keyof T` rather than `T extends { dispose?: … }`
 * because an OPTIONAL member is satisfied by every object type: that predicate
 * matches all seven fields and asserts nothing.
 */
type PlatformDisposableField = {
  [K in keyof Platform]-?: "dispose" extends keyof NonNullable<Platform[K]> ? K : never;
}[keyof Platform];

/**
 * Release it, or keep it and say who owns it instead. Total over
 * `PlatformDisposableField`, so a `dispose()` added to `RoutingProvider`,
 * `SslProvider` or `SystemManager` is a missing-key error here (TS2739) rather than
 * a silent leak at all fourteen `disposePlatform` sites — a leak that surfaces as fd
 * exhaustion hours later, nowhere near the resolve that caused it. The union value
 * type is what makes it a decision: you cannot satisfy the key with `undefined`.
 */
const PLATFORM_DISPOSAL: Record<PlatformDisposableField, "release" | { keep: string }> = {
  runtime: "release",
  // The pool owns the executor; disposing it directly would disconnect other
  // borrowers. Runtime disposal releases this platform's hold on that connection,
  // so all routing/SSL/executor work must finish before disposing the platform.
  executor: { keep: "pooled per server by sshManager; shared with concurrent work" },
};

/**
 * `disposeRuntime` for anything that carries a platform. Use in a `finally` on
 * flows too long to wrap in `withDeploymentPlatform`.
 *
 * Takes either shape the resolvers hand back — `resolveTargetPlatform` returns a
 * bare `Platform`, `resolveDeploymentPlatform` wraps it next to the effective target
 * and server id. Both are real and both need releasing, so accepting both beats
 * making ten call sites reach through `.platform`; `Platform` declares no `platform`
 * field, so the narrowing is exact.
 */
export function disposePlatform(
  resolved: Platform | { platform: Platform } | null | undefined,
): void {
  if (!resolved) return;
  const p = "platform" in resolved ? resolved.platform : resolved;
  const decisions = Object.entries(PLATFORM_DISPOSAL) as [
    PlatformDisposableField,
    (typeof PLATFORM_DISPOSAL)[PlatformDisposableField],
  ][];
  for (const [field, decision] of decisions) {
    if (decision === "release") release(p[field]);
  }
}

/**
 * `withDeploymentRuntime`'s twin for the FULL platform — routing + ssl + system
 * alongside the runtime.
 *
 * Separate function rather than a flag because the two have genuinely different
 * costs and the choice must stay visible at the call site: this one builds the
 * infra provider (OpenResty detect + edge-Lua self-heal, under the provision
 * lock), which is right for a route apply and wrong for a status read.
 *
 * The reason it exists at all: `createPlatform` builds its Docker runtime
 * EAGERLY, and an SSH one binds a loopback bridge in the constructor path — so
 * even a caller that only wanted `.routing` and never touches `.runtime` had
 * already bound a listener that only `dispose()` closes.
 */
export async function withDeploymentPlatform<T>(
  dep: Pick<Deployment, "meta" | "organizationId"> & Partial<Pick<Deployment, "projectId">>,
  fn: (resolved: {
    runtime: RuntimeAdapter;
    routing: Platform["routing"];
    ssl: Platform["ssl"];
    executor: Platform["executor"];
    effectiveTarget: DeployTarget;
    serverId: string | null;
    /** Physical TCP bind namespace matching this exact routing/executor target. */
    hostPortTarget: HostPortTargetIdentity | null;
  }) => Promise<T>,
): Promise<T> {
  assertDeploymentProjectTarget((dep.meta ?? {}) as DeploymentMeta, dep.projectId);
  const resolved = await resolveDeploymentPlatform((dep.meta ?? {}) as DeploymentMeta, {
    organizationId: dep.organizationId,
  });
  try {
    return await fn({
      runtime: resolved.platform.runtime,
      routing: resolved.platform.routing,
      ssl: resolved.platform.ssl,
      executor: resolved.platform.executor,
      effectiveTarget: resolved.effectiveTarget,
      serverId: resolved.serverId,
      hostPortTarget: resolved.hostPortTarget,
    });
  } catch (err) {
    observeCaughtError(err, "platform/engine/lib/deployment-runtime");
    throw asHostUnreachable(err);
  } finally {
    disposePlatform(resolved);
  }
}

/**
 * Re-label "we could not reach the host" as a 503 `HostUnreachableError`, keeping
 * the underlying message (which already names the target and the fix — see
 * ssh-support.ts). Anything else passes through untouched.
 *
 * The distinction is the whole point: a 400 tells the operator they sent a bad
 * request, when in fact their request was fine and the server was not.
 */
function asHostUnreachable(err: unknown): unknown {
  if (err instanceof HostUnreachableError) return err;
  // isConnectionLoss, not the raw adapter predicate: lib/remote-state.ts is this
  // app's one present/absent/unreachable classifier, and it additionally catches
  // the executor's lowercase command-timeout string.
  if (isHostChannelUnavailableError(err) || isConnectionLoss(err)) {
    return new HostUnreachableError(safeErrorMessage(err));
  }
  return err;
}

export async function resolveDeploymentRuntimeForRead(
  dep: Pick<Deployment, "meta" | "organizationId"> & Partial<Pick<Deployment, "projectId">>,
): Promise<{
  runtime: RuntimeAdapter;
  serverId: string | null;
  hostPortTarget: HostPortTargetIdentity | null;
}> {
  const destination = await resolveExecutionDestination(
    (dep.meta ?? {}) as DeploymentMeta, dep.organizationId);
  const { snapshot } = destination;
  assertDeploymentProjectTarget(snapshot, dep.projectId);
  if (snapshot.managedServer && dep.projectId && snapshot.managedServer.projectId !== dep.projectId) {
    throw new AppError("Cloud Docker workspace does not belong to this deployment's project", 404, "CLOUD_WORKSPACE_NOT_FOUND");
  }
  const effectiveTarget = resolveEffectiveTarget(platform().target, snapshot);

  if (isHostedTarget(effectiveTarget)) throw new AppError("The provider manages this release without a server runtime.", 409, "PROVIDER_MANAGED_RELEASE");
  if (effectiveTarget === "cluster") {
    const { resolveClusterDeploymentRuntime } = await import("./cluster-deployment-target");
    return resolveClusterDeploymentRuntime(snapshot, dep.organizationId);
  }

  const runtimeMode = resolveSnapshotRuntimeMode(snapshot, effectiveTarget);

  if (effectiveTarget === "server") {
    const target = destination.server
      ? await createServerExecutor(await serverTargetTopology(destination.server, dep.organizationId))
      : await resolveServerExecutor(snapshot.serverId, dep.organizationId);
    const runtime = runtimeMode === "docker"
      ? await createDockerRuntimeForResolvedServer(target, dep.organizationId)
      : await createWithRetainedConnection(target.executor, async () => new BareRuntime({ executor: target.executor }), target.provider && (() => target.provider!.dispose()));
    try {
      return {
        runtime,
        // Use the concrete id from the same resolution as the transport.
        serverId: target.id,
        hostPortTarget: await resolveServerHostPortTarget(target),
      };
    } catch (error) {
      disposeRuntime(runtime);
      throw error;
    }
  }
  if (effectiveTarget === "local" && !isNativeStaticRelease(snapshot)) {
    await assertLocalDeploymentAccess(dep.organizationId);
    const runtime = runtimeMode === "docker"
      ? await DockerRuntime.create({ transport: "socket" })
      : platform().runtime.name === "bare" ? platform().runtime
      : await (async () => {
          const executor = await acquireLocalHostExecutor();
          return createWithRetainedConnection(executor, async () => new BareRuntime({ executor }));
        })();
    return {
      runtime,
      serverId: null,
      hostPortTarget: LOCAL_HOST_PORT_TARGET,
    };
  }
  const resolved = await createDeploymentPlatform(destination, {
    organizationId: dep.organizationId,
  });
  return {
    runtime: resolved.platform.runtime,
    serverId: resolved.serverId,
    hostPortTarget: resolved.hostPortTarget,
  };
}
