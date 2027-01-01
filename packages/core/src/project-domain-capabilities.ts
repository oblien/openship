import { awsComposePublic, type AwsComposeOptions } from "./providers/aws/compose";
import { managedReleaseTarget } from "./managed-release";
import type { DeployTarget } from "./types";
import { isWildcardHostname } from "./utils";

/** The OpenShip edge must own the exact hostname and see the connecting peer. */
export function supportsCloudflareOrigin(domain: {
  hostname: string;
  domainType?: string | null;
  externalIngress?: boolean;
  operatorManagedOrigin?: boolean;
}) {
  return domain.domainType === "custom" && !isWildcardHostname(domain.hostname) &&
    !domain.externalIngress && !domain.operatorManagedOrigin;
}

/** Password and origin restrictions can each protect a route on their own. */
export function hasRouteProtection(policy: { enabled: boolean; cloudflareOnly?: boolean }) {
  return policy.enabled || policy.cloudflareOnly === true;
}

const domainControls = {
  local: { hosting: "openship", customDomains: true, routing: true, selfHostedEdge: true },
  server: { hosting: "openship", customDomains: true, routing: true, selfHostedEdge: true },
  cloud: { hosting: "openship", customDomains: true, routing: true, selfHostedEdge: false },
  cluster: { hosting: "openship", customDomains: true, routing: true, selfHostedEdge: false },
  cloudflare: { hosting: "provider", customDomains: true, routing: false, selfHostedEdge: false },
  aws: { hosting: "provider", customDomains: false, routing: false, selfHostedEdge: false },
} as const satisfies Record<
  DeployTarget,
  {
    hosting: "openship" | "provider";
    customDomains: boolean;
    routing: boolean;
    selfHostedEdge: boolean;
  }
>;

export function isCloudFrontRelease(url?: string | null): boolean {
  if (!url || !URL.canParse(url)) return false;
  const parsed = new URL(url);
  return parsed.protocol === "https:" && /^[a-z0-9-]+\.cloudfront\.net$/.test(parsed.hostname);
}

/** Traffic belongs to the serving edge. Changing the DNS provider or primary
 * alias doesn't change which counters the project can report. */
export function projectTrafficCapabilities(project: {
  deployTarget?: DeployTarget | null;
  cloudflareRelease?: { kind: string } | null;
  awsRelease?: { kind: string; compose?: AwsComposeOptions } | null;
  access?: { kind: string } | null;
  providerUrl?: string | null;
}) {
  const managed = managedReleaseTarget(project);
  if (managed === "cloudflare" && project.access?.kind === "custom")
    return {
      scope: "zone",
      provider: "Cloudflare",
      bandwidth: true,
      detailedTraffic: false,
      containerMetricsAvailable: false,
      responseTime: false,
    } as const;
  if (managed === "cloudflare")
    return {
      scope: project.cloudflareRelease?.kind === "node" ? "worker" : "none",
      provider: "Cloudflare Workers",
      bandwidth: false,
      detailedTraffic: false,
      containerMetricsAvailable: false,
      responseTime: false,
    } as const;
  const scope = !managed
    ? "domain"
    : project.awsRelease?.kind === "compose" && !awsComposePublic(project.awsRelease.compose)
      ? "none"
      : project.providerUrl && !isCloudFrontRelease(project.providerUrl)
        ? "none"
        : "distribution";
  return {
    scope,
    bandwidth: true,
    provider: scope === "distribution" ? "CloudFront" : null,
    detailedTraffic: !managed && project.deployTarget !== "cloud",
    containerMetricsAvailable: !managed || project.awsRelease?.kind === "compose",
    responseTime: !managed,
  } as const;
}

/** A VM registered as a server uses the OpenShip edge, regardless of its vendor.
 * Managed hosting selects its own domain adapter. DNS actions are zone-specific. */
export function projectDomainCapabilities(project: {
  deployTarget?: DeployTarget | null;
  cloudflareRelease?: { kind: string } | null;
  awsRelease?: { kind: string; compose?: AwsComposeOptions } | null;
  providerUrl?: string | null;
  workspaceId?: string | null;
  clusterId?: string | null;
}) {
  if (project.cloudflareRelease) return domainControls.cloudflare;
  // Both AWS targets publish through CloudFront. A URL on an older
  // Lambda-only release identifies an endpoint without distribution aliases.
  if (
    (project.awsRelease?.kind === "static" ||
      project.awsRelease?.kind === "node" ||
      (project.awsRelease?.kind === "compose" && awsComposePublic(project.awsRelease.compose))) &&
    (!project.providerUrl || isCloudFrontRelease(project.providerUrl))
  )
    return { ...domainControls.aws, customDomains: true } as const;
  const target = project.awsRelease
    ? "aws"
    : project.workspaceId
      ? "cloud"
      : project.clusterId
        ? "cluster"
        : (project.deployTarget ?? "local");
  return domainControls[target] ?? domainControls.aws;
}
