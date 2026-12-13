import { AppError, normalizeServedHostname } from "@repo/core";
import type { ProjectTrafficSource } from "../../lib/project-analytics";
import { resolveCloudAccount } from "../credentials/cloud-account";
import { resolveDnsManager } from "../dns/dns-credential.service";
import { cloudflareZoneGeo, cloudflareZoneTraffic } from "@repo/adapters/compute";

type Hosted = Extract<ProjectTrafficSource, { kind: "cloudfront" | "worker" }>;
type Hour = { timestamp: number; requests: number; upload?: number; download?: number };

async function hostingAccount(org: string, source: Hosted) {
  const { credentialId } = source.destination;
  const region = source.kind === "cloudfront" ? source.destination.region : undefined;
  const link = source.kind === "worker" ? source.destination.linkedWorker : undefined;
  const { capabilities } = link
    ? await resolveCloudAccount(org, credentialId, region, "compute", link)
    : await resolveCloudAccount(org, credentialId, region);
  if (capabilities.provider !== source.deployTarget || !capabilities.hostingTraffic)
    throw new AppError(
      "Select the account that owns this release.",
      409,
      "COMPUTE_CONNECTION_REQUIRED",
    );
  return capabilities;
}

export async function hostedHours(
  org: string,
  project: string,
  source: Hosted,
  from: number,
  to: number,
): Promise<Hour[]> {
  const account = await hostingAccount(org, source);
  if (source.kind === "worker") {
    if (source.alias && "zoneTrafficAccess" in account) {
      const { token, zoneId } = await account.zoneTrafficAccess(
        project,
        source.domain,
        source.alias,
      );
      return cloudflareZoneTraffic(token, zoneId, source.alias, from, to);
    }
    // Static assets never invoke the script. workers.dev exposes no zone counters.
    if (source.destination.kind === "static") return [];
  }
  return account.hostingTraffic(project, source.domain, from, to);
}

/** Only query a hostname from the published receipt. The query string cannot
 * grant access to another host in the same Cloudflare account. Verify the live
 * Worker binding or proxied CNAME before requesting zone data. */
export async function hostedGeo(
  org: string,
  project: string,
  source: Hosted,
  from: number,
  to: number,
  collectPaths: boolean,
) {
  const host = source.alias;
  if (!host) return;
  if (source.kind === "worker") {
    const account = await hostingAccount(org, source);
    if (!("zoneTrafficAccess" in account)) return;
    const zone = await account.zoneTrafficAccess(project, source.domain, host);
    return cloudflareZoneGeo(zone.token, zone.zoneId, host, from, to, collectPaths);
  }
  const lookup = await resolveDnsManager(org, host);
  if (lookup.status !== "matched") return;
  const { provider, credentials, zone } = lookup.manager;
  if (provider.descriptor.name !== "cloudflare" || !credentials.apiToken) return;
  const records = await provider.listRecords(credentials, zone.id, { name: host });
  if (
    !records.some(
      (r) =>
        r.type === "CNAME" &&
        r.proxied &&
        normalizeServedHostname(r.name) === host &&
        normalizeServedHostname(r.content) === source.domain,
    )
  )
    return;
  return cloudflareZoneGeo(credentials.apiToken, zone.id, host, from, to, collectPaths);
}
