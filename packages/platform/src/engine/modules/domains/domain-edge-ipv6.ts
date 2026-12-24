import { reportCaughtError } from "@repo/core/diagnostics";
import { ipAddressVersion } from "@repo/core";
import type { Server } from "@repo/db";
import { assertServerExecution } from "../system/server-access";
import { sshManager } from "../../lib/ssh-manager";
import { isPrivateIp } from "../../lib/ssrf-guard";

// Confirm both wildcard sockets in the serving host's network namespace.
// Route lookup asks the kernel for its public interface without sending traffic.
const readAddresses = `awk '
  $4 == "0A" && $2 == "00000000000000000000000000000000:0050" { http = 1 }
  $4 == "0A" && $2 == "00000000000000000000000000000000:01BB" { https = 1 }
  END { exit !(http && https) }
' /proc/net/tcp6 2>/dev/null || exit 0
dev=$(ip -6 route get 2606:4700:4700::1111 2>/dev/null |
  awk '{for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit }}')
[ -n "$dev" ] || exit 0
ip -o -6 addr show dev "$dev" scope global 2>/dev/null || true`;

export function selectDomainIpv6(output: string, preferred?: string | null): string | null {
  const addresses = output.split("\n").flatMap((line) => {
    if (/\b(?:temporary|tentative|dadfailed|deprecated)\b/.test(line)) return [];
    const address = line.match(/\binet6\s+([^/\s]+)\//)?.[1];
    // Public global unicast only. In particular, v4-mapped IPs must not become AAAA.
    return address && /^[23][0-9a-f]{3}:/i.test(address) &&
      ipAddressVersion(address) === 6 && !isPrivateIp(address) ? [address] : [];
  });
  const preferredHost = preferred?.replace(/^\[|\]$/g, "").toLowerCase();
  return addresses.find((address) => address.toLowerCase() === preferredHost) ??
    (addresses.length === 1 ? addresses[0]! : null);
}

/** Probe only the same organization-scoped server that supplied the A record. */
export async function resolveDomainEdgeIpv6(server: Server, preferred?: string | null): Promise<string | null> {
  try {
    await assertServerExecution(server);
    return await sshManager.withExecutor(server.id, async (executor) =>
      selectDomainIpv6(await executor.exec(readAddresses, { timeout: 3000 }), preferred),
    );
  } catch (error) {
    reportCaughtError(error, "platform/engine/modules/domains/domain-edge-ipv6");
    return null;
  }
}
