import { pgTable, primaryKey, text, timestamp, jsonb } from "drizzle-orm/pg-core";
import type { ProviderBillingData, ReportingProvider } from "@repo/core";
import { organization } from "./organization";

// A report belongs to its workspace even if a connection or VM is later removed.
// Two verified roles for the same account replace the same monthly snapshot.
export const providerBillingReport = pgTable(
  "provider_billing_report",
  {
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    provider: text("provider").$type<ReportingProvider>().notNull(),
    scope: text("scope").notNull(),
    month: text("month").notNull(),
    accountName: text("account_name").notNull(),
    data: jsonb("data").$type<ProviderBillingData>().notNull(),
    importedAt: timestamp("imported_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.month, t.provider, t.scope] })],
);
