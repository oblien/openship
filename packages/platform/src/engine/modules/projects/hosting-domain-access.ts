import {
  AppError,
  ValidationError,
  isValidCustomHostname,
  isWildcardHostname,
  normalizeCustomHostname,
  safeErrorMessage,
  type ManagedDestination,
} from "@repo/core";
import type { DeploymentHostingDomain } from "@repo/contracts";
import type { SiteDomainChange } from "@repo/adapters/compute";
import { repos } from "@repo/db";
import type { ExecutionContext } from "../../../context";
import { getRoutingBaseDomain, resolveManagedHostname } from "../../lib/routing-domains";
import { resolveCloudAccount } from "../credentials/cloud-account";
import { validateHostingDnsRoute } from "../dns/hosting-domain-dns";
import { hostingProvider } from "./hosting-provider";

export async function releaseDomains(
  org: string,
  id: string,
  destination: ManagedDestination,
  url?: string | null,
) {
  const hosting = hostingProvider(destination);
  if (!url || !URL.canParse(url) || !hosting.customDomains(url))
    throw new AppError(
      "This release does not support hosted custom domains.",
      409,
      "HOSTING_DOMAINS_UNAVAILABLE",
    );
  const { capabilities, record: connection } = await resolveCloudAccount(
    org,
    destination.credentialId,
    destination.region,
    "compute",
    destination.provider === "cloudflare" ? destination.linkedWorker : undefined,
  );
  if (capabilities.provider !== destination.provider || !capabilities.hostingDomains)
    throw new AppError(
      "The hosting account cannot manage domains.",
      409,
      "HOSTING_DOMAINS_UNAVAILABLE",
    );
  const adapter = capabilities.hostingDomains;
  const hostname = new URL(url).hostname;
  const domains = async (change?: SiteDomainChange) => {
    if (hosting.dns === "provider" && change)
      hosting.assertDomainWrite(connection.publicFields, change.certificateRef);
    try {
      return await adapter(id, hostname, change);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(safeErrorMessage(error), 502, "HOSTING_DOMAIN_PROVIDER_ERROR");
    }
  };
  const detach = async (alias: string) => {
    if (hosting.dns !== "provider" || !("detachDomain" in capabilities))
      throw new AppError(
        "The hosting account cannot detach domains.",
        409,
        "HOSTING_DOMAINS_UNAVAILABLE",
      );
    hosting.assertDomainWrite(connection.publicFields);
    await capabilities.detachDomain(id, hostname, alias);
  };
  return { adapter: domains, hosting, detach };
}

export type DomainAdapter = Awaited<ReturnType<typeof releaseDomains>>["adapter"];

export async function availableHostingHostname(id: string, name: string) {
  const hostname = normalizeCustomHostname(name);
  if (
    !isValidCustomHostname(hostname) ||
    isWildcardHostname(hostname) ||
    hostname === getRoutingBaseDomain().toLowerCase() ||
    resolveManagedHostname(hostname).isManaged
  )
    throw new AppError("Enter a public custom hostname.", 400, "INVALID_HOSTNAME");
  const claimed = await repos.domain.findByHostname(hostname);
  if (claimed && claimed.projectId !== id)
    throw new AppError("This hostname is already in use.", 409, "DOMAIN_IN_USE");
  return hostname;
}

/** Deployment and live edits grant the same, narrowly scoped DNS access. */
export async function requireRoutingDnsAccess(ctx: ExecutionContext) {
  const { requireOrganizationAdmin } = await import("../../lib/organization-authorization");
  const { authorization } = await import("../../lib/authorization");
  await authorization.authorize(
    { ...ctx, scopeMode: "fixed" },
    { resourceType: "settings", resourceId: "*", action: "admin" },
  );
  await requireOrganizationAdmin(ctx);
}

export async function reviewHostingDomain(
  org: string,
  projectId: string,
  destination: ManagedDestination,
  input: DeploymentHostingDomain,
): Promise<DeploymentHostingDomain> {
  const hostname = await availableHostingHostname(projectId, input.hostname);
  const { dnsCredentialId, replacement } = input;
  if (hostingProvider(destination).dns === "provider" && (dnsCredentialId || replacement))
    throw new ValidationError("Custom domains for this destination use the hosting account.");
  if (replacement && !dnsCredentialId)
    throw new ValidationError("A DNS replacement must include the reviewed connection.");
  if (dnsCredentialId)
    await validateHostingDnsRoute(org, projectId, hostname, dnsCredentialId, replacement);
  return {
    hostname,
    ...(dnsCredentialId && { dnsCredentialId }),
    ...(replacement && { replacement }),
  };
}

/** The settings form pins the displayed revision. The background worker reads
 * the current distribution and reacquires the project lock for each mutation. */
export async function attachReleaseDomains(
  id: string,
  adapter: DomainAdapter,
  input: Omit<SiteDomainChange, "revision"> & { revision?: string },
  waitForExisting?: (
    site: Awaited<ReturnType<typeof adapter>>,
  ) => Promise<Awaited<ReturnType<typeof adapter>>>,
) {
  const hostnames = await Promise.all(
    input.hostnames.map((name) => availableHostingHostname(id, name)),
  );
  if (input.revision) return adapter({ ...input, hostnames, revision: input.revision });
  let site = await adapter();
  if (site.pending && waitForExisting) site = await waitForExisting(site);
  if (hostnames.every((hostname) => site.aliases.includes(hostname))) return site;
  return adapter({ ...input, hostnames, revision: site.revision });
}
