import { webhookProxyTarget } from "../config/index";
import type { HostPortTargetIdentity } from "./host-port-target";

/** The proxy terminates at the controller's loopback. Use the physical host
 * identity, since a "server" can also be the local This Server row. */
export function webhookRouteOptions(
  domain: string | null | undefined,
  target: HostPortTargetIdentity | null | undefined,
) {
  const webhookDomain = domain?.trim().toLowerCase();
  return webhookDomain && target?.targetKey === "local"
    ? { webhookDomain, webhookProxy: webhookProxyTarget }
    : undefined;
}
