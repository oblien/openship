import {
  CloudPageOwnershipError, createCloudPagePublisher, cloudPageUploads, Oblien, oblienApiUrl, oblienApiBaseUrl,
} from "@repo/adapters";
import { AppError, SYSTEM } from "@repo/core";
import { reportCaughtError } from "@repo/core/diagnostics";
import { createHash } from "node:crypto";
import { repos, type Project } from "@repo/db";
import { env } from "../../config/env";
import { getOblienClient } from "../../lib/oblien-client";

type PublisherConfig = { namespace: string };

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
  const target = { slug, domain, namespace };
  const uploads = cloudPageUploads(client);
  const publisher = createCloudPagePublisher(client.pages, {
    ...target,
    source: {
      kind: "upload",
      publish: (upload_id, previous_upload_id) => uploads.publishUpload({ ...target, upload_id, previous_upload_id }),
    },
  });
  async function current() {
    const page = await publisher.current();
    if ((page && page.status !== "active") || (!page && published)) throw conflict();
    return page;
  }
  return {
    hostname,
    async open(files: { path: string; size: number }[]) {
      const previous = await current();
      const previousId = previous?.exported_path?.slice("upload:".length) ?? null;
      const ticket = await uploads.createUpload({ ...target, previous_upload_id: previousId, files });
      if (!ticket.success || !/^[a-f0-9-]{36}$/.test(ticket.upload_id) || !/^[A-Za-z0-9_-]{43}$/.test(ticket.token)) throw unavailable();
      const url = oblienApiUrl(oblienApiBaseUrl(env.OBLIEN_API_URL), `pages/uploads/${ticket.upload_id}/content`);
      return { uploadId: ticket.upload_id, previousId, upload: { url: url.href, token: ticket.token } };
    },
    async publish(uploadId: string, previousId: string | null) {
      const previous = await current();
      if ((previous?.exported_path ?? null) !== (previousId ? `upload:${previousId}` : null)) throw conflict();
      await publisher.publish({ previous, name: hostname, path: `upload:${uploadId}` });
    },
    async remove() { await publisher.remove(); },
  };
}
