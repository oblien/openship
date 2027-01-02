import { authorization } from "../../lib/authorization";
import { AppError, NotFoundError } from "@repo/contracts";
import { repos, type Server, type ConnectedServer } from "@repo/db";
import type { ExecutionContext } from "../../../context";
import { env } from "../../config";
import { isLocalHostRow } from "../../lib/box-org";
import { assertNativeHostExecution, assertNativeSshSettings } from "../../native/execution-policy";

export { assertNativeSshSettings } from "../../native/execution-policy";

export function assertSelfHosted(): void {
  if (env.CLOUD_MODE) throw new AppError("Not available in cloud mode", 404, "CAPABILITY_UNAVAILABLE");
}

/** Customer-owned host; the control-plane mode determines its trust policy. */
export async function requireConnectedServer(ctx: ExecutionContext, id: string): Promise<ConnectedServer> {
  const server = await repos.server.getInOrganization(id, ctx.organizationId);
  if (!server) throw new NotFoundError("Server", id);
  assertDeploymentServer(server);
  if (server.workspaceId) throw new AppError("Manage this server through its Cloud workspace", 409, "MANAGED_SERVER_LIFECYCLE_REQUIRED");
  if (!server.sshHost) throw new AppError("Server connection is missing", 409, "SERVER_CONNECTION_MISSING");
  await assertServerExecution(server);
  return server as ConnectedServer;
}

/** Check before best-effort provider catches, so a policy refusal stays explicit. */
export async function assertServerExecution(server: Server): Promise<void> {
  await assertServerExecutionTarget(server);
  if (server.workspaceId) throw new AppError("Use the Cloud workspace's execution context for this managed server", 409, "MANAGED_SERVER_CONTEXT_REQUIRED");
  if (env.CLOUD_MODE) {
    const { assertManagementAccess } = await import("../billing/management.service");
    await assertManagementAccess(server.organizationId!, server.id);
  }
  if (server.oblienCredentialId || process.env.OPENSHIP_NATIVE !== "true") return;
  // Match SSH target selection, including founding-org loopback rows that have
  // not yet been adopted as the canonical local server.
  if (await isLocalHostRow(server)) assertNativeHostExecution();
  else assertNativeSshSettings(server);
}

/** Target eligibility is independent of billing so saved jobs remain readable
 * and removable after access expires. Execution still checks the current plan. */
export async function assertServerExecutionTarget(server: Server): Promise<void> {
  assertDeploymentServer(server);
  if (server.oblienCredentialId && server.oblienVmId && server.organizationId && !server.isLocal && !server.sshHost && !server.workspaceId) return;
  if (env.CLOUD_MODE && !server.workspaceId &&
      (!server.organizationId || server.isLocal || !server.sshHost || await isLocalHostRow(server)))
    throw new AppError("The Cloud control plane cannot be used as a deployment server", 403, "LOCAL_HOST_ACCESS_DENIED");
}

/** A saved import connection grants no deployment, terminal or infrastructure capability. */
export function assertDeploymentServer(server: Pick<Server, "purpose">): void {
  if (server.purpose === "migration_source")
    throw new AppError("This connection is available only for project migration", 403, "MIGRATION_SOURCE_ONLY");
  if (server.purpose !== "deployment") throw new NotFoundError("Server");
}

/** Connected hosts only. Neither provider destinations nor migration credentials are infrastructure targets. */
export function isInfrastructureServer(server: Server) {
  return !server.workspaceId && !server.oblienCredentialId && server.purpose === "deployment" &&
    (!env.CLOUD_MODE || !server.isLocal);
}

/** Infrastructure components belong to customer-operated hosts, never provider VMs. */
export async function infrastructureServers(organizationId: string) {
  const servers = await repos.server.listByOrganization(organizationId);
  return servers.filter(isInfrastructureServer);
}

export async function readableServers<T extends { id: string }>(ctx: ExecutionContext, rows: T[]) {
  const visible: T[] = [];
  for (const server of rows) {
    if (await authorization.checkPermissionOnResource(ctx, { resourceType: "server", resourceId: server.id, action: "read" })) visible.push(server);
  }
  return visible;
}
