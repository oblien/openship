import { and, eq, desc } from "drizzle-orm";
import { AppError } from "@repo/core";
import type { Database } from "../client";
import { providerBillingReport as table, credential } from "../schema";
import { lockOrganizationAdmin } from "./member.repo";
import type { Credential } from "./credential.repo";

type Report = typeof table.$inferSelect;

// A token can independently lose cost, meter or invoice access. Keep only
// previously verified sections and their real timestamps, never a failed zero.
export function preserveBillingSections(previous: Report, incoming: Report["data"]) {
  const data = { ...incoming };
  const old = previous.data;
  const timestamp = previous.importedAt.toISOString();
  if (data.invoiceAccess !== "available" && (old.invoices.length || old.activity?.length)) {
    data.invoices = old.invoices;
    data.activity = old.activity;
    data.previousInvoicesAt = old.previousInvoicesAt ?? timestamp;
  }
  if (
    data.costAccess &&
    data.costAccess !== "available" &&
    (old.charges.length || old.services?.length || old.daily?.length)
  ) {
    data.charges = old.charges;
    data.services = old.services;
    data.daily = old.daily;
    data.provisional = old.provisional;
    data.previousCostsAt = old.previousCostsAt ?? timestamp;
  }
  if (data.usageAccess && data.usageAccess !== "available" && old.usage?.length) {
    data.usage = old.usage;
    data.previousUsageAt = old.previousUsageAt ?? timestamp;
  }
  return data;
}

export function createProviderBillingRepo(db: Database) {
  return {
    list: (org: string, month: string) =>
      db
        .select()
        .from(table)
        .where(and(eq(table.organizationId, org), eq(table.month, month)))
        .orderBy(desc(table.importedAt)),
    async save(userId: string, source: Credential, report: typeof table.$inferInsert) {
      return db.transaction(async (tx) => {
        await lockOrganizationAdmin(tx, report.organizationId, userId);
        const [current] = await tx
          .select({ name: credential.name, updatedAt: credential.updatedAt })
          .from(credential)
          .where(
            and(
              eq(credential.organizationId, report.organizationId),
              eq(credential.id, source.id),
              eq(credential.status, "active"),
              eq(credential.publicFields, source.publicFields),
              eq(credential.secretsEnc, source.secretsEnc),
            ),
          )
          .for("share");
        if (!current || current.updatedAt.getTime() !== source.updatedAt.getTime())
          throw new AppError("The connection changed during import. Reload and try again.", 409);
        const [inserted] = await tx.insert(table).values(report).onConflictDoNothing().returning();
        if (inserted) return inserted;
        // Serialize refreshes of the same payer, including two workspace roles
        // mapped to one account. Late responses must not overwrite newer ones.
        const key = and(
          eq(table.organizationId, report.organizationId),
          eq(table.month, report.month),
          eq(table.provider, report.provider),
          eq(table.scope, report.scope),
        );
        const [previous] = await tx.select().from(table).where(key).for("update");
        if (!previous) throw new AppError("Billing report changed. Refresh and try again.", 409);
        if (previous.importedAt > report.importedAt) return previous;
        const [updated] = await tx
          .update(table)
          .set({
            data: preserveBillingSections(previous, report.data),
            accountName: current.name,
            importedAt: report.importedAt,
          })
          .where(key)
          .returning();
        return updated!;
      });
    },
  };
}
