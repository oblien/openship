import { OperationError } from "@repo/contracts";
import { repos, type Server, type ConnectedServer } from "@repo/db";
import type { ExecutionContext } from "../../../context";
import { authorization } from "../../lib/authorization";
import { tryWithProvisionLock } from "../../lib/provision-lock";
import { isLocalHostRow } from "../../lib/box-org";
import { assertServerExecution, requireConnectedServer } from "./server-access";
import { getActiveSetupSession } from "./setup-session";

/** Share deployment provisioning's lock across installers, removers and replicas.
 * The callback owns the lock until all host work finishes, including SSE work. */
export async function withServerProvisioning<T>(
  ctx: ExecutionContext,
  serverId: string,
  work: (server: ConnectedServer) => Promise<T>,
): Promise<T> {
  return lockedProvisioning(ctx, serverId, requireConnectedServer, work);
}

/** Component setup may use a VM-bound Runtime connection. Host administration stays SSH-only. */
export function withComponentProvisioning<T>(
  ctx: ExecutionContext, serverId: string, requested: readonly string[], work: (server: Server) => Promise<T>,
) {
  async function componentTarget(context: ExecutionContext, id: string) {
    const server = await repos.server.getInOrganization(id, context.organizationId);
    if (!server?.oblienCredentialId) return requireConnectedServer(context, id);
    if (!server.oblienVmId || server.workspaceId || server.sshHost || server.isLocal || requested.some(name => name !== "edge"))
      throw new OperationError("Only OpenShip Edge can be installed on this connected VM.", 409, "CAPABILITY_UNAVAILABLE");
    await assertServerExecution(server);
    return server;
  }
  return lockedProvisioning(ctx, serverId, componentTarget, work);
}

async function lockedProvisioning<T, S extends Server>(
  ctx: ExecutionContext, serverId: string, resolve: (context: ExecutionContext, id: string) => Promise<S>, work: (server: S) => Promise<T>,
): Promise<T> {
  const permission = { resourceType: "server", resourceId: serverId, action: "admin" } as const;
  await authorization.authorize(ctx, permission);
  const target = await resolve(ctx, serverId);
  const scope = (await isLocalHostRow(target)) ? "provision:local" : `provision:server:${serverId}`;
  const busy = () => {
    const session = getActiveSetupSession(serverId);
    return new OperationError("install_in_progress", 409, "install_in_progress", {
      error: "install_in_progress",
      ...(session ? { sessionId: session.id } : {}),
    });
  };
  const result = await tryWithProvisionLock(scope, async () => {
    await authorization.authorize(ctx, permission);
    const server = await resolve(ctx, serverId);
    if (getActiveSetupSession(serverId)) throw busy();
    return { value: await work(server) };
  });
  if (!result) throw busy();
  return result.value;
}
