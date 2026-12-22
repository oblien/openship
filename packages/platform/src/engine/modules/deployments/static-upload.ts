import { randomBytes } from "node:crypto";
import {
  AppError, SYSTEM, slugify,
  type StaticUploadTicket, type StaticUploadProject, type StaticUploadStatus,
} from "@repo/core";
import { repos, type Project } from "@repo/db";
import type { ExecutionContext } from "../../../context";
import type { OperationResult } from "../../../deployments";
import { deploymentPermission, publishProjectPermission } from "../../../authorization";
import { hasCloudDeployTarget, resolveCloudProjectServer } from "../../lib/cloud-workspace-scope";
import { authorization } from "../../lib/authorization";
import { env } from "../../config/env";
import { assertFreeSubdomainQuota, assertPlanAllowsDeployShape } from "../../lib/plan-guard";
import { withProjectRuntimeLock } from "../../lib/project-runtime-lock";
import { staticPublisherConfig, staticPublisherKey, withStaticPublisher } from "../cloud/static-publisher";
import { assertProjectQuota, uniqueProjectSlug, withProjectCreationLock } from "../projects/project-crud.service";
import {
  parseUploadManifest, signUploadReceipt, verifyUploadReceipt, type UploadManifest, type UploadReceipt,
} from "./static-upload-receipt";
import { buildConfigSnapshot } from "./build.service";

function changed() {
  return new AppError("The project changed. Refresh before deploying.", 409, "STATIC_UPLOAD_CHANGED");
}

function eligible(ctx: ExecutionContext) {
  return env.CLOUD_MODE && ctx.user.emailVerified === true;
}

export async function staticUploadStatus(ctx: ExecutionContext): Promise<OperationResult<StaticUploadStatus>> {
  const unavailable = { context: ctx, data: { available: false, project: null } };
  if (!eligible(ctx)) return unavailable;
  const project = await repos.project.findStaticUpload(ctx.organizationId);
  if (!await authorization.checkPermissionOnResource(ctx, publishProjectPermission(ctx, project?.id))) return unavailable;
  const available = !!staticPublisherConfig() && !project?.deletionInProgress && !project?.disabledAt;
  if (!project) {
    if (!available || !await hasCloudDeployTarget(ctx)) return unavailable;
    return { context: ctx, data: { available, project: null } };
  }
  if (!project.serverId) throw changed();
  if (!await hasCloudDeployTarget(ctx, project.serverId)) return unavailable;
  const domain = await repos.domain.getPrimaryByProject(project.id);
  if (!domain) throw changed();
  return { context: ctx, data: {
    available,
    project: {
      projectId: project.id, serverId: project.serverId, hostname: domain.hostname,
      activeDeploymentId: project.activeDeploymentId,
    },
  } };
}

/** Resolve access under the quota lock so a concurrent reservation cannot turn
 * permission to create into permission to replace someone else's deployment. */
async function resolveProject(
  ctx: ExecutionContext, input: UploadManifest,
  publisher: NonNullable<ReturnType<typeof staticPublisherConfig>>,
) {
  const { organizationId } = ctx;
  return withProjectCreationLock(organizationId, async () => {
    const existing = await repos.project.findStaticUpload(organizationId);
    const context = await authorization.authorize(ctx, publishProjectPermission(ctx, existing?.id));
    if (input.expected !== (existing?.activeDeploymentId ?? existing?.id ?? "new")) throw changed();
    const { serverId, workspaceId } = await destination(context, input.serverId ?? existing?.serverId ?? undefined);
    if (existing) {
      assertTarget(existing, serverId, workspaceId);
      return { context, project: existing, serverId, workspaceId };
    }
    const name = input.name?.trim().slice(0, 100) || "Static site";
    await assertProjectQuota(organizationId, workspaceId, serverId, "static-upload");
    const hostname = `site-${randomBytes(10).toString("hex")}.${SYSTEM.DOMAINS.CLOUD_DOMAIN}`;
    await assertFreeSubdomainQuota(organizationId, [hostname], workspaceId);
    const slug = await uniqueProjectSlug(organizationId, slugify(name) || "static-site");
    const group = { organizationId, name, slug, gitProvider: "upload" };
    const { project } = await repos.project.createProjectWithRecords({
      group, access: context.tokenScope ?? undefined,
      project: {
        ...group, workspaceId, serverId, autoDeploy: false, framework: "static",
        sourceKind: "upload", buildKind: "static", workloadType: "static",
        hasBuild: false, hasServer: false, productionMode: "static", cloudStaticHosting: "pages",
        staticPublisherKey: staticPublisherKey(publisher, hostname),
      },
      primaryDomain: { hostname, domainType: "free" },
      services: [], envVars: [],
    });
    return { context, project, serverId, workspaceId };
  });
}

function assertTarget(project: Project, serverId: string, workspaceId: string) {
  if (project.deletionInProgress || project.disabledAt || !project.staticPublisherKey ||
      project.serverId !== serverId || project.workspaceId !== workspaceId) throw changed();
}

function requirePublisher(ctx: ExecutionContext) {
  if (!eligible(ctx)) throw new AppError("Verify your OpenShip Cloud email before publishing.", 403, "STATIC_SITE_FORBIDDEN");
  const publisher = staticPublisherConfig();
  if (!publisher) throw new AppError("Static hosting is unavailable", 503, "STATIC_PUBLISHER_UNAVAILABLE");
  return publisher;
}

async function destination(ctx: ExecutionContext, requested?: string) {
  const { server, workspace } = await resolveCloudProjectServer(ctx.organizationId, requested, ctx);
  if (!workspace) throw changed();
  const { id: serverId } = server;
  const { id: workspaceId } = workspace;
  await assertPlanAllowsDeployShape(ctx.organizationId, { serverId, workload: "static" }, workspaceId);
  return { serverId, workspaceId };
}

/** Only metadata passes through OpenShip. The browser stages the ZIP directly with Oblien. */
export async function openStaticUpload(ctx: ExecutionContext, input: unknown): Promise<OperationResult<StaticUploadTicket>> {
  const publisher = requirePublisher(ctx);
  const manifest = parseUploadManifest(input);
  const { context, project, serverId, workspaceId } = await resolveProject(ctx, manifest, publisher);
  const { files, archive } = manifest;
  const { previousId, permit } = await withStaticPublisher(project, p => p.open(archive));
  const sessionId = await signUploadReceipt(context, {
    projectId: project.id, serverId, workspaceId, expected: project.activeDeploymentId,
    uploadId: permit.upload.id, previousId, archive, files: files.length, bytes: files.reduce((n, file) => n + file.size, 0),
  });
  return { context, data: { sessionId, permit } };
}

export async function deployStaticUpload(ctx: ExecutionContext, input: unknown): Promise<OperationResult<StaticUploadProject>> {
  requirePublisher(ctx);
  const claim = await verifyUploadReceipt(ctx, input);
  return withProjectRuntimeLock(claim.projectId, async () => {
    const project = await repos.project.findByIdInOrganization(claim.projectId, ctx.organizationId);
    if (!project) throw changed();
    // The receipt binds the bytes and destination. It confers no ongoing authority.
    const context = await authorization.authorize(ctx, deploymentPermission(project.id));
    const { workspaceId, serverId } = await destination(context, claim.serverId);
    if (workspaceId !== claim.workspaceId || serverId !== claim.serverId || project.activeDeploymentId !== claim.expected)
      throw changed();
    assertTarget(project, serverId, workspaceId);
    return { context, data: await publish(project, claim) };
  });
}

async function publish(project: Project, claim: UploadReceipt) {
  const { serverId } = claim;
  const { id: projectId, organizationId } = project;
  const snapshot = buildConfigSnapshot(project);
  if (snapshot.source !== "upload" || snapshot.workload !== "static" || snapshot.hasBuild ||
      snapshot.deployTarget !== "cloud" || snapshot.cloudStaticHosting !== "pages") throw changed();
  const { readReleaseVersion } = await import("./deployment-lifecycle");
  const deployment = await repos.deployment.create({
    organizationId, projectId, branch: snapshot.branch, trigger: "manual",
    framework: snapshot.framework, status: "deploying", meta: { ...snapshot, serverId },
  });
  if (!deployment) throw new AppError("A deployment is already in progress.", 409, "DEPLOYMENT_IN_PROGRESS");
  try {
    const hostname = await withStaticPublisher(project, async publisher => {
      await publisher.publish(claim);
      return publisher.hostname;
    });
    const url = `https://${hostname}`;
    const version = await readReleaseVersion(projectId, deployment.commitSha);
    await repos.deployment.recordManagedPublication({
      projectId, organizationId, id: deployment.id, version, provider: "cloud", url,
      receipt: { resource: hostname, revision: deployment.id, url, files: claim.files, bytes: claim.bytes },
    });
    return { projectId, serverId, hostname, activeDeploymentId: deployment.id };
  } catch (error) {
    await repos.deployment.updateStatus(deployment.id, "failed", {
      errorMessage: error instanceof AppError ? error.message : "Could not publish the uploaded files.",
    });
    throw error;
  }
}
