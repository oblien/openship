import type { CloudSubscriptionChangeIntent, CloudWorkspaceOperation } from "./cloud-workspace";
import type { CheckoutReturnMode } from "@repo/core";
import type { MailPlacement, MailProduct, PaidMailPlan, WebmailAddress } from "@repo/core/managed-mail";
import {
  index, integer, timestamp,
  pgTable,
  primaryKey,
  text,
  boolean,
  jsonb,
  uniqueIndex,
  unique,
  foreignKey,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { organization } from "./organization";
import { servers } from "./servers";
import { personalAccessToken } from "./personal-access-token";

/** Worker-local delegation. Keep the tenant/service reservation even after a PAT is removed. */
export const mailTenantAccess = pgTable("mail_tenant_access", {
  serverId: text("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  namespace: text("namespace").notNull(),
  serviceId: text("service_id").notNull().unique(),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  parentId: text("parent_id").references(() => personalAccessToken.id, { onDelete: "set null" }),
  tokenHash: text("token_hash").notNull().unique(),
}, t => [primaryKey({ columns: [t.serverId, t.namespace] })]);

export type DedicatedMailOrder = {
  purchase?: { plan: PaidMailPlan; storageGB: number; monthlyCents: number };
  plan: PaidMailPlan;
  storageGB: number;
  vmMonthlyCents: number;
  sendingMonthlyCents: number;
  cpuCores: number;
  memoryMB: number;
  diskGB: number;
  allowance?: { recipients: number; dailyRecipients: number; domains: number };
  worker?: { id: string; origin: string; sshExpiresAt?: string; technicalDomain?: string; customerDns?: { ipv6: string; domain?: string } };
  /** Retain the assignment after setup. A missing initial draft can be replaced during provisioning. */
  webmailProjectId?: string;
  webmailOwner?: "customer";
  /** Recorded after the worker confirms a healthy, isolated mail engine and any requested SMTP relay. */
  readyMailHost?: string;
  bootstrapRelayKeyId?: string;
  webmailAddress?: WebmailAddress;
  /** An Apps installer draft waits for the user to confirm its first deployment. */
  webmailDraft?: boolean | "apps";
  /** A client started before engine setup cannot attest the final backend configuration. */
  webmailPreviousDeploymentId?: string;
  workerAccessDenied?: true;
  reservedGrant?: true;
  fundedVmNamespace?: string;
  /** User input only. Installation reads the verified worker.customerDns.domain. */
  inboxDomainDraft?: string;
  /** Billing-authorized sender to connect when the installation is ready. */
  inboxSenderId?: string;
};

export type MailChangeIntent = CloudSubscriptionChangeIntent & {
  nextOrder?: Omit<DedicatedMailOrder, "worker" | "purchase" | "webmailProjectId" | "webmailOwner" | "webmailAddress" | "webmailDraft" | "webmailPreviousDeploymentId" | "workerAccessDenied" | "reservedGrant" | "fundedVmNamespace" | "inboxDomainDraft" | "inboxSenderId">;
  restartWorkloads?: CloudWorkspaceOperation["restartWorkloads"];
};

/** A host keeps its identity and isolation mode even after its last owner leaves. */
export const managedMailHost = pgTable(
  "managed_mail_host",
  {
    engine: text("engine").primaryKey(),
    hostname: text("hostname").notNull().unique("managed_mail_host_hostname_key"),
    shared: boolean("shared").notNull(),
  },
  (table) => [unique("managed_mail_host_identity").on(table.engine, table.hostname, table.shared)],
);

/** Keep the assignment after cancellation. A previously occupied engine must
 * be explicitly retired and wiped before its infrastructure can be reused. */
export const managedMailService = pgTable(
  "managed_mail_service",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").references(() => organization.id, {
      onDelete: "set null",
    }),
    engine: text("engine"),
    hostname: text("hostname"),
    shared: boolean("shared").notNull().default(false),
    sendingEnabled: boolean("sending_enabled").notNull().default(false),
    provisioning: boolean("provisioning").notNull().default(false),
    cloudServerId: text("cloud_server_id").unique("managed_mail_service_cloud_server_id_key"),
    billingNamespace: text("billing_namespace").unique(),
    order: jsonb("dedicated_order").$type<DedicatedMailOrder>(),
    change: jsonb("subscription_change").$type<MailChangeIntent>(),
    orderState: text("order_state").$type<"checkout" | "funded" | "closed">(),
    checkoutId: text("checkout_id"),
    placement: text("placement").$type<MailPlacement>().notNull(),
  },
  (table) => [
    unique("managed_mail_service_owner").on(table.organizationId, table.id),
    uniqueIndex("managed_mail_placement_service")
      .on(table.organizationId, table.placement)
      .where(sql`${table.billingNamespace} IS NULL`),
    uniqueIndex("managed_mail_pending_order")
      .on(table.organizationId)
      .where(sql`${table.orderState} = 'checkout'`),
    check(
      "managed_mail_assignment",
      sql`(${table.engine} IS NOT NULL AND ${table.hostname} IS NOT NULL) OR
      (${table.engine} IS NULL AND ${table.hostname} IS NULL AND ${table.provisioning} AND (${table.cloudServerId} IS NOT NULL OR ${table.billingNamespace} IS NOT NULL) AND ${table.placement} = 'dedicated')`,
    ),
    check(
      "managed_mail_order_identity",
      sql`
      (${table.billingNamespace} IS NULL AND ${table.order} IS NULL AND ${table.orderState} IS NULL) OR
      (${table.billingNamespace} IS NOT NULL AND ${table.order} IS NOT NULL AND ${table.orderState} IS NOT NULL AND
       ${table.orderState} IN ('checkout', 'funded', 'closed') AND ${table.placement} = 'dedicated' AND NOT ${table.shared})`,
    ),
    foreignKey({
      name: "managed_mail_service_host",
      columns: [table.engine, table.hostname, table.shared],
      foreignColumns: [managedMailHost.engine, managedMailHost.hostname, managedMailHost.shared],
    }),
    check(
      "managed_mail_shared_placement",
      sql`NOT ${table.shared} OR ${table.placement} = 'standard'`,
    ),
    uniqueIndex("managed_mail_private_engine")
      .on(table.engine)
      .where(sql`NOT ${table.shared}`),
  ],
);

export const managedMailAccount = pgTable("managed_mail_account", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  namespace: text("namespace").notNull().unique(),
  namespaceReady: boolean("namespace_ready").notNull().default(false),
  sendingEnabled: boolean("sending_enabled").notNull().default(false),
  // A completed setup never opts back in automatically. Live holds belong to the provider.
  newsletterSetup: text("newsletter_setup", { enum: ["pending", "configured", "paused"] }).notNull().default("pending"),
  change: jsonb("subscription_change").$type<MailChangeIntent>(),
  sendingBaseline: jsonb("sending_baseline").$type<{ at: string; month: number; pending: number; day: number; pendingDay?: number; outstanding?: number }>(),
  checkout: jsonb("checkout").$type<{
    key: string;
    plan: PaidMailPlan;
    product?: Exclude<MailProduct, "dedicated">;
    returnMode?: CheckoutReturnMode;
    id?: string;
  }>(),
});

/** Shared is represented by a null service ID, including pre-isolation provider domains. */
export const managedMailSender = pgTable("managed_mail_sender", {
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  domain: text("domain").notNull(),
  serviceId: text("service_id"),
  providerId: text("provider_id"),
  released: boolean("released").notNull().default(false),
}, t => [primaryKey({ columns: [t.organizationId, t.domain] }), unique().on(t.organizationId, t.providerId),
  foreignKey({ columns: [t.organizationId, t.serviceId], foreignColumns: [managedMailService.organizationId, managedMailService.id] })]);

export const managedMailSubmission = pgTable("managed_mail_submission", {
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  requestId: text("request_id").notNull(),
  serviceId: text("service_id"),
  payloadHash: text("payload_hash").notNull(),
  replayEncrypted: text("replay_encrypted"),
  replayExpiresAt: timestamp("replay_expires_at", { withTimezone: true }),
  recipients: integer("recipients").notNull(),
  attachmentSends: integer("attachment_sends").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  receiptId: text("receipt_id"),
  checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
  status: text("status").$type<"pending" | "accepted" | "released">().notNull().default("pending"),
}, t => [primaryKey({ columns: [t.organizationId, t.requestId] }), unique().on(t.organizationId, t.receiptId),
  foreignKey({ columns: [t.organizationId, t.serviceId], foreignColumns: [managedMailService.organizationId, managedMailService.id] }),
  check("managed_mail_submission_attachment_sends", sql`${t.attachmentSends} >= 0`),
  check("managed_mail_submission_recipients", sql`${t.recipients} > 0`),
  check("managed_mail_submission_status", sql`${t.status} IN ('pending', 'accepted', 'released')`),
  check("managed_mail_submission_replay", sql`
    (${t.replayEncrypted} IS NULL AND ${t.replayExpiresAt} IS NULL) OR
    (${t.replayEncrypted} IS NOT NULL AND ${t.replayExpiresAt} IS NOT NULL AND ${t.status} = 'pending' AND ${t.receiptId} IS NULL)`),
  index("managed_mail_submission_replay_due").on(t.checkedAt).where(sql`${t.replayExpiresAt} IS NOT NULL`),
  index("managed_mail_submission_pending").on(t.checkedAt).where(sql`${t.status} = 'pending' AND ${t.receiptId} IS NOT NULL`),
  index("managed_mail_submission_usage").on(t.organizationId, t.serviceId, t.createdAt)]);

/** One immutable payment intent per owner and request, independent of subscription renewals. */
export const managedMailPack = pgTable("managed_mail_pack", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  serviceId: text("service_id"),
  requestId: text("request_id").notNull(),
  namespace: text("namespace").notNull(),
  returnUrl: text("return_url").notNull(),
  recipients: integer("recipients").notNull(),
  priceCents: integer("price_cents").notNull(),
  checkoutId: text("checkout_id").unique(),
  granted: integer("granted").notNull().default(0),
  month: text("month"),
  policyPending: boolean("policy_pending").notNull().default(false),
  nextCheck: timestamp("next_check", { withTimezone: true }).defaultNow(),
}, t => [unique().on(t.organizationId, t.requestId),
  foreignKey({ columns: [t.organizationId, t.serviceId], foreignColumns: [managedMailService.organizationId, managedMailService.id] }),
  check("managed_mail_pack_amount", sql`${t.priceCents} > 0 AND ${t.recipients} > 0 AND ${t.granted} BETWEEN 0 AND ${t.recipients}`),
  index("managed_mail_pack_due").on(t.nextCheck),
  index("managed_mail_pack_owner").on(t.organizationId, t.serviceId, t.month)]);
