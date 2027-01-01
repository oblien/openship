import { CloudInfraProvider, cloudDockerProjectPaths } from "@repo/adapters";
import { AppError } from "@repo/core";
import { repos } from "@repo/db";
import { env } from "../config/env";
import { createRemoteCloudAdmin } from "./cloud/admin-proxy";
import { getNamespaceClient } from "./openship-cloud";
import { createTenantCloudAdmin } from "./cloud-tenant-admin";
import { createProvisionLock } from "./provision-lock";

export interface CloudRouteProject {
  id: string;
  organizationId: string;
  workspaceId?: string | null;
  activeDeploymentId: string | null;
}
async function tenantClient(organizationId: string, workspaceId?: string | null) {
  const { client, namespace } = await getNamespaceClient(organizationId, workspaceId ?? null);
  const adminProxy = env.CLOUD_MODE ? createTenantCloudAdmin(organizationId, namespace, workspaceId ?? null) : createRemoteCloudAdmin(organizationId, workspaceId ?? undefined);
  return { client, namespace, adminProxy };
}

/** Remove only this project's route anchor; the subscribed server is retained. */
export async function removeCloudProjectRoute(project: CloudRouteProject, input: { hostname: string; isCustomDomain: boolean }): Promise<boolean> {
  const binding = await repos.cloudDockerWorkspace.find(project.id, project.organizationId);
  if (!binding?.workspaceId) return false;
  const { client, namespace, adminProxy } = await tenantClient(project.organizationId, project.workspaceId);
  if (binding.namespace !== namespace) throw new Error("Cloud workspace namespace changed");
  await new CloudInfraProvider(client, { namespace, adminProxy, workspaceId: binding?.workspaceId ?? undefined,
    routeRoot: cloudDockerProjectPaths(project.id).routes,
    lock: createProvisionLock(`cloud:server:${binding.workspaceId}`),
  }).removeRoute(input.hostname);
  return true;
}

async function cloudProjectRouteReader(project: CloudRouteProject, workspaceId: string) {
  const binding = await repos.cloudDockerWorkspace.find({ ownerWorkspaceId: workspaceId }, project.organizationId);
  if (!binding?.workspaceId) return;
  const { client, namespace, adminProxy } = await tenantClient(project.organizationId, workspaceId);
  if (binding.namespace !== namespace) throw new Error("Cloud workspace namespace changed");
  return new CloudInfraProvider(client, {
    namespace, adminProxy, workspaceId: binding.workspaceId, routeRoot: cloudDockerProjectPaths(project.id).routes,
  });
}

/** Provider receipts, not draft domain rows, prove ownership of an existing hostname. */
export async function listCloudProjectRouteHostnames(project: CloudRouteProject): Promise<string[]> {
  if (!project.workspaceId) return [];
  const reader = await cloudProjectRouteReader(project, project.workspaceId);
  return reader ? reader.listProjectRouteHostnames() : [];
}

export async function inspectCloudProjectHostname(project: CloudRouteProject, workspaceId: string, hostname: string) {
  const reader = await cloudProjectRouteReader(project, workspaceId);
  try {
    return await reader?.verifyCert(hostname);
  } catch (error) {
    if (error instanceof AppError && error.code === "CLOUD_DOMAIN_NOT_CONNECTED") return undefined;
    throw error;
  }
}
