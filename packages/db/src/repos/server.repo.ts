import { eq, and, or, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { AppError, VM_COMPUTE_PROVIDERS } from "@repo/core";
import type { Database, DatabaseTransaction } from "../client";
import { servers, serviceIncident, credential, resourceGrant, computeDestination } from "../schema";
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
        .where(inArray(servers.id, ids));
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

    /** Sources live only in the import flow, never in host maintenance or defaults. */
    async listMigrationSources(organizationId: string): Promise<Server[]> {
      return db.query.servers.findMany({
        where: and(eq(servers.organizationId, organizationId), eq(servers.purpose, "migration_source")),
        orderBy: (s, { asc }) => [asc(s.createdAt)],
      });
    },

    /** Org-scoped get. Strict equality — NULL-org rows are invisible. */
    async getInOrganization(id: string, organizationId: string): Promise<Server | undefined> {
      return db.query.servers.findFirst({
        where: and(eq(servers.id, id), eq(servers.organizationId, organizationId)),
      });
    },

    /** The sole execution identity owned by a managed workspace. */
    async findByWorkspace(workspaceId: string, organizationId: string): Promise<Server | undefined> {
      return db.query.servers.findFirst({
        where: and(eq(servers.workspaceId, workspaceId), eq(servers.organizationId, organizationId)),
      });
    },

    /** Get a single server by ID */
    async get(id: string): Promise<Server | undefined> {
      return db.query.servers.findFirst({
        where: eq(servers.id, id),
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
        .where(inArray(servers.id, ids));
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
        eq(servers.sshHost, server.sshHost), eq(servers.sshPort, server.sshPort), eq(servers.sshUser, server.sshUser),
        eq(servers.sshHostKey, server.sshHostKey), eq(servers.sshAuthMethod, "password"), eq(servers.sshTransport, "direct"),
        isNull(servers.sshArgs), isNull(servers.sshKeyPath), isNull(servers.sshJumpHost),
        isNull(servers.workspaceId), eq(servers.isLocal, false),
      )).returning();
      return updated;
    },

    /** Update an existing server */
    async update(
      id: string,
      data: Partial<Omit<NewServer, "id" | "createdAt">>,
    ): Promise<Server> {
      const [row] = await db
        .update(servers)
        .set({ ...data, updatedAt: new Date() })
        .where(eq(servers.id, id))
        .returning();
      return row;
    },

    /** Delete a server by ID */
    async delete(id: string): Promise<void> {
      await db.transaction(async tx => {
        const [server] = await tx.select({ workspaceId: servers.workspaceId }).from(servers)
          .where(eq(servers.id, id)).for("update");
        if (!server) return;
        if (server.workspaceId) throw new AppError(
          "Delete this managed host through its Cloud workspace", 409, "MANAGED_SERVER_LIFECYCLE_REQUIRED");
        await deleteConnectedServer(tx, id);
      });
    },
  };
}
