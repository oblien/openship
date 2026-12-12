import { createHash } from "node:crypto";
export type CloudRecordType = "A" | "AAAA" | "CNAME" | "TXT" | "MX" | "NS" | "SRV";
export const cloudRecordTypes: CloudRecordType[] = ["A", "AAAA", "CNAME", "TXT", "MX", "NS", "SRV"];
export interface CloudZone {
  id: string;
  name: string;
  status: string;
}
export interface CloudRecordSet {
  ttl: number;
  values: string[];
  /** Hashes of individual managed values. Other values at the same name remain independently owned. */
  owned: string[];
  version?: unknown;
}
export interface CloudDnsClient {
  findZone(candidates: string[]): Promise<CloudZone | null>;
  keys(zone: string): Promise<{ name: string; type: CloudRecordType }[]>;
  get(zone: string, name: string, type: CloudRecordType): Promise<CloudRecordSet>;
  replace(
    zone: string,
    name: string,
    type: CloudRecordType,
    previous: CloudRecordSet,
    next: CloudRecordSet,
  ): Promise<void>;
}
export const recordHash = (value: string) => createHash("sha256").update(value).digest("hex");
export const dnsName = (name: string) => name.toLowerCase().replace(/\.+$/, "");
