import { AppError } from "@repo/core";
import { repos, type CloudWorkspace } from "@repo/db";
import type { ExecutionContext } from "@repo/platform";
import { env } from "@repo/platform/engine/config/env";
import { authorization } from "@repo/platform/engine/lib/authorization";
import { issueNamespaceToken } from "@repo/platform/engine/lib/openship-cloud";
import { currentPlanTier } from "@repo/platform/engine/lib/plan-guard";
import {
  cloudBillingOwner,
  requireWorkspaceServer,
  workspaceForServer,
} from "@repo/platform/engine/lib/cloud-workspace-scope";

/** Resolve before provisioning, authorize the concrete host, and carry that
 * selection into the provider call. Legacy single-server relays have exactly
 * the same permission boundary as requests carrying an explicit serverId. */
async function authorizeCloudRelayTarget(
  ctx: ExecutionContext,
  serverId?: string,
  action: "write" | "admin" = "admin",
) {
  const selected = serverId ? await workspaceForServer(ctx.organizationId, serverId) : null;
  const workspace = selected
    ? selected.workspace
    : (await cloudBillingOwner(ctx.organizationId)).workspace;
  if ((selected && !workspace) || workspace?.remote || workspace?.deletionInProgress)
    throw new AppError("Managed server not found", 404, "SERVER_NOT_FOUND");
  const server = workspace
    ? (selected?.server ?? (await requireWorkspaceServer(ctx.organizationId, workspace.id)))
    : null;
  // An empty organization may create its initial host only with authority over
  // all servers. A Cloud feature grant cannot bootstrap execution authority.
  await authorization.authorize(ctx, {
    resourceType: "server",
    resourceId: server?.id ?? "*",
    action,
    ...(server ? {} : { scope: "all" as const }),
  });
  return workspace;
}

export async function authorizeCloudRelayWorkspace(ctx: ExecutionContext, serverId?: string, action: "write" | "admin" = "admin") {
  return (await authorizeCloudRelayTarget(ctx, serverId, action))?.id ?? null;
}

/** A namespace bearer can change every Page. Linked server administrators
 * cannot receive one for free hosting or for a site they don't administer. */
export async function issueCloudRelayToken(ctx: ExecutionContext, authorizedWorkspace?: CloudWorkspace) {
  const workspace = authorizedWorkspace ?? await authorizeCloudRelayTarget(ctx);
  const workspaceId = workspace?.id ?? null;
  const site = await repos.project.findStaticUpload(ctx.organizationId);
  const ownsSite = site && site.workspaceId === workspaceId;
  if (env.OPENSHIP_STATIC_UPLOADS_ENABLED || ownsSite) {
    // A cached plan on an unprovisioned space cannot authorize a bearer.
    if (!workspace?.namespace || await currentPlanTier(ctx.organizationId, workspace.id) === "free")
      throw new AppError("A free Cloud space only supports direct site uploads.", 403, "CLOUD_NAMESPACE_TOKEN_RESTRICTED");
    if (ownsSite)
      await authorization.authorize(ctx, { resourceType: "project", resourceId: site.id, action: "admin" });
  }
  return issueNamespaceToken(ctx.organizationId, workspaceId);
}
