import {
  CloudPageOwnershipError, createCloudPagePublisher, Oblien, OblienError, oblienApiBaseUrl,
} from "@repo/adapters";
import { AppError, SYSTEM, type StaticUploadArchive } from "@repo/core";
import { reportCaughtError } from "@repo/core/diagnostics";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { repos, type Project } from "@repo/db";
import { env } from "../../config/env";
import { getOblienClient } from "../../lib/oblien-client";
import { requireCloudWorkspace } from "../../lib/cloud-workspace-scope";
import { syncCloudPublishingLimits } from "../../lib/cloud-resource-limits";
import { assertCloudProjectQuota, assertDeployShapeForPlan, assertFreeSubdomainQuota } from "../../lib/plan-guard";
import { withCloudBillingLock } from "../billing/billing-oblien-quota";
import { isDedicatedMailNamespace } from "../managed-mail/dedicated-contract";

export const STATIC_UPLOAD_TTL_SECONDS = 600;
const uploadIdentifier = z.uuidv4();

type StaticRelease = {
  uploadId: string;
  previousId: string | null;
  archive: StaticUploadArchive;
  files: number;
  bytes: number;
};

/** Bind the hostname to a specific Pages account namespace and API origin. */
export function staticPublisherKey(namespace: string, hostname: string) {
  return createHash("sha256").update(JSON.stringify(["direct", namespace, oblienApiBaseUrl(env.OBLIEN_API_URL).href, hostname])).digest("hex");
}

function configured() {
  return env.CLOUD_MODE && !!env.OBLIEN_CLIENT_ID && !!env.OBLIEN_CLIENT_SECRET;
}

export function staticUploadsEnabled() {
  return env.OPENSHIP_STATIC_UPLOADS_ENABLED && configured();
}

function unavailable() {
  return new AppError("Static hosting is unavailable. Try again later.", 503, "STATIC_PUBLISHER_UNAVAILABLE");
}

function conflict() {
  return new AppError("The static site could not be verified. Contact support.", 409, "STATIC_SITE_OWNERSHIP");
}

/** Admit a static deployment under the same lock as renewals and plan changes.
 * A free workspace normally has a zero compute balance, even while Pages is usable. */
async function preparePublishing(organizationId: string, workspaceId: string, namespace: string, newHostname?: string) {
  await withCloudBillingLock(organizationId, async sync => {
    const plan = await sync({ syncResourceLimits: false });
    if (plan.workspaceId !== workspaceId || plan.entitlement.namespace !== namespace) throw conflict();
    if (plan.drift.quotaMissing) throw unavailable();
    const { status } = plan.entitlement;
    if (status !== "active" && !(plan.tier === "free" && status === "credit_exhausted" && !plan.subscription))
      throw new AppError("Static publishing is unavailable for this Cloud space.", 403, "STATIC_PUBLISHING_INACTIVE");
    await assertDeployShapeForPlan(plan, { workload: "static" });
    if (newHostname) {
      await assertCloudProjectQuota(organizationId, workspaceId, "static-upload", plan);
      await assertFreeSubdomainQuota(organizationId, [newHostname], workspaceId, plan);
    }
    await syncCloudPublishingLimits(namespace, plan.tier);
  }, workspaceId);
}

type NewPage = {
  organizationId: string;
  workspaceId: string;
  hostname: string;
  reserve: (publisherKey: string) => Promise<Project>;
};

/** The caller holds the project creation lock. A refused permit must never
 * consume a project slot. Only return the permit after the reservation commits. */
export function openStaticPageUpload(target: Project | NewPage, archive: StaticUploadArchive, bytes: number) {
  return withStaticPublisher(target, "publish", async publisher => {
    const ticket = await publisher.open(archive, bytes, "reserve" in target);
    if (!("reserve" in target)) return { ...ticket, project: target };
    try {
      const project = await target.reserve(publisher.key);
      return { ...ticket, project };
    } catch (error) {
      await publisher.cancel(ticket.permit.upload.id).catch(cause => reportCaughtError(cause, "platform/static-upload-cancel"));
      throw error;
    }
  });
}

export function publishStaticPage(project: Project, release: StaticRelease) {
  return withStaticPublisher(project, "publish", publisher => publisher.publish(release));
}

export function removeStaticPage(project: Project) {
  return withStaticPublisher(project, "cleanup", publisher => publisher.remove());
}

/** Use the project's stored binding even for cleanup. Never provision a namespace
 * or fall back to another workspace while opening, replacing or deleting a Page. */
async function withStaticPublisher<T>(
  target: Project | NewPage, purpose: "publish" | "cleanup", action: (publisher: ReturnType<typeof staticPublisher>) => Promise<T>,
) {
  if (!configured()) throw unavailable();
  if (!target.workspaceId) throw conflict();
  const [workspace, domain] = await Promise.all([
    requireCloudWorkspace(target.organizationId, target.workspaceId),
    "reserve" in target ? { hostname: target.hostname, domainType: "free" } : repos.domain.getPrimaryByProject(target.id),
  ]);
  const { namespace } = workspace;
  if (!namespace || workspace.remote || isDedicatedMailNamespace(namespace) ||
      !domain || domain.domainType !== "free" ||
      ("id" in target && target.staticPublisherKey !== staticPublisherKey(namespace, domain.hostname))) throw conflict();
  try {
    if (purpose === "publish") {
      if (!staticUploadsEnabled() || workspace.deletionInProgress) throw unavailable();
      await preparePublishing(target.organizationId, workspace.id, namespace, "reserve" in target ? target.hostname : undefined);
    }
    const { success, scope, token } = await getOblienClient().tokens.create({
      scope: "namespace", namespace, ttl: 300,
    });
    if (!success || scope !== "namespace" || !token) throw unavailable();
    const client = new Oblien({ token, baseUrl: oblienApiBaseUrl(env.OBLIEN_API_URL).toString() });
    return await action(staticPublisher(client, namespace, domain.hostname, "id" in target && !!target.activeDeploymentId));
  } catch (error) {
    if (error instanceof CloudPageOwnershipError) throw conflict();
    if (error instanceof AppError) throw error;
    if (error instanceof OblienError && error.status === 413) throw sizeLimit();
    if (error instanceof OblienError && error.status === 429) throw uploadLimit();
    reportCaughtError(error, "platform/static-publisher");
    throw unavailable();
  }
}

function sizeLimit() {
  return new AppError("This site exceeds the Cloud space's size limit.", 413, "STATIC_SITE_SIZE_LIMIT");
}

function uploadLimit() {
  return new AppError("The Cloud upload limit has been reached. Try again later.", 429, "STATIC_UPLOAD_LIMIT");
}

/** Give feedback before transferring bytes. Oblien reserves capacity atomically
 * when issuing the upload and again on publication, including replacements. */
async function checkPublishingUsage(namespace: string, archive: StaticUploadArchive, bytes: number, replacing: boolean) {
  const { success, data } = await getOblienClient().namespaces.publishingUsage(namespace);
  if (!success || data.namespace !== namespace) throw unavailable();
  const { pages, uploads } = data;
  if (pages.unmeasured > 0 && pages.storageBytes.limit !== null)
    throw new AppError("This space has a site with unknown storage usage. Contact support.", 503, "STATIC_STORAGE_UNMEASURED");
  if (archive.size > Math.min(pages.maxUploadBytes, uploads.maxFileBytes) ||
      (pages.storageBytes.limit !== null && bytes > pages.storageBytes.limit)) throw sizeLimit();
  if (pages.monthlyDeployments.remaining === 0)
    throw new AppError("This Cloud space has reached its monthly deployment limit.", 429, "STATIC_DEPLOYMENT_LIMIT");
  if (uploads.pending.remaining === 0 ||
      (uploads.pendingBytes.remaining !== null && archive.size > uploads.pendingBytes.remaining) ||
      (uploads.monthlyBytes.remaining !== null && archive.size > uploads.monthlyBytes.remaining)) throw uploadLimit();
  // A replacement only needs the growth over its old revision, measured by Oblien.
  if (!replacing && (pages.count.remaining === 0 ||
      (pages.storageBytes.remaining !== null && bytes > pages.storageBytes.remaining)))
    throw new AppError("This Cloud space has no room for another site.", 409, "STATIC_SITE_CAPACITY");
}

function staticPublisher(client: Oblien, namespace: string, hostname: string, published: boolean) {
  const domain = SYSTEM.DOMAINS.CLOUD_DOMAIN;
  const slug = hostname.split(".")[0]!;
  if (!/^site-[a-f0-9]{20}$/.test(slug) || hostname !== `${slug}.${domain}`) throw conflict();
  const publisher = createCloudPagePublisher(client.pages, {
    slug, domain, namespace, source: { kind: "upload" },
  });
  async function current() {
    const page = await publisher.current();
    if (page ? page.status !== "active" || !uploadIdentifier.safeParse(page.uploadId).success : published) throw conflict();
    return page;
  }
  return {
    key: staticPublisherKey(namespace, hostname),
    cancel: (id: string) => client.uploads.cancel(id),
    async open(archive: StaticUploadArchive, bytes: number, creating: boolean) {
      const previous = await current();
      if (creating && previous) throw conflict();
      await checkPublishingUsage(namespace, archive, bytes, !!previous);
      const { success, token, upload } = await client.uploads.create({
        purpose: "pages", namespace, filename: "site.zip", contentType: "application/zip",
        size: archive.size, sha256: archive.sha256, expiresIn: STATIC_UPLOAD_TTL_SECONDS, idempotencyKey: randomUUID(),
      });
      if (!success || !token || !uploadIdentifier.safeParse(upload.id).success || upload.status !== "issued" ||
          upload.purpose !== "pages" || upload.namespace !== namespace || upload.size !== archive.size) throw unavailable();
      return { previousId: previous?.uploadId ?? null, permit: { token, upload: { id: upload.id } } };
    },
    async publish({ uploadId, previousId, archive, files, bytes }: StaticRelease) {
      const previous = await current();
      if ((previous?.uploadId ?? null) !== previousId) throw conflict();
      // Only Oblien sees the ZIP. Require the provider's measured totals, even
      // if the browser already confirmed completion or supplied a smaller manifest.
      const staged = await client.uploads.get(uploadId);
      if (staged.id !== uploadId || staged.status !== "ready" || staged.purpose !== "pages" ||
          staged.namespace !== namespace || staged.size !== archive.size || staged.sha256 !== archive.sha256 ||
          staged.files !== files || staged.unpackedBytes !== bytes) {
        throw new AppError("The uploaded site could not be verified. Upload the folder again.", 409, "STATIC_UPLOAD_MISMATCH");
      }
      await publisher.publish({ previous, name: hostname, uploadId });
      return hostname;
    },
    async remove() { await publisher.remove(); },
  };
}
