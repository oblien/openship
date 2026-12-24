import { AppError, isApexDomain, isRoutingDnsProvider, isWildcardHostname, normalizeServedHostname } from "@repo/core";
import { repos } from "@repo/db";
import { createProvisionLock } from "../../lib/provision-lock";
import type { HostingDomainDns, HostingDomains } from "@repo/contracts";
import { hostingDnsMarker, staleDnsPlan } from "./types";
import { listCredentials, resolveDnsManager, type MatchedDnsManager } from "./dns-credential.service";

import { readDnsRoute, replaceReviewedTraffic, reviewTrafficRecords } from "./route-review";
import { zoneCandidates } from "./names";

type HostedRecord = Awaited<ReturnType<typeof repos.domain.listHostedDnsRecords>>[number];

async function recordedManager(org: string, row: HostedRecord, cleanup: boolean) {
  // Resolve the recorded apex itself. A newly delegated child zone may now
  // be the longest suffix for this hostname, even on the same connection.
  if (!zoneCandidates(row.hostname).includes(row.zoneName)) throw staleDnsPlan();
  const lookup = await resolveDnsManager(org, row.zoneName, {
    credentialId: row.credentialId, zoneId: row.zoneId, allowInactiveZone: cleanup,
  });
  if (lookup.status !== "matched")
    throw new AppError(lookup.status === "none"
      ? `Reconnect the original DNS connection for ${row.hostname} and try again.` : lookup.reason,
      409, "HOSTING_DNS_UNAVAILABLE");
  const { manager } = lookup;
  if (manager.provider.name !== row.provider || manager.credentialId !== row.credentialId ||
      manager.zone.id !== row.zoneId || normalizeServedHostname(manager.zone.name) !== row.zoneName)
    throw staleDnsPlan();
  return lookup;
}

export async function hostingDns(
  org: string,
  id: string,
  site: Pick<HostingDomains, "domain" | "pending">,
  hostname: string,
  create: boolean,
  proxied: boolean,
  credentialId?: string,
  replacement?: string,
): Promise<HostingDomainDns> {
  const recorded = !credentialId && (await repos.domain.listHostedDnsRecords(org, id))
    .find(row => row.hostname === hostname && row.target === site.domain);
  const lookup = recorded
    ? await recordedManager(org, recorded, false)
    : await resolveDnsManager(org, hostname, credentialId ? { credentialId } : {});
  if (lookup.status === "unauthorized" || lookup.status === "unavailable")
    throw new AppError(lookup.reason, 502, "HOSTING_DNS_UNAVAILABLE");
  const result: HostingDomainDns = {
    hostname,
    target: site.domain,
    state: "manual",
    canCreate: false,
    canProxy: false,
    record: isApexDomain(hostname) ? "ALIAS" : "CNAME",
  };
  if (lookup.status === "matched") {
    const { provider, credentials, zone } = lookup.manager;
    const records = (await provider.listRecords(credentials, zone.id, { name: hostname })).filter(
      (r) => normalizeServedHostname(r.name) === hostname,
    );
    result.provider = provider.descriptor.displayName;
    result.dnsUrl = provider.dnsUrl?.(zone);
    result.record =
      hostname === normalizeServedHostname(zone.name) && !provider.supportsApexCname
        ? "ALIAS"
        : "CNAME";
    const match = records.find(
      (r) => r.type === "CNAME" && normalizeServedHostname(r.content) === site.domain,
    );
    if (match) {
      result.state = "configured";
      if (provider.descriptor.name === "cloudflare" && match.proxied) result.proxy = "cloudflare";
      result.rulesUrl = provider.rulesUrl?.(zone, match);
      return result;
    }
    // A CNAME cannot replace other data at the same owner name. Cloudflare supports apex flattening.
    const review = reviewTrafficRecords(lookup.manager, hostname, "CNAME", records);
    const occupied = review.records.length > 0;
    if (create && !site.pending && replacement && result.record === "CNAME") {
      const updated = await replaceReviewedTraffic(
        lookup.manager,
        {
          name: hostname,
          type: "CNAME",
          content: site.domain,
        },
        records,
        replacement,
      );
      return {
        ...result,
        state: "configured",
        ...(provider.name === "cloudflare" && updated.proxied && { proxy: "cloudflare" as const }),
        rulesUrl: provider.rulesUrl?.(zone, updated),
      };
    }
    result.state = result.record === "ALIAS" ? "manual" : occupied ? "conflict" : "missing";
    result.canCreate =
      !site.pending &&
      result.state === "missing" &&
      result.record === "CNAME" &&
      !!provider.createRecord;
    result.canProxy = result.canCreate && !!provider.supportsProxiedCname;
    if (create && result.canCreate && provider.createRecord && (!proxied || result.canProxy)) {
      const { credentialId, revision } = lookup.manager;
      const created = await createProvisionLock(`connection:token:${org}:${credentialId}`).run(async () => {
        // A disconnect or key rotation cannot race creation and its receipt.
        const locked = await resolveDnsManager(org, zone.name, {
          review: { credentialId, revision, provider: provider.name }, zoneId: zone.id,
        });
        if (locked.status !== "matched" || locked.manager.zone.id !== zone.id ||
            locked.manager.credentialId !== credentialId || locked.manager.provider.name !== provider.name)
          throw staleDnsPlan();
        const record = await provider.createRecord!(locked.manager.credentials, zone.id, {
          name: hostname,
          type: "CNAME",
          content: site.domain,
          proxied,
          comment: hostingDnsMarker(id),
        });
        try {
          await repos.domain.saveHostedDnsRecord({
            organizationId: org, projectId: id, hostname, target: site.domain, credentialId,
            provider: provider.name, zoneId: zone.id, zoneName: normalizeServedHostname(zone.name), recordId: record.id,
          });
        } catch {
          // Avoid leaving a record without its receipt. Re-read it first so
          // an operator edit made since the create is never removed here.
          if (record.id) await deleteOwnedRecords(locked.manager, id, hostname, site.domain, record.id);
          throw new AppError("OpenShip could not save the DNS record. Retry routing to check the record and finish connecting this domain.", 500, "HOSTING_DNS_SAVE_FAILED");
        }
        return record;
      });
      return {
        ...result,
        canCreate: false,
        canProxy: false,
        state: "configured",
        ...(provider.descriptor.name === "cloudflare" &&
          created.proxied && { proxy: "cloudflare" as const }),
        rulesUrl: provider.rulesUrl?.(zone, created),
      };
    }
  }
  if (create)
    throw new AppError(
      "Review the current DNS records before making this change.",
      409,
      "HOSTING_DNS_CHANGED",
    );
  return result;
}

async function deleteOwnedRecords(
  manager: MatchedDnsManager, project: string, hostname: string, target: string, recordId?: string,
) {
  const { provider, credentials, zone } = manager;
  if (!provider.createRecord) return;
  const records = await provider.listRecords(credentials, zone.id, { name: hostname, type: "CNAME" });
  for (const record of records) {
    if (
      (recordId === undefined || record.id === recordId) &&
      record.type === "CNAME" &&
      record.comment === hostingDnsMarker(project) &&
      normalizeServedHostname(record.name) === hostname &&
      normalizeServedHostname(record.content) === target
    )
      await provider.deleteRecord(credentials, zone.id, record.id);
  }
}

/** Only records created by this project that still target its distribution.
 * Keep receipts through teardown retries, until the project row is deleted. */
export async function releaseHostingDns(
  org: string,
  project: string,
  target?: string,
  aliases: string[] = [],
  onlyHostname?: string,
) {
  const saved = await repos.domain.listHostedDnsRecords(org, project);
  for (const row of saved) {
    if (onlyHostname && row.hostname !== onlyHostname) continue;
    if ((target && row.target !== target) || isWildcardHostname(row.hostname)) continue;
    const { manager } = await recordedManager(org, row, true);
    await deleteOwnedRecords(manager, project, row.hostname, row.target, row.recordId);
  }

  // Older deployments have no receipt. Check each connected account and its
  // overlapping parent zones. Never broaden a recorded identity on a retry.
  if (!target) return;
  const legacy = aliases.filter(name => (!onlyHostname || name === onlyHostname) && !isWildcardHostname(name) && !saved.some(row => row.hostname === name));
  if (!legacy.length) return;
  const accounts = (await listCredentials(org)).filter(c =>
    c.status === "active" && !c.discoveryOnly && isRoutingDnsProvider(c.provider));
  for (const hostname of legacy) {
    for (const { id } of accounts) {
      let candidates = zoneCandidates(hostname);
      while (candidates.length) {
        const lookup = await resolveDnsManager(org, candidates[0], { credentialId: id, allowInactiveZone: true });
        if (lookup.status === "none") break;
        if (lookup.status !== "matched")
          throw new AppError(lookup.reason, 502, "HOSTING_DNS_UNAVAILABLE");
        const index = candidates.indexOf(normalizeServedHostname(lookup.manager.zone.name));
        if (index === -1 || lookup.manager.credentialId !== id) throw staleDnsPlan();
        await deleteOwnedRecords(lookup.manager, project, hostname, target);
        candidates = candidates.slice(index + 1);
      }
    }
  }
}

function assertHostedDnsSupported({ provider, zone }: MatchedDnsManager, hostname: string) {
  if (!provider.createRecord || (normalizeServedHostname(zone.name) === hostname && !provider.supportsApexCname))
    throw new AppError(
      `Choose a subdomain for ${provider.descriptor.displayName}, or configure the root domain manually.`,
      400,
      "HOSTING_DNS_UNSUPPORTED",
    );
}

/** Reject changed traffic and revoked access before starting the paid build. */
export async function validateHostingDnsRoute(
  org: string, projectId: string, hostname: string, credentialId: string, replacement?: string,
) {
  const { manager, review } = await readDnsRoute(org, credentialId, hostname, "CNAME", projectId);
  assertHostedDnsSupported(manager, hostname);
  if (review.inPlace) return;
  if (replacement ? review.replacement !== replacement : review.records.length > 0) throw staleDnsPlan();
}

export async function publishCertificateProof(
  org: string,
  hostname: string,
  credentialId: string,
  name: string,
  value: string,
) {
  const lookup = await resolveDnsManager(org, hostname, { credentialId });
  if (lookup.status !== "matched")
    throw new AppError(
      lookup.status === "none" ? "This DNS connection does not manage the selected hostname." : lookup.reason,
      409, "HOSTING_DNS_UNAVAILABLE",
    );
  assertHostedDnsSupported(lookup.manager, hostname);
  const { provider, zone, credentials } = lookup.manager;
  const existing = await provider.listRecords(credentials, zone.id, { name });
  if (
    existing.some(
      (r) => r.type === "CNAME" && normalizeServedHostname(r.content) === value && !r.proxied,
    )
  )
    return;
  if (existing.length)
    throw new AppError(`A conflicting DNS record exists at ${name}.`, 409, "HOSTING_DNS_CHANGED");
  // ACM reuses validation records on renewal. Keep their lifetime independent of a project route.
  await provider.createRecord!(credentials, zone.id, {
    type: "CNAME",
    name,
    content: value,
    proxied: false,
    comment: "AWS certificate validation",
  });
}
