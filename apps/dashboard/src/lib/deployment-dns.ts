import { isValidCustomHostname, isWildcardHostname, normalizeCustomHostname, projectDomainCapabilities } from "@repo/core";

import { awsComposePlacementLocked, updateAwsComposeService } from "@/context/deployment/aws/compose";
import { deploymentRouteSource, type DeploymentConfig, type HostingRouteDraft } from "@/context/deployment/types";

export function deploymentHostingRoutes(config: DeploymentConfig, service?: string): HostingRouteDraft[] {
  if (service) {
    const hosts = config.awsRelease?.compose?.services[service]?.hostnames ?? [];
    const drafts = config.composeDomainDrafts?.[service];
    return hosts.map((hostname, index) => ({
      id: `compose-${service}-${index}`, ...drafts?.[index], hostname,
    }));
  }
  if (config.hostingRoutes?.length) return config.hostingRoutes;
  return [{
    id: "primary", hostname: config.hostingHostname, dnsCredentialId: config.hostingDnsCredentialId,
    replacement: config.hostingDnsReplacement,
  }];
}

export function updateHostingRoutes(
  config: DeploymentConfig,
  routes: HostingRouteDraft[],
  service?: string,
): Partial<DeploymentConfig> {
  if (!service) return {
    hostingRoutes: routes,
    hostingHostname: undefined,
    hostingDnsCredentialId: undefined,
    hostingDnsReplacement: undefined,
  };
  const choice = config.awsRelease?.compose?.services[service];
  if (!choice?.hostnames) return {};
  return {
    ...updateAwsComposeService(config, service, {
      ...choice, hostnames: routes.map(route => normalizeCustomHostname(route.hostname ?? "")),
    }),
    composeDomainDrafts: {
      ...config.composeDomainDrafts,
      [service]: routes.map(({ id, dnsCredentialId, replacement }) => ({ id, dnsCredentialId, replacement })),
    },
  };
}

export function activeHostingRoutes(config: DeploymentConfig) {
  const shared = deploymentHostingRoutes(config);
  if (config.awsRelease?.kind !== "compose") return shared;
  if (!projectDomainCapabilities(config).customDomains) return [];
  const dedicated = Object.entries(config.awsRelease.compose?.services ?? {}).flatMap(([name, choice]) =>
    choice.target === "fargate" && choice.path && choice.hostnames
      ? deploymentHostingRoutes(config, name) : [],
  );
  return [...shared, ...dedicated];
}

export function hostingRouteIssue(route: HostingRouteDraft, routes: HostingRouteDraft[]) {
  if (route.hostname === undefined) return;
  const name = normalizeCustomHostname(route.hostname);
  if (!isValidCustomHostname(name) || isWildcardHostname(name)) return "invalid";
  if (routes.some(other => other.id !== route.id && normalizeCustomHostname(other.hostname ?? "") === name))
    return "duplicate";
}

export function selectedHostingDomains(config: DeploymentConfig) {
  // Existing service bindings are already on the distribution. Replays must
  // never re-authorize DNS just because a hostname appears in the saved plan.
  const routes = activeHostingRoutes(config);
  const existing = awsComposePlacementLocked(config) && config.awsRelease?.kind === "compose";
  const deployed = new Set(config.activeAwsRoutes?.flatMap(route => route.hostnames ?? []));
  const shared = new Set(deploymentHostingRoutes(config).map(route => route.id));
  return routes.flatMap(({ id, hostname, dnsCredentialId, replacement }) =>
    hostname === undefined || (existing && !shared.has(id) && (!config.activeAwsRoutes || deployed.has(hostname))) ? [] : [{ hostname: normalizeCustomHostname(hostname), ...(config.deployTarget !== "cloudflare" && dnsCredentialId && { dnsCredentialId, replacement }) }],
  );
}

export interface DeploymentDnsTarget {
  hostname: string;
  includeWww: boolean;
  domainId?: string | null;
}

interface PersistedDomainIdentity {
  id?: unknown;
  hostname?: unknown;
}

interface PersistedDeploymentForDns {
  activeDeploymentId?: unknown;
  deployTarget?: unknown;
  serverId?: unknown;
  workspaceId?: unknown;
  domains?: readonly PersistedDomainIdentity[];
}

type DeploymentDnsConfig = Pick<DeploymentConfig, "publicEndpoints" | "services" | "monorepoApps"> &
  Partial<
    Pick<DeploymentConfig, "serviceDeploymentMode" | "deployTarget" | "serverId" | "workspaceId" | "noPublicRoute" | "projectType">
  >;

function sameDeploymentDestination(
  config: DeploymentDnsConfig,
  project: PersistedDeploymentForDns,
) {
  if (!project.activeDeploymentId || config.deployTarget !== project.deployTarget) return false;
  if (config.deployTarget === "local") return true;
  if (config.deployTarget !== "server" && config.deployTarget !== "cloud") return false;
  return (
    Boolean(config.serverId || (config.deployTarget === "cloud" && config.workspaceId)) &&
    (config.serverId ?? null) === (project.serverId ?? null) &&
    (config.workspaceId ?? null) === (project.workspaceId ?? null)
  );
}

interface AppInstallRouteForDns {
  mode?: string;
  customDomain?: string | null;
}

/**
 * Attach real domain-row ids without mutating the caller's targets. A draft
 * endpoint id is not a domain id, so the hostname join is the only safe bridge
 * between pre-deploy configuration and the persisted rows used by Auto DNS.
 */
export function attachDeploymentDomainIds(
  targets: readonly DeploymentDnsTarget[],
  domains: readonly PersistedDomainIdentity[],
): DeploymentDnsTarget[] {
  const idByHostname = new Map<string, string>();
  for (const domain of domains) {
    if (typeof domain.hostname !== "string" || typeof domain.id !== "string") continue;
    const hostname = normalizeCustomHostname(domain.hostname);
    if (hostname) idByHostname.set(hostname, domain.id);
  }

  return targets.flatMap((target) => {
    const hostname = normalizeCustomHostname(target.hostname);
    // Never trust an id carried by an editable/draft target; only a row returned
    // by the server is proof that `/domains/:id/*` is a valid destination.
    const domainId = idByHostname.get(hostname) ?? null;
    if (!target.includeWww) return [{ ...target, hostname, domainId }];

    // `www` is an independent domain row with its own Auto-DNS operation. Once
    // persisted identities are available, expand the preview-only grouping so
    // both records can be planned/applied instead of configuring only the apex.
    const wwwHostname = `www.${hostname}`;
    const wwwDomainId = idByHostname.get(wwwHostname) ?? null;
    if (domainId || wwwDomainId) {
      return [
        { hostname, includeWww: false, domainId },
        { hostname: wwwHostname, includeWww: false, domainId: wwwDomainId },
      ];
    }

    return [{ ...target, hostname, domainId: null }];
  });
}

/** Custom-domain targets selected in the catalog app installer. */
export function appInstallDnsTargets(
  routes: readonly AppInstallRouteForDns[],
): DeploymentDnsTarget[] {
  const hostnames = routes
    .filter((route) => route.mode === "custom")
    .map((route) => normalizeCustomHostname(route.customDomain ?? ""));
  return groupCustomHostnames(hostnames);
}

function groupCustomHostnames(hostnames: readonly string[]): DeploymentDnsTarget[] {
  const unique = hostnames.filter(
    (hostname, index) => hostname && hostnames.indexOf(hostname) === index,
  );
  const set = new Set(unique);

  const targets: DeploymentDnsTarget[] = [];
  for (const hostname of unique) {
    if (hostname.startsWith("www.") && !hostname.startsWith("www.www.") && set.has(hostname.slice(4))) continue;
    const www = `www.${hostname}`;
    if (!hostname.startsWith("www.") && set.has(www)) {
      targets.push({ hostname, includeWww: true });
    } else {
      targets.push({ hostname, includeWww: false });
    }
  }
  return targets;
}

/**
 * Every custom hostname the deployment wizard is about to publish.
 *
 * Single apps store routes in `config.publicEndpoints`; monorepos own them per
 * app. Compose stores them per service, either in `publicEndpoints` or in the
 * legacy scalar fields. Keeping this traversal here prevents pre-deploy gates
 * from accidentally supporting only one deployment shape (#663).
 */
function activeCustomHostnames(config: DeploymentDnsConfig) {
  const hostnames: string[] = [];
  function add(endpoint: { domainType?: string; customDomain?: string }) {
    if (endpoint.domainType === "custom") hostnames.push(normalizeCustomHostname(endpoint.customDomain ?? ""));
  }
  const source = config.projectType && deploymentRouteSource({
    projectType: config.projectType,
    serviceDeploymentMode: config.serviceDeploymentMode ?? "single",
  });
  if ((!source || source === "project") && !config.noPublicRoute) {
    for (const endpoint of config.publicEndpoints ?? []) add(endpoint);
  }

  const apps = source === "monorepo" || (!source && config.serviceDeploymentMode !== "single") ? config.monorepoApps : [];
  for (const app of apps ?? []) {
    if (app.enabled && app.exposed !== false)
      for (const endpoint of app.publicEndpoints) add(endpoint);
  }

  const services = !source || source === "services" ? config.services : [];
  for (const service of services ?? []) {
    if (!service.exposed) continue;
    if (service.publicEndpoints?.length) {
      for (const endpoint of service.publicEndpoints) add(endpoint);
      continue;
    }
    add(service);
  }

  return hostnames;
}

export function deploymentRoutingIssue(config: DeploymentConfig) {
  const capabilities = projectDomainCapabilities(config);
  if (capabilities.hosting !== "provider" || !capabilities.customDomains) return;
  const routes = activeHostingRoutes(config);
  if (routes.filter(route => route.hostname !== undefined).length > 100) return "limit";
  for (const route of routes) {
    const issue = hostingRouteIssue(route, routes);
    if (issue) return issue;
  }
}

export function deploymentDnsTargets(
  config: DeploymentDnsConfig,
  project?: PersistedDeploymentForDns | null,
): DeploymentDnsTarget[] {
  if (projectDomainCapabilities(config).hosting === "provider") return [];
  const hostnames = activeCustomHostnames(config);
  // An existing route on the same serving destination needs no new DNS setup.
  // Filter before grouping apex/www so adding only www still gets its own preview.
  const existing =
    project && sameDeploymentDestination(config, project)
      ? new Set(
          (project.domains ?? []).flatMap((domain) =>
            typeof domain.hostname === "string" ? [normalizeCustomHostname(domain.hostname)] : [],
          ),
        )
      : new Set<string>();
  return groupCustomHostnames(hostnames.filter((hostname) => !existing.has(hostname)));
}

/** Resolve only active custom routes. A hostname edited out of a draft never causes a DNS write. */
export function selectedDeploymentDns(config: DeploymentDnsConfig & Pick<DeploymentConfig, "routingDnsConnections">) {
  const connections = config.routingDnsConnections;
  if (!connections) return [];
  return deploymentDnsTargets(config).flatMap(({hostname, includeWww}) => {
    const names = includeWww ? [hostname, `www.${hostname}`] : [hostname];
    return names.flatMap(name => {
      const connection = connections[name];
      return connection ? [{ hostname: name, ...(typeof connection === "string" ? { credentialId: connection } : connection) }] : [];
    });
  });
}
