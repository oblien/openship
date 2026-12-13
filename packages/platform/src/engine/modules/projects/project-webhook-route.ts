import { reportCaughtError } from "@repo/core/diagnostics";
import { repos, type Project } from "@repo/db";
import { failOperation } from "../../lib/operation-errors";
import { resolveProjectLiveDeployTarget } from "./project-deploy-target";

export const REMOTE_WEBHOOK_GUIDANCE =
  "A webhook domain requires the site and the OpenShip API to run on the same server. " +
  "For a remote deployment, configure a public HTTPS URL for this OpenShip instance or use a GitHub App.";

export async function canProxyProjectWebhooks(project: Pick<Project, "id" | "organizationId" | "activeDeploymentId">) {
  // A missing deployment or disconnected server must not break the project
  // overview. Hide the domain option until we can verify the proxy location.
  try {
    return await hasControllerOnLiveHost(project);
  } catch (error) {
    reportCaughtError(error, "platform/engine/modules/projects/project-webhook-route");
    return false;
  }
}

async function hasControllerOnLiveHost(project: Pick<Project, "id" | "organizationId" | "activeDeploymentId">) {
  const { deployTarget, serverId } = await resolveProjectLiveDeployTarget(project);
  if (deployTarget === "local") return true;
  if (deployTarget !== "server") return false;
  const { resolvePlannedTargetTopology } = await import("../../lib/deployment-runtime");
  const target = await resolvePlannedTargetTopology(deployTarget, serverId ?? undefined, project.organizationId);
  return target.dockerTransport === "socket";
}

/** Use the same live route planner as Retry routing. Require a successful
 * write for the requested hostname before saving it or registering a hook. */
export async function applyProjectWebhookDomain(project: Project, hostname: string, enabled: boolean) {
  const domain = await repos.domain.findByHostnameForProject(project.id, hostname);
  if (!enabled && (!domain || !project.activeDeploymentId)) return;
  if (!domain) failOperation({ error: "Domain does not belong to this project" }, 400);
  if (enabled && !domain.verified)
    failOperation({ error: "Domain must be verified before it can receive webhooks" }, 400);
  if (enabled && !project.activeDeploymentId)
    failOperation({ error: "Deploy the project before configuring a webhook domain." }, 409);
  if (!(await hasControllerOnLiveHost(project))) {
    if (enabled) failOperation({ error: REMOTE_WEBHOOK_GUIDANCE }, 400);
    return;
  }
  let applied = false;
  const webhookEdit = { hostname: domain.hostname, enabled, onApplied: () => { applied = true; } };
  if (domain.serviceId || project.compositeRoutes?.some(r => r.hostname.toLowerCase() === domain.hostname)) {
    const { applyProjectRouting } = await import("../domains/routing-apply.service");
    await applyProjectRouting(project.id, { webhookEdit });
  } else {
    const { reapplyProjectLiveRoutes } = await import("../domains/project-route.service");
    await reapplyProjectLiveRoutes(project, [], { webhookEdit, managedEdgeSyncedByCaller: true });
  }
  if (enabled && !applied)
    failOperation({ error: "Could not apply the webhook route. Check the active deployment and domain routing, then try again." }, 409);
  return domain;
}
