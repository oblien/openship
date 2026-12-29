import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { AppError } from "@repo/core";
import type { InboxDnsRequest } from "@repo/contracts/managed-mail";
import {
  applyReviewedRecords,
  planRecords,
} from "@repo/platform/engine/modules/dns/dns-credential.service";
import { normalizeName } from "@repo/platform/engine/modules/dns/names";
import type { DnsRecordInput, DnsRecordType } from "@repo/platform/engine/modules/dns/types";
import type { DnsRecordSet, PersistedDnsRecord } from "@repo/platform/engine/modules/mail/mail-state";
import { acknowledgeDomainDns, getPublishableDomainDns } from "@repo/platform/engine/modules/mail/admin/domain-dns.service";

export type MailDnsReview = {
  organizationId: string;
  userId: string;
  serverId?: string;
} & ({ action: "plan"; credentialId?: string } | { action: "apply"; planId: string });

/** A mail review is valid only for this source and step. The shared DNS engine
 * also binds the preview to the account, zone, desired records and live state. */
export function reviewMailRecords(
  request: MailDnsReview,
  source: ["mailbox"] | ["inbox", InboxDnsRequest["stage"], string] | ["sender" | "return-path", string],
  domain: string,
  records: DnsRecordInput[],
) {
  const { organizationId, userId, serverId } = request;
  const hostname = normalizeName(domain);
  const scope = { domainId: JSON.stringify(["mail", ...source, hostname]), userId, serverId };
  for (const record of records) {
    const name = normalizeName(record.name);
    if (!hostname || (name !== hostname && !name.endsWith("." + hostname))) {
      throw new AppError("A DNS record is outside the selected mail domain.", 409);
    }
  }
  return request.action === "plan"
    ? planRecords(organizationId, hostname, records, scope, request.credentialId)
    : applyReviewedRecords(organizationId, hostname, records, scope, request.planId);
}

type DomainDnsSource = {
  read(serverId: string, domain: string): Promise<{ records: Partial<DnsRecordSet>; primary?: boolean } | null>;
  acknowledge(serverId: string, domain: string): Promise<unknown>;
};

const localSource: DomainDnsSource = { read: getPublishableDomainDns, acknowledge: acknowledgeDomainDns };

function recordSetToInputs(set: Partial<DnsRecordSet>): DnsRecordInput[] {
  return [set.a, set.aaaa, set.mx, set.spf, set.dkim, set.dmarc, ...(set.extraRecords ?? [])]
    .filter((r): r is PersistedDnsRecord => Boolean(r?.value))
    .map((r) => ({
      type: r.type as DnsRecordType,
      name: r.name,
      content: r.value,
      ...(typeof r.priority === "number" && { priority: r.priority }),
      ...(["A", "AAAA", "CNAME"].includes(r.type) && { proxied: false }),
    }));
}

/** Re-read the authoritative mail state for both preview and apply. */
export async function configureMailDomainDns(
  request: MailDnsReview & { serverId: string },
  domain: string,
  source: DomainDnsSource = localSource,
) {
  const { serverId } = request;
  const state = await source.read(serverId, domain);
  const records = state ? recordSetToInputs(state.records) : [];
  const result = await reviewMailRecords(request, ["mailbox"], domain, records);
  if ("provisioned" in result && result.provisioned && state && !state.primary) {
    await source.acknowledge(serverId, domain).catch((error) => {
      observeCaughtError(error, "api/modules/mail/admin/domain-dns-provider.service");
    });
  }
  return result;
}
