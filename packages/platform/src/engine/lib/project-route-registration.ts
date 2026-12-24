import type { RouteConfig, RoutingProvider } from "@repo/adapters";
import { repos, type Project } from "@repo/db";
import { resolveProjectRouteProtection, withRouteProtectionLock } from "./route-protection";
import { AppError, resolveProjectEdgePages } from "@repo/core";

/** Project-owned routes apply saved policies on deploy, retry, and live edits. */
export async function registerProjectRoute(
  project: Pick<Project, "id">,
  routing: Pick<RoutingProvider, "registerRoute">,
  route: RouteConfig,
): Promise<void> {
  await withRouteProtectionLock(project.id, async () => {
    // Deployment callers may already hold host-port ownership. Keep the policy
    // lock inside that scope instead of acquiring the outer runtime lock here.
    const current = await repos.project.findById(project.id);
    if (!current || current.deletionInProgress)
      throw new AppError(
        "Project cleanup is pending; its route was not published.",
        409,
        "PROJECT_DELETION_PENDING",
      );
    const { routeOptions, onApplied } = await resolveProjectRouteProtection(
      project.id,
      route.domain,
    );
    await routing.registerRoute({
      ...route,
      ...routeOptions,
      edgePages: resolveProjectEdgePages(current.routingConfig?.edgePages, route.domain),
    });
    await onApplied?.();
  });
}

/** Adapt project registration to consumers that only need to publish routes. */
export function createProjectRouteRegistrar(
  project: Pick<Project, "id">,
  routing?: Pick<RoutingProvider, "registerRoute">,
  onRegistered?: (hostname: string) => void,
): Pick<RoutingProvider, "registerRoute"> | undefined {
  if (!routing) return undefined;
  return {
    async registerRoute(route) {
      await registerProjectRoute(project, routing, route);
      // The pipeline can skip routing without a warning when no target resolved.
      onRegistered?.(route.domain);
    },
  };
}
