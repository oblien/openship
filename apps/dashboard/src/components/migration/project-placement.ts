import type { DeployTarget } from "@repo/core";

/** Placement needs a live Docker host. The API checks the workload and both hosts again. */
export function canPlaceProject(project: {
  deployTarget?: DeployTarget;
  serverId?: string | null;
  activeDeploymentId?: string | null;
  appTemplateId?: string | null;
  runtimeMode?: string | null;
}): project is typeof project & { serverId: string; activeDeploymentId: string } {
  return (project.deployTarget === "server" || project.deployTarget === "cloud") &&
    !!project.serverId && !!project.activeDeploymentId &&
    project.runtimeMode !== "bare" && project.appTemplateId !== "openship";
}
