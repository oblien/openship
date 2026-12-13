import { reportCaughtError } from "@repo/core/diagnostics";
import { repos, type Project } from "@repo/db";
import type { ExecutionContext } from "../../../context";
import { resolvePlannedTargetTopology } from "../../lib/deployment-runtime";
import { failOperation } from "../../lib/operation-errors";
import { reapplyProjectLiveRoutes } from "../domains/project-route.service";
import { applyProjectRouting } from "../domains/routing-apply.service";
import { getGitProvider, hasProjectRepository, projectGitProvider, projectRepositoryRef, requireGitCapability } from "../git/provider";
import type { GitProvider, GitRepositoryRef } from "../git/types";
import { resolveProjectLiveDeployTarget } from "./project-deploy-target";
import { ensureSharedWebhook } from "./project-git-webhook";

export const REMOTE_WEBHOOK_GUIDANCE =
  "A webhook domain requires the site and the OpenShip API to run on the same server. " +
  "For a remote deployment, configure a public HTTPS URL for this OpenShip instance or use a GitHub App.";

const diagnosticSource = "platform/engine/modules/projects/project-webhook-route";

export async function canProxyProjectWebhooks(project: Pick<Project, "id" | "organizationId" | "activeDeploymentId">) {
  // Keep the project overview readable when a server has been disconnected.
  try {
    const { deployTarget, serverId } = await resolveProjectLiveDeployTarget(project);
    if (deployTarget === "local") return true;
    if (deployTarget !== "server") return false;
    const target = await resolvePlannedTargetTopology(deployTarget, serverId ?? undefined, project.organizationId);
    return target.dockerTransport === "socket";
  } catch (error) {
    reportCaughtError(error, diagnosticSource);
    return false;
  }
}

/** Only enabling the loopback proxy requires a local controller. Old remote
 * configurations must still be removable through their own live route planner. */
async function writeWebhookRoute(project: Project, hostname: string, enabled: boolean) {
  const domain = await repos.domain.findByHostnameForProject(project.id, hostname);
  if (!enabled && (!domain || !project.activeDeploymentId)) return;
  if (!domain) failOperation({ error: "Domain does not belong to this project" }, 400);
  if (enabled) {
    if (!domain.verified) failOperation({ error: "Domain must be verified before it can receive webhooks" }, 400);
    if (!project.activeDeploymentId)
      failOperation({ error: "Deploy the project before configuring a webhook domain." }, 409);
    if (!(await canProxyProjectWebhooks(project))) failOperation({ error: REMOTE_WEBHOOK_GUIDANCE }, 400);
  }

  const webhookEdit = { hostname: domain.hostname.toLowerCase(), enabled };
  const serviceRoute = domain.serviceId ||
    project.compositeRoutes?.some(route => route.hostname.toLowerCase() === webhookEdit.hostname);
  const result = serviceRoute
    ? await applyProjectRouting(project.id, { webhookEdit })
    : await reapplyProjectLiveRoutes(project, [], { webhookEdit, managedEdgeSyncedByCaller: true });
  if (!result?.appliedHostnames.has(webhookEdit.hostname))
    failOperation({ error: "Could not update the webhook route. Check the active deployment and domain routing, then try again." }, 409);
}

async function prepareDomain(project: Project, provider: GitProvider, hostname: string | null) {
  if (!hostname) failOperation({ error: "Choose a verified webhook domain first." }, 409);
  const format = requireGitCapability(provider.connections.domainWebhookUrl, "domain webhooks");
  const url = await format(hostname);
  await writeWebhookRoute(project, hostname, true);
  return url;
}

/** Linking a repository, enabling auto-deploy and enabling Actions all use the
 * same route check before the provider gets a delivery URL. */
export async function ensureProjectWebhook(
  ctx: ExecutionContext,
  project: Project,
  ref: GitRepositoryRef,
  strategy: "repo" | "domain",
) {
  const url = strategy === "domain"
    ? await prepareDomain(project, getGitProvider(ref.provider), project.webhookDomain)
    : undefined;
  return ensureSharedWebhook(ctx, project, ref, url);
}

/** Caller holds the live project mutation lock. Validate the fallback before
 * removing a working endpoint. Keep the saved domain until delivery is wired. */
export async function changeProjectWebhookDomain(ctx: ExecutionContext, project: Project, hostname: string | null) {
  const previous = project.webhookDomain;
  const next = { ...project, webhookDomain: hostname };
  const active = project.autoDeploy && hasProjectRepository(project);
  const strategy = active ? await projectGitProvider(project).connections.strategy(next, ctx.organizationId) : undefined;
  if (strategy === "none")
    failOperation({ error: "Set a public OpenShip URL or disable auto-deploy before clearing this endpoint." }, 409);

  const changed = previous?.toLowerCase() !== hostname?.toLowerCase();
  const url = hostname ? await prepareDomain(project, projectGitProvider(project), hostname) : undefined;
  let removedPrevious = false;
  try {
    if (previous && changed) {
      await writeWebhookRoute(project, previous, false);
      removedPrevious = true;
    }
    if (strategy === "repo" || strategy === "domain") {
      const id = await ensureSharedWebhook(ctx, next, projectRepositoryRef(project), url);
      if (!id) failOperation({ error: "Could not register the webhook. Check repository access." }, 403);
    }
  } catch (error) {
    // Undo only the routes this edit changed. A failed provider request must
    // not leave the saved endpoint pointing at a removed proxy.
    if (removedPrevious && previous && await canProxyProjectWebhooks(project))
      await writeWebhookRoute(project, previous, true).catch(failure => reportCaughtError(failure, diagnosticSource));
    if (hostname && changed)
      await writeWebhookRoute(project, hostname, false).catch(failure => reportCaughtError(failure, diagnosticSource));
    throw error;
  }
  await repos.project.update(project.id, { webhookDomain: hostname });
  return url;
}
