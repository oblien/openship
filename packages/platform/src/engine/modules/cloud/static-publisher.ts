import {
  CloudPageOwnershipError, createCloudPagePublisher, Oblien, oblienApiBaseUrl,
} from "@repo/adapters";
import { AppError, SYSTEM, type StaticUploadArchive } from "@repo/core";
import { reportCaughtError } from "@repo/core/diagnostics";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { repos, type Project } from "@repo/db";
import { env } from "../../config/env";
import { getOblienClient } from "../../lib/oblien-client";

type PublisherConfig = { namespace: string };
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
export function staticPublisherKey(config: PublisherConfig, hostname: string) {
  return createHash("sha256").update(JSON.stringify(["direct", config.namespace, oblienApiBaseUrl(env.OBLIEN_API_URL).href, hostname])).digest("hex");
}

export function staticPublisherConfig() {
  const namespace = env.OBLIEN_STATIC_PUBLISHER_NAMESPACE;
  if (!env.CLOUD_MODE || !namespace || !env.OBLIEN_CLIENT_ID || !env.OBLIEN_CLIENT_SECRET) return null;
  // Subscriber namespaces are user-accessible. Direct uploads require a dedicated namespace.
  if (!/^os-static-[a-z0-9-]+$/.test(namespace)) return null;
  return { namespace };
}

function unavailable() {
  return new AppError("Static hosting is unavailable. Try again later.", 503, "STATIC_PUBLISHER_UNAVAILABLE");
}

function conflict() {
  return new AppError("The static site could not be verified. Contact support.", 409, "STATIC_SITE_OWNERSHIP");
}

/** Only the SaaS backend can acquire this short-lived credential. Neither the
 * browser nor the upload credential can select a namespace or publish a Page. */
export async function withStaticPublisher<T>(
  project: Project, action: (publisher: ReturnType<typeof staticPublisher>) => Promise<T>,
) {
  const config = staticPublisherConfig();
  if (!config) throw unavailable();
  const domain = await repos.domain.getPrimaryByProject(project.id);
  if (!domain || domain.domainType !== "free" ||
      project.staticPublisherKey !== staticPublisherKey(config, domain.hostname)) throw conflict();
  try {
    const { success, scope, token } = await getOblienClient().tokens.create({
      scope: "namespace", namespace: config.namespace, ttl: 300,
    });
    if (!success || scope !== "namespace" || !token) throw unavailable();
    const client = new Oblien({ token, baseUrl: oblienApiBaseUrl(env.OBLIEN_API_URL).toString() });
    return await action(staticPublisher(client, config, domain.hostname, !!project.activeDeploymentId));
  } catch (error) {
    if (error instanceof CloudPageOwnershipError) throw conflict();
    if (error instanceof AppError) throw error;
    reportCaughtError(error, "platform/static-publisher");
    throw unavailable();
  }
}

function staticPublisher(client: Oblien, config: PublisherConfig, hostname: string, published: boolean) {
  const { namespace } = config;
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
    hostname,
    async open(archive: StaticUploadArchive) {
      const previous = await current();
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
    },
    async remove() { await publisher.remove(); },
  };
}
