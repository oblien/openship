import { randomUUID } from "node:crypto";
import { AppError } from "@repo/core";
import { reportCaughtError } from "@repo/core/diagnostics";
import { OblienError, type Oblien, type PageData } from "oblien";

// Both the namespace-scoped SDK and the authorized Cloud relay implement this subset.
type Pages = Pick<Oblien["pages"], "get" | "create" | "deploy" | "delete">;

interface PageTarget {
  slug: string;
  domain: string;
  namespace: string;
  vmId: string;
  source: { kind: "route"; path: string } | { kind: "snapshot"; directory: string };
}

export class CloudPageOwnershipError extends Error {
  constructor() {
    super("Cloud hostname is not owned by this project's route");
  }
}

// The relay distinguishes upstream responses from its own access and routing errors.
function providerStatus(error: unknown, status: number) {
  if (error instanceof OblienError) return error.status === status;
  const relay = error as { status?: number; code?: string } | null;
  return relay?.code === "CLOUD_PROVIDER_ERROR" &&
    (error instanceof AppError ? error.statusCode : relay.status) === status;
}

export async function getCloudPage(pages: Pick<Pages, "get">, slug: string) {
  try {
    const result = await pages.get(slug);
    if (result.success === false || !result.page) throw new Error("Incomplete Cloud Page lookup");
    if (result.page.slug !== slug) throw new CloudPageOwnershipError();
    return result.page;
  } catch (error) {
    if (providerStatus(error, 404)) return undefined;
    throw error;
  }
}

/** A Page is bound to one VM and one export location. Callers hold the owning
 * lock and handle staging, route activation and rollback on their own runtime. */
export function createCloudPagePublisher(pages: Pages, target: PageTarget) {
  const { slug, domain, namespace, vmId, source } = target;

  function exportPath() {
    return source.kind === "route" ? source.path : `${source.directory}/${randomUUID()}`;
  }

  function ownsPath(path: string) {
    if (source.kind === "route") return path === source.path;
    const prefix = `${source.directory}/`;
    return path.startsWith(prefix) &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(path.slice(prefix.length));
  }

  function owns(page: PageData) {
    return page.slug === slug && page.domain === domain && page.namespace === namespace &&
      page.source_vm_id === vmId && typeof page.exported_path === "string" && ownsPath(page.exported_path) &&
      (source.kind === "route" || !page.custom_domain);
  }

  async function current() {
    const page = await getCloudPage(pages, slug);
    if (page && !owns(page)) throw new CloudPageOwnershipError();
    return page;
  }

  async function publish({ previous, name, path }: {
    previous: PageData | undefined;
    name: string;
    path: string;
  }) {
    if (!ownsPath(path)) throw new CloudPageOwnershipError();
    // Staging can take time. Never turn a replacement into a create, or
    // overwrite a snapshot that changed during the transfer.
    if (previous) {
      const live = await current();
      if (!live || live.exported_path !== previous.exported_path ||
          (source.kind === "snapshot" && (live.status !== "active" || path === live.exported_path))) {
        throw new CloudPageOwnershipError();
      }
    }

    const input = { vm_id: vmId, path };
    try {
      if (previous) {
        const result = await pages.deploy(slug, input);
        if (!result.success) throw new Error("Could not publish the static release");
      } else {
        // Managed routes inherit the VM namespace or use the authorized relay.
        const created = await pages.create({
          ...input, slug, name, domain,
          ...(source.kind === "snapshot" ? { namespace } : {}),
        });
        if (created.success === false) throw new Error("Could not create the Cloud Page");
      }
    } catch (error) {
      // A stable directory cannot prove which version was copied. Only a
      // competing create can be recovered there. A fresh snapshot has a unique path.
      if (source.kind === "route" && (previous || !providerStatus(error, 409))) throw error;
      reportCaughtError(error, "adapters/infra/cloud-page/publish");
    }
    // The create reply can omit the namespace. Verify the authoritative
    // record before activating routes or acknowledging a new snapshot.
    const page = await current();
    if (page?.exported_path !== path || (source.kind === "snapshot" && page.status !== "active"))
      throw new Error("Could not verify the published Cloud Page");
    return page;
  }

  async function remove(previous?: PageData, signal?: AbortSignal): Promise<"absent" | "removed"> {
    // Project cleanup may have inspected a custom domain since its first read.
    // Refuse deletion if the binding or export changed in the meantime.
    const live = await current();
    if (!live) return "absent";
    if (previous && (live.custom_domain !== previous.custom_domain || live.exported_path !== previous.exported_path))
      throw new CloudPageOwnershipError();
    signal?.throwIfAborted();
    if (!(await pages.delete(slug)).success) throw new Error("Could not remove the managed route");
    return "removed";
  }

  return { current, owns, exportPath, publish, remove };
}
