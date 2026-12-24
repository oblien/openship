import { and, asc, eq, inArray, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";
import {
  AppError,
  VM_COMPUTE_PROVIDERS,
  ACTIVE_COMPUTE_STATES,
  computeProviderForCredential,
  type ComputeSpec,
  type ComputeAction,
} from "@repo/core";
import type { Database } from "../client";
import {
  computeDestination as table,
  servers,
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
  credential,
} from "../schema";
import { deleteConnectedServer, insertServer } from "./server.repo";
import { lockOrganizationAdmin } from "./member.repo";

export type ComputeDestination = typeof table.$inferSelect;
type Insert = typeof table.$inferInsert;
type Mutable = Pick<
  Partial<Insert>,
  "error" | "state" | "attempts" | "provisionStep" | "retryAt" | "resourceId"
>;

export function createComputeDestinationRepo(db: Database) {
  const owner = (org: string, id: string) => and(eq(table.organizationId, org), eq(table.id, id));
  const version = (row: ComputeDestination) =>
    and(owner(row.organizationId, row.id), eq(table.revision, row.revision));
  return {
    get: (org: string, id: string) =>
      db.query.computeDestination.findFirst({ where: owner(org, id) }),
    boundServers: (org: string) =>
      db
        .select({
          id: table.id,
          provider: table.provider,
          serverId: table.serverId,
          credentialId: table.credentialId,
        })
        .from(table)
        .where(and(eq(table.organizationId, org), isNotNull(table.serverId))),
    forServer: (org: string, serverId: string) =>
      db.query.computeDestination.findFirst({
        where: and(eq(table.organizationId, org), eq(table.serverId, serverId)),
      }),
    forCredential: (org: string, credentialId: string) =>
      db.query.computeDestination.findFirst({
        where: and(eq(table.organizationId, org), eq(table.credentialId, credentialId)),
      }),
    async clusterHosts(org: string, ids?: string[]) {
      if (ids && !ids.length) return [];
      const hosts = await db
        .select({ id: servers.id })
        .from(table)
        .innerJoin(
          servers,
          and(eq(servers.id, table.serverId), eq(servers.organizationId, table.organizationId)),
        )
        .where(
          and(
            eq(table.organizationId, org),
            eq(table.state, "ready"),
            inArray(table.provider, VM_COMPUTE_PROVIDERS),
            eq(servers.purpose, "deployment"),
            eq(servers.isLocal, false),
            isNull(servers.workspaceId),
            isNull(servers.oblienCredentialId),
            isNotNull(servers.sshHost),
            isNotNull(servers.sshHostKey),
            ids ? inArray(servers.id, ids) : undefined,
          ),
        );
      return hosts.map((host) => host.id);
    },
    byRequest: (org: string, requestId: string) =>
      db.query.computeDestination.findFirst({
        where: and(eq(table.organizationId, org), eq(table.requestId, requestId)),
      }),
    list: (
      org: string,
      includeDeleted = false,
      filter?: { provider?: ComputeDestination["provider"]; credentialId?: string },
    ) =>
      db.query.computeDestination.findMany({
        where: and(
          eq(table.organizationId, org),
          includeDeleted ? undefined : ne(table.state, "deleted"),
          filter?.provider ? eq(table.provider, filter.provider) : undefined,
          filter?.credentialId
            ? sql`coalesce(${table.credentialId}, ${table.sourceCredentialId}) = ${filter.credentialId}`
            : undefined,
        ),
        orderBy: [asc(table.createdAt)],
      }),
    due: (now: Date) =>
      db
        .select({ id: table.id, organizationId: table.organizationId })
        .from(table)
        .where(and(inArray(table.state, ACTIVE_COMPUTE_STATES), lte(table.retryAt, now)))
        .orderBy(asc(table.retryAt))
        .limit(50),
    async create(userId: string, row: Insert) {
      return db.transaction(async (tx) => {
        await lockOrganizationAdmin(tx, row.organizationId, userId);
        const [account] = await tx
          .select()
          .from(credential)
          .where(
            and(
              eq(credential.id, row.credentialId!),
              eq(credential.organizationId, row.organizationId),
            ),
          )
          .for("share");
        if (
          !account ||
          account.status !== "active" ||
          computeProviderForCredential(account.provider, account.publicFields) !== row.provider
        )
          throw new AppError(
            "Reconnect the compute account before creating this destination.",
            409,
          );
        const [added] = await tx
          .insert(table)
          .values({ ...row, sourceCredentialId: account.id })
          .onConflictDoNothing()
          .returning();
        if (added) return added;
        const existing = await tx.query.computeDestination.findFirst({
          where: and(
            eq(table.organizationId, row.organizationId),
            eq(table.requestId, row.requestId),
          ),
        });
        if (existing?.requestHash !== row.requestHash)
          throw new AppError(
            "This request was already used for a different destination.",
            409,
            "COMPUTE_REQUEST_CONFLICT",
          );
        return existing;
      });
    },
    async request(
      userId: string,
      row: ComputeDestination,
      action: ComputeAction,
      spec: ComputeSpec,
      payloadEnc: string | null = null,
    ) {
      return db.transaction(async (tx) => {
        await lockOrganizationAdmin(tx, row.organizationId, userId);
        if (action === "delete" && row.serverId) {
          // Lock the parent before checking bindings. Concurrent FK writers must finish first,
          // or observe the deleted parent. Refusing any dependency rolls back the entire intent.
          const serverId = row.serverId;
          await tx
            .select({ id: servers.id })
            .from(servers)
            .where(and(eq(servers.id, serverId), eq(servers.organizationId, row.organizationId)))
            .for("update");
          const [used] = await tx
            .select({
              active: sql<boolean>`exists(select 1 from ${project} where ${project.serverId} = ${serverId} and ${project.deletedAt} is null)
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
            or exists(select 1 from ${job} where ${job.actionConfig}->>'serverId' = ${serverId} or (${job.actionConfig}->'serverIds') ? ${serverId})`,
            })
            .from(servers)
            .where(eq(servers.id, serverId));
          if (used?.active)
            throw new AppError(
              "Move this server’s projects, jobs and connected services before removing it.",
              409,
              "COMPUTE_IN_USE",
            );
        }
        const [updated] = await tx
          .update(table)
          .set({
            ...(action === "delete" && { serverId: null }),
            action,
            payloadEnc,
            state: (
              {
                create: "creating",
                resize: "resizing",
                start: "starting",
                stop: "stopping",
                delete: "deleting",
                publish: "publishing",
                route: "routing",
              } as const
            )[action],
            spec,
            revision: row.revision + 1,
            attempts: 0,
            provisionStep: null,
            retryAt: new Date(),
            error: null,
            updatedAt: new Date(),
          })
          .where(version(row))
          .returning();
        if (!updated)
          throw new AppError("The destination changed. Refresh and retry.", 409, "COMPUTE_CHANGED");
        if (action === "delete" && row.serverId)
          await deleteConnectedServer(tx, row.serverId, row.organizationId);
        return updated;
      });
    },
    async progress(row: ComputeDestination, patch: Mutable) {
      await db
        .update(table)
        .set({ ...patch, updatedAt: new Date() })
        .where(version(row));
    },
    async ready(
      row: ComputeDestination,
      resourceId: string,
      host?: { ip: string; hostKey: string },
      worker?: { url: string | null; domains: string[] },
    ) {
      await db.transaction(async (tx) => {
        const [current] = await tx.select().from(table).where(version(row)).for("update");
        if (
          !current ||
          !["creating", "resizing", "starting", "stopping", "publishing", "routing"].includes(
            current.state,
          )
        )
          return;
        let serverId = current.serverId;
        if (host && !serverId) {
          if (!current.privateKeyEnc || !current.name)
            throw new Error("Destination identity is unavailable");
          const server = await insertServer(tx, {
            organizationId: current.organizationId,
            createdAt: current.createdAt,
            name: current.name,
            sshHost: host.ip,
            sshUser: "root",
            sshAuthMethod: "key",
            sshPrivateKey: current.privateKeyEnc,
            sshHostKey: host.hostKey,
          });
          serverId = server.id;
        } else if (host && serverId) {
          // Permanent provider IPs and host keys survive a size change. Never trust a replacement host.
          const [server] = await tx
            .select()
            .from(servers)
            .where(
              and(eq(servers.id, serverId), eq(servers.organizationId, current.organizationId)),
            )
            .for("share");
          if (!server || server.sshHost !== host.ip || server.sshHostKey !== host.hostKey)
            throw new AppError(
              "The provider machine identity changed during resizing.",
              409,
              "COMPUTE_HOST_CHANGED",
            );
        }
        await tx
          .update(table)
          .set({
            serverId,
            registeredServerId: serverId,
            resourceId,
            ...worker,
            payloadEnc: null,
            state: "ready",
            error: null,
            privateKeyEnc: null,
            updatedAt: new Date(),
          })
          .where(version(current));
      });
    },
    async deleted(row: ComputeDestination) {
      await db.transaction(async (tx) => {
        await tx
          .update(table)
          .set({
            serverId: null,
            credentialId: null,
            name: null,
            account: null,
            resourceId: null,
            spec: null,
            provisionStep: null,
            attempts: 0,
            publicKey: null,
            privateKeyEnc: null,
            payloadEnc: null,
            url: null,
            domains: [],
            state: "deleted",
            error: null,
            updatedAt: new Date(),
          })
          .where(and(version(row), eq(table.state, "deleting")));
      });
    },
  };
}
