/**
 * Single entry point for (re)applying a project's LIVE routes on a mutation
 * (service edit/delete, single-app publicEndpoints edit, webhook-domain set).
 *
 * Every edit path funnels through here so the routing surface is chosen ONCE,
 * consistently, and the webhook-proxy + best-effort semantics live in one place
 * rather than being copy-pasted per caller:
 *   - cloud project      → the runtime's page/workspace primitives
 *                          (cloud-route.service).
 *   - self-hosted target → the DEPLOYMENT'S OWN routing provider (the local box,
 *                          or a remote server/sandbox over SSH) resolved via
 *                          resolveDeploymentRuntime — never the global
 *                          platform() singleton, which only ever targets the
 *                          orchestrator's local openresty.
 *
 * Callers compute the targets (the upstream differs: a service uses its
 * container-row IP, a single-app uses the deployment container IP, the webhook
 * domain uses the primary service IP) and hand them here; the dispatch, the
 * webhook-proxy re-attach, and the error tolerance are shared.
 *
 * Best-effort: the DB row is already committed by the caller, so a routing
 * failure logs and defers to the next deploy rather than failing the request.
 */

import { registerProjectRoute } from "@repo/platform/engine/lib/project-route-registration";
import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { repos, type Deployment } from "@repo/db";
import type {
  EdgeProxyApi,
  Platform,
  RouteProxyLocation,
  RouteRedirect,
  RouteHeaderRule,
  RouteHostRedirect,
} from "@repo/adapters";
import { edgeProxyFor } from "@repo/adapters";
import { AppError, safeErrorMessage, sanitizeProxySettings, type RoutingConfig } from "@repo/core";
import { platform } from "./platform-config";
import { activeDeploymentForProject, findActiveDeployment } from "./active-deployment";
import { readDeployMeta, resolveProjectLiveDeployTarget } from "../modules/projects/project-deploy-target";
import {
  disposePlatform,
  resolveDeploymentPlatform,
  type DeploymentMeta,
  type ResolvedDeploymentPlatform,
} from "./deployment-runtime";
import {
  removeCloudProjectRoute,
  type CloudRouteProject,
} from "./cloud-route.service";
import { webhookRouteOptions } from "./webhook-route";
import type { HostPortTargetIdentity } from "./host-port-target";
import {
  loopbackHostPortFromUrl,
  reserveObservedLoopbackPublishes,
  type ObservedHostPortRuntime,
  type ObservedLoopbackPublish,
} from "../modules/deployments/observed-host-port-claims";
import {
  convergeTargetHostPortClaimsUnlocked,
  prepareTargetPinnedHostPorts,
  withHostPortTargetLock,
} from "../modules/deployments/pinned-host-ports";

export interface RouteReconcileProject extends CloudRouteProject {
  webhookDomain?: string | null;
  /**
   * The project's routing config. Read here for `proxy` (upload limit, timeouts,
   * buffering, gzip) so EVERY live route apply picks it up from one place —
   * per-caller threading is how a domain edit and a redeploy end up emitting
   * different vhosts for the same project.
   */
  routingConfig?: RoutingConfig | null;
}

export interface RouteRegister {
  hostname: string;
  /** Self-hosted upstream, e.g. `http://<ip>:<port>`. Required for self-hosted. */
  targetUrl?: string;
  /**
   * Serve this domain's `/` from FILES on the host instead of proxying to an
   * upstream — `root <dir>; try_files $uri $uri/ /index.html;`.
   *
   * Mutually exclusive with `targetUrl`, and it composes with `proxyLocations`:
   * `registerRoute` emits the extra path-prefix locations before `location /`, so a
   * static frontend at `/` alongside a backend at `/api/` is ONE vhost with no web
   * server of its own. Self-hosted only — Oblien runs the workload on cloud, so
   * there is no host directory to serve and those keep a served container.
   */
  staticRoot?: string;
  /** Only explicit path locations serve traffic; unmatched paths return 404. */
  notFound?: true;
  /** Cloud target port (workspace expose / domains.connect). */
  port?: number;
  isCustomDomain: boolean;
  /**
   * Composite single-domain routing compiled from the project's vercel.json
   * (`compileVercelRouting`): extra path-proxy locations (e.g. `/api/` → backend),
   * redirects, and response headers. Passed straight to `registerRoute`.
   */
  proxyLocations?: RouteProxyLocation[];
  redirects?: RouteRedirect[];
  headerRules?: RouteHeaderRule[];
  /** vercel.json `cleanUrls` / `trailingSlash`. Honoured for a `staticRoot` route only
   *  (registerRoute enforces that) — a proxied app's framework owns its URL shape. */
  cleanUrls?: boolean;
  /** Missing static paths serve index.html unless explicitly disabled. */
  spaFallback?: boolean;
  trailingSlash?: boolean;
  /**
   * Canonical redirect to another host instead of serving (see
   * RouteConfig.redirectHost). Carried on the LIVE path too, so turning a
   * redirect on or off takes effect on save rather than waiting for a redeploy —
   * the same treatment a domain/port edit already gets.
   */
  redirectHost?: RouteHostRedirect;
  /**
   * Stable workload ownership for every loopback upstream this vhost dials,
   * including `proxyLocations`. Required for loopback routes: a host-port URL
   * alone cannot identify which service/container port owns the bind.
   */
  observedLoopbackPublishes?: ObservedLoopbackPublish[];
}

export interface WebhookRouteEdit {
  hostname: string;
  enabled: boolean;
}

/** Only a completed edge write counts. A skipped or failed vhost is absent. */
export interface AppliedRoutes {
  appliedHostnames: ReadonlySet<string>;
  removedHostnames?: ReadonlySet<string>;
}

export interface RouteRemove {
  hostname: string;
  isCustomDomain: boolean;
}

export async function reconcileProjectRoutes(
  project: RouteReconcileProject,
  opts: {
    /** Active deployment — resolves the self-hosted routing host when `routing` isn't given. */
    deployment?: Deployment | null;
    /** Pre-resolved self-hosted routing (avoids a second resolveDeploymentRuntime). */
    routing?: Platform["routing"];
    /** Runtime on the same physical target, for live quarantine ownership proof. */
    runtime?: ObservedHostPortRuntime;
    /** Required alongside pre-resolved routing when a register dials loopback. */
    hostPortTarget?: HostPortTargetIdentity | null;
    /** Strict inventory for a pre-resolved routing target. */
    edgeProxy?: Pick<EdgeProxyApi, "listLoopbackUpstreamPortsStrict">;
    /** The control plane's dashboard port; set only for the self-app's own routes. */
    controlPlanePort?: number;
    registers?: RouteRegister[];
    webhookEdit?: WebhookRouteEdit;
    removes?: RouteRemove[];
    /** Repair actions surface best-effort failures without rolling back saved routes. */
    onWarning?: (message: string) => void;
    onLog?: (message: string) => void;
  },
): Promise<AppliedRoutes | void> {
  const warn = (message: string) => {
    errorDiagnostics.warn("platform/engine/lib/route-apply.service", message);
    opts.onWarning?.(message);
  };
  const edit = opts.webhookEdit;
  const requested = edit
    ? (opts.registers ?? []).filter(r => r.hostname.toLowerCase() === edit.hostname)
    : opts.registers ?? [];
  const dropped = edit ? [] : opts.removes ?? [];
  if (requested.length === 0 && dropped.length === 0) return;

  if (opts.deployment && !activeDeploymentForProject(project, opts.deployment)) {
    throw new AppError("The active deployment changed. Refresh the project and retry routing.", 409, "DEPLOYMENT_CHANGED");
  }
  const deployment = opts.deployment ?? await findActiveDeployment(project);
  const target = deployment
    ? await resolveProjectLiveDeployTarget(project, deployment)
    : readDeployMeta(project, null);

  // Cloud: page/workspace primitives. The webhook proxy is an nginx concern, so
  // it does not apply here (cloud webhook delivery uses a different path).
  if (target.deployTarget === "cloud") {
    const removedHostnames = new Set<string>();
    for (const r of dropped) {
      if (await removeCloudProjectRoute(project, r)) removedHostnames.add(r.hostname.toLowerCase());
    }
    if (requested.length) {
      // Recompile the desired project table once. A per-domain root-only write
      // would erase rewrites, headers and composite service routes during retry.
      const { applyProjectRouting } = await import("../modules/domains/routing-apply.service");
      await applyProjectRouting(project.id, { onWarning: opts.onWarning, onLog: opts.onLog });
      for (const route of requested) opts.onLog?.(`Applied route ${route.hostname}.`);
    }
    if (removedHostnames.size) return { appliedHostnames: new Set<string>(), removedHostnames };
    return;
  }

  // Apply ownership before resolving a server, including fallback removals and
  // callers that build register/remove lists directly from endpoint changes.
  const domains = await repos.domain.listByProject(project.id);
  const operators = new Set(domains.filter(d => d.operatorManagedOrigin).map(d => d.hostname.toLowerCase()));
  const managed = (route: { hostname: string }) => !operators.has(route.hostname.toLowerCase());
  const registers = requested.filter(managed);
  const removes = dropped.filter(managed);
  if (!registers.length && !removes.length) return;

  // Self-hosted: the deployment's own routing provider, resolved once.
  //
  // `resolved` is held so its transport can be released in the `finally` below:
  // resolving a platform for a REMOTE server eagerly binds a Docker-over-SSH
  // loopback bridge, and this path only ever wanted `.routing` — so it was
  // binding a listener per route apply and never closing it.
  let resolved: ResolvedDeploymentPlatform | null = null;
  if (!opts.routing && deployment) {
    resolved = await resolveDeploymentPlatform((deployment.meta ?? {}) as DeploymentMeta, {
      organizationId: deployment.organizationId,
    });
  }
  const routing = opts.routing ?? resolved?.platform.routing ?? null;
  try {
    if (!routing) {
      // No deployment routing to resolve (e.g. the active deployment was already
      // destroyed, clearing activeDeploymentId). We can't safely REGISTER to an
      // unknown host, but a stray vhost from a prior deploy lives on the local
      // orchestrator, so run REMOVES there — restoring the opportunistic teardown
      // the pre-consolidation code did unconditionally (otherwise the vhost is
      // orphaned → stale 502). On remote-server deploys the route isn't local, so
      // this is a harmless no-op.
      if (removes.length > 0) {
        // Teardown runs against the API's OWN routing context. For a single-box
        // install that IS the edge; for a containerized API or a remote/takeover'd
        // target it isn't, so the stray vhost may actually live on another host and
        // these removes are a no-op there. Non-fatal either way, but log it so an
        // orphaned vhost that survives isn't mistaken for a completed teardown.
        warn(
          `[route-apply] no deployment routing resolved — running ${removes.length} route removal(s) ` +
            `against the API's own edge context; a remote/takeover'd edge may retain the vhost until redeploy`,
        );
        const local = platform().routing;
        for (const r of removes) {
          await local
            .removeRoute(r.hostname)
            .catch((err) =>
              { observeCaughtError(err, "platform/engine/lib/route-apply.service"); return warn(
                `[route-apply] fallback removeRoute ${r.hostname} failed (non-fatal): ${safeErrorMessage(err)}`,
              ); },
            );
        }
      }
      if (registers.length > 0) {
        warn(
          `[route-apply] no deployment routing resolved — ${registers.length} route(s) not applied (redeploy to re-sync)`,
        );
      }
      return;
    }

    const loopbackPublishesByRegister = new Map<RouteRegister, ObservedLoopbackPublish[]>();
    const dialledLoopbackPorts = new Set<number>();
    const missingOwnershipPorts = new Set<number>();
    for (const register of registers) {
      // A canonical host redirect emits no upstream locations. A static route
      // emits only its explicit proxyLocations; its targetUrl (when supplied by
      // an older caller) is not rendered as location `/` and must not pin a port.
      const renderedUrls = register.redirectHost
        ? []
        : [
            ...(register.staticRoot ? [] : [register.targetUrl]),
            ...(register.proxyLocations?.map((location) => location.targetUrl) ?? []),
          ];
      const registerPorts = new Set<number>();
      for (const url of renderedUrls) {
        const port = loopbackHostPortFromUrl(url);
        if (!port) continue;
        registerPorts.add(port);
        dialledLoopbackPorts.add(port);
      }
      const publishes = (register.observedLoopbackPublishes ?? []).filter((publish) =>
        registerPorts.has(publish.hostPort),
      );
      loopbackPublishesByRegister.set(register, publishes);
      const describedPorts = new Set(publishes.map((publish) => publish.hostPort));
      for (const port of registerPorts) {
        if (!describedPorts.has(port)) missingOwnershipPorts.add(port);
      }
    }
    // Keep the routing provider, strict inventory, and physical identity from
    // the same resolved platform. Removal-only and loopback→container-IP/static
    // mutations need this context too: they create no new loopback publish, but
    // they are exactly when an obsolete durable claim becomes reclaimable.
    const hostPortTarget = resolved?.hostPortTarget ?? opts.hostPortTarget ?? null;
    const readEdgePorts = routing.listLoopbackUpstreamPortsStrict;
    const edgeProxy = readEdgePorts
      ? {
          listLoopbackUpstreamPortsStrict: (options?: { refresh?: boolean }) =>
            readEdgePorts.call(routing, options),
        }
      : resolved?.platform.executor
        ? edgeProxyFor(resolved.platform.executor, "openresty", { ours: true })
        : (opts.edgeProxy ?? null);
    const claimContext =
      hostPortTarget && edgeProxy ? { target: hostPortTarget, edgeProxy } : undefined;

    let loopbackGuard:
      | {
          target: HostPortTargetIdentity;
          edgeProxy: Pick<EdgeProxyApi, "listLoopbackUpstreamPortsStrict">;
          publishes: ObservedLoopbackPublish[];
        }
      | undefined;
    if (dialledLoopbackPorts.size > 0) {
      // Reuse the per-vhost filtering above rather than rebuilding this list
      // against the global port set. Otherwise stray metadata attached to one
      // register could reserve a different register's port even though that
      // first vhost never renders it.
      const publishes = registers.flatMap(
        (register) => loopbackPublishesByRegister.get(register) ?? [],
      );
      if (missingOwnershipPorts.size > 0) {
        throw new Error(
          `Refusing loopback route without stable workload ownership for host port(s): ${[...missingOwnershipPorts].join(", ")}`,
        );
      }
      if (!hostPortTarget) {
        throw new Error("Refusing loopback route without a resolved physical host-port target");
      }
      if (!edgeProxy) {
        throw new Error("Refusing loopback route without a strict target edge inventory");
      }
      loopbackGuard = { target: hostPortTarget, edgeProxy, publishes };
    }

    const appliedHostnames = new Set<string>();
    const applyRoutes = async () => {
      if (loopbackGuard) {
        // A legacy/deleted DB row can leave a vhost with no durable claim. Import
        // every observed edge port into the canonical namespace before trusting a
        // stored/live upstream. An unreadable edge rejects here; it is never treated
        // as empty.
        await prepareTargetPinnedHostPorts({
          target: loopbackGuard.target,
          edgeProxy: loopbackGuard.edgeProxy,
        });
        // The collision gate is deliberately before removals and registrations.
        // A foreign owner conflict propagates; no route mutation occurs.
        await reserveObservedLoopbackPublishes({
          target: loopbackGuard.target,
          projectId: project.id,
          runtime: resolved?.platform.runtime ?? opts.runtime,
          publishes: loopbackGuard.publishes,
          controlPlanePort: opts.controlPlanePort,
        });
      }

      const webhook = webhookRouteOptions(
        edit ? (edit.enabled ? edit.hostname : null) : project.webhookDomain, hostPortTarget,
      );
      // Sanitized here, not trusted from the row: the API validates on write, but a
      // value could also have been seeded from a repo config or an older schema, and
      // this string is interpolated into generated nginx config.
      const proxy = sanitizeProxySettings(project.routingConfig?.proxy);
      const successfulPublishes: ObservedLoopbackPublish[] = [];

      const externalHosts = new Set(
        domains
          .filter(d => d.externalIngress).map(d => d.hostname),
      );

      for (const r of removes) {
        await routing
          .removeRoute(r.hostname)
          .catch((err) =>
            { observeCaughtError(err, "platform/engine/lib/route-apply.service"); return warn(
              `[route-apply] removeRoute ${r.hostname} failed (non-fatal): ${safeErrorMessage(err)}`,
            ); },
          );
      }

      for (const r of registers) {
        // Root routes need an upstream or static files. Explicit path tables
        // deliberately have neither: their unmatched requests return 404.
        if (!r.staticRoot && !r.targetUrl && !r.notFound) {
          warn(
            `[route-apply] no upstream or static root resolved for ${r.hostname} — route not applied (redeploy to re-sync)`,
          );
          continue;
        }
        const isWebhook = webhook && !r.redirectHost && r.hostname.toLowerCase() === webhook.webhookDomain;
        if (edit?.enabled && !isWebhook) continue;
        try {
          await registerProjectRoute(project, routing, {
            domain: r.hostname,
            tls: !externalHosts.has(r.hostname),
            // A custom domain's TLS is ours to terminate, so the edge must keep a :443
            // listener up for it even before its cert exists — otherwise HTTPS for it
            // falls through to the edge's 443 catch-all, which answers with a
            // domain-less placeholder cert and the branded not-found page, i.e. the
            // domain reads as unconfigured rather than pending (#308).
            // A free *.opsh.io host is fronted by Cloud's edge; not ours.
            terminatesTlsLocally: r.isCustomDomain && !externalHosts.has(r.hostname),
            // Preserve the planned root behavior: paths only, static files,
            // or the resolved upstream.
            ...(r.notFound
              ? { notFound: true as const }
              : r.staticRoot ? { staticRoot: r.staticRoot } : { targetUrl: r.targetUrl!,
                ...(opts.controlPlanePort && loopbackHostPortFromUrl(r.targetUrl) === opts.controlPlanePort
                  ? { controlPlaneDashboard: true } : {}) }),
            // Project-wide tunables, applied on the LIVE path too so raising an upload
            // limit takes effect on save rather than waiting for a redeploy — the same
            // treatment a domain/port edit already gets.
            ...(proxy ? { proxy } : {}),
            ...(isWebhook ? { webhookProxy: webhook.webhookProxy } : {}),
            ...(r.proxyLocations?.length ? { proxyLocations: r.proxyLocations } : {}),
            ...(r.redirects?.length ? { redirects: r.redirects } : {}),
            ...(r.headerRules?.length ? { headerRules: r.headerRules } : {}),
            ...(r.cleanUrls ? { cleanUrls: true } : {}),
            ...(r.spaFallback === undefined ? {} : { spaFallback: r.spaFallback }),
            ...(r.trailingSlash === undefined ? {} : { trailingSlash: r.trailingSlash }),
            ...(r.redirectHost ? { redirectHost: r.redirectHost } : {}),
          });
          appliedHostnames.add(r.hostname.toLowerCase());
          opts.onLog?.(`Applied route ${r.hostname} → ${r.notFound ? "configured paths (404 otherwise)" : r.staticRoot ?? r.targetUrl}.`);
          successfulPublishes.push(...(loopbackPublishesByRegister.get(r) ?? []));
        } catch (err) {
          observeCaughtError(err, "platform/engine/lib/route-apply.service");
          warn(
            `[route-apply] registerRoute ${r.hostname} failed (non-fatal): ${safeErrorMessage(err)}`,
          );
        }
      }

      if (claimContext) {
        try {
          await convergeTargetHostPortClaimsUnlocked({
            target: claimContext.target,
            projectId: project.id,
            // A failed best-effort registration is not desired live state. The
            // fresh edge scan below still retains any old route it can observe,
            // while a pre-reserved port that never became reachable is released.
            desiredPublishes: successfulPublishes,
            edgeProxy: claimContext.edgeProxy,
          });
        } catch (error) {
          observeCaughtError(error, "platform/engine/lib/route-apply.service");
          // The route mutation is already best-effort and the safe fallback is
          // to KEEP every claim. Surface the deferred cleanup without turning a
          // successfully committed DB edit into an HTTP failure.
          warn(
            `[route-apply] host-port claim convergence deferred (claims retained): ${safeErrorMessage(error)}`,
          );
        }
      }
    };

    if (claimContext) {
      await withHostPortTargetLock(claimContext.target, applyRoutes);
    } else {
      await applyRoutes();
    }
    return { appliedHostnames };
  } finally {
    // Only ours to release when we resolved it — a caller-supplied `opts.routing`
    // belongs to whoever built it and may still be in use after we return.
    disposePlatform(resolved);
  }
}
