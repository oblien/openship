import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { findActiveDeployment } from "@repo/platform/engine/lib/active-deployment";
import { repos, type Domain, type Project } from "@repo/db";
import { resolveWorkload, safeErrorMessage } from "@repo/core";
import { edgeProxyFor, resolveServedStaticPath } from "@repo/adapters";
import { compileProjectRoutingFields } from "../../lib/project-routing-fields";
import {
  comparePublicRouteRows,
  isLoopbackHost,
  isReservedLoopbackPort,
  managedHostnameToSlug,
  publicEndpointHostname,
  routeDomainRowToPublicEndpoint,
  syncStoredPublicEndpoints,
  type StoredPublicEndpoint,
} from "../../lib/public-endpoints";
import { assertValidCustomDomain, assertValidCustomDomains } from "../../lib/custom-domain-guard";
import { assertFreeEndpointsAllowed } from "../../lib/free-domain-guard";
import { resolveLiveUpstreamUrl, resolveRouteStrategy } from "../../lib/upstream-url";
import {
  describeCandidatePorts,
  resolveProjectServiceUpstream,
  withServiceRuntimeOverride,
  type ServiceRuntimeOverride,
} from "../../lib/project-service-upstream";
import { isArtifactRef, isRealContainerRef } from "../../lib/container-ref";
import { resolveServicePort } from "../../lib/deployable-service";
import { deregisterManagedEdgeRoutes, syncManagedEdgeRoutes } from "../../lib/managed-edge-proxy";
import { syncProjectPublicRoutes } from "../../lib/project-route-store";
import { resolveRouteRedirect } from "../../lib/domain-redirect";
import {
  disposePlatform,
  resolveDeploymentPlatform,
  resolveDeploymentStaticRoot,
  type DeploymentMeta,
} from "../../lib/deployment-runtime";
import { pushProjectRules } from "../route-rules/route-rule.service";
import { pushProjectAnalyticsConfig } from "../analytics/analytics-config.service";
import {
  reconcileProjectRoutes,
  type RouteRegister,
  type RouteRemove,
  type AppliedRoutes,
  type WebhookRouteEdit,
} from "../../lib/route-apply.service";
import { observedLoopbackPublishFromUrl } from "../deployments/observed-host-port-claims";
import { env } from "../../config/env";
import { boxOwningOrgId } from "../../lib/box-org";
import { resolveProjectLiveDeployTarget } from "../projects/project-deploy-target";

type ProjectRouteProject = Pick<Project, "id" | "slug">;
type RouteStateProject = Pick<Project, "slug">;
type NextPublicEndpointsInput = Parameters<typeof syncStoredPublicEndpoints>[0]["next"];

export interface ProjectRouteEndpoint extends StoredPublicEndpoint {
  id?: string;
  hostname: string;
  isPrimary: boolean;
}

export interface ProjectRouteState {
  projectDomains: Domain[];
  publicEndpoints: ProjectRouteEndpoint[];
  primarySlug: string;
  primaryCustomDomain?: string;
  primaryDomainType: "free" | "custom";
}

export function deriveEnvironmentPublicEndpoints(
  publicEndpoints: Array<Pick<StoredPublicEndpoint, "port" | "targetPath" | "redirectTo">>,
  slug: string,
): StoredPublicEndpoint[] {
  const normalizedSlug = slug.trim().toLowerCase();
  if (!normalizedSlug) return [];

  const primaryEndpoint = publicEndpoints.find((endpoint) => !endpoint.redirectTo);
  if (!primaryEndpoint) return [];

  if (primaryEndpoint.targetPath) {
    return [
      {
        targetPath: primaryEndpoint.targetPath,
        domain: normalizedSlug,
        domainType: "free",
      },
    ];
  }

  if (primaryEndpoint.port !== undefined) {
    return [
      {
        port: primaryEndpoint.port,
        domain: normalizedSlug,
        domainType: "free",
      },
    ];
  }

  return [];
}

function normalizeProjectRouteRows(projectDomains: Domain[]): Domain[] {
  return projectDomains.filter((domain) => !domain.serviceId).sort(comparePublicRouteRows);
}

function draftEndpointsWithIds(
  projectDomains: Domain[],
  endpoints: StoredPublicEndpoint[],
): ProjectRouteEndpoint[] {
  const idByHostname = new Map(
    normalizeProjectRouteRows(projectDomains).map((domain) => [
      domain.hostname.toLowerCase(),
      domain.id,
    ]),
  );

  const primaryIndex = endpoints.findIndex((endpoint) => !endpoint.redirectTo && !endpoint.customDomain?.startsWith("*."));
  return endpoints.map((endpoint, index) => {
    const hostname = publicEndpointHostname(endpoint) ?? "";
    return {
      ...endpoint,
      id: hostname ? idByHostname.get(hostname.toLowerCase()) : undefined,
      hostname,
      isPrimary: index === primaryIndex,
    } satisfies ProjectRouteEndpoint;
  });
}

function routeRowToEndpoint(domain: Domain): ProjectRouteEndpoint | null {
  // Service-scoped rows are per-service routes, not project-level endpoints.
  if (domain.serviceId) return null;
  // Shared domain-row → endpoint rule (port XOR path, free→slug / custom→host).
  const endpoint = routeDomainRowToPublicEndpoint(domain);
  if (!endpoint) return null;
  const hostname = publicEndpointHostname(endpoint);
  if (!hostname) return null;

  return {
    ...endpoint,
    id: domain.id,
    hostname,
    isPrimary: domain.isPrimary,
  } satisfies ProjectRouteEndpoint;
}

function buildRouteState(
  project: RouteStateProject,
  projectDomains: Domain[],
  publicEndpoints: ProjectRouteEndpoint[],
): ProjectRouteState {
  const primaryEndpoint = publicEndpoints.find((endpoint) => endpoint.isPrimary && !endpoint.redirectTo)
    ?? publicEndpoints.find((endpoint) => !endpoint.redirectTo);

  return {
    projectDomains,
    publicEndpoints,
    primarySlug:
      primaryEndpoint?.domainType === "free"
        ? (primaryEndpoint.domain ?? project.slug ?? "project")
        : (project.slug ?? "project"),
    primaryCustomDomain:
      primaryEndpoint?.domainType === "custom" ? primaryEndpoint.customDomain : undefined,
    primaryDomainType: primaryEndpoint?.domainType ?? "free",
  };
}

export async function listProjectRouteRows(projectId: string): Promise<Domain[]> {
  return repos.domain.listByProject(projectId);
}

export function deriveProjectRouteState(
  project: RouteStateProject,
  opts?: { projectDomains?: Domain[] },
): ProjectRouteState {
  const projectDomains = normalizeProjectRouteRows(opts?.projectDomains ?? []);
  const publicEndpoints = projectDomains
    .map((domain) => routeRowToEndpoint(domain))
    .filter((endpoint): endpoint is ProjectRouteEndpoint => endpoint !== null);

  return buildRouteState(project, projectDomains, publicEndpoints);
}

export function deriveNextProjectRouteState(
  project: RouteStateProject,
  input: {
    projectDomains?: Domain[];
    nextPublicEndpoints?: NextPublicEndpointsInput;
    slug?: string | null;
    customDomain?: string | null;
  },
): ProjectRouteState {
  const currentState = deriveProjectRouteState(project, {
    projectDomains: input.projectDomains,
  });

  // The one funnel every SUBMITTED project route passes through (project create /
  // ensure / update, POST /deployments/build/access), so the custom-hostname shape
  // gate belongs here rather than in each caller — a new write path can't reopen
  // #342 by forgetting to call it. Only the INCOMING values are checked, and only
  // where they introduce a hostname the project doesn't already have: stored rows
  // arrive through `projectDomains` and are echoed back by every save, so a project
  // holding a bad hostname keeps reading, deploying and editing.
  assertValidCustomDomain(input.customDomain);
  assertValidCustomDomains([{ publicEndpoints: input.nextPublicEndpoints }], {
    known: [
      ...currentState.projectDomains.map((domain) => domain.hostname),
      ...currentState.publicEndpoints.map((endpoint) => endpoint.hostname),
    ],
  });
  const routing = syncStoredPublicEndpoints({
    current: currentState.publicEndpoints,
    next: input.nextPublicEndpoints,
    slug: input.slug ?? project.slug,
    customDomain: input.customDomain,
    projectDomains: currentState.projectDomains,
  });

  return buildRouteState(
    project,
    currentState.projectDomains,
    draftEndpointsWithIds(currentState.projectDomains, routing.publicEndpoints),
  );
}

export async function resolveProjectRouteState(
  project: ProjectRouteProject,
  opts?: { projectDomains?: Domain[] },
): Promise<ProjectRouteState> {
  const projectDomains = opts?.projectDomains ?? (await listProjectRouteRows(project.id));
  return deriveProjectRouteState(project, { projectDomains });
}

export async function persistProjectRouteState(
  projectId: string,
  publicEndpoints: StoredPublicEndpoint[],
  projectDomains?: Domain[],
  opts?: { preserveCustomDomains?: boolean },
): Promise<void> {
  await syncProjectPublicRoutes({
    projectId,
    endpoints: publicEndpoints,
    currentDomains: projectDomains,
    preserveCustomDomains: opts?.preserveCustomDomains,
  });
}

type ProjectRouteWriteInput = {
  projectDomains?: Domain[];
  nextPublicEndpoints?: NextPublicEndpointsInput;
  slug?: string | null;
  customDomain?: string | null;
  /** Deploy-only: keep custom-domain configuration omitted from the snapshot.
   * Editors leave this unset so explicit removals still apply. */
  preserveCustomDomains?: boolean;
};

/** Validate the intended routes before callers persist project field changes.
 * Both editors and deploy-time default routes use this same owner and baseline. */
export async function prepareProjectRouteState(
  project: ProjectRouteProject & Pick<Project, "organizationId" | "workspaceId">,
  input: ProjectRouteWriteInput,
): Promise<ProjectRouteState> {
  const projectDomains = input.projectDomains ?? (await listProjectRouteRows(project.id));
  const nextState = deriveNextProjectRouteState(project, {
    ...input,
    projectDomains,
  });
  await assertFreeEndpointsAllowed(project.organizationId, nextState.publicEndpoints, {
    workspaceId: project.workspaceId,
    knownHostnames: projectDomains.map(domain => domain.hostname),
  });
  return nextState;
}

export async function syncProjectRouteState(
  project: ProjectRouteProject & Pick<Project, "organizationId" | "workspaceId">,
  input: ProjectRouteWriteInput,
): Promise<ProjectRouteState> {
  const nextState = await prepareProjectRouteState(project, input);
  await persistProjectRouteState(project.id, nextState.publicEndpoints, nextState.projectDomains, {
    preserveCustomDomains: input.preserveCustomDomains,
  });
  const refreshedDomains = await listProjectRouteRows(project.id);
  return deriveProjectRouteState(project, { projectDomains: refreshedDomains });
}

/**
 * Re-apply a single-app project's LIVE routes after a domain/port edit so the
 * change takes effect immediately instead of waiting for the next deploy
 * (`syncProjectRouteState` only writes DB rows). Best-effort: the rows are
 * already committed, so a routing failure just defers to the next deploy.
 *
 * `previousHostnames` are the hostnames tracked BEFORE the edit; any that are
 * gone now get their live route torn down.
 *
 * Self-hosted uses the routing provider (nginx/openresty), resolving the
 * upstream from the active deployment's container (docker) or the host (bare).
 * Cloud re-applies via the runtime's page/workspace primitives.
 *
 * Static-path routes (served straight from the web root) are left to the next
 * deploy — they have no live upstream to point at here.
 */
export interface ReapplyProjectLiveRoutesOptions {
  webhookEdit?: WebhookRouteEdit;
  /** Observe a started replacement before its runtime identity is committed. */
  serviceRuntime?: ServiceRuntimeOverride;
  /**
   * The self-app (control plane) project legitimately routes its public
   * hostname to its OWN dashboard port on loopback — that's the whole point
   * of self-deploy.ts. Startup may pass this directly; request handlers must
   * first authorize with `canRouteSelfApp`. It must never be derived only from
   * `project.appTemplateId`, which is
   * client-writable via the ordinary create/update project APIs and would
   * let any project forge its way past the reserved-port guard.
   */
  isSelfApp?: boolean;

  /** Report skipped routes to a repair action as well as the server log. */
  onWarning?: (message: string) => void;
  onLog?: (message: string) => void;

  /**
   * The caller runs its own managed-edge (`*.opsh.io`) sync, so skip the one below.
   *
   * Two callers already do — `updateProject` follows with `syncProjectManagedEdge`
   * (which covers ALL of the project's managed hostnames, not just the new ones) and
   * the self-register wizard fronts this with `ensureManagedEdgeProxy`. Without this,
   * a newly-added free domain is synced TWICE per edit, and the two calls overlap
   * because the sync below is fire-and-forget: whichever loses the race issues a
   * second challenge, which RESETS the token upstream and makes the other's check
   * fail against a token that no longer exists. The route ends up fine and the
   * project shows "Action Required" anyway.
   *
   * Default false, deliberately: the callers that own their own sync are the
   * exception (`self-deploy`, the migration orchestrator and the per-service paths
   * all rely on the sync below being the only one), so opting OUT keeps a new caller
   * correct by default.
   */
  managedEdgeSyncedByCaller?: boolean;
}

/**
 * True when a resolved upstream must NOT be used for a public route: a
 * loopback host pointed at a reserved control-plane/mgmt port (the admin
 * API, the dashboard, or the unauthenticated OpenResty mgmt port) would
 * expose an internal service to the internet. `isSelfApp` is the one
 * exception — the control-plane project's own route to itself.
 */
export function shouldRefuseLoopbackRoute(
  host: string,
  port: number,
  opts: ReapplyProjectLiveRoutesOptions = {},
): boolean {
  const ownDashboard = opts.isSelfApp && port === (env.OPENSHIP_DASHBOARD_PORT || 3001);
  return isLoopbackHost(host) && isReservedLoopbackPort(port) && !ownDashboard;
}

export async function reapplyProjectLiveRoutes(
  project: Pick<
    Project,
    | "id"
    | "slug"
    | "port"
    | "workspaceId"
    | "activeDeploymentId"
    | "organizationId"
    | "webhookDomain"
    | "routeStrategy"
    // Needed to re-emit a STATIC route live (see resolveDeploymentStaticRoot): a
    // path-targeted domain serves files, so it needs a doc root, not an upstream.
    // `workloadType` rides along so the static-root resolver can tell a worker
    // (hasServer=false, but a real container) apart from a static site (#538-B).
    | "hasServer"
    | "workloadType"
    | "outputDirectory"
    // Carries `proxy` (upload limit, timeouts) through to reconcileProjectRoutes,
    // so raising a limit applies on save instead of waiting for a redeploy.
    | "routingConfig"
  > &
    Partial<Pick<Project, "compositeRoutes">>,
  previousHostnames: string[],
  opts: ReapplyProjectLiveRoutesOptions = {},
): Promise<AppliedRoutes | void> {
  const warn = (message: string) => {
    errorDiagnostics.warn("platform/engine/modules/domains/project-route.service", message);
    opts.onWarning?.(message);
  };
  if (!project.activeDeploymentId) return;
  const deployment = await findActiveDeployment(project);
  if (!deployment) {
    warn(`[project-route] ${project.slug}: no active deployment row — skipping live route re-apply`);
    return;
  }
  const isCloud = (await resolveProjectLiveDeployTarget(project, deployment)).deployTarget === "cloud";

  // Read the project's rows ONCE. `state` needs the project-level subset;
  // `allDomainRows` keeps the service-scoped ones too, because the canonical row
  // (which may well be a service's) is what makes the multi-service upstream
  // fallback agree with the project's access URL — see pickProjectPortOwner.
  const allDomainRows = await listProjectRouteRows(project.id);
  const state = await resolveProjectRouteState(
    { id: project.id, slug: project.slug },
    { projectDomains: allDomainRows },
  );
  // The self-app's dashboard may already own its domain and durable port claim.
  // Its ordinary service applier intentionally does not manage control-plane
  // containers, so the explicitly authorized self-app path covers that row too.
  const current = opts.isSelfApp
    ? [...allDomainRows].sort(comparePublicRouteRows)
    : normalizeProjectRouteRows(state.projectDomains);
  const currentByHostname = new Map(current.map((d) => [d.hostname.toLowerCase(), d]));
  // The complete topology writer handles these hosts after this per-domain
  // pass. Keep them in currentByHostname for removal/sync decisions, but never
  // replace their path rules with a temporary root-only vhost.
  const topologyHostnames = new Set(
    project.compositeRoutes?.map((route) => route.hostname.toLowerCase()),
  );
  // domainType isn't retained for a dropped row — infer managed vs custom from
  // the base-domain suffix so cloud teardown targets the right primitive.
  const removes: RouteRemove[] = previousHostnames
    .filter((h) => !currentByHostname.has(h.toLowerCase()))
    .map((hostname) => ({ hostname, isCustomDomain: !managedHostnameToSlug(hostname) }));

  // Self-hosted: a dropped free (*.opsh.io) hostname leaves a stale slug→target
  // route on Openship Cloud's edge. Deregister it (best-effort) so the freed
  // slug is reusable and the old URL stops resolving. Cloud projects route their
  // managed subdomain INTERNALLY (page/workspace), reconciled by the cloud
  // branch below — so this teardown is self-hosted only.
  if (!isCloud) {
    const droppedSlugs = removes
      .map((r) => managedHostnameToSlug(r.hostname))
      .filter((s): s is string => !!s);
    if (droppedSlugs.length > 0) {
      const result = await deregisterManagedEdgeRoutes(droppedSlugs, {
        organizationId: project.organizationId,
      }).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/project-route.service"); return null; });
      if (result && result.failures.length > 0) {
        warn(
          `[project-route] ${project.slug}: managed edge deregister failed for ${result.failures.join(", ")}`,
        );
      }
    }
  }

  // Cloud: no upstream resolution — the workspace/page owns routing by port.
  if (isCloud) {
    // Docker's following topology pass publishes each complete table once.
    // Writing root-only routes here would temporarily erase its path rules.
    const registers: RouteRegister[] = [];
    await reconcileProjectRoutes(project, {
      deployment,
      registers,
      removes,
      onWarning: opts.onWarning,
      onLog: opts.onLog,
    });
    return;
  }

  // Self-hosted: resolve the deployment's routing + runtime ONCE (the same
  // resolver deploy/delete use), then compute each upstream from the container.
  // Held for the `finally` below: a remote-server platform binds a
  // Docker-over-SSH loopback bridge that only `dispose` closes, and this runs on
  // every live route edit. Releasing it leaves `routing` fully usable — dispose
  // touches the docker transport, while routing drives the box through the pooled
  // SSH executor.
  const resolved = await resolveDeploymentPlatform((deployment.meta ?? {}) as DeploymentMeta, {
    organizationId:
      opts.isSelfApp && (deployment.meta as DeploymentMeta | null)?.deployTarget === "local"
        ? ((await boxOwningOrgId()) ?? undefined)
        : deployment.organizationId,
  });
  const { routing, runtime } = resolved.platform;
  const { effectiveTarget, serverId } = resolved;
  try {
    // Register the managed (*.opsh.io) hostnames that are NEW in this edit on
    // Openship Cloud's edge — the "add" half. Oblien's edge has NO route EDIT
    // (only sync + deregister), so a slug change is drop-old (deregistered above)
    // + add-new (here). PER-ROUTE by design: only hostnames absent from
    // `previousHostnames` are synced — symmetric with the dropped-slug deregister
    // above — so editing ONE route never re-hits Oblien (or re-resolves the target
    // host) for the project's OTHER, unchanged routes. A target-host change on an
    // UNCHANGED hostname (e.g. a server move) is re-synced by the deploy path, not
    // here. Best-effort, but awaited: returning while this remote writer was
    // still alive let project deletion remove the route and then watch this task
    // recreate it without any surviving project/orphan record.
    const previouslyPresent = new Set(previousHostnames.map((h) => h.toLowerCase()));
    const syncAddedManagedEdge = async () => {
      if (opts.managedEdgeSyncedByCaller) return;
      // NOT filtered by target kind. The edge route is `<slug>.opsh.io` → this
      // server's :80; what the vhost then does with the request — proxy to a
      // container or serve files — is decided locally and is none of Cloud's
      // business. Excluding path targets here meant a free domain on a STATIC
      // project registered nothing on the edge, so the URL resolved to the
      // wildcard with no origin: the free domain worked for proxied projects and
      // silently did nothing for static ones.
      const addedTargets = current
        .filter((d) => !previouslyPresent.has(d.hostname.toLowerCase()))
        .map((d) => ({ hostname: d.hostname, subdomain: managedHostnameToSlug(d.hostname) }))
        .filter((t): t is { hostname: string; subdomain: string } => !!t.subdomain);
      if (addedTargets.length === 0) return;
      const result = await syncManagedEdgeRoutes(addedTargets, {
        organizationId: project.organizationId,
        serverId: serverId ?? undefined,
      }).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/project-route.service"); return null; });
      if (result && result.failures.length > 0) {
        warn(
          `[project-route] ${project.slug}: managed edge sync failed for ${result.failures.join(", ")}`,
        );
      }
    };

    const storedRows = await repos.service.listByDeployment(deployment.id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/project-route.service"); return []; });
    const replacement = opts.serviceRuntime;
    const replacedRow = replacement
      ? storedRows.find((row) => row.serviceId === replacement.serviceId)
      : undefined;
    const containerId =
      replacement && replacedRow?.containerId && replacedRow.containerId === deployment.containerId
        ? replacement.containerId
        : deployment.containerId;
    // The `"compose"` sentinel means the release has no single container a
    // project-level question resolves to. It is NOT a container id — passing it to a
    // runtime is what this guard exists to stop.
    const primaryContainerId = isRealContainerRef(containerId) ? containerId : null;

    /**
     * A multi-service release routes a project-level domain through the SERVICE that
     * owns the route's port (see project-service-upstream.ts).
     *
     * For an ADOPTED (in-place migrated) release this is the only upstream there is:
     * both re-attach paths store the sentinel, so the sentinel branch below used to
     * drop every project-level route with a warning — a migrated project's domain
     * verified, took a certificate and never got a vhost (#618).
     *
     * Tried BEFORE the release's own primary container, and only for a port some
     * service actually declares. That container is `pickPrimaryServiceId` over the
     * same services, which the port match's own tie-break reuses — so where both can
     * answer they agree, and where they don't the operator's port is the better
     * answer. An unmatched port falls through to the primary container exactly as it
     * did before, and is skipped (never guessed onto a service) when there isn't one.
     */
    const liveRows = withServiceRuntimeOverride(storedRows, opts.serviceRuntime);
    const serviceDefs = await repos.service.listByProject(project.id);
    const serviceUpstreams =
      serviceDefs.length > 0
        ? {
            services: serviceDefs,
            rowByService: new Map(liveRows.map((row) => [row.serviceId, row])),
            domainRows: allDomainRows,
          }
        : null;

    if (!primaryContainerId && !serviceUpstreams) {
      // No primary container AND no service with one either: there is genuinely
      // nothing to point a project-level route at. Still tear down any dropped
      // hostnames on the correct host.
      warn(
        `[project-route] ${project.slug}: deployment ${deployment.id} has no containerId (target=${effectiveTarget}) — skipping single-app route registration`,
      );
      await reconcileProjectRoutes(project, {
        onWarning: opts.onWarning,
        onLog: opts.onLog,
        routing,
        hostPortTarget: resolved.hostPortTarget,
        ...(resolved.platform.executor
          ? { edgeProxy: edgeProxyFor(resolved.platform.executor, "openresty", { ours: true }) }
          : {}),
        removes,
      });
      await pushProjectRules(project.id, serverId ?? null, previousHostnames).catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/project-route.service");
      });
      // Shared-dict state is RAM: the analytics collection switches have to be re-pushed
      // whenever routing is applied, or an nginx restart silently reverts them to off.
      await pushProjectAnalyticsConfig(project.id, serverId ?? null, previousHostnames).catch(
        (diagnosticFailure) => {
          observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/project-route.service");
        },
      );
      await syncAddedManagedEdge();
      return;
    }

    const resolveTargetUrl = async (port: number, hostname: string, serviceId?: string) => {
      const strategy = resolveRouteStrategy(project.routeStrategy);
      // The port's owning SERVICE first, then the release's own primary container.
      // Both are attempted rather than one or the other, so nothing that resolved
      // before this change stops resolving: a compose release whose service rows have
      // lost their container ids falls back to exactly the upstream it used.
      //
      // Either way the dial itself is `resolveLiveUpstreamUrl`'s call — loopback-port
      // reads the container's published host port LIVE; bare / no-host-port fall back
      // to the container IP (or 127.0.0.1 bare).
      let url: string | null = null;
      let containerId = primaryContainerId ?? undefined;
      let owner: { serviceId: string | null; containerPort: number } = {
        serviceId:
          liveRows.find((row) => row.containerId === primaryContainerId)?.serviceId ?? null,
        containerPort: port,
      };
      if (serviceUpstreams) {
        const serviceResolved = await resolveProjectServiceUpstream({
          strategy,
          runtime,
          port,
          ...serviceUpstreams,
          ...(serviceId
            ? { services: serviceUpstreams.services.filter((service) => service.id === serviceId) }
            : {}),
          requireLiveObservation: true,
        });
        if (serviceResolved) {
          // Say WHICH service the domain ended up pointed at, and at WHAT. Silence
          // here is what made #618 undiagnosable from outside: a verified domain
          // holding a certificate with no vhost looks the same whichever step dropped
          // it, and a route pointed at the wrong sibling port looks like an app bug.
          console.log(
            `[project-route] ${project.slug}: ${hostname} → service "${serviceResolved.owner.serviceName}" ` +
              `at ${serviceResolved.url} (port ${port}, matched by ${serviceResolved.owner.via})`,
          );
          url = serviceResolved.url;
          containerId =
            serviceUpstreams.rowByService.get(serviceResolved.owner.serviceId)?.containerId ??
            undefined;
          owner = {
            serviceId: serviceResolved.owner.serviceId,
            containerPort: serviceResolved.owner.containerPort,
          };
        }
      }
      if (!url && primaryContainerId) {
        url = await resolveLiveUpstreamUrl({
          strategy,
          runtime,
          containerId: primaryContainerId,
          containerPort: port,
          requireLiveObservation: true,
        });
      }
      if (!url) {
        // Name the ports that ARE on offer. "no upstream for port 8443" alone is what
        // left #618 to be diagnosed by hand from `ls sites-enabled`; the operator's fix
        // is to correct the route's Mapped-to value, and this says to what.
        const offered = serviceUpstreams
          ? `, services offer ${describeCandidatePorts(serviceUpstreams)}`
          : "";
        warn(
          `[project-route] ${project.slug}: could not resolve an upstream for ${hostname} on port ${port} ` +
            `(primary container ${primaryContainerId ?? "none"}${offered}, ` +
            `target=${effectiveTarget}, server=${serverId ?? "local"})`,
        );
        return null;
      }
      // Never proxy a public route at a reserved control-plane/mgmt port on the
      // host loopback — that would expose the admin API (env.PORT) or the
      // unauthenticated OpenResty mgmt port (9145). Only guards loopback: a
      // container's own bridge IP:<port> is the app's, not ours. The self-app is
      // exempt (see ReapplyProjectLiveRoutesOptions.isSelfApp).
      const m = url.match(/^https?:\/\/([^:/]+):(\d+)$/);
      if (m && shouldRefuseLoopbackRoute(m[1], Number(m[2]), opts)) {
        warn(
          `[project-route] ${project.slug}: refusing reserved loopback upstream port ${m[2]} for a public route`,
        );
        return null;
      }
      const observed = observedLoopbackPublishFromUrl({
        targetUrl: url,
        containerId,
        serviceId: owner.serviceId,
        containerPort: owner.containerPort,
      });
      return { url, observed, owner };
    };

    // Where a path-targeted (static) domain serves its files from — the SAME
    // resolver the post-deploy output probe uses, so the vhost and the check that
    // audits it can never disagree about the directory.
    const staticRootBase = resolveDeploymentStaticRoot(deployment, project);
    // Some static uploads are served by an nginx container, not an extracted host
    // directory. Their root route follows the recorded primary container's service;
    // picking any service on port 80 could send it to an unrelated sibling (#879).
    const staticContainerService =
      resolveWorkload(project.workloadType, project.hasServer) === "static" &&
      runtime.name === "docker" &&
      primaryContainerId &&
      !isArtifactRef(primaryContainerId)
        ? serviceDefs.find(
            (service) =>
              service.enabled !== false &&
              serviceUpstreams?.rowByService.get(service.id)?.containerId === primaryContainerId,
          )
        : undefined;

    const registers: RouteRegister[] = [];
    /**
     * The project's vercel.json rules, for EVERY project shape.
     *
     * `applyProjectRouting` also compiles them, but only for the 1-static + 1-server
     * monorepo `planCompositeRoute` recognises — so a lone static site or a single app
     * had its redirects, headers and URL shape silently dropped, which is most projects.
     * This is the per-domain surface, so it is where the general case belongs.
     *
     * Deliberately NO `backendTargetUrl`. Which upstream a path rewrite (`/api/(.*)` →
     * `/api/index.js`, a function on Vercel) belongs to is a TOPOLOGY question this
     * per-domain loop cannot answer: passing the domain's own upstream would, on a
     * composite monorepo, point `/api/` at the FRONTEND. `applyProjectRouting` runs
     * afterwards and would overwrite it — but it is best-effort, so a failure there
     * would leave that wrong upstream live. Rewrites needing a backend are therefore
     * left to the path that knows the topology; a full-URL rewrite needs no backend and
     * still compiles here, and a single app already receives `/api/…` via `location /`.
     */
    const routingFields = compileProjectRoutingFields(project.routingConfig);

    for (const domain of current) {
      if (domain.operatorManagedOrigin) continue;
      if (topologyHostnames.has(domain.hostname.toLowerCase())) continue;
      const redirectHost = resolveRouteRedirect(domain, currentByHostname.keys(), currentByHostname);
      const common = {
        hostname: domain.hostname,
        isCustomDomain: domain.domainType === "custom",
        ...(redirectHost ? { redirectHost } : {}),
      };

      // Prefer a real host artifact for path targets. A container-served static
      // root instead enters the same proxy/ownership checks as an explicit port.
      // Filesystem subpaths cannot be treated as a container's HTTP root.
      if (domain.targetPath && staticRootBase) {
        try {
          // Same call the deploy path's route registration and the output probe
          // make — one rule for "which directory does this path serve".
          registers.push({
            ...common,
            ...routingFields,
            staticRoot: resolveServedStaticPath(staticRootBase, domain.targetPath),
          });
        } catch (err) {
          observeCaughtError(err, "platform/engine/modules/domains/project-route.service");
          // A `../` in the operator's route path. Refuse this ONE route; the rest of
          // the re-apply (and the project's other domains) must still go through.
          warn(
            `[project-route] ${project.slug}: refusing ${domain.hostname} — ${safeErrorMessage(err)}`,
          );
        }
        continue;
      }

      // A Compose project's legacy scalar port is not a declaration for this
      // domain. It can be stale, or belong to a different service. Require the
      // operator's mapped port rather than forwarding to an arbitrary sibling.
      let port = domain.targetPort ?? (serviceUpstreams && !opts.isSelfApp ? null : project.port);
      let targetServiceId: string | undefined;
      if (domain.targetPath) {
        if (domain.targetPath !== "/" || !staticContainerService) {
          warn(
            `[project-route] ${project.slug}: no static root for ${domain.hostname} (path ${domain.targetPath}) — skipping`,
          );
          continue;
        }
        port = resolveServicePort(staticContainerService);
        targetServiceId = staticContainerService.id;
      }
      if (!port && redirectHost) {
        // A redirect serves nothing of its own, so it needs no upstream port (#1418).
        registers.push({ ...common, notFound: true });
        continue;
      }
      if (!port) {
        warn(
          `[project-route] ${project.slug}: select a target port for ${domain.hostname} in Domains & Routes` +
            (serviceUpstreams
              ? `; services offer ${describeCandidatePorts(serviceUpstreams)}`
              : "") +
            " — route skipped",
        );
        continue;
      }
      const target = await resolveTargetUrl(port, domain.hostname, targetServiceId);
      if (!target) continue;
      if (domain.serviceId && domain.serviceId !== target.owner.serviceId) {
        warn(
          `[project-route] ${project.slug}: ${domain.hostname} does not map to its owning service — route skipped`,
        );
        continue;
      }
      registers.push({
        ...common,
        ...routingFields,
        targetUrl: target.url,
        ...(target.observed ? { observedLoopbackPublishes: [target.observed] } : {}),
      });
    }

    // The webhook-proxy location is re-attached automatically for the project's
    // webhookDomain inside reconcileProjectRoutes.
    const applied = await reconcileProjectRoutes(project, {
      webhookEdit: opts.webhookEdit,
      onWarning: opts.onWarning,
      onLog: opts.onLog,
      routing,
      runtime,
      hostPortTarget: resolved.hostPortTarget,
      ...(resolved.platform.executor
        ? { edgeProxy: edgeProxyFor(resolved.platform.executor, "openresty", { ours: true }) }
        : {}),
      ...(opts.isSelfApp ? { controlPlanePort: env.OPENSHIP_DASHBOARD_PORT || 3001 } : {}),
      registers,
      removes,
    });

    // Re-sync per-route edge rules (rate-limit / ban / allow-deny) for the current
    // hostnames. Best-effort — the DB is the source of truth; a failure defers to
    // the next reconcile. previousHostnames clears rules for any dropped hostname.
    await pushProjectRules(project.id, serverId ?? null, previousHostnames).catch((diagnosticFailure) => {
      observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/project-route.service");
    });
    // Shared-dict state is RAM: the analytics collection switches have to be re-pushed
    // whenever routing is applied, or an nginx restart silently reverts them to off.
    await pushProjectAnalyticsConfig(project.id, serverId ?? null, previousHostnames).catch(
      (diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "platform/engine/modules/domains/project-route.service");
      },
    );

    // Register the newly-added managed slug(s) on the cloud edge (the "add" half
    // of the edit; dropped slugs were deregistered above). Per-route — unchanged
    // hostnames are not re-synced.
    await syncAddedManagedEdge();
    return applied;
  } finally {
    disposePlatform(resolved);
  }
}
