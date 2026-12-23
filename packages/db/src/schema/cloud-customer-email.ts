import { sql } from "drizzle-orm";
import { pgTable, text, timestamp, integer, jsonb, index, check } from "drizzle-orm/pg-core";
import { user } from "./auth";
import { organization } from "./organization";

interface CustomerBillingResource {
  scope: "hosting" | "management" | "mail";
  workspaceId?: string;
  serviceId?: string;
  namespace: string;
  productName: string;
}

export interface CustomerPaymentEmail extends CustomerBillingResource {
  paymentId: string;
  amountCents: number;
  currency: "usd";
}

export interface CustomerCancellationEmail extends CustomerBillingResource {
  /** Provider cancellation request time; stable across delivery retries and period end. */
  canceledAt: string;
  /** A scheduled end, or null when the subscription has already ended. */
  endsAt: string | null;
}

/** SaaS transactional mail, separate from configurable infrastructure alerts.
 * Account deletion removes queued personal data. No historical mail is seeded. */
export const cloudCustomerEmail = pgTable(
  "cloud_customer_email",
  {
    id: text("id").primaryKey(),
    kind: text("kind").$type<"signup" | "purchase" | "invoice" | "cancellation" | "manage_trial">().notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    payment: jsonb("payment").$type<CustomerPaymentEmail>(),
    cancellation: jsonb("cancellation").$type<CustomerCancellationEmail>(),
    status: text("status")
      .$type<"pending" | "sent" | "canceled" | "failed">()
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).defaultNow(),
    leaseId: text("lease_id"),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "cloud_customer_email_kind",
      sql`${t.kind} IN ('signup', 'purchase', 'invoice', 'cancellation', 'manage_trial')`,
    ),
    check(
      "cloud_customer_email_status",
      sql`${t.status} IN ('pending', 'sent', 'canceled', 'failed')`,
    ),
    index("cloud_customer_email_due")
      .on(t.nextAttemptAt)
      .where(sql`${t.status} = 'pending'`),
  ],
);
