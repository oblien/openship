/**
 * Historical organization usage snapshots from the credits.usage integration.
 * Cloud billing reads live namespace entitlements. Retain access to old rows
 * for existing databases without treating snapshots as billing authority.
 * Balance and creditsUsed are in milli-credits.
 */

import { eq } from "drizzle-orm";
import type { Database } from "../client";
import { billingUsageSnapshot } from "../schema/billing";

export interface UsageSnapshotInput {
  organizationId: string;
  balance?: number | null;
  creditsUsed?: number | null;
  cpuTimeMinutes?: number | null;
  memoryGbMinutes?: number | null;
  diskIoGb?: number | null;
  networkGb?: number | null;
  periodStart?: Date | null;
  periodEnd?: Date | null;
}

export interface UsageSnapshot {
  organizationId: string;
  balance: number | null;
  creditsUsed: number | null;
  cpuTimeMinutes: number | null;
  memoryGbMinutes: number | null;
  diskIoGb: number | null;
  networkGb: number | null;
  periodStart: Date | null;
  periodEnd: Date | null;
  updatedAt: Date;
}

export function createBillingUsageSnapshotRepo(db: Database) {
  return {
    /** Upsert the latest snapshot for an org. Overwrites the single row. */
    async upsert(input: UsageSnapshotInput): Promise<void> {
      const values = {
        organizationId: input.organizationId,
        balance: input.balance ?? null,
        creditsUsed: input.creditsUsed ?? null,
        cpuTimeMinutes: input.cpuTimeMinutes ?? null,
        memoryGbMinutes: input.memoryGbMinutes ?? null,
        diskIoGb: input.diskIoGb ?? null,
        networkGb: input.networkGb ?? null,
        periodStart: input.periodStart ?? null,
        periodEnd: input.periodEnd ?? null,
        updatedAt: new Date(),
      };
      await db
        .insert(billingUsageSnapshot)
        .values(values)
        .onConflictDoUpdate({
          target: billingUsageSnapshot.organizationId,
          set: {
            balance: values.balance,
            creditsUsed: values.creditsUsed,
            cpuTimeMinutes: values.cpuTimeMinutes,
            memoryGbMinutes: values.memoryGbMinutes,
            diskIoGb: values.diskIoGb,
            networkGb: values.networkGb,
            periodStart: values.periodStart,
            periodEnd: values.periodEnd,
            updatedAt: values.updatedAt,
          },
        });
    },

    /** Read an org's latest snapshot, or null if none ingested yet. */
    async findByOrg(organizationId: string): Promise<UsageSnapshot | null> {
      const [row] = await db
        .select()
        .from(billingUsageSnapshot)
        .where(eq(billingUsageSnapshot.organizationId, organizationId))
        .limit(1);
      return row ?? null;
    },
  };
}
