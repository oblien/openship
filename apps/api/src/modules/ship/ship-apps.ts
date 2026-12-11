/**
 * ship-apps access for Ship writes. Every call runs as the caller: reads use
 * the caller's repository access, and publishing goes through the same
 * `git publish` operation (`publishChange`) with the caller's own GitHub
 * credentials, which opens a draft pull request. Openship never writes to the
 * cluster; Argo CD applies the change after the pull request is merged.
 */
import { AppError } from "@repo/core";
import type { ExecutionContext, OperationResult } from "@repo/platform";
import type { PublishedRepositoryChange } from "@repo/contracts";
import { getPlatformKernel } from "@repo/platform/engine/lib/platform";
import { gitRepository } from "@repo/platform/engine/modules/git/provider";
import { GitHubApiError } from "@repo/platform/engine/modules/github/github.error";

export interface ShipAppsLocation {
  owner: string;
  repo: string;
  branch: string;
  /** Directory holding <project>/<environment>/<service>/, e.g. "apps" or "ship/apps". */
  path: string;
}

export function shipValuesPath(location: ShipAppsLocation, project: string, environment: string, service: string) {
  return `${location.path}/${project}/${environment}/${service}/values.yaml`;
}

/** The branch head and one file at exactly that commit, so a patch never reverts a newer change. */
export async function readShipFile(
  ctx: ExecutionContext,
  location: ShipAppsLocation,
  file: string,
): Promise<{ baseSha: string; content: string; context: ExecutionContext }> {
  const repo = gitRepository(ctx, { provider: "github", namespace: location.owner, name: location.repo });
  await repo.assertAccess("read");
  const head = await repo.branch(location.branch);
  if (!head) throw new AppError(`ship-apps branch ${location.branch} not found`, 502, "SHIP_APPS_UNAVAILABLE");
  let result: OperationResult<{ content: string }>;
  try {
    result = await getPlatformKernel().git.getFile(ctx, {
      provider: "github",
      owner: location.owner,
      repo: location.repo,
      file,
      branch: head.sha,
    });
  } catch (error) {
    // GitHub answers a missing path with 404 (GitHubApiError, not an AppError).
    const status = error instanceof AppError ? error.statusCode : error instanceof GitHubApiError ? error.status : undefined;
    if (status === 404)
      throw new AppError(`${file} does not exist on ${location.branch}: no such Ship service`, 404, "SHIP_SERVICE_NOT_FOUND");
    throw error;
  }
  return { baseSha: head.sha, content: result.data.content, context: result.context };
}

export function publishShipChange(
  ctx: ExecutionContext,
  location: ShipAppsLocation,
  change: { requestId: string; baseSha: string; title: string; description: string; file: string; content: string },
): Promise<OperationResult<PublishedRepositoryChange>> {
  return getPlatformKernel().git.publishChange(ctx, {
    provider: "github",
    owner: location.owner,
    repo: location.repo,
    requestId: change.requestId,
    pullRequest: true,
    patch: {
      baseBranch: location.branch,
      baseSha: change.baseSha,
      title: change.title,
      description: change.description,
      files: [{ path: change.file, content: change.content }],
    },
  });
}
