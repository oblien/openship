import { AppError, NotFoundError } from "@repo/core";
import type { SshServerInput, UpdateServerInput } from "@repo/contracts";
import { repos, type Server } from "@repo/db";
import type { ExecutionContext } from "../../../context";
import { env } from "../../config";
import { audit, operationAuditContext } from "../../lib/audit-emitter";
import { authorization } from "../../lib/authorization";
import { encryptSecretField } from "../../lib/credential-encryption";
import { verifyCustomerSshConnection } from "../../lib/customer-ssh";
import {
  isOrganizationAdmin,
  requireOrganizationAdmin,
} from "../../lib/organization-authorization";
import { invalidateRemovedServer } from "../../lib/server-cache";
import { withServerInventoryLock } from "../../lib/server-inventory-lock";
import { sshManager, type SshSettingsInput } from "../../lib/ssh-manager";
import { inspectBuildServer } from "./build-server-probe";
import { assertSelfHosted, readableServers } from "./server-access";
import { withServerProvisioning } from "./server-provisioning";
import { serializeServer } from "./server-view";

const permission = (resourceId: string, action: "read" | "write" | "admin") =>
  ({ resourceType: "server", resourceId, action }) as const;

async function admin(ctx: ExecutionContext, id: string) {
  assertSelfHosted();
  await requireOrganizationAdmin(ctx);
  await authorization.authorize({ ...ctx, scopeMode: "fixed" }, permission(id, "admin"));
}

/** Explicit only. A read grant allows inspection, write allows build use, neither changes trust. */
export function requireBuildServer(ctx: ExecutionContext, id: string) {
  return resolveBuildServer(ctx, id, "write");
}

async function resolveBuildServer(
  ctx: ExecutionContext,
  id: string,
  action: "read" | "write",
) {
  assertSelfHosted();
  if (!id?.trim() || id === "*") throw new NotFoundError("Server");
  await authorization.authorize({ ...ctx, scopeMode: "fixed" }, permission(id, action));
  const row = await repos.server.getInOrganization(id, ctx.organizationId, true);
  if (
    !row ||
    row.organizationId !== ctx.organizationId ||
    row.purpose !== "build_only" ||
    row.workspaceId ||
    row.isLocal ||
    row.sourceMachine ||
    row.oblienCredentialId ||
    row.mailInstallerBinding ||
    !row.sshHost ||
    !row.sshHostKey ||
    row.sshTransport !== "direct" ||
    row.sshJumpHost ||
    row.sshArgs ||
    row.sshKeyPath
  )
    throw new NotFoundError("Server");
  return { ...row, sshHostKey: row.sshHostKey, sshHost: row.sshHost, purpose: row.purpose };
}

export async function buildServers(ctx: ExecutionContext) {
  if (env.CLOUD_MODE) return { servers: [], canRegister: false };
  const owner = await isOrganizationAdmin(ctx);
  const rows = await readableServers(ctx, await repos.server.listBuildServers(ctx.organizationId));
  const servers = await Promise.all(
    rows.map(async (row) => ({
      server: serializeServer(row)!,
      canUse: await authorization.checkPermissionOnResource(ctx, permission(row.id, "write")),
      canManage:
        owner && (await authorization.checkPermissionOnResource(ctx, permission(row.id, "admin"))),
    })),
  );
  return {
    servers,
    canRegister:
      owner && (await authorization.checkPermissionOnResource(ctx, permission("*", "admin"))),
  };
}

export async function buildServerStatus(ctx: ExecutionContext, id: string) {
  return (await inspectBuildServer(await resolveBuildServer(ctx, id, "read"))).status;
}

async function verifyIdle(input: SshSettingsInput, expectedKey?: string) {
  const { settings, hostKey } = await verifyCustomerSshConnection(
    input,
    "build_only",
    expectedKey,
  ).catch(() => {
    throw new AppError(
      "Verify the remote address, SSH credentials and host identity.",
      400,
      "INVALID_BUILD_SERVER",
    );
  });
  const { idle } = await inspectBuildServer({ ...settings, sshHostKey: hostKey }, true);
  if (!idle)
    throw new AppError("Could not verify an idle Linux Docker host.", 409, "BUILD_SERVER_BUSY");
  return { settings, hostKey };
}

export async function registerBuildServer(ctx: ExecutionContext, input: SshServerInput) {
  await admin(ctx, "*");
  if (input.sourceMachine)
    throw new AppError("Choose a remote SSH host.", 400, "INVALID_BUILD_SERVER");
  const { settings, hostKey } = await verifyIdle(input, input.sshHostFingerprint);
  return withServerInventoryLock(ctx.organizationId, async () => {
    await admin(ctx, "*");
    const row = await repos.server.registerBuildServer(
      {
        ...settings,
        organizationId: ctx.organizationId,
        name: input.name?.trim() || null,
        sshHostKey: hostKey,
        sshPassword: encryptSecretField(settings.sshPassword),
        sshPrivateKey: encryptSecretField(settings.sshPrivateKey),
        sshKeyPassphrase: encryptSecretField(settings.sshKeyPassphrase),
      },
      ctx.userId,
    );
    audit.recordAsync(operationAuditContext(ctx), {
      eventType: "server.added",
      resourceType: "server",
      resourceId: row.id,
      after: { purpose: row.purpose },
    });
    return serializeServer(row)!;
  });
}

async function assertUnused(id: string) {
  if (sshManager.isBusy(id) || (await repos.dockerMigrationRun.findActiveForServer(id)).length)
    throw new AppError("Finish active work on this server first.", 409, "BUILD_SERVER_BUSY");
}

export async function designateBuildServer(ctx: ExecutionContext, id: string) {
  await admin(ctx, id);
  return withServerInventoryLock(ctx.organizationId, () =>
    withServerProvisioning(ctx, id, async (row) => {
      if (
        row.isLocal ||
        row.sourceMachine ||
        row.mailInstallerBinding ||
        row.oblienCredentialId ||
        (row.sshPassword && row.sshPrivateKey)
      )
        throw new AppError("Choose a remote SSH host.", 400, "INVALID_BUILD_SERVER");
      await assertUnused(id);
      const { settings, hostKey } = await verifyIdle(row, row.sshHostKey ?? undefined);
      await admin(ctx, id);
      await assertUnused(id);
      const updated = await repos.server.designateBuildServer(row, ctx.userId, hostKey, settings);
      await invalidateRemovedServer(ctx.organizationId, id);
      audit.recordAsync(operationAuditContext(ctx), {
        eventType: "server:write",
        resourceType: "server",
        resourceId: id,
        before: { purpose: row.purpose },
        after: { purpose: updated.purpose },
      });
      return serializeServer(updated)!;
    }),
  );
}

export async function updateBuildBudget(
  ctx: ExecutionContext,
  id: string,
  body: UpdateServerInput,
) {
  await admin(ctx, id);
  const bytes = body.buildCacheBudgetBytes;
  if (bytes === undefined || Object.keys(body).length !== 1)
    throw new AppError(
      "Only the cache budget can be changed on a build server.",
      400,
      "INVALID_BUILD_SERVER",
    );
  const row = await repos.server.updateBuildBudget(id, ctx.organizationId, ctx.userId, bytes);
  audit.recordAsync(operationAuditContext(ctx), {
    eventType: "server:write",
    resourceType: "server",
    resourceId: id,
    after: { buildCacheBudgetBytes: bytes },
  });
  return serializeServer(row)!;
}

/** Caller holds the inventory lock. Removal is record-only, even for an offline host. */
export async function removeBuildServer(ctx: ExecutionContext, row: Server, destroy?: boolean) {
  await admin(ctx, row.id);
  if (destroy)
    throw new AppError("Build servers can only be disconnected.", 400, "INVALID_BUILD_SERVER");
  await assertUnused(row.id);
  await repos.server.removeBuildServer(row, ctx.userId);
  await invalidateRemovedServer(ctx.organizationId, row.id);
  audit.recordAsync(operationAuditContext(ctx), {
    eventType: "server.removed",
    resourceType: "server",
    resourceId: row.id,
    before: { purpose: row.purpose },
  });
  return { ok: true, serverRemoved: true, destroyOnSource: false, workloads: [], removed: 0 };
}
