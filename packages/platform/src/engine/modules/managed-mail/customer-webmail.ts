import type { ExecutionContext } from "@repo/platform";
import { authorization } from "../../lib/authorization";
import { CLOUD_DOCKER_IMAGE } from "@repo/adapters";
import { AppError } from "@repo/core";
import { dedicatedVmNamespace, type WebmailAddress } from "@repo/core/managed-mail";
import { repos } from "@repo/db";
import { resolveServicePublicEndpoints } from "../../lib/public-endpoints";
import { buildBackgroundContext } from "../../lib/background-context";
import { requireWorkspaceServer } from "../../lib/cloud-workspace-scope";
import { resolveOrgOwner } from "../../lib/org-actor";
import { requestBuildAccess } from "../deployments/build.service";
import { configureDedicatedWebmailDraft, draftDedicatedWebmailApp, installDedicatedWebmailApp, launchDedicatedWebmail, setDraftWebmailRoute, summarizeWebmailProject, WEBMAIL_TEMPLATE_ID } from "../mail/webmail/webmail-install.service";
import { dedicatedCoverage, orderLock } from "./dedicated";
import { customerOwnsWebmail, dedicated, type Binding, type Order } from "./dedicated-contract";

async function assignedProject(row: Order) {
  const id = row.order.webmailProjectId;
  if (!id || !row.cloudServerId) return null;
  const namespace = dedicatedVmNamespace(row.order, row.billingNamespace);
  const [project, workspace] = await Promise.all([
    repos.project.findByIdInOrganization(id, row.organizationId),
    repos.cloudWorkspace.findByNamespace(namespace),
  ]);
  if (!project || project.deletedAt || project.deletionInProgress || !project.isApp || project.appTemplateId !== WEBMAIL_TEMPLATE_ID ||
      !workspace || workspace.organizationId !== row.organizationId || workspace.remote || workspace.deletionInProgress ||
      project.workspaceId !== workspace.id) return null;
  const [server, vm] = await Promise.all([
    requireWorkspaceServer(row.organizationId, workspace.id),
    repos.cloudDockerWorkspace.find({ ownerWorkspaceId: workspace.id }, row.organizationId),
  ]);
  return project.serverId === server.id && vm?.workspaceId === row.cloudServerId && vm.namespace === namespace
    ? project : null;
}

/** The reverse link uses the same organization, VM and Apps workspace checks as fulfillment. */
export async function dedicatedServiceForProject(org: string, projectId: string) {
  const row = await repos.managedMail.forWebmailProject(org, projectId);
  if (!row) return;
  dedicated(row);
  if (await assignedProject(row)) return row.id;
}

async function appWebmailAddress(project: NonNullable<Awaited<ReturnType<typeof assignedProject>>>): Promise<WebmailAddress | undefined> {
  const services = await repos.service.listByProject(project.id);
  for (const service of services) {
    const endpoint = resolveServicePublicEndpoints(service, { projectSlug: project.slug }).find(route => !route.redirectTo);
    if (endpoint?.domainType === "free" && endpoint.domain) return { mode: "free", domain: endpoint.domain };
    if (endpoint?.customDomain) return { mode: "custom", customDomain: endpoint.customDomain };
  }
}

export async function configureDraftWebmailRoute(row: Order, address: WebmailAddress) {
  const project = row.order.webmailDraft && await assignedProject(row);
  if (!project)
    throw new AppError("Manage this address in the Webmail App’s Domains tab.", 409);
  const current = await appWebmailAddress(project);
  if (current) {
    if (current.mode === address.mode && (current.mode === "free" ? address.mode === "free" && current.domain === address.domain :
      address.mode === "custom" && current.customDomain === address.customDomain)) return;
    throw new AppError("Manage this address in the Webmail App’s Domains tab.", 409);
  }
  if (project.activeDeploymentId || await repos.deployment.findLatestByProject(project.id))
    throw new AppError("Manage this address in the Webmail App’s Domains tab.", 409);
  await setDraftWebmailRoute(await webmailContext(row.organizationId), project, address);
}

export async function customerWebmailStatus(row: Binding) {
  dedicated(row);
  const project = await assignedProject(row);
  if (!project) return null;
  const summary = await summarizeWebmailProject(project, row.hostname?.replace(/^mail\./, "") ?? null);
  return { ...summary, address: row.provisioning ? await appWebmailAddress(project) : undefined };
}

export async function webmailContext(org: string) {
  const owner = await resolveOrgOwner(org, "throw");
  return buildBackgroundContext({ organizationId: org, userId: owner!.userId, membershipId: owner!.id, label: "dedicated-mail" });
}

/** Under the order lock, recover only an initial draft that has actually disappeared. */
async function ensureWebmailProject(row: Order, ctx: ExecutionContext) {
  const project = await assignedProject(row);
  if (project) return project;
  if (!row.cloudServerId || !row.provisioning || (row.order.webmailProjectId &&
      (!row.order.webmailDraft || await repos.project.findById(row.order.webmailProjectId)))) return null;
  const workspace = await repos.cloudWorkspace.attachDedicatedMailVm(ctx.organizationId, row.id, row.cloudServerId, CLOUD_DOCKER_IMAGE);
  const server = await requireWorkspaceServer(ctx.organizationId, workspace.id);
  const projectId = await draftDedicatedWebmailApp(ctx, server.id, row.id, row.order.webmailAddress);
  const order: Order["order"] = { ...row.order, webmailProjectId: projectId, webmailDraft: row.order.webmailDraft ?? true };
  await repos.managedMail.updateOrder(ctx.organizationId, row.id, { order });
  return assignedProject({ ...row, order });
}

/** Resolve the destination on click so a stale Emails tab cannot open a second installer. */
export async function openCustomerWebmail(ctx: ExecutionContext, serviceId: string) {
  const org = ctx.organizationId;
  return orderLock(org).run(async () => {
    const row = await repos.managedMail.service(org, serviceId);
    dedicated(row);
    if (!row.hostname || !row.engine || (row.provisioning && row.order.readyMailHost !== row.hostname))
      throw new AppError("Verify your mailbox domain and finish mail server setup before installing Webmail.", 409);
    if (row.orderState !== "funded" || !customerOwnsWebmail(row.order) || !await dedicatedCoverage(row))
      throw new AppError("An active dedicated mail plan is required.", 409);
    const project = await ensureWebmailProject(row, ctx);
    if (!project) throw new AppError("The Webmail App is unavailable for this plan.", 409);
    await authorization.authorize(ctx, { resourceType: "project", resourceId: project.id, action: "write" });
    const latest = await repos.deployment.findLatestByProject(project.id);
    const installed = project.activeDeploymentId || latest?.status === "ready";
    if (installed && await appWebmailAddress(project) &&
        (!row.order.webmailDraft || (latest?.status === "ready" && latest.id !== row.order.webmailPreviousDeploymentId)))
      return { projectId: project.id, view: "domains" as const };
    if (!row.provisioning) return { projectId: project.id, view: "domains" as const };
    if (latest && ["queued", "building", "deploying", "reconciling", "action_required"].includes(latest.status))
      return { projectId: project.id, view: "installer" as const, deploymentId: latest.id };
    if (row.order.webmailDraft !== "apps" || row.order.webmailProjectId !== project.id) {
      await configureDedicatedWebmailDraft(ctx, project, row.hostname);
      await repos.managedMail.updateOrder(org, row.id, { order: {
        ...row.order, webmailProjectId: project.id, webmailDraft: "apps", webmailPreviousDeploymentId: latest?.id,
      } });
    }
    return { projectId: project.id, view: "installer" as const };
  });
}

export async function prepareCustomerWebmailDraft(org: string, serviceId: string) {
  return orderLock(org).run(async () => {
    const row = await repos.managedMail.service(org, serviceId);
    dedicated(row);
    if (!row.provisioning || row.orderState !== "funded" || !row.cloudServerId || !customerOwnsWebmail(row.order) ||
        (!row.order.webmailProjectId && !row.order.webmailAddress) || row.order.webmailDraft === "apps") return;
    if (!await dedicatedCoverage(row)) return;
    const ctx = await webmailContext(org);
    const project = await ensureWebmailProject(row, ctx);
    // An assigned engine can still be installing. The saved App route can serve
    // the client with its loopback defaults until the mail backend is ready.
    if (!project || row.order.readyMailHost || !await appWebmailAddress(project) || await repos.deployment.findLatestByProject(project.id)) return;
    await launchDedicatedWebmail(ctx, project);
  });
}

/** Called under the fleet slot lock, after the worker observes a clean, running mail engine. */
export async function prepareCustomerWebmail(row: Binding) {
  dedicated(row);
  if (row.orderState !== "funded" || !row.cloudServerId || !row.hostname) return null;
  const org = row.organizationId;
  const ctx = await webmailContext(org);
  const draft = row.order.webmailDraft ? await assignedProject(row) : null;
  if ((row.order.webmailOwner === "customer" && !row.order.webmailProjectId) || (row.order.webmailDraft && !draft)) return null;
  if (draft && !await appWebmailAddress(draft)) return null;
  if (row.order.webmailProjectId && !draft) {
    const project = await assignedProject(row);
    if (!project) return null;
    const state = await summarizeWebmailProject(project, row.hostname.replace(/^mail\./, ""));
    const previous = row.order.webmailPreviousDeploymentId;
    const latest = await repos.deployment.findLatestByProject(project.id);
    if (state.installed && state.verifiedUrl && (!previous ||
        (latest?.status === "ready" && latest.id !== previous && project.activeDeploymentId === latest.id))) return project.id;
    // Recover the interval between saving the project link and queueing its first build.
    // Once a deployment exists, ordinary Apps redeploy controls own further attempts.
    if (!latest || latest.id === previous) {
      await requestBuildAccess(ctx, { projectId: project.id, serverId: project.serverId!, deployTarget: "cloud", serviceDeploymentMode: "services" });
    }
    return null;
  }
  const previous = draft && await repos.deployment.findLatestByProject(draft.id);
  if (row.order.webmailDraft === "apps" && draft) {
    if (!previous || previous.status !== "ready" || previous.id === row.order.webmailPreviousDeploymentId ||
        previous.id !== draft.activeDeploymentId) return null;
    const app = await summarizeWebmailProject(draft, row.hostname.replace(/^mail\./, ""));
    return app.installed && app.verifiedUrl ? draft.id : null;
  }
  if (previous && ["queued", "building", "deploying", "reconciling", "action_required"].includes(previous.status)) return null;
  const workspace = await repos.cloudWorkspace.attachDedicatedMailVm(org, row.id, row.cloudServerId, CLOUD_DOCKER_IMAGE);
  const server = await requireWorkspaceServer(org, workspace.id);
  await installDedicatedWebmailApp(ctx, {
    serverId: server.id,
    hostname: row.hostname,
    draft: draft ?? undefined,
    address: row.order.webmailAddress,
    beforeDeploy: projectId => orderLock(org).run(async () => {
      const latest = await repos.managedMail.service(org, row.id);
      dedicated(latest);
      if (!latest.provisioning || latest.orderState !== "funded" || latest.cloudServerId !== row.cloudServerId ||
          (latest.order.webmailProjectId && latest.order.webmailProjectId !== projectId))
        throw new AppError("The dedicated mail assignment changed during installation.", 409);
      await repos.managedMail.updateOrder(org, row.id, { order: { ...latest.order, webmailProjectId: projectId, webmailDraft: undefined, webmailPreviousDeploymentId: previous?.id } });
    }),
  });
  return null;
}
