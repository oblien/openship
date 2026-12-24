import { AppError } from "@repo/core";
import { reportCaughtError } from "@repo/core/diagnostics";
import { OblienError, type Oblien, type PageData, type PageDeployParams } from "oblien";

// Both the namespace-scoped SDK and the authorized Cloud relay implement this subset.
type Pages = Pick<Oblien["pages"], "get" | "create" | "deploy" | "delete">;

interface PageTarget {
  slug: string;
  domain: string;
  namespace: string;
  source: { kind: "route"; vmId: string; path: string } | { kind: "upload" };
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

/** A Page has either a fixed VM route or immutable direct uploads. Callers hold the owning
 * lock and handle staging, route activation and rollback on their own runtime. */
export function createCloudPagePublisher(pages: Pages, target: PageTarget) {
  const { slug, domain, namespace, source } = target;

  function exportPath() {
    if (source.kind !== "route") throw new CloudPageOwnershipError();
    return source.path;
  }

  function deploymentSource(uploadId?: string): PageDeployParams {
    if (source.kind === "route" && uploadId === undefined) return { vm_id: source.vmId, path: source.path };
    if (source.kind === "upload" && uploadId) return { uploadId };
    throw new CloudPageOwnershipError();
  }

  function owns(page: PageData) {
    if (page.slug !== slug || page.domain !== domain || page.namespace !== namespace) return false;
    return source.kind === "route"
      ? page.source_vm_id === source.vmId && page.exported_path === source.path && page.uploadId == null
      : page.source_vm_id == null && !page.custom_domain && !!page.uploadId;
  }

  async function current() {
    const page = await getCloudPage(pages, slug);
    if (page && !owns(page)) throw new CloudPageOwnershipError();
    return page;
  }

  async function publish({ previous, name, uploadId }: {
    previous: PageData | undefined;
    name: string;
    uploadId?: string;
  }) {
    const input = deploymentSource(uploadId);
    // Staging can take time. Refuse to overwrite a Page that changed during transfer.
    if (previous) {
      const live = await current();
      if (!live || live.exported_path !== previous.exported_path || live.uploadId !== previous.uploadId ||
          (source.kind === "upload" && (live.status !== "active" || uploadId === live.uploadId))) {
        throw new CloudPageOwnershipError();
      }
    }

    try {
      const result = previous
        ? await pages.deploy(slug, input)
        : await pages.create({ ...input, slug, name, domain, ...(source.kind === "upload" && { namespace }) });
      if (previous ? !result.success : result.success === false) throw new Error("Could not publish the static release");
    } catch (error) {
      // A stable VM directory cannot identify a release after a lost reply.
      // An upload has a unique ID that can be checked against the live Page.
      if (error instanceof CloudPageOwnershipError || (source.kind === "route" && (previous || !providerStatus(error, 409)))) throw error;
      if (source.kind === "upload") {
        if (providerStatus(error, 409)) throw new CloudPageOwnershipError();
        // A rejected quota reservation is definitive. Reconciliation would
        // mask the actionable error when the prior release is still live.
        if (providerStatus(error, 413) || providerStatus(error, 429)) throw error;
      }
      reportCaughtError(error, "adapters/infra/cloud-page/publish");
    }
    // The create reply can omit the namespace. Verify the authoritative record.
    const page = await current();
    if (!page || (source.kind === "upload" && (page.uploadId !== uploadId || page.status !== "active")))
      throw new Error("Could not verify the published Cloud Page");
    return page;
  }

  async function remove(previous?: PageData, signal?: AbortSignal): Promise<"absent" | "removed"> {
    // Project cleanup may have inspected a custom domain since its first read.
    // Refuse deletion if the binding or export changed in the meantime.
    const live = await current();
    if (!live) return "absent";
    if (previous && (live.custom_domain !== previous.custom_domain || live.uploadId !== previous.uploadId || live.exported_path !== previous.exported_path))
      throw new CloudPageOwnershipError();
    signal?.throwIfAborted();
    if (!(await pages.delete(slug)).success) throw new Error("Could not remove the managed route");
    return "removed";
  }

  return { current, owns, exportPath, publish, remove };
}
