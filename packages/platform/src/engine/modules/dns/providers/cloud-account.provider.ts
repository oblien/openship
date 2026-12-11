import { AppError } from "@repo/core";
import { cloudRecordTypes, recordHash, type CloudRecordSet } from "@repo/adapters/compute";
import { dnsTxtValue, quotedDnsTxt } from "../../../lib/dns-txt";
import { normalizeName, zoneCandidates } from "../names";
import {
  DnsApiError,
  DnsRecordConflictError,
  OPENSHIP_RECORD_COMMENT,
  isOpenshipManaged,
  checkDnsRecordSnapshot,
  selectDnsRecord,
  type DnsProvider,
  type DnsProviderCredentials,
  type DnsRecordType,
  type DnsRecord,
} from "../types";

/** Both APIs write whole record sets. Keep unrelated values, TTLs and ownership across every conditional write. */
export function cloudAccountDnsProvider(
  providerName: "aws-compute" | "azure-compute",
): DnsProvider {
  const aws = providerName === "aws-compute";
  const displayName = aws ? "Amazon Route 53" : "Azure DNS";
  const client = (access: DnsProviderCredentials) => {
    if (!access.cloudDns)
      throw new DnsApiError(providerName, 403, "Enable DNS management on this compute connection.");
    return access.cloudDns;
  };
  const format = (type: DnsRecordType, content: string) => {
    if (type === "TXT") return aws ? quotedDnsTxt(content) : dnsTxtValue(content);
    if (["NS", "CNAME", "MX"].includes(type)) return normalizeName(content);
    if (type === "SRV")
      return content.replace(/\S+$/, (target) => (target === "." ? target : normalizeName(target)));
    if (type === "AAAA") return new URL("http://[" + content + "]").hostname.slice(1, -1);
    return content;
  };
  const canonicalWire = (type: DnsRecordType, wire: string) => {
    if (type !== "MX" && type !== "SRV") return format(type, wire);
    const index = wire.indexOf(" ");
    return wire.slice(0, index + 1) + format(type, wire.slice(index + 1));
  };
  const ownership = (org: string, name: string, type: DnsRecordType, wire: string) =>
    recordHash(JSON.stringify([org, name, type, canonicalWire(type, wire)]));
  const record = (
    org: string,
    zone: string,
    name: string,
    type: DnsRecordType,
    wire: string,
    set: CloudRecordSet,
  ): DnsRecord => {
    const prefixed = type === "MX" || type === "SRV";
    const content = prefixed ? wire.slice(wire.indexOf(" ") + 1) : wire;
    return {
      id: Buffer.from(JSON.stringify([name, type, wire])).toString("base64url"),
      zoneId: zone,
      name,
      type,
      content: format(type, content),
      ttl: set.ttl,
      proxied: false,
      ...(prefixed && { priority: Number(wire.split(" ")[0]) }),
      ...(set.owned.includes(ownership(org, name, type, wire)) && {
        comment: OPENSHIP_RECORD_COMMENT,
      }),
    };
  };
  const checkName = (zone: string, name: string) => {
    const apex = aws ? zone.split(":")[1] : zone;
    if (!apex || (name !== apex && !name.endsWith("." + apex)))
      throw new AppError("The DNS record is outside the connected zone.", 400);
  };
  return {
    name: providerName,
    descriptor: {
      name: providerName,
      displayName,
      description: "Manage custom-domain records using a connected cloud account.",
      requiredScopes: aws
        ? [
            "route53:ListHostedZonesByName",
            "route53:ListResourceRecordSets",
            "route53:ChangeResourceRecordSets",
          ]
        : ["DNS Zone Contributor"],
    },
    formatContent: format,
    async preflight(credentials) {
      return credentials.cloudDns
        ? { ok: true }
        : { ok: false, reason: "Connect the compute account and enable DNS management." };
    },
    async findZone(credentials, hostname) {
      return client(credentials).findZone(zoneCandidates(hostname));
    },
    async listRecords(credentials, zone, filter) {
      const api = client(credentials);
      const keys = filter?.name
        ? (filter.type ? [filter.type] : cloudRecordTypes).map((type) => ({
            name: normalizeName(filter.name!),
            type,
          }))
        : (await api.keys(zone)).filter((k) => !filter?.type || filter.type === k.type);
      const out: DnsRecord[] = [];
      for (const { name, type } of keys) {
        checkName(zone, name);
        const set = await api.get(zone, name, type);
        out.push(...set.values.map((v) => record(api.organizationId, zone, name, type, v, set)));
      }
      return out;
    },
    async upsertRecord(credentials, zone, input, expectedRecords) {
      const api = client(credentials),
        name = normalizeName(input.name);
      checkName(zone, name);
      const set = await api.get(zone, name, input.type),
        content = format(input.type, input.content);
      const records = set.values.map((w) =>
        record(api.organizationId, zone, name, input.type, w, set),
      );
      checkDnsRecordSnapshot(records, expectedRecords);
      const { target, conflict } = selectDnsRecord(records, content, input);
      if (conflict) throw new DnsRecordConflictError(name, input.type, records.length);
      // TTL is shared by the whole set. A reviewed append only adds a value.
      const canSetTtl =
        !records.length || (!(expectedRecords && input.append) && records.every(isOpenshipManaged));
      const ttl = canSetTtl ? (input.ttl ?? set.ttl) : set.ttl;
      if (
        target?.content === content &&
        (input.priority === undefined || target.priority === input.priority) &&
        ttl === set.ttl
      )
        return target;
      let wire =
        input.type === "MX" || input.type === "SRV"
          ? (input.priority ?? 0) + " " + content
          : content;
      if (aws && ["CNAME", "NS", "MX", "SRV"].includes(input.type) && !wire.endsWith("."))
        wire += ".";
      const index = target ? records.indexOf(target) : -1;
      const values = [...set.values],
        owned = new Set(set.owned);
      if (index === -1) values.push(wire);
      else {
        owned.delete(ownership(api.organizationId, name, input.type, values[index]));
        values[index] = wire;
      }
      if (!target || isOpenshipManaged(target))
        owned.add(ownership(api.organizationId, name, input.type, wire));
      const next = { ...set, values, owned: [...owned], ttl };
      await api.replace(zone, name, input.type, set, next);
      return record(api.organizationId, zone, name, input.type, wire, next);
    },
    async deleteRecord(credentials, zone, id) {
      const [name, type, wire] = JSON.parse(Buffer.from(id, "base64url").toString()) as [
        string,
        DnsRecordType,
        string,
      ];
      if (!cloudRecordTypes.includes(type)) throw new AppError("Invalid record type.", 400);
      checkName(zone, name);
      const api = client(credentials),
        set = await api.get(zone, name, type),
        hash = ownership(api.organizationId, name, type, wire);
      const values = set.values.filter(
        (v) => ownership(api.organizationId, name, type, v) !== hash,
      );
      if (!set.owned.includes(hash) || values.length === set.values.length) return;
      await api.replace(zone, name, type, set, {
        ...set,
        values,
        owned: set.owned.filter((v) => v !== hash),
      });
    },
  };
}
