import { db, repos, type Project } from "@repo/db";
import { deploymentBelongsToProject } from "@repo/core";
import { reportCaughtError } from "@repo/core/diagnostics";
import { publishBucket, publishOwners, publishRoot, reclaimPublishes, retirePublishBucket } from "../../../publish-store";
import { withProjectStateLock } from "../../lib/project-runtime-lock";
import { retainedArtifacts } from "./retained-artifacts";
import type { DeploymentConfigSnapshot } from "./build.service";

/** Under the project retention lock, after artifact pruning. A retained
 * retry or rollback and the active release can all share one input. */
export async function reclaimProjectPublishes(project: Project) {
  const root = publishRoot();
  if (!await publishBucket(root, project.id)) return;
  const candidates = await repos.deployment.listForRetention(project.id);
  if (candidates.some(row => !deploymentBelongsToProject(project, row))) return;
  const inventory = await retainedArtifacts(project, { listForRetention: async () => candidates });
  const live = await repos.deployment.listUnsettledByProject(project.id);
  const keep = [...inventory.retained, ...inventory.overflow, ...live];
  if (project.activeDeploymentId && !keep.some(row => row.id === project.activeDeploymentId)) return;
  if (keep.some(row => !deploymentBelongsToProject(project, row) || !row.meta)) return;
  await reclaimPublishes(root, project.id, keep.map(row => row.meta as DeploymentConfigSnapshot));
}

/** Teardown already owns the project lock. The daily sweep retries interrupted
 * teardown, including buckets omitted by the paginated live-project scan.
 * Check physical existence because normal project lookup hides soft deletes. */
export async function reclaimDeletedPublishes(projectId: string) {
  const root = publishRoot();
  if (!await publishBucket(root, projectId)) return;
  const project = await db.query.project.findFirst({
    columns: { id: true }, where: (p, { eq }) => eq(p.id, projectId),
  });
  if (project || await repos.deployment.findLatestByProject(projectId)) return;
  await retirePublishBucket(root, projectId);
}

export async function recoverDeletedPublishes() {
  for (const id of await publishOwners(publishRoot())) {
    try {
      await withProjectStateLock(id, () => reclaimDeletedPublishes(id));
    } catch (error) {
      reportCaughtError(error, "platform/publish-retention");
    }
  }
}
