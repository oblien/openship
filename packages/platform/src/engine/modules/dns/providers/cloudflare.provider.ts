import { cloudflareAccountTokensUrl, routingDnsSupportsApexCname } from "@repo/core";
import { dnsApiToken } from "../types";
import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
/**
 * Cloudflare DNS provider.
 *
 * Talks to the v4 REST API with a scoped API token (Zone:Read + DNS:Edit). No
 * account ID needed: zone discovery is a name lookup, and every record call is
 * zone-scoped.
 */

import { checkCloudflareZoneAccess, cloudflareList, cloudflareRequest, cloudflareTokenOwner, CloudflareApiError } from "../../../lib/cloudflare-api";
import type {
  DnsProvider,
  DnsProviderCredentials,
  DnsRecord,
  DnsRecordInput,
  DnsRecordType,
  DnsZone,
} from "../types";
import {
  DnsApiError,
  DnsRecordConflictError,
  OPENSHIP_RECORD_COMMENT,
  isOpenshipManaged,
  dnsRecordSnapshot,
  checkDnsRecordSnapshot,
  selectDnsRecord,
} from "../types";
import { quotedDnsTxt } from "../../../lib/dns-txt";
// The walk is most-specific-first so a Cloudflare subdomain zone wins over its parent.
import { normalizeName, zoneCandidates } from "../names";

/** Cloudflare's max page size for DNS record lists. */
const PER_PAGE = 100;

/**
 * Hard stop on the pagination loop. A zone with more than 5 000 records at one
 * name does not exist; this exists so a provider that keeps reporting
 * `total_pages` can't spin us forever.
 */
const MAX_PAGES = 50;

interface CfZoneItem {
  account?: {id:string};
  id: string;
  name: string;
  status: string;
}

interface CfDnsRecordItem {
  id: string;
  zone_id: string;
  type: string;
  name: string;
  content: string;
  ttl: number;
  proxied: boolean;
  priority?: number;
  tags?: string[];
  comment?: string | null;
}

/** Preserve the DNS provider's public error contract. */
async function cfRequest<T>(token:string,path:string,options?:RequestInit) {
  try { return await cloudflareRequest<T>(token,path,options); }
  catch (error) { if(error instanceof CloudflareApiError) throw new DnsApiError("cloudflare",error.providerStatus,error.message); throw error; }
}
async function cfFetch<T>(token:string,path:string,options?:RequestInit):Promise<T> { return (await cfRequest<T>(token,path,options)).result; }

function toRecord(r: CfDnsRecordItem): DnsRecord {
  return {
    id: r.id,
    zoneId: r.zone_id,
    type: r.type as DnsRecordType,
    name: r.name,
    content: r.content,
    ttl: r.ttl,
    proxied: r.proxied ?? false,
    ...(typeof r.priority === "number" ? { priority: r.priority } : {}),
    ...(r.comment ? { comment: r.comment } : {}),
  };
}

function cloudflareZoneUrl(zone: DnsZone, section: string) {
  if (!zone.accountId) return undefined;
  return "https://dash.cloudflare.com/" + encodeURIComponent(zone.accountId) + "/" + encodeURIComponent(zone.name) + "/" + section;
}

export async function listCloudflareZones(token: string) {
  const zones = await cloudflareList<CfZoneItem>(token, "/zones?status=active&order=name", 50);
  return zones.map(({ id, name, account }) => ({ id, name, ...(account?.id && { accountId: account.id }) }));
}

export const cloudflareDnsProvider: DnsProvider = {
  name: "cloudflare",
  tokenOwner(credentials) {
    return cloudflareTokenOwner(dnsApiToken(credentials).trim());
  },
  async listZones(credentials) {
    try { return await listCloudflareZones(dnsApiToken(credentials)); }
    catch (error) {
      if (error instanceof CloudflareApiError) throw new DnsApiError("cloudflare", error.providerStatus, error.message);
      throw error;
    }
  },
  supportsApexCname: routingDnsSupportsApexCname.cloudflare,
  supportsProxiedCname: true,
  dnsUrl: (zone) => cloudflareZoneUrl(zone, "dns/records"),
  rulesUrl: (zone, record) =>
    record.proxied ? cloudflareZoneUrl(zone, "rules/overview") : undefined,

  formatContent(type, content) {
    return type === "TXT" ? quotedDnsTxt(content) : content;
  },

  descriptor: {
    name: "cloudflare",
    displayName: "Cloudflare",
    description:
      "Openship writes your domain's DNS records for you, so a new custom domain verifies and gets its certificate without you leaving the page.",
    requiredScopes: ["Zone:Zone:Read", "Zone:DNS:Edit"],
    tokenUrl: cloudflareAccountTokensUrl(),
  },

  async preflight(credentials: DnsProviderCredentials) {
    if (!dnsApiToken(credentials).trim()) {
      return { ok: false, reason: "Cloudflare API token is missing." };
    }

    try {
      await checkCloudflareZoneAccess(dnsApiToken(credentials));
      return { ok: true, detail: "Cloudflare zone list is accessible." };
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/dns/providers/cloudflare.provider");
      const reason =
        err instanceof CloudflareApiError && err.providerStatus === 403
          ? "Cloudflare denied permission to list zones with this connection."
          : err instanceof Error
            ? err.message
            : String(err);
      return { ok: false, reason };
    }
  },

  async findZone(credentials: DnsProviderCredentials, hostname: string, zoneId?: string): Promise<DnsZone | null> {
    if (zoneId) {
      if (!/^[a-z0-9_-]+$/i.test(zoneId)) return null;
      const zone = await cfFetch<CfZoneItem>(dnsApiToken(credentials), `/zones/${encodeURIComponent(zoneId)}`);
      if (zone.id !== zoneId || normalizeName(zone.name) !== normalizeName(hostname) ||
          (credentials.accountId && credentials.accountId !== zone.account?.id)) return null;
      return { id: zone.id, name: zone.name, status: zone.status, ...(zone.account?.id && { accountId: zone.account.id }) };
    }
    for (const candidate of zoneCandidates(hostname)) {
      // Not caught: an auth failure or a rate limit must reach the caller. A
      // swallowed 429 here becomes "no provider manages this domain", which
      // reads as a configuration mistake the operator did not make.
      const zones = await cfFetch<CfZoneItem[]>(
        dnsApiToken(credentials),
        `/zones?name=${encodeURIComponent(candidate)}&status=active${credentials.accountId ? `&account.id=${encodeURIComponent(credentials.accountId)}` : ""}`,
        { method: "GET" },
      );

      const zone = zones?.find(
        (zone) => normalizeName(zone.name) === candidate && (!credentials.accountId || zone.account?.id === credentials.accountId),
      );
      if (zone) {
        return {
          id: zone.id,
          name: zone.name,
          status: zone.status,
          ...(zone.account?.id && { accountId: zone.account.id }),
        };
      }
    }

    return null;
  },

  async listRecords(
    credentials: DnsProviderCredentials,
    zoneId: string,
    filter?: { name?: string; type?: DnsRecordType },
  ): Promise<DnsRecord[]> {
    const records: DnsRecord[] = [];

    for (let page = 1; page <= MAX_PAGES; page++) {
      const params = new URLSearchParams({ per_page: String(PER_PAGE), page: String(page) });
      if (filter?.name) params.set("name", normalizeName(filter.name));
      if (filter?.type) params.set("type", filter.type);

      const body = await cfRequest<CfDnsRecordItem[]>(
        dnsApiToken(credentials),
        `/zones/${encodeURIComponent(zoneId)}/dns_records?${params.toString()}`,
        { method: "GET" },
      );

      records.push(...(body.result ?? []).map(toRecord));

      // Absent result_info means the provider returned everything at once.
      const totalPages = body.result_info?.total_pages ?? 1;
      if (page >= totalPages) break;
    }

    return records;
  },

  async upsertRecord(
    credentials: DnsProviderCredentials,
    zoneId: string,
    input: DnsRecordInput,
    expectedRecords?: string,
  ): Promise<DnsRecord> {
    const name = normalizeName(input.name);
    const content = this.formatContent!(input.type, input.content);
    const desiredTtl = input.ttl ?? 1; // 1 = "automatic" in Cloudflare
    const ownMarker = input.comment ?? OPENSHIP_RECORD_COMMENT;

    const existing = await this.listRecords(credentials, zoneId, { name, type: input.type });

    checkDnsRecordSnapshot(existing, expectedRecords);
    const { target, conflict } = selectDnsRecord(existing, content, input);
    if (conflict) throw new DnsRecordConflictError(name, input.type, existing.length);
    if (target && input.append) return target;

    if (target) {
      // Preserve what we don't manage. Cloudflare proxying in particular is the
      // operator's choice: defaulting it to false silently takes a zone off the
      // orange cloud the first time a domain is re-added.
      const proxied = input.proxied ?? target.proxied;

      // Repointing a record the operator wrote is the point of connecting a domain;
      // CLAIMING it is not. `releaseRecords` deletes on our marker, so stamping it
      // here would make "remove this domain" destroy a record we never created and
      // whose original value we don't keep. Adopt the value, leave the ownership.
      const comment = isOpenshipManaged(target) ? ownMarker : target.comment;

      const unchanged =
        target.content === content &&
        target.proxied === proxied &&
        target.ttl === desiredTtl &&
        (input.priority == null || target.priority === input.priority) &&
        target.comment === comment;
      if (unchanged) return target;

      const updated = await cfFetch<CfDnsRecordItem>(
        dnsApiToken(credentials),
        `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(target.id)}`,
        {
          method: expectedRecords !== undefined ? "PATCH" : "PUT",
          body: JSON.stringify(
            expectedRecords !== undefined
              ? {
                  content,
                  ...(input.ttl !== undefined && { ttl: input.ttl }),
                  ...(input.proxied !== undefined && { proxied: input.proxied }),
                  ...(input.priority !== undefined && { priority: input.priority }),
                }
              : {
                  type: input.type,
                  name,
                  content,
                  ttl: desiredTtl,
                  proxied,
                  ...(input.priority != null ? { priority: input.priority } : {}),
                  comment,
                },
          ),
        },
      );
      return toRecord(updated);
    }

    // Nothing was there, so this record IS ours — mark it, and only this branch
    // does, which is what makes the marker mean "Openship created this".
    return this.createRecord!(credentials, zoneId, input);
  },

  async replaceTrafficType(credentials, zoneId, previous, input) {
    const token = dnsApiToken(credentials);
    const path = `/zones/${encodeURIComponent(zoneId)}/dns_records`;
    const raw = await cfFetch<CfDnsRecordItem>(
      token,
      `${path}/${encodeURIComponent(previous.id)}`,
      { method: "GET" },
    );
    checkDnsRecordSnapshot([toRecord(raw)], dnsRecordSnapshot([previous]));
    const batch = await cfFetch<{ posts: CfDnsRecordItem[] }>(token, `${path}/batch`, {
      method: "POST",
      body: JSON.stringify({
        deletes: [{ id: previous.id }],
        posts: [
          {
            name: input.name,
            type: input.type,
            content: input.content,
            ttl: raw.ttl,
            proxied: input.proxied ?? raw.proxied,
            comment: raw.comment ?? "",
            tags: raw.tags ?? [],
          },
        ],
      }),
    });
    return toRecord(batch.posts[0]);
  },

  async createRecord(credentials, zoneId, input) {
    const name = normalizeName(input.name);
    const content = this.formatContent!(input.type, input.content);
    const desiredTtl = input.ttl ?? 1;
    const ownMarker = input.comment ?? OPENSHIP_RECORD_COMMENT;
    const created = await cfFetch<CfDnsRecordItem>(
      dnsApiToken(credentials),
      `/zones/${encodeURIComponent(zoneId)}/dns_records`,
      {
        method: "POST",
        body: JSON.stringify({
          type: input.type,
          name,
          content,
          ttl: desiredTtl,
          proxied: input.proxied ?? false,
          ...(input.priority != null ? { priority: input.priority } : {}),
          comment: ownMarker,
        }),
      },
    );
    return toRecord(created);
  },

  async deleteRecord(
    credentials: DnsProviderCredentials,
    zoneId: string,
    recordId: string,
  ): Promise<void> {
    try {
      await cfFetch<{ id: string }>(
        dnsApiToken(credentials),
        `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
        { method: "DELETE" },
      );
    } catch (err) {
      // Already gone is the outcome we wanted. Idempotent so a retried cleanup
      // (or two overlapping ones) doesn't fail the caller.
      if (err instanceof DnsApiError && err.providerStatus === 404) return;
      throw err;
    }
  },
};
