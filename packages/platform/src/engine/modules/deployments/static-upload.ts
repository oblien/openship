import { hkdfSync, randomBytes } from "node:crypto";
import {
  AppError, SYSTEM, slugify, staticSiteIssue, STATIC_SITE_MAX_BYTES, STATIC_SITE_MAX_FILES,
  type StaticUploadTicket, type StaticUploadProject, type StaticUploadStatus,
} from "@repo/core";
import { repos, type Project } from "@repo/db";
import type { ExecutionContext } from "../../../context";
import { env } from "../../config/env";
import { assertFreeSubdomainQuota, assertPlanAllowsDeployShape } from "../../lib/plan-guard";
import { withProjectRuntimeLock } from "../../lib/project-runtime-lock";
import { STATIC_UPLOAD_TTL_SECONDS, staticPublisherConfig, staticPublisherKey, withStaticPublisher } from "../cloud/static-publisher";
import { assertProjectQuota, uniqueProjectSlug, withProjectCreationLock } from "../projects/project-crud.service";
import { resolveFolderDestination } from "../projects/folder/folder.service";
import { SignJWT, errors as joseErrors, jwtVerify } from "jose";
import { z } from "zod";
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
 * after an interrupted publication so retrying cannot orphan a public address. */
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

const archiveMetadata = z.strictObject({
  // Allow ZIP headers, duplicate path names and deflate overhead at the raw site limit.
  size: z.number().int().positive().max(STATIC_SITE_MAX_BYTES + 2 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

const Manifest = z.strictObject({
  name: z.string().max(255).optional(),
  serverId: z.string().min(1).max(128).optional(),
  expected: z.string().min(1).max(128),
  archive: archiveMetadata,
  files: z.array(z.strictObject({ path: z.string().min(1).max(512), size: z.number().int().nonnegative() })).max(STATIC_SITE_MAX_FILES),
});

const receipt = z.object({
  projectId: z.string(), organizationId: z.string(), serverId: z.string(), workspaceId: z.string(),
  expected: z.string().nullable(), uploadId: z.uuidv4(), previousId: z.uuidv4().nullable(),
  archive: archiveMetadata,
  files: z.number().int().positive().max(STATIC_SITE_MAX_FILES), bytes: z.number().int().positive().max(STATIC_SITE_MAX_BYTES),
});
type Receipt = z.infer<typeof receipt>;
const audience = "openship:pages:publish";
const signingKey = () => new Uint8Array(hkdfSync("sha256", env.BETTER_AUTH_SECRET, "", audience, 32));

async function requirePublisher(ctx: ExecutionContext) {
  if (!await canPublish(ctx)) throw new AppError("A verified Cloud account owner is required", 403, "STATIC_SITE_FORBIDDEN");
  const publisher = staticPublisherConfig();
  if (!publisher) throw new AppError("Static hosting is unavailable", 503, "STATIC_PUBLISHER_UNAVAILABLE");
  return publisher;
}

async function destination(ctx: ExecutionContext, requested?: string) {
  const { serverId, managedWorkspaceId: workspaceId } = await resolveFolderDestination({
    userId: ctx.userId, orgId: ctx.organizationId, serverId: requested,
  }, ctx);
  if (!workspaceId || !serverId) throw changed();
  await assertPlanAllowsDeployShape(ctx.organizationId, { serverId, workload: "static" }, workspaceId);
  return { serverId, workspaceId };
}

/** Only metadata passes through OpenShip. The browser stages the ZIP directly with Oblien. */
export async function openStaticUpload(ctx: ExecutionContext, input: unknown): Promise<StaticUploadTicket> {
  const publisher = await requirePublisher(ctx);
  const parsed = Manifest.safeParse(input);
  if (!parsed.success) {
    if (parsed.error.issues.some(issue => issue.code === "too_big" && issue.path.length === 1 && issue.path[0] === "files"))
      throw new AppError("Static sites can contain up to 1,000 files.", 413, "STATIC_SITE_FILE_LIMIT");
    throw new AppError("Invalid site manifest.", 400, "STATIC_SITE_INVALID");
  }
  const { files, expected, name, archive } = parsed.data;
  const issue = staticSiteIssue(files);
  if (issue?.kind === "tooLarge") throw new AppError("Static sites can be up to 25 MB.", 413, "STATIC_SITE_SIZE_LIMIT");
  if (issue) throw new AppError(issue.kind === "unsupported"
    ? `Free hosting cannot publish "${issue.path}". Choose a folder containing only public site files.`
    : "Choose a built site with index.html at the root and only public browser assets.", 400, "STATIC_SITE_INVALID");
  const { organizationId } = ctx;
  const { serverId, workspaceId } = await destination(ctx, parsed.data.serverId);
  const project = await resolveProject(organizationId, serverId, workspaceId, name?.trim().slice(0, 100) || "Static site", expected, publisher);
  if (project.deletionInProgress || project.disabledAt || !project.staticPublisherKey) throw changed();
  const { previousId, permit } = await withStaticPublisher(project, p => p.open(archive));
  // No process-local state or sticky sessions. The issuer and audience separate
  // this receipt from login credentials. Oblien consumes the upload exactly once.
  const payload: Receipt = {
    projectId: project.id, organizationId, serverId, workspaceId, expected: project.activeDeploymentId,
    uploadId: permit.upload.id, previousId, archive, files: files.length, bytes: files.reduce((n, file) => n + file.size, 0),
  };
  const sessionId = await new SignJWT(payload).setProtectedHeader({ alg: "HS256" }).setIssuer(audience)
    .setSubject(ctx.userId).setAudience(audience).setIssuedAt().setExpirationTime(`${STATIC_UPLOAD_TTL_SECONDS}s`).sign(signingKey());
  return { sessionId, permit };
}

async function verifyReceipt(ctx: ExecutionContext, input: unknown): Promise<Receipt> {
  const invalid = () => new AppError("Upload a new site folder to continue.", 404, "STATIC_SITE_SOURCE_REQUIRED");
  const request = z.strictObject({ sessionId: z.string().max(4096) }).safeParse(input);
  if (!request.success) throw invalid();
  const { payload } = await jwtVerify(request.data.sessionId, signingKey(), {
    issuer: audience, audience, subject: ctx.userId, algorithms: ["HS256"], maxTokenAge: STATIC_UPLOAD_TTL_SECONDS,
  }).catch((error: unknown) => {
    if (error instanceof joseErrors.JOSEError) throw invalid();
    throw error;
  });
  const claim = receipt.safeParse(payload);
  if (!claim.success || claim.data.organizationId !== ctx.organizationId) throw invalid();
  return claim.data;
}

export async function deployStaticUpload(ctx: ExecutionContext, input: unknown): Promise<StaticUploadProject> {
  await requirePublisher(ctx);
  const claim = await verifyReceipt(ctx, input);
  const { workspaceId, serverId } = await destination(ctx, claim.serverId);
  if (workspaceId !== claim.workspaceId || serverId !== claim.serverId) throw changed();
  return withProjectRuntimeLock(claim.projectId, async () => {
    const project = await repos.project.findByIdInOrganization(claim.projectId, ctx.organizationId);
    if (!project || project.deletionInProgress || project.disabledAt || !project.staticPublisherKey ||
        project.serverId !== serverId || project.workspaceId !== workspaceId || project.activeDeploymentId !== claim.expected)
      throw changed();
    return publish(project, serverId, claim);
  });
}

async function publish(project: Project, serverId: string, claim: Receipt) {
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
      await publisher.publish(claim);
      return publisher.hostname;
    });
    const url = `https://${hostname}`;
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
