import { isProviderManagedRelease, isValidCustomHostname, isWildcardHostname, type AwsComposeOverride } from "@repo/core";
import { usesServiceDeployment, type DeploymentConfig, type ServiceDeployStatus } from "@/context/deployment/types";
import { resolvePublicEndpointHostname } from "@/lib/public-endpoint-payload";
import { publicAwsServices } from "@/context/deployment/aws/compose";

export interface DeploymentSite {
  hostname: string;
  url?: string;
  serviceNames: string[];
}

/** Service aliases are hostnames only. Never interpret a saved route as a URL. */
export function awsComposeSites(publishedUrl: string | null | undefined, service: AwsComposeOverride, name: string): DeploymentSite[] {
  const site = publishedUrl && getVerifyingSites([publishedUrl])[0];
  const path = service.path;
  if (!site || !site.url || !path?.startsWith("/") || path.startsWith("//")) return [];
  const origin = site.url;
  return (service.hostnames ?? [undefined]).flatMap(host => {
    const url = new URL(origin);
    if (host !== undefined) {
      if (!isValidCustomHostname(host) || isWildcardHostname(host)) return [];
      url.hostname = host;
    }
    url.pathname = path;
    return [{ hostname: url.host + (path === "/" ? "" : url.pathname), url: url.href, serviceNames: [name] }];
  });
}

/** Public destinations for this deployment, with aliases deduplicated by hostname. */
export function getDeploymentSites(
  config: DeploymentConfig,
  services: ServiceDeployStatus[],
  baseDomain: string,
  publishedUrl?: string | null,
): DeploymentSite[] {
  if (config.awsRelease?.kind === "compose" && config.awsRelease.compose) {
    return publicAwsServices(config.awsRelease.compose).flatMap(([name, choice]) =>
      awsComposeSites(publishedUrl, choice, name));
  }
  if (isProviderManagedRelease(config)) return getVerifyingSites(publishedUrl ? [publishedUrl] : []);
  const sites = new Map<string, DeploymentSite>();
  const add = (endpoint: Parameters<typeof resolvePublicEndpointHostname>[0], serviceName?: string) => {
    if (!endpoint.hostname && endpoint.domainType !== "custom" && !baseDomain) return;
    const hostname = resolvePublicEndpointHostname(endpoint, baseDomain);
    // A wildcard route needs a concrete subdomain before it can be opened.
    if (!hostname || hostname.includes("*")) return;
    const site = sites.get(hostname) ?? { hostname, serviceNames: [] };
    if (serviceName && !site.serviceNames.includes(serviceName)) site.serviceNames.push(serviceName);
    sites.set(hostname, site);
  };

  if (usesServiceDeployment(config)) {
    const failedServices = new Set(services.filter(service => service.status === "failed").map(service => service.serviceName));
    for (const service of config.services) {
      if (!service.exposed || failedServices.has(service.name)) continue;
      for (const endpoint of service.publicEndpoints?.length ? service.publicEndpoints : [service]) {
        add(endpoint, service.name);
      }
    }
  } else if (!config.noPublicRoute) {
    for (const endpoint of config.publicEndpoints) add(endpoint);
  }

  return [...sites.values()];
}

/** Only controller-published URLs are available before the deployment settles. */
export function getVerifyingSites(urls: readonly string[]): DeploymentSite[] {
  return [...new Set(urls)].flatMap(value => {
    try {
      const url = new URL(value);
      return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password && !url.hostname.includes("*")
        ? [{ hostname: url.host, url: url.href, serviceNames: [] }] : [];
    } catch { return []; }
  });
}
