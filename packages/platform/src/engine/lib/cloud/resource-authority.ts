import { repos } from "@repo/db";
import { env } from "../../config/index";
import type { ExecutionContext } from "../../../context";
import { cloudFetchAsOrgOwner, readCloudJson, resolveOrgCloudUserId, type CloudIdentity } from "./transport";
import { canProxyCloudResources } from "./scope";

export const CLOUD_RESOURCE_TYPES = ["project", "deployment", "domain", "service", "server"] as const;
export type CloudResourceType = (typeof CLOUD_RESOURCE_TYPES)[number];
export type ConnectedResourceType =
  | CloudResourceType
  | "actionWorkflow"
  | "actionRun"
  | "actionRunner"
  | "actionJob";
export type ResourceAuthority = "local" | "cloud" | "not-found";

/** Account discovery never widens a credential scoped to this installation. */
export function canDiscoverCloudResources(ctx: ExecutionContext): boolean {
  return !env.CLOUD_MODE && canProxyCloudResources(ctx);
}

/** A local record always retains its authority, including a foreign-tenant row.
 * Database failures must not turn a local operation into an upstream request. */
export async function resolveResourceAuthority(
  type: ConnectedResourceType,
  id: string,
  organizationId: string,
): Promise<ResourceAuthority> {
  if (env.CLOUD_MODE) return "local";
  const local =
    type === "actionWorkflow" || type === "actionRun" || type === "actionRunner" || type === "actionJob"
      ? await repos.actions.resourceExists(type, id)
      : type === "server"
        ? await repos.server.get(id)
        : await repos[type].findById(id);
  if (local) return "local";
  return await resolveOrgCloudUserId(organizationId) ? "cloud" : "not-found";
}

export type CloudResourceRef = { resourceType: CloudResourceType; resourceId: string };

// Before 2.1 the Cloud router lacks the metadata-free access check. Only its
// exact missing-route response allows a read using the same fixed tenant.
// Services are nested under their project and have no standalone read route.
const legacyDetailPath = {
  project: "/api/projects/",
  deployment: "/api/deployments/",
  domain: "/api/domains/",
  server: "/api/system/servers/",
  service: null,
} satisfies Record<CloudResourceType, string | null>;

export async function confirmCloudResource(
  organizationId: string,
  resource: CloudResourceRef,
  identity: CloudIdentity,
  signal?: AbortSignal,
): Promise<"allowed" | "denied" | "unavailable"> {
  const { resourceId, resourceType } = resource;
  const check = await cloudFetchAsOrgOwner(organizationId, "/api/cloud/resource-access", {
    method: "POST", body: JSON.stringify(resource), signal,
  }, identity);
  if (check?.status === 204) return "allowed";
  const path = legacyDetailPath[resourceType];
  if (check?.status === 404 && check.headers.get("content-type")?.startsWith("text/plain") &&
      path && /^[A-Za-z0-9_-]{1,512}$/.test(resourceId) && await check.text() === "404 Not Found") {
    const result = await cloudFetchAsOrgOwner(organizationId, path + resourceId, { method: "GET", signal }, identity);
    if (result?.status === 200) {
      const payload = await readCloudJson<{ id?: string; data?: { id?: string } }>(result);
      const id = resourceType === "server" ? payload?.id : payload?.data?.id;
      return id === resourceId ? "allowed" : "denied";
    }
    return rejectCloudCheck(result);
  }
  return rejectCloudCheck(check);
}

async function rejectCloudCheck(response: Response | null): Promise<"unavailable" | "denied"> {
  if (response && !response.bodyUsed) await response.body?.cancel();
  return !response || response.status >= 500 || response.status === 429 ? "unavailable" : "denied";
}
