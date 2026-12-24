import { assertNoCloudBuildActivities } from "./cloud-build-activity.repo";
import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import {
  AppError,
  CLOUD_PROJECT_ACTIVITY_SCOPE_PREFIX,
  CLOUD_SERVICE_TERMINAL_SCOPE_PREFIX,
  cloudServiceTerminalId,
  generateId,
  isCloudTerminalActivity,
} from "@repo/core";
import { dedicatedVmNamespace } from "@repo/core/managed-mail";
import type { Database, DatabaseTransaction } from "../client";
import {
  cloudDockerWorkspace,
  managedMailService,
  cloudWorkspace,
  cloudServerDeletion,
  project,
  servers,
  service,
  serviceTerminalSessions,
  terminalSessions,
  dockerMigrationRun,
  type CloudWorkspaceOperation,
  type CloudWorkspaceActivity,
} from "../schema";
import { checkoutDraftFilter } from "./cloud-workspace-checkout-draft";
import { activeMigration } from "./docker-migration.repo";

export type CloudWorkspace = typeof cloudWorkspace.$inferSelect;

/** Call in the same transaction as project insertion. The workspace row serializes placements. */
export async function assertCloudWorkspacePlacement(
  tx: DatabaseTransaction,
  input: {
    id?: string;
    workspaceId?: string | null;
    organizationId: string;
    serverId?: string | null;
    clusterId?: string | null;
  },
) {
  const [server] = input.serverId ? await tx.select().from(servers)
    .where(and(eq(servers.id, input.serverId), eq(servers.organizationId, input.organizationId))) : [];
  const workspaceId = server?.workspaceId ?? input.workspaceId;
  if (!workspaceId) return;
  if (!server?.workspaceId || (input.workspaceId && input.workspaceId !== server.workspaceId) || input.clusterId)
    throw new AppError(
      "Cloud workspace conflicts with the project's execution target",
      400,
      "CLOUD_WORKSPACE_TARGET_CONFLICT",
    );
  const [owner] = await tx
    .select()
    .from(cloudWorkspace)
    .where(
      and(
        eq(cloudWorkspace.id, workspaceId),
        eq(cloudWorkspace.organizationId, input.organizationId),
      ),
    )
    .for("update");
  if (!owner || owner.deletionInProgress)
    throw new AppError("Cloud workspace is unavailable", 409, "CLOUD_WORKSPACE_UNAVAILABLE");
  if (input.id && owner.linkedProjects.some(link => link.projects.some(project => project.id === input.id)))
    throw new AppError("A project identity is already controlled by another installation on this server", 409, "CLOUD_PROJECT_IDENTITY_CONFLICT");
  if (owner.operation?.kind === "resize" && owner.operation.status !== "succeeded")
    throw new AppError(
      "Wait for the workspace resize before adding a project",
      409,
      "CLOUD_WORKSPACE_BUSY",
    );

}

async function updatedLinkedProjects(
  tx: DatabaseTransaction,
  row: CloudWorkspace,
  controllerId: string,
  projects: Array<{ id: string; name: string }>,
) {
  const links = row.linkedProjects.filter(link => link.controllerId !== controllerId);
  const local = await tx.select({ id: project.id }).from(project).where(eq(project.workspaceId, row.id));
  const claimed = new Set([...local.map(row => row.id), ...links.flatMap(link => link.projects.map(project => project.id))]);
  if (new Set(projects.map(project => project.id)).size !== projects.length || projects.some(project => claimed.has(project.id)))
    throw new AppError("A project identity is already controlled by another installation on this server", 409, "CLOUD_PROJECT_IDENTITY_CONFLICT");
  if (projects.length) links.push({ controllerId, projects });
  return links;
}

async function deleteWorkspaceRecords(tx: DatabaseTransaction, row: CloudWorkspace, operationId: string) {
  await assertNoCloudBuildActivities(tx, row.id);
  const [member] = await tx.select({ id: project.id }).from(project)
    .where(eq(project.workspaceId, row.id)).limit(1);
  if (member || row.linkedProjects.some(link => link.projects.length))
    throw new Error("Cloud workspace still contains projects");
  const owner = and(eq(servers.workspaceId, row.id), eq(servers.organizationId, row.organizationId));
  const [server] = await tx.select({ id: servers.id }).from(servers).where(owner);
  if (!server) throw new Error("Server deletion identity is missing");
  await tx.insert(cloudServerDeletion).values({
    serverId: server.id, workspaceId: row.id, organizationId: row.organizationId, operationId,
  });
  await tx.delete(servers).where(owner);
  await tx.delete(cloudWorkspace).where(eq(cloudWorkspace.id, row.id));
}

async function insertWorkspace(tx: DatabaseTransaction, input: Pick<CloudWorkspace, "organizationId" | "name"> & { id?: string; namespace?: string }) {
  const [workspace] = await tx.insert(cloudWorkspace).values({ ...input, id: input.id ?? generateId("cws") }).returning();
  await tx.insert(servers).values({
    organizationId: workspace!.organizationId, workspaceId: workspace!.id, name: workspace!.name,
    sshHost: null, sshPort: null, sshUser: null,
  });
  return workspace!;
}

export function createCloudWorkspaceRepo(db: Database) {
  return {
    /** Only this control plane may recover its own interrupted activities. */
    async listRecoverableLocalActivities(limit = 50, afterId?: string) {
      return db
        .select()
        .from(cloudWorkspace)
        .where(
          and(
            afterId === undefined ? undefined : gt(cloudWorkspace.id, afterId),
            sql`${cloudWorkspace.activity}->>'controllerId' = case when ${cloudWorkspace.remote} is null then 'saas' else 'installation:' || ${cloudWorkspace.id} end`,
            or(
              sql`${cloudWorkspace.activity}->>'scope' = 'terminal'`,
              sql`starts_with(${cloudWorkspace.activity}->>'scope', ${CLOUD_SERVICE_TERMINAL_SCOPE_PREFIX})
                and length(${cloudWorkspace.activity}->>'scope') > ${CLOUD_SERVICE_TERMINAL_SCOPE_PREFIX.length}`,
              and(
                isNull(cloudWorkspace.remote),
                sql`starts_with(${cloudWorkspace.activity}->>'scope', ${CLOUD_PROJECT_ACTIVITY_SCOPE_PREFIX})`,
                sql`jsonb_typeof(${cloudWorkspace.activity}->'commands') = 'array'`,
              ),
            ),
          ),
        )
        .orderBy(asc(cloudWorkspace.id))
        .limit(limit);
    },
    /** Runtime exit has already been proved under this workspace's advisory
     * lock. Finalize the matching audit rows in the same transaction. */
    async finishTerminalRecovery(id: string, organizationId: string, activityId: string) {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(cloudWorkspace)
          .where(and(eq(cloudWorkspace.id, id), eq(cloudWorkspace.organizationId, organizationId)))
          .for("update");
        if (
          !row ||
          row.activity?.id !== activityId ||
          row.activity.controllerId !== (row.remote ? `installation:${row.id}` : "saas") ||
          !isCloudTerminalActivity(row.activity.scope) ||
          row.activity.commands?.length ||
          (row.remote && !row.activity.settled)
        )
          throw new AppError(
            "Terminal recovery ownership changed",
            409,
            "CLOUD_WORKSPACE_ACTIVITY_CHANGED",
          );
        await assertNoCloudBuildActivities(tx, id);
        const serviceId = cloudServiceTerminalId(row.activity.scope);
        if (serviceId) {
          const ownedService = tx.select({ id: service.id }).from(service)
            .innerJoin(project, eq(project.id, service.projectId))
            .where(and(eq(service.id, serviceId), eq(project.workspaceId, id), eq(project.organizationId, organizationId)));
          // The service audit row is created after acquiring admission and opening the shell.
          await tx.update(serviceTerminalSessions)
            .set({ endedAt: new Date(), exitReason: "server_error" })
            .where(and(
              isNull(serviceTerminalSessions.endedAt),
              inArray(serviceTerminalSessions.serviceId, ownedService),
              gte(serviceTerminalSessions.startedAt, new Date(row.activity.startedAt)),
            ));
        } else {
          const hostIds = tx
            .select({ id: servers.id })
            .from(servers)
            .where(and(eq(servers.workspaceId, id), eq(servers.organizationId, organizationId)));
          await tx
            .update(terminalSessions)
            .set({ endedAt: new Date(), exitReason: "server_error" })
            .where(
              and(
                isNull(terminalSessions.endedAt),
                inArray(terminalSessions.serverId, hostIds),
                lte(terminalSessions.startedAt, new Date(row.activity.startedAt)),
              ),
            );
        }
        await tx.update(cloudWorkspace).set({ activity: null }).where(eq(cloudWorkspace.id, id));
      });
    },
    /** Internal cache sweep includes hosts whose last project moved/deleted.
     * Return the owner, never accept a provider namespace as scan authority. */
    async listBuildCacheHosts() {
      return db.select({ id: cloudWorkspace.id, organizationId: cloudWorkspace.organizationId })
        .from(cloudWorkspace)
        .innerJoin(cloudDockerWorkspace, eq(cloudDockerWorkspace.ownerWorkspaceId, cloudWorkspace.id))
        .where(and(isNull(cloudWorkspace.remote), isNull(cloudWorkspace.deletionInProgress),
          eq(cloudDockerWorkspace.state, "ready"), isNotNull(cloudDockerWorkspace.workspaceId)))
        .orderBy(asc(cloudWorkspace.id));
    },
    async findById(id: string) {
      return db.query.cloudWorkspace.findFirst({ where: eq(cloudWorkspace.id, id) });
    },
    async findByIdInOrganization(id: string, organizationId: string) {
      return db.query.cloudWorkspace.findFirst({
        where: and(eq(cloudWorkspace.id, id), eq(cloudWorkspace.organizationId, organizationId)),
      });
    },
    async findByNamespace(namespace: string) {
      return db.query.cloudWorkspace.findFirst({ where: eq(cloudWorkspace.namespace, namespace) });
    },
    async listByOrganization(organizationId: string) {
      return db
        .select()
        .from(cloudWorkspace)
        .where(eq(cloudWorkspace.organizationId, organizationId))
        .orderBy(asc(cloudWorkspace.createdAt), asc(cloudWorkspace.id));
    },
    async create(input: Pick<CloudWorkspace, "organizationId" | "name"> & { id?: string }) {
      return db.transaction(tx => insertWorkspace(tx, input));
    },
    /** Publish the purchased host as a deployment destination in one transaction.
     * A concurrent Apps install must never see an empty workspace and allocate another VM. */
    async attachDedicatedMailVm(organizationId: string, serviceId: string, vmId: string, image: string) {
      return db.transaction(async tx => {
        const [mail] = await tx.select().from(managedMailService).where(and(
          eq(managedMailService.id, serviceId), eq(managedMailService.organizationId, organizationId),
          eq(managedMailService.placement, "dedicated"), eq(managedMailService.orderState, "funded"),
          eq(managedMailService.cloudServerId, vmId),
        )).for("update");
        if (!mail?.order || !mail.billingNamespace || mail.shared)
          throw new AppError("The dedicated VM does not belong to this mail order.", 409);
        const namespace = dedicatedVmNamespace(mail.order, mail.billingNamespace);
        const existing = await tx.query.cloudWorkspace.findFirst({ where: eq(cloudWorkspace.namespace, namespace) });
        if (existing) {
          const binding = await tx.query.cloudDockerWorkspace.findFirst({ where: eq(cloudDockerWorkspace.ownerWorkspaceId, existing.id) });
          if (existing.organizationId !== organizationId || existing.remote || existing.deletionInProgress ||
              binding?.workspaceId !== vmId || binding.namespace !== namespace)
            throw new AppError("The Cloud destination belongs to a different host.", 409);
          return existing;
        }
        const workspace = await insertWorkspace(tx, { organizationId, name: "OpenShip Mail", namespace });
        await tx.insert(cloudDockerWorkspace).values({
          ownerWorkspaceId: workspace.id, namespace, workspaceId: vmId,
          provisionKey: mail.id, image,
          resources: { cpuCores: mail.order.cpuCores, memoryMb: mail.order.memoryMB, diskMb: mail.order.diskGB * 1024 },
        });
        return workspace;
      });
    },
    /** Linking is idempotent and never copies a subscription or creates a VM. */
    async link(input: Pick<CloudWorkspace, "organizationId" | "name"> & { remote: NonNullable<CloudWorkspace["remote"]> }) {
      return db.transaction(async (tx) => {
        await tx.insert(cloudWorkspace).values({ ...input, id: generateId("cws") })
          .onConflictDoNothing();
        const [row] = await tx.select().from(cloudWorkspace).where(and(
          eq(cloudWorkspace.organizationId, input.organizationId), eq(cloudWorkspace.remote, input.remote),
        )).for("update");
        if (!row) throw new AppError("This managed server is already connected to another organization or Cloud account on this installation", 409, "CLOUD_SERVER_ALREADY_LINKED");
        await tx.insert(servers).values({
          organizationId: input.organizationId, workspaceId: row.id,
          name: input.name, sshHost: null, sshPort: null, sshUser: null,
        }).onConflictDoNothing({ target: servers.workspaceId });
        return row;
      });
    },
    async setNamespace(id: string, organizationId: string, namespace: string) {
      const [row] = await db
        .update(cloudWorkspace)
        .set({ namespace, updatedAt: new Date() })
        .where(
          and(
            eq(cloudWorkspace.id, id),
            eq(cloudWorkspace.organizationId, organizationId),
            isNull(cloudWorkspace.deletionInProgress),
            or(isNull(cloudWorkspace.namespace), eq(cloudWorkspace.namespace, namespace)),
          ),
        )
        .returning();
      if (!row) throw new Error("Cloud workspace namespace cannot be reassigned");
      return row;
    },
    async setBillingEntitlement(
      id: string,
      organizationId: string,
      namespace: string,
      data: Pick<
        CloudWorkspace,
        "planTierId" | "subscriptionStatus" | "currentPeriodStart" | "currentPeriodEnd"
      >,
    ) {
      const [row] = await db
        .update(cloudWorkspace)
        .set({ ...data, updatedAt: new Date() })
        .where(
          and(
            eq(cloudWorkspace.id, id),
            eq(cloudWorkspace.organizationId, organizationId),
            eq(cloudWorkspace.namespace, namespace),
          ),
        )
        .returning();
      if (!row) throw new Error("Cloud workspace billing owner changed");
      return row;
    },
    async rename(id: string, organizationId: string, name: string) {
      return db.transaction(async (tx) => {
        const updatedAt = new Date();
        const [row] = await tx
          .update(cloudWorkspace)
          .set({ name, updatedAt })
          .where(
            and(
              eq(cloudWorkspace.id, id),
              eq(cloudWorkspace.organizationId, organizationId),
              isNull(cloudWorkspace.deletionInProgress),
            ),
          )
          .returning();
        if (row) await tx.update(servers).set({ name, updatedAt })
          .where(and(eq(servers.workspaceId, id), eq(servers.organizationId, organizationId)));
        return row;
      });
    },
    /** Caller holds the workspace billing lock across provider reconciliation. */
    async setPendingCheckouts(
      id: string,
      organizationId: string,
      pendingCheckouts: CloudWorkspace["pendingCheckouts"],
    ) {
      const [row] = await db
        .update(cloudWorkspace)
        .set({ pendingCheckouts, updatedAt: new Date() })
        .where(and(eq(cloudWorkspace.id, id), eq(cloudWorkspace.organizationId, organizationId)))
        .returning();
      if (!row) throw new Error("Cloud workspace not found");
      return row;
    },
    async requestOperation(id: string, organizationId: string, operation: CloudWorkspaceOperation) {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(cloudWorkspace)
          .where(and(eq(cloudWorkspace.id, id), eq(cloudWorkspace.organizationId, organizationId)))
          .for("update");
        if (!row) throw new Error("Cloud workspace not found");
        const previous = row.operation;
        if (previous?.id === operation.id) {
          if (
            previous.kind !== operation.kind ||
            previous.revision !== operation.revision ||
            JSON.stringify(previous.resources) !== JSON.stringify(operation.resources)
          ) {
            throw new AppError(
              "This request key belongs to a different workspace operation",
              409,
              "IDEMPOTENCY_KEY_CONFLICT",
            );
          }
          if (previous.status !== "failed") return row;
        } else if (previous && previous.status !== "succeeded") {
          if (
            previous.kind === "ensure" &&
            operation.kind === "ensure" &&
            previous.status !== "failed"
          )
            return row;
          if (previous.status !== "failed" || previous.restartWorkloads !== undefined) {
            throw new AppError(
              "Finish or retry the current workspace operation first",
              409,
              "CLOUD_WORKSPACE_BUSY",
            );
          }
        }
        if (row.deletionInProgress && operation.kind !== "delete")
          throw new Error("Cloud workspace is being deleted");
        if (operation.kind === "resize" || operation.kind === "delete") {
          const [migration] = await tx.select({ id: dockerMigrationRun.id }).from(dockerMigrationRun)
            .innerJoin(servers, or(eq(servers.id, dockerMigrationRun.sourceServerId), eq(servers.id, dockerMigrationRun.targetServerId)))
            .where(and(eq(servers.workspaceId, id), activeMigration)).limit(1);
          if (migration) throw new AppError("Finish or cancel this server's migration before changing the server", 409, "CLOUD_WORKSPACE_MIGRATION_ACTIVE");
        }
        if (operation.kind === "resize") {
          const members = await tx
            .select({ id: project.id })
            .from(project)
            .where(eq(project.workspaceId, id));
          if (members.some((member) => !operation.restartProjectIds?.includes(member.id))) {
            throw new AppError(
              "Workspace membership changed. Review the resize again.",
              409,
              "CLOUD_WORKSPACE_CHANGED",
            );
          }
        }
        if (operation.kind === "delete") {
          if (row.linkedProjects.some(link => link.projects.length))
            throw new AppError("This server still has projects on a connected installation. Remove or move them before deleting the server.", 409, "CLOUD_WORKSPACE_NOT_EMPTY");
          const [member] = await tx
            .select({ id: project.id })
            .from(project)
            .where(eq(project.workspaceId, id))
            .limit(1);
          if (member)
            throw new AppError(
              "Delete or migrate this workspace's projects before deleting the workspace",
              409,
              "CLOUD_WORKSPACE_NOT_EMPTY",
            );
        }
        const [updated] = await tx
          .update(cloudWorkspace)
          .set({
            operation,
            updatedAt: new Date(),
            ...(operation.kind === "delete" ? { deletionInProgress: new Date() } : {}),
          })
          .where(eq(cloudWorkspace.id, id))
          .returning();
        return updated!;
      });
    },
    /** Caller holds the billing lock; the JSON stores consent and retry keys only. */
    async setSubscriptionChange(id: string, organizationId: string, subscriptionChange: CloudWorkspace["subscriptionChange"]) {
      const [row] = await db.update(cloudWorkspace).set({ subscriptionChange, updatedAt: new Date() })
        .where(and(eq(cloudWorkspace.id, id), eq(cloudWorkspace.organizationId, organizationId))).returning();
      if (!row) throw new Error("Cloud workspace not found");
      return row;
    },
    async listPendingSubscriptionChanges(limit = 50) {
      return db.select().from(cloudWorkspace).where(and(isNull(cloudWorkspace.remote),
        sql`${cloudWorkspace.subscriptionChange}->>'confirmationKey' IS NOT NULL`,
        sql`coalesce(${cloudWorkspace.subscriptionChange}->>'completed', 'false') <> 'true'`,
      )).orderBy(asc(cloudWorkspace.updatedAt)).limit(limit);
    },
    async updateOperation(
      id: string,
      operation: CloudWorkspaceOperation,
      expectedOperationId: string,
    ) {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(cloudWorkspace)
          .where(eq(cloudWorkspace.id, id))
          .for("update");
        if (!row || row.operation?.id !== expectedOperationId)
          throw new Error("Workspace operation changed");
        const [updated] = await tx
          .update(cloudWorkspace)
          .set({ operation, updatedAt: new Date() })
          .where(eq(cloudWorkspace.id, id))
          .returning();
        return updated!;
      });
    },
    /** A definitive remote refusal has no provider side effect. Undo only the
     * matching local intent; a timeout stays pending until it is reconciled. */
    async rejectLinkedOperation(id: string, organizationId: string, operationId: string, error: string) {
      await db.update(cloudWorkspace).set({
        deletionInProgress: null,
        operation: sql`jsonb_set(jsonb_set(${cloudWorkspace.operation}, '{status}', '"failed"'), '{error}', ${JSON.stringify(error)}::jsonb)`,
        updatedAt: new Date(),
      }).where(and(eq(cloudWorkspace.id, id), eq(cloudWorkspace.organizationId, organizationId),
        isNotNull(cloudWorkspace.remote), sql`${cloudWorkspace.operation}->>'id' = ${operationId}`));
    },
    async listPendingOperations(limit = 50) {
      return db
        .select()
        .from(cloudWorkspace)
        .where(
          and(
            isNotNull(cloudWorkspace.operation),
            sql`(${cloudWorkspace.operation}->>'status' IN ('queued', 'running') OR
              (${cloudWorkspace.operation}->>'status' = 'failed' AND ${cloudWorkspace.operation}->'support'->>'status' = 'pending'))`,
          ),
        )
        .orderBy(asc(cloudWorkspace.updatedAt))
        .limit(limit);
    },
    /** Serialized with lifecycle intent on the same workspace row. The caller
     * also holds its controller's advisory lock for the entire critical section. */
    async claimActivity(id: string, organizationId: string, activity: CloudWorkspaceActivity, lifecycle = false,
      linkedProjects?: Array<{ id: string; name: string }>) {
      return db.transaction(async tx => {
        const [row] = await tx.select().from(cloudWorkspace).where(and(
          eq(cloudWorkspace.id, id), eq(cloudWorkspace.organizationId, organizationId),
        )).for("update");
        if (!row) throw new AppError("Managed server not found", 404, "CLOUD_WORKSPACE_NOT_FOUND");
        await assertNoCloudBuildActivities(tx, id);
        if (row.activity) {
          if (row.activity.id !== activity.id || row.activity.controllerId !== activity.controllerId || row.activity.scope !== activity.scope)
            throw new AppError("This server has an operation in progress. Let it finish on the installation that started it before changing the server.", 409, "CLOUD_WORKSPACE_ACTIVITY_BUSY");
        }
        if (!lifecycle && (row.deletionInProgress || (row.operation?.kind === "resize" && row.operation.status !== "succeeded")))
          throw new AppError("Finish the server's current operation before starting work", 409, "CLOUD_WORKSPACE_BUSY");
        const links = linkedProjects ? await updatedLinkedProjects(tx, row, activity.controllerId, linkedProjects) : undefined;
        const claim = row.activity ?? activity;
        await tx.update(cloudWorkspace).set({ activity: claim,
          ...(links ? { linkedProjects: links } : {}),
        }).where(eq(cloudWorkspace.id, id));
        return claim;
      });
    },
    async recordActivityCommand(id: string, activityId: string, command: import("@repo/core").ManagedCommandRef) {
      await db.transaction(async tx => {
        const [row] = await tx.select().from(cloudWorkspace).where(eq(cloudWorkspace.id, id)).for("update");
        if (!row?.activity || row.activity.id !== activityId || row.activity.settled)
          throw new AppError("The server operation no longer owns command execution", 409, "CLOUD_WORKSPACE_ACTIVITY_CHANGED");
        await tx.update(cloudWorkspace).set({ activity: { ...row.activity, commands: [
          ...(row.activity.commands ?? []).filter(item => item.marker !== command.marker), command,
        ] } }).where(eq(cloudWorkspace.id, id));
      });
    },
    async completeActivityCommand(id: string, activityId: string, marker: string) {
      await db.transaction(async tx => {
        const [row] = await tx.select().from(cloudWorkspace).where(eq(cloudWorkspace.id, id)).for("update");
        if (row?.activity?.id !== activityId) return;
        await tx.update(cloudWorkspace).set({ activity: { ...row.activity,
          commands: (row.activity.commands ?? []).filter(item => item.marker !== marker),
        } }).where(eq(cloudWorkspace.id, id));
      });
    },
    async settleActivity(id: string, activityId: string) {
      await db.update(cloudWorkspace).set({ activity: sql`jsonb_set(${cloudWorkspace.activity}, '{settled}', 'true')` })
        .where(and(eq(cloudWorkspace.id, id), sql`${cloudWorkspace.activity}->>'id' = ${activityId}`,
          sql`jsonb_array_length(coalesce(${cloudWorkspace.activity}->'commands', '[]'::jsonb)) = 0`));
    },
    async releaseActivity(id: string, organizationId: string, activityId: string, controllerId: string,
      linkedProjects?: Array<{ id: string; name: string }>) {
      await db.transaction(async tx => {
        const [row] = await tx.select().from(cloudWorkspace).where(and(
          eq(cloudWorkspace.id, id), eq(cloudWorkspace.organizationId, organizationId),
        )).for("update");
        if (row?.activity?.id !== activityId || row.activity.controllerId !== controllerId) return;
        if (row.activity.commands?.length)
          throw new AppError("A command on this server has not confirmed its exit. Retry the interrupted operation to recover it.", 409, "CLOUD_COMMAND_EXIT_UNCONFIRMED");
        const links = linkedProjects ? await updatedLinkedProjects(tx, row, controllerId, linkedProjects) : undefined;
        await tx.update(cloudWorkspace).set({ activity: null,
          ...(links ? { linkedProjects: links } : {}),
        }).where(eq(cloudWorkspace.id, id));
      });
    },
    async listSettledLinkedActivities(limit = 50) {
      return db.select().from(cloudWorkspace).where(and(isNotNull(cloudWorkspace.remote),
        sql`${cloudWorkspace.activity}->>'settled' = 'true'`)).limit(limit);
    },
    async findDeletion(serverId: string, organizationId: string, operationId: string) {
      return db.query.cloudServerDeletion.findFirst({ where: and(
        eq(cloudServerDeletion.serverId, serverId), eq(cloudServerDeletion.organizationId, organizationId),
        eq(cloudServerDeletion.operationId, operationId),
      ) });
    },
    async findWorkspaceDeletion(workspaceId: string, organizationId: string) {
      return db.query.cloudServerDeletion.findFirst({ where: and(
        eq(cloudServerDeletion.workspaceId, workspaceId),
        eq(cloudServerDeletion.organizationId, organizationId),
      ) });
    },
    async listAbandonedCheckoutDrafts(before: Date, after?: string, limit = 25) {
      return db.select({ id: cloudWorkspace.id, organizationId: cloudWorkspace.organizationId })
        .from(cloudWorkspace)
        .where(and(checkoutDraftFilter(db, before), after ? sql`${cloudWorkspace.id} > ${after}` : undefined))
        .orderBy(asc(cloudWorkspace.id)).limit(limit);
    },
    /** Caller holds the billing lock and has verified payment/entitlement.
     * The row lock serializes with placement and host reservation. The host FK
     * independently prevents this metadata-only path from deleting a binding. */
    async deleteAbandonedCheckoutDraft(id: string, organizationId: string, namespace: string | null, before: Date) {
      return db.transaction(async tx => {
        const [row] = await tx.select().from(cloudWorkspace).where(and(
          eq(cloudWorkspace.id, id), eq(cloudWorkspace.organizationId, organizationId),
          namespace ? eq(cloudWorkspace.namespace, namespace) : isNull(cloudWorkspace.namespace),
          checkoutDraftFilter(tx, before),
        )).for("update");
        if (!row) return false;
        await deleteWorkspaceRecords(tx, row, "abandoned-checkout");
        return true;
      });
    },
    /** Only called after provider deletion is confirmed. Membership is blocked
     * by deletionInProgress and independently protected by its RESTRICT FK. */
    async finishDeletion(id: string, organizationId: string) {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(cloudWorkspace)
          .where(and(eq(cloudWorkspace.id, id), eq(cloudWorkspace.organizationId, organizationId)))
          .for("update");
        if (!row?.deletionInProgress || row.operation?.kind !== "delete")
          throw new Error("Workspace deletion was not requested");
        await tx.delete(cloudDockerWorkspace).where(eq(cloudDockerWorkspace.ownerWorkspaceId, id));
        await deleteWorkspaceRecords(tx, row, row.operation.id);
      });
    },
  };
}
