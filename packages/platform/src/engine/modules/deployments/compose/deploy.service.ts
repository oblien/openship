import { isDeepStrictEqual } from "node:util";
import { activeServiceSecrets, type RuntimeSecrets } from "../../external-secrets/runtime";
/**
 * Compose deploy service - deploys multi-service projects.
 *
 * Instead of building a single image and running one container,
 * compose deployments:
 *   1. Ensure a shared Docker network for the project
 *   2. Deploy each enabled service as a separate container on that network
 *   3. Track per-service container state in serviceDeployment rows
 *   4. Services discover each other by name (hostname = service name)
 */

import { registerProjectRoute, createProjectRouteRegistrar } from "@repo/platform/engine/lib/project-route-registration";
import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { findActiveDeployment, findProjectDeployment } from "@repo/platform/engine/lib/active-deployment";
import { repos, type Deployment, type Domain, type Project, type Service } from "@repo/db";
import { deploymentForcesImagePull, isMutableImageRef } from "../image-pull-policy";
import type { DeploymentConfigSnapshot } from "../build.service";
import { assertSecurityUpdateEnvironment } from "../../updates/security-refresh-guard";
import { assertDeployVolumePolicy } from "../host-mount-policy";
import { assertCloudDeploymentLimits } from "../../../lib/plan-guard";
import { resolveInheritedResources, resolveRuntimeResources } from "../../../lib/resources";
import { posix as pathPosix } from "node:path";
import {
  SYSTEM,
  assertWorkloadReplicas,
  assertWorkloadReplicaTopology,
  mapConcurrent,
  runDependencyTasks,
  parseComposeDurationNs,
  resolveServiceHostnameLabel,
  normalizeServiceLabel,
  buildPublicUrlLookup,
  servicePortPairs,
  resolvePublicUrlTemplate,
  getAppPrepareSteps,
  resolveProjectVolumes,
  sanitizeProxySettings,
  composeNamespaceDependencies,
  parseComposeNamespace,
  composeNamespaceRef,
  validateComposeNamespaces,
  ownsNetworkEndpoint,
  parseContainerHosts,
  UNLIMITED_RESOURCES,
  DeployError,
  safeErrorMessage,
  isWildcardHostname,
  withTimeout,
  type ComposeAdvanced,
  validateComposeGpuConfig,
  parseComposeShmSize,
  type ProxySettings,
} from "@repo/core";
import { getTemplateForOrg } from "../../apps/catalog-source";
import { runAppPrepareCommand } from "./app-prepare";
import { ServiceCutoverRecoveryError } from "./cutover-recovery";
import { ComposeImagePreparation } from "./image-preparation";
import { attachLinkedNetworks } from "../attach-linked-networks";
import {
  auditStaticOutput,
  describeOutputFinding,
  outputFindingIsBroken,
  staticOutputTargets,
} from "../output-audit.service";
import {
  BareRuntime,
  BuildLogger,
  DockerRuntime,
  CloudDockerRuntime,
  isDockerReplicaRef,
  CloudInfraProvider,
  containerInfoFromDockerSummary,
  ensureEdge,
  STATIC_RELEASE_BASE,
  allocateHostPort,
  loopbackPortInventoryFor,
  rootOrDegrade,
  resolveEnvironment,
  runDeployPipeline,
  withDeploymentProgress,
  sharedMountExecutor,
  type CommandExecutor,
  type ContainerInfo,
  type DeployConfig,
  type DeployEnvironment,
  type LogEntry,
  type MultiServiceDeployConfig,
  type MultiServiceDeployResult,
  type MultiServiceRuntimeAdapter,
  type PromptUserFn,
  type ResourceConfig,
  type RouteRegistrationOptions,
  type RoutingProvider,
  type SslProvider,
  type SystemManager,
} from "@repo/adapters";
import { decryptEnvMap, encrypt } from "../../../lib/encryption";
import { isLoopbackHost, resolveServerHost } from "../../../lib/server-target";
import { resolveEdgeTargetHost } from "../../../lib/edge-target";
import { containerIdForService } from "../../services/service-container";
import { isMaterializedAppRow } from "../../services/materialized-app-row";
import { serviceRuntimeCommand } from "../../services/service-runtime-command";
import { isConnectionLoss } from "../../../lib/remote-state";
import {
  appConfigHostPath,
  appConfigHostServiceRoot,
  withAppConfigHost,
  writeAppConfigFile,
} from "./app-config-host";
import { assertValidGeneratedConfigFiles } from "../../../lib/generated-config-files";
import {
  auditRoutedDomainTls,
  buildProjectRouteDomains,
  buildServiceRouteDomains,
  createTrackedSslProvider,
  ensureRouteDomainRecord,
  hostTerminatesTlsLocally,
  toRoutedDomainInputs,
  withEnsuredDomainRecord,
  type PlannedRouteDomain,
} from "../../../lib/routing-domains";
import {
  pickPrimaryServiceId,
  resolveServiceEndpointUrls,
  resolveServicePublicEndpoints,
} from "../../../lib/public-endpoints";
import { ensureManagedEdgeProxy } from "../../../lib/managed-edge-proxy";
import { ensureRoutingReady } from "../../../lib/edge-reconcile";
import { resolveEdgeProviderOptions } from "../../../lib/edge-provider-options";
import { pinnedEdgeImage } from "../../../lib/edge-image";
import * as sessionManager from "../session-manager";
import { isStaticService, resolveSubAppRecipe, parseServicePort, serviceAliasExtras } from "../../../lib/deployable-service";
import { auditPorts } from "../port-audit.service";
import {
  allocateAndReservePinnedHostPort,
  convergeTargetHostPortClaims,
  convergeTargetHostPortClaimsUnlocked,
  prepareTargetPinnedHostPorts,
  type VerifiedCarriedPinnedHostPort,
  releaseNewPinnedHostPortClaims,
  withHostPortTargetLock,
  type AllocatedPinnedHostPort,
} from "../pinned-host-ports";
import type { HostPortTargetIdentity } from "../../../lib/host-port-target";
import { reserveResolvedLoopbackRoutes } from "../observed-host-port-claims";
import {
  recordUnstableServices,
  verifyDeployedContainers,
  type StabilityFinding,
  type StabilityTarget,
} from "../stability-audit.service";
import { resolveReadinessGate, type ResolvedReadinessGate } from "../readiness-gate";
import { assertExactServiceTargets } from "../exact-service-targets";
import { probeDeployedReadiness } from "../readiness-probe";
import { waitForDependencyCondition } from "../dependency-readiness";
import { hostChannelDeployNotice, type PortCheckResult } from "../../../lib/deployment-runtime";
import {
  buildProjectServiceUpstream,
  describeCandidatePorts,
} from "../../../lib/project-service-upstream";
import { resolveRouteRedirect } from "../../../lib/domain-redirect";
import { isRealContainerRef } from "../../../lib/container-ref";
import { resolveServicePort } from "./domain-helpers";
import { loadServiceDeployEnvironment } from "./required-env-preflight";
import { compileProjectRoutingFields } from "../../../lib/project-routing-fields";
import { buildCompositeRegistration, buildDomainFanoutRegistrations, planCompositeRoute, resolveDomainFanoutRoutes } from "./composite-route";
import { collectComposeRoutePortDemands } from "./route-port-demands";
import { hasRestorableServicePorts } from "./cutover-route-identity";
import { restoreProjectRouting } from "./recover-service-routing";
import { newerThanRestoredRelease, serviceKind } from "./project-services";
import { replaysFrozenDeployment } from "../deployment-artifacts";
import {
  OUT_OF_SCOPE_SKIP_REASON,
  isUntargetedAndUndeployable,
  resolveDeployImage,
} from "./service-scope";
import {
  buildUpstreamUrl,
  resolveRouteStrategy,
  usesHostLoopbackUpstream,
} from "../../../lib/upstream-url";
import {
  portOnlyTcpContainerPorts,
  upstreamHostPortFor,
  withLoopbackPublishAll,
} from "../../../lib/loopback-publish";
import { findForeignComposeCollisions } from "./foreign-compose-collision";
import {
  deploymentCancellationKeepsProvisioned,
  throwIfDeploymentCancelled,
} from "../deployment-cancellation";
import { liveMatchTiersForDeployment, resolveLiveServiceState } from "../../services/live-state";

import { beginDeploymentVerification } from "../deployment-verification";

const CARRIED_STATE_PREFLIGHT_TIMEOUT_MS = 15_000;

export interface ComposeDeployResult {
  /** `reconciling` when at least one service's outcome is UNKNOWN because the
   *  connection dropped after its container started — the deploy can't be
   *  finalized until reconciliation reads the true remote state. */
  status: "ready" | "failed" | "reconciling";
  /** Internal lifecycle hooks; never part of the HTTP/SDK deployment contract. */
  cutover?: {
    containerId: string;
    commit(): Promise<void>;
    rollback(): Promise<boolean>;
  };
  summary: {
    total: number;
    /** Services that came up — INCLUDING the ones merely carried forward. */
    successful: number;
    /** Services this pass actually (re)created or (re)served. Derived from the
     *  per-service `carried` flag rather than counted alongside `successful`, so a
     *  future success site can't forget to increment it. `deployed === 0` with
     *  `successful > 0` is the all-carried no-op (`composeDeployMadeNoChanges`). */
    deployed: number;
    failed: number;
    /** Services whose container started but whose outcome is unverified
     *  (connection lost mid-deploy). Neither success nor failure yet. */
    indeterminate: number;
    /** This pass changed state OUTSIDE the per-service deploy branch — it reaped a
     *  de-listed container or persisted env. Keeps such a run from being read as a
     *  no-op just because every surviving service was carried. */
    mutated: boolean;
    failedServices: string[];
  };
  /** The container the project's canonical route points at — the primary service's
   *  (`pickPrimaryServiceId`), not `services.find((s) => s.containerId)`, which
   *  follows topoSort order and so named the database an app `dependsOn` (#498).
   *  Undefined when no service came up with a container. */
  primaryContainerId?: string;
  services: Array<{
    serviceId: string;
    serviceName: string;
    containerId?: string;
    status: string;
    ip?: string;
    /** Compatibility scalar for the pinned/primary host port. */
    hostPort?: number;
    /**
     * Every published binding, keyed by CONTAINER port → host port.
     *
     * The scalar above cannot answer "what is port N published on" for a container
     * publishing several: it is the pinned PRIMARY, so a project-level route on any
     * other port was dialed at the primary's publish and reached a different app.
     * Persisted in `service_deployment.host_ports` and also carried on the live
     * result so routing in this pass does not need to read it back.
     */
    hostPortByContainerPort?: Record<number, number>;
    error?: string;
    /** Kept running exactly as-is: nothing built, created, or port-probed. */
    carried?: true;
    /**
     * Host directory this service's built files live in — set INSTEAD of
     * containerId/ip/hostPort for a self-hosted static sub-app, which the edge
     * serves from disk rather than proxying to a container. Consumed by the
     * composite route resolver.
     */
    staticRoot?: string;
  }>;
  warning?: string;
  /** Per-domain routing failures on an otherwise-successful deploy (domains are
   *  optional — a routing failure never fails a compose deploy). Surfaced as the
   *  project "routing action required" signal. Empty/absent = all routes OK. */
  routeWarnings?: string[];
  /** Hosts actually registered by this rollout, for deferred DNS cutover. */
  routedHostnames?: string[];
  /**
   * Domains that ARE routed but hold no certificate — `registerRoute` succeeds
   * without one (the edge keeps a bootstrap self-signed cert on :443), so these
   * never appear in `routeWarnings`. Kept as their own list because the remedy is
   * different: point DNS, then Verify — not "retry routing".
   */
  tlsPendingDomains?: string[];
  error?: string;
  publicUrl?: string;
  /** Advisory per-service port-probe results (exposed services only). */
  portChecks?: PortCheckResult[];
}

/**
 * True when this pass created, rebuilt, re-served, reaped and persisted NOTHING —
 * every service was carried forward. Such a run owns no containers and no image of
 * its own, so promoting it to the live release points the project at an empty
 * record (#498).
 *
 * Gated POSITIVELY on `ready` + a non-empty service set rather than on
 * `failed === 0`: the prepare-failure return reports `status: "failed"` with
 * `failed === 0`, and the no-services return reports zeroes for everything, so a
 * negative test would reclassify both as "no changes".
 *
 * Lives here rather than inside `deployComposeServices` because
 * `provisionServiceContainer` calls that directly and needs a genuine failure to
 * keep throwing — only the pipeline settles a deployment row.
 */
export function composeDeployMadeNoChanges(result: ComposeDeployResult): boolean {
  return (
    result.status === "ready" &&
    result.summary.total > 0 &&
    result.summary.deployed === 0 &&
    result.summary.failed === 0 &&
    !result.summary.mutated
  );
}

/**
 * Every service that must be RUNNING before this one is created.
 *
 * `depends_on` is the declared half. The other half is implicit and mandatory: a
 * service sharing a sibling's network or PID namespace resolves to that sibling's
 * container id, and Docker resolves it at create time — so the provider existing
 * is a hard precondition, not a preference. Folding both into one list is what
 * lets the topological sort and the "dependency didn't come up" guard treat them
 * identically, instead of each growing its own idea of what a dependency is.
 */
export function effectiveDependencies(svc: Pick<Service, "dependsOn" | "advanced">): string[] {
  const declared = (svc.dependsOn as string[] | null) ?? [];
  const namespaces = composeNamespaceDependencies(svc.advanced as ComposeAdvanced | null);
  return namespaces.length === 0
    ? declared
    : [...declared, ...namespaces.filter((n) => !declared.includes(n))];
}

export function topoSort(services: Service[]): Service[] {
  const byName = new Map(services.map((s) => [s.name, s]));
  const sorted: Service[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();

  function visit(svc: Service) {
    if (visited.has(svc.name)) return;
    if (visiting.has(svc.name)) {
      // Circular dependency — break the cycle by returning, and let this node be
      // emitted by the frame that is ALREADY on the stack for it. Pushing it here
      // instead emitted it twice (once now, once when that frame completed), and a
      // duplicate in `ordered` means the deploy loop runs one service twice —
      // second pass hits the UNIQUE(deploymentId, serviceId) index on its
      // service_deployment row. `visiting` still holds the name, so a deeper
      // re-entry keeps terminating here; there is no order that satisfies a cycle,
      // but every service appears exactly once.
      return;
    }
    visiting.add(svc.name);
    for (const depName of effectiveDependencies(svc)) {
      const dep = byName.get(depName);
      if (dep) visit(dep);
    }
    visiting.delete(svc.name);
    visited.add(svc.name);
    sorted.push(svc);
  }

  for (const svc of services) {
    visit(svc);
  }
  return sorted;
}

/**
 * Turn a service's stored namespace modes into the values Docker takes, or say why
 * it can't be done.
 *
 * `service:<name>` is resolved HERE, against what this deployment actually
 * produced, for two reasons: a reference to a service that isn't in the stack (or
 * that didn't come up) has to fail the dependent rather than reach the daemon as
 * an unresolvable id, and the container id is the unambiguous handle — a name
 * would be re-resolved by the daemon later, after we've stopped watching.
 */
export function resolveServiceNamespaces(
  svc: Pick<Service, "name" | "advanced">,
  containerIdByServiceName: Map<string, string>,
  stackServiceNames: Set<string>,
): { namespaces?: { network?: string; pid?: string }; error?: string } {
  const advanced = svc.advanced as ComposeAdvanced | null;
  const namespaces: { network?: string; pid?: string } = {};

  for (const [key, value, field] of [
    ["network", advanced?.networkMode, "network_mode"],
    ["pid", advanced?.pidMode, "pid"],
  ] as const) {
    const parsed = parseComposeNamespace(value, field);
    if (parsed && !parsed.ok) return { error: parsed.reason };
    const ref = parsed?.ref;
    if (!ref) continue;
    if (ref.kind === "none") {
      namespaces[key] = "none";
      continue;
    }
    if (ref.service === svc.name) {
      return { error: `${field}: service:${ref.service} refers to itself.` };
    }
    if (!stackServiceNames.has(ref.service)) {
      return {
        error:
          `${field}: service:${ref.service} is not a service in this stack. ` +
          `Reference one of its own services.`,
      };
    }
    const containerId = containerIdByServiceName.get(ref.service);
    if (!containerId) {
      return {
        error:
          `${field}: service:${ref.service} has no running container to share, so ` +
          `this service cannot start.`,
      };
    }
    namespaces[key] = `container:${containerId}`;
  }

  return Object.keys(namespaces).length > 0 ? { namespaces } : {};
}

function resolveServicePublicPort(service: Service): number | undefined {
  if (!service.exposed) return undefined;
  return resolveServicePort(service) ?? undefined;
}

function resolveServicePublicSlug(project: Project, service: Service): string | undefined {
  if (!service.exposed || service.domainType === "custom") return undefined;
  return resolveServiceHostnameLabel(
    project.slug ?? project.name,
    service.name,
    service.domain ?? undefined,
    serviceKind(service),
  );
}

function resolveServiceCustomDomain(service: Service): string | undefined {
  if (!service.exposed || service.domainType !== "custom") return undefined;
  return service.customDomain ?? undefined;
}

function resolveServicePublicUrl(project: Project, service: Service): string | undefined {
  const customDomain = resolveServiceCustomDomain(service);
  if (customDomain) return isWildcardHostname(customDomain) ? undefined : `https://${customDomain}`;

  const publicSlug = resolveServicePublicSlug(project, service);
  return publicSlug ? `https://${publicSlug}.${SYSTEM.DOMAINS.CLOUD_DOMAIN}` : undefined;
}

/**
 * Every `{{publicUrl:…}}` key for a deploy: `<name>` (the service's primary URL)
 * and `<name>:<port>` for each ROUTED container port plus each published
 * host/container port. Two sources only — a PERSISTED route (a hostname a human
 * chose) and the honest `http://<host>:<hostPort>` a published port answers on —
 * and a route always wins the port it owns.
 *
 * Per-port entries are filled for EVERY service, including one that already has a
 * primary URL. Convex routes :3210 to a chosen domain and leaves :3211 port-only;
 * skipping the whole service once :3210 resolved left `{{publicUrl:backend:3211}}`
 * with no entry at all, which became `CONVEX_SITE_ORIGIN=""` in the container.
 */
export function buildServicePublicUrlMap(
  project: Project,
  services: readonly Service[],
  host: string | null,
): Map<string, string> {
  return buildPublicUrlLookup(
    services.map((svc) => ({
      name: svc.name,
      routedUrls: new Map(
        resolveServiceEndpointUrls(project, svc).map(({ port, url }) => [port, url]),
      ),
      portPairs: servicePortPairs(svc.ports as string[] | null),
      primaryPort: parseServicePort(svc.exposedPort) ?? undefined,
    })),
    host,
  );
}

/** One env key whose `{{publicUrl:…}}` token(s) resolved to nothing. */
export interface UnresolvedEnvPublicUrl {
  key: string;
  tokens: string[];
}

/**
 * Substitute `{{publicUrl:…}}` across a merged env map, REPORTING every key that
 * couldn't be resolved and OMITTING it.
 *
 * A half-resolved origin is not a value. `CONVEX_SITE_ORIGIN=""` reads as
 * "configured, deliberately blank" to the container and there is nothing in it
 * that says otherwise, so the variable is left UNSET (the image's own default
 * applies) and the caller warns loudly instead.
 */
export function resolveEnvPublicUrls(
  env: Record<string, string>,
  urlForService: (serviceName: string, port?: number) => string | undefined,
): { env: Record<string, string>; unresolved: UnresolvedEnvPublicUrl[] } {
  const out: Record<string, string> = {};
  const unresolved: UnresolvedEnvPublicUrl[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") {
      out[key] = value;
      continue;
    }
    const resolved = resolvePublicUrlTemplate(value, urlForService);
    if (resolved.unresolved.length > 0) {
      unresolved.push({ key, tokens: resolved.unresolved.map((p) => p.token) });
      continue;
    }
    out[key] = resolved.value;
  }
  return { env: out, unresolved };
}

/**
 * Host a CONTAINER may dial to reach a published HOST port on the box this deploy
 * targets, or `{ host: null, reason }`.
 *
 * A server row's `sshHost` is display-only for the local "This Server" row —
 * self-server.ts writes `127.0.0.1` there when no public address was known — and
 * inside a container `127.0.0.1` is the container itself, so injecting it hands
 * the app a self-referential origin. Loopback is therefore treated as UNKNOWN and
 * the one edge-target resolver is asked for this box's real address rather than a
 * host being invented here. Cloud publishes no host port to dial, so it stays
 * unresolved there (the reason is surfaced in the deploy log).
 */
export async function resolvePortOnlyEnvHost(
  organizationId: string,
  opts: { serverId?: string; cloudRuntime?: boolean } = {},
): Promise<{ host: string | null; reason?: string }> {
  const stored = await resolveServerHost(organizationId, opts.serverId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/compose/deploy.service"); return null; });
  if (stored && !isLoopbackHost(stored)) return { host: stored };
  if (opts.cloudRuntime) {
    return { host: null, reason: "the cloud runtime publishes no host port to dial" };
  }
  const edge = await resolveEdgeTargetHost(organizationId, { serverId: opts.serverId }).catch(
    (diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/compose/deploy.service"); return null; },
  );
  if (edge?.host) return { host: edge.host };
  return {
    host: null,
    reason:
      edge?.reason ??
      (stored
        ? `the target server's only known address is ${stored}, which inside a container is the container itself`
        : "no address is known for the target server"),
  };
}

/**
 * Wall-clock ceiling for the whole advisory port audit of a stack.
 *
 * The audit is always-on (it's the source of the dashboard's "is that the right
 * port?" hint), so unlike the opt-in readiness gate it can't be turned off — which
 * means it must be bounded. Mirrors `PORT_CHECK_BUDGET_MS` in
 * projects/port-check.service.ts, which bounds the same probe for the same reason:
 * past the budget, degrade to no hint, never to a stalled deploy.
 */
const PORT_AUDIT_BUDGET_MS = 8000;

/** A service's public endpoints as DeployConfig entries (free slug resolved via
 *  the hostname-label default, custom hostname passed through). */
function serviceDeployPublicEndpoints(
  project: Project,
  service: Service,
): Array<{ port: number; domain?: string; customDomain?: string; domainType: "free" | "custom" }> {
  const out: Array<{
    port: number;
    domain?: string;
    customDomain?: string;
    domainType: "free" | "custom";
  }> = [];
  for (const endpoint of resolveServicePublicEndpoints(service, {
    projectSlug: project.slug ?? project.name,
  })) {
    if (endpoint.port === undefined) continue;
    if (endpoint.domainType === "custom") {
      out.push({ port: endpoint.port, customDomain: endpoint.customDomain, domainType: "custom" });
      continue;
    }
    const slug = resolveServiceHostnameLabel(
      project.slug ?? project.name,
      service.name,
      endpoint.domain ?? undefined,
      serviceKind(service),
    );
    out.push({ port: endpoint.port, domain: slug, domainType: "free" });
  }
  return out;
}

function toDeployRestartPolicy(restart?: string): DeployConfig["restartPolicy"] {
  if (restart === "always" || restart === "on-failure" || restart === "no") {
    return restart;
  }
  return "always";
}

function createServicePipelineLogger(
  parent: BuildLogger,
  serviceName: string,
  serviceId: string,
): BuildLogger {
  return new BuildLogger((entry) => {
    // Compose owns the global deploy step. Per-service pipeline step events are
    // intentionally kept out of the shared progress bar.
    if (entry.step && entry.stepStatus) return;
    if (entry.message === "No domains configured - skipping routing for this deployment.\n") {
      return;
    }
    parent.callback({
      ...entry,
      serviceName: entry.serviceName ?? serviceName,
      serviceId: entry.serviceId ?? serviceId,
    });
  });
}

/**
 * Persistent mounts for one row in the fan-out.
 *
 * A row's own `volumes` always wins. The fallback covers ONE case: the #231
 * materialized app row — the single app's own service row, created when the
 * project gained its first sidecar. Its build fields deliberately inherit from
 * the project snapshot rather than being copied, and storage inherits the same
 * way, so the project's "persistent storage" setting keeps reaching the app
 * after a sidecar is added instead of freezing at whatever it was that day.
 *
 * Deliberately keyed on the app row (a `monorepo` row named after the project)
 * and not on every inheriting row: a real monorepo's sub-apps would otherwise
 * all mount the SAME volume at the same path.
 */
function appRowVolumes(project: Project, service: Service): string[] {
  const own = (service.volumes as string[] | null) ?? [];
  if (own.length > 0) return own;
  const isAppRow = serviceKind(service) === "monorepo" && service.name === project.slug;
  if (!isAppRow) return [];
  return resolveProjectVolumes(project.volumes as string[] | null, project.framework);
}

/**
 * Effective caps for ONE service: its own compose-authored limits override the
 * project-wide config field by field, so a service that declares only
 * `mem_limit` keeps the project's CPU setting.
 *
 * Before this, an uploaded compose file's `mem_limit` / `deploy.resources.limits`
 * were parsed nowhere and silently discarded — a service asking for 4 GB got
 * whatever the project was set to.
 */
function resolveServiceResources(
  service: Service,
  projectResources: ResourceConfig | undefined,
): ResourceConfig {
  return resolveInheritedResources((service.advanced as ComposeAdvanced | null)?.resources, projectResources);
}

/** @internal Re-exported so the image-refresh contract can be tested without a Docker host. */
export { deploymentForcesImagePull, isMutableImageRef };

/** @internal Recognize only a host directory explicitly produced/pinned for
 * this service by the build phase. An arbitrary absolute `service.image` is
 * untrusted input, not proof that Docker should be bypassed or that the path
 * may be promoted. Exported for the artifact-trust regression contract. */
export function isStaticHostArtifact(
  serviceId: string,
  ref: string,
  staticServiceIds: ReadonlySet<string> | undefined,
  trustedRefs: ReadonlyMap<string, string> | undefined,
  previous?: {
    deploymentId: string;
    serviceId: string;
    status: string;
    imageRef: string | null;
  } | null,
): boolean {
  if (!staticServiceIds?.has(serviceId) || !ref.startsWith("/")) return false;
  const root = pathPosix.resolve(STATIC_RELEASE_BASE);
  const candidate = pathPosix.resolve(ref);
  if (!candidate.startsWith(`${root}/`)) return false;

  // A current build/pinned rollback carries an explicit service -> artifact
  // assertion from the build phase. In particular, do not infer this from the
  // service row's user-configurable `image` field.
  if (trustedRefs?.get(serviceId) === ref) return true;

  // A refresh or an untargeted static carry-forward has no current build result,
  // so its only safe source is the canonical promoted directory written by a
  // SUCCESSFUL prior service deployment. `previous.imageRef === ref` alone is
  // insufficient: failed rows preserve the attempted ref for diagnostics, and
  // that value can originate in a user-controlled service.image.
  if (
    previous?.status !== "success" ||
    previous.serviceId !== serviceId ||
    previous.imageRef !== ref ||
    previous.deploymentId.includes("/") ||
    previous.deploymentId.includes("\\") ||
    serviceId.includes("/") ||
    serviceId.includes("\\")
  ) {
    return false;
  }
  return ref === `${root}/releases/${previous.deploymentId}-${serviceId}`;
}

/** Trust local image availability only when the current orchestration ties the
 * exact service to the exact ref. A prior database row proves provenance, not
 * present-day daemon availability: letting it bypass Docker's pre-removal image
 * check could destroy the live container after its cached image was pruned. */
export function isPreparedLocalImage(
  service: Pick<Service, "id">,
  ref: string,
  preparedRefs: ReadonlyMap<string, string> | undefined,
): boolean {
  return preparedRefs?.get(service.id) === ref;
}

function serviceReplicaCount(project: Project, dep: Deployment, service: Service): number | undefined {
  const frozen = dep.meta as DeploymentConfigSnapshot | null;
  if (isMaterializedAppRow(project, service)) return frozen?.clusterId ? undefined : frozen?.replicas ?? 1;
  const recorded = frozen?.composeServices?.find(item => item.name === service.name);
  return recorded ? recorded.replicas : service.replicas ?? undefined;
}

export function createServiceRuntimeConfig(opts: {
  project: Project;
  dep: Deployment;
  service: Service;
  image: string;
  environment: Record<string, string>;
  runtime?: MultiServiceRuntimeAdapter;
  resources?: ResourceConfig;
  /** Docker-ready shared namespaces (`container:<id>` / `none`), pre-resolved. */
  namespaces?: { network?: string; pid?: string };
  /** Previous deployment's workspace id (cloud) — reuse to keep the disk. */
  /** Re-pull registry-backed mutable tags even when already cached. */
  forcePullImages?: boolean;
  /** The orchestrator already force-pulled this image before any service
   * cutover, so activation must not contact the registry a second time. */
  imageAlreadyPrepared?: boolean;
}): MultiServiceDeployConfig {
  validateComposeNamespaces(opts.service.advanced);
  const { project, dep, service, image, environment, resources, namespaces } =
    opts;
  const volumes = appRowVolumes(project, service);
  assertDeployVolumePolicy(volumes, opts.runtime);
  const { command: runtimeCommand, commandArgv } = serviceRuntimeCommand(service, environment);
  return {
    deploymentId: dep.id,
    projectId: project.id,
    slug: project.slug,
    serviceName: service.name,
    replicas: serviceReplicaCount(project, dep, service),
    image,
    ports: (service.ports as string[]) ?? [],
    environment,
    volumes,
    namespaceVolumes: service.namespaceVolumes,
    command: runtimeCommand,
    commandArgv,
    restart: service.restart ?? "unless-stopped",
    // Explicit updates, incoming deploy hooks and manual deploys of a mutable tag
    // force a fresh pull so a moved tag (:latest/:1) actually rolls forward.
    // Webhook/rollback deploys of an already-present image stay pull-if-missing.
    forcePull:
      !opts.imageAlreadyPrepared && deploymentForcesImagePull(dep, opts.forcePullImages, image),
    imageAlreadyPrepared: opts.imageAlreadyPrepared,
    advanced: service.advanced ?? undefined,
    // Operator-chosen east-west alias (service.advanced.alias) resolving
    // alongside the default service name. Normalized here; skipped when it
    // collapses to the service name (no extra alias needed).
    extraAliases: serviceAliasExtras(service),
    resources,
    ...(namespaces && { namespaces }),
    expose: service.exposed,
    publicPort: resolveServicePublicPort(service),
    publicSlug: resolveServicePublicSlug(project, service),
    customDomain: resolveServiceCustomDomain(service),
    dependsOn: (service.dependsOn as string[]) ?? undefined,
  };
}

function createServiceDeployConfig(opts: {
  project: Project;
  dep: Deployment;
  service: Service;
  image: string;
  environment: Record<string, string>;
  resources?: ResourceConfig;
  buildSessionId?: string;
}): DeployConfig {
  const { project, dep, service, image, environment, resources, buildSessionId } = opts;
  const publicSlug = resolveServicePublicSlug(project, service);
  const servicePublicEndpoints = service.exposed
    ? serviceDeployPublicEndpoints(project, service)
    : [];

  // Monorepo sub-apps carry their own framework + startCommand on the row;
  // compose rows have those columns null. A direct `??` chain falls through
  // cleanly in both cases - monorepo rows hit the service-level value,
  // compose rows skip straight to the project / command fallback.
  const stack = service.framework ?? project.framework ?? undefined;
  const { command: startCommand } = serviceRuntimeCommand(service, environment);

  return {
    deploymentId: dep.id,
    projectId: project.id,
    buildSessionId: buildSessionId ?? dep.id,
    replicas: serviceReplicaCount(project, dep, service),
    imageRef: image,
    environment: dep.environment,
    port: resolveServicePublicPort(service) ?? 0,
    startCommand,
    stack,
    envVars: environment,
    // No fallback tier. An absent config means "no limit" (the runtime omits
    // Memory/NanoCpus entirely) — substituting the cloud free tier here is what
    // capped every compose container at 512 MB regardless of project settings.
    // Cloud callers resolve a concrete tier before reaching this function.
    resources: resources ?? UNLIMITED_RESOURCES,
    restartPolicy: toDeployRestartPolicy(service.restart ?? undefined),
    runtimeName: publicSlug ?? `${project.slug}-${service.name}`,
    publicEndpoints: servicePublicEndpoints.length > 0 ? servicePublicEndpoints : undefined,
  };
}

interface ServiceRouteContext {
  routing: RoutingProvider;
  trackedSsl: SslProvider;
  certificateManagement?: SslProvider["certificateManagement"];
  usesManagedRouting: boolean;
  organizationId: string;
  serverId?: string;
  routeOptions?: RouteRegistrationOptions;
  domainByHostname: Map<string, Domain>;
  /**
   * The project's reverse-proxy tunables, sanitized once. Lives on the context
   * because a compose project writes vhosts from FOUR places (per-service
   * container via the deploy pipeline, static service, composite single-domain,
   * path fan-out) and every one of them omitted it — the main app honoured a
   * 50 MB upload limit while the service's own domain 413'd at nginx's 1 MB.
   */
  proxy?: ProxySettings;
}

async function prepareServiceRoutes(opts: {
  project: Project;
  service: Service;
  runtimeName: string;
  routeContext?: ServiceRouteContext;
  logger: BuildLogger;
}): Promise<{ routes: PlannedRouteDomain[]; warnings: string[] }> {
  const { project, service, runtimeName, routeContext, logger } = opts;
  if (!routeContext) return { routes: [], warnings: [] };

  // One route per public endpoint (a multi-port service gets several). Ensure a
  // domain record for each before it's registered.
  const routes = buildServiceRouteDomains({
    project,
    service,
    runtimeName,
    // Provider ingress supports the same free hostnames as a connected server.
    // Keep the external OpenResty forwarding flag separate: Cloud does not need
    // that second sync, but its Docker services still need their public ports.
    usesManagedRouting: routeContext.usesManagedRouting || routeContext.routing instanceof CloudInfraProvider,
    certificateManagement: routeContext.certificateManagement,
    domainByHostname: routeContext.domainByHostname,
  });

  const ensured: PlannedRouteDomain[] = [];
  const warnings: string[] = [];
  for (const route of routes) {
    const domainKey = route.hostname.toLowerCase();
    const beforeRecord = routeContext.domainByHostname.get(domainKey);
    try {
      const ensureResult = await ensureRouteDomainRecord({
        projectId: project.id,
        route,
        domainByHostname: routeContext.domainByHostname,
      });
      const domainRecord = ensureResult.domain;
      if (ensureResult.created && domainRecord) {
        logger.log(`Created domain record for "${route.hostname}".\n`, "info", {
          serviceName: service.name,
        });
      }
      // Re-resolve the SSL gate against the row that exists NOW. The plan above
      // was built from the rows read BEFORE this loop, so a hostname this deploy
      // mints itself was planned with no row at all and came out
      // `provisionSsl: false` — see withEnsuredDomainRecord. A compose service's
      // row is ALWAYS minted here (syncFromCompose writes routing columns and no
      // domain row), so without this a compose custom domain never attempted a
      // certificate on the deploy that created it.
      ensured.push(withEnsuredDomainRecord(route, domainRecord));
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/deployments/compose/deploy.service");
      // Owned by another project / unclaimable → skip it entirely (NOT routed,
      // or we'd hijack their hostname). Domains are optional — never fatal.
      const message = err instanceof Error ? err.message : "Unknown error";
      logger.log(
        `Skipping domain "${route.hostname}" for "${service.name}" (not routed — ${message}).\n`,
        "warn",
        { serviceName: service.name },
      );
      warnings.push(`${route.hostname}: ${message}`);
    }
  }

  return { routes: ensured, warnings };
}

export interface ComposeDeployOptions {
  runtimeSecrets?: RuntimeSecrets;
  builtImages?: Map<string, string>;
  imagePreparation?: ComposeImagePreparation;
  /** Internal strict-refresh proof; image reuse does not need a build machine. */
  retainedImages?: Readonly<Record<string, string>>;
  /** Exact service/image pairs known to be present locally because this
   * orchestration built or explicitly pinned them. Unlike a tag-shape check,
   * this is provenance rather than a naming convention. */
  preparedLocalImages?: ReadonlyMap<string, string>;
  buildFailures?: Map<string, string>;
  resources?: ResourceConfig;
  buildSessionId?: string;
  routing?: RoutingProvider;
  ssl?: SslProvider;
  system?: SystemManager | null;
  usesManagedRouting?: boolean;
  serverId?: string;
  /** Smart (partial) redeploy: recreate ONLY these services; leave the
   *  rest running and carry their previous runtime row forward. Undefined
   *  = full deploy (recreate every enabled service). */
  targetServiceIds?: Set<string>;
  /** Scope infrastructure reconciliation without forcing unchanged targets to restart. */
  keepUnchanged?: boolean;
  /** Exact service/path pairs produced or internally pinned as self-hosted
   * static artifacts during this deployment's build phase. */
  staticArtifactRefs?: ReadonlyMap<string, string>;
  /** Effective static service ids after project-snapshot fallback. */
  staticServiceIds?: ReadonlySet<string>;
  /** Re-pull registry-backed mutable tags for every service this deployment
   * actually recreates. Non-targeted carried services remain untouched. */
  forcePullImages?: boolean;
  /** Signals that a build artifact is crossing its first irreversible runtime
   * boundary. The pipeline uses this to avoid deleting a potentially-live
   * artifact when this function throws before it can persist an outcome. */
  onArtifactActivationStart?: (serviceId: string) => void;
  /** Decoupled single-service provision (add/Start one app, reusing the
   *  ACTIVE deployment id — not a fresh one). Strictly scopes the run to
   *  `targetServiceIds`: non-targets are never (re)deployed, marked
   *  unavailable, or reaped, and the target's row is UPSERTed (the reused
   *  deployment id may already carry a row for it). Never set by the full/
   *  partial deploy pipeline (which always runs against a fresh deployment). */
  strictScope?: boolean;
  routeOptions?: RouteRegistrationOptions;
  /** Target host command executor (SSH for a server, local for this machine).
   *  Used to write an app template's generated config files (`advanced.files`)
   *  onto the Docker host so they can be bind-mounted read-only into the
   *  service. A target that cannot provide writable host bind mounts fails
   *  closed before activation instead of starting without required config. */
  executor?: CommandExecutor | null;
  /** The deploy target is the machine this process runs on (`platform.localHost`).
   *  Host-path writes then go through the host channel instead of `executor`,
   *  which for a plain local target is a LocalExecutor — the CONTAINER's own
   *  filesystem on a Compose install. */
  localHost?: boolean;
  /** Physical TCP bind namespace resolved from the actual deployment target. */
  hostPortTarget?: HostPortTargetIdentity | null;
  /** Interactive edge-conflict hold for a full project deploy. Direct service
   *  starts omit it and fail closed instead of guessing about a foreign proxy. */
  promptUser?: PromptUserFn;
  /** Outer deployment cancellation signal. */
  signal?: AbortSignal;
}

/**
 * Deploy all services for a compose project.
 * Called from the compose pipeline after the build phase.
 *
 * Allocation, Docker bind, route registration, and persistence are one
 * target-serialized critical section. This wrapper is intentionally the lock
 * boundary so direct single-service Start/Add calls cannot bypass it.
 */
export async function deployComposeServices(
  project: Project,
  dep: Deployment,
  runtime: MultiServiceRuntimeAdapter,
  logger: BuildLogger,
  opts?: ComposeDeployOptions,
): Promise<ComposeDeployResult> {
  const runUnlocked = (): Promise<ComposeDeployResult> => {
    throwIfDeploymentCancelled(opts?.signal);
    const run = () => deployComposeServicesUnlocked(project, dep, runtime, logger, opts);
    return opts?.signal && opts.executor?.runWithAbortSignal
      ? opts.executor.runWithAbortSignal(opts.signal, run)
      : run();
  };
  // Provider ingress owns Cloud port allocation. Keep this boundary consistent
  // with the topology below; a shared Docker runtime does not imply a local edge.
  const needsHostPortLock =
    !(opts?.routing instanceof CloudInfraProvider) &&
    usesHostLoopbackUpstream(resolveRouteStrategy(project.routeStrategy), runtime);
  if (!needsHostPortLock) return runUnlocked();
  if (!opts?.executor) {
    throw new Error("Cannot deploy loopback-routed services without a physical target executor");
  }
  const target = opts?.hostPortTarget;
  if (!target) {
    throw new Error("Cannot deploy loopback-routed services without a physical host identity");
  }
  return withHostPortTargetLock(target, runUnlocked, opts?.signal);
}

type ServiceCutoverPlan = NonNullable<Awaited<ReturnType<DockerRuntime["prepareServiceCutover"]>>>;
interface PendingServiceCutover {
  plan: ServiceCutoverPlan;
  serviceId: string;
  serviceName: string;
  containerId: string;
  published: boolean;
  preserveCandidate: boolean;
  cleaned?: boolean;
  recovered?: boolean;
  recover(): Promise<boolean>;
}

/** Keep the incumbent until every Compose route and final verification settles. */
async function deployComposeServicesUnlocked(
  project: Project,
  dep: Deployment,
  runtime: MultiServiceRuntimeAdapter,
  logger: BuildLogger,
  opts?: ComposeDeployOptions,
): Promise<ComposeDeployResult> {
  const cutover: { pending?: PendingServiceCutover } = {};
  try {
    const cutoverTargetLock = runtime instanceof DockerRuntime && !(opts?.routing instanceof CloudInfraProvider) &&
      !usesHostLoopbackUpstream(resolveRouteStrategy(project.routeStrategy), runtime) &&
      Boolean(opts?.hostPortTarget && opts.executor);
    const runCore = () => deployComposeServicesCore(project, dep, runtime, logger, opts, cutover, cutoverTargetLock);
    // Live-route recovery uses this same target lock. Release it before recovery
    // rather than nesting the lock while restoring a partially written table.
    const result = cutoverTargetLock
      ? await withHostPortTargetLock(opts!.hostPortTarget!, runCore, opts?.signal)
      : await runCore();
    const pending = cutover.pending;
    if (pending) {
      throwIfDeploymentCancelled(opts?.signal);
      const service = result.services.find(row => row.serviceId === pending.serviceId);
      if (service?.status !== "failed" && result.status === "ready" && !result.routeWarnings?.length) {
        // The caller first commits the deployment outcome and active pointer.
        // Retirement before that CAS would let a late cancellation remove BOTH
        // containers, even if all runtime work had already succeeded.
        result.cutover = {
          containerId: pending.containerId,
          rollback: () => pending.recover(),
          commit: async () => {
            try {
              const retire = () => pending.plan.retire(pending.containerId);
              const cleanupSignal = new AbortController().signal;
              await withTimeout(opts?.executor?.runWithAbortSignal
                ? opts.executor.runWithAbortSignal(cleanupSignal, retire) : retire(),
              30_000, "Previous service cleanup timed out");
            } catch (error) {
              observeCaughtError(error, "platform/engine/modules/deployments/compose/deploy.service");
              logger.log(`The replacement is live, but previous service cleanup needs attention: ${safeErrorMessage(error)}\n`, "warn");
            }
          },
        };
      } else {
        // Optional route errors retain their old semantics for ordinary deploys.
        // An overlap must roll back instead of archiving the only container a
        // failed route might still reference.
        if (!await pending.recover()) throw new ServiceCutoverRecoveryError(pending.containerId);
        if (!pending.cleaned) {
          await withTimeout(runtime.destroy(pending.containerId), 30_000,
            "Failed replacement cleanup timed out").catch(error => {
              observeCaughtError(error, "platform/engine/modules/deployments/compose/deploy.service");
              logger.log(`Could not clean up the failed replacement: ${safeErrorMessage(error)}\n`, "warn");
            });
          pending.cleaned = true;
        }
        if (service) service.status = "failed";
        result.status = "failed";
        result.error = result.error ?? result.routeWarnings?.join("; ") ?? "The replacement did not pass verification.";
        result.summary.failed = Math.max(1, result.summary.failed);
        result.summary.failedServices = [...new Set([...result.summary.failedServices, pending.serviceName])];
        result.summary.successful = result.services.filter(row => row.status !== "failed").length;
        result.summary.deployed = result.services.filter(row => row.status !== "failed" && !row.carried).length;
        logger.log(`The previous container for "${pending.serviceName}" was preserved.\n`, "warn");
      }
    }
    return result;
  } catch (error) {
    // Covers failures after the per-service pipeline, including composite
    // routing and bookkeeping. A partial route write must not point at a reaped
    // candidate, and recovery must not inherit the cancelled SSH scope.
    const pending = cutover.pending;
    if (pending && !deploymentCancellationKeepsProvisioned(opts?.signal)) {
      if (!await pending.recover()) throw new ServiceCutoverRecoveryError(pending.containerId, error);
      if (!pending.cleaned) {
        const cleanup = () => runtime.destroy(pending.containerId);
        const cleanupSignal = new AbortController().signal;
        await withTimeout(opts?.executor?.runWithAbortSignal
          ? opts.executor.runWithAbortSignal(cleanupSignal, cleanup) : cleanup(),
        30_000, "Cancelled replacement cleanup timed out").catch(cleanupError => {
          observeCaughtError(cleanupError, "platform/engine/modules/deployments/compose/deploy.service");
        });
        pending.cleaned = true;
      }
    }
    throw error;
  }
}

async function deployComposeServicesCore(
  project: Project,
  dep: Deployment,
  runtime: MultiServiceRuntimeAdapter,
  logger: BuildLogger,
  opts: ComposeDeployOptions | undefined,
  cutover: { pending?: PendingServiceCutover },
  cutoverTargetLock: boolean,
): Promise<ComposeDeployResult> {
  // Generated app secrets, BEFORE any env is read below. A catalog app whose install died
  // part-way keeps a service row with the generated values missing, and the installer only
  // writes them for services it created — so webmail reached the container with no
  // SESSION_ENCRYPTION_KEY and crash-looped (#566). The install path repairs that, but
  // Redeploy / Start / a webhook push all arrive HERE without passing through it, and that
  // Redeploy button is the natural next click after seeing a bouncing container.
  //
  // Idempotent (a stored value is reused, never rotated) and best-effort: a repair we
  // could not make must not fail a deploy that would otherwise run.
  if (project.appTemplateId) {
    try {
      const template = await getTemplateForOrg(project.organizationId, project.appTemplateId);
      if (template) {
        // Dynamic: a static import would pull the app-install service — and through it the
        // whole services/auth layer — into every module that imports this one. Same reason
        // mail.service.ts imports deployment-runtime lazily.
        const { ensureGeneratedAppSecrets } = await import("../../apps/app-install.service");
        await ensureGeneratedAppSecrets(project.id, template);
      }
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/deployments/compose/deploy.service");
      logger.log(
        `Could not check this app's generated secrets: ${safeErrorMessage(err)}\n`,
        "warn",
      );
    }
  }

  const services = await repos.service.listByProject(project.id);
  // Verify the exact service rows this invocation will use. The ordinary
  // environment resolver checks its final values against the same approval.
  const securitySnapshot = dep.meta as DeploymentConfigSnapshot | null;
  if (securitySnapshot?.securityApproval) {
    const { assertSecurityRefreshConfiguration } = await import("../../updates/security-refresh-guard");
    await assertSecurityRefreshConfiguration(await repos.project.findById(project.id), securitySnapshot, services);
  }
  // Re-check at the last orchestration boundary before image acquisition and
  // cutover. This catches service changes that raced the queued worker.
  if (opts?.strictScope && opts.targetServiceIds) {
    assertExactServiceTargets(services, [...opts.targetServiceIds]);
  }
  const enabled = services.filter((s) => s.enabled);
  assertWorkloadReplicaTopology(enabled.map(service => ({
    ...service,
    replicas: serviceReplicaCount(project, dep, service),
  })));
  // Validate the cohort before pulling images or replacing any service. Stored
  // aliases also arrive through retained snapshots, not only validated writes.
  for (const service of enabled) {
    // A selected dependent may share a carried provider, so validate every provider too.
    validateComposeNamespaces(service.advanced);
    if (!opts?.strictScope || !opts.targetServiceIds || opts.targetServiceIds.has(service.id)) {
      const replicas = serviceReplicaCount(project, dep, service) ?? 1;
      assertWorkloadReplicas(replicas, {
        ...service,
        volumes: appRowVolumes(project, service),
        workload: isStaticService(resolveSubAppRecipe(service, securitySnapshot ?? {})) ? "static" : undefined,
        controlPlane: project.appTemplateId === "openship",
      });
      if (replicas > 1 && !securitySnapshot?.clusterId && !runtime.supports("replicas"))
        throw new Error("Multiple service instances require a single-server Docker runtime.");
      assertDeployVolumePolicy(appRowVolumes(project, service), runtime);
      parseContainerHosts(service.advanced?.extraHosts);
      validateComposeGpuConfig(service.advanced);
      parseComposeShmSize(service.advanced?.shmSize);
    }
  }
  await assertCloudDeploymentLimits(project.organizationId, {
    projectId: project.id,
    resources: opts?.resources,
    retainedImages: opts?.retainedImages,
    // A direct service Start carries siblings without applying their pending
    // resource edits. Organization service counts are still checked by the gate.
    services: opts?.strictScope && opts.targetServiceIds
      ? enabled.filter(service => opts.targetServiceIds!.has(service.id)) : enabled,
  });

  if (enabled.length === 0) {
    const hasServices = services.length > 0;
    return {
      status: "failed",
      summary: {
        total: 0,
        successful: 0,
        deployed: 0,
        failed: 0,
        indeterminate: 0,
        mutated: false,
        failedServices: [],
      },
      services: [],
      error: hasServices
        ? "All project services are currently disabled. Enable at least one service before deploying."
        : "No services were found for this project. Add a service or sync a compose file before deploying.",
    };
  }

  const ordered = topoSort(enabled);

  logger.step("deploy", "running", `Deploying ${ordered.length} services...`);

  // Say ONCE, up front, that this box can't drive its host (#509). Every host
  // touchpoint below absorbs the refusal on its own terms — the port scan reports
  // "couldn't read occupancy" (and only under loopback-port routing), the routing
  // preflight logs "deploy continues" — so without this the operator's first legible
  // symptom is a service that dies later over a config file that never landed.
  const hostNotice = hostChannelDeployNotice(opts?.executor);
  if (hostNotice) logger.log(`${hostNotice}\n`, "warn");

  const cloudHosted = opts?.routing instanceof CloudInfraProvider;
  const routeStrategy = resolveRouteStrategy(project.routeStrategy);
  const usesHostLoopback = !cloudHosted && usesHostLoopbackUpstream(routeStrategy, runtime);
  // All route writers use the same effective topology that drove the pre-bind
  // lock, inventory, and allocation. The stored preference can say
  // `container-ip` while a bare/no-containerIp runtime still requires loopback.
  const upstreamStrategy = usesHostLoopback ? "loopback-port" : "container-ip";

  logger.log("Preparing shared service group for project services...\n");

  const group = await runtime.ensureServiceGroup({
    deploymentId: dep.id,
    projectId: project.id,
    slug: project.slug,
    resources: opts?.resources,
  });
  logger.log(`Service group ready for ${project.slug}.\n`);
  throwIfDeploymentCancelled(opts?.signal);
  logger.log("Loading deployment preflight state...\n");

  // The project's existing domain rows, keyed by hostname. This drives per-host
  // SSL gating in BOTH the toolchain preflight (below) and the per-service route
  // reconcile (routeContext), so it MUST be built before the preflight — the
  // preflight needs to see a verified custom domain to install certbot (a mapless
  // build would report provisionSsl=false and skip the ssl feature, leaving a
  // verified custom service domain stuck on HTTP with no recovery path).
  const needsDomainMap =
    !!opts?.system ||
    (!!opts?.routing && !!opts.ssl && typeof opts?.usesManagedRouting === "boolean");
  const domainByHostname: Map<string, Domain> = needsDomainMap
    ? new Map(
        (await repos.domain.listByProject(project.id)).map((d) => [d.hostname.toLowerCase(), d]),
      )
    : new Map();
  throwIfDeploymentCancelled(opts?.signal);

  // Ensure the server has the components this deploy needs — ONCE, before the
  // fan-out — mirroring the single-app deploy preflight (build-pipeline.ts
  // buildDeployEnvironment). Compose previously ensured nothing here, so on a
  // fresh box the first exposed service would register routes / provision certs
  // against an openresty/certbot that were never installed. Each ensureFeature
  // is serialized per server by the injected provision lock. (No per-service
  // host-port check: compose services are reached through openresty by hostname,
  // not by binding host ports the way a bare process does.)
  if (opts?.system) {
    logger.log("Checking target prerequisites and edge routing...\n");
    const systemLog = (entry: { message: string; level: "info" | "warn" | "error" }) => {
      logger.log(`${entry.message}\n`, entry.level);
    };
    const plannedRoutes = [
      ...enabled.flatMap((svc) =>
        buildServiceRouteDomains({
          project,
          service: svc,
          runtimeName: runtime.name,
          certificateManagement: opts?.ssl?.certificateManagement,
          usesManagedRouting: opts.usesManagedRouting ?? false,
          domainByHostname,
        }),
      ),
      // PROJECT-LEVEL rows count too. They are registered (and certed) further down,
      // and adoption leaves every service UNEXPOSED on purpose — so the exact shape
      // that needs a project-level route is the one where `buildServiceRouteDomains`
      // returns [] for everything, leaving this preflight to skip the edge and certbot
      // and the registration below to run against a box that has neither.
      ...buildProjectRouteDomains({
        project,
        projectDomains: [...domainByHostname.values()],
        runtimeName: runtime.name,
          certificateManagement: opts?.ssl?.certificateManagement,
        usesManagedRouting: opts.usesManagedRouting ?? false,
      }),
    ];
    const hasFanoutRoutes = resolveDomainFanoutRoutes({
      routes: project.compositeRoutes, services: enabled, domainByHostname,
    }).length > 0;

    await opts.system.ensureFeature("deploy", systemLog);
    // Routing/SSL toolchain is best-effort — domains are optional, so failing to
    // install OpenResty/certbot must NOT fail the deploy. The services still run;
    // routing is flagged action-required and retried later.
    try {
      if (plannedRoutes.length > 0 || hasFanoutRoutes) {
        // Components + edge convergence as ONE step — see ensureRoutingReady for why
        // the second half can't live inside ensureFeature. Without an executor
        // there's no box to converge (cloud), so components alone are correct.
        if (opts.executor) {
          const edge = await ensureEdge(
            opts.executor,
            (promptUser) =>
              ensureRoutingReady(opts.executor!, opts.system!, {
                onLog: systemLog,
                promptUser,
              }),
            {
              promptUser: opts.promptUser,
              onLog: systemLog,
              nginx: await resolveEdgeProviderOptions(opts.serverId),
              edgeImage: pinnedEdgeImage(),
            },
          );
          if (edge.migrated && !edge.ok) {
            logger.log(
              "Edge migration failed and the previous proxy was restored. " +
                "Loopback-routed services will not allocate a port unless its routes can be inventoried safely.\n",
              "warn",
            );
          }
        } else {
          await opts.system.ensureFeature("routing", systemLog);
        }
      }
      // Pending custom routes deliberately skip issuance, but their first
      // deploy must still prepare certbot so automatic/manual verification can
      // issue later without asking for a redeploy.
      if (plannedRoutes.some((route) => route.requiresSslTooling)) {
        await opts.system.ensureFeature("ssl", systemLog);
      }
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/deployments/compose/deploy.service");
      const message = err instanceof Error ? err.message : "Unknown error";
      logger.log(
        `Edge/routing setup failed — deploy continues; services run and routing is retried later: ${message}\n`,
        "warn",
      );
    }
  }

  throwIfDeploymentCancelled(opts?.signal);
  logger.log("Target preflight ready. Inspecting the active release...\n");

  // Service-scoped rows are loaded separately below and must not leak into the
  // project layer or another service.
  const projectEnvMap = await repos.project.getEnvMap(project.id, dep.environment, null, "runtime");
  const decryptedProjectEnv = decryptEnvMap(projectEnvMap, (key) => {
    logger.log(`Warning: failed to decrypt project env var "${key}", skipping.\n`, "warn");
  });

  const depEnvVars = dep.envVars as Record<string, string> | null;
  const depEnv = depEnvVars
    ? decryptEnvMap(depEnvVars, (key) => {
        logger.log(`Warning: failed to decrypt deployment env var "${key}", skipping.\n`, "warn");
      })
    : {};

  // A rollback replays a release, so the env frozen with it wins over today's
  // rows (see `mergeServiceDeployEnv`). Derived here from the trigger so no
  // caller and no option has to opt in. The rollback confirm dialog shows which
  // keys this shadows, by key and direction, before the operator commits.
  const frozenEnvWins = replaysFrozenDeployment(dep) && Object.keys(depEnv).length > 0;
  if (frozenEnvWins) {
    logger.log(
      `Replaying the ${Object.keys(depEnv).length} environment variable(s) saved with this deployment; they override current project/service values.\n`,
      "info",
    );
  }

  // 4. Load previous service containers so each service is replaced in-place
  //    instead of tearing down the whole app before the first deploy attempt.
  const activeDeployment = project.activeDeploymentId
    ? await findActiveDeployment(project)
    : null;
  let previousServiceDeps = activeDeployment
    ? await repos.service.listByDeployment(activeDeployment.id)
    : [];
  const activeServerId = ((activeDeployment?.meta ?? {}) as { serverId?: string }).serverId ?? null;
  const targetServerId = opts?.serverId ?? null;
  // Docker ownership proofs are meaningful only on the same physical target.
  // The old host port remains a preference, never an immutable identity: when
  // it is unavailable the replacement gets a free port and managed routes move
  // during cutover.
  const sameTargetRedeploy = activeDeployment !== null && activeServerId === targetServerId;

  /**
   * One authoritative Docker snapshot replaces N per-service inspect calls and
   * recovers rows whose stored container id is stale. A failed snapshot is not
   * converted into "container missing": on a same-host redeploy that would make
   * an occupied locked route look orphaned and trigger a bogus port move.
   */
  const carriedContainerInfoById = new Map<string, ContainerInfo>();
  const fullyInspectedCarriedContainerIds = new Set<string>();
  if (
    usesHostLoopback &&
    sameTargetRedeploy &&
    previousServiceDeps.some((row) => row.containerId) &&
    runtime.supports("hostContainerQuery") &&
    runtime.listAllContainers
  ) {
    let liveContainers: Awaited<ReturnType<NonNullable<typeof runtime.listAllContainers>>>;
    try {
      liveContainers = await withTimeout(
        runtime.listAllContainers(),
        CARRIED_STATE_PREFLIGHT_TIMEOUT_MS,
        `live container inventory timed out after ${CARRIED_STATE_PREFLIGHT_TIMEOUT_MS / 1000}s`,
      );
    } catch (error) {
      observeCaughtError(error, "platform/engine/modules/deployments/compose/deploy.service");
      throw new Error(
        `Deployment preflight could not verify the active services on the target, so no service activation was started: ${safeErrorMessage(error)}`,
      );
    }

    const liveById = new Map(liveContainers.map((container) => [container.id, container]));
    const matches = resolveLiveServiceState({
      services: services.map((service) => ({ id: service.id, name: service.name })),
      live: liveContainers,
      projectId: project.id,
      slug: project.slug,
      trackedIds: Object.fromEntries(
        previousServiceDeps.map((row) => [row.serviceId, row.containerId]),
      ),
      tiers: liveMatchTiersForDeployment(
        (activeDeployment?.meta ?? null) as Record<string, unknown> | null,
      ),
    });

    const healedRows = new Map<string, (typeof previousServiceDeps)[number]>();
    for (const row of previousServiceDeps) {
      if (!row.containerId) continue;
      const match = matches.get(row.serviceId);
      const liveSummary = match?.containerId ? liveById.get(match.containerId) : undefined;
      if (!liveSummary) {
        carriedContainerInfoById.set(row.containerId, {
          containerId: row.containerId,
          status: "missing",
        });
        continue;
      }
      if ((match?.duplicates.length ?? 0) > 0) {
        const containerNames = [liveSummary.names[0] ?? liveSummary.id.slice(0, 12), ...match!.duplicates];
        throw new DeployError(
          `Deployment preflight found more than one container matching active service "${row.serviceName ?? row.serviceId}" (${containerNames.join(", ")}), so no service activation was started. Inspect the containers and their mounts on the target server. Keep the intended container and its data, remove only a confirmed unused duplicate, then redeploy. If ownership is unclear, contact support with deployment ${dep.id}.`,
          "SERVICE_CONTAINER_CONFLICT",
          {
            projectId: project.id,
            serviceId: row.serviceId,
            serviceName: row.serviceName ?? row.serviceId,
            containerNames,
            serverId: opts?.serverId ?? null,
            workspaceId: project.workspaceId ?? null,
          },
        );
      }

      const live = containerInfoFromDockerSummary(liveSummary);
      carriedContainerInfoById.set(row.containerId, live);
      carriedContainerInfoById.set(live.containerId, live);
      if (live.containerId === row.containerId) continue;

      const repairedFields = {
        containerId: live.containerId,
        ...(live.ip !== undefined ? { ip: live.ip } : {}),
        ...(row.hostPort == null && live.hostPort !== undefined ? { hostPort: live.hostPort } : {}),
        ...(live.hostPortByContainerPort !== undefined
          ? { hostPorts: live.hostPortByContainerPort }
          : {}),
      };
      await repos.service.updateServiceDeployment(row.id, repairedFields);
      healedRows.set(row.serviceId, {
        ...row,
        ...repairedFields,
      });
      const serviceName =
        row.serviceName ?? services.find((service) => service.id === row.serviceId)?.name;
      logger.log(
        `Recovered active service "${serviceName ?? row.serviceId}" by live Docker identity and repaired its stale container reference before cutover.\n`,
        "warn",
        serviceName ? { serviceName } : undefined,
      );
    }
    if (healedRows.size > 0) {
      previousServiceDeps = previousServiceDeps.map((row) => healedRows.get(row.serviceId) ?? row);
    }
  }

  type RequiredCarriedHostPortBinding = { containerPort: number; hostPort: number };
  const containsRequiredHostPortBindings = (
    info: ContainerInfo,
    required: readonly RequiredCarriedHostPortBinding[],
  ): boolean =>
    required.every(
      ({ containerPort, hostPort }) => info.hostPortByContainerPort?.[containerPort] === hostPort,
    );
  const readCarriedContainerInfo = async (
    containerId: string,
    requiredHostPortBindings: readonly RequiredCarriedHostPortBinding[] = [],
  ): Promise<ContainerInfo | undefined> => {
    if (!runtime.supports("containerInfo")) return undefined;
    const cached = carriedContainerInfoById.get(containerId);
    if (
      cached &&
      (requiredHostPortBindings.length === 0 ||
        containsRequiredHostPortBindings(cached, requiredHostPortBindings))
    ) {
      return cached;
    }
    // `docker ps -a` is the efficient cohort inventory, but Docker may omit a
    // stopped container's published bindings there. Inspect at most once for
    // that container when a routed binding is required; Docker inspect retains
    // it under HostConfig.PortBindings after the listener has stopped.
    if (cached && fullyInspectedCarriedContainerIds.has(containerId)) return cached;
    fullyInspectedCarriedContainerIds.add(containerId);
    try {
      const live = await withTimeout(
        runtime.getContainerInfo(containerId),
        CARRIED_STATE_PREFLIGHT_TIMEOUT_MS,
        `container inspection timed out after ${CARRIED_STATE_PREFLIGHT_TIMEOUT_MS / 1000}s`,
      );
      carriedContainerInfoById.set(containerId, live);
      carriedContainerInfoById.set(live.containerId, live);
      fullyInspectedCarriedContainerIds.add(live.containerId);
      return live;
    } catch (error) {
      observeCaughtError(error, "platform/engine/modules/deployments/compose/deploy.service");
      throw new Error(
        `Deployment preflight could not inspect the active container ${containerId.slice(0, 12)}, so no service activation was started: ${safeErrorMessage(error)}`,
      );
    }
  };
  const previousByServiceId = new Map(previousServiceDeps.map((row) => [row.serviceId, row]));
  const enabledServiceIds = new Set(enabled.map((svc) => svc.id));

  const isNewerThanRelease = newerThanRestoredRelease(dep);
  type PreparedImage = Awaited<ReturnType<DockerRuntime["prepareDeploymentImage"]>> & { requestedRef: string };
  const preparedImages = new Map<string, PreparedImage>();
  // Preparation can precede the carry decision. Keep starts local until a
  // service actually deploys, so a refreshed but unchanged image has no clock.
  const imagePreparationStartedAt = new Map<string, Date>();
  // Freeze the entire replacement cohort before activation. First capture
  // retained artifacts, so refreshing a shared tag cannot change a pinned
  // service's image. Then acquire registry images, including missing digests.
  if (runtime instanceof DockerRuntime) {
    const candidates: { service: Service; image: string; requestedRef: string; retained: boolean; refresh: boolean }[] = [];
    const namespaceReplacementNames = new Set(ordered
      .filter(service => !opts?.targetServiceIds || opts.targetServiceIds.has(service.id))
      .map(service => service.name));
    for (const service of ordered) {
      throwIfDeploymentCancelled(opts?.signal);
      if (service.projectId !== project.id) continue;
      const outsideScope = opts?.targetServiceIds && !opts.targetServiceIds.has(service.id);
      if (outsideScope && opts?.strictScope) continue;
      const previous = previousByServiceId.get(service.id);
      const live = previous?.containerId ? await readCarriedContainerInfo(previous.containerId) : undefined;
      const namespaceAffected = composeNamespaceDependencies(service.advanced as ComposeAdvanced | null)
        .some(name => namespaceReplacementNames.has(name));
      if (namespaceAffected) namespaceReplacementNames.add(service.name);
      if ((outsideScope || isNewerThanRelease(service)) && previous?.containerId &&
        (live === undefined || live.status === "running") && !namespaceAffected) continue;
      const buildFailure = opts?.buildFailures?.get(service.id);
      if (buildFailure) throw new Error(`Image preparation failed for ${service.name}: ${buildFailure}. No service was activated.`);
      const reusingBuild = !opts?.builtImages?.has(service.id) &&
        !!(service.build || (service.advanced as ComposeAdvanced | null)?.build ||
          (serviceKind(service) === "monorepo" && !service.image));
      const image = reusingBuild && previous?.imageRef ? previous.imageRef : resolveDeployImage({
        builtImage: opts?.builtImages?.get(service.id),
        rowImage: service.image,
        previousImageRef: previous?.imageRef,
      });
      if (!image) throw new Error(`No image is available for ${service.name}; no service was activated.`);
      if (isStaticHostArtifact(service.id, image, opts?.staticServiceIds, opts?.staticArtifactRefs, previous)) continue;
      if (!opts?.targetServiceIds && service.image && !reusingBuild && live?.status === "running" && !live.imageId) {
        throw new Error(`Cannot inspect the running image for ${service.name}; no service was activated.`);
      }
      const retainRunning = (outsideScope || isNewerThanRelease(service)) && namespaceAffected && live?.status === "running";
      if (retainRunning && !live?.imageId) throw new Error(`Cannot inspect the running image for ${service.name}; no service was activated.`);
      namespaceReplacementNames.add(service.name);
      candidates.push({ service, image: retainRunning ? live!.imageId! : image,
        requestedRef: retainRunning ? previous?.imageRef ?? image : image,
        retained: !!retainRunning || reusingBuild || isPreparedLocalImage(service, image, opts?.preparedLocalImages),
        refresh: !outsideScope });
    }
    const preparation = opts?.imagePreparation ?? new ComposeImagePreparation(
      runtime, dep, logger, opts?.forcePullImages, opts?.signal,
    );
    // Freeze all retained artifacts before refreshing mutable tags. Within each
    // phase distinct images can pull together; a shared ref has exactly one pull.
    let preparationFailed = false;
    try {
      for (const retainedPhase of [true, false]) {
        await mapConcurrent(candidates.filter(candidate => candidate.retained === retainedPhase), 4,
          async ({ service, image, requestedRef, retained, refresh }) => {
            throwIfDeploymentCancelled(opts?.signal);
            const { promise, startedAt } = preparation.prepare(image, { retained, refresh });
            imagePreparationStartedAt.set(service.id, startedAt);
            try {
              const prepared = await promise;
              throwIfDeploymentCancelled(opts?.signal);
              preparedImages.set(service.id, { ...prepared, requestedRef });
            } catch (error) {
              preparationFailed = true;
              try {
                await repos.service.startServiceDeploymentTiming({
                  deploymentId: dep.id, serviceId: service.id, serviceName: service.name, startedAt,
                });
              } catch (diagnosticFailure) {
                observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/compose/deploy.service");
              }
              throw error;
            }
          });
      }
    } finally {
      // The bounded pool drains all admitted work before freezing clocks. A
      // sibling still preparing an image must not be marked finished early.
      if (preparationFailed) {
        await repos.service.finishStartedServiceDeploymentTimings(dep.id, new Date()).catch(error => {
          observeCaughtError(error, "platform/engine/modules/deployments/compose/deploy.service");
        });
      }
    }
    throwIfDeploymentCancelled(opts?.signal);
  }

  // A same-named Docker Compose stack is not implicitly ours. Before this gate,
  // deploying a repo whose slug matched an existing CLI stack created a second
  // complete workload beside it because the new loopback ports did not conflict.
  // Explicit adopt deployments already recorded those container ids and retain
  // the compose-label recovery path; normal deployments must stop here.
  const activeMeta = (activeDeployment?.meta ?? {}) as { adopt?: boolean };
  if (
    activeMeta.adopt !== true &&
    runtime.supports("hostContainerQuery") &&
    runtime.listAllContainers
  ) {
    const collisions = findForeignComposeCollisions({
      slug: project.slug,
      serviceNames: enabled.map((service) => service.name),
      containers: await runtime.listAllContainers(),
      trackedContainerIds: previousServiceDeps
        .map((row) => row.containerId)
        .filter((id): id is string => !!id),
    });
    if (collisions.length > 0) {
      throw new DeployError(
        `Refusing to create a parallel stack: Docker Compose already runs ${collisions
          .map((collision) => `${collision.serviceName} (${collision.containerName})`)
          .join(", ")} under project name "${project.slug}". Import/adopt that stack, ` +
          `remove it explicitly, or choose a different project slug before deploying.`,
        "FOREIGN_COMPOSE_STACK",
        {
          projectSlug: project.slug,
          collisions,
        },
      );
    }
  }

  // Full/forceAll deploy (no explicit target subset) churn-avoidance: an
  // image-only (external) service that hasn't changed since the active
  // deployment has nothing to rebuild — recreating it just bounces a DB (brief
  // downtime + re-pull) for no reason. Carry those forward too, using the SAME
  // "changed since the active deployment" anchor as the smart-route env-dirty
  // check (active.createdAt): a changed image/config (svc.updatedAt) or env
  // (env_var updatedAt) after the anchor → recreate; otherwise keep it running.
  const carryAnchorDep = project.activeDeploymentId
    ? await findActiveDeployment(project).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/compose/deploy.service"); return null; })
    : null;
  const carryAnchor = carryAnchorDep?.createdAt ?? null;
  const carryProjectResources = resolveRuntimeResources(
    (carryAnchorDep?.meta as { resources?: ResourceConfig | null } | null)?.resources,
  );
  const previousReplicas = (carryAnchorDep?.meta as { clusterConfig?: { replicas: number } } | null)?.clusterConfig?.replicas;
  const nextReplicas = (dep.meta as { clusterConfig?: { replicas: number } } | null)?.clusterConfig?.replicas;
  const carryEnvMeta = carryAnchor
    ? await repos.project.listEnvVarChangeMeta(project.id, dep.environment).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/compose/deploy.service"); return []; })
    : [];
  const carryProjectEnvChanged = carryEnvMeta.some(
    (m) => m.serviceId === null && carryAnchor !== null && m.updatedAt > carryAnchor,
  );
  const carryEnvChangedServiceIds = new Set(
    carryEnvMeta
      .filter((m) => m.serviceId !== null && carryAnchor !== null && m.updatedAt > carryAnchor)
      .map((m) => m.serviceId as string),
  );
  const isExternalUnchanged = (svc: Service): boolean => {
    // A rollback REPLAYS a release: its frozen env (`frozenEnvWins` above) and its
    // pinned images only reach the container by recreating it. Carrying an
    // external forward instead applies neither, so the restore reports success
    // having changed nothing — the same silent-no-op `newerThanRestoredRelease`
    // guards against from the other direction.
    if (replaysFrozenDeployment(dep)) return false;
    if (opts?.targetServiceIds && !opts.keepUnchanged) return false; // explicit refresh targets recreate
    const previousPins = carryAnchorDep?.externalSecretPins?.filter(pin => pin.consumerId === svc.id) ?? [];
    const nextPins = dep.externalSecretPins?.filter(pin => pin.consumerId === svc.id) ?? [];
    if (!isDeepStrictEqual(previousPins, nextPins)) return false;
    if (!carryAnchor) return false; // never deployed → deploy it
    if (previousReplicas !== nextReplicas) return false; // Replica settings are project-level, not service edits.
    if (svc.build || !svc.image) return false; // must be image-only (external); buildables always rebuild
    if (svc.updatedAt > carryAnchor) return false; // image/command/ports/volumes/… changed
    // Project limits are not service edits. Compare effective caps through the
    // same resolver used for activation so inherited changes apply, while a
    // service's explicit overrides do not cause an unnecessary restart.
    const previousResources =
      resolveServiceResources(svc, carryProjectResources);
    const nextResources =
      resolveServiceResources(svc, opts?.resources);
    if (
      previousResources.cpuCores !== nextResources.cpuCores ||
      previousResources.memoryMb !== nextResources.memoryMb ||
      previousResources.diskMb !== nextResources.diskMb
    ) return false;
    if (carryProjectEnvChanged || carryEnvChangedServiceIds.has(svc.id)) return false; // env changed
    const prev = previousByServiceId.get(svc.id);
    if (!prev?.containerId) return false; // nothing running to carry
    const prepared = preparedImages.get(svc.id);
    if (prepared) {
      const live = carriedContainerInfoById.get(prev.containerId);
      // Compare actual content, not the mutable tag or an old database digest.
      // An unknown image cannot be assumed unchanged.
      if (!live?.imageId || live.imageId !== prepared.imageId) return false;
    } else if (deploymentForcesImagePull(dep, opts?.forcePullImages, svc.image ?? undefined)) {
      return false;
    }
    // Against the image this deploy INTENDS, not the service row's: a pinned ref
    // (a rollback replay, a migration cutover's `handoverImages`) arrives via
    // `builtImages` and is first read PAST the carry `continue`, so comparing
    // `svc.image` carried a service whose intended image differed from the running
    // one — comparing the row against itself.
    const intended = prepared?.requestedRef ?? opts?.builtImages?.get(svc.id) ?? svc.image;
    if (prev.imageRef && prev.imageRef !== intended) return false;
    return true;
  };

  // Sanitized rather than passed through: this reaches generated nginx config, and
  // the row can also carry a value seeded from a repo config, not just the API.
  // Resolved HERE, not at the callers, so neither of them (`compose/pipeline.ts`,
  // `service.service.ts`) can forget it — the per-service add path passed no
  // routeOptions at all.
  const proxySettings = sanitizeProxySettings(project.routingConfig?.proxy);

  // Compiled ONCE per deploy, for the same reason `proxySettings` is: it is a property of
  // the project, so every registration below wants the identical object. The static loop
  // recompiled it per route, per service.
  const routingFields = compileProjectRoutingFields(project.routingConfig);

  // Everything a per-service registration carries that belongs to the PROJECT rather than
  // to one upstream. Assembled HERE for the same reason `proxySettings` is, and it is what
  // finally gives a PROXIED compose service its vercel.json rules: the static branch below
  // spreads `routingFields` onto its own registerRoute call, and the composite path compiles
  // its own, but a containerized service routes through `runDeployPipeline` — which only
  // ever saw webhook + proxy here, so a redirect declared for the project applied on every
  // deploy mode EXCEPT this one.
  //
  // Safe against the composite: `registerRoute` is last-writer-wins per hostname and the
  // composite registers AFTER this loop, so a composite domain still ends up with the
  // topology-aware compile (the one that resolves `/api/` to the real backend) rather than
  // the backend-free subset here.
  const serviceRouteOptions: RouteRegistrationOptions = {
    ...opts?.routeOptions,
    ...(proxySettings ? { proxy: proxySettings } : {}),
    ...routingFields,
  };

  let routeContext: ServiceRouteContext | undefined;
  if (opts?.routing && opts.ssl && typeof opts.usesManagedRouting === "boolean") {
    // Reuses the map built above (needsDomainMap covers this branch).
    routeContext = {
      routing: opts.routing,
      trackedSsl: createTrackedSslProvider(opts.ssl, domainByHostname, (m) => logger.log(`${m}\n`)),
      usesManagedRouting: opts.usesManagedRouting,
      organizationId: dep.organizationId,
      serverId: opts.serverId,
      // Omitted entirely when there is nothing to carry, so a project with no webhook, no
      // proxy tunables and no vercel.json keeps passing `undefined` rather than an empty
      // object into the pipeline.
      ...(Object.keys(serviceRouteOptions).length ? { routeOptions: serviceRouteOptions } : {}),
      domainByHostname,
      certificateManagement: opts?.ssl?.certificateManagement,
      ...(proxySettings ? { proxy: proxySettings } : {}),
    };
  }

  // Compute the COMPLETE loopback demand before any container starts. Service
  // hostnames are only one source: project domains, the monorepo composite, and
  // migration fan-out can all dial an otherwise-unexposed service. Those routes
  // are registered after the service loop, which is too late to add a publish or
  // reserve it safely; their ports must enter the same allocation path now.
  const hostLoopbackRoutePortDemands =
    routeContext && (usesHostLoopback || cloudHosted)
      ? collectComposeRoutePortDemands({
          project,
          services: enabled,
          domainRows: [...domainByHostname.values()],
          previousRows: previousServiceDeps,
          runtimeName: runtime.name,
          usesManagedRouting: cloudHosted || routeContext.usesManagedRouting,
        })
      : new Map<string, Set<number>>();

  const results: ComposeDeployResult["services"] = [];
  const portChecks: PortCheckResult[] = [];
  /** Exposed services to port-probe, collected in the deploy loop and run together
   *  after it (see the concurrent audit below). */
  const portAuditTargets: Array<{
    containerId: string;
    port: number;
    serviceId?: string;
    serviceName: string;
  }> = [];
  // Containers THIS deploy created, watched for stability once the whole stack
  // is up. Carried-forward and static services are deliberately absent: a
  // pre-existing container's health isn't this deploy's verdict to give.
  const stabilityTargets: StabilityTarget[] = [];
  /** serviceId → its EFFECTIVE readiness gate (own `advanced.readiness`, else the
   *  project's). Filled as each service starts; read by the watch below. */
  const readinessByServiceId = new Map<string, ResolvedReadinessGate>();
  // Per-domain routing failures across all services (domains are optional —
  // never fatal). Aggregated into the deployment's routing action-required signal.
  const composeRouteWarnings: string[] = [];
  let hostPortClaimWarning: string | undefined;
  // Claim convergence is the final ownership cutover. If an obsolete
  // workload cannot be stopped, its route may still be restored later, so its
  // host-port ownership must remain reserved even though the new routes are up.
  let hostPortClaimReapSafe = true;
  let successful = 0;
  /**
   * Names of services a scoped deploy left alone because it did not target them and they
   * have no image to bring up (#585). Not failures — but not silent either: they are
   * folded into the deploy's `warning` below, so an operator who added a service and then
   * pushed a change to a DIFFERENT one still learns it never came up, without the
   * untargeted service hijacking the deployment's status.
   */
  const skippedOutOfScope: string[] = [];
  /** Set by the state this pass changed OUTSIDE the per-service deploy branch — a
   *  reaped container, persisted env. See `ComposeDeployResult.summary.mutated`. */
  let mutated = false;
  let firstPublicUrl: string | undefined;
  let firstPublicUrlOrder = Number.POSITIVE_INFINITY;
  const serviceOrder = new Map(ordered.map((service, index) => [service.id, index]));
  const seenRouteDomains = new Set<string>();
  /**
   * Routes this pass really put on the edge, across all services. Read once at the
   * end by the TLS audit — a registered route with no certificate is the one
   * routing outcome nothing used to report.
   *
   * Only ever appended AFTER the registration it describes succeeded, because the
   * audit's claim ("this IS routed, and has no cert") is false for anything else.
   * The proxied path registers inside `runDeployPipeline`, which throws on a failed
   * health gate with `routeWarnings` unset — so a pre-emptive push there produced
   * exactly that false claim, with no warning for the audit's exclusion to
   * subtract. `auditRoutedDomainTls` still subtracts warned hostnames on top, for
   * the per-domain failures the pipeline DOES report while its other routes land.
   */
  const registeredRoutes: PlannedRouteDomain[] = [];
  const routedHostnames = new Set<string>();
  const verificationUrls = new Set<string>();
  const unavailableServiceNames = new Set<string>();
  const dependencyChecks = new Map<string, Promise<void>>();
  /**
   * serviceName → the container id currently backing it, for resolving a sibling's
   * `network_mode: service:<name>` / `pid: service:<name>`. Filled as each service
   * settles — both the ones this deploy created and the ones it carried forward,
   * since a namespace provider left running is just as valid a target. The topo
   * sort guarantees a provider is visited before its dependents, so a miss here
   * means the provider genuinely has no container, not that we asked too early.
   */
  const containerIdByServiceName = new Map<string, string>();
  /**
   * Services this pass REPLACED the container of, rather than carrying forward.
   * Read only to decide whether a namespace dependent may still be carried — see
   * the carry-forward guard in the loop.
   */
  const recreatedServiceNames = new Set<string>();
  /**
   * Names in THIS stack — the boundary a `service:` reference may not cross.
   *
   * Every service, not just the enabled ones: a reference to a DISABLED sibling is
   * in-stack but unsatisfiable, and it should say so ("no running container to
   * share") rather than claim the service doesn't exist, which would send the
   * operator looking for a typo they didn't make.
   */
  const stackServiceNames = new Set(services.map((s) => s.name));
  // Services whose container STARTED but whose outcome we couldn't confirm
  // because the connection dropped mid-deploy. Not counted as failed — the
  // deploy resolves to `reconciling` and reconciliation reads the true state.
  const indeterminateServiceNames = new Set<string>();

  // Each service's public URL keys, resolved up front so catalog-app env
  // placeholders like `{{publicUrl:backend}}` / `{{publicUrl:backend:3211}}` can be
  // substituted per service (Convex origins, dashboard→backend, Ghost/n8n URLs).
  // Persisted route first, then the honest `http://<host>:<hostPort>` of a
  // published port — PER PORT, so a service with a domain on one port still
  // resolves its other ports.
  const { host: serverHost, reason: serverHostReason } = await resolvePortOnlyEnvHost(
    dep.organizationId,
    { serverId: opts?.serverId, cloudRuntime: cloudHosted },
  );
  const publicUrlByService = buildServicePublicUrlMap(project, ordered, serverHost);
  const urlForPublicUrlToken = (name: string, port?: number) =>
    publicUrlByService.get(port !== undefined ? `${name}:${port}` : name);
  /** A `{{publicUrl:…}}` token with no URL behind it is never silent: it lands in
   *  the deploy log AND in the routing warnings that raise action-required. */
  const warnUnresolvedPublicUrl = (serviceName: string, detail: string) => {
    const message =
      `Service "${serviceName}": ${detail}` +
      `${serverHostReason ? ` (${serverHostReason})` : ""}. ` +
      `Assign a domain to the referenced service, or publish a fixed host port for it, then redeploy.`;
    logger.log(`${message}\n`, "warn", { serviceName });
    composeRouteWarnings.push(message);
  };

  type ResolvedServiceEnvironment = {
    mergedEnv: Record<string, string>;
    missingRequired: string[];
  };
  const resolvedEnvironmentByServiceId = new Map<string, ResolvedServiceEnvironment>();
  const resolveServiceEnvironment = async (
    service: Service,
  ): Promise<ResolvedServiceEnvironment> => {
    const cached = resolvedEnvironmentByServiceId.get(service.id);
    if (cached) return cached;

    // A non-strict partial deploy may have to revive a missing sibling. That
    // container belongs to its carried release and must get that release's pins.
    const revivingSibling = opts?.targetServiceIds && !opts.targetServiceIds.has(service.id);
    const runtimeSecrets = revivingSibling ? await activeServiceSecrets(dep, service) : opts?.runtimeSecrets;
    if (revivingSibling && runtimeSecrets) logger.protectSecrets(runtimeSecrets.values());

    const layered = await loadServiceDeployEnvironment({
      projectId: project.id,
      dep,
      service,
      runtimeSecrets,
      projectEnv: decryptedProjectEnv,
      frozenEnv: depEnv,
      logger,
    });
    if (layered.overriddenProjectKeys.length > 0) {
      logger.log(
        `Service "${service.name}" uses service-level values instead of project environment for: ${layered.overriddenProjectKeys.join(", ")}. Update or remove those service overrides to use project values.\n`,
        "warn",
        { serviceName: service.name },
      );
    }

    // Say so when a variable is not what any UI shows. The service Env tab and
    // the wizard both keep rendering the empty value this merge ignored, so the
    // deploy log is the only surface that can explain the container.
    if (layered.deferredEmpty.length > 0) {
      logger.log(
        `Service "${service.name}": ${layered.deferredEmpty.join(", ")} ${
          layered.deferredEmpty.length === 1 ? "is" : "are"
        } empty in the compose config — using the configured value instead. ` +
          `(An empty compose value never clears a configured one; to force a variable blank here, set it empty as a service-scoped variable.)\n`,
        "info",
        { serviceName: service.name },
      );
    }

    const { env: templatedEnv, unresolved: unresolvedEnvUrls } = resolveEnvPublicUrls(
      layered.env,
      urlForPublicUrlToken,
    );
    if (unresolvedEnvUrls.length > 0) {
      warnUnresolvedPublicUrl(
        service.name,
        `no public URL is known for ${unresolvedEnvUrls
          .map((item) => `${item.key}=${item.tokens.join("")}`)
          .join(
            ", ",
          )} — ${unresolvedEnvUrls.length === 1 ? "that variable is" : "those variables are"} left UNSET rather than blank`,
      );
    }

    const mergedEnv = runtimeSecrets?.materialize(templatedEnv) ?? templatedEnv;
    assertSecurityUpdateEnvironment(project.id, securitySnapshot?.securityApproval, service, mergedEnv);
    const resolved = {
      mergedEnv,
      missingRequired: [...new Set(layered.missingRequired.map((item) => item.variable))],
    };
    resolvedEnvironmentByServiceId.set(service.id, resolved);
    return resolved;
  };

  // Durable claims cover stopped/crashed containers that a live socket scan
  // cannot see. They are host-scoped: two different servers may safely use the
  // same loopback port. Allocations from THIS pass are tracked separately so a
  // carried claim can be released only for its owner without erasing a sibling.
  const hostPortTarget = opts?.hostPortTarget ?? null;

  const carriedHostPortProofKey = (
    serviceId: string,
    containerPort: number,
    hostPort: number,
  ): string => JSON.stringify([serviceId, containerPort, hostPort]);
  const carriedHostPortBindings = (
    row: (typeof previousServiceDeps)[number],
  ): RequiredCarriedHostPortBinding[] => {
    const persisted = row.hostPorts ?? {};
    const persistedPorts = Object.keys(persisted)
      .map((key) => Number(key))
      .filter((port) => Number.isSafeInteger(port) && port > 0 && port <= 65_535);
    const demandedPorts = [...(hostLoopbackRoutePortDemands.get(row.serviceId) ?? [])];
    const candidatePorts = [...new Set([...persistedPorts, ...demandedPorts])];
    const primaryPort = demandedPorts[0] ?? persistedPorts[0];

    return candidatePorts.flatMap((containerPort) => {
      const mapped = persisted[String(containerPort)];
      const hostPort =
        typeof mapped === "number" && mapped > 0
          ? mapped
          : containerPort === primaryPort
            ? (row.hostPort ?? undefined)
            : undefined;
      return hostPort === undefined ? [] : [{ containerPort, hostPort }];
    });
  };
  const runningCarriedHostPortBindings = new Set<string>();
  const verifiedCarriedHostPorts: VerifiedCarriedPinnedHostPort[] = [];
  if (hostPortTarget && sameTargetRedeploy && runtime.supports("containerInfo")) {
    const rowsWithContainers = previousServiceDeps.flatMap((row) => {
      if (!row.containerId || (row.hostPort == null && row.hostPorts == null)) return [];
      const bindings = carriedHostPortBindings(row);
      return bindings.length > 0 ? [{ row, bindings }] : [];
    });
    const liveRows = await Promise.all(
      rowsWithContainers.map(async ({ row, bindings }) => ({
        row,
        bindings,
        live: await readCarriedContainerInfo(row.containerId!, bindings),
      })),
    );

    for (const { row, bindings, live } of liveRows) {
      for (const { containerPort, hostPort } of bindings) {
        const exactBinding =
          live !== undefined &&
          live.status !== "missing" &&
          live.hostPortByContainerPort?.[containerPort] === hostPort;
        if (!exactBinding) continue;
        if (live.status === "running") {
          runningCarriedHostPortBindings.add(
            carriedHostPortProofKey(row.serviceId, containerPort, hostPort),
          );
        }
        verifiedCarriedHostPorts.push({
          owner: {
            projectId: project.id,
            serviceId: row.serviceId,
            containerPort,
          },
          hostPort,
          liveHostPortByContainerPort: live.hostPortByContainerPort!,
        });
      }
    }
  }

  // A private service with only fixed/no host publishes allocates nothing.
  // Inventory must not bootstrap an edge just to establish an empty claim set.
  // Automatic publishes retain the strict inventory guard, even without domains.
  const needsHostPortAllocation = hostLoopbackRoutePortDemands.size > 0 || enabled.some(
    service => portOnlyTcpContainerPorts((service.ports as string[] | null) ?? []).length > 0,
  );
  const pinnedHostPortClaims =
    usesHostLoopback && opts?.executor && needsHostPortAllocation
      ? hostPortTarget
        ? await prepareTargetPinnedHostPorts({
            target: hostPortTarget,
            edgeProxy: loopbackPortInventoryFor(opts?.routing, opts.executor),
            verifiedCarriedHostPorts,
            onCarriedHostPortReconciled: (claim) => {
              const serviceName =
                enabled.find((service) => service.id === claim.serviceId)?.name ??
                claim.serviceId ??
                "service";
              logger.log(
                `Reattached host port ${claim.port} to ${serviceName}:${claim.containerPort} ` +
                  `after Docker inspection confirmed the existing binding.\n`,
                "info",
                { serviceName },
              );
            },
          })
        : (() => {
            throw new Error(
              "Cannot allocate a loopback-routed service port without a physical host identity",
            );
          })()
      : [];
  const allocatedHostPorts = new Set<number>();

  // #438: app-template config files (`advanced.files`) are host-side state living
  // under `/var/lib/openship`, the root-owned tree the edge's own vhosts sit in.
  // The deploy executor connects to the host as an UNPRIVILEGED user (e.g.
  // `ubuntu` over host.docker.internal on a Compose install), which cannot
  // `mkdir` under root-owned `/var/lib/openship` — so a plain `writeFile` fails
  // with the reported "No such file". Write these through an elevated (`sudo -n`)
  // executor when the target is a non-root user with passwordless sudo — exactly
  // how the edge writes its own root-owned config. Resolved lazily and cached, so
  // privilege detection is skipped entirely for deploys that ship no config files
  // and never re-run per service.
  // Through the shared gate rather than an inline copy of it. This was the only
  // `elevatedExecutor` call site in apps/*, and it re-derived the decision that
  // `rootOrDegrade` exists to own: same sudo arm, but it also REPORTS when the login can
  // neither be root nor sudo, instead of silently handing back the plain executor and
  // letting the write fail later as "No such file". Still lazy and still cached, so a
  // deploy that ships no config files never probes privileges.
  let hostConfigWriter: Promise<CommandExecutor> | null = null;
  const resolveHostConfigWriter = (executor: CommandExecutor): Promise<CommandExecutor> => {
    hostConfigWriter ??= rootOrDegrade(executor, {
      purpose: "Writing generated app config files to the host",
      consequence:
        "A config file the app needs may be missing, so the service can start misconfigured " +
        "or fail outright.",
      report: (message) => logger.log(`${message}\n`, "warn"),
    });
    return hostConfigWriter;
  };

  type ResolvedGeneratedConfigFile = {
    containerPath: string;
    hostPath: string;
    content: string;
  };
  const resolvedGeneratedConfigByServiceId = new Map<string, ResolvedGeneratedConfigFile[]>();
  const resolveGeneratedConfigFiles = (service: Service): ResolvedGeneratedConfigFile[] => {
    const cached = resolvedGeneratedConfigByServiceId.get(service.id);
    if (cached) return cached;
    const files = (service.advanced as ComposeAdvanced | null)?.files ?? [];
    try {
      assertValidGeneratedConfigFiles(files);
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/deployments/compose/deploy.service");
      throw new Error(
        `Service "${service.name}" has invalid generated config files: ${safeErrorMessage(err)}`,
      );
    }

    const resolvedFiles = files.map((file) => {
      // Token-local on purpose: one unresolved URL must not blank the whole
      // file (the mount is required — a missing kong.yml is a dead service),
      // so the file is still written and the gap is reported loudly instead.
      const resolved = resolvePublicUrlTemplate(file.content, urlForPublicUrlToken);
      if (resolved.unresolved.length > 0) {
        warnUnresolvedPublicUrl(
          service.name,
          `generated config ${file.path} references ${resolved.unresolved
            .map((part) => part.token)
            .join(", ")} and no public URL is known for it — that value is written EMPTY`,
        );
      }
      return {
        containerPath: file.path,
        content: resolved.value,
      };
    });
    // Substitution can increase payload size, so enforce the same byte limits on
    // the bytes that will actually reach the host, not only the stored template.
    try {
      assertValidGeneratedConfigFiles(
        resolvedFiles.map((file) => ({ path: file.containerPath, content: file.content })),
      );
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/deployments/compose/deploy.service");
      throw new Error(
        `Service "${service.name}" has invalid resolved generated config files: ${safeErrorMessage(err)}`,
      );
    }
    const withHostPaths = resolvedFiles.map((file) => ({
      ...file,
      hostPath: appConfigHostPath(project.id, service.name, file.containerPath, project.workspaceId),
    }));
    resolvedGeneratedConfigByServiceId.set(service.id, withHostPaths);
    return withHostPaths;
  };

  const withGeneratedConfigWriter = async <T>(
    service: Service,
    run: (writer: CommandExecutor) => Promise<T>,
  ): Promise<T> => {
    let result: T | undefined;
    const { ran } = await withAppConfigHost(
      {
        executor: opts?.executor,
        localHost: opts?.localHost,
        isCloud: false,
      },
      async (host) => {
        const writer = await resolveHostConfigWriter(host);
        result = await run(writer);
      },
    );
    if (!ran) {
      throw new Error(
        `Service "${service.name}" requires generated config files, but the ` +
          `${runtime.name} deployment target cannot provide writable host bind mounts.`,
      );
    }
    return result as T;
  };

  // Validate every service this pass may activate and prove that its exact bytes
  // can be written in the target directory before the first workload is
  // replaced. Probes use private,
  // same-directory paths and are removed immediately: writing the stable paths
  // here would change files bind-mounted into the currently-live containers.
  const generatedConfigPreflightServices = opts?.targetServiceIds
    ? ordered.filter((service) => opts.targetServiceIds!.has(service.id))
    : ordered;

  // Exact webhook/service cohorts must reject deterministic input failures as a
  // unit. Discover them now, before service A can be replaced and service B is
  // found to have no image or a required Compose variable missing.
  if (opts?.strictScope && opts.targetServiceIds) {
    const failures: string[] = [];
    const serviceByName = new Map(enabled.map((service) => [service.name, service]));
    for (const service of generatedConfigPreflightServices) {
      const image = preparedImages.get(service.id)?.requestedRef ?? resolveDeployImage({
        builtImage: opts.builtImages?.get(service.id),
        rowImage: service.image,
        previousImageRef: previousByServiceId.get(service.id)?.imageRef,
      });
      if (!image) failures.push(`Service "${service.name}" has no image available`);
      const environment = await resolveServiceEnvironment(service);
      if (environment.missingRequired.length > 0) {
        failures.push(
          `Service "${service.name}" is missing required Compose environment ${
            environment.missingRequired.length === 1 ? "variable" : "variables"
          }: ${environment.missingRequired.join(", ")}`,
        );
      }

      for (const providerName of composeNamespaceDependencies(
        service.advanced as ComposeAdvanced | null,
      )) {
        const provider = serviceByName.get(providerName);
        if (!provider) continue; // assertExactServiceTargets already names this error.
        if (opts.targetServiceIds.has(provider.id)) {
          if (opts.staticServiceIds?.has(provider.id)) {
            failures.push(
              `Service "${service.name}" cannot share a namespace with static service "${provider.name}" because it has no container`,
            );
          }
          continue;
        }
        const previousProvider = previousByServiceId.get(provider.id);
        if (!previousProvider?.containerId) {
          failures.push(
            `Service "${service.name}" requires namespace service "${provider.name}", but it has no running container`,
          );
          continue;
        }
        const live = await readCarriedContainerInfo(previousProvider.containerId);
        if (live !== undefined && live?.status !== "running") {
          failures.push(
            `Service "${service.name}" requires namespace service "${provider.name}", but its container is not running`,
          );
        }
      }
    }
    if (failures.length > 0) {
      throw new Error(
        `Coordinated service deployment aborted before cutover: ${failures.join("; ")}`,
      );
    }
  }

  for (const service of generatedConfigPreflightServices) {
    throwIfDeploymentCancelled(opts?.signal);
    if (runtime instanceof DockerRuntime && opts?.staticServiceIds?.has(service.id)) {
      continue;
    }
    const files = resolveGeneratedConfigFiles(service);
    if (files.length === 0) continue;
    if (runtime.supports("serviceConfigFiles")) continue;
    await withGeneratedConfigWriter(service, async (writer) => {
      for (const [index, file] of files.entries()) {
        throwIfDeploymentCancelled(opts?.signal);
        const probePath = `${file.hostPath}.openship-preflight-${dep.id.replace(/[^a-zA-Z0-9._-]/g, "_")}-${index}`;
        try {
          // Exercise the same write + same-filesystem atomic rename sequence as
          // activation. A successful plain write is insufficient evidence when
          // the channel cannot perform the final replacement.
          await writeAppConfigFile(
            writer,
            probePath,
            file.content,
            service.name,
            file.containerPath,
            {
              mode: 0o600,
              privateDirectory: appConfigHostServiceRoot(project.id, service.name, project.workspaceId),
            },
          );
        } catch (err) {
          observeCaughtError(err, "platform/engine/modules/deployments/compose/deploy.service");
          throw new Error(
            `Service "${service.name}": could not preflight generated config ${file.containerPath}: ${safeErrorMessage(err)}`,
          );
        } finally {
          await writer.rm(probePath).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/compose/deploy.service"); return undefined; });
        }
      }
    });
  }

  type PreparedServiceHostPorts = {
    pinnedByContainerPort: Map<number, number>;
    allocations: Array<Pick<AllocatedPinnedHostPort, "claim" | "claimWasCreated">>;
  };
  const preparedHostPortsByServiceId = new Map<string, PreparedServiceHostPorts>();
  const prepareServiceHostPorts = async (
    service: Service,
    routedContainerPorts: number[],
    hasNoRoutableAddress: boolean,
  ): Promise<PreparedServiceHostPorts> => {
    const cached = preparedHostPortsByServiceId.get(service.id);
    if (cached) {
      const missing = routedContainerPorts.filter(
        (containerPort) => !cached.pinnedByContainerPort.has(containerPort),
      );
      if (usesHostLoopback && !hasNoRoutableAddress && opts?.executor && missing.length > 0) {
        throw new Error(
          `Host-port preflight for "${service.name}" missed routed container ports: ${missing.join(", ")}`,
        );
      }
      return cached;
    }

    const pinnedByContainerPort = new Map<number, number>();
    const allocations: Array<Pick<AllocatedPinnedHostPort, "claim" | "claimWasCreated">> = [];
    const primaryRoutedPort = routedContainerPorts[0];
    // Port-only publishes are pinned too: left to Docker, each start would draw a
    // new host port from the ephemeral range.
    const pinnedContainerPorts = [
      ...routedContainerPorts,
      ...portOnlyTcpContainerPorts((service.ports as string[] | null) ?? []).filter(
        (containerPort) => !routedContainerPorts.includes(containerPort),
      ),
    ];
    try {
      if (
        usesHostLoopback &&
        pinnedContainerPorts.length > 0 &&
        !hasNoRoutableAddress &&
        opts?.executor
      ) {
        for (const containerPort of pinnedContainerPorts) {
          const previousRow = previousByServiceId.get(service.id);
          const owner = {
            projectId: project.id,
            serviceId: service.id,
            containerPort,
          } as const;
          const mapped = previousRow?.hostPorts?.[String(containerPort)];
          const cachedPreferred =
            typeof mapped === "number" && mapped > 0
              ? mapped
              : containerPort === primaryRoutedPort
                ? previousRow?.hostPort
                : undefined;
          const allocation = await allocateAndReservePinnedHostPort({
            target: hostPortTarget!,
            claims: pinnedHostPortClaims,
            owner,
            cachedPreferred,
            allowLegacyContainerPort: containerPort === primaryRoutedPort,
            additionalAvoid: allocatedHostPorts,
            // A durable claim protects allocation ownership; it does not prove
            // that the current listener belongs to this workload. Only Docker's
            // exact running binding may override an occupied live-port scan.
            reuseOccupiedPreferred: (preferred) =>
              sameTargetRedeploy &&
              runningCarriedHostPortBindings.has(
                carriedHostPortProofKey(service.id, containerPort, preferred),
              ),
            allocate: (allocationOptions) => allocateHostPort(opts.executor!, allocationOptions),
          });
          allocations.push(allocation);
          if (allocation.preferred !== undefined && allocation.port !== allocation.preferred) {
            logger.log(
              `Host port ${allocation.preferred} for ${service.name}:${containerPort} was unavailable; ` +
                `reserved ${allocation.port} and will update managed routes during cutover.\n`,
              "warn",
              { serviceName: service.name },
            );
          }
          if (!allocation.scanned) {
            logger.log(
              `Couldn't read live port occupancy on the target, so ${allocation.port} for ` +
                `${service.name} avoids database-pinned ports and ports this deploy already took. ` +
                `If publishing it fails as "already allocated", check that Openship can reach ` +
                `this host (Servers → this box).\n`,
              "warn",
            );
          }
          pinnedHostPortClaims.push(allocation.claim);
          allocatedHostPorts.add(allocation.port);
          pinnedByContainerPort.set(containerPort, allocation.port);
        }
      }
    } catch (allocationError) {
      if (hostPortTarget && allocations.length > 0) {
        await releaseNewPinnedHostPortClaims(hostPortTarget, allocations).catch((releaseError) =>
          { observeCaughtError(releaseError, "platform/engine/modules/deployments/compose/deploy.service"); return logger.log(
            `Warning: failed to release unrouted host-port reservations for "${service.name}": ` +
              `${safeErrorMessage(releaseError)}\n`,
            "warn",
            { serviceName: service.name },
          ); },
        );
      }
      throw allocationError;
    }

    const prepared = {
      pinnedByContainerPort,
      allocations,
    };
    preparedHostPortsByServiceId.set(service.id, prepared);
    return prepared;
  };

  // Reserve the complete activation cohort before the first container
  // replacement. This applies to ordinary full redeploys too: discovering the
  // API's locked-port conflict only after Postgres/Redis were replaced is a
  // partial rollout, even though the later safety guard correctly refused to
  // move the API route. The target lock keeps this plan stable through
  // activation. If any allocation fails, release every new reservation and
  // leave all running containers untouched.
  if (usesHostLoopback && opts?.executor) {
    try {
      for (const service of generatedConfigPreflightServices) {
        if (runtime instanceof DockerRuntime && opts.staticServiceIds?.has(service.id)) continue;
        const networkModeUnsupported = runtime.unsupportedComposeKeys?.has("networkMode") ?? false;
        const networkRef = networkModeUnsupported
          ? undefined
          : composeNamespaceRef(
              (service.advanced as ComposeAdvanced | null)?.networkMode,
              "network_mode",
            );
        await prepareServiceHostPorts(
          service,
          [...(hostLoopbackRoutePortDemands.get(service.id) ?? [])],
          networkRef !== undefined,
        );
      }
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/deployments/compose/deploy.service");
      if (hostPortTarget) {
        const allocations = [...preparedHostPortsByServiceId.values()].flatMap(
          (prepared) => prepared.allocations,
        );
        await releaseNewPinnedHostPortClaims(hostPortTarget, allocations).catch((releaseError) =>
          { observeCaughtError(releaseError, "platform/engine/modules/deployments/compose/deploy.service"); return logger.log(
            `Warning: failed to release coordinated host-port reservations after preflight: ` +
              `${safeErrorMessage(releaseError)}\n`,
            "warn",
          ); },
        );
      }
      throw new Error(
        `Service deployment aborted before cutover while reserving the complete host-port set: ${safeErrorMessage(err)}`,
      );
    }
  }

  const pendingPreparedHostPortServiceIds = new Set(
    [...preparedHostPortsByServiceId]
      .filter(([, prepared]) => prepared.allocations.length > 0)
      .map(([serviceId]) => serviceId),
  );
  const releasePendingPreparedHostPorts = async (serviceId?: string): Promise<void> => {
    const ids = serviceId ? [serviceId] : [...pendingPreparedHostPortServiceIds];
    if (!hostPortTarget) return;
    for (const id of ids) {
      if (!pendingPreparedHostPortServiceIds.delete(id)) continue;
      const prepared = preparedHostPortsByServiceId.get(id);
      if (!prepared || prepared.allocations.length === 0) continue;
      await releaseNewPinnedHostPortClaims(hostPortTarget, prepared.allocations).catch(
        (releaseError) =>
          { observeCaughtError(releaseError, "platform/engine/modules/deployments/compose/deploy.service"); return logger.log(
            `Warning: failed to release unused coordinated host-port reservations: ` +
              `${safeErrorMessage(releaseError)}\n`,
            "warn",
          ); },
      );
    }
  };

  const wouldCarryByPolicy = (svc: Service) => Boolean(
    (opts?.targetServiceIds && !opts.targetServiceIds.has(svc.id)) ||
    isExternalUnchanged(svc) || isNewerThanRelease(svc),
  );
  const carryServiceIfUnchanged = async (svc: Service): Promise<boolean> => {
      // Leave a service running exactly as-is (carry its previous runtime row
      // forward under THIS deployment id) instead of recreating it, in three cases:
      //   1. Smart (partial) redeploy — it's not in the target subset.
      //   2. Full/forceAll deploy — it's an unchanged image-only external (isExternalUnchanged).
      //   3. Rollback — it was added AFTER the release being restored.
      // Either way we don't rebuild, recreate, or re-register its route (register
      // is additive; nothing tears it down); it stays in `enabledServiceIds` (so
      // the de-listed reaper won't kill it) and out of `unavailableServiceNames`
      // (so dependents aren't blocked). The liveness check below still redeploys
      // it if its container turns out to be gone.
      //
      // Unless its NAMESPACE PROVIDER was just recreated. A container joined to
      // another's netns is bound to that specific container, so when the provider is
      // replaced the dependent keeps a handle on a destroyed namespace — it loses
      // networking entirely while still reporting `running`, so the liveness check
      // below waves it through and the deploy calls it "unchanged - kept running".
      // That is #533's exact failure (a sidecar silently off its tunnel) arriving
      // through the partial-deploy path, so the dependent is recreated too. Safe to
      // read here: topoSort visits providers first, so the answer is already known.
      const providerRecreated = composeNamespaceDependencies(
        svc.advanced as ComposeAdvanced | null,
      ).some((name) => recreatedServiceNames.has(name));
      const carried =
        !providerRecreated &&
        wouldCarryByPolicy(svc)
          ? previousByServiceId.get(svc.id)
          : undefined;
      if (providerRecreated) {
        logger.log(
          `Service "${svc.name}" shares a namespace with a service that was just recreated — ` +
            `recreating it too so it isn't left attached to a destroyed namespace.\n`,
          "info",
          { serviceName: svc.name },
        );
      }
      if (carried?.containerId) {
        // Only carry a service forward if its container is ACTUALLY running.
        // A prior rollback / partial deploy / external `docker rm` could have
        // left the row pointing at a gone or stopped container — carrying that
        // forward would advertise a dead upstream (502) and show it "running".
        // Verify liveness; if it's not up, fall through and redeploy it (from
        // its previous image via the fallback below). When the runtime can't
        // report container status, trust the row (best-effort, prior behavior).
        const live = await readCarriedContainerInfo(carried.containerId);
        const alive = live === undefined || live?.status === "running";
        if (alive) {
          // A network reconnect may have re-assigned the container's IP, so
          // prefer the live values over the stored row when we have them.
          //
          // An inspect that ANSWERED is authoritative about whether the container
          // publishes anything at all: no binding → CLEAR the row rather than carry
          // a port nothing listens on, which is what left migrated workloads routed
          // at a dead 127.0.0.1:<port> (#506). Which port it is stays the carried
          // (pinned) value — docker's first-binding is ambiguous once the operator
          // has declared extra ports. `live === undefined | null` = couldn't ask, so
          // the row stays as the last-known value.
          const carriedIp = live ? (live.ip ?? null) : (carried.ip ?? null);
          const carriedHostPort = live
            ? live.hostPort === undefined
              ? null
              : (carried.hostPort ?? live.hostPort)
            : (carried.hostPort ?? null);
          const carriedHostPorts = live
            ? Object.keys(live.hostPortByContainerPort ?? {}).length > 0
              ? (live.hostPortByContainerPort ?? null)
              : null
            : (carried.hostPorts ?? null);
          await repos.service.upsertServiceDeployment({
            deploymentId: dep.id,
            serviceId: svc.id,
            serviceName: svc.name,
            containerId: carried.containerId,
            allocatedResources: live?.resources
              ? { containerId: carried.containerId, ...live.resources }
              : carried.allocatedResources,
            status: "success",
            imageRef: carried.imageRef ?? null,
            imageDigest: carried.imageDigest ?? null,
            hostPort: carriedHostPort,
            hostPorts: carriedHostPorts,
            ip: carriedIp,
          });
          // The #506 correction above has to land on the ACTIVE deployment's row too:
          // that is the row the next deploy reads (`previousByServiceId`), and an
          // all-carried pass never becomes active — so writing it only under `dep.id`
          // discards the fix and the stale binding comes back next time.
          //
          // A NARROW write, not an upsert: `upsertServiceDeployment` sets every
          // column, so omitting `imageDigest` would null the anchor the update
          // scanner needs to see a moved mutable tag — on the LIVE release's row.
          if (
            project.activeDeploymentId !== dep.id &&
            (carriedIp !== (carried.ip ?? null) ||
              carriedHostPort !== (carried.hostPort ?? null) ||
              JSON.stringify(carriedHostPorts ?? {}) !== JSON.stringify(carried.hostPorts ?? {}))
          ) {
            await repos.service
              .updateServiceDeployment(carried.id, {
                ip: carriedIp,
                hostPort: carriedHostPort,
                hostPorts: carriedHostPorts,
              })
              .catch((diagnosticFailure) => {
                observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/compose/deploy.service");
              });
          }
          // Decoupled single-service add on a mesh runtime (cloud): this peer is
          // carried (not redeployed), so it's absent from the group's in-memory
          // mesh state. Seed it so the finalize pass rewrites the FULL mesh and
          // the newly-added service and this peer can resolve each other by name.
          // No-op on Docker (live DNS) — registerExistingWorkload is cloud-only.
          if (opts?.strictScope) {
            runtime.registerExistingWorkload?.(group, {
              serviceName: svc.name,
              workspaceId: carried.containerId,
              ip: carriedIp ?? undefined,
              portSpecs: (svc.ports as string[] | null) ?? undefined,
            });
          }
          results.push({
            serviceId: svc.id,
            serviceName: svc.name,
            containerId: carried.containerId,
            status: carried.status,
            ip: carriedIp ?? undefined,
            hostPort: carriedHostPort ?? undefined,
            ...(carriedHostPorts
              ? { hostPortByContainerPort: carriedHostPorts as Record<number, number> }
              : {}),
            carried: true,
          });
          // A carried-forward container is a valid namespace provider — it's running,
          // which is the only thing a dependent needs from it.
          containerIdByServiceName.set(svc.name, carried.containerId);
          successful += 1;
          sessionManager.broadcastServiceStatus(dep.id, {
            serviceName: svc.name,
            serviceId: svc.id,
            status: "running",
            containerId: carried.containerId,
            hostPort: carriedHostPort ?? undefined,
          });
          logger.log(
            `Service "${svc.name}" unchanged - kept running (carried forward).\n`,
            "info",
            {
              serviceName: svc.name,
            },
          );
          return true;
        }
        logger.log(
          `Service "${svc.name}" was expected running but its container is gone - redeploying it.\n`,
          "warn",
          { serviceName: svc.name },
        );
        // fall through → normal deploy (recreates from the previous image)
      }

      // A self-hosted static sub-app has no container to inspect or carry. Its
      // durable runtime is the promoted release directory recorded by the prior
      // successful service-deployment row. Preserve that ownership on the new
      // deployment without promoting, copying, or re-registering the same files.
      //
      // Trust only the prior row's canonical managed path here. In particular,
      // do not pass `staticArtifactRefs`: those describe artifacts produced for
      // THIS build and must not turn an arbitrary service.image into a host path.
      if (
        carried?.imageRef &&
        runtime instanceof DockerRuntime &&
        isStaticHostArtifact(svc.id, carried.imageRef, opts?.staticServiceIds, undefined, carried)
      ) {
        await repos.service.upsertServiceDeployment({
          deploymentId: dep.id,
          serviceId: svc.id,
          serviceName: svc.name,
          status: "success",
          imageRef: carried.imageRef,
        });
        results.push({
          serviceId: svc.id,
          serviceName: svc.name,
          status: "running",
          staticRoot: carried.imageRef,
          carried: true,
        });
        successful += 1;
        sessionManager.broadcastServiceStatus(dep.id, {
          serviceName: svc.name,
          serviceId: svc.id,
          status: "running",
        });
        logger.log(`Service "${svc.name}" unchanged - kept serving static files.\n`, "info", {
          serviceName: svc.name,
        });
        return true;
      }

    return false;
  };

  try {
    // Complete no-op bookkeeping before any target mutates. A failed row write
    // must leave the running cohort and all preallocated host ports untouched.
    const carriedIds = new Set<string>();
    const carriedNames = new Set<string>();
    const carryAttempted = new Set<string>();
    for (const svc of ordered) {
      if (svc.projectId !== project.id || !wouldCarryByPolicy(svc)) continue;
      if (composeNamespaceDependencies(svc.advanced as ComposeAdvanced | null)
        .some(provider => !carriedNames.has(provider))) continue;
      throwIfDeploymentCancelled(opts?.signal);
      carryAttempted.add(svc.id);
      if (await carryServiceIfUnchanged(svc)) {
        carriedIds.add(svc.id);
        carriedNames.add(svc.name);
      }
    }
    await runDependencyTasks(ordered.filter(service => !carriedIds.has(service.id)), {
      key: service => service.name,
      dependencies: effectiveDependencies,
      concurrency: 4,
      run: async (svc, runtimeReady) => {
      throwIfDeploymentCancelled(opts?.signal);
      // Ownership guard - ensure this service actually belongs to the project
      if (svc.projectId !== project.id) return;

      if (!carryAttempted.has(svc.id) && await carryServiceIfUnchanged(svc)) return;

      // Strict per-service scope (decoupled single-service provision): never
      // deploy, fail, or mark unavailable a service we weren't asked to touch. A
      // live sibling was already carried forward above; anything else (no prior
      // row, or a dead container) is left exactly as-is — not redeployed. This
      // is what keeps adding one app from re-deploying a freshly-added sibling
      // (→ UNIQUE(deploymentId,serviceId) violation) or bouncing an unrelated one.
      if (opts?.strictScope && opts.targetServiceIds && !opts.targetServiceIds.has(svc.id)) {
        return;
      }

      // Prefer a freshly-built image; else the service's configured image
      // (pulled/external); else — for an env-only REFRESH (recreated but not
      // rebuilt) or the revive of a dead container above — reuse the previous
      // deployment's image so it comes back with fresh env and no build.
      //
      // Resolved HERE rather than at the create site further down so the scope gate
      // immediately below and the "no image available" failure it guards read the same
      // answer. They are two verdicts on one question and must not drift.
      const image = preparedImages.get(svc.id)?.requestedRef ?? resolveDeployImage({
        builtImage: opts?.builtImages?.get(svc.id),
        rowImage: svc.image,
        previousImageRef: previousByServiceId.get(svc.id)?.imageRef,
      });

      // Out of a scoped deploy's subset AND nothing to bring it up with (#585). Record it
      // SKIPPED and move on: this deploy was never asked to touch it, and failing it here
      // rolled the whole deployment up to `partial_failure` ("Action Required") over a
      // service the operator never targeted — and, because a failure also lands in
      // `unavailableServiceNames`, blocked any TARGETED service that `depends_on` it, so
      // the one service `--service-ids` named never deployed at all.
      //
      // Deliberately NOT added to `unavailableServiceNames`: a dependent must not be
      // blocked by a sibling this pass declined to consider. A `service:` namespace
      // dependent still self-guards — it resolves through `containerIdByServiceName`, which
      // has no entry for a service that produced no container.
      //
      // Nothing is pushed to `results`, matching the strictScope skip above: `deployed`
      // counts non-carried result entries, so a phantom entry here would make an otherwise
      // all-carried pass look like it changed something and defeat the #498 no-op guard.
      if (
        isUntargetedAndUndeployable({
          serviceId: svc.id,
          image,
          targetServiceIds: opts?.targetServiceIds,
        })
      ) {
        logger.log(
          `Service "${svc.name}" is not part of this deploy and has no image to start from — ` +
            `leaving it untouched.\n`,
          "info",
          { serviceName: svc.name },
        );
        await repos.service
          .markServiceDeploymentSkipped({
            deploymentId: dep.id,
            serviceId: svc.id,
            serviceName: svc.name,
            reason: OUT_OF_SCOPE_SKIP_REASON,
          })
          .catch((err) => {
            observeCaughtError(err, "platform/engine/modules/deployments/compose/deploy.service");
            // Bookkeeping for a service we are deliberately not touching must never be the
            // thing that fails the deploy — that is the whole shape of the bug this closes.
            logger.log(
              `Warning: could not record "${svc.name}" as skipped: ${safeErrorMessage(err)}\n`,
              "warn",
              { serviceName: svc.name },
            );
          });
        skippedOutOfScope.push(svc.name);
        return;
      }

      // Includes the namespace provider: a service whose netns/pidns host failed is
      // not "degraded", it cannot be created at all.
      const blockedDependencies = effectiveDependencies(svc).filter((dependency) =>
        unavailableServiceNames.has(dependency),
      );
      let dependencyFailure: string | undefined;
      if (blockedDependencies.length === 0) {
        try {
          for (const name of (svc.dependsOn as string[] | null) ?? []) {
            const condition = (svc.advanced as ComposeAdvanced | null)?.dependsOnConditions?.[name];
            if (!condition || condition === "service_started") continue;
            const id = containerIdByServiceName.get(name);
            if (!id) throw new Error(`Dependency "${name}" has no container for ${condition}.`);
            const key = `${id}:${condition}`;
            let check = dependencyChecks.get(key);
            if (!check) {
              const provider = ordered.find(service => service.name === name);
              const health = (provider?.advanced as ComposeAdvanced | null)?.healthcheck;
              const duration = (value: string | undefined, fallback: number) =>
                (parseComposeDurationNs(value) ?? fallback * 1_000_000) / 1_000_000;
              const healthWindow = duration(health?.startPeriod, 0) +
                (health?.retries || 3) * (duration(health?.interval, 30_000) + duration(health?.timeout, 30_000));
              check = waitForDependencyCondition({ runtime, containerId: id, serviceName: name,
                condition, logger, signal: opts?.signal, timeoutMs: Math.max(120_000, healthWindow) });
              dependencyChecks.set(key, check);
            }
            await check;
          }
        } catch (error) {
          throwIfDeploymentCancelled(opts?.signal);
          // diagnostics-ignore: this expected startup refusal is logged and persisted as a failed service below.
          dependencyFailure = safeErrorMessage(error);
        }
      }
      if (blockedDependencies.length > 0 || dependencyFailure) {
        const message = dependencyFailure ?? `Skipped because required service${blockedDependencies.length === 1 ? "" : "s"} ${blockedDependencies.join(", ")} did not deploy.`;
        logger.log(`Service "${svc.name}" skipped: ${message}\n`, "warn", {
          serviceName: svc.name,
        });
        sessionManager.broadcastServiceStatus(dep.id, {
          serviceName: svc.name,
          serviceId: svc.id,
          status: "failed",
          error: message,
        });
        await repos.service.markServiceDeploymentFailed({
          deploymentId: dep.id,
          serviceId: svc.id,
          serviceName: svc.name,
          imageRef: opts?.builtImages?.get(svc.id) ?? svc.image ?? null,
          errorMessage: message,
        });
        results.push({
          serviceId: svc.id,
          serviceName: svc.name,
          status: "failed",
          error: message,
        });
        unavailableServiceNames.add(svc.name);
        await releasePendingPreparedHostPorts(svc.id);
        return;
      }

      // Image-only deployments start here. Built services retain the clock
      // already started during image preparation; untouched services skipped
      // above never receive an invented elapsed duration.
      try {
        await repos.service.startServiceDeploymentTiming({
          deploymentId: dep.id, serviceId: svc.id, serviceName: svc.name,
          startedAt: imagePreparationStartedAt.get(svc.id),
        });
      } catch (error) {
        observeCaughtError(error, "platform/engine/modules/deployments/compose/deploy.service");
      }

      // Layer service env, resolve required Compose templates, then expand
      // `{{publicUrl:<service>}}`. Exact cohorts already cached this result in the
      // preflight above; ordinary deploys resolve it lazily as before.
      const resolvedEnvironment = await resolveServiceEnvironment(svc);
      if (resolvedEnvironment.missingRequired.length > 0) {
        const names = resolvedEnvironment.missingRequired;
        const message =
          `Required Compose environment ${names.length === 1 ? "variable is" : "variables are"} ` +
          `not configured: ${names.join(", ")}`;
        logger.log(`Service "${svc.name}" failed: ${message}\n`, "error", {
          serviceName: svc.name,
        });
        sessionManager.broadcastServiceStatus(dep.id, {
          serviceName: svc.name,
          serviceId: svc.id,
          status: "failed",
          error: message,
        });
        await repos.service.markServiceDeploymentFailed({
          deploymentId: dep.id,
          serviceId: svc.id,
          serviceName: svc.name,
          imageRef: opts?.builtImages?.get(svc.id) ?? svc.image ?? null,
          errorMessage: message,
        });
        results.push({
          serviceId: svc.id,
          serviceName: svc.name,
          status: "failed",
          error: message,
        });
        unavailableServiceNames.add(svc.name);
        await releasePendingPreparedHostPorts(svc.id);
        return;
      }
      const mergedEnv = resolvedEnvironment.mergedEnv;

      const buildFailure = opts?.buildFailures?.get(svc.id);
      if (buildFailure) {
        logger.log(`Service "${svc.name}" build failed: ${buildFailure}\n`, "error", {
          serviceName: svc.name,
        });
        sessionManager.broadcastServiceStatus(dep.id, {
          serviceName: svc.name,
          serviceId: svc.id,
          status: "failed",
          error: buildFailure,
        });
        await repos.service.markServiceDeploymentFailed({
          deploymentId: dep.id,
          serviceId: svc.id,
          serviceName: svc.name,
          imageRef: svc.image ?? null,
          errorMessage: buildFailure,
        });
        results.push({
          serviceId: svc.id,
          serviceName: svc.name,
          status: "failed",
          error: buildFailure,
        });
        unavailableServiceNames.add(svc.name);
        await releasePendingPreparedHostPorts(svc.id);
        return;
      }

      // `image` was resolved before the scope gate above. Reaching here with none means this
      // service IS in scope (or this is a full deploy) and genuinely cannot be brought up.
      if (!image) {
        const message = `No image available for service "${svc.name}"`;
        logger.log(`${message}\n`, "error", { serviceName: svc.name });
        sessionManager.broadcastServiceStatus(dep.id, {
          serviceName: svc.name,
          serviceId: svc.id,
          status: "failed",
          error: message,
        });
        await repos.service.markServiceDeploymentFailed({
          deploymentId: dep.id,
          serviceId: svc.id,
          serviceName: svc.name,
          errorMessage: message,
        });
        results.push({
          serviceId: svc.id,
          serviceName: svc.name,
          status: "failed",
          error: message,
        });
        unavailableServiceNames.add(svc.name);
        await releasePendingPreparedHostPorts(svc.id);
        return;
      }

      // ── Static sub-app: files on the host, served by the edge ──────────────
      // `image` is a DIRECTORY here, not a tag — the batch builder extracted the
      // build output (staticExtractOnly). There is no container to create, no port
      // to publish and no health check to run: the edge serves the files with
      // `root`. This replaces containerizing an nginx image whose only job was to
      // hand the same files to the edge one hop later.
      //
      // Cloud never reaches this branch: `staticExtractOnly` isn't set there (no host
      // directory to serve), so `image` is a tag and the service deploys as a proxied
      // container exactly as before.
      if (
        runtime instanceof DockerRuntime &&
        isStaticHostArtifact(
          svc.id,
          image,
          opts?.staticServiceIds,
          opts?.staticArtifactRefs,
          previousByServiceId.get(svc.id),
        )
      ) {
        opts?.onArtifactActivationStart?.(svc.id);
        sessionManager.broadcastServiceStatus(dep.id, {
          serviceName: svc.name,
          serviceId: svc.id,
          status: "deploying",
        });

        // Promote the extract out of its `.builds/<session>-<svc>` staging dir into
        // a stable release dir, exactly as the single-app static path does. Two
        // reasons this is not optional:
        //   • It is the only HARD output gate a static deploy has (the release root
        //     must exist and be non-empty). Registering a vhost straight at the
        //     staging dir skipped it, so an extract that produced nothing deployed
        //     green and 404'd every request.
        //   • It gives the doc-root an owner. A per-build-session directory is
        //     nobody's release: superseded copies accumulated forever and the
        //     deployment-scoped cleanup had nothing stable to reclaim.
        // Keyed `<deploymentId>-<serviceId>` so each static sub-app owns its own
        // release under one compose deployment.
        let staticRoot: string;
        try {
          const staticExecutor = await sharedMountExecutor({
            localHost: Boolean(opts?.localHost),
            executor: opts?.executor ?? null,
          });
          const previousStatic = previousByServiceId.get(svc.id);
          staticRoot = await new BareRuntime({
            workDir: STATIC_RELEASE_BASE,
            executor: staticExecutor ?? undefined,
          }).promoteStaticRelease({
            artifactPath: image,
            releaseId: `${dep.id}-${svc.id}`,
            // Only pass a predecessor when it really was a promoted release path —
            // an older row's imageRef may still be a staging dir, and rsync's
            // --link-dest against a directory that no longer exists just loses the
            // dedup, but against the WRONG one would hard-link stale files in.
            previousReleaseId:
              previousStatic?.deploymentId && previousStatic.serviceId
                ? `${previousStatic.deploymentId}-${previousStatic.serviceId}`
                : undefined,
            // The Docker sandbox already extracted the doc-root's CONTENTS, so the
            // release root IS the doc root (same contract as moveStaticBuildToHost).
            outputDirectory: "",
          });
        } catch (err) {
          observeCaughtError(err, "platform/engine/modules/deployments/compose/deploy.service");
          // The promote's validation is a real gate: the release root does not exist,
          // or exists and is empty. Both mean every request to this sub-app would
          // 404, so this service FAILS rather than deploying green — the same shape
          // as a build failure above, and `markServiceDeploymentFailed` upserts
          // because a scoped deploy may have pre-created this row (#585).
          const detail = safeErrorMessage(err);
          logger.log(`Static output for "${svc.name}" is not servable: ${detail}\n`, "error", {
            serviceName: svc.name,
          });
          sessionManager.broadcastServiceStatus(dep.id, {
            serviceName: svc.name,
            serviceId: svc.id,
            status: "failed",
            error: detail,
          });
          await repos.service.markServiceDeploymentFailed({
            deploymentId: dep.id,
            serviceId: svc.id,
            serviceName: svc.name,
            imageRef: image,
            errorMessage: detail,
          });
          results.push({
            serviceId: svc.id,
            serviceName: svc.name,
            status: "failed",
            error: detail,
          });
          unavailableServiceNames.add(svc.name);
          return;
        }

        logger.log(`Serving static files for "${svc.name}" from ${staticRoot}\n`, "info", {
          serviceName: svc.name,
        });

        // Endpoints whose vhost this deploy actually WROTE, captured for the output
        // audit below. Only registered routes go in: a host skipped as a duplicate
        // isn't ours to audit, and one whose registration failed is already reported —
        // auditing it too would report the same problem twice, in different words.
        const staticAuditRoutes: Array<{
          targetPath?: string | null;
          hostname?: string;
          isPrimary?: boolean;
        }> = [];

        // Per-service routes point at the DIRECTORY. Best-effort, matching the rest
        // of routing: a registration failure never fails the deploy.
        if (routeContext?.routing) {
          const { routes: staticRoutes } = await prepareServiceRoutes({
            project,
            service: svc,
            runtimeName: runtime.name,
            routeContext,
            logger,
          });
          await mapConcurrent(staticRoutes, 4, async (route) => {
            const routeKey = route.hostname.toLowerCase();
            if (seenRouteDomains.has(routeKey)) return;
            seenRouteDomains.add(routeKey);
            try {
              await withDeploymentProgress(logger, `route configuration for ${route.hostname}`, () => registerProjectRoute(project, routeContext.routing!, {
                domain: route.hostname,
                staticRoot,
                tls: true,
                terminatesTlsLocally: hostTerminatesTlsLocally(
                  route.hostname,
                  routeContext.domainByHostname.get(routeKey),
                ),
                // registerRoute REPLACES the vhost, so omitting these would not leave the
                // project's vercel.json rules alone — it would delete whatever a live
                // re-apply installed. This is also the only place a plain static deploy
                // ever gets cleanUrls/trailingSlash, so without it the flags never applied.
                ...routingFields,
                ...(routeContext.proxy ? { proxy: routeContext.proxy } : {}),
              }));
            } catch (err) {
              observeCaughtError(err, "platform/engine/modules/deployments/compose/deploy.service");
              composeRouteWarnings.push(
                `${route.hostname}: ${err instanceof Error ? err.message : "route registration failed"}`,
              );
              // No vhost → nothing for ACME to answer the challenge on. Attempting a
              // cert here would burn a guaranteed-failed Let's Encrypt attempt.
              return;
            }
            // Past the register: this route really is on the edge, so the TLS audit
            // and the output audit may both ask about it.
            registeredRoutes.push(route);
            routedHostnames.add(route.hostname);
            staticAuditRoutes.push({
              targetPath: route.targetPath ?? "/",
              hostname: route.hostname,
              isPrimary: route.isPrimary,
            });

            // SSL parity with a PROXIED service. A proxied route goes through
            // `registerResolvedRoutes`, which owns the `provisionSsl` step; this
            // branch calls `registerRoute` directly, so it owned no SSL step at all —
            // a static compose sub-app on a custom domain got a vhost and never a
            // certificate, on this deploy or any later one.
            //
            // Same contract as the proxied path: the HTTP route is already on disk and
            // is what answers the ACME challenge, so a failed cert is a follow-up (the
            // tracked provider records it as Action Required), never a failed deploy.
            // Kept OUT of the try above so a cert failure can never be reported as a
            // route-registration failure.
            if (route.provisionSsl) {
              logger.log(`Checking SSL for ${route.hostname}...\n`, "info", {
                serviceName: svc.name,
              });
              await withDeploymentProgress(logger, `TLS verification or issuance for ${route.hostname}`, () => routeContext!.trackedSsl.provisionCert(route.hostname)).catch((err) => {
                observeCaughtError(err, "platform/engine/modules/deployments/compose/deploy.service");
                logger.log(
                  `SSL provisioning failed for ${route.hostname} (route is up on HTTP, retry from ` +
                    `the Domains tab): ${safeErrorMessage(err)}\n`,
                  "warn",
                  { serviceName: svc.name },
                );
              });
            }
          });
        }

        // UPSERT, not insert: scoped/reused deployment flows can already have a row
        // for this (deployment, service) pair. Static services with a canonical
        // prior release are carried above; a service that reaches this branch owns
        // the newly promoted release and must replace any placeholder row safely.
        // The route-aware output audit — the one check a compose static sub-app never
        // had. The promote above proves the release root is non-empty; this proves
        // each ROUTED path actually serves, from the edge's own vantage point and
        // (when a hostname is routed) with a real HTTP request. Advisory, exactly as
        // on the single-app path: `composeRouteWarnings` already flows into
        // `routeWarnings` → `deployWarning` + `edgeUnsynced`, so a finding surfaces as
        // "Action Required" with no new meta key, and never fails the deploy.
        if (routeContext?.routing) {
          const findings = await auditStaticOutput(
            // No runtime fallback: `runtime` here is the compose DockerRuntime and a
            // static sub-app owns no container, so `inContainerExecutor` has nothing
            // to enter. The edge is the only vantage point that exists for these
            // files, and an absent one correctly yields "no signal".
            { routing: routeContext.routing, containerId: null },
            staticOutputTargets(staticRoot, staticAuditRoutes),
            logger,
          );
          for (const finding of findings.filter(outputFindingIsBroken)) {
            composeRouteWarnings.push(`${svc.name} ${describeOutputFinding(finding)}`);
          }
        }

        // `imageRef` is the PROMOTED release dir, not the staging dir the builder
        // wrote. It is the only handle anything downstream has on this sub-app's
        // files: project teardown classifies it as an artifact and removes it
        // (issue #640), and the per-deployment cleanup reclaims it — under keep-set
        // protection — when this release is superseded and pruned.
        await repos.service.upsertServiceDeployment({
          deploymentId: dep.id,
          serviceId: svc.id,
          serviceName: svc.name,
          status: "success",
          imageRef: staticRoot,
        });
        results.push({
          serviceId: svc.id,
          serviceName: svc.name,
          status: "running",
          staticRoot,
        });
        successful += 1;
        sessionManager.broadcastServiceStatus(dep.id, {
          serviceName: svc.name,
          serviceId: svc.id,
          status: "running",
        });
        return;
      }

      logger.log(`Deploying service "${svc.name}" (${image})...\n`, "info", {
        serviceName: svc.name,
      });
      // Past every skip path: this service's container is about to be replaced
      // (deployServiceWorkload removes the same-named one first), so any dependent
      // sharing its namespace must be recreated rather than carried.
      recreatedServiceNames.add(svc.name);

      // Broadcast per-service "deploying" status to SSE subscribers
      sessionManager.broadcastServiceStatus(dep.id, {
        serviceName: svc.name,
        serviceId: svc.id,
        status: "deploying",
      });

      // Warn-and-drop: advanced compose keys this runtime can't honor (e.g. cloud
      // has no Docker healthcheck). Never fails the deploy — the service still
      // runs, just without the unsupported extras.
      const droppedAdvancedKeys = (
        Object.keys(svc.advanced ?? {}) as (keyof ComposeAdvanced)[]
      ).filter((key) => runtime.unsupportedComposeKeys.has(key));
      if (droppedAdvancedKeys.length > 0) {
        logger.log(
          `Service "${svc.name}": the ${runtime.name} runtime does not support ${droppedAdvancedKeys.join(", ")} — ignoring.\n`,
          "warn",
          { serviceName: svc.name },
        );
      }

      // Shared namespaces, resolved against what this deployment actually produced.
      // Skipped entirely on a runtime that can't honor them — the warn-and-drop above
      // already told the operator, and resolving a reference we're about to discard
      // would only manufacture a failure (a "provider has no container" error on
      // cloud, where no container exists by design).
      const namespacesUnsupported =
        runtime.unsupportedComposeKeys.has("networkMode") ||
        runtime.unsupportedComposeKeys.has("pidMode");
      const resolvedNamespaces = namespacesUnsupported
        ? {}
        : resolveServiceNamespaces(svc, containerIdByServiceName, stackServiceNames);
      if (resolvedNamespaces.error) {
        // A namespace it can't get is fatal for THIS service, not the stack: same
        // shape as a blocked dependency, so dependents of this one are held back too.
        const message = resolvedNamespaces.error;
        logger.log(`Service "${svc.name}" skipped: ${message}\n`, "warn", {
          serviceName: svc.name,
        });
        sessionManager.broadcastServiceStatus(dep.id, {
          serviceName: svc.name,
          serviceId: svc.id,
          status: "failed",
          error: message,
        });
        await repos.service.markServiceDeploymentFailed({
          deploymentId: dep.id,
          serviceId: svc.id,
          serviceName: svc.name,
          imageRef: image ?? null,
          errorMessage: message,
        });
        results.push({
          serviceId: svc.id,
          serviceName: svc.name,
          status: "failed",
          error: message,
        });
        unavailableServiceNames.add(svc.name);
        return;
      }
      // Its ports and domains are inert the moment it has no endpoint of its own —
      // whether because another container owns the interfaces or because there are
      // none (`network_mode: none`). Traffic has to be published and routed on the
      // PROVIDER. Derived from the RESOLVED mode, the same value the runtime keys its
      // own suppression on, so the two can't disagree about which services are
      // routable (see ownsNetworkEndpoint).
      const hasNoRoutableAddress = !ownsNetworkEndpoint(resolvedNamespaces.namespaces?.network);

      const serviceResources = resolveServiceResources(svc, opts?.resources);
      const serviceRuntimeConfig = createServiceRuntimeConfig({
        project,
        dep,
        runtime,
        service: svc,
        image: preparedImages.get(svc.id)?.deploymentRef ?? image,
        environment: mergedEnv,
        resources: serviceResources,
        namespaces: resolvedNamespaces.namespaces,
        forcePullImages: opts?.forcePullImages,
        imageAlreadyPrepared:
          preparedImages.has(svc.id) ||
          isPreparedLocalImage(svc, image, opts?.preparedLocalImages),
      });

      // Generated app config is host state and must exist before Docker receives
      // the corresponding bind. Explicit cohorts validated and write-probed every
      // selected file above; the stable path is replaced atomically only when this
      // service is about to be activated, so the old container keeps its old inode.
      const generatedConfigFiles = resolveGeneratedConfigFiles(svc);
      if (generatedConfigFiles.length > 0 && runtime.supports("serviceConfigFiles")) {
        serviceRuntimeConfig.advanced = {
          ...serviceRuntimeConfig.advanced,
          files: generatedConfigFiles.map((file) => ({path: file.containerPath, content: file.content})),
        };
      } else if (generatedConfigFiles.length > 0) {
        const generatedConfigBinds = await withGeneratedConfigWriter(svc, async (writer) => {
          const binds: string[] = [];
          for (const file of generatedConfigFiles) {
            throwIfDeploymentCancelled(opts?.signal);
            await writeAppConfigFile(
              writer,
              file.hostPath,
              file.content,
              svc.name,
              file.containerPath,
              { privateDirectory: appConfigHostServiceRoot(project.id, svc.name, project.workspaceId) },
            );
            binds.push(`${file.hostPath}:${file.containerPath}:ro`);
          }
          return binds;
        });
        serviceRuntimeConfig.volumes = [...serviceRuntimeConfig.volumes, ...generatedConfigBinds];
        logger.log(
          `Service "${svc.name}": mounted ${generatedConfigFiles.length} generated config file(s).\n`,
          "info",
          { serviceName: svc.name },
        );
      }

      const serviceDeployConfig = createServiceDeployConfig({
        project,
        dep,
        service: svc,
        image: preparedImages.get(svc.id)?.deploymentRef ?? image,
        environment: mergedEnv,
        resources: serviceResources,
        buildSessionId: opts?.buildSessionId,
      });
      // Route PREPARATION is skipped outright for a service with no address, not just
      // route registration: prepareServiceRoutes creates and force-activates the
      // domain rows, so filtering afterwards left an active domain in the Domains tab
      // with no vhost behind it — exactly the dishonest state the suppression exists
      // to avoid. The operator setting a domain here isn't a mistake to punish; it
      // just belongs on the service that owns the interfaces, and the log says so.
      if (hasNoRoutableAddress) {
        const providers = composeNamespaceDependencies(svc.advanced as ComposeAdvanced | null);
        const where =
          providers.length > 0
            ? `shares ${providers.join(", ")}'s network namespace`
            : "has no network of its own";
        logger.log(
          `Service "${svc.name}" ${where}, so it has no address to route to — skipping its ` +
            `domains and its published ports. Move them to the service it shares.\n`,
          "warn",
          { serviceName: svc.name },
        );
      }
      const { routes: preparedRoutes, warnings: routeClaimWarnings } = hasNoRoutableAddress
        ? { routes: [] as Awaited<ReturnType<typeof prepareServiceRoutes>>["routes"], warnings: [] }
        : await prepareServiceRoutes({
            project,
            service: svc,
            runtimeName: runtime.name,
            routeContext,
            logger,
          });
      composeRouteWarnings.push(...routeClaimWarnings);
      // Drop hostnames already claimed earlier in this deployment (two services
      // can't share a domain).
      const routes = preparedRoutes.filter((route) => {
        const routeKey = route.hostname.toLowerCase();
        if (seenRouteDomains.has(routeKey)) {
          logger.log(
            `Skipping route for service "${svc.name}" - ${route.hostname} is already assigned in this deployment.\n`,
            "warn",
            { serviceName: svc.name },
          );
          return false;
        }
        seenRouteDomains.add(routeKey);
        return true;
      });
      // Self-hosted proxy routes need a container port (cloud handles exposure via
      // the runtime config). The pipeline fans out one upstream per distinct port.
      const proxyRoutes =
        !cloudHosted ? routes.filter((route) => route.targetPort !== undefined) : [];
      serviceRuntimeConfig.routedPorts = proxyRoutes.map((route) => route.targetPort!);
      if (cloudHosted) {
        serviceRuntimeConfig.cloudEndpoints = routes
          .filter((route) => route.targetPort !== undefined)
          .map((route) => ({ hostname: route.hostname, port: route.targetPort!, custom: !route.isCloud }));
        serviceRuntimeConfig.cloudProxyPorts = hasNoRoutableAddress
          ? [] : [...(hostLoopbackRoutePortDemands.get(svc.id) ?? [])];
      }
      if (!cloudHosted && routes.length > 0 && proxyRoutes.length === 0) {
        logger.log(
          `Skipping routes for service "${svc.name}" - no routable port configured.\n`,
          "warn",
          { serviceName: svc.name },
        );
      }

      // loopback-port routing (compose parity, mirrors single-app): republish EVERY
      // routed container port on its OWN `127.0.0.1:<pinnedHostPort>` so the edge
      // reaches each on loopback and none is network-exposed. We OWN the pinned
      // ports (reuse the carried one for the primary, else allocate avoiding this
      // deploy's picks), so each route resolves deterministically — no reading it
      // back from the daemon's ambiguous first-binding. Port-only TCP bindings the
      // user declared for direct access get their own pinned loopback port too, so
      // Docker never draws them from the ephemeral range; other declared bindings
      // are preserved. Cloud handles exposure itself;
      // bare/no-executor can't publish → skip (route falls back to container-IP).
      //
      // ONE HOST PORT PER ROUTED PORT, not one per service: a service can carry
      // several routes (minio's console + `s3` API, convex's API + `http`), and
      // pinning only `proxyRoutes[0]` while `resolveTargetUrl` returned that single
      // port for every route made each extra subdomain silently proxy to the FIRST
      // route's port. minio's s3 host served the console; convex's http host served
      // the 3210 API. Every mapping is now claimed and persisted, so stopped
      // secondary routes are just as durable as the primary.
      const routedContainerPorts = [
        ...new Set(
          [
            ...proxyRoutes.map((route) => route.targetPort),
            ...(hostLoopbackRoutePortDemands.get(svc.id) ?? []),
          ].filter((port): port is number => typeof port === "number" && port > 0),
        ),
      ];
      const primaryRoutedPort = routedContainerPorts[0];
      const preparedHostPorts = await prepareServiceHostPorts(
        svc,
        routedContainerPorts,
        hasNoRoutableAddress,
      );
      /** routed container port → the loopback host port WE pinned for it. */
      const pinnedHostPortByContainerPort = preparedHostPorts.pinnedByContainerPort;
      const serviceHostPortAllocations = preparedHostPorts.allocations;
      const servicePinnedHostPort =
        primaryRoutedPort === undefined
          ? undefined
          : pinnedHostPortByContainerPort.get(primaryRoutedPort);
      if (pinnedHostPortByContainerPort.size > 0) {
        serviceRuntimeConfig.ports = withLoopbackPublishAll(
          serviceRuntimeConfig.ports,
          pinnedHostPortByContainerPort,
        );
      }

      let deployedContainerId: string | undefined;
      let runtimeStartedAtMs: number | undefined;
      let deployedContainerCleaned = false;
      // Kept outside the try so a connection loss after Docker returned can still
      // persist every binding reported before the transport disappeared.
      let serviceResult: MultiServiceDeployResult | undefined;
      let pipelineReachedReady = false;
      let runtimeReadyReleased = false;
      try {
        // Ownership transfers from the outer exact-cohort cleanup to this
        // service only once its own failure handler is active.
        pendingPreparedHostPortServiceIds.delete(svc.id);
        const previous = previousByServiceId.get(svc.id);
        serviceRuntimeConfig.previousContainerId = previous?.containerId ?? undefined;
        // The first overlap scope is one independently replaceable service.
        // Larger cohorts retain their established stop/start and stack-readiness
        // ordering instead of assuming dependent services are already available.
        const singleTarget = ordered.length === 1 || (opts?.targetServiceIds?.size === 1 &&
          opts.targetServiceIds.has(svc.id) && ordered.every(other => other.id === svc.id ||
            (carriedContainerInfoById.get(previousByServiceId.get(other.id)?.containerId ?? "")?.status === "running" &&
              !composeNamespaceDependencies(other.advanced as ComposeAdvanced | null).includes(svc.name))));
        const canStage = runtime instanceof DockerRuntime && !cloudHosted && !usesHostLoopback &&
          !opts?.strictScope && singleTarget && previous?.containerId && !cutover.pending &&
          opts?.hostPortTarget && opts.executor;
        let plan = canStage ? await runtime.prepareServiceCutover(group, serviceRuntimeConfig, {
          executor: opts?.executor,
          onLog: entry => logger.callback({ ...entry, serviceName: svc.name }),
        }) : null;
        if (plan) {
          // A carried row may belong to a newer release whose pending port edits
          // were never applied. The actual container's label identifies the only
          // snapshot authoritative for restoring its upstreams.
          try {
            const owner = plan.previousDeploymentId
              ? await findProjectDeployment(project, plan.previousDeploymentId)
              : undefined;
            const routePorts = routeContext ? collectComposeRoutePortDemands({
              project, services: enabled, domainRows: [...domainByHostname.values()],
              previousRows: previousServiceDeps, runtimeName: runtime.name,
              usesManagedRouting: routeContext.usesManagedRouting,
            }).get(svc.id) : undefined;
            const requiredPorts = [...new Set([
              ...(serviceRuntimeConfig.publicPort ? [serviceRuntimeConfig.publicPort] : []),
              ...routedContainerPorts, ...(routePorts ?? []),
            ])];
            if (!owner || !hasRestorableServicePorts(owner.meta, svc.name, requiredPorts)) plan = null;
          } catch (error) {
            observeCaughtError(error, "platform/engine/modules/deployments/compose/deploy.service");
            plan = null;
          }
          if (!plan) logger.log(`Keeping normal service replacement for "${svc.name}": the outgoing container's routing ports cannot be verified from its saved deployment.\n`, "info");
        }
        if (!plan && previous?.containerId && runtime instanceof DockerRuntime && !cloudHosted && !usesHostLoopback && !singleTarget) {
          logger.log(`Keeping normal service replacement for "${svc.name}": overlap requires one independent target.\n`, "info");
        }
        const serviceLogger = createServicePipelineLogger(logger, svc.name, svc.id);
        const routeDomains = toRoutedDomainInputs(proxyRoutes, domainByHostname);
        const replicaCutover = runtime instanceof DockerRuntime && runtime.supports("replicas") &&
          ((serviceRuntimeConfig.replicas ?? 1) > 1 || (previous?.containerId && isDockerReplicaRef(previous.containerId)));
        const deployEnv: DeployEnvironment = {
          onRuntimeReady: (containerId) => {
            containerIdByServiceName.set(svc.name, containerId);
            runtimeReadyReleased = true;
            runtimeReady();
          },
          preflight: async () => {
            await runtime.prepareServiceWorkload?.(serviceRuntimeConfig);
            if (runtime instanceof DockerRuntime) await runtime.prepareServiceVolumes(serviceRuntimeConfig);
          },
          ...(runtime.supports("retainedServiceCutover") || replicaCutover ? {
            canOverlap: false,
            deactivateRetaining: (id: string) => runtime.stop(id),
            reactivatePrevious: (id: string) => runtime.start(id),
            retireRetainedPrevious: (id: string) => runtime.destroy(id),
            stopActivated: (id: string) => runtime.stop(id),
          } : {}),
          activate: async (_cfg, onLog) => {
            opts?.onArtifactActivationStart?.(svc.id);
            const result = await runtime.deployServiceWorkload(
              group,
              plan?.config ?? serviceRuntimeConfig,
              (entry: LogEntry) =>
                onLog({
                  ...entry,
                  serviceName: entry.serviceName ?? svc.name,
                }),
            );
            deployedContainerId = result.containerId;
            runtimeStartedAtMs = Date.now();
            serviceResult = result;
            if (plan) {
              const pending: PendingServiceCutover = {
                plan, serviceId: svc.id, serviceName: svc.name, containerId: result.containerId,
                published: false, preserveCandidate: false,
                recover: async () => {
                  if (pending.recovered !== undefined) return pending.recovered;
                  if (!pending.published) return (pending.recovered = true);
                  try {
                    await restoreProjectRouting(project, opts?.executor, true);
                    pending.recovered = true;
                    pending.preserveCandidate = false;
                  } catch (error) {
                    observeCaughtError(error, "platform/engine/modules/deployments/compose/deploy.service");
                    pending.preserveCandidate = true;
                    pending.recovered = false;
                    logger.log(`Could not fully restore routing for "${svc.name}"; both containers were preserved: ${safeErrorMessage(error)}\n`, "warn");
                    await repos.service.upsertServiceDeployment({ deploymentId: dep.id, serviceId: svc.id,
                      serviceName: svc.name, containerId: result.containerId, status: "failed", imageRef: image,
                      ip: serviceResult?.ip ?? result.ip ?? null,
                      errorMessage: `Routing recovery incomplete: ${safeErrorMessage(error)}` }).catch(recordError => {
                        observeCaughtError(recordError, "platform/engine/modules/deployments/compose/deploy.service");
                        logger.log(`Could not record the preserved candidate: ${safeErrorMessage(recordError)}\n`, "warn");
                      });
                  }
                  return pending.recovered;
                },
              };
              cutover.pending = pending;
            }
            if (result.routeWarnings?.length) composeRouteWarnings.push(...result.routeWarnings);
            return { containerId: result.containerId };
          },
          canOverlap: Boolean(plan),
          // Retirement is deferred until project-level/composite routes and
          // stack verification have also finished, beyond this service pipeline.
          deactivate: containerId => plan ? Promise.resolve() : runtime.destroy(containerId),
          healthCheck: plan ? async (containerId) => {
            const probe = resolveReadinessGate((svc.advanced as ComposeAdvanced | null)?.readiness ?? project.readiness).probe;
            const verdict = await probeDeployedReadiness({ runtime, containerId,
              primaryPort: serviceRuntimeConfig.publicPort!, probe,
              targetExecutor: opts?.executor ?? null,
              log: (message, level) => logger.log(message, level, { serviceName: svc.name }),
              subject: `"${svc.name}"`,
            });
            if (verdict.failure || verdict.skipped) throw new Error(verdict.failure ?? verdict.skipped);
            const sample = await runtime.sampleStability?.(containerId);
            if (!sample || sample.state !== "running" || sample.restartCount !== 0 || sample.oomKilled ||
              sample.health === "starting" || sample.health === "unhealthy") {
              throw new Error(`The replacement for "${svc.name}" did not pass startup verification.`);
            }
            throwIfDeploymentCancelled(opts?.signal);
            const published = await plan.publish(containerId);
            if (serviceResult) serviceResult.ip = published.ip;
            cutover.pending!.published = true;
          } : undefined,
          resolveTargetUrl:
            proxyRoutes.length > 0
              ? async (containerId, port) => {
                  const sameSvc = serviceResult?.containerId === containerId;
                  // Prefer the port WE pinned+published for THIS container port
                  // (deterministic); fall back to the port the deploy result
                  // reported. That fallback is a single scalar read off the daemon,
                  // so it is only meaningful for the primary route — applying it to
                  // a secondary port is the collapse this map exists to prevent.
                  const hostPort = upstreamHostPortFor({
                    port,
                    pinned: pinnedHostPortByContainerPort,
                    primaryPort: primaryRoutedPort,
                    resultHostPort: serviceResult?.hostPort,
                    sameService: sameSvc,
                  });
                  // The effective topology, not only the stored preference, decides
                  // whether to dial the reserved publish or the container IP.
                  const targetUrl =
                    usesHostLoopback && hostPort
                      ? buildUpstreamUrl({
                          strategy: upstreamStrategy,
                          hostPort,
                          containerPort: port,
                        })
                      : buildUpstreamUrl({
                          strategy: upstreamStrategy,
                          ip: sameSvc
                            ? serviceResult?.ip
                            : await runtime.getContainerIp(containerId),
                          hostPort,
                          containerPort: port,
                        });
                  await reserveResolvedLoopbackRoutes({
                    target: hostPortTarget,
                    projectId: project.id,
                    runtime,
                    routes: [{ targetUrl, serviceId: svc.id, containerId, containerPort: port }],
                  });
                  return targetUrl;
                }
              : undefined,
        };

        const deployResult = await runDeployPipeline(
          deployEnv,
          {
            config: serviceDeployConfig,
            previousContainerId: previous?.containerId ?? undefined,
            domains: routeDomains,
            routing: routeDomains.length
              ? createProjectRouteRegistrar(project, routeContext?.routing, hostname => routedHostnames.add(hostname))
              : undefined,
            ssl: routeDomains.length ? routeContext?.trackedSsl : undefined,
            routeOptions: routeDomains.length ? routeContext?.routeOptions : undefined,
            signal: opts?.signal,
            keepProvisionedOnCancel: deploymentCancellationKeepsProvisioned(opts?.signal),
          },
          serviceLogger,
        );

        // A cancelled service pipeline is terminal for the parent deployment.
        // Do not let it fall through the success bookkeeping below (which would
        // upsert an empty container and mark the service running).
        if (deployResult.status === "cancelled") {
          throw new Error("Deployment cancelled");
        }

        // Best-effort routes: a per-domain registration failure is collected, not
        // fatal — the service container is up. Feeds the action-required signal.
        if (deployResult.routeWarnings?.length) {
          composeRouteWarnings.push(...deployResult.routeWarnings);
        }

        // Recorded as attempted ONLY now. `registerResolvedRoutes` runs inside the
        // pipeline, after activate + the health gate — so a service that fails the
        // health gate throws below with `routeWarnings` UNSET and no vhost written.
        // Pushing before the call meant the TLS audit saw that hostname as routed and
        // reported "routed but no HTTPS" for a domain that was never routed at all,
        // with no route warning for the audit's exclusion to subtract.
        if (deployResult.status !== "failed") {
          registeredRoutes.push(...proxyRoutes);
        }

        if (deployResult.status === "failed") {
          if (cutover.pending && cutover.pending.containerId === deployedContainerId && cutover.pending.published) {
            cutover.pending.preserveCandidate = true;
          }
          // A CONNECTION-LOSS failure means the container STARTED but a post-start
          // step (health / route) couldn't reach the host (e.g. a stale-connection
          // "Channel open failure" during route registration). Keep it running —
          // the catch below marks it `indeterminate` so the deploy RECONCILES
          // instead of hard-failing and destroying a healthy container. Only a
          // genuine failure destroys the container here.
          if (deployedContainerId && !runtimeReadyReleased && !isConnectionLoss(deployResult.error) && !cutover.pending?.preserveCandidate) {
            try {
              await runtime.destroy(deployedContainerId);
              deployedContainerCleaned = true;
              if (cutover.pending && cutover.pending.containerId === deployedContainerId) cutover.pending.cleaned = true;
            } catch (destroyErr) {
              observeCaughtError(destroyErr, "platform/engine/modules/deployments/compose/deploy.service");
              const destroyMessage =
                destroyErr instanceof Error ? destroyErr.message : "Unknown error";
              logger.log(
                `Warning: failed to clean up "${svc.name}" after deploy failure: ${destroyMessage}\n`,
                "warn",
                {
                  serviceName: svc.name,
                },
              );
            }
          }
          throw new Error(deployResult.error ?? `Failed to deploy service "${svc.name}"`);
        }
        pipelineReachedReady = true;

        const result = serviceResult ?? {
          containerId: deployResult.containerId!,
          status: "running",
        };
        // The pinned loopback port we published+routed wins over whatever docker
        // happened to report first, so the persisted value matches the live route
        // and the next redeploy reuses the same target.
        const persistedHostPort = servicePinnedHostPort ?? result.hostPort ?? null;
        const persistedHostPorts: Record<number, number> = {
          ...(serviceResult?.hostPortByContainerPort ?? {}),
          ...Object.fromEntries(pinnedHostPortByContainerPort),
        };

        // UPSERT, never a plain insert — a row for this (deployment, service) pair may
        // already exist by the time we get here, from either of two writers:
        //   • strictScope reuses the ACTIVE deployment id, which can already carry one;
        //   • a scoped deploy pre-creates a `skipped` row for every UNTARGETED service
        //     (service-checks.ts), and an untargeted service still reaches this create site
        //     when its container turned out to be gone and the carry above revived it.
        // A plain insert there violated UNIQUE(deploymentId, serviceId) and threw out of
        // this function, failing the whole deploy on its own bookkeeping (#585). Passing the
        // full runtime picture is what makes the full-row upsert the right writer here.
        await repos.service.upsertServiceDeployment({
          deploymentId: dep.id,
          serviceId: svc.id,
          serviceName: svc.name,
          containerId: result.containerId,
          allocatedResources: serviceResources ? { containerId: result.containerId,
            cpuCores: serviceResources.cpuCores, memoryMb: serviceResources.memoryMb } : null,
          status: "success",
          imageRef: image,
          imageDigest: preparedImages.has(svc.id)
            ? preparedImages.get(svc.id)!.registryDigest ?? null
            : result.imageDigest ?? null,
          hostPort: persistedHostPort,
          hostPorts: Object.keys(persistedHostPorts).length > 0 ? persistedHostPorts : null,
          ip: result.ip ?? null,
        });

        results.push({
          serviceId: svc.id,
          serviceName: svc.name,
          containerId: result.containerId,
          status: result.status,
          ip: result.ip,
          hostPort: persistedHostPort ?? undefined,
          // The per-port map the runtime reported, UNIONED with the pins this pass
          // published — the pins are what the vhosts dial, and they are the answer for
          // any port docker had not bound yet when it was inspected.
          ...(Object.keys(persistedHostPorts).length > 0
            ? { hostPortByContainerPort: persistedHostPorts }
            : {}),
        });
        // Now resolvable as a namespace provider for the services after it. Set only
        // on success: a dependent must never be pointed at a container that failed.
        if (result.containerId) containerIdByServiceName.set(svc.name, result.containerId);
        successful += 1;
        if (result.containerId) {
          stabilityTargets.push({
            serviceId: svc.id,
            serviceName: svc.name,
            containerId: result.containerId,
            startedAtMs: runtimeStartedAtMs,
          });
          // Effective gate for THIS service: its own `advanced.readiness` when it
          // declares one, else the project's. Captured here because `svc.advanced` is
          // in hand; the watch itself runs after the whole stack is up.
          readinessByServiceId.set(
            svc.id,
            resolveReadinessGate(
              (svc.advanced as ComposeAdvanced | null)?.readiness ?? project.readiness,
              { runtime, cloudHosted },
            ),
          );
        }

        // Broadcast per-service "running" status to SSE subscribers
        sessionManager.broadcastServiceStatus(dep.id, {
          serviceName: svc.name,
          serviceId: svc.id,
          status: "running",
          containerId: result.containerId,
          hostPort: persistedHostPort ?? undefined,
        });

        // "Started" — not yet "stayed up". The stabilization watch after the loop
        // is what can still demote this to failed.
        logger.log(`Service "${svc.name}" started.\n`, "info", {
          serviceName: svc.name,
        });

        // Advisory: confirm an exposed service is actually listening on its public
        // port. Only COLLECTED here — the probes run together after the loop, since
        // each one can wait up to PORT_AUDIT_TIMEOUT_MS for a port that will never
        // come up, and probing them one-at-a-time inside the loop made a stack of N
        // wrong-port services cost N × that window on the deploy's critical path.
        const auditPort = resolveServicePublicPort(svc);
        if (auditPort !== undefined && result.containerId) {
          portAuditTargets.push({
            containerId: result.containerId,
            port: auditPort,
            serviceId: svc.id,
            serviceName: svc.name,
          });
        }

        // Release artifacts are reclaimed after the whole deployment settles by
        // the shared retention reconciler, including partial deployments.


        // Sync the managed edge proxy for EACH free .opsh.io route (a multi-port
        // service has several). Best-effort: the container is already running and
        // any custom domain is routed locally; the edge proxy only wires up the
        // free URL via Openship Cloud, so a failure here (403, slug taken,
        // unreachable) must not flip a healthy service to "failed".
        const managedRoutes = proxyRoutes.filter((r) => r.isCloud && r.managedSubdomain);
        let managedEdgeReady = true;
        if (routeContext?.usesManagedRouting && managedRoutes.length > 0) {
          for (const managedRoute of managedRoutes) {
            logger.log(`Syncing managed edge proxy for ${managedRoute.hostname}...\n`, "info", {
              serviceName: svc.name,
            });
            try {
              await ensureManagedEdgeProxy(
                routeContext.organizationId,
                managedRoute.managedSubdomain!,
                {
                  serverId: routeContext.serverId,
                },
              );
            } catch (edgeErr) {
              managedEdgeReady = false;
              observeCaughtError(edgeErr, "platform/engine/modules/deployments/compose/deploy.service");
              const edgeMessage = edgeErr instanceof Error ? edgeErr.message : "Unknown error";
              logger.log(
                `Warning: could not sync managed edge proxy for ${managedRoute.hostname}: ${edgeMessage}. ` +
                  `The service is live; this only affects the free ${managedRoute.hostname} URL.\n`,
                "warn",
                { serviceName: svc.name },
              );
            }
          }
        }

        if (!deployResult.routeWarnings?.length && managedEdgeReady) {
          for (const route of proxyRoutes) {
            // Composite/project routes are published later, after app setup.
            if (!project.compositeRoutes?.some(composite => composite.hostname === route.hostname))
              verificationUrls.add(`${route.tls ? "https" : "http"}://${route.hostname}`);
          }
        }
        const openableRoute = proxyRoutes.find((route) => !isWildcardHostname(route.hostname));
        const publicUrl = openableRoute
          ? `https://${openableRoute.hostname}`
          : cloudHosted ? resolveServicePublicUrl(project, svc) : undefined;
        const order = serviceOrder.get(svc.id)!;
        if (publicUrl && order < firstPublicUrlOrder) {
          firstPublicUrl = publicUrl;
          firstPublicUrlOrder = order;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : "Unknown error";
        if (cutover.pending && cutover.pending.containerId === deployedContainerId && cutover.pending.published) {
          cutover.pending.preserveCandidate = true;
        }

        // Cancellation belongs to the parent lifecycle. Stop processing this
        // service immediately instead of converting it into a failed service (or
        // an indeterminate reconcile) and carrying on with the remaining stack.
        if (opts?.signal?.aborted) {
          if (
            !deploymentCancellationKeepsProvisioned(opts.signal) &&
            deployedContainerId &&
            !deployedContainerCleaned && !cutover.pending?.preserveCandidate
          ) {
            await runtime.destroy(deployedContainerId).catch((diagnosticFailure) => {
              observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/compose/deploy.service");
            });
            deployedContainerCleaned = true;
            if (cutover.pending && cutover.pending.containerId === deployedContainerId) cutover.pending.cleaned = true;
          }
          if (hostPortTarget && serviceHostPortAllocations.length > 0) {
            if (!deployedContainerId) {
              // Activation never returned, so the pipeline could not have
              // resolved or registered a route for this reservation.
              await releaseNewPinnedHostPortClaims(
                hostPortTarget,
                serviceHostPortAllocations,
              ).catch((releaseError) =>
                { observeCaughtError(releaseError, "platform/engine/modules/deployments/compose/deploy.service"); return logger.log(
                  `Warning: failed to release unused host-port reservations for cancelled service "${svc.name}": ` +
                    `${safeErrorMessage(releaseError)}\n`,
                  "warn",
                  { serviceName: svc.name },
                ); },
              );
            } else {
              // Cancellation can be observed after route registration. Even if
              // workload cleanup succeeded, this frame cannot prove that the
              // edge no longer references the port, so retain the claim until
              // the next successful reconciliation.
              logger.log(
                `Host-port reservations for cancelled service "${svc.name}" were retained until the next successful reconciliation.\n`,
                "warn",
                { serviceName: svc.name },
              );
            }
          }
          throw err;
        }

        // INDETERMINATE: the container STARTED (we have its id) but a post-start
        // step (health / route) lost the connection. Do NOT destroy it — it may
        // be running fine — and do NOT mark it failed. Record `indeterminate` so
        // the deploy resolves to `reconciling`; reconciliation reads the true
        // remote state and settles it to ready/failed later.
        if ((isConnectionLoss(err) || runtimeReadyReleased) && deployedContainerId && !deployedContainerCleaned) {
          logger.log(
            runtimeReadyReleased && !isConnectionLoss(err)
              ? `Service "${svc.name}" — publication could not be confirmed; retaining its runtime for dependents and reconciliation: ${message}\n`
              : `Service "${svc.name}" — connection lost after container start; will verify on reconcile.\n`,
            "warn",
            { serviceName: svc.name },
          );
          // SSE has no "indeterminate" — keep it "deploying" (accurate: verifying).
          sessionManager.broadcastServiceStatus(dep.id, {
            serviceName: svc.name,
            serviceId: svc.id,
            status: "deploying",
          });
          // Upsert for the same reason as the success write above: this pair may already
          // carry a pre-created `skipped` row, and a unique violation here would replace an
          // unknown-but-probably-fine outcome with a hard deploy failure.
          const indeterminateHostPorts: Record<number, number> = {
            ...(serviceResult?.hostPortByContainerPort ?? {}),
            ...Object.fromEntries(pinnedHostPortByContainerPort),
          };
          const indeterminateHostPort = servicePinnedHostPort ?? serviceResult?.hostPort ?? null;
          await repos.service.upsertServiceDeployment({
            deploymentId: dep.id,
            serviceId: svc.id,
            serviceName: svc.name,
            containerId: deployedContainerId,
            allocatedResources: serviceResources ? { containerId: deployedContainerId,
              cpuCores: serviceResources.cpuCores, memoryMb: serviceResources.memoryMb } : null,
            status: "indeterminate",
            imageRef: image,
            hostPort: indeterminateHostPort,
            hostPorts:
              Object.keys(indeterminateHostPorts).length > 0 ? indeterminateHostPorts : null,
          });
          results.push({
            serviceId: svc.id,
            serviceName: svc.name,
            containerId: deployedContainerId,
            status: "indeterminate",
            hostPort: indeterminateHostPort ?? undefined,
            ...(Object.keys(indeterminateHostPorts).length > 0
              ? { hostPortByContainerPort: indeterminateHostPorts }
              : {}),
          });
          indeterminateServiceNames.add(svc.name);
        } else {
          if (deployedContainerId && !deployedContainerCleaned && !cutover.pending?.preserveCandidate) {
            try {
              await runtime.destroy(deployedContainerId);
              deployedContainerCleaned = true;
              if (cutover.pending && cutover.pending.containerId === deployedContainerId) cutover.pending.cleaned = true;
            } catch (destroyErr) {
              observeCaughtError(destroyErr, "platform/engine/modules/deployments/compose/deploy.service");
              hostPortClaimReapSafe = false;
              const destroyMessage =
                destroyErr instanceof Error ? destroyErr.message : "Unknown error";
              logger.log(
                `Warning: failed to clean up "${svc.name}" after deploy failure: ${destroyMessage}\n`,
                "warn",
                {
                  serviceName: svc.name,
                },
              );
            }
          }
          if (!pipelineReachedReady && hostPortTarget && serviceHostPortAllocations.length > 0) {
            if (!deployedContainerId) {
              // Activation never returned a workload id, so no route could have
              // been resolved or written. This is the one post-allocation failure
              // boundary where direct rollback is provably pre-route.
              await releaseNewPinnedHostPortClaims(
                hostPortTarget,
                serviceHostPortAllocations,
              ).catch((releaseError) =>
                { observeCaughtError(releaseError, "platform/engine/modules/deployments/compose/deploy.service"); return logger.log(
                  `Warning: failed to release unrouted host-port reservations for "${svc.name}": ` +
                    `${safeErrorMessage(releaseError)}\n`,
                  "warn",
                  { serviceName: svc.name },
                ); },
              );
            } else {
              // Once activation returned, retain the reservation even when the
              // best-effort destroy succeeded. A later full strict convergence
              // can prove the edge/workload transition; this catch block cannot.
              logger.log(
                `Host-port reservations for "${svc.name}" were retained until the next successful reconciliation.\n`,
                "warn",
                { serviceName: svc.name },
              );
            }
          }
          logger.log(`Service "${svc.name}" failed: ${message}\n`, "error", {
            serviceName: svc.name,
          });

          // Broadcast per-service "failed" status to SSE subscribers
          sessionManager.broadcastServiceStatus(dep.id, {
            serviceName: svc.name,
            serviceId: svc.id,
            status: "failed",
            error: message,
          });

          await repos.service.markServiceDeploymentFailed({
            deploymentId: dep.id,
            serviceId: svc.id,
            serviceName: svc.name,
            imageRef: image,
            errorMessage: message,
          });

          results.push({
            serviceId: svc.id,
            serviceName: svc.name,
            status: "failed",
            error: message,
          });
          unavailableServiceNames.add(svc.name);
        }
      }
    }
    });
    results.sort((a, b) => serviceOrder.get(a.serviceId)! - serviceOrder.get(b.serviceId)!);
  } finally {
    // Every exact-cohort plan must be consumed or released, including when an
    // unexpected throw escapes before the per-service activation catch (route
    // preparation, persistence, static promotion, or a future early branch).
    await releasePendingPreparedHostPorts();
  }

  // ── Advisory port audit, all services at once ──────────────────────────────
  // Concurrent + budget-capped, because this is the one post-start wait that is
  // NOT opt-in: it's how the dashboard learns to offer "is that the right port?",
  // so it stays on by default — but it must not be able to dominate a deploy.
  // Sequentially inside the loop, a stack whose services never bind cost one full
  // probe window EACH; concurrently the whole audit costs one window, and the
  // budget caps even that. Every probe is guaranteed non-throwing (auditPorts
  // resolves to `checked:false` rather than rejecting), so the only thing the race
  // can lose is the hint itself — never the deploy.
  if (portAuditTargets.length > 0) {
    const probes = Promise.all(
      portAuditTargets.map(async (target) => {
        const [pc] = await auditPorts(runtime, target.containerId, [target.port], logger);
        return pc ? { ...pc, serviceId: target.serviceId, serviceName: target.serviceName } : null;
      }),
    );
    const audited = await Promise.race([
      probes,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), PORT_AUDIT_BUDGET_MS)),
    ]);
    if (audited) {
      for (const pc of audited) if (pc) portChecks.push(pc);
    } else {
      logger.log(
        `Port check: skipped the "is that the right port?" hint for ` +
          `${portAuditTargets.length} service(s) — the probes didn't finish within ` +
          `${Math.round(PORT_AUDIT_BUDGET_MS / 1000)}s. The deploy is unaffected.\n`,
        "warn",
      );
    }
  }

  // ── Cross-project service links (internal / shared-network mode) ────────────
  // Attach this consumer's containers to each internally-linked source app's
  // `openship-<slug>` network so injected internal hosts resolve (see the shared
  // helper). Service links require successful networking before stabilization.
  await attachLinkedNetworks(project.id, runtime, (m, level) => logger.log(`${m}\n`, level), dep.id);

  // ── Stabilization: did the containers we just created STAY up? ───────────────
  // Up to here "success" meant docker accepted the create+start call, which a
  // container whose command dies instantly also does — and `restart: always`
  // then hides the crash behind a bounce loop that every status read shows as
  // "Up 1 second". So watch them for a window and demote what didn't hold.
  //
  // Runs HERE, after every container exists and the linked networks are
  // attached, for a reason: a service that waits on a peer (database still
  // running initdb) legitimately restarts a couple of times, and gating each
  // service inline as it was created would fail the deploy for a stack that
  // converges seconds later. Watching them together, after the stack is whole,
  // separates "bouncing hard" from "waited, then settled".
  // Docker and Cloud automatically verify every started container.
  // A confirmed startup crash fails the service. Once services are live,
  // a lost inspection channel is reported without destroying a healthy stack.
  const watched = stabilityTargets.filter(
    (t) => t.serviceId && readinessByServiceId.get(t.serviceId)?.stabilization.enabled,
  );
  const stabilityWarnings: string[] = [];
  if (!opts?.strictScope && successful > 0) {
    logger.step("deploy", "completed", "Services started");
    await beginDeploymentVerification(dep, logger, [...verificationUrls]);
  }

  /**
   * Turn vetoing post-start findings into failures: rows + SSE through
   * `recordUnstableServices`, then reconcile the in-memory result set the summary
   * below is computed from.
   *
   * Shared by both halves of the gate (the stabilization watch and the readiness
   * probe) so a veto means the identical thing either way — the second caller is
   * where a hand-copied version would have started drifting.
   */
  const demoteVetoedServices = async (findings: StabilityFinding[]): Promise<void> => {
    const demoted = await recordUnstableServices({
      deploymentId: dep.id,
      findings,
      logger,
    });
    for (const result of results) {
      const finding = result.serviceId ? demoted.get(result.serviceId) : undefined;
      if (!finding || result.status === "failed") continue;
      result.status = "failed";
      // `detail` (headline + log tail), not the headline alone: when every
      // service crash-loops this becomes the DEPLOYMENT's errorMessage, and the
      // whole point is that it answers "why" without an SSH session.
      result.error = finding.detail;
      successful = Math.max(0, successful - 1);
      unavailableServiceNames.add(finding.target.serviceName);
    }
  };
  if (watched.length > 0) {
    // One wall-clock window covers every container (verifyDeployedContainers
    // watches them concurrently), so take the longest any watched service asked
    // for rather than running the audit once per distinct window.
    const windowMs = Math.max(
      ...watched.map((t) => readinessByServiceId.get(t.serviceId!)!.stabilization.windowMs),
    );
    const findings = await verifyDeployedContainers(runtime, watched, logger, {
      windowMs,
      creditElapsed: !cloudHosted,
      onUnverified: (detail) => stabilityWarnings.push(detail),
    });
    for (const finding of findings) {
      if (finding.verdict.ok && finding.verdict.warning) {
        stabilityWarnings.push(`${finding.target.serviceName}: ${finding.verdict.warning}`);
      }
    }

    // Failure action is per service too: one service may veto the deploy while
    // another only warns.
    const vetoing = findings.filter(
      (f) =>
        !f.verdict.ok &&
        f.target.serviceId &&
        readinessByServiceId.get(f.target.serviceId)?.stabilization.onFailure === "fail",
    );
    for (const finding of findings.filter((f) => !f.verdict.ok && !vetoing.includes(f))) {
      // "warn": say what didn't hold, but leave the service's deploy result alone
      // so the stack stays up. Opting into the watch to get the signal must not
      // also opt into a veto.
      stabilityWarnings.push(`${finding.target.serviceName}: ${finding.verdict.reason}`);
    }

    if (vetoing.length > 0) await demoteVetoedServices(vetoing);
  }

  // ── Readiness PROBE, per service ─────────────────────────────────────────────
  // The other half of the same opt-in gate, and it was missing entirely: this path
  // read `stabilization` and `onFailure` out of `readinessByServiceId` and never
  // looked at `probe`, so a compose project that set `readiness: { enabled: true,
  // path: "/ready" }` got a silent no-op while the identical config on a single-app
  // project was enforced. Found alongside GH-583.
  //
  // After the stabilization watch, for the same reason that runs after the whole
  // stack is up: a service that depends on a sibling isn't expected to answer until
  // the sibling exists, and probing inline as each container was created would fail
  // a stack that converges seconds later.
  const probed = stabilityTargets.filter(
    (t) => t.serviceId && readinessByServiceId.get(t.serviceId)?.probe.enabled,
  );
  if (probed.length > 0) {
    // Concurrently: these are independent waits on a timeout each, so running them
    // in sequence would make a 3-service stack wait 3 × the window it asked for.
    const verdicts = await Promise.all(
      probed.map(async (target) => {
        const gate = readinessByServiceId.get(target.serviceId!)!;
        const svc = enabled.find((s) => s.id === target.serviceId);
        // The service's OWN port — `resolveReadinessTarget` maps it to whatever the
        // container actually published. An explicit `readiness.port` wins; otherwise
        // the row's exposed/first port.
        const primaryPort = gate.probe.port ?? (svc ? resolveServicePort(svc) : null);
        if (!primaryPort) {
          // Nothing to dial and nothing declared to dial: report it through the same
          // "couldn't ask" channel a refused forward uses, so it warns instead of
          // failing a service whose config simply names no port.
          return {
            target,
            gate,
            verdict: {
              failure: null,
              skipped:
                "this service declares no port, and its health check does not name one, " +
                "so there is no address to dial.",
            },
          };
        }
        const verdict = await probeDeployedReadiness({
          runtime,
          containerId: target.containerId,
          primaryPort,
          probe: gate.probe,
          targetExecutor: opts?.executor ?? null,
          log: (message, level) => logger.log(message, level, { serviceName: target.serviceName }),
          subject: `"${target.serviceName}"`,
        });
        return { target, gate, verdict };
      }),
    );

    const probeVetoes: StabilityFinding[] = [];
    for (const { target, gate, verdict } of verdicts) {
      if (verdict.skipped) {
        // Could not ASK. Never a veto — see probeDeployedReadiness.
        logger.log(
          `Health check SKIPPED for "${target.serviceName}": ${verdict.skipped} ` +
            `The service is left live and unverified.\n`,
          "warn",
          { serviceName: target.serviceName },
        );
        continue;
      }
      if (!verdict.failure) continue;
      if (gate.onFailure !== "fail") {
        stabilityWarnings.push(`${target.serviceName}: ${verdict.failure}`);
        continue;
      }
      // Reusing the stabilization recorder: despite the name it is the generic
      // "this service failed a post-start check" writer (failure row + SSE), and a
      // probe failure is exactly that. `summary` is the headline, `detail` becomes
      // the deployment's errorMessage when nothing came up.
      probeVetoes.push({
        target,
        // `unhealthy` out of the StabilityStatus vocabulary, and it is the accurate
        // one: the container is up, it just isn't answering. Not `exited`/`dead`
        // (it's running) and not `missing` (we found it).
        verdict: { status: "unhealthy", ok: false, reason: verdict.failure },
        summary: `Health check failed for "${target.serviceName}"`,
        detail: verdict.failure,
      });
    }
    if (probeVetoes.length > 0) await demoteVetoedServices(probeVetoes);
  }

  // Services phase closes here (before app-setup) so the stepper never marks
  // services done AFTER setup ran. successful===0 ⇒ nothing came up ⇒ failed.
  sessionManager.broadcastInstallPhase(dep.id, {
    id: "services",
    status: successful > 0 ? "done" : "failed",
  });

  // ── App prepare steps (in-container lifecycle hooks) ────────────────────────
  // Run template-declared prepare commands INSIDE the target service's container
  // (e.g. Convex mints its admin key from INSTANCE_SECRET+INSTANCE_NAME) and
  // persist the captured value as a service env var, so the app's Connection card
  // can surface it — the user never shells in. All execution is strictly
  // in-container. `phase`: "post-start" (default) runs once the container is up;
  // "post-ready" waits on a readiness probe first; "pre-deploy" is reserved (no
  // init-container yet) and skipped only for optional steps. Advisory by default (failure
  // logged, deploy unaffected); a `mustSucceed` step fails the deploy.
  let prepareFailure: string | null = null;
  if (project.appTemplateId) {
    const template = await getTemplateForOrg(project.organizationId, project.appTemplateId);
    const prepareSteps = template ? getAppPrepareSteps(template) : [];
    if (prepareSteps.length > 0) {
      sessionManager.broadcastInstallPhase(dep.id, { id: "app-setup", status: "active" });
    }
    for (const step of prepareSteps) {
      const service = services.find((s) => s.name === step.service);
      if (service?.enabled === false) continue;
      if (service && opts?.strictScope && opts.targetServiceIds && !opts.targetServiceIds.has(service.id)) continue;
      const phase = step.phase ?? "post-start";
      if (phase === "pre-deploy") {
        if (step.mustSucceed) {
          prepareFailure = `Required app setup step "${step.capture}" uses unsupported phase "pre-deploy"`;
          logger.log(`${prepareFailure}\n`, "error");
          break;
        }
        logger.log(
          `Skipping prepare step "${step.capture}": phase "pre-deploy" isn't supported yet ` +
            `(use files + dependsOn + healthcheck for pre-run init).\n`,
          "warn",
        );
        continue;
      }
      try {
        const result = service ? results.find((r) => r.serviceId === service.id) : undefined;
        // Don't exec into a container the stabilization watch just failed: a
        // `mustSucceed` step would report ITS timeout as the deploy's cause and
        // bury the crash loop that actually explains everything.
        if (result?.status === "failed") continue;
        if (!service || !result?.containerId) {
          if (step.mustSucceed) throw new Error("The required setup service has no running container");
          continue;
        }

        // `once`: skip when the value was already captured on a prior deploy.
        if (step.once && step.persistAs) {
          const existing = await repos.project
            .getEnvMap(project.id, dep.environment, service.id)
            .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/compose/deploy.service"); return ({}) as Record<string, string>; });
          if (existing[step.persistAs.key]) continue;
        }

        const containerId = await containerIdForService(dep, service);
        const exec = containerId ? await runtime.inContainerExecutor?.(containerId) : null;
        const value = await runAppPrepareCommand(step, exec);
        if (!value) {
          logger.log(`Warning: prepare step "${step.capture}" produced no output\n`, "warn");
          continue;
        }
        if (step.persistAs) {
          await repos.project.mergeEnvVars(
            project.id,
            dep.environment,
            [
              {
                key: step.persistAs.key,
                value: encrypt(value),
                isSecret: step.persistAs.secret ?? false,
              },
            ],
            [],
            service.id,
          );
          mutated = true;
          logger.log(`Prepared ${step.capture} → ${step.persistAs.key}\n`, "info");
        }
      } catch (err) {
        observeCaughtError(err, "platform/engine/modules/deployments/compose/deploy.service");
        const detail = err instanceof Error ? err.message : String(err);
        if (step.mustSucceed) {
          // Critical init failed → fail the deploy. Return BEFORE the container
          // reaping below so a redeploy's previous version isn't torn down.
          prepareFailure = `Required app setup step "${step.capture}" failed: ${detail}`;
          logger.log(`${prepareFailure}\n`, "error");
          break;
        }
        logger.log(`Warning: app prepare step "${step.capture}" failed: ${detail}\n`, "warn");
      }
    }
    if (prepareSteps.length > 0 && !prepareFailure) {
      sessionManager.broadcastInstallPhase(dep.id, { id: "app-setup", status: "done" });
    }
  }
  const deployed = results.filter((r) => r.status !== "failed" && !r.carried).length;

  if (prepareFailure) {
    sessionManager.broadcastInstallPhase(dep.id, { id: "app-setup", status: "failed" });
    const failedNow = results.filter((r) => r.status === "failed");
    logger.step("deploy", "failed", prepareFailure);
    return {
      status: "failed",
      summary: {
        total: ordered.length,
        successful,
        deployed,
        failed: failedNow.length,
        indeterminate: 0,
        mutated,
        failedServices: failedNow.map((r) => r.serviceName),
      },
      services: results,
      // No primary container: this return goes to onFailure, which ignores it —
      // resolving one would cost a domain query on the failure path for nothing.
      error: prepareFailure,
      publicUrl: firstPublicUrl,
      portChecks,
    };
  }

  // The container a project-level question resolves to, picked the same way the
  // access URL is — and over `enabled`, NOT `ordered`: `pickPrimaryServiceId`'s
  // last resort is the first element, and `ordered` is topo-sorted, so for a
  // port-only project (nothing `exposed`, no verified domain) that first element
  // is the dependency — the database — which is the very thing #498 is about. The
  // read paths pass `listByProject` order, so passing `enabled` also keeps write
  // and read agreeing on one answer. Narrowed to the services that actually came
  // up with a container, so a static-served or failed primary defers to a real one.
  const primaryContainerId = await (async () => {
    const withContainer = results.filter((r) => r.containerId);
    if (withContainer.length === 0) return undefined;
    const domainRows = needsDomainMap
      ? [...domainByHostname.values()]
      : await repos.domain.listByProject(project.id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/compose/deploy.service"); return []; });
    const candidates = enabled.filter((svc) => withContainer.some((r) => r.serviceId === svc.id));
    const primaryId = pickPrimaryServiceId(candidates, domainRows);
    return (
      withContainer.find((r) => r.serviceId === primaryId)?.containerId ??
      withContainer[0].containerId
    );
  })();

  // Final service-mesh convergence pass (cloud only — docker has live DNS and
  // implements no finalize). Now that every service's workspace exists, this
  // re-resolves any late-assigned private IP and rewrites the full mesh
  // (/etc/hosts + private links + ingress) so every peer is reachable by name —
  // the per-service sync inside the loop only ever saw the IPs known at its
  // moment, so a slow-to-assign IP would otherwise stay missing from the mesh.
  if (runtime.finalizeServiceGroup) {
    try {
      await runtime.finalizeServiceGroup(group, logger.callback);
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/deployments/compose/deploy.service");
      logger.log(
        `Warning: service mesh finalize failed: ${err instanceof Error ? err.message : String(err)}\n`,
        "warn",
      );
    }
  }

  // Vercel-style single-domain composition: when the monorepo is exactly one
  // static frontend + one server backend, serve both on ONE domain (frontend at
  // `/`, backend reverse-proxied at `/api/` or the vercel.json rewrite prefix).
  // Best-effort + additive: it only fires when every piece resolves on a
  // self-hosted runtime, and any failure just leaves the per-service routes already
  // registered in the loop.
  //
  // The frontend resolves as a DOC ROOT (its extracted host directory), so it needs
  // no port and no container — the vhost is `root` at `/` plus the backend proxied
  // at the prefix. It previously required the static frontend to be exposed on a
  // routable port, which meant containerizing an nginx image purely to satisfy the
  // "every target is a URL" assumption.
  if (opts?.routing instanceof CloudInfraProvider) {
    try {
      const { applyCloudRouting } = await import("../../domains/routing-apply.service");
      await applyCloudRouting({ project, routing: opts.routing, defs: services,
        liveRows: await repos.service.listByDeployment(dep.id) });
    } catch (error) {
      observeCaughtError(error, "platform/engine/modules/deployments/compose/deploy.service");
      composeRouteWarnings.push(`Cloud routing: ${safeErrorMessage(error)}`);
    }
  }
  if (routeContext?.routing && !cloudHosted) {
    // Its OWN try: the composite's catch below reports "Single-domain composition
    // skipped", which would be a wrong account of a project-level failure.
    try {
      /**
       * PROJECT-LEVEL domain rows (`domains.service_id IS NULL`) — the project's own
       * hostnames, as opposed to a service's.
       *
       * Planned by `buildProjectRouteDomains`, the SAME planner the single-app deploy
       * uses, so the two cannot drift on tls / verified gating / SSL. It was simply
       * unreachable from here: this pipeline returns before `executeServerDeploy`, so
       * for a compose release these rows were planned by NOTHING on deploy and only the
       * live re-apply ever wrote their vhost. That asymmetry is #618's whole class — a
       * route that works after a domain save and vanishes from the deploy's account of
       * itself — and it is why the fix could not stop at the live path.
       *
       * Registered BEFORE the composite and the fan-out below: `registerRoute` is
       * last-writer-wins per hostname, and both of those compile a richer,
       * topology-aware config for the hostnames they own.
       */
      const projectDomainRows = [...routeContext.domainByHostname.values()];
      const projectLevelRoutes = buildProjectRouteDomains({
        project,
        projectDomains: projectDomainRows,
        runtimeName: runtime.name,
          certificateManagement: opts?.ssl?.certificateManagement,
        usesManagedRouting: routeContext.usesManagedRouting,
      });
      const projectUpstreamRows = new Map(
        results.map((r) => [
          r.serviceId,
          {
            serviceId: r.serviceId,
            containerId: r.containerId,
            ip: r.ip,
            hostPort: r.hostPort,
            // The per-port picture this pass observed + pinned. With it a route on a
            // service's SECOND port dials that port's own publish; without it the
            // resolver refuses to attribute the scalar and falls back to the container
            // IP rather than reaching a sibling app.
            ...(r.hostPortByContainerPort
              ? { hostPortByContainerPort: r.hostPortByContainerPort }
              : {}),
          },
        ]),
      );
      // A redirect only goes live when its target is a hostname this project actually
      // routes — the same gate, and the same hostname set, the live re-apply applies.
      const projectLevelHostnames = projectLevelRoutes.map((r) => r.hostname);
      const pathOnlyHostnames = new Set((project.compositeRoutes ?? [])
        .filter(route => !route.rootServiceId).map(route => route.hostname.toLowerCase()));
      await mapConcurrent(projectLevelRoutes, 4, async (route) => {
        const routeKey = route.hostname.toLowerCase();
        // The topology below owns these domains. A project port default must
        // never create a temporary catch-all for a path-only hostname.
        if (pathOnlyHostnames.has(routeKey)) return;
        // A hostname a SERVICE already registered this pass is that service's, not the
        // project's — never overwrite the more specific answer with a broader one.
        if (seenRouteDomains.has(routeKey) || route.targetPort === undefined) return;
        // Built from THIS deploy's results, not a fresh daemon read: the containers were
        // just created and their publishing is what is about to be persisted. The port's
        // owning service is picked by the resolver the live re-apply shares.
        const resolved = buildProjectServiceUpstream({
          strategy: upstreamStrategy,
          port: route.targetPort,
          services: enabled,
          rowByService: projectUpstreamRows,
          domainRows: projectDomainRows,
        });
        if (!resolved) {
          // A SCOPED pass (per-service Start / add) holds results only for what it
          // touched, so it may never have seen the service that owns this hostname — it
          // is not the authority on that route and says nothing about it either way.
          if (opts?.targetServiceIds || opts?.strictScope) return;
          logger.log(
            `Domain ${route.hostname} not routed — no service offers port ${route.targetPort} ` +
              `(${describeCandidatePorts({ services: enabled, rowByService: projectUpstreamRows })}).\n`,
            "warn",
          );
          composeRouteWarnings.push(
            `${route.hostname}: no service offers port ${route.targetPort}`,
          );
          return;
        }
        // A canonical redirect (the `www` sibling "Include www" mints) is served INSTEAD
        // of the app. Omitting it is not "leaving it alone": `registerRoute` replaces the
        // whole vhost, so a redeploy would have converted every redirect host into a
        // second copy of the app — and silently, since the row still reads Live.
        const redirectHost = resolveRouteRedirect(
          {
            hostname: route.hostname,
            redirectTo: route.redirectTo,
            redirectStatus: route.redirectStatus,
          },
          projectLevelHostnames,
          domainByHostname,
        );
        seenRouteDomains.add(routeKey);
        try {
          await reserveResolvedLoopbackRoutes({
            target: hostPortTarget,
            projectId: project.id,
            runtime,
            routes: [
              {
                targetUrl: resolved.url,
                serviceId: resolved.owner.serviceId,
                containerId: projectUpstreamRows.get(resolved.owner.serviceId)?.containerId,
                containerPort: resolved.owner.containerPort,
              },
            ],
          });
          await withDeploymentProgress(logger, `route configuration for ${route.hostname}`, () => registerProjectRoute(project, routeContext.routing!, {
            domain: route.hostname,
            targetUrl: resolved.url,
            tls: route.tls,
            terminatesTlsLocally: hostTerminatesTlsLocally(
              route.hostname,
              routeContext.domainByHostname.get(routeKey),
            ),
            ...routingFields,
            ...(redirectHost ? { redirectHost } : {}),
            ...(routeContext.proxy ? { proxy: routeContext.proxy } : {}),
          }));
        } catch (err) {
          observeCaughtError(err, "platform/engine/modules/deployments/compose/deploy.service");
          composeRouteWarnings.push(
            `${route.hostname}: ${err instanceof Error ? err.message : "route registration failed"}`,
          );
          // No vhost → nothing for ACME to answer the challenge on, so a cert attempt
          // here would burn a guaranteed-failed Let's Encrypt issuance.
          return;
        }
        logger.log(
          `Routed ${route.hostname} → service "${resolved.owner.serviceName}" at ${resolved.url} ` +
            `(port ${route.targetPort}, matched by ${resolved.owner.via}).\n`,
        );
        registeredRoutes.push(route);
        routedHostnames.add(route.hostname);
        // A free *.opsh.io hostname resolves ONLY through Openship Cloud's edge, so the
        // local vhost above is half of it — the same pairing the per-service loop does
        // for its own free routes. Without this the project's free URL would have a
        // working origin and no route pointing at it.
        if (routeContext.usesManagedRouting && route.isCloud && route.managedSubdomain) {
          await ensureManagedEdgeProxy(routeContext.organizationId, route.managedSubdomain, {
            serverId: routeContext.serverId,
          }).catch((edgeErr) => {
            observeCaughtError(edgeErr, "platform/engine/modules/deployments/compose/deploy.service");
            logger.log(
              `Warning: could not sync managed edge proxy for ${route.hostname}: ` +
                `${safeErrorMessage(edgeErr)}. The app is live; this only affects that free URL.\n`,
              "warn",
            );
          });
        }
        // Same contract as every other route here: the HTTP vhost is already on disk and
        // is what answers the challenge, so a failed cert is a follow-up the tracked
        // provider records as Action Required — never a failed deploy.
        if (route.provisionSsl) {
          await withDeploymentProgress(logger, `TLS verification or issuance for ${route.hostname}`, () => routeContext!.trackedSsl.provisionCert(route.hostname)).catch((err) => {
            observeCaughtError(err, "platform/engine/modules/deployments/compose/deploy.service");
            logger.log(
              `SSL provisioning failed for ${route.hostname} (route is up on HTTP, retry from ` +
                `the Domains tab): ${safeErrorMessage(err)}\n`,
              "warn",
            );
          });
        }
      });
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/deployments/compose/deploy.service");
      // Staged replacement must preserve an incumbent that any failed route
      // could still reference. Ordinary deployments keep their best-effort policy.
      if (cutover.pending) composeRouteWarnings.push(`Project domain routing: ${safeErrorMessage(err)}`);
      // Best-effort like every routing step: the project's own domains are optional and
      // a failure here never fails a deploy (see domains-never-fail-deploy).
      logger.log(
        `Project domain routing skipped: ${err instanceof Error ? err.message : "error"}.\n`,
        "warn",
      );
    }

    try {
      // Reusable routing core (shared with the routing API): resolve each
      // service's live upstream from this deploy's results.
      const resolvedRouteOwners = new Map<
        string,
        {
          targetUrl: string;
          serviceId: string;
          containerId?: string;
          containerPort: number;
        }
      >();
      const resolveTargetUrl = (serviceId: string, requestedPort?: number) => {
        const svc = enabled.find((s) => s.id === serviceId);
        const res = results.find((r) => r.serviceId === serviceId);
        // Composite/fan-out config itself is the exposure demand. Do not gate it
        // on the service owning a separate hostname (`service.exposed`): project
        // routes intentionally reach internal services.
        const port = svc ? (requestedPort ?? resolveServicePort(svc, project.port) ?? undefined) : undefined;
        if (!port) return null;
        const targetUrl = buildUpstreamUrl({
          strategy: upstreamStrategy,
          ip: res?.ip,
          hostPort: res?.hostPort,
          hostPorts: res?.hostPortByContainerPort,
          containerPort: port,
        });
        if (targetUrl) {
          resolvedRouteOwners.set(`${serviceId}\0${port}`, {
            targetUrl,
            serviceId,
            containerId: res?.containerId,
            containerPort: port,
          });
        }
        return targetUrl;
      };
      const composite = buildCompositeRegistration({
        services: enabled,
        domainByHostname: routeContext.domainByHostname,
        routingConfig: project.routingConfig,
        resolveTargetUrl,
        // A static frontend has no upstream — the composite serves it from disk and
        // still proxies the backend at the prefix, in the same vhost.
        resolveStaticRoot: (serviceId) =>
          results.find((r) => r.serviceId === serviceId)?.staticRoot ?? null,
        resolveDomain: (serviceId) => {
          const svc = enabled.find((s) => s.id === serviceId);
          // Composite (vercel-style single-domain) uses the service's PRIMARY route.
          const domain = svc
            ? (buildServiceRouteDomains({
                project,
                service: svc,
                runtimeName: runtime.name,
                certificateManagement: opts?.ssl?.certificateManagement,
                usesManagedRouting: routeContext.usesManagedRouting,
                domainByHostname: routeContext.domainByHostname,
              })[0] ?? null)
            : null;
          return domain
            ? { hostname: domain.hostname, isCustomDomain: domain.domainType === "custom" }
            : null;
        },
      });
      if (cutover.pending && !composite && planCompositeRoute(enabled, {
        rewrites: project.routingConfig?.rewrites, domainByHostname: routeContext.domainByHostname,
      })) {
        throw new Error("The existing single-domain topology could not resolve every upstream and hostname.");
      }
      const fanoutRegistrations = buildDomainFanoutRegistrations({
        routes: project.compositeRoutes,
        resolveTargetUrl,
        services: enabled,
        domainByHostname: routeContext.domainByHostname,
        onWarning: (message) => {
          logger.log(`${message}\n`, "warn");
          if (cutover.pending) composeRouteWarnings.push(message);
        },
      });
      // Resolve every topology-aware target first, then validate the complete
      // set before the first vhost is mutated. A conflict cannot leave half of a
      // composite/fan-out route set pointing at an unowned loopback port.
      await reserveResolvedLoopbackRoutes({
        target: hostPortTarget,
        projectId: project.id,
        runtime,
        routes: resolvedRouteOwners.values(),
      });
      if (composite) {
        const r = composite.register;
        await registerProjectRoute(project, routeContext.routing, {
          domain: r.hostname,
          tls: true,
          terminatesTlsLocally: hostTerminatesTlsLocally(
            r.hostname,
            routeContext.domainByHostname.get(r.hostname.toLowerCase()),
          ),
          // staticRoot wins when present — the same rule route-apply.service applies.
          // `buildCompositeRegistration` returns one OR the other, and hardcoding
          // targetUrl threw `Invalid proxy target: undefined` for every static-frontend
          // composite (which is all of them self-hosted, since build.service sets
          // staticExtractOnly whenever the runtime isn't cloud) — so the flagship
          // monorepo shape never got a composite vhost at all.
          ...(r.staticRoot ? { staticRoot: r.staticRoot } : { targetUrl: r.targetUrl! }),
          ...(r.proxyLocations?.length ? { proxyLocations: r.proxyLocations } : {}),
          ...(r.redirects?.length ? { redirects: r.redirects } : {}),
          ...(r.headerRules?.length ? { headerRules: r.headerRules } : {}),
          ...(r.cleanUrls ? { cleanUrls: true } : {}),
          ...(r.spaFallback === undefined ? {} : { spaFallback: r.spaFallback }),
          ...(r.trailingSlash === undefined ? {} : { trailingSlash: r.trailingSlash }),
          ...(routeContext.proxy ? { proxy: routeContext.proxy } : {}),
        });
        routedHostnames.add(r.hostname);
        logger.log(
          `Composed single domain ${r.hostname}: frontend at "/", backend proxied per vercel.json.\n`,
        );
        // A rule we could not translate is NOT live. Say so here rather than letting it
        // disappear — the deploy log is where someone looks after changing vercel.json.
        for (const note of composite.skipped) {
          logger.log(`vercel.json rule not applied — ${note}\n`, "warn");
        }
      }

      // Re-emit any migration path-fan-out domains (a domain whose paths route to
      // DIFFERENT services) from this deploy's live upstreams — persisted on the
      // project so a redeploy reproduces `/v3 → api` instead of dropping it.
      // These hostnames ARE project domains, so the live path (project-route.service) puts
      // the project's vercel.json rules on them. Spread them here too or the deploy would
      // strip what a live re-apply installed.
      for (const reg of fanoutRegistrations) {
        // CONCATENATED, not overwritten: spreading the fan-out's locations after the
        // compiled ones would ASSIGN over them, silently dropping a vercel.json external
        // rewrite on a path-routed domain. Fan-out first, so its explicit per-path
        // upstreams are matched ahead of a broader compiled rule.
        const proxyLocations = [
          ...(reg.proxyLocations ?? []),
          ...(routingFields.proxyLocations ?? []),
        ];
        await registerProjectRoute(project, routeContext.routing, {
          domain: reg.hostname,
          tls: true,
          terminatesTlsLocally: hostTerminatesTlsLocally(
            reg.hostname,
            routeContext.domainByHostname.get(reg.hostname.toLowerCase()),
          ),
          ...(reg.notFound ? { notFound: true as const } : { targetUrl: reg.targetUrl! }),
          ...routingFields,
          ...(proxyLocations.length ? { proxyLocations } : {}),
          ...(routeContext.proxy ? { proxy: routeContext.proxy } : {}),
        });
        routedHostnames.add(reg.hostname);
        logger.log(
          `Composed path-routed domain ${reg.hostname}: ${reg.proxyLocations?.length ?? 0} extra path location(s).\n`,
        );
      }
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/deployments/compose/deploy.service");
      if (cutover.pending) composeRouteWarnings.push(`Single-domain composition: ${safeErrorMessage(err)}`);
      logger.log(
        `Single-domain composition skipped: ${err instanceof Error ? err.message : "error"} (services remain on their own routes).\n`,
        "warn",
      );
    }
  }

  // Skip all reaping under strict scope: adding/starting ONE service must never
  // destroy another service's (or the main app's) container as a side effect.
  if (!opts?.strictScope) {
    for (const previous of previousServiceDeps) {
      if (!previous.containerId || enabledServiceIds.has(previous.serviceId)) continue;
      try {
        await runtime.destroy(previous.containerId);
        mutated = true;
        logger.log(`Stopped disabled service container (${previous.containerId.slice(0, 12)}).\n`);
      } catch (err) {
        observeCaughtError(err, "platform/engine/modules/deployments/compose/deploy.service");
        hostPortClaimReapSafe = false;
        const message = err instanceof Error ? err.message : "Unknown error";
        logger.log(`Warning: failed to stop disabled service container: ${message}\n`, "warn");
      }
    }
  }

  // Reap a previous SINGLE-APP container when switching single→multi. The
  // loop above only handles the prior deployment's service_deployment rows;
  // a single-app predecessor has none, leaving its lone container
  // (deployment.containerId) with no owner. Destroy it unless it's the
  // "compose" sentinel or one of the per-service containers already handled
  // (the compose→compose case, where prevDep.containerId IS a service row).
  if (project.activeDeploymentId && !opts?.strictScope) {
    const prevDep = await findActiveDeployment(project);
    const prevContainerId = prevDep?.containerId;
    // Only reap when the predecessor was a GENUINE single-app deploy. If that
    // deployment has any service_deployment rows, it was already a services
    // deploy — its `containerId` is a SERVICE container (or the "compose"
    // sentinel), NOT a lone single-app container. Stopping it here would kill a
    // running service (e.g. a per-service Start/redeploy stopping its own
    // container). This is what made adding a service to a single-app project
    // stop the service it had just started.
    const prevWasServices = prevDep
      ? (await repos.service.listByDeployment(prevDep.id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/compose/deploy.service"); return []; })).length > 0
      : false;
    const handledContainerIds = new Set(
      previousServiceDeps.map((row) => row.containerId).filter((id): id is string => !!id),
    );
    if (
      isRealContainerRef(prevContainerId) &&
      !prevWasServices &&
      !handledContainerIds.has(prevContainerId)
    ) {
      try {
        await runtime.destroy(prevContainerId);
        mutated = true;
        logger.log(`Stopped previous single-app container (${prevContainerId.slice(0, 12)}).\n`);
      } catch (err) {
        observeCaughtError(err, "platform/engine/modules/deployments/compose/deploy.service");
        hostPortClaimReapSafe = false;
        const message = err instanceof Error ? err.message : "Unknown error";
        logger.log(`Warning: failed to stop previous single-app container: ${message}\n`, "warn");
      }
    }
  }

  // Every route writer and every old-workload reap has now settled. Only here
  // can a superseded claim be released: before this point an old vhost can still
  // dial its port, or a failed reap can leave a workload that a later repair may
  // put back behind that vhost.
  //
  // Do not converge an indeterminate deployment. A dropped connection means we
  // do not know which route writes reached the target, so retaining every claim
  // until reconciliation is the only safe answer.
  const hasIndeterminateHostPortOutcome = results.some(
    (result) => result.status === "indeterminate",
  );
  if (hostPortTarget && opts?.executor && successful > 0 && !opts?.strictScope) {
    if (hasIndeterminateHostPortOutcome) {
      logger.log(
        "Host-port reservation cleanup deferred until deployment reconciliation; all reservations were retained.\n",
        "warn",
      );
    } else if (!hostPortClaimReapSafe) {
      hostPortClaimWarning =
        "Host-port reservation cleanup was deferred because an obsolete workload could not be stopped; reservations were retained safely.";
      logger.log(`${hostPortClaimWarning}\n`, "warn");
    } else {
      // Build the desired set only after the final successful route writers and
      // reaps. A result recorded earlier is not sufficient authority to release
      // ownership while either of those later stages is still pending.
      const resultByServiceId = new Map(results.map((result) => [result.serviceId, result]));
      const desiredPublishes = usesHostLoopback
        ? [...hostLoopbackRoutePortDemands].flatMap(([serviceId, containerPorts]) => {
            const result = resultByServiceId.get(serviceId);
            if (!result || result.status === "failed") return [];
            return [...containerPorts].flatMap((containerPort, index) => {
              const mappedHostPort = result.hostPortByContainerPort?.[containerPort];
              // Legacy releases persisted only one scalar. It is attributable
              // only when this service has exactly one routed demand; with two
              // or more ports there is no safe way to know which one it means.
              const hostPort =
                mappedHostPort ??
                (containerPorts.size === 1 && index === 0 ? result.hostPort : undefined);
              return hostPort !== undefined ? [{ serviceId, containerPort, hostPort }] : [];
            });
          })
        : [];
      const convergence = {
        target: hostPortTarget,
        projectId: project.id,
        desiredPublishes,
        edgeProxy: loopbackPortInventoryFor(opts.routing, opts.executor),
      };
      try {
        // The public wrapper took the target lock for the current loopback
        // topology. A container-IP/static transition did not, and must acquire
        // it here while converging to an intentionally empty desired set.
        const converged = usesHostLoopback || cutoverTargetLock
          ? await convergeTargetHostPortClaimsUnlocked(convergence)
          : await convergeTargetHostPortClaims(convergence);
        if (converged.released > 0) {
          logger.log(
            `Released ${converged.released} obsolete host-port reservation${converged.released === 1 ? "" : "s"}.\n`,
          );
        }
      } catch (error) {
        observeCaughtError(error, "platform/engine/modules/deployments/compose/deploy.service");
        hostPortClaimWarning =
          "Host-port reservation cleanup was deferred; uncertain reservations were retained safely.";
        logger.log(`${hostPortClaimWarning} ${safeErrorMessage(error)}\n`, "warn");
      }
    }
  }

  // Check certificate records against this deploy's target, excluding hosts
  // whose route update already produced a warning.
  const tlsPendingDomains = await auditRoutedDomainTls({
    projectId: project.id,
    routes: registeredRoutes,
    routeWarnings: composeRouteWarnings,
    ssl: opts?.ssl,
    log: (message) => logger.log(`${message}\n`, "warn"),
  });

  const failed = results.filter((r) => r.status === "failed");
  const failedNames = failed.map((r) => r.serviceName);
  const indeterminate = results.filter((r) => r.status === "indeterminate");
  const skipped = skippedOutOfScope.length;
  // A service this pass declined to consider is not a failure — but it isn't nothing
  // either. Saying so here is what keeps the skip from being silent: an operator who adds
  // a service and then pushes a change to a DIFFERENT one still learns the new one never
  // came up, without it hijacking the deployment's status the way a `failure` row did.
  const skipNotice =
    skipped > 0
      ? `${skipped} service${skipped === 1 ? " was" : "s were"} left out of this deploy and ` +
        `${skipped === 1 ? "has" : "have"} no image to start from: ${skippedOutOfScope.join(", ")}. ` +
        `Redeploy ${skipped === 1 ? "it" : "them"} to bring ${skipped === 1 ? "it" : "them"} up.`
      : undefined;
  const warning =
    [
      failed.length > 0
        ? `${failed.length}/${ordered.length} services failed: ${failedNames.join(", ")}`
        : // Nothing failed, but something bounced on its way up — worth saying,
          // since a service that restarted twice at boot often restarts in prod.
          stabilityWarnings.length > 0
          ? stabilityWarnings.join("; ")
          : undefined,
      skipNotice,
      hostPortClaimWarning,
    ]
      .filter(Boolean)
      .join("; ") || undefined;
  const firstFailure = failed.find((service) => service.error?.trim())?.error;

  // Any unverified service → the deploy's outcome is UNKNOWN. Resolve to
  // `reconciling` (not ready/failed): reconciliation reads the real remote
  // state and settles it, and — critically — this keeps the pipeline off the
  // onFailure path, which would DESTROY the containers we're unsure about.
  if (indeterminate.length > 0) {
    const names = indeterminate.map((r) => r.serviceName).join(", ");
    logger.step(
      "deploy",
      "running",
      `Connection lost during deploy — ${indeterminate.length} service(s) pending verification: ${names}.`,
    );
    logger.log(
      `Connection to the server was lost after ${indeterminate.length} container(s) started; ` +
        `the deployment will be verified automatically (reconciling).\n`,
      "warn",
    );
    return {
      status: "reconciling",
      summary: {
        total: ordered.length,
        successful,
        deployed,
        failed: failed.length,
        indeterminate: indeterminate.length,
        mutated,
        failedServices: failedNames,
      },
      services: results,
      primaryContainerId,
      warning: `Connection lost — verifying ${indeterminate.length} service(s): ${names}`,
      publicUrl: firstPublicUrl,
      portChecks,
    };
  }

  // `successful + skipped` accounts for the whole enabled set: a service left out of a
  // scoped deploy is accounted for, just not deployed, so it must not read as a shortfall
  // that "needs attention".
  if (failed.length === 0 && successful + skipped === ordered.length) {
    logger.step(
      "deploy",
      "completed",
      skipped > 0
        ? `Deployed ${successful}/${ordered.length} services (${skipped} not part of this deploy).`
        : `All ${ordered.length} services deployed.`,
    );
  } else if (successful > 0) {
    logger.step(
      "deploy",
      "completed",
      `Deployed ${successful}/${ordered.length} services. ${failed.length} service${failed.length === 1 ? "" : "s"} still need attention.`,
    );
  } else {
    logger.step(
      "deploy",
      "failed",
      `${failed.length}/${ordered.length} services failed to deploy.`,
    );
  }
  // Lifted out of the partial branch it used to live in, because that branch is no longer
  // the only one that can carry a warning: an all-successful deploy can have a stability
  // warning (which reached the deployment's meta while the persisted log said nothing), and
  // a skip notice belongs on an otherwise clean pass. Guarded on `warning` because the
  // shortfall may now be skips rather than failures — unguarded it interpolated a literal
  // `undefined` — and on `successful > 0` because nothing "completed" on a total failure
  // (the step above already says so, and `error` carries the reason).
  if (warning && successful > 0) {
    logger.log(`Deployment completed with warnings: ${warning}\n`, "warn");
  }

  return {
    status: successful > 0 ? "ready" : "failed",
    summary: {
      total: ordered.length,
      successful,
      deployed,
      failed: failed.length,
      indeterminate: 0,
      mutated,
      failedServices: failedNames,
    },
    services: results,
    primaryContainerId,
    warning,
    ...(composeRouteWarnings.length ? { routeWarnings: composeRouteWarnings } : {}),
    ...(!composeRouteWarnings.length && !failed.length && {
      routedHostnames: [...routedHostnames],
    }),
    ...(tlsPendingDomains.length ? { tlsPendingDomains } : {}),
    // `skipNotice` before the generic: when a scoped deploy named no enabled service, every
    // service is out of scope and nothing failed — so "No services deployed successfully"
    // is true but useless, while the notice names what was left out and what to do.
    error:
      successful > 0
        ? undefined
        : (firstFailure ?? skipNotice ?? "No services deployed successfully"),
    publicUrl: firstPublicUrl,
    portChecks,
  };
}
