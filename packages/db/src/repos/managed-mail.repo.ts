import { and, gte, lt, lte, eq, isNull, isNotNull, ne, or, sql } from "drizzle-orm";
import type { Database } from "../client";
import {
  mailTenantAccess as access,
  managedMailService as services,
  managedMailHost as hosts,
  managedMailAccount as accounts,
  managedMailPack as packs,
  managedMailSender as senders,
  managedMailSubmission as submissions,
} from "../schema";

class MailClaimConflict extends Error {}

export function createManagedMailRepo(db: Database) {
  return {
    async createPack(intent: typeof packs.$inferInsert) {
      await db.insert(packs).values(intent).onConflictDoNothing();
      return (await db.select().from(packs).where(and(eq(packs.organizationId, intent.organizationId),
        eq(packs.requestId, intent.requestId))).limit(1))[0]!;
    },
    async pack(id: string) {
      return (await db.select().from(packs).where(eq(packs.id, id)).limit(1))[0];
    },
    async updatePack(id: string, patch: Partial<Pick<typeof packs.$inferInsert, "checkoutId" | "granted" | "month" | "nextCheck" | "policyPending">>) {
      await db.update(packs).set(patch).where(eq(packs.id, id));
    },
    async duePacks(now: Date) {
      return db.select({ id: packs.id }).from(packs).where(lte(packs.nextCheck, now)).orderBy(packs.nextCheck).limit(50);
    },
    async queuePackReceipt(namespace: string, checkoutId: string) {
      await db.update(packs).set({ nextCheck: new Date() }).where(and(
        eq(packs.namespace, namespace), eq(packs.checkoutId, checkoutId)));
    },
    async packAllowance(org: string, serviceId: string | undefined, now: Date) {
      const [row] = await db.select({ total: sql<number>`coalesce(sum(${packs.granted}), 0)`.mapWith(Number) })
        .from(packs).where(and(eq(packs.organizationId, org), eq(packs.month, now.toISOString().slice(0, 7)),
          serviceId ? eq(packs.serviceId, serviceId) : isNull(packs.serviceId)));
      return row?.total ?? 0;
    },
    async tenantAccess(tokenHash: string) {
      return (await db.select().from(access).where(eq(access.tokenHash, tokenHash)).limit(1))[0];
    },
    async bindTenantAccess(grant: typeof access.$inferInsert) {
      return db.transaction(async tx => {
        await tx.insert(access).values(grant).onConflictDoNothing();
        const [row] = await tx.update(access).set({ parentId: grant.parentId, tokenHash: grant.tokenHash })
          .where(and(eq(access.serverId, grant.serverId), eq(access.namespace, grant.namespace),
            eq(access.serviceId, grant.serviceId), eq(access.organizationId, grant.organizationId)))
          .returning();
        return !!row;
      });
    },
    async account(org: string) {
      return (await db.select().from(accounts).where(eq(accounts.organizationId, org)).limit(1))[0];
    },
    async billingOwner(namespace: string) {
      return (
        await db.select().from(accounts).where(eq(accounts.namespace, namespace)).limit(1)
      )[0];
    },
    async ensureAccount(org: string, namespace: string) {
      await db.insert(accounts).values({ organizationId: org, namespace }).onConflictDoNothing();
    },
    async updateAccount(
      org: string,
      data: Partial<
        Pick<
          typeof accounts.$inferInsert,
          "change" | "checkout" | "sendingBaseline" | "namespaceReady" | "sendingEnabled" | "newsletterSetup"
        >
      >,
    ) {
      await db.update(accounts).set(data).where(eq(accounts.organizationId, org));
    },
    async unfinishedChanges() {
      const pending = (column: typeof accounts.change | typeof services.change) =>
        sql`${column}->>'confirmationKey' IS NOT NULL AND ${column}->>'completed' IS DISTINCT FROM 'true'`;
      const [shared, dedicated] = await Promise.all([
        db
          .select({ organizationId: accounts.organizationId })
          .from(accounts)
          .where(pending(accounts.change)),
        db
          .select({ organizationId: services.organizationId, target: services.id })
          .from(services)
          .where(and(isNotNull(services.organizationId), pending(services.change))),
      ]);
      return [...shared.map((row) => ({ ...row, target: "account" })), ...dedicated];
    },
    senderBindings(org: string) {
      return db.select().from(senders).where(eq(senders.organizationId, org));
    },
    async senderByDomain(org: string, domain: string) {
      return (await db.select().from(senders).where(and(eq(senders.organizationId, org), eq(senders.domain, domain))))[0];
    },
    async senderById(org: string, id: string) {
      return (await db.select().from(senders).where(and(eq(senders.organizationId, org), eq(senders.providerId, id))))[0];
    },
    async reserveSender(row: typeof senders.$inferInsert) {
      await db.insert(senders).values(row).onConflictDoNothing();
    },
    async discardPendingSender(org: string, domain: string) {
      await db.delete(senders).where(and(eq(senders.organizationId, org), eq(senders.domain, domain), isNull(senders.providerId)));
    },
    async bindSender(org: string, domain: string, providerId: string) {
      await db.update(senders).set({ providerId, released: false }).where(and(eq(senders.organizationId, org), eq(senders.domain, domain)));
    },
    async releaseSender(org: string, id: string) {
      await db.update(senders).set({ released: true }).where(and(eq(senders.organizationId, org), eq(senders.providerId, id)));
    },
    async submission(org: string, key: string) {
      return (await db.select().from(submissions).where(and(eq(submissions.organizationId, org), eq(submissions.requestId, key))))[0];
    },
    async submissionByReceipt(org: string, receipt: string) {
      return (await db.select().from(submissions).where(and(eq(submissions.organizationId, org), eq(submissions.receiptId, receipt))))[0];
    },
    async importSubmissions(rows: (typeof submissions.$inferInsert)[]) {
      if (rows.length) await db.insert(submissions).values(rows).onConflictDoNothing();
    },
    async reserveSubmission(row: typeof submissions.$inferInsert) {
      await db.insert(submissions).values(row);
    },
    async updateSubmission(org: string, request: string, patch: Pick<Partial<typeof submissions.$inferInsert>, "receiptId" | "status" | "createdAt" | "checkedAt" | "replayEncrypted" | "replayExpiresAt">) {
      await db.update(submissions).set(patch).where(and(eq(submissions.organizationId, org), eq(submissions.requestId, request)));
    },
    async settleReceipt(org: string, receipt: string, status: typeof submissions.$inferSelect.status) {
      // Concurrent polls can return in a different order. A stale pending result cannot re-open a settled receipt.
      if (status === "pending") return;
      await db.update(submissions).set({ status }).where(and(eq(submissions.organizationId, org), eq(submissions.receiptId, receipt),
        status === "released" ? ne(submissions.status, "released") : eq(submissions.status, "pending")));
    },
    // Keep the batch small and read ciphertext only after taking the workspace lock.
    async dueReplays(limit: number, before: Date) {
      return db.select({ organizationId: submissions.organizationId, requestId: submissions.requestId })
        .from(submissions).where(and(isNotNull(submissions.replayExpiresAt), lt(submissions.checkedAt, before)))
        .orderBy(submissions.checkedAt).limit(limit);
    },
    async expireReplays(before: Date) {
      const rows = await db.update(submissions).set({ replayEncrypted: null, replayExpiresAt: null })
        .where(lte(submissions.replayExpiresAt, before))
        .returning();
      return rows.map(({ organizationId, requestId }) => ({ organizationId, requestId }));
    },
    async pendingReceipts(limit: number, before: Date) {
      return db.select().from(submissions).where(and(eq(submissions.status, "pending"), isNotNull(submissions.receiptId), lt(submissions.checkedAt, before)))
        .orderBy(submissions.checkedAt).limit(limit);
    },
    async submissionTotals(org: string, serviceId: string | undefined, month: Date, day: Date) {
      const [totals] = await db.select({
        accepted: sql<number>`coalesce(sum(${submissions.recipients} + ${submissions.attachmentSends}) filter (where ${submissions.status} = 'accepted' and ${submissions.createdAt} >= ${month.toISOString()}), 0)`.mapWith(Number),
        pending: sql<number>`coalesce(sum(${submissions.recipients} + ${submissions.attachmentSends}) filter (where ${submissions.status} = 'pending' and ${submissions.createdAt} >= ${month.toISOString()}), 0)`.mapWith(Number),
        day: sql<number>`coalesce(sum(${submissions.recipients}) filter (where ${submissions.createdAt} >= ${day.toISOString()}), 0)`.mapWith(Number),
        pendingDay: sql<number>`coalesce(sum(${submissions.recipients}) filter (where ${submissions.status} = 'pending' and ${submissions.createdAt} >= ${day.toISOString()}), 0)`.mapWith(Number),
        firstInDay: sql<string | null>`min(${submissions.createdAt}) filter (where ${submissions.createdAt} >= ${day.toISOString()})`,
      }).from(submissions).where(and(eq(submissions.organizationId, org), serviceId ? eq(submissions.serviceId, serviceId) : isNull(submissions.serviceId),
        ne(submissions.status, "released"), gte(submissions.createdAt, new Date(Math.min(+month, +day)))));
      return totals!;
    },
    async outstandingRecipients(org: string, serviceId?: string) {
      const [row] = await db.select({ count: sql<number>`coalesce(sum(${submissions.recipients} + ${submissions.attachmentSends}), 0)`.mapWith(Number) }).from(submissions)
        .where(and(eq(submissions.organizationId, org), serviceId ? eq(submissions.serviceId, serviceId) : isNull(submissions.serviceId), eq(submissions.status, "pending")));
      return row!.count;
    },
    async sendingServices(org?: string) {
      return db.select().from(services).where(and(eq(services.sendingEnabled, true),
        org ? eq(services.organizationId, org) : isNotNull(services.organizationId)));
    },
    async setServiceSendingEnabled(org: string, id: string) {
      const rows = await db.update(services).set({ sendingEnabled: true })
        .where(and(eq(services.organizationId, org), eq(services.id, id), eq(services.placement, "dedicated"),
          or(isNull(services.orderState), eq(services.orderState, "funded")))).returning();
      return rows.length === 1;
    },
    async senders() {
      return db
        .select({ organizationId: accounts.organizationId })
        .from(accounts)
        .where(eq(accounts.sendingEnabled, true));
    },
    async forOrganization(organizationId: string, placement: typeof services.$inferSelect.placement = "standard") {
      const [row] = await db
        .select()
        .from(services)
        .where(and(eq(services.organizationId, organizationId), eq(services.placement, placement), isNull(services.billingNamespace)))
        .limit(1);
      return row ?? null;
    },
    async discoverMailboxService(selector: { id: string } | { hostname: string }) {
      const [row] = await db.select().from(services).where(and(
        "id" in selector ? eq(services.id, selector.id) : eq(services.hostname, selector.hostname),
        isNotNull(services.organizationId),
        isNotNull(services.engine),
        eq(services.provisioning, false),
        or(isNull(services.orderState), eq(services.orderState, "funded")),
      )).limit(1);
      return row;
    },
    async service(org: string, id: string) {
      const [row] = await db
        .select()
        .from(services)
        .where(and(eq(services.organizationId, org), eq(services.id, id)));
      return row ?? null;
    },
    async forWebmailProject(org: string, projectId: string) {
      const [row] = await db.select().from(services).where(and(
        eq(services.organizationId, org), eq(services.placement, "dedicated"), eq(services.orderState, "funded"),
        sql`${services.order}->>'webmailProjectId' = ${projectId}`,
      )).limit(1);
      return row;
    },
    async orders(org: string) {
      return db
        .select()
        .from(services)
        .where(and(eq(services.organizationId, org), ne(services.orderState, "closed")))
        .orderBy(services.id);
    },
    async preparingOrders() {
      return db
        .select()
        .from(services)
        .where(
          and(
            eq(services.orderState, "funded"),
            eq(services.provisioning, true),
            isNotNull(services.cloudServerId),
            isNotNull(services.organizationId),
          ),
        );
    },
    async recordWorkerSshExpiry(org: string, id: string, vmId: string, worker: { id: string; origin: string }, expiresAt: string) {
      const [updated] = await db.update(services).set({
        order: sql`jsonb_set(${services.order}, '{worker,sshExpiresAt}', to_jsonb(${expiresAt}::text))`,
      }).where(and(eq(services.organizationId, org), eq(services.id, id), eq(services.cloudServerId, vmId),
        eq(services.orderState, "funded"), sql`${services.order}->'worker'->>'id' = ${worker.id}`,
        sql`${services.order}->'worker'->>'origin' = ${worker.origin}`)).returning();
      return !!updated;
    },
    async workersDueForSshRenewal(before: Date) {
      return db.select().from(services).where(and(
        eq(services.orderState, "funded"), isNotNull(services.organizationId), isNotNull(services.cloudServerId),
        sql`${services.order}->'worker'->>'sshExpiresAt' <= ${before.toISOString()}`,
      ));
    },
    async unprovisionedOrders() {
      return db
        .select()
        .from(services)
        .where(
          and(
            ne(services.orderState, "closed"),
            isNull(services.cloudServerId),
            isNotNull(services.organizationId),
          ),
        );
    },
    async orderByNamespace(namespace: string) {
      return (
        await db.select().from(services).where(eq(services.billingNamespace, namespace)).limit(1)
      )[0];
    },
    async fundedOrderByVm(organizationId: string, vmId: string) {
      return (await db.select().from(services).where(and(
        eq(services.organizationId, organizationId), eq(services.cloudServerId, vmId), eq(services.orderState, "funded"),
      )).limit(1))[0];
    },
    async createOrder(row: typeof services.$inferInsert) {
      return (await db.insert(services).values(row).returning())[0]!;
    },
    async updateOrder(
      org: string,
      id: string,
      data: Partial<
        Pick<
          typeof services.$inferInsert,
          "change" | "checkoutId" | "orderState" | "cloudServerId" | "billingNamespace" | "order"
        >
      >,
    ) {
      await db
        .update(services)
        .set(data)
        .where(
          and(
            eq(services.organizationId, org),
            eq(services.id, id),
            isNotNull(services.billingNamespace),
          ),
        );
    },
    async cancelVmRequest(organizationId: string, id: string) {
      const [row] = await db
        .delete(services)
        .where(
          and(
            eq(services.id, id),
            eq(services.organizationId, organizationId),
            isNull(services.engine),
          ),
        )
        .returning();
      return !!row;
    },
    async pendingVm(cloudServerId: string) {
      const [row] = await db
        .select()
        .from(services)
        .where(and(eq(services.cloudServerId, cloudServerId), eq(services.provisioning, true)))
        .limit(1);
      return row;
    },
    async attachVm(id: string, organizationId: string, engine: string, hostname: string, order?: NonNullable<typeof services.$inferSelect.order>) {
      try {
        return await db.transaction(async (tx) => {
          const [host] = await tx
            .insert(hosts)
            .values({ engine, hostname, shared: false })
            .onConflictDoNothing()
            .returning();
          if (!host) return false;
          const [row] = await tx
            .update(services)
            .set({ engine, hostname, ...(order && { order }) })
            .where(
              and(
                eq(services.id, id),
                eq(services.organizationId, organizationId),
                order ? eq(services.orderState, "funded") : undefined,
                isNull(services.engine),
              ),
            )
            .returning();
          if (!row) throw new MailClaimConflict();
          return true;
        });
      } catch (error) {
        if (error instanceof MailClaimConflict) return false;
        throw error;
      }
    },
    async finishProvisioning(id: string, organizationId: string) {
      await db
        .update(services)
        .set({
          provisioning: false,
          order: sql`${services.order} - 'webmailDraft' - 'webmailPreviousDeploymentId' - 'bootstrapRelayKeyId'`,
        })
        .where(and(eq(services.id, id), eq(services.organizationId, organizationId), eq(services.provisioning, true),
          or(isNull(services.order), eq(services.orderState, "funded"))));
    },
    async owner(id: string) {
      const [row] = await db
        .select({ organizationId: services.organizationId })
        .from(services)
        .where(eq(services.id, id))
        .limit(1);
      return row?.organizationId ?? null;
    },
    async occupied(engine: string, hostname: string, shared = false) {
      const rows = await db
        .select()
        .from(hosts)
        .where(or(eq(hosts.engine, engine), eq(hosts.hostname, hostname)));
      return rows.some(
        (host) => !shared || !host.shared || host.engine !== engine || host.hostname !== hostname,
      );
    },
    async claim(row: typeof services.$inferInsert & { engine: string; hostname: string }) {
      try {
        return await db.transaction(async (tx) => {
          const shared = row.shared ?? false;
          await tx
            .insert(hosts)
            .values({ engine: row.engine, hostname: row.hostname, shared })
            .onConflictDoNothing();
          const [host] = await tx.select().from(hosts).where(eq(hosts.engine, row.engine));
          if (!host || host.hostname !== row.hostname || host.shared !== shared) return null;
          const [claimed] = await tx.insert(services).values(row).onConflictDoNothing().returning();
          if (!claimed) throw new MailClaimConflict();
          return claimed;
        });
      } catch (error) {
        if (error instanceof MailClaimConflict) return null;
        throw error;
      }
    },
  };
}
