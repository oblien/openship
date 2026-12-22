import { randomBytes } from "node:crypto";
import { AppError, SYSTEM, slugify, type StaticUploadProject, type StaticUploadStatus } from "@repo/core";
import { repos, type Project } from "@repo/db";
import type { ExecutionContext } from "../../../context";
import { env } from "../../config/env";
import { assertFreeSubdomainQuota, assertPlanAllowsDeployShape } from "../../lib/plan-guard";
import { withProjectRuntimeLock } from "../../lib/project-runtime-lock";
import { staticPublisherConfig, staticPublisherKey, withStaticPublisher } from "../cloud/static-publisher";
import { assertProjectQuota, uniqueProjectSlug, withProjectCreationLock } from "../projects/project-crud.service";
import { getFolderSession } from "../projects/folder/session-store";
import { staticArchive } from "../projects/folder/static-archive";
import { buildConfigSnapshot } from "./build.service";

function changed() {
  return new AppError("The project changed. Refresh before deploying.", 409, "STATIC_UPLOAD_CHANGED");
}

async function canPublish(ctx: ExecutionContext) {
  return env.CLOUD_MODE && ctx.role === "owner" && !ctx.tokenScope &&
    (await repos.user.findById(ctx.userId))?.emailVerified;
}

export async function staticUploadStatus(ctx: ExecutionContext): Promise<StaticUploadStatus> {
  if (!await canPublish(ctx)) return { available: false, project: null };
  const project = await repos.project.findStaticUpload(ctx.organizationId);
  const available = !!staticPublisherConfig() && !project?.deletionInProgress;
  if (!project) return { available, project: null };
  const domain = await repos.domain.getPrimaryByProject(project.id);
  if (!domain || !project.serverId) throw changed();
  return {
    available,
    project: {
      projectId: project.id, serverId: project.serverId, hostname: domain.hostname,
      activeDeploymentId: project.activeDeploymentId,
    },
  };
}

/** A new upload reserves its project and primary domain together. Keep both
 * after a failed export so retrying cannot orphan a public address. */
async function resolveProject(
  organizationId: string, serverId: string, workspaceId: string, name: string, expected: string,
  publisher: NonNullable<ReturnType<typeof staticPublisherConfig>>,
) {
  return withProjectCreationLock(organizationId, async () => {
    const existing = await repos.project.findStaticUpload(organizationId);
    if (existing) {
      if (expected !== (existing.activeDeploymentId ?? existing.id) ||
          existing.serverId !== serverId || existing.workspaceId !== workspaceId) throw changed();
      return existing;
    }
    if (expected !== "new") throw changed();
    await assertProjectQuota(organizationId, workspaceId, serverId, "static-upload");
    const hostname = `site-${randomBytes(10).toString("hex")}.${SYSTEM.DOMAINS.CLOUD_DOMAIN}`;
    await assertFreeSubdomainQuota(organizationId, [hostname], workspaceId);
    const slug = await uniqueProjectSlug(organizationId, slugify(name) || "static-site");
    const group = { organizationId, name, slug, gitProvider: "upload" };
    const { project } = await repos.project.createProjectWithRecords({
      group,
      project: {
        ...group, workspaceId, serverId, autoDeploy: false, framework: "static",
        sourceKind: "upload", buildKind: "static", workloadType: "static",
        hasBuild: false, hasServer: false, productionMode: "static", cloudStaticHosting: "pages",
        staticPublisherKey: staticPublisherKey(publisher, hostname),
      },
      primaryDomain: { hostname, domainType: "free" },
      services: [], envVars: [],
    });
    return project;
  });
}

export async function deployStaticUpload(
  ctx: ExecutionContext, sessionId: string, expected: string,
): Promise<StaticUploadProject> {
  if (!await canPublish(ctx)) throw new AppError("A verified Cloud account owner is required", 403, "STATIC_SITE_FORBIDDEN");
  const publisher = staticPublisherConfig();
  if (!publisher) throw new AppError("Static hosting is unavailable", 503, "STATIC_PUBLISHER_UNAVAILABLE");
  const { organizationId } = ctx;
  const session = getFolderSession(sessionId);
  if (!session || session.orgId !== organizationId || session.userId !== ctx.userId || session.projectId ||
      !session.stagingDir || !session.uploaded || session.uploading || !session.managedWorkspaceId || !session.serverId) {
    throw new AppError("Upload a new site folder to continue.", 404, "STATIC_SITE_SOURCE_REQUIRED");
  }
  const { serverId, managedWorkspaceId: workspaceId } = session;
  const archive = await staticArchive(session.stagingDir);
  await assertPlanAllowsDeployShape(organizationId, { serverId, workload: "static" }, workspaceId);
  const target = await resolveProject(
    organizationId, serverId, workspaceId, session.name?.trim().slice(0, 100) || "Static site", expected, publisher,
  );

  return withProjectRuntimeLock(target.id, async () => {
    const project = await repos.project.findByIdInOrganization(target.id, organizationId);
    if (!project || project.deletionInProgress || project.disabledAt || !project.staticPublisherKey ||
        project.serverId !== serverId || project.workspaceId !== workspaceId ||
        project.activeDeploymentId !== target.activeDeploymentId) throw changed();
    return publish(project, serverId, archive);
  });
}

async function publish(project: Project, serverId: string, archive: Awaited<ReturnType<typeof staticArchive>>) {
  const { id: projectId, organizationId } = project;
  const snapshot = buildConfigSnapshot(project);
  if (snapshot.source !== "upload" || snapshot.workload !== "static" || snapshot.hasBuild ||
      snapshot.deployTarget !== "cloud" || snapshot.cloudStaticHosting !== "pages") throw changed();
  const version = await repos.deployment.getNextReadyVersion(projectId);
  const deployment = await repos.deployment.create({
    organizationId, projectId, branch: snapshot.branch, trigger: "manual",
    framework: snapshot.framework, status: "deploying", meta: { ...snapshot, serverId },
  });
  if (!deployment) throw new AppError("A deployment is already in progress.", 409, "DEPLOYMENT_IN_PROGRESS");
  try {
    const hostname = await withStaticPublisher(project, async publisher => {
      await publisher.publish(archive);
      return publisher.hostname;
    });
    const url = `https://${hostname}`;
    await repos.deployment.recordManagedPublication({
      projectId, organizationId, id: deployment.id, version, provider: "cloud", url,
      receipt: { resource: hostname, revision: deployment.id, url, files: archive.files, bytes: archive.bytes },
    });
    return { projectId, serverId, hostname, activeDeploymentId: deployment.id };
  } catch (error) {
    await repos.deployment.updateStatus(deployment.id, "failed", {
      errorMessage: error instanceof AppError ? error.message : "Could not publish the uploaded files.",
    });
    throw error;
  }
}
