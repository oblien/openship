import { CLOUD_DOCKER_IMAGE } from "@repo/adapters";
import { AppError } from "@repo/core";
import { dedicatedVmNamespace, type WebmailAddress } from "@repo/core/managed-mail";
import { repos } from "@repo/db";
import { resolveServicePublicEndpoints } from "../../lib/public-endpoints";
import { buildBackgroundContext } from "../../lib/background-context";
import { requireWorkspaceServer } from "../../lib/cloud-workspace-scope";
import { resolveOrgOwner } from "../../lib/org-actor";
import { requestBuildAccess } from "../deployments/build.service";
import { draftDedicatedWebmailApp, installDedicatedWebmailApp, launchDedicatedWebmail, setDraftWebmailRoute, summarizeWebmailProject, WEBMAIL_TEMPLATE_ID } from "../mail/webmail/webmail-install.service";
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

export async function hasDedicatedWebmailAddress(row: Order) {
  if (!row.order.webmailProjectId) return !!row.order.webmailAddress;
  const project = await assignedProject(row);
  return !!project && !!await appWebmailAddress(project);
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

export async function prepareCustomerWebmailDraft(org: string, serviceId: string) {
  return orderLock(org).run(async () => {
    const row = await repos.managedMail.service(org, serviceId);
    dedicated(row);
    if (!row.provisioning || row.orderState !== "funded" || !row.cloudServerId ||
        !customerOwnsWebmail(row.order)) return;
    let project = await assignedProject(row);
    if (!project) {
      // During first installation a vanished draft is recoverable. A deployed,
      // deleting, moved or otherwise mismatched App must remain its owner's choice.
      if (row.order.webmailProjectId && (!row.order.webmailDraft || await repos.project.findById(row.order.webmailProjectId))) return;
      if (!await dedicatedCoverage(row)) return;
      const workspace = await repos.cloudWorkspace.attachDedicatedMailVm(org, row.id, row.cloudServerId, CLOUD_DOCKER_IMAGE);
      const server = await requireWorkspaceServer(org, workspace.id);
      const projectId = await draftDedicatedWebmailApp(await webmailContext(org), server.id, row.id, row.order.webmailAddress);
      const order = { ...row.order, webmailProjectId: projectId, webmailDraft: true };
      await repos.managedMail.updateOrder(org, row.id, { order });
      project = await assignedProject({ ...row, order });
    }
    if (!project || row.engine || !await appWebmailAddress(project) || await repos.deployment.findLatestByProject(project.id)) return;
    if (!await dedicatedCoverage(row)) return;
    await launchDedicatedWebmail(await webmailContext(org), project);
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
