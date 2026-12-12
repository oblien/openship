import {
  AppError,
  CLOUD_ACCOUNTS,
  computeProviderForCredential,
  isVmProvider,
  usesVmAuthorization,
  vmPowerActions,
  type VmPowerAction,
} from "@repo/core";
import { releasePricingAdapters } from "@repo/adapters/compute";
import { cloudWorkspaceStatus } from "@repo/adapters";
import { connectedOblienVmGrant } from "../../lib/connected-oblien-vm";
import { authorization } from "../../lib/authorization";
import { readableProjects } from "../../lib/authorized-projects";
import type { ProviderResource, ProviderOperations } from "@repo/contracts";
import {
  isOrganizationAdmin,
  requireOrganizationAdmin,
} from "../../lib/organization-authorization";
import { audit, operationAuditContext } from "../../lib/audit-emitter";
import type { ExecutionContext } from "../../../context";
import { repos } from "@repo/db";
import type { ProviderDependencies } from "../../../providers";
import { readableServers } from "../system/server-access";
import { attachedProviderAccount } from "../system/server-view";
import { computeOperations } from "./destinations";

async function connectedVmPower(
  ctx: ExecutionContext,
  input: { credentialId: string; vmId: string; power?: VmPowerAction },
) {
  await requireOrganizationAdmin(ctx);
  const { connection, canPower } = await connectedOblienVmGrant(
    ctx.organizationId,
    input.credentialId,
    input.vmId,
  );
  const observe = async () => {
    const state = cloudWorkspaceStatus(await connection.inspect());
    return { state, actions: canPower ? vmPowerActions("oblien", state) : [] };
  };
  try {
    const action = input.power;
    if (!action) return await observe();
    if (!canPower)
      throw new AppError("Reconnect with VM power access in Oblien.", 403, "OBLIEN_POWER_CONSENT");
    return await connection.runExclusive(async () => {
      await requireOrganizationAdmin(ctx);
      const current = await observe();
      if (current.state === (action === "start" ? "running" : "stopped")) return current;
      if (!current.actions.includes(action))
        throw new AppError("Wait for the current VM operation to finish.", 409);
      const result = await connection.workspace()[action]();
      if (!result.success)
        throw new AppError(
          "Oblien did not accept the VM power change. Check the VM and retry.",
          409,
          "OBLIEN_POWER_REJECTED",
        );
      audit.recordAsync(operationAuditContext(ctx), {
        eventType: "server:admin",
        resourceType: "server",
        resourceId: input.vmId,
        after: { provider: "oblien", operation: action, credentialId: input.credentialId },
      });
      return observe();
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      "Oblien could not confirm the VM state. Refresh the VM and check the connection’s permissions.",
      502,
      "OBLIEN_POWER_UNCONFIRMED",
    );
  } finally {
    await connection.dispose();
  }
}

async function listProviderAttachments(
  ctx: ExecutionContext,
  filter: Parameters<ProviderOperations["listProviderAttachments"]>[0],
) {
  const rows = await readableServers(
    ctx,
    await repos.server.listProviderAttachments(ctx.organizationId),
  );
  return rows.flatMap((server) => {
    const binding = attachedProviderAccount(server);
    if (
      !binding ||
      (filter?.provider && binding.provider !== filter.provider) ||
      (filter?.credentialId && binding.credentialId !== filter.credentialId)
    )
      return [];
    return [{ id: server.id, name: server.name || server.sshHost || server.id, ...binding }];
  });
}

export const providerDependencies: ProviderDependencies = {
  ...computeOperations,
  async releasePricing(_ctx, { provider, kind, region }) {
    const quote = releasePricingAdapters[provider];
    if (!quote) throw new AppError("Release estimates are unavailable for this provider.", 422);
    return quote(region, kind);
  },
  getConnectedVmPower: (ctx, { credentialId, vmId }) =>
    connectedVmPower(ctx, { credentialId, vmId }),
  setConnectedVmPower: connectedVmPower,
  listProviderAttachments,
  async listProviderResources(ctx, filter) {
    const { provider, credentialId } = filter;
    const account = CLOUD_ACCOUNTS[provider];
    const compute = computeProviderForCredential(account.credential);
    const scope = { ...ctx, scopeMode: "fixed" as const };
    const canReadCompute =
      compute &&
      (await isOrganizationAdmin(ctx)) &&
      (await authorization.checkPermissionOnResource(scope, {
        resourceType: "server",
        resourceId: "*",
        action: "admin",
      }));
    const [machines, servers, projects, grants, destinations] = await Promise.all([
      canReadCompute
        ? computeOperations.listComputeDestinations(ctx, { provider: compute, credentialId })
        : [],
      isVmProvider(provider)
        ? listProviderAttachments(ctx, filter)
        : [],
      "hosting" in account
        ? repos.project.listHostedBindings(ctx.organizationId, account.credential, credentialId)
        : [],
      usesVmAuthorization(provider)
        ? repos.credential.listActiveByProvider(ctx.organizationId, account.credential)
        : [],
      "backup" in account
        ? repos.backupDestination.managedBindings(ctx.organizationId, credentialId)
        : [],
    ]);
    const resources: ProviderResource[] = [];
    const managedServers = new Set<string>();
    for (const machine of machines) {
      if (!machine.credentialId || machine.state === "deleted") continue;
      if (machine.serverId) managedServers.add(machine.serverId);
      resources.push({
        kind: "compute",
        id: machine.id,
        name: machine.name,
        provider: machine.provider,
        credentialId: machine.credentialId,
        region: machine.region,
        state: machine.state,
        error: machine.error,
      });
    }
    for (const server of servers) {
      if (!managedServers.has(server.id)) resources.push({ kind: "server", ...server });
    }
    for (const project of await readableProjects(scope, projects)) {
      if (!project.destination) continue;
      resources.push({
        kind: "project",
        id: project.id,
        name: project.name,
        provider,
        hosting: project.destination.kind,
        credentialId: project.destination.credentialId,
        region: "region" in project.destination ? project.destination.region : "global",
      });
    }
    for (const destination of destinations) {
      const { id, name, credentialId, bucket, region } = destination;
      if (destination.provider !== provider || !credentialId || !bucket || !region) continue;
      if (await authorization.checkPermissionOnResource(scope, {
        resourceType: "backup_destination", resourceId: id, action: "read",
      })) resources.push({ kind: "backup", id, name, provider, credentialId, bucket, region });
    }
    for (const grant of grants) {
      const vmId = grant.publicFields?.vmId;
      if (
        !vmId ||
        (credentialId && grant.id !== credentialId) ||
        servers.some((server) => server.credentialId === grant.id)
      )
        continue;
      resources.push({
        kind: "authorized-vm",
        provider,
        credentialId: grant.id,
        id: vmId,
        name: grant.publicFields?.vmName || grant.name,
      });
    }
    return resources;
  },
};
