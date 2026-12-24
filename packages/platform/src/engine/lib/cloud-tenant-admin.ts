import type { CloudAdminProxy } from "@repo/adapters";
import { AppError } from "@repo/core";
import { getOblienClient } from "./oblien-client";
import { assertCloudCanDeploy, assertCloudCanSpend } from "../modules/billing/billing-oblien-quota";
import type { CloudWorkspaceScope } from "./cloud-workspace-scope";

/**
 * Pages and hostname route tables currently require Oblien admin scope. Keep
 * that credential here, behind authoritative namespace checks on EVERY resource.
 * The caller obtains namespace from its authenticated org, never from a body.
 */
export function createTenantCloudAdmin(organizationId: string, namespace: string, workspaceId?: CloudWorkspaceScope): CloudAdminProxy {
  const admin = getOblienClient();
  const deny = () => new AppError("Cloud resource not found in this organization", 404, "CLOUD_RESOURCE_NOT_FOUND");
  const validateId = (value: string) => {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw deny();
  };
  const requireWorkspace = async (id: string) => {
    validateId(id);
    const workspace = await admin.vms.get(id);
    if (workspace.namespace !== namespace) throw deny();
    return workspace;
  };
  // This relay manages VM exports. Uploaded Pages in the same namespace
  // belong to the project's deployment and teardown paths.
  const ownsExport = (page: { namespace?: string | null; uploadId?: string | null }) =>
    page.namespace === namespace && page.uploadId == null;
  const requirePage = async (slug: string) => {
    validateId(slug);
    const result = await admin.pages.get(slug);
    if (!ownsExport(result.page)) throw deny();
    return result;
  };
  const domainRoutes = async () => {
    const result = await admin.domain.routes({ namespace });
    return { ...result, data: result.data.filter((route) => route.namespace === namespace) };
  };
  const pages: NonNullable<CloudAdminProxy["pages"]> = {
    list: async () => {
      const result = await admin.pages.list();
      const owned = [];
      for (const summary of result.pages) {
        if (summary.uploadId != null || (summary.namespace != null && summary.namespace !== namespace)) continue;
        // Resolve summaries that omit the owner or source before returning them.
        const page = summary.namespace == null || !summary.source_vm_id ? (await admin.pages.get(summary.slug)).page : summary;
        if (ownsExport(page)) owned.push(summary.namespace == null ? page : summary);
      }
      return { ...result, pages: owned };
    },
    get: requirePage,
    create: async (input) => {
      // This relay authorizes VM exports only. Uploads require a verified release receipt.
      if (!input.vm_id || input.uploadId !== undefined) throw deny();
      if (input.slug) validateId(input.slug);
      await requireWorkspace(input.vm_id);
      await assertCloudCanSpend(organizationId, workspaceId);
      return admin.pages.create({ ...input, namespace });
    },
    deploy: async (slug, input) => {
      if (!input.vm_id || input.uploadId !== undefined) throw deny();
      const { page } = await requirePage(slug);
      await requireWorkspace(input.vm_id);
      if (page.source_vm_id === input.vm_id) await assertCloudCanDeploy(organizationId, workspaceId, input.vm_id);
      else await assertCloudCanSpend(organizationId, workspaceId);
      return admin.pages.deploy(slug, input);
    },
    delete: async (slug) => { await requirePage(slug); return admin.pages.delete(slug); },
    disable: async (slug) => { await requirePage(slug); return admin.pages.disable(slug); },
    enable: async (slug) => {
      const { page } = await requirePage(slug);
      if (page.source_vm_id) await assertCloudCanDeploy(organizationId, workspaceId, page.source_vm_id);
      else await assertCloudCanSpend(organizationId, workspaceId);
      return admin.pages.enable(slug);
    },
    getDomain: async (slug) => { await requirePage(slug); return admin.pages.getDomain(slug); },
    connectDomain: async (slug, input) => { await requirePage(slug); return admin.pages.connectDomain(slug, input); },
    disconnectDomain: async (slug) => { await requirePage(slug); return admin.pages.disconnectDomain(slug); },
    checkDNS: async (slug, input) => { await requirePage(slug); return admin.pages.checkDNS(slug, input); },
    renewSSL: async (slug) => { await requirePage(slug); return admin.pages.renewSSL(slug); },
  };
  return {
    pages,
    domainRoutes,
    domainSsls: async () => {
      const result = await admin.domain.ssls({ namespace });
      return { ...result, data: result.data.filter((cert) => cert.namespace === namespace) };
    },
    setRoutes: async (hostname, input) => {
      const normalized = hostname.trim().toLowerCase();
      const owner = (await domainRoutes()).data.find((route) => route.hostname.toLowerCase() === normalized);
      if (!owner) throw deny();
      if (owner.owner_type === "page" && !owner.is_custom) await requirePage(owner.slug);
      if (input.static) await requirePage(input.static.page);
      const workspaces = new Set<string>();
      for (const rule of input.routes ?? []) {
        if (rule.action.kind !== "proxy") continue;
        // External origins need separate tenant ownership verification. Admin
        // scope alone would authorize another customer's verified origin.
        if (rule.action.origin || !rule.action.vm) {
          throw new AppError("Cloud routes must target a workspace in this organization", 400, "CLOUD_ROUTE_TARGET_INVALID");
        }
        workspaces.add(rule.action.vm);
      }
      await Promise.all([...workspaces].map(requireWorkspace));
      return admin.routes.set(normalized, input);
    },
  };
}
