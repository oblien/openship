import { randomUUID } from "node:crypto";
import { Oblien, OblienError, OblienRuntime, oblienApiBaseUrl } from "@repo/adapters";
import { AppError, SYSTEM } from "@repo/core";
import { reportCaughtError } from "@repo/core/diagnostics";
import type { staticSite } from "@repo/db/schema";
import { env } from "../../config/env";
import { getOblienClient } from "../../lib/oblien-client";

type Site = typeof staticSite.$inferSelect;
type Page = Awaited<ReturnType<Oblien["pages"]["get"]>>["page"];

export function staticPublisherConfig() {
  const publisherId = env.OBLIEN_STATIC_PUBLISHER_VM_ID;
  const namespace = env.OBLIEN_STATIC_PUBLISHER_NAMESPACE;
  if (!env.CLOUD_MODE || !publisherId || !namespace || !env.OBLIEN_CLIENT_ID || !env.OBLIEN_CLIENT_SECRET) return null;
  // Workspace namespaces are user-accessible. Only a dedicated publisher
  // namespace can be used, even if an operator accidentally supplies a tenant VM.
  if (!/^os-static-[a-z0-9-]+$/.test(namespace)) return null;
  return { publisherId, namespace };
}

function unavailable() {
  return new AppError("Static hosting is unavailable. Try again later.", 503, "STATIC_PUBLISHER_UNAVAILABLE");
}

function conflict() {
  return new AppError("The static site could not be verified. Contact support.", 409, "STATIC_SITE_OWNERSHIP");
}

/** Only the SaaS backend can acquire this short-lived credential. Neither the
 * caller nor the source session chooses a namespace, a VM or an export path. */
export async function withStaticPublisher<T>(site: Site, action: (publisher: ReturnType<typeof staticPublisher>) => Promise<T>) {
  const config = staticPublisherConfig();
  if (!config || config.publisherId !== site.publisherId || config.namespace !== site.namespace) throw unavailable();
  try {
    const { success, scope, token } = await getOblienClient().tokens.create({
      scope: "namespace", namespace: config.namespace, ttl: 300,
    });
    if (!success || scope !== "namespace" || !token) throw unavailable();
    const client = new Oblien({ token, baseUrl: oblienApiBaseUrl(env.OBLIEN_API_URL).toString() });
    return await action(staticPublisher(client, site));
  } catch (error) {
    if (error instanceof AppError) throw error;
    reportCaughtError(error, "platform/static-publisher");
    throw unavailable();
  }
}

function staticPublisher(client: Oblien, site: Site) {
  const { publisherId, namespace, hostname } = site;
  const domain = SYSTEM.DOMAINS.CLOUD_DOMAIN;
  const slug = hostname.split(".")[0]!;
  if (!/^site-[a-f0-9]{20}$/.test(slug) || hostname !== `${slug}.${domain}`) throw conflict();
  const prefix = `/tmp/openship-sites/${slug}/`;

  function owned(page: Page) {
    if (page.slug !== slug || page.domain !== domain || page.namespace !== namespace ||
        page.source_vm_id !== publisherId || page.custom_domain ||
        !page.exported_path?.startsWith(prefix) ||
        !/^[a-f0-9-]{36}$/.test(page.exported_path.slice(prefix.length))) throw conflict();
    return page;
  }

  async function current() {
    try {
      return owned((await client.pages.get(slug)).page);
    } catch (error) {
      if (error instanceof OblienError && error.status === 404) return null;
      throw error;
    }
  }

  return {
    async publish(archive: { body: Uint8Array; files: number }) {
      const existing = await current();
      if (existing?.status === "disabled" || (!existing && site.publishedAt)) throw conflict();
      const vm = await client.vms.get(publisherId);
      if (vm.id !== publisherId || vm.namespace !== namespace) throw conflict();
      // The convenience runtime() handle can enable a disabled guest API.
      // Read an existing token so publishing never changes VM settings.
      const access = await client.vms.apiAccess.getToken(publisherId);
      if (!access.success || !access.token) throw unavailable();
      const runtime = new OblienRuntime({
        token: access.token, baseUrl: oblienApiBaseUrl(env.OBLIEN_RUNTIME_URL).toString(),
      });
      const path = prefix + randomUUID();
      try {
        if (!(await runtime.files.mkdir({ path })).success) throw unavailable();
        const upload = await runtime.transfer.upload({ dest: path, body: archive.body });
        if (!upload.success || upload.files_extracted !== archive.files) throw unavailable();
        // Pages snapshots the directory. No shell, package installer, build,
        // route rules or user processes run on the shared exporter.
        const source = { vm_id: publisherId, path };
        try {
          if (existing) await client.pages.deploy(slug, source);
          else await client.pages.create({ ...source, slug, name: hostname, domain, namespace });
        } catch (error) {
          // The write may have succeeded before the connection dropped.
          reportCaughtError(error, "platform/static-publisher/export");
        }
        // Create can omit the namespace. Require the authoritative record to
        // confirm both ownership and this exact snapshot, even on a retry.
        const published = await current();
        if (published?.exported_path !== path || published.status !== "active") throw unavailable();
      } finally {
        // An export acknowledgement is authoritative even if temp cleanup fails.
        try {
          const result = await runtime.files.delete({ path });
          if (!result.success) throw new Error("Failed to remove static export staging directory");
        } catch (error) {
          reportCaughtError(error, "platform/static-publisher/cleanup");
        }
      }
    },
    async remove() {
      if (await current()) {
        const removed = await client.pages.delete(slug);
        if (!removed.success) throw unavailable();
      }
    },
  };
}
