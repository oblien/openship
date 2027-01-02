import { activeMigration } from "./docker-migration.repo";
import { isDeepStrictEqual } from "node:util";
import { eq, and, or, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { AppError, VM_COMPUTE_PROVIDERS } from "@repo/core";
import type { Database, DatabaseTransaction } from "../client";
import {
  project,
  assistantConnection,
  assistantAgent,
  assistantConversation,
  ingressConnection,
  computeClusterMember,
  clusterMember,
  serverNetworkAttachment,
  managedNetworkClaim,
  actionRunner,
  chatAppConnection,
  mailServers,
  mailTenantAccess,
  backupDestination,
  job,
  servers, serviceIncident, credential, resourceGrant, computeDestination, dockerMigrationRun,
} from "../schema";
import { lockOrganizationAdmin } from "./member.repo";

// ─── Types ───────────────────────────────────────────────────────────────────

export type Server = typeof servers.$inferSelect;
export type ConnectedServer = Server & { workspaceId: null; sshHost: string };
export type NewServer = typeof servers.$inferInsert;

// ─── Repository ──────────────────────────────────────────────────────────────

export async function insertServer(db: Database | DatabaseTransaction, data: NewServer): Promise<Server> {
  const [server] = await db.insert(servers).values(data).returning();
  return server;
}

/** Remove grants in the same transaction as the host, including its mail-server alias. */
export async function deleteConnectedServer(tx: DatabaseTransaction, id: string, organizationId?: string) {
  const [owned] = await tx.select({ id: servers.id }).from(servers)
    .where(and(eq(servers.id, id), isNull(servers.workspaceId),
      organizationId ? eq(servers.organizationId, organizationId) : undefined))
    .for("update");
  if (!owned) return;
  // The FK clears serverId on deletion. Resolve incidents while the owner is
  // known and roll the change back if a dependency prevents removing the server.
  const now = new Date();
  await tx.update(serviceIncident)
    .set({ status: "resolved", resolvedAt: now, lastSeenAt: now, updatedAt: now })
    .where(and(eq(serviceIncident.serverId, id), eq(serviceIncident.status, "open")));
  const [removed] = await tx.delete(servers)
    .where(and(
      eq(servers.id, id),
      isNull(servers.workspaceId),
      organizationId ? eq(servers.organizationId, organizationId) : undefined,
    ))
    .returning();
  if (removed?.organizationId) {
    await tx.delete(resourceGrant).where(and(
      eq(resourceGrant.organizationId, removed.organizationId),
      eq(resourceGrant.resourceId, id),
      inArray(resourceGrant.resourceType, ["server", "mail_server"]),
    ));
  }
}

export function hasServerWorkloads(serverId: string) {
  return sql<boolean>`exists(select 1 from ${project} where ${project.serverId} = ${serverId} and ${project.deletedAt} is null)
    or exists(select 1 from ${mailServers} where ${mailServers.serverId} = ${serverId})
    or exists(select 1 from ${mailTenantAccess} where ${mailTenantAccess.serverId} = ${serverId})
    or exists(select 1 from ${backupDestination} where ${backupDestination.serverId} = ${serverId})
    or exists(select 1 from ${assistantAgent} where ${assistantAgent.serverId} = ${serverId})
    or exists(select 1 from ${assistantConversation} where ${assistantConversation.serverId} = ${serverId})
    or exists(select 1 from ${ingressConnection} where ${ingressConnection.serverId} = ${serverId})
    or exists(select 1 from ${computeClusterMember} where ${computeClusterMember.serverId} = ${serverId})
    or exists(select 1 from ${clusterMember} where ${clusterMember.serverId} = ${serverId})
    or exists(select 1 from ${serverNetworkAttachment} where ${serverNetworkAttachment.serverId} = ${serverId})
    or exists(select 1 from ${managedNetworkClaim} where ${managedNetworkClaim.serverId} = ${serverId})
    or exists(select 1 from ${actionRunner} where ${actionRunner.serverId} = ${serverId})
    or exists(select 1 from ${assistantConnection} where ${assistantConnection.serverId} = ${serverId})
    or exists(select 1 from ${chatAppConnection} where ${chatAppConnection.serverId} = ${serverId})
    or exists(select 1 from ${job} where ${job.actionConfig}->>'serverId' = ${serverId} or (${job.actionConfig}->'serverIds') ? ${serverId})`;
}

// The FOR UPDATE lock conflicts with project admission and foreign key checks.
// Check live records again after the remote inspection, without holding a DB
// transaction open for an SSH round trip.
async function lockIdleServer(tx: DatabaseTransaction, expected: Server, userId: string) {
  await lockOrganizationAdmin(tx, expected.organizationId!, userId);
  const [row] = await tx.select().from(servers).where(and(
    eq(servers.id, expected.id), eq(servers.organizationId, expected.organizationId!),
  )).for("update");
  if (!isDeepStrictEqual(row, expected))
    throw new AppError("The server changed. Refresh and try again.", 409, "SERVER_CHANGED");
  const id = expected.id;
  const [usage] = await tx.select({ busy: sql<boolean>`
    exists (select from ${dockerMigrationRun} where (${dockerMigrationRun.sourceServerId} = ${id}
      or ${dockerMigrationRun.targetServerId} = ${id}) and ${activeMigration})
    or ${hasServerWorkloads(id)}
    or exists (select from project where server_id = ${id} and deleted_at is not null)
    or exists (select from server_tunnels where server_id = ${id})
    or exists (select from compute_destination where server_id = ${id})
    or exists (select from server_github_auth where server_id = ${id})
    or exists (select from github_deploy_key where server_id = ${id})
    or exists (select from orphaned_resource where server_id = ${id})
    or exists (select from user_settings where default_server_id = ${id})
    or exists (select from instance_settings where migration_server_id = ${id})
    or exists (select from terminal_sessions where server_id = ${id} and ended_at is null)
    or exists (select from server_container_status where server_id = ${id} and (latest_in_progress or running_label is not null))
    or exists (select from server_module_status where server_id = ${id} and (latest_in_progress or installed_version is not null))
    or exists (select from job_run where finished_at is null and (server_id = ${id} or ${id} = any(server_ids)))
    or exists (select from deployment d where d.meta->>'serverId' = ${id}
      and (d.status not in ('failed', 'cancelled', 'rejected', 'action_required', 'no_changes') or exists (select from project p where p.active_deployment_id = d.id)))
  ` }).from(servers).where(eq(servers.id, id));
  if (usage.busy) throw new AppError("Disconnect this server's workloads first.", 409, "BUILD_SERVER_BUSY");
}

export function createServerRepo(db: Database) {
  return {
    /** Connected-host inventory for SSH maintenance and infrastructure jobs. */
    async list(): Promise<ConnectedServer[]> {
      return db.query.servers.findMany({
        where: and(isNull(servers.workspaceId), isNull(servers.oblienCredentialId), eq(servers.purpose, "deployment")),
        orderBy: (s, { asc }) => [asc(s.createdAt)],
      }) as Promise<ConnectedServer[]>;
    },

    /**
     * Batch id → display name, for naming servers in list responses. Falls back
     * to the SSH host, which is what an unnamed server is called everywhere else.
     */
    async listNamesByIds(ids: string[]): Promise<{ id: string; name: string }[]> {
      if (ids.length === 0) return [];
      return db
        .select({ id: servers.id, name: sql<string>`coalesce(${servers.name}, ${servers.sshHost})` })
        .from(servers)
        .where(and(inArray(servers.id, ids), eq(servers.purpose, "deployment")));
    },

    /** Managed deployment targets only. Availability checks need no credentials. */
    async listManagedIds(organizationId: string): Promise<string[]> {
      const rows = await db.select({ id: servers.id }).from(servers).where(and(
        eq(servers.organizationId, organizationId), eq(servers.purpose, "deployment"), isNotNull(servers.workspaceId),
      ));
      return rows.map(row => row.id);
    },

    /** Ids of servers in an org whose name or SSH host matches a search term. */
    async searchIdsByName(organizationId: string, term: string, limit = 200): Promise<string[]> {
      const pattern = `%${term}%`;
      const rows = await db
        .select({ id: servers.id })
        .from(servers)
        .where(
          and(
            eq(servers.organizationId, organizationId),
            eq(servers.purpose, "deployment"),
            sql`(${servers.name} ILIKE ${pattern} OR ${servers.sshHost} ILIKE ${pattern})`,
          ),
        )
        .limit(limit);
      return rows.map((r) => r.id);
    },

    /**
     * Org-scoped inventory. Host-maintenance callers keep the connected-only
     * default; the shared management API explicitly includes managed servers.
     * NULL-org rows are never returned.
     */
    async listByOrganization<IncludeManaged extends boolean = false>(
      organizationId: string,
      includeManaged?: IncludeManaged,
    ): Promise<IncludeManaged extends true ? Server[] : ConnectedServer[]> {
      const rows = await db.query.servers.findMany({
        where: and(
          eq(servers.organizationId, organizationId),
          eq(servers.purpose, "deployment"),
          includeManaged ? undefined : and(isNull(servers.workspaceId), isNull(servers.oblienCredentialId)),
        ),
        orderBy: (s, { asc }) => [asc(s.createdAt)],
      });
      return rows as IncludeManaged extends true ? Server[] : ConnectedServer[];
    },

    /** Local deployment targets attached to a provider account. No SSH secrets or host probes. */
    listProviderAttachments(organizationId: string) {
      return db.select({
        id: servers.id, name: servers.name, sshHost: servers.sshHost,
        sourceMachine: servers.sourceMachine, oblienCredentialId: servers.oblienCredentialId,
      }).from(servers)
        .leftJoin(computeDestination, and(eq(computeDestination.serverId, servers.id), eq(computeDestination.organizationId, servers.organizationId)))
        .where(and(eq(servers.organizationId, organizationId), eq(servers.purpose, "deployment"),
          eq(servers.isLocal, false), isNull(servers.workspaceId), isNull(computeDestination.id),
          or(isNotNull(servers.sourceMachine), isNotNull(servers.oblienCredentialId))))
        .orderBy(servers.createdAt);
    },

    listBuildServers(organizationId: string) {
      return db.query.servers.findMany({
        where: and(eq(servers.organizationId, organizationId), eq(servers.purpose, "build_only")),
        orderBy: (s, { asc }) => [asc(s.createdAt)],
      });
    },

    registerBuildServer(data: NewServer & { organizationId: string }, userId: string) {
      return db.transaction(async tx => {
        await lockOrganizationAdmin(tx, data.organizationId, userId);
        return insertServer(tx, { ...data, purpose: "build_only" });
      });
    },

    designateBuildServer(
      server: Server, userId: string, sshHostKey: string,
      verified: { sshHost: string; sshPort: number; sshUser: string },
    ) {
      return db.transaction(async tx => {
        await lockIdleServer(tx, server, userId);
        const [updated] = await tx.update(servers)
          .set({
            purpose: "build_only", sshHostKey, updatedAt: new Date(),
            sshHost: verified.sshHost, sshPort: verified.sshPort, sshUser: verified.sshUser,
            sshPassword: server.sshAuthMethod === "password" ? server.sshPassword : null,
            sshPrivateKey: server.sshAuthMethod === "key" ? server.sshPrivateKey : null,
            sshKeyPassphrase: server.sshAuthMethod === "key" ? server.sshKeyPassphrase : null,
          })
          .where(and(eq(servers.id, server.id), eq(servers.purpose, "deployment"))).returning();
        if (!updated) throw new AppError("Server cannot be converted", 409, "SERVER_CHANGED");
        return updated;
      });
    },

    removeBuildServer(server: Server, userId: string) {
      return db.transaction(async tx => {
        if (server.purpose !== "build_only") throw new AppError("Server cannot be removed", 409, "SERVER_CHANGED");
        await lockIdleServer(tx, server, userId);
        await deleteConnectedServer(tx, server.id, server.organizationId!);
      });
    },

    async updateBuildBudget(id: string, organizationId: string, userId: string, bytes: number | null) {
      return db.transaction(async tx => {
        await lockOrganizationAdmin(tx, organizationId, userId);
        const [row] = await tx.update(servers).set({ buildCacheBudgetBytes: bytes, updatedAt: new Date() })
          .where(and(eq(servers.id, id), eq(servers.organizationId, organizationId), eq(servers.purpose, "build_only"))).returning();
        if (!row) throw new AppError("Server changed", 409, "SERVER_CHANGED");
        return row;
      });
    },

    /** Sources live only in the import flow, never in host maintenance or defaults. */
    async listMigrationSources(organizationId: string): Promise<Server[]> {
      return db.query.servers.findMany({
        where: and(eq(servers.organizationId, organizationId), eq(servers.purpose, "migration_source")),
        orderBy: (s, { asc }) => [asc(s.createdAt)],
      });
    },

    /** Org-scoped get. Strict equality — NULL-org rows are invisible. */
    async getInOrganization(id: string, organizationId: string, includeBuildOnly = false): Promise<Server | undefined> {
      return db.query.servers.findFirst({
        where: and(eq(servers.id, id), eq(servers.organizationId, organizationId), includeBuildOnly ? undefined : inArray(servers.purpose, ["deployment", "migration_source"])),
      });
    },

    /** The sole execution identity owned by a managed workspace. */
    async findByWorkspace(workspaceId: string, organizationId: string): Promise<Server | undefined> {
      return db.query.servers.findFirst({
        where: and(eq(servers.workspaceId, workspaceId), eq(servers.organizationId, organizationId)),
      });
    },

    /** Get a single server by ID */
    async get(id: string, includeBuildOnly = false): Promise<Server | undefined> {
      return db.query.servers.findFirst({
        where: and(eq(servers.id, id), includeBuildOnly ? undefined : inArray(servers.purpose, ["deployment", "migration_source"])),
      });
    },

    /**
     * The auto-registered "this host" row (VPS / server-host mode), if any.
     * Scoped to one org because the self-server is created in the founding
     * admin's org. Used by the boot reconcile for idempotency.
     */
    async findLocal(organizationId: string): Promise<Server | undefined> {
      return db.query.servers.findFirst({
        where: and(eq(servers.organizationId, organizationId), eq(servers.isLocal, true)),
        // Deterministic: if more than one row was ever flagged local (a boot
        // reconcile row + an adopted/self-healed one), always return the oldest —
        // the canonical "This Server" — never an arbitrary pick.
        orderBy: (s, { asc }) => asc(s.createdAt),
      });
    },

    /**
     * Bulk lookup — used by enrichProjectsBatch to resolve server
     * names for many projects in one round trip instead of one query
     * per project. Returns Map<id, Server> with no entry for unknown
     * ids (so callers can `.get(id)?.name`).
     */
    async getMany(ids: string[]): Promise<Map<string, Server>> {
      if (ids.length === 0) return new Map();
      const rows = await db
        .select()
        .from(servers)
        .where(and(inArray(servers.id, ids), eq(servers.purpose, "deployment")));
      const out = new Map<string, Server>();
      for (const row of rows) out.set(row.id, row);
      return out;
    },

    /** Registering a provisioned VM transfers its pending Manage slot to its SSH server. */
    async listManagementSlots(organizationId: string) {
      return db
        .select({ id: servers.id, createdAt: servers.createdAt })
        .from(servers)
        .where(and(
          eq(servers.organizationId, organizationId),
          eq(servers.purpose, "deployment"),
          eq(servers.isLocal, false),
          isNull(servers.workspaceId),
          isNotNull(servers.sshHost),
        ))
        .unionAll(
          db.select({ id: computeDestination.id, createdAt: computeDestination.createdAt })
            .from(computeDestination)
            .where(and(
              eq(computeDestination.organizationId, organizationId),
              inArray(computeDestination.provider, VM_COMPUTE_PROVIDERS),
              ne(computeDestination.state, "deleted"),
              isNull(computeDestination.serverId),
            )),
        );
    },

    async hasOblienBinding(organizationId: string, serverId: string): Promise<boolean> {
      const [binding] = await db
        .select({ id: servers.id })
        .from(servers)
        .where(and(
          eq(servers.organizationId, organizationId),
          eq(servers.id, serverId),
          isNotNull(servers.oblienCredentialId),
          isNotNull(servers.oblienVmId),
        ));
      return !!binding;
    },

    async getByOblienCredential(organizationId: string, credentialId: string) {
      return db.query.servers.findFirst({ where: and(eq(servers.organizationId, organizationId), eq(servers.oblienCredentialId, credentialId)) });
    },

    async attachOblienVm(organizationId: string, userId: string, credentialId: string, vmId: string, name: string) {
      return db.transaction(async (tx) => {
        await lockOrganizationAdmin(tx, organizationId, userId);
        const [grant] = await tx.select({ fields: credential.publicFields }).from(credential)
          .where(and(eq(credential.organizationId, organizationId), eq(credential.id, credentialId),
            eq(credential.provider, "oblien"), eq(credential.status, "active"))).for("share");
        if (grant?.fields.authorization !== "oauth" || grant.fields.vmId !== vmId)
          throw new AppError("Reconnect this VM through Oblien.", 409, "CONNECTION_RECONNECT_REQUIRED");
        const [added] = await tx.insert(servers)
          .values({ organizationId, oblienCredentialId: credentialId, oblienVmId: vmId, name })
          .onConflictDoNothing().returning();
        if (added) return added;
        const existing = await tx.query.servers.findFirst({ where: and(eq(servers.organizationId, organizationId),
          eq(servers.oblienVmId, vmId), eq(servers.oblienCredentialId, credentialId)) });
        if (!existing) throw new AppError("This VM is already attached.", 409, "SERVER_ALREADY_CONNECTED");
        return existing;
      });
    },
    /** Create a new server */
    async create(data: Omit<NewServer, "createdAt" | "updatedAt">): Promise<Server> {
      return insertServer(db, data);
    },

    /** Only write a renewed credential if this row still belongs to the same SSH destination. */
    async renewPinnedSshPassword(server: Server, encryptedPassword: string, mailInstallerBinding?: string) {
      if (!server.organizationId || !server.sshHost || !server.sshUser || !server.sshPort || !server.sshHostKey) return;
      const [updated] = await db.update(servers).set({ sshPassword: encryptedPassword, mailInstallerBinding, updatedAt: new Date() }).where(and(
        eq(servers.id, server.id), eq(servers.organizationId, server.organizationId), server.name === null ? isNull(servers.name) : eq(servers.name, server.name),
        eq(servers.purpose, "deployment"), eq(servers.sshHost, server.sshHost), eq(servers.sshPort, server.sshPort), eq(servers.sshUser, server.sshUser),
        eq(servers.sshHostKey, server.sshHostKey), eq(servers.sshAuthMethod, "password"), eq(servers.sshTransport, "direct"),
        isNull(servers.sshArgs), isNull(servers.sshKeyPath), isNull(servers.sshJumpHost),
        isNull(servers.workspaceId), eq(servers.isLocal, false),
      )).returning();
      return updated;
    },

    /** Update an existing server */
    async update(
      id: string,
      data: Partial<Omit<NewServer, "id" | "createdAt" | "purpose">>,
    ): Promise<Server> {
      const [row] = await db
        .update(servers)
        .set({ ...data, updatedAt: new Date() })
        .where(and(eq(servers.id, id), eq(servers.purpose, "deployment")))
        .returning();
      if (!row) throw new AppError("Server changed", 409, "SERVER_CHANGED");
      return row;
    },

    /** Delete a server by ID */
    async delete(id: string): Promise<void> {
      await db.transaction(async tx => {
        const [server] = await tx.select({ workspaceId: servers.workspaceId, purpose: servers.purpose }).from(servers)
          .where(eq(servers.id, id)).for("update");
        if (!server) return;
        if (server.purpose === "build_only") throw new AppError("Use build server removal", 409, "SERVER_CHANGED");
        if (server.workspaceId) throw new AppError(
          "Delete this managed host through its Cloud workspace", 409, "MANAGED_SERVER_LIFECYCLE_REQUIRED");
        await deleteConnectedServer(tx, id);
      });
    },
  };
}
