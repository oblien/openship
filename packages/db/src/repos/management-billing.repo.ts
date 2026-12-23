import { and, asc, eq, exists, gt, isNull, notExists } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "../factory";
import { managementBilling } from "../schema/management-billing";
import { user } from "../schema/auth";
import { member } from "../schema/organization";
import { cloudCustomerEmail } from "../schema/cloud-customer-email";

type State = typeof managementBilling.$inferInsert;

function eligibleTrialOwner(db: Database | DatabaseTransaction, organizationId: string, userId: string) {
  return db
    .select({ id: user.id })
    .from(user)
    .innerJoin(member, eq(member.userId, user.id))
    .where(
      and(
        eq(user.id, userId),
        eq(user.emailVerified, true),
        eq(user.autoProvisioned, false),
        eq(member.organizationId, organizationId),
        eq(member.role, "owner"),
        notExists(
          db.select({ id: managementBilling.organizationId })
            .from(managementBilling)
            .where(eq(managementBilling.trialOwnerId, userId)),
        ),
      ),
    )
    .limit(1);
}

export function createManagementBillingRepo(db: Database) {
  return {
    async canStartTrial(organizationId: string, userId: string) {
      const [owner] = await eligibleTrialOwner(db, organizationId, userId);
      return !!owner;
    },
    async startTrial(
      organizationId: string,
      userId: string,
      endsAt: Date,
      reminders: Array<{ id: string; nextAttemptAt: Date }>,
    ) {
      return db.transaction(async (tx) => {
        // Different organizations have different billing locks. Serialize claims
        // for the same owner before reading prior use, even across replicas.
        await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for("update");
        const [updated] = await tx
          .update(managementBilling)
          .set({ trialOwnerId: userId, trialEndsAt: endsAt })
          .where(
            and(
              eq(managementBilling.organizationId, organizationId),
              isNull(managementBilling.trialOwnerId),
              exists(eligibleTrialOwner(tx, organizationId, userId).for("share")),
            ),
          )
          .returning();
        if (!updated) return false;
        await tx.insert(cloudCustomerEmail).values(
          reminders.map((reminder) => ({
            ...reminder,
            userId,
            organizationId,
            kind: "manage_trial" as const,
          })),
        );
        return true;
      });
    },
    async listReady(after?: string, limit = 50) {
      return db
        .select()
        .from(managementBilling)
        .where(
          and(
            eq(managementBilling.namespaceReady, true),
            after ? gt(managementBilling.organizationId, after) : undefined,
          ),
        )
        .orderBy(asc(managementBilling.organizationId))
        .limit(limit);
    },
    async get(organizationId: string) {
      return (
        await db
          .select()
          .from(managementBilling)
          .where(eq(managementBilling.organizationId, organizationId))
          .limit(1)
      )[0];
    },
    async byNamespace(namespace: string) {
      return (
        await db
          .select()
          .from(managementBilling)
          .where(eq(managementBilling.namespace, namespace))
          .limit(1)
      )[0];
    },
    async ensure(organizationId: string, namespace: string) {
      await db
        .insert(managementBilling)
        .values({ organizationId, namespace })
        .onConflictDoNothing();
    },
    async update(
      organizationId: string,
      patch: Partial<
        Pick<
          State,
          | "checkout"
          | "change"
          | "trialEndsAt"
          | "verified"
          | "checkedAt"
          | "namespaceReady"
          | "cloudCoveredUntil"
        >
      >,
    ) {
      await db
        .update(managementBilling)
        .set(patch)
        .where(eq(managementBilling.organizationId, organizationId));
    },
  };
}
