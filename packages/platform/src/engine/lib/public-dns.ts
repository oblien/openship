import { Resolver } from "node:dns/promises";
import type { MxRecord } from "node:dns";

/** Public recursive resolvers used for internet-view DNS checks. */
export const PUBLIC_DNS_SERVERS = ["1.1.1.1", "8.8.8.8"] as const;

export function createPublicDnsResolver(): Resolver {
  const resolver = new Resolver();
  const configured = process.env.OPENSHIP_MAIL_DNS_RESOLVERS?.trim();
  resolver.setServers(configured ? configured.split(",").map((ip) => ip.trim()) : [...PUBLIC_DNS_SERVERS]);
  return resolver;
}

/** Use the recursive DNS servers provided by the control plane's network. */
export function createNetworkDnsResolver(): Resolver {
  return new Resolver({ timeout: 1500, tries: 2 });
}

export function primaryMxHosts(records: MxRecord[]): Set<string> {
  const priority = Math.min(...records.map(record => record.priority));
  return new Set(records.filter(record => record.priority === priority)
    .map(record => record.exchange.toLowerCase().replace(/\.$/, "")));
}
