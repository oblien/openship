/**
 * Public mail-port health.
 *
 * This combines two different facts without conflating them:
 *   1. a listener scan on the mail host; and
 *   2. a TCP connection from the Openship API to the public DNS address. On a
 *      single-server install, this originates on the mail host itself.
 *
 * The first catches a stopped daemon or loopback-only bind. The second catches
 * host/provider firewalls and NAT rules. Neither fact alone can diagnose both.
 */

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { BlockList, isIPv6 } from "node:net";
import { networkInterfaces } from "node:os";
import { scanPorts, type CommandExecutor, type TcpProbeFailure } from "@repo/adapters";
// Own subpath, not the barrel: suites that mock `@repo/adapters` wholesale must still load this module.
import { CLOUDFLARE_IPV4, CLOUDFLARE_IPV6 } from "@repo/adapters/cloudflare-ips";
import { isSyntheticDnsAddress } from "../../lib/dns-address";
import { probePortsFromControlPlane } from "../../lib/port-reachability";
import { createPublicDnsResolver } from "../../lib/public-dns";

export const REQUIRED_PUBLIC_MAIL_PORTS = [
  { key: "smtp", port: 25, label: "SMTP inbound" },
  { key: "smtps", port: 465, label: "SMTP submission (TLS)" },
  { key: "submission", port: 587, label: "SMTP submission (STARTTLS)" },
  { key: "imaps", port: 993, label: "IMAP (TLS)" },
] as const;

const SMTP_INBOUND_PORT = 25;

/**
 * The API's outbound-25 filter and the mail host's inbound firewall can produce
 * the same timeout. Client-port handshakes cannot distinguish them, so keep
 * inbound reachability unverified until it is checked independently.
 */
const SMTP_INBOUND_UNVERIFIED_DETAIL =
  "Inbound TCP 25 could not be verified from the Openship API server. Providers " +
  "such as AWS can block this server's outbound port 25 even when inbound mail " +
  "works. Submission (465/587) and IMAP (993) are reachable. Verify port 25 from " +
  "an independent host or send a test message from another mail provider before " +
  "relying on inbound delivery. An SMTP relay in the Sending tab handles " +
  "outgoing mail only.";

/**
 * Cloudflare's proxy forwards web traffic only. A mail hostname left "proxied"
 * resolves to Cloudflare, every mail port times out there, and no firewall
 * change on the server can fix it — so it gets its own diagnosis.
 */
const cloudflareProxy = new BlockList();
for (const [ranges, family] of [[CLOUDFLARE_IPV4, "ipv4"], [CLOUDFLARE_IPV6, "ipv6"]] as const) {
  for (const cidr of ranges) {
    const [prefix, bits] = cidr.split("/");
    cloudflareProxy.addSubnet(prefix!, Number(bits), family);
  }
}

function cloudflareProxyDetail(hostname: string, address: string | null): string | undefined {
  if (!address || !cloudflareProxy.check(address, isIPv6(address) ? "ipv6" : "ipv4")) return undefined;
  return (
    `${hostname} resolves to Cloudflare's proxy (${address}), which does not forward mail ports. ` +
    `Set its DNS record to "DNS only" (grey cloud) so it points at the mail server, then retry.`
  );
}

export type MailPortReachabilityStatus =
  | "reachable"
  | "blocked"
  | "not_listening"
  | "not_exposed"
  | "unknown";

export interface MailPortReachabilityCheck {
  key: (typeof REQUIRED_PUBLIC_MAIL_PORTS)[number]["key"];
  port: number;
  label: string;
  status: MailPortReachabilityStatus;
  listening: boolean | null;
  exposed: boolean | null;
  reachable: boolean | null;
  failure?: TcpProbeFailure;
  detail?: string;
}

export interface MailPortReachability {
  hostname: string;
  /** The public-DNS address dialled from the control plane. */
  address: string | null;
  checkedAt: number;
  status: "ok" | "fail" | "unknown";
  ports: MailPortReachabilityCheck[];
  detail?: string;
}

/**
 * Only an isolated :25 timeout is ambiguous. Refusals, routing errors, local
 * bind failures, and unverified client ports must not receive this exception.
 */
function isSmtpInboundUnverified(ports: readonly MailPortReachabilityCheck[]): boolean {
  const smtp = ports.find((port) => port.port === SMTP_INBOUND_PORT);
  if (
    !smtp ||
    smtp.status !== "blocked" ||
    smtp.failure !== "timeout" ||
    !smtp.listening ||
    !smtp.exposed
  ) {
    return false;
  }
  return REQUIRED_PUBLIC_MAIL_PORTS.every(
    ({ port }) =>
      port === SMTP_INBOUND_PORT || ports.find((row) => row.port === port)?.status === "reachable",
  );
}

interface ReachabilityDependencies {
  interfaces?: typeof networkInterfaces;
  resolvePublicAddress?: (hostname: string) => Promise<string>;
  scan?: typeof scanPorts;
  probe?: typeof probePortsFromControlPlane;
}

export interface MailPortReachabilityOptions {
  /** Coalesce and cache checks for this server. Omit for an uncached probe. */
  cacheKey?: string;
  /** Ignore a prior health reading, e.g. immediately after setup or a timeout. */
  force?: boolean;
  /** Tests inject deterministic network dependencies through this seam. */
  dependencies?: ReachabilityDependencies;
}

const HEALTH_CACHE_TTL_MS = 60_000;
const healthCache = new Map<string, { expiresAt: number; value: Promise<MailPortReachability> }>();

/** Resolve through public DNS so the mail host's `/etc/hosts` cannot redirect us. */
export async function resolvePublicMailAddress(hostname: string): Promise<string> {
  const resolver = createPublicDnsResolver();

  const v4 = await resolver.resolve4(hostname).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/mail/mail-port-reachability.service"); return [] as string[]; });
  const usableV4 = v4.find((address) => !isSyntheticDnsAddress(address));
  if (usableV4) return usableV4;
  if (v4.length > 0) {
    throw new Error(
      `Public DNS returned only synthetic addresses for ${hostname}; disable the fake-IP DNS proxy and retry.`,
    );
  }

  const v6 = await resolver.resolve6(hostname).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/mail/mail-port-reachability.service"); return [] as string[]; });
  const usableV6 = v6.find((address) => !isSyntheticDnsAddress(address));
  if (usableV6) return usableV6;
  if (v6.length > 0) {
    throw new Error(
      `Public DNS returned only synthetic addresses for ${hostname}; disable the fake-IP DNS proxy and retry.`,
    );
  }

  throw new Error(`Public DNS has no A or AAAA address for ${hostname}.`);
}

export async function checkMailPortReachability(
  executor: CommandExecutor,
  hostname: string,
  options: MailPortReachabilityOptions = {},
): Promise<MailPortReachability> {
  const cacheId = options.cacheKey ? `${options.cacheKey}:${hostname.toLowerCase()}` : null;
  const now = Date.now();
  if (cacheId && !options.force) {
    const cached = healthCache.get(cacheId);
    if (cached && cached.expiresAt > now) return cached.value;
  }

  const value = runMailPortReachability(executor, hostname, options.dependencies);
  if (cacheId) {
    healthCache.set(cacheId, { expiresAt: now + HEALTH_CACHE_TTL_MS, value });
    void value.catch((diagnosticFailure) => {
      observeCaughtError(diagnosticFailure, "platform/engine/modules/mail/mail-port-reachability.service");
      // A forced refresh can replace an in-flight entry. An older rejected
      // promise must not delete the newer healthy reading.
      if (healthCache.get(cacheId)?.value === value) healthCache.delete(cacheId);
    });
  }
  return value;
}

async function runMailPortReachability(
  executor: CommandExecutor,
  hostname: string,
  dependencies: ReachabilityDependencies = {},
): Promise<MailPortReachability> {
  const scan = dependencies.scan ?? scanPorts;
  const probe = dependencies.probe ?? probePortsFromControlPlane;
  const resolvePublicAddress = dependencies.resolvePublicAddress ?? resolvePublicMailAddress;
  const checkedAt = Date.now();
  const listenerScan = await scan(executor);

  let address: string | null = null;
  let resolutionDetail: string | undefined;
  try {
    address = await resolvePublicAddress(hostname);
  } catch (err) {
    observeCaughtError(err, "platform/engine/modules/mail/mail-port-reachability.service");
    resolutionDetail = err instanceof Error ? err.message : "Public DNS lookup failed.";
  }

  const externallyProbeable = REQUIRED_PUBLIC_MAIL_PORTS.filter(
    ({ port }) =>
      listenerScan.scanned &&
      listenerScan.listeners.some(
        (listener) => listener.proto === "tcp" && listener.port === port && listener.exposed,
      ),
  ).map(({ port }) => port);
  const observations = address
    ? await probe(address, externallyProbeable, { timeoutMs: 1_500, concurrency: 4, maxPorts: 4 })
    : [];
  const byPort = new Map(observations.map((observation) => [observation.port, observation.result]));
  // A worker in an IPv4-only network namespace cannot test an IPv6 mail host.
  // Require both the kernel error and the missing interface. An unreachable
  // destination from an IPv6-capable worker is still a failed probe.
  const localIPv6Unavailable = address && isIPv6(address) &&
    observations.some(({ result }) => !result.ok && result.code === "ENETUNREACH") &&
    !Object.values((dependencies.interfaces ?? networkInterfaces)()).some(entries =>
      entries?.some(ip => ip.family === "IPv6" && !ip.internal && !ip.scopeid));
  const observerDetail = "This worker has no IPv6 connection to verify the public mail ports.";
  const proxyDetail = cloudflareProxyDetail(hostname, address);

  const ports: MailPortReachabilityCheck[] = REQUIRED_PUBLIC_MAIL_PORTS.map((definition) => {
    if (!listenerScan.scanned) {
      return {
        ...definition,
        status: "unknown",
        listening: null,
        exposed: null,
        reachable: null,
        detail: "The mail host listener table could not be read.",
      };
    }

    const listeners = listenerScan.listeners.filter(
      (listener) => listener.proto === "tcp" && listener.port === definition.port,
    );
    if (listeners.length === 0) {
      return {
        ...definition,
        status: "not_listening",
        listening: false,
        exposed: false,
        reachable: false,
        detail: `No TCP process is listening on port ${definition.port}.`,
      };
    }
    if (!listeners.some((listener) => listener.exposed)) {
      return {
        ...definition,
        status: "not_exposed",
        listening: true,
        exposed: false,
        reachable: false,
        detail: `Port ${definition.port} is bound only to loopback on the mail host.`,
      };
    }
    if (!address) {
      return {
        ...definition,
        status: "unknown",
        listening: true,
        exposed: true,
        reachable: null,
        detail: resolutionDetail,
      };
    }

    const observation = byPort.get(definition.port);
    if (!observation) {
      return {
        ...definition,
        status: "unknown",
        listening: true,
        exposed: true,
        reachable: null,
        detail: "The off-box TCP probe did not return a result.",
      };
    }
    if (observation.ok) {
      return {
        ...definition,
        status: "reachable",
        listening: true,
        exposed: true,
        reachable: true,
      };
    }
    if (localIPv6Unavailable && observation.code === "ENETUNREACH") {
      return {
        ...definition, status: "unknown", listening: true, exposed: true, reachable: null,
        failure: observation.reason, detail: observerDetail,
      };
    }
    return {
      ...definition,
      status: "blocked",
      listening: true,
      exposed: true,
      reachable: false,
      failure: observation.reason,
      detail: proxyDetail ?? observation.message,
    };
  });

  const smtpInboundUnverified = isSmtpInboundUnverified(ports);
  const hardFailure = ports.some((port) => {
    if (smtpInboundUnverified && port.port === SMTP_INBOUND_PORT) {
      return false;
    }
    return (
      port.status === "blocked" || port.status === "not_listening" || port.status === "not_exposed"
    );
  });
  // Preserve the failed probe in the per-port reading. The aggregate is unknown,
  // never healthy, while setup can use its existing warning path to continue.
  const unknown = smtpInboundUnverified || ports.some((port) => port.status === "unknown");
  const detail = hardFailure && proxyDetail ? proxyDetail
    : smtpInboundUnverified ? SMTP_INBOUND_UNVERIFIED_DETAIL
    : localIPv6Unavailable ? observerDetail : resolutionDetail;
  return {
    hostname,
    address,
    checkedAt,
    status: hardFailure ? "fail" : unknown ? "unknown" : "ok",
    ports,
    ...(detail ? { detail } : {}),
  };
}

export function mailReachabilityFailureMessage(
  result: MailPortReachability,
  onlyPorts?: readonly number[],
): string {
  const selected = onlyPorts
    ? result.ports.filter((port) => onlyPorts.includes(port.port))
    : result.ports;
  const failed = selected.filter(
    (port) => port.status !== "reachable" && port.status !== "unknown",
  );
  if (failed.length === 0) {
    return result.detail ?? "Public mail-port reachability could not be verified.";
  }

  const local = failed.filter(
    (port) => port.status === "not_listening" || port.status === "not_exposed",
  );
  const blocked = failed.filter((port) => port.status === "blocked");
  const messages: string[] = [];
  if (local.length > 0) {
    const ports = local.map((port) => `${port.port} (${port.status.replace("_", " ")})`).join(", ");
    messages.push(
      `Local mail listener problem: ${ports}. Start the relevant mail daemon and make sure it binds to a non-loopback interface.`,
    );
  }
  const proxyDetail = cloudflareProxyDetail(result.hostname, result.address);
  if (blocked.length > 0 && proxyDetail) {
    messages.push(proxyDetail);
  } else if (blocked.length > 0) {
    const ports = blocked.map((port) => port.port).join(", ");
    messages.push(
      `The mail daemon is listening, but TCP ${ports} cannot be reached through the public address. ` +
        `Allow the port in both the host firewall and your cloud provider firewall/security ` +
        `list/security group/NSG, then retry.`,
    );
  }
  return messages.join(" ");
}

/** Test/process lifecycle hook; production callers normally rely on the TTL. */
export function clearMailPortReachabilityCache(): void {
  healthCache.clear();
}
