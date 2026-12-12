import { AppError } from "@repo/core";
import { repos } from "@repo/db";
import { isOblienConfigured } from "./platform-mode";

/** Local installations manage their own inventory. A hosted controller can only manage tenant-provisioned VMs as cluster hosts. */
export async function hostedClusterHosts(
  organizationId: string,
  serverIds?: string[],
): Promise<string[] | null> {
  if (!isOblienConfigured()) return null;
  return repos.computeDestination.clusterHosts(organizationId, serverIds);
}

export async function assertClusterManagementAvailable(
  organizationId: string,
  serverIds?: string[],
) {
  const allowed = await hostedClusterHosts(organizationId, serverIds);
  if (allowed && (!allowed.length || serverIds?.some((id) => !allowed.includes(id))))
    throw new AppError(
      "Clusters require ready AWS or Azure destinations owned by this organization.",
      404,
      "CAPABILITY_UNAVAILABLE",
    );
}
