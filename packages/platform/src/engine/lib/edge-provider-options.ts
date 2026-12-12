import { repos, type Server } from "@repo/db";
import type { EdgeProviderOptions } from "@repo/adapters";
import { resolveAcmeProviderOptions } from "./acme-config";
import { isLocalHostRow } from "./box-org";
import { createProvisionLock } from "./provision-lock";
import { env } from "../config/env";

/** One lock per edge, shared by deploys, verification, TLS and server settings.
 * Separate from provisioning: setup may already hold the provisioning lock. */
export function edgeProviderOptions(remoteServerId?: string, useOperatorAcme = !env.CLOUD_MODE): EdgeProviderOptions {
  return {
    // Instance certificate credentials belong to its operator. SaaS manages
    // untrusted customer hosts, which must use their own certificate accounts.
    ...(useOperatorAcme && !env.CLOUD_MODE ? resolveAcmeProviderOptions() : {}),
    configLock: createProvisionLock(
      remoteServerId ? `edge-config:server:${remoteServerId}` : "edge-config:local",
    ),
  };
}

/** Reuse an already-authorized row when available. Id-only callers also resolve
 * the local-host alias so every path selects the same edge lock. */
export async function resolveEdgeProviderOptions(
  target?: string | Server,
): Promise<EdgeProviderOptions> {
  if (!target) return edgeProviderOptions();
  const server = typeof target === "string" ? await repos.server.get(target) : target;
  if (!server) throw new Error(`Server not found: ${target}`);
  if (server.oblienCredentialId || (env.CLOUD_MODE && !server.isLocal))
    return edgeProviderOptions(server.id, false);
  if (server.sshHostKey && server.organizationId &&
      await repos.computeDestination.forServer(server.organizationId, server.id))
    return edgeProviderOptions(server.id, false);
  return edgeProviderOptions((await isLocalHostRow(server)) ? undefined : server.id);
}
