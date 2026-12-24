import {
  AppError,
  projectDomainCapabilities,
  normalizeProjectEdgePages,
  resolveProjectEdgePages,
  type DeployTarget,
  type RoutingConfig,
} from "@repo/core";
import { repos, type Project } from "@repo/db";
import { assertRouteProtectionTarget } from "../../lib/route-protection";
import { isDeepStrictEqual } from "node:util";
import { resolveProjectDeployTarget } from "./project-deploy-target";

/** Check the existing edge settings before admitting a deployment or moving its data. */
export async function assertProjectRoutingTarget(
  project: Pick<Project, "id" | "routingConfig" | "awsRelease" | "cloudflareRelease" | "workspaceId" | "clusterId">,
  target: DeployTarget | null | undefined,
) {
  if (projectDomainCapabilities({ deployTarget: target }).selfHostedEdge) return;
  await assertRouteProtectionTarget(project, target);
  assertProjectEdgePagesTarget(project, target);
  // An unchanged managed deployment cannot opt into operator routing. Only
  // inspect domain ownership when leaving a self-hosted edge.
  if (projectDomainCapabilities(project).selfHostedEdge && await repos.domain.hasOperatorManagedOrigin(project.id)) {
    throw new AppError(
      "Return operator-managed routes to OpenShip in Domains & Routes before moving this project.",
      409,
      "OPERATOR_ORIGIN_UNSUPPORTED",
    );
  }
}

/** Refuse a move before provisioning a destination that cannot enforce these pages. */
export function assertProjectEdgePagesTarget(
  project: Pick<Project, "routingConfig">,
  target: DeployTarget | null | undefined,
) {
  if (projectDomainCapabilities({ deployTarget: target }).selfHostedEdge) return;
  const pages = project.routingConfig?.edgePages;
  if (
    resolveProjectEdgePages(pages, "") ||
    Object.keys(pages?.hosts ?? {}).some((host) => resolveProjectEdgePages(pages, host))
  )
    throw new AppError(
      "This project uses maintenance or custom error pages. Remove their assignments before moving it to a destination without a self-hosted edge.",
      409,
      "EDGE_PAGES_UNSUPPORTED",
    );
}

function unsupportedRouting(): AppError {
  return new AppError("The hosting provider owns routing for this release.", 409, "PROJECT_ROUTING_UNSUPPORTED");
}

export function assertDestinationRoutingCapabilities(
  routing: RoutingConfig | null | undefined,
  destination: Parameters<typeof projectDomainCapabilities>[0],
): void {
  if (!routing || !Object.keys(routing).length) return;
  const capabilities = projectDomainCapabilities(destination);
  if (!capabilities.routing) throw unsupportedRouting();
  if (routing?.edgePages) {
    routing.edgePages = normalizeProjectEdgePages(routing.edgePages);
    if (!capabilities.selfHostedEdge)
      throw new AppError(
        "Custom edge pages require a self-hosted edge.",
        400,
        "EDGE_PAGES_UNSUPPORTED",
      );
  }
  if (!capabilities.selfHostedEdge && routing.proxy && Object.keys(routing.proxy).length > 0) {
    throw new AppError(
      "Proxy settings require a self-hosted edge. Remove routingConfig.proxy to save the routing rules.",
      400,
      destination.workspaceId || destination.deployTarget === "cloud" ? "CLOUD_PROXY_SETTINGS_UNSUPPORTED" : "EDGE_PROXY_SETTINGS_UNSUPPORTED",
    );
  }
}

/** Reject changed unsupported settings, without blocking legacy config carry-forward. */
export async function assertProjectRoutingCapabilities(
  project: Project,
  routing: RoutingConfig | null | undefined,
): Promise<void> {
  if (!projectDomainCapabilities(project).routing && routing && Object.keys(routing).length && !isDeepStrictEqual(routing, project.routingConfig))
    throw unsupportedRouting();
  if (routing?.edgePages) {
    routing.edgePages = normalizeProjectEdgePages(routing.edgePages);
    if (!isDeepStrictEqual(routing.edgePages, project.routingConfig?.edgePages ?? {}))
      throw new AppError(
        "Save maintenance and custom pages through the project's edge-pages settings.",
        409,
        "EDGE_PAGES_DEDICATED_UPDATE_REQUIRED",
      );
    const { deployTarget } = await resolveProjectDeployTarget(project);
    if (!projectDomainCapabilities({ ...project, deployTarget }).selfHostedEdge)
      throw new AppError(
        "Custom edge pages require a self-hosted edge.",
        400,
        "EDGE_PAGES_UNSUPPORTED",
      );
  }
  if (!routing?.proxy || Object.keys(routing.proxy).length === 0) return;
  if (isDeepStrictEqual(routing.proxy, project.routingConfig?.proxy)) return;
  const { deployTarget } = await resolveProjectDeployTarget(project);
  assertDestinationRoutingCapabilities(routing, { ...project, deployTarget });
}
