import { ConflictError, generateId, ValidationError, type ExecutionAuthority } from "@repo/core";
import type { TBuildAccessBody } from "@repo/contracts";
import { repos, type Project } from "@repo/db";
import type { ExecutionContext } from "../../../context";
import { findActiveDeployment } from "../../lib/active-deployment";
import { authorization } from "../../lib/authorization";
import { customHostnamesOf } from "../../lib/custom-domain-guard";
import { captureExecutionAuthority, resolveExecutionAuthority } from "../../lib/execution-authority";
import { requireOrganizationAdmin } from "../../lib/organization-authorization";
import { applyReviewedPlan, reviewDeploymentRecords, type ReviewedDnsPlan } from "../dns/dns-credential.service";
import { normalizeName } from "../dns/names";
import { inspectDnsRoute, isTrafficType, needsTrafficReplacement } from "../dns/route-review";
import { staleDnsPlan } from "../dns/types";
import { dnsInputsForRoute, resolveServiceDomainOwnership } from "../domains/domain.service";

interface ReviewedRoute {
  hostname: string;
  domainId?: string;
  serviceId: string | null;
  review: ReviewedDnsPlan;
  replacement?: string;
}

export interface DeploymentDnsPlan {
  deploymentId: string;
  projectId: string;
  serverId?: string;
  authority: ExecutionAuthority;
  routes: ReviewedRoute[];
}

/** Preview provider state only. A first compose release claims its service
 * hostname during registration, so it need not create a domain to review it. */
export async function reviewDeploymentDns(
  ctx: ExecutionContext,
  project: Project,
  selections: NonNullable<TBuildAccessBody["routingDns"]>,
  serverId?: string,
): Promise<DeploymentDnsPlan> {
  const authority = await captureExecutionAuthority(ctx);
  const routes: ReviewedRoute[] = [];
  for (const selection of selections) {
    const { credentialId, replacement } = selection;
    const { hostname, existing, mayOwn } = await resolveServiceDomainOwnership({
      projectId: project.id, hostname: selection.hostname,
    });
    if (routes.some(route => route.hostname === hostname))
      throw new ValidationError(`The hostname ${hostname} is listed twice.`);
    let serviceId = existing?.serviceId ?? null;
    if (!existing && mayOwn) {
      const services = await repos.service.listByProject(project.id);
      serviceId = services.find(s => s.enabled && s.exposed && customHostnamesOf([s]).includes(hostname))?.id ?? null;
    }
    if (existing ? existing.domainType !== "custom" || existing.status === "removing" : !serviceId)
      throw new ValidationError(`Select a custom route for ${hostname} before configuring DNS.`);
    const { inputs } = await dnsInputsForRoute(project, existing ?? {
      hostname, verificationToken: null, externalIngress: false,
    }, serverId);
    const plan = await reviewDeploymentRecords(ctx.organizationId, hostname, inputs, credentialId);
    if (plan.status !== "matched" || !plan.review || !plan.records.length)
      throw new ValidationError(plan.reason || `The selected DNS connection cannot configure ${hostname}.`);
    const route = plan.records.find(r => normalizeName(r.name) === hostname && isTrafficType(r.type));
    const conflict = () => new ConflictError(`Review the existing DNS records for ${hostname} before deploying.`);
    if (plan.records.some(r => r.action === "conflict" ||
      ((r.action === "adopt" || r.action === "update") && !(r === route && replacement))))
      throw conflict();
    if (route && isTrafficType(route.type)) {
      const preview = await inspectDnsRoute(ctx.organizationId, credentialId, hostname, route.type);
      needsTrafficReplacement(preview, route.type, route.desired, replacement);
    } else if (replacement) throw conflict();
    routes.push({ domainId: existing?.id, serviceId, hostname, review: plan.review, replacement });
  }
  return { authority, routes, projectId: project.id, serverId, deploymentId: generateId("dep") };
}

async function checkedRoute(projectId: string, route: ReviewedRoute) {
  const domain = await repos.domain.findByHostnameForProject(projectId, route.hostname);
  if (!domain || domain.projectId !== projectId || domain.hostname !== route.hostname ||
      domain.domainType !== "custom" || domain.status === "removing" ||
      (route.domainId && route.domainId !== domain.id) || route.serviceId !== domain.serviceId)
    throw staleDnsPlan();
  return domain;
}

/** Called under the deployment execution lease. No captured login or DNS
 * token survives the queue. Re-resolve the actor and the current destination. */
export async function applyDeploymentDns(
  org: string, projectId: string, deploymentId: string, plan: DeploymentDnsPlan, routed: string[],
) {
  if (plan.authority.organizationId !== org || plan.projectId !== projectId ||
      plan.deploymentId !== deploymentId || plan.routes.some(route => !routed.includes(route.hostname)))
    throw staleDnsPlan();

  async function activeProject() {
    const project = await repos.project.findById(projectId);
    if (!project || project.organizationId !== org || project.disabledAt || project.deletedAt ||
        project.deletionInProgress || project.activeDeploymentId !== deploymentId)
      throw staleDnsPlan();
    const active = await findActiveDeployment(project);
    const meta = active?.meta as { serverId?: string } | null;
    if (active?.status !== "ready" || meta?.serverId !== plan.serverId ||
        (project.serverId ?? undefined) !== plan.serverId)
      throw staleDnsPlan();
    return project;
  }
  async function authorizeActor() {
    const actor = await resolveExecutionAuthority(plan.authority, "deployment-dns");
    await authorization.authorize(actor, { resourceType: "project", resourceId: projectId, action: "write" });
    await authorization.authorize(actor, { resourceType: "settings", resourceId: "*", action: "admin" });
    await requireOrganizationAdmin(actor);
  }
  await authorizeActor();
  const project = await activeProject();
  const pending = [];
  for (const route of plan.routes) pending.push({ route, domain: await checkedRoute(projectId, route) });

  for (const { route, domain } of pending) {
    const { hostname, inputs } = await dnsInputsForRoute(project, domain, plan.serverId);
    const result = await applyReviewedPlan(org, hostname, inputs, route.review, {
      replacement: route.replacement,
      beforeWrite: async () => {
        await authorizeActor();
        await activeProject();
        await checkedRoute(projectId, { ...route, domainId: domain.id });
      },
    });
    if (!result.provisioned)
      throw new ValidationError(result.reason || `DNS setup for ${hostname} needs attention.`);
  }
}
