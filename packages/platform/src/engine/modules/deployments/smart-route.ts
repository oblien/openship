import { AppError, compareCommitSha } from "@repo/core";
import { reportCaughtError } from "@repo/core/diagnostics";
import { repos, type Project } from "@repo/db";
import type { ExecutionContext as RequestContext } from "@repo/platform";
import { findActiveDeployment } from "../../lib/active-deployment";
import { projectRepository } from "../git/provider";
import type { GitRepository } from "../git/types";
import { resolveProjectChangeImpact } from "../git/project-change-impact";
import { routeProjectChanges } from "./service-changes";

/** Preview, admission and provider pushes share one decision for a complete live diff. */
export async function planCommitChanges(
  ctx: RequestContext,
  project: Project,
  repository: GitRepository,
  base: string,
  head: string,
  files: string[],
) {
  const services = (await repos.service.listByProject(project.id)).filter(
    (s) => s.enabled && (s.kind === "compose" || s.kind === "monorepo"),
  );
  const impact = await resolveProjectChangeImpact(ctx, project, files, head, services);
  if (!impact.affected) return { impact, route: { mode: "skip" as const } };
  // Global inputs, workspace dependencies and uncertain analysis must never
  // be downgraded to a partial build (or a skip) by service path matching.
  const route = impact.servicePaths
    ? await routeProjectChanges(project, services, repository, base, head, impact.servicePaths)
    : { mode: "all" as const };
  // A single app already builds in full. Keep normal webhook deduplication.
  if (route.mode === "all") return { impact, route: { ...route, forceAll: services.length > 0 } };
  return { impact, route };
}

export async function compareForRouting(repository: Pick<GitRepository, "compare">, base: string, head: string) {
  const diff = await repository.compare(base, head).catch((error) => {
    reportCaughtError(error, "platform/engine/modules/deployments/smart-route");
    return null;
  });
  return diff && !diff.truncated ? [...new Set(diff.files)] : null;
}

/**
 * Ordinary redeploys fall back to rebuilding everything if the diff is
 * unavailable or no service matched. A scoped Update must never silently
 * broaden to a full rebuild. Recompute its scope against the live deployment
 * even after Compose review, and reject a stale preview before queueing.
 */
export async function resolveSmartRoute(
  ctx: RequestContext,
  project: Project,
  opts: {
    smartRoute?: boolean;
    updateRevision?: string;
    forceAll?: boolean;
    serviceIds?: string[];
    isReuse?: boolean;
    commitSha?: string;
  },
): Promise<{ forceAll: boolean; serviceIds?: string[]; changedPaths?: string[] }> {
  if (!opts.smartRoute || opts.forceAll || opts.serviceIds?.length || opts.isReuse) {
    if (opts.updateRevision) {
      throw new AppError("A scoped update requires smart routing without an explicit target.", 400);
    }
    return { forceAll: opts.forceAll ?? false, serviceIds: opts.serviceIds };
  }

  const head = opts.commitSha;
  // A rollback, a partial success or a preview can leave the latest successful
  // build on the branch different from the one actually serving this project.
  const base = (await findActiveDeployment(project))?.commitSha;
  let changedPaths: string[] | undefined;
  if (
    base &&
    head &&
    compareCommitSha(head, base) === "different" &&
    project.gitOwner &&
    project.gitRepo
  ) {
    const repository = projectRepository(ctx, project);
    changedPaths = (await compareForRouting(repository, base, head)) ?? undefined;
    if (changedPaths) {
      const { route } = await planCommitChanges(ctx, project, repository, base, head, changedPaths);
      if (
        route.mode === "services" &&
        (!opts.updateRevision || opts.updateRevision === route.revision)
      ) {
        return { forceAll: false, serviceIds: route.serviceIds, changedPaths };
      }
    }
  }
  if (opts.updateRevision) {
    throw new AppError(
      "The update scope changed. Refresh the deployment list and review the changes again.",
      409,
      "UPDATE_SCOPE_CHANGED",
    );
  }
  return { forceAll: true, changedPaths };
}
