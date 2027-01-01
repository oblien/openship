import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import type { Oblien, DomainRoute, FirewallState, PortRange, RoutesInput } from "oblien";
import { posix } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { AppError, SYSTEM } from "@repo/core";
import type { ManualCert, RouteConfig, SslResult, CommandExecutor, ProvisionLock } from "../types";
import type {
  RoutingProvider,
  SslProvider,
  ProvisionCertOptions,
  ProjectRouteCleanupResult,
} from "./types";
import { listCloudDomainRoutes, type CloudAdminProxy } from "./cloud-admin";
import { createCloudPagePublisher, getCloudPage } from "./cloud-page";
import { cloudPageHostnames } from "../runtime/cloud/page-hostnames";
import { CLOUD_DOCKER_ROUTE_ROOT } from "../runtime/cloud/docker-paths";
import { sq } from "../runtime/git-clone";
import { compileResolvedRoutingToOblien } from "../runtime/oblien-routing";
import { staticExportCopyCommand } from "./static-export";
import { probeStaticOutput, type StaticProbeOptions } from "../system/output-exists";
import { CLOUD_DOCKER_BRIDGE_PORT } from "../runtime/cloud/docker-bridge-source";
import { probePublicTlsCertificate } from "../system/tls-probe";

/** Older Page GET responses use flat fields; connect/renew and newer GETs use
 * the SDK's nested shape. Both must retain an explicit hostname binding. */
interface PageDomainInfo {
  domain?: string;
  customDomain?: string;
  ssl?: { status?: string | null; expiresAt?: string | null } | null;
  sslStatus?: string | null;
  sslExpiry?: string | null;
}

const normalizeHostname = (hostname: string) => hostname.trim().toLowerCase();

function allowsEdge(state: FirewallState, port: number): boolean {
  const covers = ({ start, end }: PortRange) => start <= port && port <= end;
  // Even an empty Edge list is authoritative, including a projected legacy policy.
  if (state.edge_port_ranges !== undefined) return state.edge_port_ranges.some(covers);
  return (
    state.private_ports.includes(-2) ||
    state.private_ports.includes(port) ||
    !!state.private_port_ranges?.some(covers)
  );
}

const disconnected = () =>
  new AppError(
    "This domain has no Cloud route for this project. Retry routing from Domains & Routes, then verify HTTPS.",
    409,
    "CLOUD_DOMAIN_NOT_CONNECTED",
  );

function checkDomainBinding(bound: string | null | undefined, domain: string): void {
  if (typeof bound !== "string" || normalizeHostname(bound) !== normalizeHostname(domain)) {
    throw new AppError(
      "The Cloud domain binding changed. Refresh Domains & Routes and retry.",
      409,
      "CLOUD_DOMAIN_CHANGED",
    );
  }
}

export interface CloudProjectRoutingScope {
  workspaceId: string;
  projectId: string;
  routeRoot: string;
  /** Bare static releases may be exported only from this project-owned tree. */
  staticReleaseRoot?: string;
  executor: CommandExecutor;
  lock: ProvisionLock;
  publicDomain?: string;
  resolveTarget(containerId: string, port: number): Promise<number>;
  resolveUrl(targetUrl: string): Promise<number>;
}

export interface CloudInfraOptions {
  namespace?: string;
  adminProxy?: CloudAdminProxy;
  scope?: CloudProjectRoutingScope;
  /** Route cleanup is valid while the server is stopped and needs no runtime connection. */
  workspaceId?: string;
  routeRoot?: string;
  /** Cleanup shares the server mutation lock without opening its runtime. */
  lock?: ProvisionLock;
}

/** Routing and certificates are provider-owned; no host proxy or certbot here. */
export class CloudInfraProvider implements RoutingProvider, SslProvider {
  readonly certificateManagement = "provider" as const;
  private readonly configured: { client: Oblien; options: CloudInfraOptions } | null;

  /** Unbound Cloud can boot before provider setup. No SDK, proxy or server
   * access is available to that instance until it is configured. */
  constructor(client: Oblien | null, options: CloudInfraOptions = {}) {
    this.configured = client ? { client, options } : null;
  }

  private get access() {
    if (!this.configured) throw new AppError("Cloud access is not configured", 503, "CLOUD_NOT_CONFIGURED");
    return this.configured;
  }

  private get client() { return this.access.client; }
  private get options() { return this.access.options; }

  private get workspaceId() {
    return this.options.scope?.workspaceId ?? this.options.workspaceId;
  }
  private get routeRoot() {
    return this.options.scope?.routeRoot ?? this.options.routeRoot;
  }
  private get lock() {
    const lock = this.options.scope?.lock ?? this.options.lock;
    if (!lock) throw new Error("Managed route mutations require the owning server lock");
    return lock;
  }
  private get scope() {
    if (!this.options.scope || !this.options.namespace)
      throw new Error("Select a managed server and project before changing routes");
    return this.options.scope;
  }
  private get publicDomain() {
    return this.options.scope?.publicDomain ?? SYSTEM.DOMAINS.CLOUD_DOMAIN;
  }

  async getQuota(): Promise<unknown> {
    return this.client.vms.getQuota();
  }

  // ── Domain / Slug checks ───────────────────────────────────────────────

  /**
   * Check whether a subdomain slug is available on opsh.io.
   * Uses Oblien's standalone `domain.checkSlug()` - no workspace needed.
   */
  async checkSlug(
    slug: string,
    domain: string = SYSTEM.DOMAINS.CLOUD_DOMAIN,
  ): Promise<{ available: boolean; url: string }> {
    const result = await this.client.domain.checkSlug({ slug, domain });
    return { available: result.available, url: result.url };
  }

  /**
   * Verify DNS records for a custom domain.
   * Uses Oblien's standalone `domain.verify()` - no workspace needed.
   */
  async verifyDomain(
    domain: string,
    resourceId?: string,
  ): Promise<{
    verified: boolean;
    cname: boolean;
    ownership: boolean | null;
    errors: string[];
    requiredRecords: {
      cname: { host: string; target: string };
      txt?: { host: string; value: string };
    };
  }> {
    const result = await this.client.domain.verify({ domain, resource_id: resourceId });
    return {
      verified: result.verified,
      cname: result.cname,
      ownership: result.ownership,
      errors: result.errors,
      requiredRecords: {
        cname: result.required_records.cname,
        txt: result.required_records.txt,
      },
    };
  }

  private get pages() {
    return this.options.adminProxy?.pages ?? this.client.pages;
  }

  private projectPage(slug: string) {
    const { workspaceId, routeRoot } = this;
    const { namespace } = this.options;
    if (!workspaceId || !routeRoot || !namespace)
      throw new Error("A managed Page requires an owning project and server");
    return createCloudPagePublisher(this.pages, {
      slug, domain: this.publicDomain, namespace,
      source: { kind: "route", vmId: workspaceId, path: `${routeRoot}/${slug}` },
    });
  }

  private async pageForDomain(domain: string) {
    if (!this.options.namespace)
      throw new Error("Cloud infrastructure requires an organization-scoped platform");
    const normalized = normalizeHostname(domain);
    const matches = (await this.pages.list()).pages.filter(
      (page) =>
        page.namespace === this.options.namespace && cloudPageHostnames(page).includes(normalized),
    );
    if (matches.length > 1) throw new Error("Cloud hostname has ambiguous Page ownership");
    if (!matches[0]) return undefined;
    const page = await getCloudPage(this.pages, matches[0].slug);
    if (!page) return undefined;
    if (
      page.namespace !== this.options.namespace ||
      !cloudPageHostnames(page).includes(normalized)
    ) {
      throw new Error("Cloud Page ownership changed while applying its route");
    }
    return page;
  }

  private async pageDomain(slug: string, domain: string): Promise<PageDomainInfo> {
    const { domain: info } = (await this.pages.getDomain(slug)) as {
      domain: PageDomainInfo | null;
    };
    checkDomainBinding(info?.customDomain ?? info?.domain, domain);
    return info!;
  }

  private async certificatePage(domain: string) {
    const page = await this.pageForDomain(domain);
    if (!page || (this.workspaceId && !this.projectPage(page.slug).owns(page))) throw disconnected();
    return page;
  }

  private async owner(domain: string): Promise<DomainRoute | undefined> {
    const routes = await listCloudDomainRoutes(this.client, this.options.namespace, this.options.adminProxy?.domainRoutes);
    const matches = routes.filter(route => normalizeHostname(route.hostname) === normalizeHostname(domain));
    if (matches.length > 1)
      throw new AppError(
        "Cloud hostname ownership is ambiguous. Retry after the provider state updates.",
        502,
        "CLOUD_DOMAIN_AMBIGUOUS",
      );
    return matches[0];
  }

  async registerRoute(route: RouteConfig): Promise<void> {
    if (route.edgePages) throw new Error("Custom edge pages require a self-hosted OpenResty edge.");
    if (route.protection) throw new Error("Password protection is not supported by the Cloud edge.");
    if (route.webhookProxy)
      throw new Error("Managed application routes cannot proxy control-plane webhooks");
    const proxyTargets = new Map<string, { vm: string; port: number }>();
    for (const location of route.proxyLocations ?? []) {
      if (location.external) continue;
      proxyTargets.set(location.targetUrl, {
        vm: this.scope.workspaceId,
        port: await this.scope.resolveUrl(location.targetUrl),
      });
    }
    const port = route.targetUrl ? await this.scope.resolveUrl(route.targetUrl) : undefined;
    const custom = !route.domain.endsWith(`.${this.publicDomain}`);
    const slug = this.routeSlug(route.domain, custom);
    const input = compileResolvedRoutingToOblien(
      {
        proxyLocations: route.proxyLocations ?? [],
        redirects: route.redirects ?? [],
        headerRules: route.headerRules ?? [],
        cleanUrls: route.cleanUrls ?? false,
        spaFallback: route.spaFallback,
        trailingSlash: route.trailingSlash,
      },
      {
        root: port ? { vm: this.scope.workspaceId, port } : undefined,
        staticPage: route.staticRoot ? slug : undefined,
        proxyTargets,
      },
    );
    if (route.redirectHost) {
      if (
        !/^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/i.test(route.redirectHost.target) ||
        ![301, 302, 307, 308].includes(route.redirectHost.statusCode)
      )
        throw new Error("Invalid canonical redirect");
      input.routes = [
        {
          match: { path: "/(.*)", type: "wildcard" },
          action: {
            kind: "redirect",
            status: route.redirectHost.statusCode as 301 | 302 | 307 | 308,
            to: `https://${route.redirectHost.target}/$1`,
          },
        },
      ];
    }
    await this.scope.lock.run(() =>
      this.publishRouteUnlocked(route.domain, port, custom, input, route.staticRoot),
    );
  }

  async probeStaticRoot(path: string, options?: StaticProbeOptions) {
    return probeStaticOutput(this.scope.executor, path, {
      ...options,
      edgeOrigin: options?.hostname ? `https://${options.hostname}` : undefined,
    });
  }

  /** A matching hostname alone cannot authorize reuse of a shared VM port. */
  async ownsProjectRoute(route: DomainRoute): Promise<boolean> {
    if (route.owner_type !== "page" || route.namespace !== this.options.namespace) return false;
    const hostname = normalizeHostname(route.hostname);
    const slug = this.routeSlug(hostname, route.is_custom);
    const page = await getCloudPage(this.pages, slug);
    return !!page && page.id != null && String(page.id) === String(route.owner_id) &&
      cloudPageHostnames(page).includes(hostname) && this.projectPage(slug).owns(page);
  }

  /** Read provider ownership without opening Docker or resuming a stopped VM.
   * Includes route anchors from a deployment that failed before its DB write. */
  async listProjectRouteHostnames(): Promise<string[]> {
    const hostnames: string[] = [];
    for (const summary of (await this.pages.list()).pages) {
      if (summary.namespace !== this.options.namespace) continue;
      const page = await getCloudPage(this.pages, summary.slug);
      if (page && this.projectPage(summary.slug).owns(page)) hostnames.push(...cloudPageHostnames(page));
    }
    return [...new Set(hostnames)];
  }

  /** A stable Page owns each public hostname; its edge rule proxies to the
   * shared workspace. This supports several custom domains without repeatedly
   * overwriting the workspace API's single custom-domain binding. */
  async publishRoute(
    hostname: string,
    hostPort: number | undefined,
    custom: boolean,
    input?: RoutesInput,
  ): Promise<void> {
    return this.scope.lock.run(() => this.publishRouteUnlocked(hostname, hostPort, custom, input));
  }

  private routeSlug(hostname: string, custom: boolean): string {
    const suffix = `.${this.publicDomain}`;
    const slug = custom
      ? `route-${createHash("sha256").update(`${this.scope.projectId}:${hostname}`).digest("hex").slice(0, 32)}`
      : hostname.endsWith(suffix)
        ? hostname.slice(0, -suffix.length)
        : "";
    if (!slug || !/^[a-z0-9-]+$/.test(slug)) throw new Error("Invalid cloud route hostname");
    return slug;
  }

  private async publishRouteUnlocked(
    hostname: string,
    hostPort: number | undefined,
    custom: boolean,
    input?: RoutesInput,
    staticRoot?: string,
  ): Promise<void> {
    hostname = hostname.trim().toLowerCase();
    if (
      hostPort !== undefined &&
      (!Number.isInteger(hostPort) ||
        hostPort < 1 ||
        hostPort > 65535 ||
        hostPort === CLOUD_DOCKER_BRIDGE_PORT)
    )
      throw new Error("Invalid cloud routing port");
    const pathsOnly = hostPort === undefined && !staticRoot;
    if (pathsOnly && !input?.routes?.some((rule) => rule.action.kind === "proxy"))
      throw new Error("A route needs a process or a static release");
    const slug = this.routeSlug(hostname, custom);
    let routes = input ?? {
      routes: [
        {
          match: { path: "/", type: "prefix" as const },
          action: { kind: "proxy" as const, vm: this.scope.workspaceId, port: hostPort! },
        },
      ],
    };
    // routes.set uses a static export only when `static` is supplied. Keep
    // paths-only tables free of that fallback and explicitly disable SPA misses.
    if (pathsOnly) {
      if (routes.static) throw new Error("Path-only routes cannot have a static fallback");
      routes = { ...routes, spa: false };
    }
    const ports = await this.validatedProxyPorts(routes, hostPort, staticRoot ? slug : undefined);
    const publisher = this.projectPage(slug);
    const previous = await publisher.current();
    const path = publisher.exportPath();
    const publish = () => publisher.publish({ previous, name: `Route ${hostname}` });
    let staged: { next: string; previous: string } | undefined;
    let published = false;
    try {
      if (staticRoot) {
        const root = this.scope.staticReleaseRoot;
        const source = posix.resolve(staticRoot);
        if (!root || !source.startsWith(`${root}/`))
          throw new Error("Static source is outside this project's releases");
        const real = (await this.scope.executor.exec(`readlink -f -- ${sq(source)}`)).trim();
        if (!real.startsWith(`${root}/`))
          throw new Error("Static source points outside this project's releases");
        // The export must not follow a symlink into server state or a sibling project.
        const link = (
          await this.scope.executor.exec(`find ${sq(real)} -type l -print -quit`)
        ).trim();
        if (link) throw new Error("Static exports must contain regular files, not symbolic links");
        const next = `${path}.stage-${randomUUID()}`;
        staged = { next, previous: `${next}.previous` };
        // Retain the previous export through domain, ingress and route-table
        // publication too. An acknowledgement from Pages alone is not enough.
        await this.scope.executor.exec(
          `set -eu\n${staticExportCopyCommand(real, next)}\nif [ -e ${sq(path)} ]; then mv ${sq(path)} ${sq(staged.previous)}; fi\nif ! mv ${sq(next)} ${sq(path)}; then if [ -e ${sq(staged.previous)} ]; then mv ${sq(staged.previous)} ${sq(path)}; fi; exit 1; fi`,
        );
      } else if (!previous) {
        // The restricted Pages reader must be able to copy this public file across hosts.
        await this.scope.executor.writeFile(
          `${path}/index.html`,
          "<!doctype html><title>Application starting</title>",
          { mode: 0o644 },
        );
      }
      const page = staticRoot || !previous ? await publish() : previous;
      if (custom) {
        if (page.custom_domain && page.custom_domain !== hostname)
          throw new Error("Cloud route is already bound to a different hostname");
        if (page.custom_domain !== hostname)
          await this.pages.connectDomain(slug, { domain: hostname });
      }
      await this.ensureEdgePorts(ports);
      if (!(await this.pages.enable(slug)).success)
        throw new Error("Could not enable the managed route");
      await this.writeRoutes(hostname, routes);
      published = true;
    } catch (error) {
      if (staged) {
        try {
          const restored = await this.scope.executor.exec(
            `set -eu\nif [ -e ${sq(staged.previous)} ]; then rm -rf -- ${sq(path)}; mv ${sq(staged.previous)} ${sq(path)}; printf restored; fi`,
          );
          // Pages stores an exported copy. Restoring the host directory alone
          // would leave a failed release live at the edge.
          if (previous && restored.trim() === "restored") await publish();
        } catch (restoreError) {
          observeCaughtError(restoreError, "adapters/infra/cloud");
          throw new AggregateError(
            [error, restoreError],
            "Static publication failed and its previous export could not be restored",
            { cause: error },
          );
        }
      }
      throw error;
    } finally {
      if (staged)
        await this.scope.executor
          .exec(`rm -rf -- ${sq(staged.next)}${published ? ` ${sq(staged.previous)}` : ""}`)
          .catch((diagnosticFailure) => {
            observeCaughtError(diagnosticFailure, "adapters/infra/cloud");
          });
    }
  }

  async resolveRoutingTarget(
    containerId: string,
    port: number,
  ): Promise<{ vm: string; port: number }> {
    return {
      vm: this.scope.workspaceId,
      port: await this.scope.resolveTarget(containerId, port),
    };
  }

  private async writeRoutes(hostname: string, input: RoutesInput) {
    if (!this.options.namespace) throw new Error("Cloud routing requires an organization scope");
    const result = this.options.adminProxy?.setRoutes
      ? this.options.adminProxy.setRoutes(hostname, input)
      : this.client.routes.set(hostname, input);
    const applied = await result;
    if (!applied.success) throw new Error("Could not apply the managed route table");
    return applied;
  }

  async setDomainRoutes(hostname: string, input: RoutesInput) {
    return this.scope.lock.run(async () => {
      if (!(await this.listProjectRouteHostnames()).includes(hostname.trim().toLowerCase()))
        throw new AppError("Domain does not belong to this project", 404, "DOMAIN_NOT_FOUND");
      const ports = await this.validatedProxyPorts(input);
      await this.ensureEdgePorts(ports);
      return this.writeRoutes(hostname, input);
    });
  }

  private async validatedProxyPorts(
    input: RoutesInput,
    publishedPort?: number,
    staticPage?: string,
  ) {
    if (input.static?.page && input.static.page !== staticPage) {
      const page = await getCloudPage(this.pages, input.static.page);
      if (!page || !this.projectPage(input.static.page).owns(page))
        throw new AppError(
          "Static route does not belong to this project",
          409,
          "CLOUD_ROUTE_TARGET_INVALID",
        );
    }
    const ports = new Set<number>();
    for (const { action } of input.routes ?? []) {
      if (action.kind !== "proxy" || action.origin) continue;
      if (
        action.vm !== this.workspaceId ||
        typeof action.port !== "number" ||
        action.port === CLOUD_DOCKER_BRIDGE_PORT
      )
        throw new AppError(
          "Routing target does not belong to this project",
          409,
          "CLOUD_ROUTE_TARGET_INVALID",
        );
      ports.add(action.port);
    }
    // A redirect may replace the root proxy. Validate the original target without opening it.
    if (publishedPort !== undefined && !ports.has(publishedPort))
      await this.scope.resolveUrl(`http://127.0.0.1:${publishedPort}`);
    for (const port of ports) {
      if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new AppError("Invalid routing port", 409, "CLOUD_ROUTE_TARGET_INVALID");
      await this.scope.resolveUrl(`http://127.0.0.1:${port}`);
    }
    // A listed port is ineffective when host ingress is blocked, even on a split
    // firewall. Check before staging files, creating a Page or binding a domain.
    if (ports.size) {
      const { network } = this.client.vm(this.scope.workspaceId);
      if ((await network.get()).public_access !== true)
        throw new AppError(
          "The managed server blocks Oblien Edge access. Restore host ingress before publishing.",
          409,
          "CLOUD_EDGE_INGRESS_UNAVAILABLE",
        );
    }
    return ports;
  }

  private async ensureEdgePorts(ports: ReadonlySet<number>) {
    if (!ports.size) return;
    const { network } = this.client.vm(this.scope.workspaceId);
    let state: FirewallState = await network.getFirewall();
    const combined = state.edge_port_ranges === undefined;
    if (combined && state.edge_separated)
      throw new Error("The managed server firewall does not allow Oblien Edge access");

    for (const port of ports) {
      if (allowsEdge(state, port)) continue;
      const revision = state.revision;
      state = await network.addFirewallRule({
        expected_revision: revision,
        port,
        exposure: combined ? ["private", "edge"] : ["edge"],
      });
      if (
        state.revision !== revision + 1 ||
        (state.edge_port_ranges === undefined) !== combined ||
        !allowsEdge(state, port)
      )
        throw new Error("Could not confirm Edge access to the managed server port");
    }
  }

  async removeRoute(domain: string, opts?: { signal?: AbortSignal }): Promise<void> {
    await this.removeScopedRoute(domain, "strict", opts);
  }

  async removeProjectRoute(domain: string): Promise<ProjectRouteCleanupResult> {
    return this.removeScopedRoute(domain, "project-cleanup");
  }

  /** Only another canonical project directory proves a stale configuration
   * reference. A missing owner or this project's path on a different workspace
   * is uncertain state and must retain the deletion fence. */
  private isForeignProjectRoute(page: {
    slug: string;
    source_vm_id?: string | null;
    exported_path?: string | null;
  }): boolean {
    const prefix = `${CLOUD_DOCKER_ROUTE_ROOT}/projects/`;
    const canonicalRoot = (root: string) =>
      root.startsWith(prefix) && /^[a-f0-9]{32}$/.test(root.slice(prefix.length));
    if (
      !this.routeRoot ||
      !canonicalRoot(this.routeRoot) ||
      !page.source_vm_id?.trim() ||
      !page.exported_path ||
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(page.slug)
    )
      return false;
    const root = posix.dirname(page.exported_path);
    return (
      canonicalRoot(root) &&
      page.exported_path === `${root}/${page.slug}` &&
      root !== this.routeRoot
    );
  }

  private async removeScopedRoute(
    domain: string,
    mode: "strict" | "project-cleanup",
    opts?: { signal?: AbortSignal },
  ): Promise<ProjectRouteCleanupResult> {
    opts?.signal?.throwIfAborted();
    if (!this.workspaceId || !this.routeRoot)
      throw new Error("Route removal requires the owning managed server and project");
    return this.lock.run(async () => {
      // Disabled Pages have no route-registry entry but still own exported
      // files. Inventory by Page hostname also makes their cleanup retryable.
      const page = await this.pageForDomain(domain);
      if (!page) return "absent";
      const publisher = this.projectPage(page.slug);
      if (!publisher.owns(page)) {
        if (mode === "project-cleanup" && this.isForeignProjectRoute(page)) return "foreign";
        throw new Error("Cloud route is not owned by this project");
      }
      if (page.custom_domain && normalizeHostname(page.custom_domain) === normalizeHostname(domain))
        await this.pageDomain(page.slug, domain);
      opts?.signal?.throwIfAborted();
      return publisher.remove(page, opts?.signal);
    });
  }

  async suspendRoute(domain: string): Promise<void> {
    return this.lock.run(async () => {
      const page = await this.certificatePage(domain);
      const result = await this.pages.disable(page.slug);
      if (!result.success) throw new Error("Could not pause the site's managed route");
    });
  }

  private certificate(
    domain: string,
    status: string | null | undefined,
    expiry: string | null | undefined,
  ): SslResult {
    const time = expiry ? Date.parse(expiry) : NaN;
    const verified =
      ["active", "valid", "issued", "ready"].includes(status ?? "") &&
      Number.isFinite(time) &&
      time > Date.now();
    return {
      domain,
      expiresAt: Number.isFinite(time) ? new Date(time).toISOString() : "",
      issuer: "oblien",
      verified,
      reason: verified ? "issued"
        : ["pending", "provisioning", "issuing", "queued"].includes(status ?? "") ? "pending"
        : expiry ? "invalid" : "missing",
    };
  }

  private async activeCertificateBinding(domain: string) {
    const owner = await this.owner(domain);
    if (!owner) throw disconnected();
    if (!owner.is_custom) return undefined;
    // The registry can disable a hostname independently of its backing Page.
    if (owner.status !== "active") throw disconnected();
    if (owner.owner_type !== "page") throw new Error("Certificate is not owned by this project's route");
    const page = await this.certificatePage(domain);
    if (page.status !== "active") throw disconnected();
    return { slug: page.slug, info: await this.pageDomain(page.slug, domain) };
  }

  private async certificateStatus(domain: string): Promise<SslResult> {
    const binding = await this.activeCertificateBinding(domain);
    if (!binding) return { domain, expiresAt: "", issuer: "oblien", verified: false, reason: "not_local" };
    const { info } = binding;
    return this.certificate(
      domain,
      info.ssl?.status ?? info.sslStatus,
      info.ssl?.expiresAt ?? info.sslExpiry,
    );
  }

  async verifyCert(domain: string): Promise<SslResult> {
    const status = await this.certificateStatus(domain);
    // Ownership and the explicit Page binding are checked before any outbound
    // probe. Provider metadata is necessary, but not proof of working HTTPS.
    return status.verified ? probePublicTlsCertificate(domain) : status;
  }

  async provisionCert(domain: string, opts?: ProvisionCertOptions): Promise<SslResult> {
    const current = await this.certificateStatus(domain);
    if (current.reason === "not_local" || current.reason === "pending") return current;
    if (current.verified && !opts?.force) return this.verifyCert(domain);
    return this.renewCert(domain);
  }

  async renewCert(domain: string): Promise<SslResult> {
    const binding = await this.activeCertificateBinding(domain);
    if (!binding) return this.verifyCert(domain);
    const accepted = await this.pages.renewSSL(binding.slug);
    if (accepted?.success === false) throw new Error("The provider did not accept certificate renewal");
    const result = await this.verifyCert(domain);
    return result.verified ? { ...result, reason: "renewed" } : {
      ...result, reason: "pending",
      detail: "Renewal was accepted. HTTPS is still pending verification; check the certificate status again shortly.",
    };
  }

  async installCert(_domain: string, _cert: ManualCert): Promise<SslResult> {
    throw new Error("Manual certificates are not supported on Openship Cloud");
  }
}
