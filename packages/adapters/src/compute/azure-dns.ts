import { AppError } from "@repo/core";
import { azureContinuation, azureResourceGroup, type AzureAccountOptions } from "./azure-account";
import {
  cloudRecordTypes,
  dnsName,
  type CloudDnsClient,
  type CloudRecordType,
} from "./dns-record-sets";

const api = "?api-version=2018-05-01";
const properties = {
  A: "ARecords",
  AAAA: "AAAARecords",
  TXT: "TXTRecords",
  MX: "MXRecords",
  NS: "NSRecords",
  SRV: "SRVRecords",
  CNAME: "CNAMERecord",
} as const;
type Entry = Record<string, string | string[] | number>;
interface RecordSet {
  etag: string;
  name: string;
  type: string;
  properties: {
    TTL: number;
    metadata?: Record<string, string>;
    targetResource?: { id?: string };
  } & Partial<Record<(typeof properties)[CloudRecordType], Entry | Entry[]>>;
}
const value = (t: CloudRecordType, e: Entry): string => {
  switch (t) {
    case "A":
      return String(e.ipv4Address);
    case "AAAA":
      return String(e.ipv6Address);
    case "NS":
      return String(e.nsdname);
    case "CNAME":
      return String(e.cname);
    case "MX":
      return e.preference + " " + e.exchange;
    case "SRV":
      return [e.priority, e.weight, e.port, e.target].join(" ");
    case "TXT":
      return Array.isArray(e.value) ? e.value.join("") : String(e.value);
  }
};
const entry = (t: CloudRecordType, v: string): Entry => {
  switch (t) {
    case "A":
      return { ipv4Address: v };
    case "AAAA":
      return { ipv6Address: v };
    case "NS":
      return { nsdname: v };
    case "CNAME":
      return { cname: v };
    case "MX": {
      const [priority, exchange] = v.split(" ");
      return { preference: Number(priority), exchange };
    }
    case "SRV": {
      const [priority, weight, port, target] = v.split(" ");
      return { priority: Number(priority), weight: Number(weight), port: Number(port), target };
    }
    case "TXT": {
      const chunks: string[] = [];
      let part = "";
      for (const ch of v) {
        if (Buffer.byteLength(part + ch) > 255) {
          chunks.push(part);
          part = "";
        }
        part += ch;
      }
      return { value: [...chunks, part] };
    }
  }
};
export function azureDnsClient(options: AzureAccountOptions): CloudDnsClient {
  const { arm, groupPath } = azureResourceGroup(options);
  const base = (zone: string) =>
    "/providers/Microsoft.Network/dnsZones/" + encodeURIComponent(zone);
  const path = (zone: string, name: string, type: string) => {
    if (name !== zone && !name.endsWith("." + zone))
      throw new AppError("Record is outside this DNS zone.", 400);
    return (
      base(zone) +
      "/" +
      type +
      "/" +
      encodeURIComponent(name === zone ? "@" : name.slice(0, -zone.length - 1)) +
      api
    );
  };
  return {
    async findZone(candidates) {
      for (const name of candidates)
        if (await arm(base(name) + api)) return { name, id: name, status: "active" };
      return null;
    },
    async keys(zone) {
      const result: { name: string; type: CloudRecordType }[] = [];
      let url = base(zone) + "/recordsets" + api;
      for (let i = 0; i < 50; i++) {
        const page = await arm<{ value: RecordSet[]; nextLink?: string }>(url);
        for (const r of page?.value ?? []) {
          const type = r.type.split("/").at(-1)!.toUpperCase() as CloudRecordType;
          if (cloudRecordTypes.includes(type))
            result.push({ name: r.name === "@" ? zone : dnsName(r.name + "." + zone), type });
        }
        if (!page?.nextLink) return result;
        const collection = base(zone) + "/recordsets";
        url = collection + "?" + azureContinuation(page.nextLink, groupPath, collection);
      }
      throw new Error("Too many Azure DNS records.");
    },
    async get(zone, name, type) {
      const set = await arm<RecordSet>(path(zone, name, type));
      if (set && (!set.etag || set.properties.targetResource?.id))
        throw new AppError("This Azure alias record is managed outside OpenShip.", 409);
      const data = set?.properties[properties[type]];
      return {
        ttl: set?.properties.TTL ?? 300,
        values: (data ? (Array.isArray(data) ? data : [data]) : []).map((e) => value(type, e)),
        owned: Object.entries(set?.properties.metadata ?? {})
          .filter(([key, value]) => /^openship-[0-9a-f]{64}$/.test(key) && value === "1")
          .map(([key]) => key.slice(9)),
        version: set,
      };
    },
    async replace(zone, name, type, previous, next) {
      const old = previous.version as RecordSet | undefined;
      const condition: Record<string, string> = old
        ? { "If-Match": old.etag }
        : { "If-None-Match": "*" };
      if (!next.values.length) {
        if (old) await arm(path(zone, name, type), "DELETE", undefined, condition);
        return;
      }
      const entries = next.values.map((v) => entry(type, v));
      const metadata = { ...old?.properties.metadata };
      for (const hash of previous.owned) delete metadata["openship-" + hash];
      for (const hash of next.owned) metadata["openship-" + hash] = "1";
      await arm(
        path(zone, name, type),
        "PUT",
        {
          properties: {
            TTL: next.ttl,
            metadata,
            [properties[type]]: type === "CNAME" ? entries[0] : entries,
          },
        },
        condition,
      );
    },
  };
}
