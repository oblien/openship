import { reportCaughtError } from "@repo/core/diagnostics";
import { invalidateHostCapacity } from "./host-capacity";
import { invalidateOpenRestyPaths } from "./openresty-paths";
import { sshManager } from "./ssh-manager";

export async function invalidateRemovedServer(organizationId: string, serverId: string) {
  sshManager.invalidate(serverId);
  await Promise.all([
    invalidateOpenRestyPaths(serverId),
    invalidateHostCapacity(organizationId, serverId),
  ]).catch((error) => reportCaughtError(error, "platform/server-cache"));
}
