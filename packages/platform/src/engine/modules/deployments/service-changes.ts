import { createHash } from "node:crypto";
import { hasRelativeVolumeMounts, isFullCommitSha, normalizeRepoPath } from "@repo/core";
import { reportCaughtError } from "@repo/core/diagnostics";
import type { Project, Service } from "@repo/db";
import { classifyChangedFiles, routeServicesByChanges } from "../git/changed-files";
import type { GitRepository } from "../git/types";
import { sharedContextUsesChanges } from "./compose/build-inputs";
import {
  composeBuildDirectory,
  composeCouldHaveChanged,
  resolveComposeBuildContext,
} from "./compose/path";

type RoutingService = Pick<
  Service,
  "enabled" | "id" | "kind" | "name" | "build" | "dockerfile" | "image" | "rootDirectory"
> &
  Partial<Pick<Service, "volumes">>;
type RoutingProject = Pick<Project, "rootDirectory" | "composePath" | "monorepoSharedPaths">;

export function isRoutableService(service: RoutingService) {
  return service.enabled && (service.kind === "compose" || service.kind === "monorepo");
}

type ChangeRoute =
  | { mode: "all" }
  | { mode: "skip" }
  | { mode: "services"; serviceIds: string[]; builds: string[]; revision?: string };

/** One decision for the commit banner, deployment admission and provider pushes.
 * A revision is an optimistic precondition, never authority to pick service IDs. */
export async function routeProjectChanges(
  project: RoutingProject,
  services: RoutingService[],
  repository: Pick<GitRepository, "file">,
  base: string,
  head: string,
  files: string[],
): Promise<ChangeRoute> {
  // File-specific Compose paths can name arbitrary YAML files. A folder
  // points at a standard Compose filename, not every file under that folder.
  const declaredFile = /\.ya?ml$/i.test(project.composePath?.trim() ?? "")
    ? project.composePath
    : null;
  if (
    !files.length ||
    files.some((file) => !file || normalizeRepoPath(file) !== file) ||
    classifyChangedFiles(files, {
      isMonorepo: true,
      monorepoSharedPaths: project.monorepoSharedPaths,
    }).forceAll ||
    composeCouldHaveChanged(declaredFile, files)
  )
    return { mode: "all" };

  const external: string[] = [];
  const sources: Array<{ service: RoutingService; id: string; rootDirectory: string }> = [];
  try {
    for (const service of services.filter(isRoutableService)) {
      // Bind-mounted repository files can affect a service outside its build context.
      if (hasRelativeVolumeMounts(service.volumes)) return { mode: "all" };
      if (service.image && !service.build) {
        // Include these for the deploy-time image, resource and env checks.
        // They must never make an unrelated file count as a source change.
        external.push(service.id);
        continue;
      }
      const rootDirectory =
        service.build != null
          ? resolveComposeBuildContext(composeBuildDirectory(project), service.build)
          : (service.rootDirectory ?? project.rootDirectory ?? "");
      sources.push({ service, id: service.id, rootDirectory });
    }
  } catch (error) {
    reportCaughtError(error, "platform/engine/modules/deployments/service-changes");
    return { mode: "all" }; // let normal build validation report invalid contexts
  }
  const route = routeServicesByChanges(sources, files);
  if (route.mode !== "services") return route;

  const matched = new Set(route.serviceIds);
  const candidates = sources.filter(({ id }) => matched.has(id));
  // Only overlapping contexts need provider reads. Bound both fan-out and time
  // and read the pinned Dockerfile via the caller's authorized Git connection.
  const inspect = candidates.length > 1 && candidates.length <= 8 && isFullCommitSha(head);
  const signal = inspect ? AbortSignal.timeout(2_000) : undefined;
  const affected = await Promise.all(
    candidates.map(async ({ rootDirectory, service }) => {
      if (!signal || rootDirectory || !service.build || !service.dockerfile) return true;
      return sharedContextUsesChanges(repository, head, service.dockerfile, files, signal);
    }),
  );
  const builds = candidates.filter((_, index) => affected[index]);
  if (!builds.length) return { mode: "skip" };
  const buildIds = builds.map(({ id }) => id);
  const revision =
    builds.length < sources.length
      ? createHash("sha256")
          .update(JSON.stringify([base, head, [...buildIds].sort(), [...external].sort()]))
          .digest("hex")
      : undefined;
  return {
    mode: "services",
    serviceIds: [...buildIds, ...external],
    builds: builds.map(({ service }) => service.name),
    revision,
  };
}
