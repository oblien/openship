import { managedReleaseUrls } from "../../lib/managed-release-urls";
import { createHash } from "node:crypto";
import { AppError, isValidCustomHostname } from "@repo/core";
import type { DnsRouteReview } from "@repo/contracts";
import type { MatchedDnsManager } from "./dns-credential.service";
import { normalizeName } from "./names";
import {
  DnsApiError,
  dnsReadDenied,
  dnsRecordSnapshot,
  isHostingDnsRecord,
  staleDnsPlan,
  type DnsRecord,
  type DnsRecordInput,
} from "./types";

type RouteType = "A" | "AAAA" | "CNAME";
export function isTrafficType(type: string): type is RouteType {
  return type === "A" || type === "AAAA" || type === "CNAME";
}

export function reviewTrafficRecords(
  manager: MatchedDnsManager,
  hostname: string,
  type: RouteType,
  records: DnsRecord[],
): DnsRouteReview {
  const atName = records.filter((r) => normalizeName(r.name) === hostname);
  const relevant = atName.filter(
    (r) =>
      isTrafficType(r.type) ||
      (r.type === "NS" && hostname !== normalizeName(manager.zone.name)) ||
      (type === "CNAME" && (!manager.provider.supportsApexCname || r.type === "NS")),
  );
  const review: DnsRouteReview = {
    records: relevant.map((r) => ({
      type: r.type,
      ...(isTrafficType(r.type) && { target: r.content }),
    })),
  };
  const [record] = relevant;
  if (
    relevant.length === 1 &&
    isTrafficType(record.type) &&
    !isHostingDnsRecord(record) &&
    (type === record.type || manager.provider.replaceTrafficType) &&
    !(
      type === "CNAME" &&
      hostname === normalizeName(manager.zone.name) &&
      !manager.provider.supportsApexCname
    )
  ) {
    review.replacement = createHash("sha256")
      .update(
        JSON.stringify([
          manager.credentialId,
          manager.revision,
          manager.provider.name,
          manager.zone.id,
          hostname,
          type,
          dnsRecordSnapshot(relevant),
        ]),
      )
      .digest("hex");
  }
  return review;
}

export async function readDnsRoute(
  org: string,
  credentialId: string,
  name: string,
  type: RouteType,
  projectId?: string,
  zoneId?: string,
) {
  const hostname = normalizeName(name);
  if (!isValidCustomHostname(hostname))
    throw new AppError("Enter a valid hostname.", 400, "INVALID_HOSTNAME");
  const { resolveDnsManager } = await import("./dns-credential.service");
  const lookup = await resolveDnsManager(org, hostname, { credentialId, zoneId });
  const reconnect = () => new AppError("The DNS connection could not authenticate. Update its credentials and try again.", 409, "CONNECTION_RECONNECT_REQUIRED");
  if (lookup.status === "unauthorized") {
    if (lookup.reconnect) throw reconnect();
    throw dnsReadDenied("zone", lookup.tokenOwner);
  }
  if (lookup.status !== "matched")
    throw new AppError(
      lookup.status === "none" ? "This connection does not manage this hostname." : lookup.reason,
      409,
      "DNS_ROUTE_UNAVAILABLE",
    );
  const { provider, credentials, zone } = lookup.manager;
  const records = await provider
    .listRecords(credentials, zone.id, { name: hostname })
    .catch((error: unknown) => {
      // Access can be restricted to individual zones on an otherwise valid connection.
      if (error instanceof DnsApiError) {
        if (error.providerStatus === 401) throw reconnect();
        if (error.providerStatus === 403) throw dnsReadDenied("records", provider.tokenOwner?.(credentials));
      }
      throw error;
    });
  const review = reviewTrafficRecords(lookup.manager, hostname, type, records);
  const [record] = review.records;
  if (
    projectId &&
    type === "CNAME" &&
    review.records.length === 1 &&
    record.type === "CNAME" &&
    record.target
  ) {
    const { repos } = await import("@repo/db");
    const { findActiveDeployment } = await import("../../lib/active-deployment");
    const project = await repos.project.findById(projectId);
    const active =
      project?.organizationId === org ? await findActiveDeployment(project) : undefined;
    const providerUrl = managedReleaseUrls(active)?.providerUrl;
    if (providerUrl && normalizeName(record.target) === new URL(providerUrl).hostname)
      review.inPlace = true;
  }
  return { manager: lookup.manager, records, review };
}

export async function inspectDnsRoute(
  org: string,
  credentialId: string,
  hostname: string,
  type: RouteType,
  projectId?: string,
  zoneId?: string,
) {
  return (await readDnsRoute(org, credentialId, hostname, type, projectId, zoneId)).review;
}

/** In-sync traffic can be reused. Every other occupied destination needs the matching review. */
export function needsTrafficReplacement(
  review: DnsRouteReview,
  type: RouteType,
  desired: string,
  replacement?: string,
) {
  const [record] = review.records;
  if (
    review.records.length === 1 &&
    record.type === type &&
    normalizeName(record.target ?? "") === normalizeName(desired)
  )
    return false;
  if (!replacement && !review.records.length) return false;
  if (!replacement || review.replacement !== replacement) throw staleDnsPlan();
  return true;
}

/** The caller has resolved the pinned account and read the current record set. */
export async function replaceReviewedTraffic(
  manager: MatchedDnsManager,
  input: DnsRecordInput,
  records: DnsRecord[],
  approval: string,
) {
  if (!isTrafficType(input.type)) throw staleDnsPlan();
  const name = normalizeName(input.name);
  const review = reviewTrafficRecords(manager, name, input.type, records);
  if (review.replacement !== approval) throw staleDnsPlan();
  const current = records.find((r) => normalizeName(r.name) === name && isTrafficType(r.type))!;
  const { provider, credentials, zone } = manager;
  if (current.type === input.type)
    return provider.upsertRecord(
      credentials,
      zone.id,
      { ...input, ttl: input.ttl ?? current.ttl },
      dnsRecordSnapshot([current]),
    );
  return provider.replaceTrafficType!(credentials, zone.id, current, input);
}
