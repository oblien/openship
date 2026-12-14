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
  if (
    allowed &&
    (!allowed.length || serverIds?.length === 0 || serverIds?.some((id) => !allowed.includes(id)))
  )
    throw new AppError(
      "Clusters require ready virtual machines managed by this organization.",
      404,
      "CAPABILITY_UNAVAILABLE",
    );
}

/** Project reads and saved changes can run without opening a cluster connection.
 * In Cloud the selected cluster must still belong to the eligible VM fleet. */
export async function assertProjectClusterAccess(
  organizationId: string,
  clusterId: string | null | undefined,
) {
  if (!isOblienConfigured()) return;
  if (clusterId == null) return assertClusterManagementAvailable(organizationId);
  const cluster = await repos.computeCluster.get(organizationId, clusterId);
  // Only an unbound project can use the general inventory check.
  await assertClusterManagementAvailable(organizationId, cluster?.serverIds ?? []);
}
